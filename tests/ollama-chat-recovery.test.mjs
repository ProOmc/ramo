import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRamoWeb } from '../src/web/server.cjs';
import { location } from '../src/runtime/agent-controller.cjs';
import { installWork } from '../src/runtime/main.cjs';
import { ollamaChat } from '../src/runtime/ollama.cjs';
import { streamResponse } from '../build/model-client.js';

const listen = server => new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const close = server => {server.closeAllConnections();server.close();};
const readBody = async req => { let body='';for await(const buf of req)body+=buf;return JSON.parse(body); };
const event = (res,packet) => res.write(JSON.stringify(packet)+'\n');
const model='smollm2:135m';

test('packaged default desktop can talk to the Setup-tested Ollama tag; blank answer is a failed task', async () => {
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'ramo-desktop-chat-')), dataDir=path.join(profile,'work');
  const nativeApp=path.join(profile,'resources','app'), runtime=path.join(nativeApp,'work');
  // Use the packaged worker bundle and scripted launcher, substituting this
  // platform's Node for the Windows executable only.
  const built=fileURLToPath(new URL('../app/work/',import.meta.url));
  fs.mkdirSync(path.join(runtime,'node'),{recursive:true});
  const link=(source,destination)=>{
    const directory=fs.statSync(source).isDirectory();
    if(process.platform==='win32'&&!directory)fs.copyFileSync(source,destination);
    else fs.symlinkSync(source,destination,directory?'junction':'file');
  };
  link(process.execPath,path.join(runtime,'node','node.exe'));
  for(const entry of fs.readdirSync(built))if(entry!=='node')link(path.join(built,entry),path.join(runtime,entry));
  const requests=[];
  const mock=http.createServer(async (req,res)=>{
    if(req.url==='/api/tags'){res.end(JSON.stringify({models:[{name:model}]}));return;}
    if(req.url==='/api/version'){res.end(JSON.stringify({version:'0.40.6'}));return;}
    assert.equal(req.url,'/api/chat');
    const payload=await readBody(req);requests.push(payload);
    assert.equal(payload.model, model+':local');
    if(Object.hasOwn(payload,'think')){
      res.writeHead(400);res.end(JSON.stringify({error:`"${model}" does not support thinking`}));return;
    }
    if(payload.tools?.length){
      res.writeHead(400);res.end(JSON.stringify({error:`"${model}" does not support tools`}));return;
    }
    const blank=payload.messages.at(-1).content.includes('Test empty');
    event(res,{message:{role:'assistant',content:blank?'   ':'Hi from SmolLM.'},done:false});
    event(res,{message:{role:'assistant',content:''},done:true,done_reason:'stop',eval_count:4});
    res.end();
  });
  await listen(mock);
  const ollamaPort=mock.address().port, token=randomUUID();
  fs.writeFileSync(path.join(profile,'api-providers.json'),JSON.stringify({version:1,providers:[],setup:{tiers:{fast:model},complete:true,ollamaPort}}));
  const appDirBefore=process.env.RAMO_APP_DIR;
  process.env.RAMO_APP_DIR=nativeApp;
  const gateway=createRamoWeb({dataDir,token});
  await listen(gateway.server);
  fs.mkdirSync(path.dirname(location(dataDir)),{recursive:true});
  fs.writeFileSync(location(dataDir),JSON.stringify({version:1,pid:process.pid,token,port:gateway.server.address().port}));
  const app=Object.assign(new EventEmitter(),{isPackaged:true,getPath:()=>profile});
  const handlers=new Map();
  installWork({app,ipcMain:{handle:(name,handler)=>handlers.set(name,handler)},isProjectSender:()=>true,getWindow:()=>null});
  const send=text=>handlers.get('ramo:work:request')({},'assign',{chatId:'main',
    owner:{key:'main',cwd:path.join(dataDir,'assistant'),mode:'assistant',model:'ollama:'+model,thinking:'on',memoryIsolation:true},
    input:{model:'ollama:'+model,thinking:'on',text},
  });
  try{
    const first=await send('Hello');
    const final=first.messages.at(-1);
    assert.equal(final.stopReason,'stop');
    assert.equal(final.content[0].text,'Hi from SmolLM.');
    assert.deepEqual(requests.map(row=>[row.think,!!row.tools?.length]),[[true,true],[undefined,true],[undefined,false]]);
    assert.match(requests.at(-1).messages[0].content,/text-only mode/);
    const failed=await send('Test empty');
    assert.equal(failed.messages.at(-1).stopReason,'error');
    assert.match(failed.messages.at(-1).errorMessage,/returned no text/);
    assert.equal(gateway.tasks.list().find(row=>row.text==='Test empty').status,'failed');
    assert.equal(requests.length,4,'Known capability mismatches are not retried on each turn.');
  } finally {
    app.emit('before-quit');close(gateway.server);close(mock);
    await gateway.service.close();
    gateway.attachments.cleanup();gateway.unboundLauncher.close();
    if(appDirBefore===undefined)delete process.env.RAMO_APP_DIR;else process.env.RAMO_APP_DIR=appDirBefore;
  }
});

test('does-not-support-thinking is not replayed after a tool packet or partial reply',async()=>{
  for(const message of [{content:'Partial reply'},{tool_calls:[{function:{name:'list_files',arguments:{}}}]}]){
    let requests=0;
    const server=http.createServer(async(req,res)=>{
      await readBody(req);requests++;
      event(res,{message,done:false});
      event(res,{error:`"${model}" does not support thinking`});
      res.end();
    });
    await listen(server);
    const chunks=[];
    try{
      await assert.rejects(ollamaChat({model,port:server.address().port},{messages:[],tools:[{type:'function'}],chat_template_kwargs:{enable_thinking:true}},{onChunk:chunk=>chunks.push(chunk)}),/does not support thinking/);
      assert.equal(requests,1);assert.equal(chunks.length,1);
    }finally{close(server)}
  }
});

test('a tool-only assistant message is valid but a thinking-only terminal response is not an answer',async()=>{
  for(const [delta,reason,expected] of [
    [{tool_calls:[{index:0,id:'call-test',type:'function',function:{name:'list_files',arguments:'{}'}}]},'tool_calls','toolUse'],
    [{reasoning_content:'Silent reasoning only'},'stop','error'],
  ]){
    const server=http.createServer((req,res)=>{
      req.resume();
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.end('data: '+JSON.stringify({choices:[{delta,finish_reason:reason}]})+'\n\ndata: [DONE]\n\n');
    });
    await listen(server);
    try{
      const result=await streamResponse({profile:{id:'fixture',model:'fixture',context:4096,label:'Fixture',vision:false,outputTokens:50},messages:[{role:'user',content:'Hi'}]},{baseUrl:`http://127.0.0.1:${server.address().port}/v1`,token:'test'}).result();
      assert.equal(result.stopReason,expected);
    }finally{close(server)}
  }
});
