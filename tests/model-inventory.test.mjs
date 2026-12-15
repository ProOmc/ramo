import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { createRamoWeb } from '../src/web/server.cjs';
import { installWork } from '../src/runtime/main.cjs';
import { location } from '../src/runtime/agent-controller.cjs';
import { readOllamaInventory, normalizeModelList, localOllamaChatName } from '../src/runtime/ollama-inventory.cjs';
import { configuredModels } from '../src/runtime/model-catalogue.cjs';
import { pickOllamaStarter } from '../src/runtime/ollama-tier-defaults.cjs';
import { upsertEntries } from '../src/runtime/shared-chats.cjs';

const require = createRequire(import.meta.url);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => { server.closeAllConnections();server.close(); };
const userData = () => fs.mkdtempSync(path.join(os.tmpdir(),'ramo-ollama-inventory-'));
const model = name => ({name,details:{family:'fixture',parameter_size:'1B'},size:10});
const cloud=()=>({name:'gemma4:cloud',remote_model:'gemma4',remote_host:'https://ollama.com',capabilities:['completion']});
const embedding=()=>({name:'nomic-embed-text',capabilities:['embedding']});
class ModelWorker extends EventEmitter {
  prompts=[];
  async request(method,p={}) {
    if(method==='sessions') return [];
    if(method==='open') return (this.state={...p,sessionId:p.sessionId || randomUUID(),messages:[]});
    if(method==='prompt') {
      this.prompts.push({model:p.model,text:p.text});
      return {...this.state,messages:[{role:'assistant',content:[{type:'text',text:'Works.'}]}]};
    }
    throw Error('Unexpected worker method '+method);
  }
}

test('packaged-default desktop first turn and picker share Ollama discovery with setup and phone', async () => {
  const profile=userData(), dataDir=path.join(profile,'work'), config=path.join(profile,'api-providers.json');
  const installed=['tinyllama:1.1b-chat','smollm2:360m','lfm3:1.7b','qwen3.5:4b','qwen3.5:9b'];
  const ollama=http.createServer((req,res) => {
    assert.equal(req.url,'/api/tags');
    res.end(JSON.stringify({models:[...installed.map(model),cloud(),embedding()]}));
  });
  await listen(ollama);
  const port=ollama.address().port, token=randomUUID();
  fs.writeFileSync(config,JSON.stringify({version:1,providers:[],setup:{complete:true,ollamaPort:port,tiers:{fast:installed[0]}}}));
  const worker=new ModelWorker(), gateway=createRamoWeb({dataDir,token,service:worker});
  await listen(gateway.server);
  const agentPort=gateway.server.address().port;
  fs.mkdirSync(path.dirname(location(dataDir)),{recursive:true});
  fs.writeFileSync(location(dataDir),JSON.stringify({version:1,pid:process.pid,token,port:agentPort}));
  const app=Object.assign(new EventEmitter(),{isPackaged:true,getPath:()=>profile});
  const ipcHandlers=new Map();
  const installedDesktop=installWork({app,ipcMain:{handle:(name,handler)=>ipcHandlers.set(name,handler)},isProjectSender:()=>true,getWindow:()=>null});
  const desktopRequest=(route,params)=>ipcHandlers.get('ramo:work:request')({},route,params);
  try {
    const setup=await readOllamaInventory(port);
    const models=await desktopRequest('models',{refresh:true});
    // Personal builds append their preset engine rows after the configured
    // Ollama models; public builds (no private bench table) expose exactly
    // the configured+installed list. Both must contain every installed model.
    const hasPresets=fs.existsSync(new URL('../src/runtime/self-eval-pc-models.cjs',import.meta.url));
    if(hasPresets) for(const name of installed) assert.ok(models.some(row=>row.model===name),`installed chat model ${name} is listed`);
    else assert.deepEqual(models.map(row=>row.model).sort(),[...installed].sort());
    assert.equal(setup.models.length,installed.length+2);
    assert.equal(setup.models.find(row=>row.name===cloud().name).remote_host,'https://ollama.com');
    assert.ok(!models.some(row=>[cloud().name,embedding().name].includes(row.model)));
    assert.equal(models[0].model,'tinyllama:1.1b-chat');
    assert.equal(models[0].tier,'fast');
    if(!hasPresets) assert.ok(models.every(row=>row.port===port && row.installed));
    const assistant=path.join(dataDir,'assistant');
    const ask=(name,id)=>desktopRequest('assign',{chatId:id,owner:{key:id,cwd:assistant,mode:'assistant',model:name},input:{text:'Hello',model:name}});
    await assert.rejects(ask(cloud().name,'no-cloud'),/Model unavailable/);
    await assert.rejects(ask(embedding().name,'no-embedding'),/Model unavailable/);
    const first=await ask('tinyllama:1.1b-chat','first');
    assert.equal(first.messages[0].content[0].text,'Works.');
    await ask('lfm3:1.7b','alternate');
    assert.deepEqual(worker.prompts.map(row=>row.model),['ollama:tinyllama:1.1b-chat','ollama:lfm3:1.7b']);
    const pick=await desktopRequest('selectModel',{chatId:'first',model:'ollama:qwen3.5:9b',expectedRevision:0});
    assert.equal(pick.revision,1);
    assert.equal(pick.name,'qwen3.5:9b');
    // A late snapshot from before the click cannot restore the Fast tier.
    await ipcHandlers.get('ramo:chats:mirror')({},[{id:'first',revision:0,model:'qwen3.5:4b',updated:pick.updated+20}]);
    await assert.rejects(desktopRequest('selectModel',{chatId:'first',model:'qwen3.5:4b',expectedRevision:0}),/changed on another device/);
    const stored=JSON.parse(fs.readFileSync(path.join(dataDir,'chats.json'),'utf8')).chats.find(row=>row.id==='first');
    assert.equal(stored.model,'ollama:qwen3.5:9b');
    // The first send after the click succeeds with the revision returned
    // by the selection itself, without relying on the background mirror.
    const afterPick=await desktopRequest('assign',{chatId:'first',owner:{key:'first',cwd:assistant,mode:'assistant',model:pick.model,revision:pick.revision},input:{text:'Using 9B',model:pick.model}});
    assert.equal(afterPick.messages[0].content[0].text,'Works.');
    assert.equal(worker.prompts.at(-1).model,'ollama:qwen3.5:9b');
    const boot=await fetch('http://127.0.0.1:'+agentPort+'/api/bootstrap',{headers:{Authorization:'Bearer '+token}}).then(r=>r.json());
    assert.deepEqual(boot.models.map(row=>row.id),models.map(row=>row.id));
    installed.splice(0,1);
    const refreshed=await desktopRequest('models',{refresh:true});
    assert.ok(!refreshed.some(row=>row.id==='ollama:tinyllama:1.1b-chat'));
    await assert.rejects(ask('tinyllama:1.1b-chat','removed'),/Model unavailable/);
    assert.equal(worker.prompts.length,3);
    assert.equal(typeof installedDesktop.models,'function');
  } finally {
    app.emit('before-quit');
    close(gateway.server);close(ollama);
    gateway.attachments.cleanup();gateway.unboundLauncher.close();
  }
});

test('manager checks the same inventory and never wakes an empty or missing Ollama model', async () => {
  const profile=userData(), requests=[];
  const ollama=http.createServer(async (req,res)=>{
    if(req.url==='/api/tags'){res.end(JSON.stringify({models:[model('tinyllama:1.1b-chat'),cloud(),embedding()]}));return;}
    if(req.url==='/api/version'){res.end(JSON.stringify({version:'0.40.6'}));return;}
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    res.end('{}');
  });
  await listen(ollama);
  const port=ollama.address().port;
  const module={exports:{}}, code=fs.readFileSync(new URL('../src/native/model-manager.js',import.meta.url),'utf8');
  const stub=name=>{
    if(name==='electron')return {app:{getPath:()=>profile}};
    if(name==='./work/ollama-inventory.cjs')return require('../src/runtime/ollama-inventory.cjs');
    if(name==='./work/ollama-tier-defaults.cjs')return require('../src/runtime/ollama-tier-defaults.cjs');
    if(name.startsWith('./'))return {};
    return require(name);
  };
  vm.runInNewContext(code,{module,require:stub,process,Buffer},{filename:'model-manager.js'});
  const manager=new module.exports.ModelManager({getOllamaPort:()=>port});
  manager.profiles=()=>[manager.get('ollama')];
  try {
    assert.equal(manager.get('ollama').port,port);
    await assert.rejects(manager.wake('ollama'),/Choose an installed model/);
    await assert.rejects(manager.wake('ollama','missing'),/not installed/);
    const status=(await manager.status()).find(row=>row.id==='ollama');
    assert.ok(status.ollamaModels.find(row=>row.name===cloud().name).remote);
    assert.equal(status.ollamaModels.find(row=>row.name===embedding().name).localChat,false);
    await assert.rejects(manager.wake('ollama',cloud().name),/runs remotely/);
    await assert.rejects(manager.wake('ollama',embedding().name),/not a chat model/);
    assert.deepEqual(requests,[]);
    await manager.wake('ollama','tinyllama:1.1b-chat');
    assert.deepEqual(requests,[{model:'tinyllama:1.1b-chat:local',prompt:'',stream:false,keep_alive:'10m'}]);
  } finally { close(ollama); }
});

test('remote metadata, explicit cloud suffixes and specialist capabilities never become local defaults', async () => {
  const local={name:'registry.example:5000/cloud-team/vision:4b-cloud-ready',capabilities:['completion','vision']};
  const cloudAlias={...cloud(),name:'my-fast:latest'};
  const fixtures=[cloudAlias,{name:'gemma4:cloud'},{name:'gpt-oss:120b-cloud'},embedding(),{name:'custom-encoder',capabilities:['embedding']},local];
  const models=normalizeModelList(fixtures);
  const inventory={online:true,port:12345,models};
  assert.equal(models.find(row=>row.name===cloudAlias.name).remote_model,'gemma4');
  assert.deepEqual(models.find(row=>row.name===local.name).capabilities,['completion','vision']);
  assert.equal(pickOllamaStarter(models),local.name);
  const catalogue=configuredModels({inventory,ollamaPort:inventory.port,tierModels:{fast:cloudAlias.name,smart:embedding().name,superSmart:local.name}});
  assert.deepEqual(catalogue.map(row=>row.model),[local.name]);
  assert.equal(catalogue[0].vision,true);
  const version=async()=>Response.json({version:'0.40.6'});
  const legacy=async()=>Response.json({version:'0.18.0'});
  await assert.rejects(localOllamaChatName(inventory.port,cloudAlias.name,{inventory,fetchImpl:version}),/runs remotely/);
  await assert.rejects(localOllamaChatName(inventory.port,embedding().name,{inventory,fetchImpl:version}),/not a chat model/);
  assert.equal(await localOllamaChatName(inventory.port,local.name,{inventory,fetchImpl:version}),local.name+':local');
  assert.equal(await localOllamaChatName(inventory.port,local.name,{inventory,fetchImpl:legacy}),local.name);
});

test('real gateway Ollama transport rechecks cached aliases before any inference request', async () => {
  const profile=userData(), dataDir=path.join(profile,'work'), seen=[];
  const local='local-chat:latest';
  let nowRemote=false;
  let version='0.40.6';
  const ollama=http.createServer(async (req,res)=>{
    if(req.url==='/api/tags'){
      res.end(JSON.stringify({models:[nowRemote?{...cloud(),name:local}:model(local),cloud(),embedding()]}));
      return;
    }
    if(req.url==='/api/version'){res.end(JSON.stringify({version}));return;}
    assert.equal(req.url,'/api/chat');
    let body='';for await(const chunk of req)body+=chunk;
    seen.push(JSON.parse(body).model);
    res.end('{"message":{"content":"Hello"},"done":true}\n');
  });
  await listen(ollama);
  const port=ollama.address().port, token=randomUUID();
  fs.writeFileSync(path.join(profile,'api-providers.json'),JSON.stringify({version:1,providers:[],setup:{complete:true,ollamaPort:port,tiers:{fast:local}}}));
  const gateway=createRamoWeb({dataDir,token});
  await listen(gateway.server);
  try {
    const records=await fetch('http://127.0.0.1:'+gateway.server.address().port+'/api/models',{headers:{Authorization:'Bearer '+token}}).then(r=>r.json());
    const selected=records.find(row=>row.model===local);
    assert.ok(selected);
    const parts=[], body={messages:[{role:'user',content:'Hello'}]};
    const opts={signal:new AbortController().signal,onChunk:chunk=>parts.push(chunk)};
    await gateway.service.chat(selected,body,opts);
    assert.equal(parts[0].choices[0].delta.content,'Hello');
    assert.deepEqual(seen,[local+':local']);
    nowRemote=true;
    await assert.rejects(gateway.service.chat(selected,body,opts),/runs remotely/);
    assert.deepEqual(seen,[local+':local']);
    version='0.18.0';
    nowRemote=false;
    await gateway.service.chat(selected,body,opts);
    nowRemote=true;
    await assert.rejects(gateway.service.chat(selected,body,opts),/runs remotely/);
    assert.deepEqual(seen,[local+':local',local]);
  } finally {
    close(gateway.server);close(ollama);
    gateway.attachments.cleanup();gateway.unboundLauncher.close();
  }
});

test('missing or remote saved selections do not silently switch a conversation to a cloud API', async () => {
  const profile=userData(), dataDir=path.join(profile,'work'), token=randomUUID();
  const local='local-chat:latest', alias='once-local:latest';
  const worker=new ModelWorker();
  const ollama=http.createServer((req,res)=>{
    assert.equal(req.url,'/api/tags');
    res.end(JSON.stringify({models:[model(local),{...cloud(),name:alias}]}));
  });
  await listen(ollama);
  fs.writeFileSync(path.join(profile,'api-providers.json'),JSON.stringify({
    version:1,
    providers:[{id:'api-fake',name:'Optional cloud',model:'fake-model',provider:'openai'}],
    setup:{complete:true,ollamaPort:ollama.address().port,tiers:{fast:alias,smart:'api:api-fake'}},
  }));
  const gateway=createRamoWeb({dataDir,token,service:worker});
  await listen(gateway.server);
  const req=async (path,body)=>{
    const response=await fetch('http://127.0.0.1:'+gateway.server.address().port+path,{
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      ...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),
    });
    return {ok:response.ok,data:await response.json()};
  };
  try {
    const initial=await req('/api/chats');
    // Personal builds carry preset engine rows (their fast preset is the
    // default); public builds resolve the configured local chat model.
    // Either way the initial model must not be the saved cloud profile.
    const hasPresets=fs.existsSync(new URL('../src/runtime/self-eval-pc-models.cjs',import.meta.url));
    assert.equal(initial.data[0].model,hasPresets?'fast':'ollama:'+local);
    upsertEntries(dataDir,[{id:'main',title:'Existing conversation',model:'ollama:'+alias}]);
    const saved=await req('/api/chats');
    assert.equal(saved.data[0].model,'ollama:'+alias);
    const reply=await req('/api/chat',{chatId:'main',text:'Hello'});
    assert.equal(reply.ok,false);
    assert.match(reply.data.error,/unavailable/i);
    assert.deepEqual(worker.prompts,[]);
  } finally {
    close(gateway.server);close(ollama);
    gateway.attachments.cleanup();gateway.unboundLauncher.close();
  }
});
