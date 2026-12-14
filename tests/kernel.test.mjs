import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {WorkService}=require('../app/work/service.cjs');

/**
 * A local server that speaks the OpenAI-compatible streaming shape.
 *
 * The first request answers with reasoning, streamed text and a capability call
 * whose arguments arrive in three fragments. The second request, which carries
 * the capability result, answers with the final text and the token usage.
 */
function startModelServer(){
  const requests=[];
  const server=http.createServer((req,res)=>{
    let body='';
    req.on('data',chunk=>body+=chunk);
    req.on('end',()=>{
      requests.push(JSON.parse(body));
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
      const send=object=>res.write('data: '+JSON.stringify(object)+'\n\n');
      if(requests.length===1){
        send({choices:[{delta:{role:'assistant',reasoning_content:'The task is to write a file.'}}]});
        send({choices:[{delta:{content:'I will '}}]});
        send({choices:[{delta:{content:'write the file.'}}]});
        send({choices:[{delta:{tool_calls:[{index:0,id:'call_1',type:'function',function:{name:'write',arguments:'{"path":"'}}]}}]});
        send({choices:[{delta:{tool_calls:[{index:0,function:{arguments:'proof.txt",'}}]}}]});
        send({choices:[{delta:{tool_calls:[{index:0,function:{arguments:'"content":"REAL"}'}}]}}]});
        send({choices:[{delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:20,completion_tokens:5,total_tokens:25}});
      }else{
        send({choices:[{delta:{role:'assistant',content:'The file is written.'}}]});
        send({choices:[{delta:{},finish_reason:'stop'}],usage:{prompt_tokens:31,completion_tokens:9,total_tokens:40}});
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve({server,port:server.address().port,requests})));
}

test('The Ramo kernel drives a whole turn from a real OpenAI-compatible server',async t=>{
  const {server,port,requests}=await startModelServer();
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ramo-kernel-')),cwd=path.join(tmp,'project');
  fs.mkdirSync(cwd);
  const model={id:'fixture',model:'fixture',label:'Protocol fixture',context:16384};
  // The service gateway forwards to the model server, so the worker's own
  // transport speaks HTTP and server-sent events for real.
  const service=new WorkService({appDir:path.resolve('app'),dataDir:path.join(tmp,'data'),models:async()=>[model],
    chat:async(_model,body,{onChunk,signal})=>{
      const response=await fetch('http://127.0.0.1:'+port+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal});
      let buffer='';
      for await(const part of response.body){
        buffer+=Buffer.from(part).toString('utf8');
        let newline=buffer.indexOf('\n');
        while(newline!==-1){
          const line=buffer.slice(0,newline).trim();buffer=buffer.slice(newline+1);newline=buffer.indexOf('\n');
          if(!line.startsWith('data:'))continue;
          const data=line.slice(5).trim();
          if(!data||data==='[DONE]')continue;
          onChunk(JSON.parse(data));
        }
      }
    }});
  const events=[];
  service.on('event',event=>events.push(event));
  t.after(async()=>{await service.close();server.close();fs.rmSync(tmp,{recursive:true,force:true});});

  await service.request('open',{cwd,trusted:true,permission:'full',mode:'project',model:'fixture'});
  const state=await service.request('prompt',{text:'Write proof.txt',model:'fixture'});

  // The capability really ran.
  assert.equal(fs.readFileSync(path.join(cwd,'proof.txt'),'utf8'),'REAL');
  // The request offered the capability, and the second request carried its result.
  assert.equal(requests.length,2);
  assert.ok(requests[0].tools.some(tool=>tool.function.name==='write'),'The kernel declared the write capability');
  assert.ok(requests[1].messages.some(message=>message.role==='tool'&&String(message.content).includes('Successfully wrote to proof.txt')),'The capability result reached the model');
  assert.equal(requests[1].messages.find(message=>message.role==='tool').tool_call_id,'call_1','The result is bound to the call that produced it');
  // The streamed fragments were accumulated into one call with whole arguments.
  const call=state.messages.find(message=>message.role==='assistant'&&message.content.some(block=>block.type==='toolCall'));
  assert.ok(call,'The transcript holds the capability call');
  const block=call.content.find(entry=>entry.type==='toolCall');
  assert.equal(block.name,'write');
  assert.deepEqual(block.arguments,{path:'proof.txt',content:'REAL'});
  // The reasoning and the text were kept apart.
  assert.ok(call.content.some(entry=>entry.type==='thinking'&&entry.thinking.includes('write a file')),'The reasoning was captured');
  assert.ok(call.content.some(entry=>entry.type==='text'&&entry.text==='I will write the file.'),'The streamed text was assembled');
  // The result is in the transcript and the progress reports the backend usage.
  const result=state.messages.find(message=>message.role==='toolResult'&&message.toolName==='write');
  assert.ok(result&&result.isError===false);
  // Both responses reported their usage, so the counter is exact rather than estimated.
  assert.equal(state.progress.exact,true);
  assert.equal(state.progress.generated,14);
  // The last assistant message carries the usage the backend reported.
  const final=state.messages.filter(message=>message.role==='assistant').pop();
  assert.equal(final.usage.totalTokens,40);
  assert.equal(final.usage.input,31);
  assert.equal(final.usage.output,9);
  // The interface saw the streaming events it renders.
  assert.ok(events.some(event=>event.type==='message_update'&&event.assistantMessageEvent.type==='text_delta'),'Text deltas reach the interface');
  assert.ok(events.some(event=>event.type==='tool_execution_start'&&event.toolName==='write'),'Capability start reaches the interface');
  assert.ok(events.some(event=>event.type==='tool_execution_end'&&event.toolName==='write'),'Capability end reaches the interface');
  assert.ok(events.some(event=>event.type==='agent_settled'),'The turn settles');
});

function startScriptedServer(script){
  const requests=[];
  const server=http.createServer((req,res)=>{
    let body='';
    req.on('data',chunk=>body+=chunk);
    req.on('end',async()=>{
      const parsed=JSON.parse(body);
      requests.push(parsed);
      const step=script[requests.length-1];
      if(step?.delayMs)await new Promise(r=>setTimeout(r,step.delayMs));
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
      const send=object=>res.write('data: '+JSON.stringify(object)+'\n\n');
      for(const delta of step?.deltas||[])send({choices:[{delta}]});
      send({choices:[{delta:{},finish_reason:step?.finish||'stop'}],usage:step?.usage||{prompt_tokens:10,completion_tokens:5,total_tokens:15}});
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve({server,port:server.address().port,requests})));
}
function scriptedService(port,tmp){
  const model={id:'fixture',model:'fixture',label:'Protocol fixture',context:16384};
  return new WorkService({appDir:path.resolve('app'),dataDir:path.join(tmp,'data'),models:async()=>[model],
    chat:async(_model,body,{onChunk,signal})=>{
      const response=await fetch('http://127.0.0.1:'+port+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal});
      let buffer='';
      for await(const part of response.body){
        buffer+=Buffer.from(part).toString('utf8');
        let newline=buffer.indexOf('\n');
        while(newline!==-1){
          const line=buffer.slice(0,newline).trim();buffer=buffer.slice(newline+1);newline=buffer.indexOf('\n');
          if(!line.startsWith('data:'))continue;
          const data=line.slice(5).trim();
          if(!data||data==='[DONE]')continue;
          onChunk(JSON.parse(data));
        }
      }
    }});
}
const toolCallDelta=(id,name,args)=>[{tool_calls:[{index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}}]}];

test('A bare tool call runs directly: no forced receipt template before work',async t=>{
  const {server,port,requests}=await startScriptedServer([
    {deltas:toolCallDelta('call_r','write',{path:'proof2.txt',content:'REAL2'}),finish:'tool_calls'},
    {deltas:[{content:'Written.'}]},
  ]);
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ramo-kernel-receipt-')),cwd=path.join(tmp,'project');
  fs.mkdirSync(cwd);
  const service=scriptedService(port,tmp);
  const events=[];
  service.on('event',event=>events.push(event));
  t.after(async()=>{await service.close();server.close();fs.rmSync(tmp,{recursive:true,force:true});});
  await service.request('open',{cwd,trusted:true,permission:'full',mode:'project',model:'fixture'});
  const state=await service.request('prompt',{text:'Write proof2.txt',model:'fixture'});
  assert.equal(fs.readFileSync(path.join(cwd,'proof2.txt'),'utf8'),'REAL2');
  // No extra no-tools receipt call: the very first request is the working
  // request with tools, and no "Understood, you want me to …" convention is
  // injected anywhere.
  assert.equal(requests.length,2);
  assert.ok(requests[0].tools?.length,'First request is the working request with tools');
  assert.ok(!requests.some(r=>r.messages.some(m=>m.role==='system'&&String(m.content).includes('Ramo convention for this turn'))),'No receipt template is injected');
  assert.equal(events.findIndex(e=>e.type==='receipt'),-1,'No turn-start receipt event');
  // Sampling reaches the wire request: fixture is unknown, so the fallback
  // agentic profile applies on a turn with tools.
  assert.equal(requests[0].temperature,0.6);
  assert.equal(requests[0].top_p,0.95);
  assert.equal(requests[0].top_k,20);
  assert.equal(requests[0].min_p,0);
  const assistants=state.messages.filter(m=>m.role==='assistant');
  const toolMsgAt=assistants.findIndex(m=>(m.content||[]).some(b=>b.type==='toolCall'));
  const textBefore=assistants.slice(0,toolMsgAt).map(m=>(m.content||[]).filter(b=>b.type==='text').map(b=>b.text).join('')).join('').trim();
  assert.equal(textBefore,'','No forced acknowledgement text before the tool call');
});

test('A queued follow-up waits for the turn, then runs as the next prompt',async t=>{
  const {server,port,requests}=await startScriptedServer([
    {delayMs:800,deltas:[{content:'Working. '},...toolCallDelta('call_f','write',{path:'proof4.txt',content:'REAL4'})],finish:'tool_calls'},
    {deltas:[{content:'Step done.'}]},
    {deltas:[{content:'Follow-up handled.'}]},
  ]);
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ramo-kernel-follow-')),cwd=path.join(tmp,'project');
  fs.mkdirSync(cwd);
  const service=scriptedService(port,tmp);
  t.after(async()=>{await service.close();server.close();fs.rmSync(tmp,{recursive:true,force:true});});
  await service.request('open',{cwd,trusted:true,permission:'full',mode:'project',model:'fixture'});
  const promptPromise=service.request('prompt',{text:'Write proof4.txt',model:'fixture'});
  for(let i=0;i<50&&requests.length===0;i++)await new Promise(r=>setTimeout(r,50));
  await service.request('prompt',{text:'then also answer this',model:'fixture',queue:'follow'});
  const state=await promptPromise;
  assert.equal(fs.readFileSync(path.join(cwd,'proof4.txt'),'utf8'),'REAL4');
  assert.equal(requests.length,3,'turn, continuation, then the follow-up prompt');
  const wire=requests.map(r=>JSON.stringify(r.messages));
  assert.ok(!wire[1].includes('then also answer this'),'the follow-up is not injected into the running turn');
  assert.ok(wire[2].includes('then also answer this'),'the follow-up runs as the next prompt');
  const final=state.messages.filter(m=>m.role==='assistant').pop();
  assert.ok(JSON.stringify(final.content).includes('Follow-up handled.'),'the follow-up answer is the final message');
});

test('Mid-turn steering is labelled, coalesced into one ack with a progress snapshot, then work resumes',async t=>{
  const {server,port,requests}=await startScriptedServer([
    {delayMs:800,deltas:[{content:'Working on it. '},...toolCallDelta('call_s','write',{path:'proof3.txt',content:'REAL3'})],finish:'tool_calls'},
    {deltas:[{content:'Got it — using blue instead. The write is done; final answer next.'}]},
    {deltas:[{content:'Done in blue.'}]},
  ]);
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ramo-kernel-steer-')),cwd=path.join(tmp,'project');
  fs.mkdirSync(cwd);
  const service=scriptedService(port,tmp);
  const events=[];
  service.on('event',event=>events.push(event));
  t.after(async()=>{await service.close();server.close();fs.rmSync(tmp,{recursive:true,force:true});});
  await service.request('open',{cwd,trusted:true,permission:'full',mode:'project',model:'fixture'});
  const promptPromise=service.request('prompt',{text:'Write proof3.txt in red',model:'fixture'});
  // Wait until the model server has the first request, then steer twice.
  for(let i=0;i<50&&requests.length===0;i++)await new Promise(r=>setTimeout(r,50));
  assert.ok(requests.length>=1,'first request reached the model');
  await service.request('prompt',{text:'use blue instead',model:'fixture',queue:'steer'});
  await service.request('prompt',{text:'status?',model:'fixture',queue:'steer'});
  const state=await promptPromise;
  assert.equal(fs.readFileSync(path.join(cwd,'proof3.txt'),'utf8'),'REAL3');
  // Exactly one ack request (coalesced), at index 1.
  assert.equal(requests.length,3);
  const ackWire=requests[1];
  assert.ok(!ackWire.tools?.length,'Ack call offers no tools');
  const steerMsgs=ackWire.messages.filter(m=>String(m.content||'').includes('[Steering message from the owner'));
  assert.ok(steerMsgs.length>=1,'Steering is labelled in the wire messages');
  assert.ok(steerMsgs.some(m=>m.role==='system'),'Steering lands as system, not plain user speech');
  const joinedSteer=ackWire.messages.filter(m=>String(m.content||'').includes('[Steering message from the owner')).map(m=>String(m.content)).join('\n');
  assert.ok(joinedSteer.includes('use blue instead')&&joinedSteer.includes('status?'),'Both queued messages coalesced into the injection');
  assert.ok(ackWire.messages.some(m=>String(m.content||'').includes('Progress so far:')&&String(m.content||'').includes('write')),'Progress snapshot rides the ack request');
  assert.ok(!ackWire.messages.some(m=>m.role==='user'&&String(m.content||'').trim()==='use blue instead'),'Steer text never appears as a plain user message');
  // One receipt (the ack) event, after the tool finished, before the final answer.
  const receipts=events.filter(e=>e.type==='receipt');
  assert.equal(receipts.length,1);
  const toolEndAt=events.findIndex(e=>e.type==='tool_execution_end');
  const receiptAt=events.findIndex(e=>e.type==='receipt');
  assert.ok(toolEndAt!==-1&&receiptAt>toolEndAt,'Ack comes after the completed tool step');
  const final=state.messages.filter(m=>m.role==='assistant').pop();
  const finalText=(final.content||[]).filter(b=>b.type==='text').map(b=>b.text).join('');
  assert.ok(finalText.includes('Done in blue'),'Turn resumes and finishes with the steer applied');
});
