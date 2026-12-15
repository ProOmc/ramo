'use strict';
const fs=require('node:fs'),path=require('node:path'),{randomUUID,createHash}=require('node:crypto');
const terminal=new Set(['completed','partial','failed','cancelled','interrupted']);
function atomic(file,value){
 const tmp=file+'.'+randomUUID()+'.tmp';
 fs.writeFileSync(tmp,JSON.stringify(value));fs.renameSync(tmp,file);
}
// A live web response has two views of the entire conversation, plus file
// changes and telemetry. Keep only a delivery receipt; sessions own history.
function durableResult(task, result) {
 if (task.source !== 'web' || !Array.isArray(result?.messages)) return result ?? null;
 return {
  webReceipt: 1, taskId: task.id, sessionId: task.sessionId || result.state?.sessionId,
  lastEntryId: result.state?.messageEntryIds?.at(-1),
  context: result.context, compaction: result.compaction,
 };
}
function createTasks(root,notify=()=>{}){
 const dir=path.join(root,'tasks');fs.mkdirSync(dir,{recursive:true});
 const jobs=new Map(),pending=[],running=new Map();
 let current=null,closing=false;
 const file=(t,name)=>path.join(dir,t.id,name);
 const save=(t,patch)=>{
  Object.assign(t,patch,{updated:Date.now()});
  if(t.source==='control')return;
  atomic(file(t,'task.json'),t);
  fs.appendFileSync(file(t,'events.jsonl'),JSON.stringify({at:t.updated,...patch})+'\n');
  notify({type:'task_changed',task:t,chatId:t.chatId,taskId:t.id});
 };
 for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
  if(!entry.isDirectory())continue;
  const record=path.join(dir,entry.name,'task.json');
  if(!fs.existsSync(record))continue;
  // A damaged historical record must not take down the entire gateway.
  // Never overwrite, move, or delete the original while recovering.
  let t;
  try {
   t=JSON.parse(fs.readFileSync(record,'utf8'));
   if(!t||typeof t!=='object'||Array.isArray(t)||t.id!==entry.name||typeof t.status!=='string'||!t.status.trim())throw Error('Invalid task record');
  } catch {
   console.warn('[Ramo] Skipped an unreadable task record; the original was preserved.');
   continue;
  }
  jobs.set(t.id,t);
  if(!terminal.has(t.status)){
   const recovery={status:'interrupted',interruptedAt:t.status,reason:'Service stopped during '+t.status};
   try{save(t,recovery)}catch{Object.assign(t,recovery);console.warn('[Ramo] Could not save recovered task state; the original may need manual recovery.');}
  }
 }
 async function pump(){
  if(current||closing||!pending.length)return;
  const item=pending.shift(), t=current=item.task;
  try{
   save(t,{status:'preparing'});
   const result=await item.run(t);
   const answer=result?.state?.messages?.findLast(m=>m.role==='assistant');
   const stop=answer?.stopReason;
   const status=closing?'interrupted':t.status==='cancelling'||stop==='aborted'?'cancelled':stop==='error'||result?.status==='error'||result?.analyzed?.status==='error'?'failed':stop==='length'||result?.status==='deferred'||result?.coverageLost?.length||result?.failed?.length||result?.analyzed?.failed?.length||t.partial||['missing recipient or answer','missing recipient','failed'].includes(t.delivery)?'partial':'completed';
   if(t.source!=='control')atomic(file(t,'result.json'),durableResult(t,result));
   save(t,{status,reason:answer?.errorMessage||result?.reason||'',summary:String(result?.text||result?.summary||answer?.content?.filter?.(b=>b.type==='text').map(b=>b.text).join('')||'').slice(0,1500)});
   item.resolve(result);
  }catch(e){
   try{save(t,{status:closing||String(e).includes('runtime exited')?'interrupted':t.status==='cancelling'?'cancelled':'failed',reason:String(e?.message||e)})}
   catch(writeError){item.reject(writeError);return}
   item.reject(e);
  }finally{running.delete(t.id);current=null;queueMicrotask(pump)}
 }
 function findWebSend(chatId,requestId){
  return [...jobs.values()].find(task=>task.source==='web'&&task.chatId===chatId&&task.requestId===requestId);
 }
 const discardedPath=(chatId,requestId)=>path.join(dir,'discarded-web-sends',createHash('sha256').update(JSON.stringify([chatId,requestId])).digest('hex'));
 function discardUnreceivedWebSend(chatId,requestId){
  const received=findWebSend(chatId,requestId);
  if(received)return {task:received};
  // Reserve the old request ID before the browser can start a new send.
  // A delayed copy of the original request may still arrive after a check.
  const marker=discardedPath(chatId,requestId);
  fs.mkdirSync(path.dirname(marker),{recursive:true});
  try{fs.closeSync(fs.openSync(marker,'wx',0o600));}catch(error){if(error.code!=='EEXIST')throw error;}
  return {discarded:true};
 }
 function submit(spec,run){
  if(closing)throw Error('Ramo is shutting down.');
  if(spec.source==='web'&&spec.requestId&&fs.existsSync(discardedPath(spec.chatId,spec.requestId)))throw Error('This unreceived send was discarded.');
  const prior=spec.requestId&&[...jobs.values()].find(j=>j.requestId===spec.requestId);
  if(prior){
   if(prior.chatId!==spec.chatId)throw Error('Request belongs to another chat.');
   if((prior.text||'')!==(spec.text||'')||prior.source!==spec.source)throw Error('Request ID already used for another assignment.');
   if(running.has(prior.id))return running.get(prior.id);
   if(!['completed','partial'].includes(prior.status))throw Error(prior.reason||prior.status);
   return Promise.resolve(JSON.parse(fs.readFileSync(file(prior,'result.json'),'utf8')));
  }
  const {payload,...meta}=spec;
  const task={...meta,id:randomUUID(),created:Date.now(),steps:[]};
  if(task.source!=='control'){
   fs.mkdirSync(path.join(dir,task.id));
   atomic(file(task,'request.json'),payload||{});
   jobs.set(task.id,task);
  }
  save(task,{status:'queued'});
  const promise=new Promise((resolve,reject)=>pending.push({task,run,resolve,reject}));
  running.set(task.id,promise);queueMicrotask(pump);return promise;
 }
 function get(id){const t=jobs.get(id);if(!t)throw Error('Unknown task');return t}
 function observe(e){
  const t=current;if(!t||t.source==='control')return;
  if(e.type==='agent_start'&&t.status!=='cancelling')save(t,{status:'running',sessionId:e.sessionId||t.sessionId});
  if(e.type==='tool_execution_start')save(t,{inFlight:e.toolName,lastAction:{name:e.toolName,args:e.args}});
  if(e.type==='tool_execution_end'){
   const step={name:e.toolName,error:!!e.isError,at:Date.now(),path:t.lastAction?.args?.path||t.lastAction?.args?.file_path};
   save(t,{inFlight:null,lastAction:null,steps:[...t.steps,step]});
   atomic(file(t,'checkpoint.json'),{steps:t.steps,sessionId:t.sessionId});
  }
 }
 function control(id,action){
  const t=get(id),i=pending.findIndex(p=>p.task===t);
  if(action==='prioritize'&&i>=0){pending.unshift(...pending.splice(i,1));save(t,{prioritized:Date.now()});return t}
  if(action==='dismiss'&&t.status==='interrupted'&&!t.continuation){save(t,{status:'cancelled'});return t}
  if(action==='stop'&&i>=0){const [item]=pending.splice(i,1);running.delete(id);save(t,{status:'cancelled'});item.reject(Error('Cancelled'));return t}
  if(t!==current||terminal.has(t.status))throw Error('Task is no longer active');
  if(action==='stop')save(t,{status:'cancelling'});
  return t;
 }
 return {submit,observe,control,get,save,findWebSend,discardUnreceivedWebSend,list:()=>[...jobs.values()].sort((a,b)=>b.created-a.created),get active(){return current},
  payload:id=>JSON.parse(fs.readFileSync(file(get(id),'request.json'),'utf8')),
  shutdown(){closing=true;for(const t of jobs.values())if(!terminal.has(t.status))save(t,{status:'interrupted',interruptedAt:t.status,reason:'Agent shut down'})}};
}
module.exports={createTasks,atomic};
