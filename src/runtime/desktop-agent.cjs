'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {connect,discover}=require('./agent-controller.cjs');
const {createDesktopGateway}=require('./desktop-gateway.cjs');
const {readRegistry,projectSessions}=require('./shared-chats.cjs');
function install({app,ipcMain,dialog,shell,apiProviders,isProjectSender,getWindow}){
 const root=path.join(app.getPath('userData'),'work'),appDir=path.dirname(__dirname);
 const desktopGateway=createDesktopGateway(root,appDir);
 let closing=false,quitReady=false,explicitQuit=false,stream,previous,viewer;
 const contexts=new Map(),requests=new Map();
 let warnedVersion=false;
 const info=desktopGateway.info;
 const call=async(route,body)=>connect(await info(),route,body);
 const rpc=(method,params={},context=undefined)=>call('/api/desktop',{method,params,owner:context});
 const send=(key,data)=>{const win=getWindow();if(win&&!win.isDestroyed())win.webContents.send('ramo:'+key,data)};
 const snapshot=()=>({chats:readRegistry(root),sessions:projectSessions(root)});
 async function listen(){
  if(closing)return;
  try{
   const events=await call('/api/events');
   if(closing){events.destroy();return;}
   stream=events;stream.setEncoding('utf8');
   let buf='';
   stream.on('data',chunk=>{
    buf+=chunk;const lines=buf.split('\n');buf=lines.pop();
    for(const line of lines)if(line.startsWith('data: ')){
     const event=JSON.parse(line.slice(6));
     if(event.type==='chats_changed'){
      // Keep the last visible list while the shared file is unavailable.
      try{send('chats:changed',snapshot())}catch(error){console.warn('[Ramo] Chat refresh skipped:',error.message)}
     }
     if(event.type==='memory_changed')send('memory:changed',{at:Date.now()});
     if((event.source==='desktop'&&(!event.chatId||requests.has(event.chatId)))||event.type==='worker_exit')send('work:event',event);
    }
   });
   stream.on('error',()=>{});stream.once('close',()=>{if(!closing)setTimeout(listen,1500)});
  }catch(e){
    if(!closing&&e.code==='RAMO_GATEWAY_VERSION'&&!warnedVersion){warnedVersion=true;dialog?.showErrorBox?.('Restart the previous Ramo service',e.message);}
    if(!closing)setTimeout(listen,3000);
   }
 }
 void listen();
 const handle=(key,fn)=>ipcMain.handle('ramo:'+key,(event,...args)=>{if(!isProjectSender(event))throw Error('Not authorized');return fn(...args)});
 handle('chats:read',async()=>{await info();return snapshot()});
 handle('chats:mirror',async entries=>{
  await info();
  const current=new Map(entries.map(e=>[e.id,e]));
  const removed=previous?[...previous.values()].filter(row=>!current.has(row.id)):[];
  previous=current;return rpc('mirror',{entries,removed});
 });
 handle('chats:retire',(id,sessionId)=>rpc('mirror',{removed:[{id,sessionId}]}));
 handle('memory:read',async()=>{await rpc('start');try{return {available:true,projection:JSON.parse(fs.readFileSync(path.join(root,'memory/ui.json'),'utf8'))}}catch{return {available:false,projection:null}}});
 handle('memory:command',async command=>{
  await rpc('start');const id=crypto.randomUUID(),dir=path.join(root,'memory/inbox');fs.mkdirSync(dir,{recursive:true});
  require('./task-manager.cjs').atomic(path.join(dir,id+'.json'),{...command,id});return {id};
 });
 handle('vram:unload-all',()=>call('/api/vram/unload-all',{}));
 handle('feed:read',date=>call(date?'/api/feed?date='+encodeURIComponent(date):'/api/feed'));
 handle('feed:preferences',value=>call('/api/feed/preferences',value));handle('feed:run',opts=>call('/api/feed/run',opts));
 handle('feed:rate',value=>call('/api/feed/rate',value));
 handle('feed:night',()=>call('/api/automations/run',{id:'feed-nightly'}));
 for(const name of ['start','stop','status'])handle('discord:'+name,async()=>({gateway:true,...await call('/api/discord'+(name==='status'?'':'/'+name),name==='status'?undefined:{})}));
 handle('browser:stream',async action=>{
  if(action==='close'){viewer?.terminate();viewer=null;return}
  if(action!=='open'){
   if(viewer?.readyState!==1)throw Error('The browser connection is still opening. Try again shortly.');
   viewer.send(JSON.stringify(action));return;
  }
  const a=await info();
  const WS=require('../agent/node_modules/ws');
  viewer?.terminate();
  const socket=viewer=new WS('ws://127.0.0.1:'+a.port+'/api/browser/ws',{headers:{Authorization:'Bearer '+a.token}});
  socket.on('message',(data,binary)=>{if(socket===viewer)send('browser:frame',binary?new Uint8Array(data):data.toString())});
  socket.on('error',()=>{});
  socket.on('close',()=>{if(socket===viewer)send('browser:frame',null)});
 });
 handle('browser:tool',(tool,args)=>rpc('browser',{tool,args}));
 handle('browser:metrics',()=>({rendererPid:null,rendererWorkingSetMb:null}));
 for(const action of ['pane-open','pane-close','pane-bounds','state','take-control','resume'])handle('browser:'+action,()=>rpc('pane',{action}));
 const models=(options={})=>rpc('models',options);
 const projects=path.join(root,'projects.json');
 const list=()=>{try{const stored=JSON.parse(fs.readFileSync(projects,'utf8'));return Array.isArray(stored)?stored:stored.projects||[]}catch{return []}};
 function prepareOwner(input){
  const cwd=fs.realpathSync(input.cwd);
  const assistant=input.mode==='assistant'&&cwd===fs.realpathSync(path.join(root,'assistant'));
  const project=list().find(p=>p.cwd===cwd);
  const shared=!assistant&&input.key&&readRegistry(root).find(r=>!r.deleted&&r.id===input.key&&r.cwd===cwd&&r.mode==='project');
  if(!assistant&&!project&&!shared)throw Error('Choose and trust this project first');
  return {...input,cwd,trusted:true,permission:project?.permission||shared?.permission||input.permission||'full'};
 }
 async function request(method,params={}){
  if(method==='models')return models(params);
  if(method==='selectModel')return rpc('selectModel',params);
  if(method==='memoryScope')return call('/api/settings',params);
  if(method==='coreStatus')return call('/api/core');
  if(method==='tasks')return call('/api/tasks');
  if(method==='taskControl')return call('/api/tasks/'+encodeURIComponent(params.id)+'/'+params.action,{});
  if(method==='health')return call('/api/health');
  if(method==='quitAgent'){explicitQuit=true;app.quit();return true}
  if(method==='webGateway')return call('/api/service/web',params);
  if(method==='assistantHome'){const folder=path.join(root,'assistant');fs.mkdirSync(folder,{recursive:true});return folder}
  if(method==='projects')return list();
  if(method==='chooseProject'){
   const pick=await dialog.showOpenDialog(getWindow(),{properties:['openDirectory','createDirectory']});if(pick.canceled)return null;
   const cwd=fs.realpathSync(pick.filePaths[0]),existing=list().find(p=>p.cwd===cwd);
   if(existing)return existing;
   const answer=await dialog.showMessageBox(getWindow(),{type:'question',title:'Trust this project?',message:'Allow Ramo to work in '+cwd+'?',buttons:['Trust project','Cancel'],defaultId:1,cancelId:1});
   if(answer.response!==0)return null;
   const row={cwd,name:path.basename(cwd),trusted:true,permission:'ask'};
   require('./task-manager.cjs').atomic(projects,[...list().filter(p=>p.cwd!==cwd),row]);return row;
  }
  const chatId=params.chatId;
  const owner=contexts.get(chatId);
  if(method==='showFolder'){if(!owner)throw Error('Choose an open conversation');await shell.openPath(owner.cwd);return true}
  if(method==='exportFile'){const result=await rpc('export',params,owner);if(result.path){await shell.openPath(result.path);return result.path}
   const dest=await dialog.showSaveDialog(getWindow(),{defaultPath:result.name});if(dest.canceled)return null;fs.writeFileSync(dest.filePath,result.text);return dest.filePath}
  if(method==='importFile'){const pick=await dialog.showOpenDialog(getWindow(),{properties:['openFile']});if(pick.canceled)return null;return rpc('import',{text:fs.readFileSync(pick.filePaths[0],'utf8')})}
  if(method==='followUp')return rpc('followUp',{...params,requestId:crypto.randomUUID()});
  if(method==='open'){
   if(!params.key)throw Error('Choose a chat first');
   const next=prepareOwner(params);
   const state=await rpc('open',{},next);
   contexts.set(next.key,{...next,sessionId:state.sessionId,history:[]});return state;
  }
  if(method==='abort'||(method==='prompt'&&params.queue==='steer')){
   const requestId=requests.get(chatId);
   if(!requestId)throw Error('No active assignment for this chat');
   return rpc(method,{...params,requestId},owner);
  }
  if(method==='assign'||method==='prompt'){
   const target=method==='assign'?prepareOwner(params.owner):owner;
   if(!target?.key||target.key!==chatId)throw Error('Choose a chat first');
   if(requests.has(chatId))throw Error('An assignment is already in progress in this chat');
   const id=crypto.randomUUID();
   requests.set(chatId,id);
   try{
    const state=await rpc('prompt',{...(params.input||params),requestId:id},target);
    contexts.set(chatId,{...target,sessionId:state.sessionId,history:[]});
    return state;
   }finally{requests.delete(chatId)}
  }
  return rpc(method,params,owner);
 }
 handle('work:request',request);
 app.on('before-quit',event=>{
  if(quitReady)return;
  event?.preventDefault();
  if(closing)return;
  closing=true;viewer?.terminate();stream?.destroy();
  if(!event)return; // EventEmitter teardown in non-Electron tests.
  desktopGateway.quit({explicit:explicitQuit})
   .then(result=>{if(result==='unconfirmed')console.warn('[Ramo shutdown] The desktop service did not confirm it stopped.');})
   .catch(error=>console.warn('[Ramo shutdown]',error.message))
   .finally(()=>{quitReady=true;app.quit()});
 });
 // Notify only a running service, without spawning it or forwarding secrets.
 async function refreshIntegrations(){
  const record=await discover(root);
  if(record)return connect(record,'/api/integrations/refresh',{});
 }
 return {models,refreshIntegrations,getService:()=>({request,search:args=>rpc('search',args)})};
}
module.exports={install};
