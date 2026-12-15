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
import { readOllamaInventory } from '../src/runtime/ollama-inventory.cjs';

const require = createRequire(import.meta.url);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => { server.closeAllConnections();server.close(); };
const userData = () => fs.mkdtempSync(path.join(os.tmpdir(),'ramo-ollama-inventory-'));
const model = name => ({name,details:{family:'fixture',parameter_size:'1B'},size:10});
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
    res.end(JSON.stringify({models:installed.map(model)}));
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
    if(hasPresets) for(const name of setup.models.map(row=>row.name)) assert.ok(models.some(row=>row.model===name),`installed model ${name} is listed`);
    else assert.deepEqual(models.map(row=>row.model).sort(),setup.models.map(row=>row.name).sort());
    assert.equal(models[0].model,'tinyllama:1.1b-chat');
    assert.equal(models[0].tier,'fast');
    if(!hasPresets) assert.ok(models.every(row=>row.port===port && row.installed));
    const assistant=path.join(dataDir,'assistant');
    const ask=(name,id)=>desktopRequest('assign',{chatId:id,owner:{key:id,cwd:assistant,mode:'assistant',model:name},input:{text:'Hello',model:name}});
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
    if(req.url==='/api/tags'){res.end(JSON.stringify({models:[model('tinyllama:1.1b-chat')]}));return;}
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
    if(name.startsWith('./'))return {};
    return require(name);
  };
  vm.runInNewContext(code,{module,require:stub,process,Buffer},{filename:'model-manager.js'});
  const manager=new module.exports.ModelManager({getOllamaPort:()=>port});
  try {
    assert.equal(manager.get('ollama').port,port);
    await assert.rejects(manager.wake('ollama'),/Choose an installed model/);
    await assert.rejects(manager.wake('ollama','missing'),/not installed/);
    assert.deepEqual(requests,[]);
    await manager.wake('ollama','tinyllama:1.1b-chat');
    assert.deepEqual(requests,[{model:'tinyllama:1.1b-chat',prompt:'',stream:false,keep_alive:'10m'}]);
  } finally { close(ollama); }
});
