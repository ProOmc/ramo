'use strict';
const path=require('node:path'),fs=require('node:fs'),http=require('node:http'),crypto=require('node:crypto');
const {spawn}=require('node:child_process');
const {atomic}=require('./task-manager.cjs');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const GATEWAY_VERSION=2;
const UPGRADE_MESSAGE='Another version of the Ramo service is still running. In the previous Ramo app, open Tasks → Phone access and background service → Quit Ramo. If it was started separately, stop it from its own launcher. If the old app is unavailable, save your work and restart Windows. Then reopen this version of Ramo.';
function location(root){return path.join(root,'service','agent.json')}
function connect(info,route,body){
 return new Promise((resolve,reject)=>{
  const req=http.request({hostname:'127.0.0.1',port:info.port,path:route,headers:{Authorization:'Bearer '+info.token,'Content-Type':'application/json'},method:body===undefined?'GET':'POST'},res=>{
   if(route==='/api/events'&&res.statusCode===200)return resolve(res);
   let data='';res.setEncoding('utf8');res.on('data',d=>data+=d);
   res.on('aborted',()=>reject(Error('Ramo connection interrupted')));
   res.on('end',()=>{try{const value=JSON.parse(data||'null');if(res.statusCode>=400)throw Error(value?.error||'Agent request failed');resolve(value)}catch(e){reject(e)}});
  });
  if(['/api/health','/api/service/quit'].includes(route))req.setTimeout(1500,()=>req.destroy(Error('Service unavailable')));
  req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));
 });
}
async function discover(root){
 let record;
 try{record=JSON.parse(fs.readFileSync(location(root),'utf8'));const h=await connect(record,'/api/health');if(h.pid!==record.pid)return null;if(h.version!==GATEWAY_VERSION)throw Object.assign(Error(UPGRADE_MESSAGE),{code:'RAMO_GATEWAY_VERSION'});return {...record,owner:h.owner||null}}
 catch(e){if(e.code==='RAMO_GATEWAY_VERSION')throw e;return null}
}
async function ensure(root,appDir,{desktopOwner,signal,onSpawn}={}){
 signal?.throwIfAborted();
 const current=await discover(root);
 signal?.throwIfAborted();
 if(current)return current;
 fs.mkdirSync(path.dirname(location(root)),{recursive:true});
 const script=path.join(appDir,'agent/runtime/agent-service.cjs');
 if(!fs.existsSync(script))throw Error('Build Ramo before starting the service.');
 const fd=fs.openSync(path.join(root,'service/startup.log'),'a');
 const env={...process.env,RAMO_DATA_DIR:root,RAMO_APP_DIR:appDir};delete env.ELECTRON_RUN_AS_NODE;delete env.RAMO_DESKTOP_OWNER;delete env.RAMO_DESKTOP_IPC;
 if(desktopOwner){env.RAMO_DESKTOP_OWNER=JSON.stringify(desktopOwner);env.RAMO_DESKTOP_IPC='1';}
 const child=spawn(path.join(appDir,'work/node/node.exe'),[script],{env,detached:true,windowsHide:true,stdio:desktopOwner?['ignore',fd,fd,'ipc']:['ignore',fd,fd],cwd:appDir});
 fs.closeSync(fd);child.unref();child.channel?.unref();let error;child.on('error',e=>error=e);onSpawn?.(child);
 for(let i=0;i<120;i++){signal?.throwIfAborted();if(error)throw error;await wait(150);signal?.throwIfAborted();const found=await discover(root);if(found)return found}
 throw Error('Agent failed to start. See '+path.join(root,'service/startup.log'));
}
function migrate(root){
 const dir=path.join(root,'service');fs.mkdirSync(dir,{recursive:true});
 const marker=path.join(dir,'migration-v1.json');if(fs.existsSync(marker))return;
 const backup=path.join(dir,'backup-'+Date.now());fs.mkdirSync(backup);
 for(const name of ['sessions','memory','chats.json','research.json','automations','automations.json','discord-channels.json']){
  const file=path.join(root,name);if(!fs.existsSync(file))continue;
  if(name.endsWith('.json'))JSON.parse(fs.readFileSync(file,'utf8'));
  fs.cpSync(file,path.join(backup,name),{recursive:true});
 }
 const registry=path.join(root,'chats.json');
 if(fs.existsSync(registry)){
  const data=JSON.parse(fs.readFileSync(registry,'utf8'));
  const rows=Array.isArray(data)?data:data.chats;
  if(!Array.isArray(rows))throw Error('Unknown chat registry format');
  const discord=new Set(Object.values(fs.existsSync(path.join(root,'discord-channels.json'))?JSON.parse(fs.readFileSync(path.join(root,'discord-channels.json'),'utf8')):{}));
  for(const row of rows)if(!row.deleted&&row.memoryIsolation===undefined){row.memoryIsolation=row.id!=='main'&&!discord.has(row.id);row.scopeReview=row.memoryIsolation}
  atomic(registry,data);
 }
 atomic(marker,{backup,at:Date.now()});
}
module.exports={GATEWAY_VERSION,connect,discover,ensure,location,migrate};
