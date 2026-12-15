import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { RamoApiProviders } from '../src/native/ramo-api-providers.js';
import { installWork } from '../src/runtime/main.cjs';
import { createRamoWeb } from '../src/web/server.cjs';
import { location } from '../src/runtime/agent-controller.cjs';
import { testSecretCodec } from './settings-codec-fixture.mjs';

const fixtureKey='synthetic-contract-test-key';
const prompt=[{role:'user',content:'Reply with a short hello.'}];
const tools=[{type:'function',function:{name:'sample_lookup',description:'Returns a fixture value',parameters:{type:'object',properties:{}}}}];
const localPolicy={max_tokens:-1,ramo_work_mode:'on',chat_template_kwargs:{enable_thinking:true}};
const packet=(delta,finish_reason=null,usage)=>({choices:[{delta,finish_reason}],usage});
const sse=events=>events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join('');
const sseResponse=events=>new Response(sse(events),{headers:{'Content-Type':'text/event-stream'}});
const jsonResponse=value=>new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const readBody=async req=>{let value='';for await(const part of req)value+=part;return JSON.parse(value);};
const restore=(name,value)=>{if(value===undefined)delete process.env[name];else process.env[name]=value;};
const temp=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ramo-cloud-contract-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
const store=(t,fetchImpl)=>new RamoApiProviders({filePath:path.join(temp(t),'api-providers.json'),env:{},secretCodec:testSecretCodec,fetchImpl});

test('saved and known OpenAI chat use the same strict JSON streaming contract as the guided probe', async t=>{
  const requests=[];
  const api=store(t,async (endpoint,options)=>{
    requests.push({endpoint,...options,body:JSON.parse(options.body)});
    const body=requests.at(-1).body;
    if(options.headers['Content-Type']!=='application/json'||'max_tokens' in body||'ramo_work_mode' in body||'chat_template_kwargs' in body||
       body.messages.some(message=>(message.role==='tool'&&'name' in message)||(message.role==='assistant'&&'reasoning_content' in message)))
      return new Response('invalid contract',{status:400});
    return sseResponse([packet({content:'Hello'},'stop'),{choices:[],usage:{prompt_tokens:5,completion_tokens:1}}]);
  });
  await api.setKnown('openai',fixtureKey);
  const model=await api.save({provider:'openai',name:'Fixture chat',model:'gpt-test'});
  const chunks=[];
  await api.chat(model.id,{messages:prompt,max_tokens:2048},{onChunk:chunk=>chunks.push(chunk)});
  await api.chat(model.id,{...localPolicy,messages:prompt,tools});
  await api.knownChat('openai',{model:'gpt-test',messages:prompt,max_completion_tokens:3000,reasoning_effort:'high'});
  await api.chat(model.id,{...localPolicy,tools,messages:[
    ...prompt,
    {role:'assistant',content:null,tool_calls:[{id:'call-1',type:'function',function:{name:'sample_lookup',arguments:'{}'}}],reasoning_content:'private reasoning'},
    {role:'tool',name:'sample_lookup',tool_call_id:'call-1',content:'fixture result'},
  ]});
  assert.equal(requests[0].body.max_completion_tokens,2048);
  assert.equal(requests[1].body.max_completion_tokens,undefined,'unlimited sentinel should mean provider default');
  assert.deepEqual(requests[1].body.tools,tools);
  assert.equal(requests[2].body.max_completion_tokens,3000);
  assert.equal(requests[2].body.reasoning_effort,'high');
  assert.equal(requests[3].body.messages.at(-2).tool_calls[0].id,'call-1');
  assert.deepEqual(requests[3].body.messages.at(-1),{role:'tool',tool_call_id:'call-1',content:'fixture result'});
  assert.ok(requests.every(req=>req.endpoint==='https://api.openai.com/v1/chat/completions'&&req.headers.Authorization==='Bearer '+fixtureKey&&req.body.stream&&req.redirect==='error'));
  assert.equal(chunks[0].choices[0].delta.content,'Hello');
  assert.equal(chunks.at(-1).usage.completion_tokens,1);
});

test('provider options keep their semantics: Claude thinking, Gemini compatibility, and custom endpoint/auth',async t=>{
  const requests=[];
  const api=store(t,async(endpoint,options)=>{
    requests.push({endpoint,headers:options.headers,body:JSON.parse(options.body)});
    return jsonResponse({choices:[{message:{role:'assistant',content:'Hello'},finish_reason:'stop'}]});
  });
  const anthropic=await api.save({provider:'anthropic',name:'Claude',model:'claude-test',apiKey:fixtureKey});
  const gemini=await api.save({provider:'gemini',name:'Gemini',model:'gemini-2.5-flash',apiKey:fixtureKey});
  const custom=await api.save({provider:'openai-compatible',endpoint:'http://127.0.0.1:18081/custom/v2',auth:'x-api-key',name:'My server',model:'my-model',apiKey:fixtureKey});
  const thinking={type:'enabled',budget_tokens:1024};
  await api.chat(anthropic.id,{messages:prompt,max_tokens:2048,thinking,tools});
  await api.chat(gemini.id,{...localPolicy,ramo_work_mode:'off',messages:prompt,max_completion_tokens:2048});
  await api.chat(custom.id,{messages:prompt,max_completion_tokens:2048,reasoning_effort:'high',top_k:20,chat_template_kwargs:{enable_thinking:true},stream_options:{include_usage:false}});
  assert.equal(requests[0].headers['x-api-key'],fixtureKey);
  assert.equal(requests[0].headers['anthropic-version'],'2023-06-01');
  assert.deepEqual(requests[0].body.thinking,thinking);
  assert.equal(requests[0].body.max_tokens,2048);
  assert.equal(requests[1].body.reasoning_effort,'none');
  assert.equal(requests[1].body.max_tokens,2048);
  assert.equal(requests[1].body.max_completion_tokens,undefined);
  assert.equal(requests[2].endpoint,'http://127.0.0.1:18081/custom/v2/chat/completions');
  assert.equal(requests[2].headers['x-api-key'],fixtureKey);
  assert.equal(requests[2].body.max_completion_tokens,2048);
  assert.equal(requests[2].body.reasoning_effort,'high');
  assert.equal(requests[2].body.top_k,20);
  assert.deepEqual(requests[2].body.chat_template_kwargs,{enable_thinking:true});
  assert.deepEqual(requests[2].body.stream_options,{include_usage:false});
});

test('saved AgentRouter uses its native Responses API, including thinking, streamed tools, usage and tool output',async t=>{
  const requests=[];
  const api=store(t,async(endpoint,options)=>{
    const body=JSON.parse(options.body);
    requests.push({endpoint,headers:options.headers,body});
    if(!endpoint.endsWith('/v1/responses')||'messages' in body||'max_tokens' in body||'stream_options' in body||body.tools?.some(tool=>tool.function))return new Response('wrong protocol',{status:400});
    if(requests.length===2)return jsonResponse({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'Fixture result'}]}]});
    const tool={type:'function_call',id:'fc-fixture',name:'sample_lookup',call_id:'call-fixture',arguments:''};
    return sseResponse([
      {type:'response.reasoning_summary_text.delta',delta:'Choosing a call'},
      {type:'response.output_item.added',item:tool},
      {type:'response.function_call_arguments.delta',item_id:tool.id,delta:'{"x"'},
      {type:'response.function_call_arguments.delta',item_id:tool.id,delta:':1}'},
      {type:'response.completed',response:{status:'completed',output:[{...tool,arguments:'{"x":1}'}],usage:{input_tokens:13,output_tokens:4,total_tokens:17}}},
    ]);
  });
  await api.setKnown('agentrouter',fixtureKey);
  const model=await api.save({provider:'agentrouter',name:'Responses profile',model:'model-fixture'});
  const chunks=[];
  const result=await api.chat(model.id,{...localPolicy,messages:prompt,tools,tool_choice:{type:'function',function:{name:'sample_lookup'}},reasoning_effort:'high',max_completion_tokens:2048,stream_options:{include_usage:true}},{onChunk:chunk=>chunks.push(chunk)});
  const done=[];
  await api.knownResponsesChat('agentrouter',{model:'model-fixture',messages:[
    ...prompt,
    {role:'assistant',content:'',tool_calls:[{id:'call-fixture',function:{name:'sample_lookup',arguments:'{"x":1}'}}]},
    {role:'tool',tool_call_id:'call-fixture',content:'fixture payload'},
  ]},{onChunk:chunk=>done.push(chunk)});
  assert.deepEqual(requests[0].body.reasoning,{effort:'high'});
  assert.equal(requests[0].body.max_output_tokens,2048);
  assert.deepEqual(requests[0].body.tool_choice,{type:'function',name:'sample_lookup'});
  assert.equal(chunks[0].choices[0].delta.reasoning_content,'Choosing a call');
  const calls=chunks.flatMap(chunk=>chunk.choices[0].delta.tool_calls||[]);
  assert.equal(calls[0].id,'call-fixture');
  assert.equal(calls.map(call=>call.function.arguments).join(''),'{"x":1}');
  assert.deepEqual(result,{usage:{prompt_tokens:13,completion_tokens:4,total_tokens:17},finish_reason:'tool_calls'});
  assert.deepEqual(requests[1].body.input.at(-1),{type:'function_call_output',call_id:'call-fixture',output:'fixture payload'});
  assert.equal(done[0].choices[0].delta.content,'Fixture result');
});

test('provider stream errors report the failure without echoing a saved credential',async t=>{
  const api=store(t,async()=>sseResponse([{error:{message:'Failed '+fixtureKey}}]));
  const model=await api.save({provider:'openai',name:'Fixture',model:'gpt-test',apiKey:fixtureKey});
  await assert.rejects(api.chat(model.id,{messages:prompt}),error=>/Failed/.test(error.message)&&!error.message.includes(fixtureKey));
});

test('packaged desktop Setup probe and real message pass the same strict local API mock',async t=>{
  const profile=temp(t),dataDir=path.join(profile,'work');
  const nativeApp=path.join(profile,'resources','app'),runtime=path.join(nativeApp,'work');
  // Actual built worker; host Node substitutes for the Windows executable.
  const built=fileURLToPath(new URL('../app/work/',import.meta.url));
  fs.mkdirSync(path.join(runtime,'node'),{recursive:true});
  const link=(source,destination)=>{
    const directory=fs.statSync(source).isDirectory();
    if(process.platform==='win32'&&!directory)fs.copyFileSync(source,destination);
    else fs.symlinkSync(source,destination,directory?'junction':'file');
  };
  link(process.execPath,path.join(runtime,'node','node.exe'));
  for(const entry of fs.readdirSync(built))if(entry!=='node')link(path.join(built,entry),path.join(runtime,entry));
  const requests=[],allowed=new Set(['model','messages','tools','stream','max_tokens']);
  const mock=http.createServer(async(req,res)=>{
    try{
      const body=await readBody(req);requests.push({body,headers:req.headers});
      if(req.url!=='/v1/chat/completions'||req.headers['content-type']!=='application/json'||req.headers['x-api-key']!==fixtureKey||
          Object.keys(body).some(key=>!allowed.has(key))||body.max_tokens<0){
        res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'strict mock rejected provider request'}}));return;
      }
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.end(sse([packet({content:body.tools?.length?'Real fixture reply.':'Setup fixture reply.'},'stop')]));
    }catch(error){res.writeHead(500);res.end(String(error.message));}
  });
  await listen(mock);
  t.after(()=>{mock.closeAllConnections();mock.close();});
  const appDirBefore=process.env.RAMO_APP_DIR,modeBefore=process.env.RAMO_APP_MODE;
  // The temporary fixture uses the portable config mode so the Linux test
  // and child worker need neither Windows DPAPI nor any real credential.
  process.env.RAMO_APP_DIR=nativeApp;
  process.env.RAMO_APP_MODE='personal';
  t.after(()=>{restore('RAMO_APP_DIR',appDirBefore);restore('RAMO_APP_MODE',modeBefore);});
  const api=new RamoApiProviders({filePath:path.join(profile,'api-providers.json'),env:{}});
  const model=await api.save({provider:'openai-compatible',endpoint:'http://127.0.0.1:'+mock.address().port+'/v1',auth:'x-api-key',name:'Strict test model',model:'strict-test',apiKey:fixtureKey});
  const probe=[];
  await api.chat(model.id,{messages:prompt,max_tokens:2048},{onChunk:chunk=>probe.push(chunk)});
  assert.equal(probe[0].choices[0].delta.content,'Setup fixture reply.');
  api.saveSetup({complete:true,tiers:{fast:'api:'+model.id}});
  const token=randomUUID(),gateway=createRamoWeb({dataDir,token});
  await listen(gateway.server);
  fs.mkdirSync(path.dirname(location(dataDir)),{recursive:true});
  fs.writeFileSync(location(dataDir),JSON.stringify({version:1,pid:process.pid,token,port:gateway.server.address().port}));
  const app=Object.assign(new EventEmitter(),{isPackaged:true,getPath:()=>profile});
  const handlers=new Map();
  installWork({app,ipcMain:{handle:(name,handler)=>handlers.set(name,handler)},isProjectSender:()=>true,getWindow:()=>null});
  try{
    const selected='api:'+model.id;
    const result=await handlers.get('ramo:work:request')({},'assign',{chatId:'main',
      owner:{key:'main',cwd:path.join(dataDir,'assistant'),mode:'assistant',model:selected,thinking:'on',memoryIsolation:true},
      input:{model:selected,thinking:'on',text:'Say hello from real chat.'},
    });
    const assistant=result.messages.at(-1);
    assert.equal(assistant.stopReason,'stop',JSON.stringify(assistant));
    assert.equal(assistant.content[0].text,'Real fixture reply.');
    assert.equal(requests[0].body.model,'strict-test');
    assert.equal(requests[1].body.model,'strict-test');
    assert.ok(requests[1].body.tools.some(tool=>tool.type==='function'));
  }finally{
    app.emit('before-quit');gateway.server.closeAllConnections();gateway.server.close();
    await gateway.service.close();gateway.attachments.cleanup();gateway.unboundLauncher.close();
  }
});
