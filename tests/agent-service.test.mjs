import { modelPresets } from './fixtures/model-presets.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { createRamoWeb, probe } from '../src/web/server.cjs';
import { createTasks } from '../src/runtime/task-manager.cjs';
import { migrate,connect } from '../src/runtime/agent-controller.cjs';
import { createWebTools } from '../src/web/web-tools.cjs';

const temp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'ramo-agent-test-'));
test('migration is repeatable and preserves the original registry and legacy scopes',()=>{
 const dir=temp(),file=path.join(dir,'chats.json'),data={chats:[{id:'main'},{id:'old'},{id:'dm'},{id:'selected',memoryIsolation:false}]};
 fs.writeFileSync(file,JSON.stringify(data));fs.writeFileSync(path.join(dir,'discord-channels.json'),JSON.stringify({channel:'dm'}));
 migrate(dir);migrate(dir);
 const marker=JSON.parse(fs.readFileSync(path.join(dir,'service','migration-v1.json')));
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(marker.backup,'chats.json'))),data);
 assert.deepEqual(JSON.parse(fs.readFileSync(file)).chats.map(c=>c.memoryIsolation),[false,true,false,false]);
});
test('recovery holds preparing, running and queued work until the owner decides',async()=>{
 const root=temp(),q=createTasks(root),never=()=>new Promise(()=>{});
 q.submit({requestId:'a',chatId:'A',payload:{text:'keep me'}},never);
 q.submit({requestId:'b',chatId:'B'},never);
 await wait(1);
 assert.equal(q.active.status,'preparing');
 q.observe({type:'agent_start',sessionId:'A'});
 q.observe({type:'tool_execution_start',toolName:'write',args:{path:'x'}});
 const recovered=createTasks(root);
 assert.equal(recovered.active,null);
 assert.deepEqual(recovered.list().map(t=>t.status),['interrupted','interrupted']);
 const a=recovered.get(q.active.id);assert.equal(a.inFlight,'write');assert.equal(recovered.payload(a.id).text,'keep me');
 recovered.control(a.id,'dismiss');assert.equal(createTasks(root).get(a.id).status,'cancelled');
});
test('queue priority, cancellation, retry identity and partial result',async()=>{
 const q=createTasks(temp()),order=[];let finish;
 const a=q.submit({requestId:'a',chatId:'one'},()=>new Promise(r=>{finish=r}));
 const add=id=>q.submit({requestId:id,chatId:'one'},async()=>{order.push(id);return {state:{messages:[{role:'assistant',stopReason:'length'}]}}});
 const b=add('b'),c=add('c'),d=add('d');await wait(1);
 assert.equal(add('c'),c);
 const id=key=>q.list().find(t=>t.requestId===key).id;
 q.control(id('d'),'prioritize');
 q.control(id('b'),'stop');await assert.rejects(b,/Cancelled/);
 finish({text:'A'});await Promise.all([a,c,d]);assert.deepEqual(order,['d','c']);
 assert.equal(q.get(id('d')).status,'partial');
 assert.throws(()=>q.submit({requestId:'a',chatId:'two'},async()=>{}),/another chat/);
 assert.deepEqual(await add('a'),{text:'A'});
});
test('complete reports require evidence read by this task and persist beyond 40 records',async()=>{
 const dir=temp(),tools=createWebTools(async()=>{throw Error('network disabled')},dir);
 const url='https://example.org/source',report={title:'Original',report:'Claims',status:'complete',sources:[url]};
 await assert.rejects(tools.execute('research_publish',{...report,sources:[]},{}),/Read each/);
 await assert.rejects(tools.execute('research_publish',report,{evidence:{[url]:'found'}}),/Read each/);
 await assert.rejects(tools.execute('research_publish',report,{}),/Only cite/);
 const task={id:'task',evidence:{[url]:'read'}};
 for(let i=0;i<42;i++)await tools.execute('research_publish',{...report,title:String(i)},task);
 const rows=JSON.parse(fs.readFileSync(path.join(dir,'research.json')));assert.equal(rows.length,42);assert.equal(rows[0].taskId,'task');assert.equal(new Set(rows.map(r=>r.id)).size,42);
});

class TestWorker extends EventEmitter{
 sessions=new Map();active=null;peak=0;count=0;calls=[];
 async request(method,p={}){
  if(method==='sessions')return [...this.sessions.values()];
  if(method==='open'){
   assert.equal(this.count,0,'open during generation');
   const id=p.sessionId||randomUUID();
   this.active={...p,sessionId:id};this.sessions.set(id,{id,cwd:p.cwd,messageCount:1,firstMessage:p.key,created:new Date(),modified:new Date()});return this.active;
  }
  if(method==='changes')return [];
  if(method==='abort'){this.release?.();return {}}
  if(method==='prompt'&&p.queue==='steer'){this.steer=p.text;return {}}
  if(method==='prompt'){
   const owner=this.active;this.peak=Math.max(this.peak,++this.count);this.calls.push([owner.key,p.text]);
   this.emit('event',{type:'agent_start',sessionId:owner.sessionId});
   if(p.text==='hold')await new Promise(r=>this.release=r);else await wait(1);
   this.count--;this.emit('event',{type:'agent_settled',sessionId:owner.sessionId});
   return {sessionId:owner.sessionId,messages:[{role:'assistant',content:[{type:'text',text:owner.key}]}]};
  }
  throw Error('unexpected '+method);
 }
}
test('100 interleaved HTTP turns, selection, stale settings, targeting, steering and abort',async()=>{
 const worker=new TestWorker(),root=temp(),token=randomUUID(),gateway=createRamoWeb({modelPresets,dataDir:root,token,service:worker});
 const {server,tasks}=gateway;
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const info={port:server.address().port,token};
 const post=(route,body)=>connect(info,'/api/'+route,body);
 try{
  const chats=await Promise.all([false,true].map(memoryIsolation=>post('chat/new',{model:'fast',memoryIsolation})));
  const [A,B]=chats.map(c=>c.chat.id);
  await assert.rejects(post('chat',{text:'no target'}),/Choose/);
  await assert.rejects(post('feed/run',{model:'fast'}),/Feed requires/);
  await assert.rejects(post('desktop',{method:'undo',params:{}}),/Select the target/);
  await assert.rejects(post('desktop',{method:'prompt',params:{text:'x'}}),/Choose a chat/);
  const turn=post('chat',{chatId:A,requestId:'hold',text:'hold'});
  for(let i=0;i<100&&!worker.release;i++)await wait(10);
  const task=tasks.active;assert.equal(task.chatId,A);
  assert.equal((await post('chat/select',{id:B})).activeId,B);
  await assert.rejects(post('abort',{taskId:'wrong'}),/Unknown/);
  await assert.rejects(post('chat',{chatId:B,taskId:task.id,queue:'steer',text:'wrong'}),/no longer/);
  await post('chat',{chatId:A,taskId:task.id,queue:'steer',text:'now'});
  assert.equal(worker.steer,'now');
  await post('abort',{taskId:task.id});await turn;assert.equal(task.status,'cancelled');
  const edit=await post('settings',{chatId:B,temperature:0.4,contextWindow:8192,expectedRevision:0});
  assert.equal(edit.chat.memoryIsolation,true);
  await assert.rejects(post('settings',{chatId:B,expectedRevision:0,thinking:'off'}),/Refresh/);
  await Promise.all(Array.from({length:100},async(_,i)=>{
    const id=i%2?A:B;
    const result=await post('chat',{chatId:id,text:'request-'+i,requestId:'test-'+i});
    assert.equal(result.messages[0].text,id);
    assert.equal(result.chat.memoryIsolation,id===B);
    if(id===B)assert.equal(result.chat.temperature,0.4);
  }));
  assert.equal(worker.peak,1);assert.equal(worker.calls.length,101);
  await post('chat',{chatId:B,requestId:'test-0',text:'request-0'});
  assert.equal(worker.calls.length,101);
 }finally{server.closeAllConnections();server.close();gateway.attachments.cleanup();gateway.unboundLauncher.close()}
});

test('X browser login probe separates empty, blocked, signed out, late hydration and timeline without actions',async()=>{
 const {createBrowserDriver}=await import('../src/feed/collector.cjs');
 for(const [httpStatus,text,status] of [[403,'','blocked'],[200,'','blank'],[200,'Happening now. Continue with Google','logged_out'],[200,'For you Following','logged_in'],[200,'For you','unknown']]){
  let reads=0;
  const driver=createBrowserDriver(async tool=>{
   if(tool==='navigate')return {httpStatus};
   assert.equal(tool,'read');return {text:++reads<2?'':text,title:''};
  },{pause:async()=>{}});
  const result=await driver.probeLogin();
  assert.equal(result.status,status);assert.equal(result.loggedIn,status==='logged_in');
 }
});

test('manual recovery resumes the original chat once, leaving unrelated work interrupted',async()=>{
 const root=temp(),q=createTasks(root),worker=new TestWorker(),id=randomUUID(),B=randomUUID(),token=randomUUID();
 const {upsertEntries}=await import('../src/runtime/shared-chats.cjs');
 upsertEntries(root,[{id,title:'original',model:'fast',cwd:root,mode:'project'},{id:B,title:'other',model:'fast',cwd:root}]);
 for(const chatId of [id,B])q.submit({source:'web',text:'resume this',model:'fast',cwd:root,chatId,payload:{text:'resume this'}},()=>new Promise(()=>{}));
 await wait(2);q.shutdown();
 const gateway=createRamoWeb({modelPresets,dataDir:root,token,service:worker}),{server,tasks}=gateway;
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const task=tasks.list().find(t=>t.chatId===id),route='/api/tasks/'+task.id+'/resume';
  const request=()=>connect({port:server.address().port,token},route,{});
  assert.equal(worker.calls.length,0);
  const responses=await Promise.allSettled([request(),request()]);
  assert.equal(responses.filter(r=>r.status==='fulfilled').length,1);
  for(let i=0;i<100&&!worker.calls.length;i++)await wait(5);
  assert.equal(worker.calls.length,1);assert.equal(worker.calls[0][0],id);
  assert.equal(tasks.list().find(t=>t.chatId===B).status,'interrupted');
 }finally{server.closeAllConnections();server.close();gateway.attachments.cleanup();gateway.unboundLauncher.close()}
});

test('phone readiness recognises the loaded Basalt pack and distinguishes loading', async () => {
 const {createServer}=await import('node:http');
 let status='loaded';
 const server=createServer((_req,res)=>res.end(JSON.stringify({data:[{id:'Qwen4-35B-A3B-Unbound v1.4',status:{value:status}}]})));
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try {
  const profile={id:'qwen4-basalt',model:'Qwen4-35B-A3B-NVFP4.basalt',port:server.address().port};
  assert.equal((await probe(profile)).ready,true);
  status='loading';
  assert.equal((await probe(profile)).ready,false);
 } finally {await new Promise(resolve=>server.close(resolve))}
});

test('Feed snapshot counts distinct pending posts and ignores a dead lock', async () => {
 const {readFeed}=await import('../src/runtime/feed-read.cjs');
 const root=temp();
 const queue=Array.from({length:90},(_,i)=>({post_id:String(i)}));
 fs.writeFileSync(path.join(root,'queue.jsonl'),[...queue,queue[0]].map(row=>JSON.stringify(row)).join('\n'));
 fs.writeFileSync(path.join(root,'seen.json'),JSON.stringify({'1':{status:'analyzed'},'not-queued':{status:'merged_into'}}));
 fs.writeFileSync(path.join(root,'items.jsonl'),JSON.stringify({post_id:'2'}));
 fs.writeFileSync(path.join(root,'.lock'),JSON.stringify({pid:2147483647}));
 const feed=readFeed(root);
 assert.equal(feed.counts.pending,88);
 assert.equal(feed.queue.length,80);
 assert.equal(feed.locked,false);
});


test('Feed starts Basalt inside its queued job and shares the loading stage', async () => {
 const root=temp(),token=randomUUID();
 let startup;
 const basaltLifecycle={
  async ensure(options){startup=options;await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));options.signal.throwIfAborted()},
  requireReady(){assert.fail('The report must start Basalt rather than require it upfront')},
  close(){},
 };
 const gateway=createRamoWeb({modelPresets,dataDir:root,token,service:new TestWorker(),basaltLifecycle});
 const {server,tasks}=gateway;
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const info={port:server.address().port,token};
 const request=(name,body)=>connect(info,'/api/'+name,body);
 try{
  const run=request('feed/run',{model:'qwen4-basalt'});
  for(let i=0;i<100&&!startup;i++)await wait(10);
  assert.ok(startup);
  assert.equal(typeof startup.beforeStart,'function');
  assert.equal(tasks.active.source,'feed');
  assert.equal((await request('feed')).job.phase,'loading-model');
  const id=tasks.active.id;
  await request('tasks/'+id+'/stop',{});
  const result=await run;
  assert.equal(result.status,'error');
  assert.equal(tasks.get(id).status,'cancelled');
 }finally{server.closeAllConnections();server.close();gateway.attachments.cleanup();gateway.unboundLauncher.close()}
});


test('public gateway uses saved arbitrary Ollama tag and port, then reconciles one accepted phone turn', async () => {
  const root=temp(), dataDir=path.join(root,'work'), token=randomUUID(), worker=new TestWorker();
  const config=path.join(root,'api-providers.json');
  const localTag='example-model:1b';
  const ollama=http.createServer((_req,res)=>{
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({models:[{name:localTag}]}));
  });
  await new Promise(resolve=>ollama.listen(0,'127.0.0.1',resolve));
  const port=ollama.address().port;
  const code='test-pairing-code-only';
  fs.writeFileSync(config,JSON.stringify({version:1,providers:[],setup:{tiers:{fast:localTag},complete:true,ollamaPort:port},webPhone:{token:code}}));
  const gateway=createRamoWeb({dataDir,token,service:worker});
  const phone=http.createServer((req,res)=>{req.phone=true;gateway.server.emit('request',req,res);});
  await Promise.all([new Promise(resolve=>gateway.server.listen(0,'127.0.0.1',resolve)),new Promise(resolve=>phone.listen(0,'127.0.0.1',resolve))]);
  const desktop={port:gateway.server.address().port,token};
  const url='http://127.0.0.1:'+phone.address().port;
  const request=(route,body,cookie,origin)=>fetch(url+'/api/'+route,{
    headers:{...(body?{'Content-Type':'application/json'}:{}),...(cookie?{Cookie:cookie}:{}),...(origin?{Origin:origin}:{})},
    ...(body?{method:'POST',body:JSON.stringify(body)}:{})
  });
  try {
    const models=await connect(desktop,'/api/desktop',{method:'models'});
    // The configured tag is always first/resolved. Personal builds also
    // append their preset engine rows after configured models; public
    // builds (no private bench table) expose configured models only.
    const {fileURLToPath}=await import('node:url');
    const hasPresets=fs.existsSync(path.join(path.dirname(fileURLToPath(import.meta.url)),'..','src','runtime','self-eval-pc-models.cjs'));
    if(hasPresets) assert.deepEqual([models[0].id,models[0].port],['ollama:'+localTag,port]);
    else assert.deepEqual(models.map(m=>[m.id,m.port]),[['ollama:'+localTag,port]]);
    assert.ok(models.every(m=>m.endpoint.startsWith('http://127.0.0.1:')));
    assert.equal((await request('bootstrap')).status,401);
    assert.equal((await request('bootstrap?token='+code)).status,401);
    assert.equal((await request('phone/session',{code},null,'https://example.com')).status,403);
    const login=await request('phone/session',{code});
    assert.equal(login.status,200);
    const issued=login.headers.get('set-cookie');
    assert.match(issued,/HttpOnly; SameSite=Strict/);
    assert.ok(!issued.includes(code));
    const cookie=issued.split(';')[0];
    const boot=await (await request('bootstrap',undefined,cookie)).json();
    assert.equal(boot.models[0].ready,true);
    assert.equal(boot.chats.find(c=>c.id===boot.activeId).model,models[0].id);
    const created=await (await request('chat/new',{model:models[0].id},cookie)).json();
    const payload={requestId:'phone-message-1',chatId:created.chat.id,text:'hold'};
    const controller=new AbortController();
    const losing=fetch(url+'/api/chat',{method:'POST',body:JSON.stringify(payload),headers:{'Content-Type':'application/json',Cookie:cookie},signal:controller.signal});
    const rejected=assert.rejects(losing,/abort/i);
    for(let i=0;i<100&&!worker.release;i++)await wait(5);
    assert.ok(worker.release);
    controller.abort();await rejected;
    const delivery=()=>request('chat/delivery?'+new URLSearchParams({chatId:payload.chatId,requestId:payload.requestId}),undefined,cookie).then(r=>r.json());
    assert.equal((await delivery()).task.status,'running');
    worker.release();
    const response=await request('chat',payload,cookie);
    assert.equal(response.status,200);
    const result=await response.json();
    assert.equal((await delivery()).task.id,result.taskId);
    assert.equal(worker.calls.filter(([,text])=>text==='hold').length,1);
    fs.writeFileSync(config,JSON.stringify({version:1,providers:[{id:'cloud',name:'Cloud test',model:'test-model',provider:'openai'}],setup:{tiers:{fast:'api:cloud'},complete:true},webPhone:{token:'changed-code'}}));
    assert.equal((await request('bootstrap',undefined,cookie)).status,401);
    const cloud=await connect(desktop,'/api/desktop',{method:'models'});
    assert.equal(cloud[0].id,'api:cloud');
    assert.equal(cloud[0].tier,'fast');
    const phoneCloud=await request('phone/session',{code:'changed-code'});
    const nextCookie=phoneCloud.headers.get('set-cookie').split(';')[0];
    const cloudChat=await (await request('chat/new',{model:'api:cloud'},nextCookie)).json();
    const cloudReply=await (await request('chat',{chatId:cloudChat.chat.id,text:'Cloud works as a model profile'},nextCookie)).json();
    assert.equal(cloudReply.messages[0].text,cloudChat.chat.id);
  } finally {
    worker.release?.();
    for (const server of [phone,gateway.server,ollama]) { server.closeAllConnections();server.close(); }
    gateway.attachments.cleanup();gateway.unboundLauncher.close();
  }
});
