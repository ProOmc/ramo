'use strict';
const fs=require('fs'),path=require('path'),http=require('http');
const {WorkService}=require('./service.cjs');
const {createBrowserHost}=require('./browser-host.cjs');
const {annotate:annotateInjection}=require('./injection-guard.cjs');
const {createEmailHost}=require('./email-host.cjs');
const gatewayControl=require('./gateway-control.cjs');
const {savePreferences,readPreferences,preferenceBrief}=require('../feed/preferences.cjs');
const {reportMetaForEntry,rateReportItem}=require('../feed/feedback.cjs');
const {createPolystrataLifecycle}=require('./polystrata-lifecycle.cjs');
const {createBasaltLifecycle}=require('./basalt-lifecycle.cjs');
// NOTE: keep this self-contained — app/work/main.cjs is staged without the
// src/discord tree, so cross-directory requires break the packaged app.
function appendDiscordOutboxEntry(dataDir,entry){const file=path.join(dataDir,'discord-outbox.jsonl');fs.mkdirSync(dataDir,{recursive:true});fs.appendFileSync(file,JSON.stringify({...entry,at:entry.at||Date.now()})+'\n');}
function discordOwnerId(userData){try{const cfg=JSON.parse(fs.readFileSync(path.join(userData,'api-providers.json'),'utf8'));const owner=cfg.discord?.allowlist?.[0];return owner?String(owner):null;}catch{return null;}}
const {readRegistry,upsertEntries,tombstoneEntry,projectSessions,purgeEmptySessions}=require('./shared-chats.cjs');
const {createVramIdleClearer}=require('./vram-idle.cjs');
const {createModelLock}=require('./model-lock.cjs');
const {readFeed}=require('./feed-read.cjs');
const {createFeedRunner}=require('./feed-run.cjs');
const {createCollector,createBrowserDriver}=require('../feed/collector.cjs');
const {runFeedNight,FEED_NIGHT_AUTOMATION,gpuBusyNow,collectPublications,runDailyReport}=require('../feed/night.cjs');
const {createModelJudge}=require('./feed-judge.cjs');
const crypto=require('crypto');
const {createAutomationScheduler,ensureAutomation}=require('./automations.cjs');
const {ollamaChat}=require('./ollama.cjs');
const {validateImages,hasImages}=require('./vision.cjs');
function localChat(url,payload,{signal,onChunk}){
 return new Promise((resolve,reject)=>{
  const request=http.request(url,{method:'POST',headers:{'Content-Type':'application/json'},signal},response=>{
   let buffer='',errors='';response.setEncoding('utf8');
   response.on('data',chunk=>{if(response.statusCode!==200){errors=(errors+chunk).slice(0,4000);return;}buffer+=chunk;let split;while((split=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,split).trim();buffer=buffer.slice(split+1);if(line.startsWith('data:')&&line.slice(5).trim()!=='[DONE]'){try{onChunk(JSON.parse(line.slice(5)));}catch(error){request.destroy(error);}}}});
   response.on('end',()=>response.statusCode===200?resolve():reject(Error('Local model returned HTTP '+response.statusCode+': '+errors)));response.on('error',reject);
  });request.on('error',reject);request.end(JSON.stringify(payload));
 });
}
function installWork({app,ipcMain,dialog,shell,manager,apiProviders,isProjectSender,getWindow}){
 if(app.isPackaged!==undefined&&process.env.RAMO_LEGACY_HOST!=='1')return require('./desktop-agent.cjs').install({app,ipcMain,dialog,shell,manager,apiProviders,isProjectSender,getWindow});
 const dataDir=path.join(app.getPath('userData'),'work'),settingsFile=path.join(dataDir,'projects.json');let service=null,approved=new Map(),searchSequence=0;const searches=new Map();const hostTools=new Map();
 const feedWebSearch=(query)=>new Promise((resolve,reject)=>{const id='tool-'+(++searchSequence);const timer=setTimeout(()=>{searches.delete(id);reject(Error('Web search timed out'));},60000);searches.set(id,{resolve:(v)=>{clearTimeout(timer);resolve(v);},reject:(e)=>{clearTimeout(timer);reject(e);},timer});getWindow()?.webContents.send('ramo:work:event',{type:'search_request',id,args:{query}});});
 // Crash forensics: a silent exit used to leave no trace anywhere. Append
 // process-gone reasons and a clean-exit marker to work/crash.log (a missing
 // exit marker after a start marker means the process died hard). Logging
 // must never itself break startup.
 const crashLog=path.join(dataDir,'crash.log');
 const recordCrash=(kind,detail)=>{try{fs.mkdirSync(dataDir,{recursive:true});fs.appendFileSync(crashLog,JSON.stringify({at:new Date().toISOString(),kind,...detail})+'\n');}catch{}};
 try{
  recordCrash('main-start',{pid:process.pid});
  let rendererCrashTimes=[];
  app.on('render-process-gone',(_event,contents,details)=>{
    recordCrash('render-process-gone',{reason:details?.reason,exitCode:details?.exitCode});
    // Recover the window instead of leaving a dead renderer behind: the turn
    // keeps running in the worker and the chat store is on disk. Three
    // reloads a minute at most, so a persistent crash cannot loop forever.
    try{
      const window=getWindow?.();
      if(!window||contents!==window.webContents)return;
      const now=Date.now();
      rendererCrashTimes=rendererCrashTimes.filter(at=>now-at<60000);
      rendererCrashTimes.push(now);
      if(rendererCrashTimes.length<=3)setTimeout(()=>{try{if(!contents.isDestroyed())contents.reload();}catch{}},600);
      else recordCrash('renderer-reload-suppressed',{attempts:rendererCrashTimes.length});
    }catch{/* crash recovery is best-effort */}
  });
  app.on('child-process-gone',(_event,details)=>recordCrash('child-process-gone',{type:details?.type,name:details?.name,reason:details?.reason,exitCode:details?.exitCode}));
  process.on('unhandledRejection',(reason)=>recordCrash('unhandledRejection',{message:String(reason?.message||reason),stack:String(reason?.stack||'').slice(0,2000)}));
  process.on('exit',(code)=>recordCrash('main-exit',{pid:process.pid,code}));
 }catch{}
 // Step 1 of the agent browser plan: one hidden tab in an isolated persistent
 // session, owned by this process. It is created on first use only.
 let browserHost=null;
 const emailHost=createEmailHost({configPath:path.join(app.getPath('userData'),'api-providers.json')});
 const polyLifecycle=createPolystrataLifecycle({logFileFor:(profile)=>path.join(dataDir,'polystrata-'+profile.id+'.log')});
  const basaltLifecycle=createBasaltLifecycle({logFileFor:()=>path.join(dataDir,'basalt-qwen4.log')});
 // Automations (ported from OpenCode): the scheduler ticks due scripts with
 // no model call and hands returning prompts to this same WorkService. The
 // file lease in the scheduler keeps exactly one host ticking when the web
 // gateway is also running.
 // The nightly feed run, shared by the scheduler action and the manual
 // ramo:feed:night IPC (the test/trigger door): collector stage (no model)
 // then analyst stage, in order — the analyst loads its model only after
 // collection has completely finished.
 const runFeedNightNow=async()=>{
  const readFeedMemory=()=>{try{return fs.readFileSync(path.join(dataDir,'memory','MEMORY.md'),'utf8');}catch{return '';}};
  const judge=createModelJudge({chat:hostChat,resolveModel:async()=>resolveFeedModel('qwen4basalt'),memory:readFeedMemory});
  const collector=createCollector({root:path.join(dataDir,'feed'),tool:(name,args)=>getBrowserHost().runTool(name,args),captureShot:async()=>{const r=await getBrowserHost().runTool('screenshot',{});if(!r?.data)throw new Error(r?.error||'empty screenshot result');return r.data;},webSearch:feedWebSearch,judge,scrollTimes:10});
  // the owner watches the collector work: show the shared browser pane for the
  // collection stage (it drives the hidden tab otherwise), then put it back
  // exactly as it was. Taking control pauses the collector's browser tools
  // (existing takeover gate); handing back resumes the next stages.
  const win=getWindow();
  let showedPane=false;
  let reposition=null;
  try {
   const host=getBrowserHost();
   if (win && !host.paneState?.()?.visible) {
    const b=win.getContentBounds();
    await host.showPane({x:Math.round(b.width*0.52),y:64,width:Math.round(b.width*0.46),height:Math.round(b.height*0.64)},win,{skipDefaultLoad:true});
    showedPane=true;
   }
   // Track window resizes (e.g. the owner maximizing mid-run): re-derive the
   // fractional bounds so the pane never keeps stale pre-resize geometry.
   reposition=()=>{ try{ const b=win.getContentBounds(); void getBrowserHost().showPane({x:Math.round(b.width*0.52),y:64,width:Math.round(b.width*0.46),height:Math.round(b.height*0.64)},win,{skipDefaultLoad:true}); }catch{} };
   if (showedPane) win.on('resize',reposition);
  } catch { /* visibility is best-effort; collection proceeds hidden */ }
  try {
   return await runFeedNight({collectNight:async()=>{await ensureFeedBasalt();return collector.collect()},analyzeRun:()=>generateDailyReport(),gpuBusy:gpuBusyNow,requireCollection:true});
  } finally {
   if (showedPane) { try { if (win && reposition) win.removeListener('resize',reposition); } catch {} try { await getBrowserHost().hidePane(); } catch { /* best-effort */ } }
  }
 };
 const automations=createAutomationScheduler({dataDir,deliverPrompt:async({automation,text,sessionId})=>{
   const svc=getService(),list=await models(),m=list.find(row=>row.tier==='fast')||list[0];
   if(!m)throw Error('No model is available for the automation prompt.');
   const home=path.join(dataDir,'assistant');fs.mkdirSync(home,{recursive:true});
   const opened=await svc.request('open',{key:'automation-'+automation.id,cwd:home,mode:'assistant',trusted:true,model:m.id,sessionId:sessionId||undefined,permission:'full',memoryIsolation:false});
   let timedOut=false;const state=await Promise.race([svc.request('prompt',{text:automation.discord?`${text}\n\n(Note: your reply will be delivered to the owner on Discord by the harness — do not try to post it yourself.)`:text,model:m.id,thinking:'on'}),new Promise((_,rej)=>{const t=setTimeout(()=>{timedOut=true;rej(Error('automation prompt timed out after 20 minutes'));},20*60_000);t.unref?.();})]).catch(async e=>{if(timedOut)await svc.request('abort').catch(()=>{});throw e;});
   if(automation.discord){
      const answer=[...(state?.messages||[])].reverse().find(mm=>mm.role==='assistant');
      const answerText=answer?(typeof answer.content==='string'?answer.content:(answer.content||[]).filter(b=>b.type==='text').map(b=>b.text||'').join('\n')):'';
      let target=typeof automation.discord==='string'?automation.discord:null;
      if(!target){const owner=discordOwnerId(app.getPath('userData'));if(owner)target=`dm:${owner}`;}
      if(target&&answerText){try{appendDiscordOutboxEntry(dataDir,{sessionKey:target,text:answerText,automation:automation.id});}catch{}}
    }
    return {sessionId:state?.sessionId||opened.sessionId};
  },deliverFeedNight:()=>runFeedNightNow()});
 automations.start();
 try{ensureAutomation(dataDir,FEED_NIGHT_AUTOMATION);}catch{/* registration retries on next start */}
 // VRAM idle clearing + empty-session purge, both on the shared data dir so
 // the web window's chats count as activity here and vice versa.
 const vramIdle=createVramIdleClearer({dataDir,ollamaPort:()=>{try{return manager.get('ollama').port;}catch{return 11434;}}});
 let busyHeartbeat=null;vramIdle.start();
 const emptyPurgeTimer=setInterval(()=>{try{purgeEmptySessions(dataDir,{});}catch{}},60000);
 emptyPurgeTimer.unref?.();
 try{purgeEmptySessions(dataDir,{});}catch{}
 const getBrowserHost=()=>browserHost||(browserHost=(()=>{const host=createBrowserHost({app,userDataDir:path.join(app.getPath('userData'),'agent-browser')});host.onState(state=>{const win=getWindow();if(win&&!win.isDestroyed())win.webContents.send('ramo:browser:state',state);});const win=getWindow();if(win&&!win.isDestroyed())win.webContents.on('did-start-loading',()=>host.hidePane());return host;})());
 // The memory store belongs to the worker. The interface reads the projection
 // the worker writes and sends commands back through the inbox, because the
 // renderer is sandboxed and the worker-to-parent protocol is a fixed
 // boundary. This host only moves files: it never interprets a command and
 // never writes a fact.
 const memoryDir=path.join(dataDir,'memory'),memoryUiFile=path.join(memoryDir,'ui.json'),memoryInbox=path.join(memoryDir,'inbox');
 let memoryWatcher=null;
 const readMemory=()=>{try{return {available:true,reason:'',projection:JSON.parse(fs.readFileSync(memoryUiFile,'utf8'))};}catch(error){return {available:false,reason:error.code==='ENOENT'?'The memory store has not been written yet.':'The memory projection could not be read: '+error.message,projection:null};}};
 const watchMemory=()=>{
  if(memoryWatcher)return;
  try{fs.mkdirSync(memoryDir,{recursive:true});memoryWatcher=fs.watch(memoryDir,(_event,name)=>{if(name&&String(name)!=='ui.json')return;const win=getWindow();if(win&&!win.isDestroyed())win.webContents.send('ramo:memory:changed',{at:Date.now()});});memoryWatcher.on('error',()=>{memoryWatcher?.close();memoryWatcher=null;});}catch{}
 };
 // One agent, two windows: desktop and browser read the same kernel
 // sessions and the same chat registry on disk. This host watches both and
 // pushes every change to the renderer immediately; the renderer's store
 // mirrors its chats back through ramo:chats:mirror on every save, so a
 // chat created, renamed, pinned or deleted on either side lands on the
 // other within a debounce tick.
 const sessionsDir=path.join(dataDir,'sessions');
 let chatsWatchers=[],chatsTimer=null,lastChatsHash='',prevDesktopEntries=new Map(),desktopMirrorSeen=false;
 const chatsPayload=()=>({chats:readRegistry(dataDir),sessions:projectSessions(dataDir)});
 const chatsHash=(payload)=>crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
 const emitChatsChanged=()=>{
  try{
   const payload=chatsPayload(),hash=chatsHash(payload);
   if(hash===lastChatsHash)return;
   lastChatsHash=hash;
   const win=getWindow();if(win&&!win.isDestroyed())win.webContents.send('ramo:chats:changed',payload);
  }catch{}
 };
 const watchChats=()=>{
  if(chatsWatchers.length)return;
  try{
   fs.mkdirSync(sessionsDir,{recursive:true});
   const notify=()=>{clearTimeout(chatsTimer);chatsTimer=setTimeout(emitChatsChanged,300);};
   const watchDir=(dir,accept)=>{try{const watcher=fs.watch(dir,(_event,name)=>{if(!name||accept(String(name)))notify();});watcher.on('error',()=>{watcher.close();});watcher.unref?.();chatsWatchers.push(watcher);}catch{}};
   watchDir(dataDir,(name)=>name==='chats.json');
   watchDir(sessionsDir,(name)=>name.endsWith('.jsonl'));
  }catch{}
 };
 watchChats();
 try{approved=new Map(JSON.parse(fs.readFileSync(settingsFile,'utf8')).map(p=>[p.cwd,p]));}catch{}
 const save=()=>{fs.mkdirSync(dataDir,{recursive:true});const tmp=settingsFile+'.tmp';fs.writeFileSync(tmp,JSON.stringify([...approved.values()],null,2));fs.renameSync(tmp,settingsFile);};
 function pickOllamaDefaults(rows,assigned={}){
  const models=(rows||[]).filter(row=>row&&String(row.name||'').trim()).map(row=>({name:String(row.name).trim(),parameters:String(row.parameters||''),size:Number(row.size)||0}));
  const names=models.map(row=>row.name),available=name=>names.includes(name)?name:'';
  const billions=row=>{const match=/(?:^|[^0-9])([0-9]+(?:\.[0-9]+)?)\s*b(?:[^a-z]|$)/i.exec(row.parameters||row.name);return match?Number(match[1]):null;};
  const ranked=[...models].sort((a,b)=>(billions(a)??1e6)-(billions(b)??1e6)||a.size-b.size||a.name.localeCompare(b.name));
  const unused=exclude=>ranked.find(row=>!exclude.includes(row.name))?.name||'';
  const knownFast=available('heretic-4b-vision'),knownSmart=available('heretic-9b-vision');
  const fast=available(assigned.fast)||knownFast||unused([])||'';
  const smart=available(assigned.smart)||knownSmart||unused([fast])||fast;
  const superSmart=available(assigned.superSmart)||[...ranked].reverse().find(row=>![fast,smart].includes(row.name))?.name||smart;
  return {fast,smart,superSmart};
 }
 async function models(){
  const setup=(()=>{try{return apiProviders?.setup?.()||{tiers:{},ollamaPort:11434};}catch{return {tiers:{},ollamaPort:11434};}})();
  const pinned=setup.tiers||{};
  const allPinned=['fast','smart','superSmart'].every(tier=>String(pinned[tier]||'').trim());
  const port=setup.ollamaPort||manager.get('ollama').port;
  const installed=allPinned?{models:[]}:await manager.listOllamaModels(port).catch(()=>({models:[]}));
  const tiers=pickOllamaDefaults(installed.models||[],pinned);
  const configuredSuper=manager.profileSummary().find(p=>p.id==='qwen36');
   const polyProfiles=manager.profileSummary();
  if(configuredSuper&&!String(pinned.superSmart||'').trim()){try{const live=await manager.probe(manager.get('qwen36'));if(live.context)configuredSuper.context=live.context;}catch{/* An optional configured server must not hide other models. */}}
  const apiProfiles=(()=>{try{return (apiProviders?.list?.()||[]).filter(p=>p&&p.id).map(p=>({id:'api:'+p.id,model:p.id,label:p.label||p.name||p.id,kind:'api',profileId:p.id,context:32768,vision:false,memoryTier:'standard'}));}catch{return [];}})();
  const rows=[];
   const tierCtx=(name,tier)=>/qwen4/i.test(name)?131072:tier==='deep'?65536:/heretic-(9b|4b)/i.test(name)?131072:32768;
  for(const [tier,label,memoryTier] of [['fast','Fast','fast'],['smart','Smart','standard'],['superSmart','Super Smart','deep']]){
   const assigned=String(pinned[tier]||''),api=apiProfiles.find(profile=>profile.id===assigned);
   if(api)rows.push({...api,label,memoryTier,tier});
   else if(assigned.startsWith('ollama:')){const name=assigned.slice(7);rows.push({id:assigned,model:name,label,kind:'ollama',context:tierCtx(name,tier),port,vision:/vision|vl|llava/i.test(name),memoryTier,tier});}
   else if(assigned==='qwen36'&&configuredSuper)rows.push({...configuredSuper,label,memoryTier,tier});
    else if(assigned&&polyProfiles.find(p=>p.model===assigned||p.id===assigned)){const prof=polyProfiles.find(p=>p.model===assigned||p.id===assigned);rows.push({...prof,label,memoryTier,tier,context:prof.context||tierCtx(assigned,tier)});}
   else if(assigned&&((installed.models||[]).some(row=>row.name===assigned)||(allPinned&&!assigned.startsWith('api:')))){rows.push({id:'ollama:'+assigned,model:assigned,label,kind:'ollama',context:tierCtx(assigned,tier),port,vision:/vision|vl|llava/i.test(assigned),memoryTier,tier});}
   else if(tiers[tier])rows.push({id:'ollama:'+tiers[tier],model:tiers[tier],label,kind:'ollama',context:tierCtx(tiers[tier],tier),port,vision:/vision|vl|llava/i.test(tiers[tier]),memoryTier,tier});
  }
  const selected=new Set(rows.filter(row=>row.kind==='ollama').map(row=>row.model)),tierApis=new Set(rows.filter(row=>row.kind==='api').map(row=>row.id));
  const extraOllama=(installed.models||[]).filter(row=>!selected.has(row.name)).map(row=>({id:'ollama:'+row.name,model:row.name,label:row.name,kind:'ollama',context:16384,port,vision:/vision|vl|llava/i.test(row.name),memoryTier:'standard'}));
  const extraProfiles=manager.profileSummary().filter(p=>!['ollama'].includes(p.id)&&!rows.some(row=>row.id===p.id)).map(p=>({...p,label:p.title||p.model,context:p.context||16384,memoryTier:p.id==='qwen36'?'deep':'standard'}));
  return [...rows,...extraOllama,...extraProfiles,...apiProfiles.filter(profile=>!tierApis.has(profile.id))];
 }
 const hostChat=async(model,body,options)=>{
   vramIdle.noteActivity(true);
   if(model.kind==='api'){const payload={...body};delete payload.chat_template_kwargs;return apiProviders.chat(model.profileId,payload,options);}
   // One local model read at a time across frontends (this app + the web
   // gateway share one server): concurrent reads thrash the expert cache.
   const modelLock=createModelLock({file:path.join(dataDir,'model-call.lock')});await modelLock.acquire(options.signal);try{
   if(model.id==='qwen4basalt'){options.onPhase?.('loading');await polyLifecycle.unload('unbound').catch(()=>{});await polyLifecycle.unload('qwen4').catch(()=>{});await basaltLifecycle.ensure({signal:options.signal});}else if(model.id==='qwen4'){options.onPhase?.('loading');await basaltLifecycle.stopExternal().catch(()=>{});await polyLifecycle.switchTo('qwen4');}else if(model.id==='unbound'){options.onPhase?.('loading');await basaltLifecycle.stopExternal().catch(()=>{});await polyLifecycle.switchTo(model.id);}else if(model.id==='qwen36'){await basaltLifecycle.stopExternal().catch(()=>{});await polyLifecycle.unload('unbound').catch(()=>{});await polyLifecycle.unload('qwen4').catch(()=>{});}
   const startId=model.kind==='ollama'?'ollama':model.id,startProfile=model.kind==='ollama'?{...manager.get(startId),port:model.port}:manager.get(startId);
   const status=await manager.probe(startProfile);
   if(!status.ready&&['qwen36'].includes(startId))throw Error('Start the selected 35B model manually.');
   if(!status.ready){options.onPhase?.('loading');getWindow()?.webContents.send('ramo:work:event',{type:'notification',message:'Starting '+model.label+'…'});if(model.kind==='ollama'){await manager.start(startId,{signal:options.signal});const deadline=Date.now()+60000;while(!(await manager.probe(startProfile)).ready){if(options.signal.aborted)throw Error('Task stopped');if(Date.now()>deadline)throw Error('Ollama service startup timed out');await new Promise(r=>setTimeout(r,300));}}else{const cancel=()=>manager.cancelSelectedStart(startId);options.signal.addEventListener('abort',cancel,{once:true});let result;try{result=await manager.startSelected(startId);}finally{options.signal.removeEventListener('abort',cancel);}if(!result.ready)throw Error(result.message||'Model startup failed');}}
   if(options.signal.aborted)throw Error('Task stopped');
   if(model.kind!=='ollama'){const live=await manager.probe(startProfile);if(live.context&&model.context>live.context)throw Error('The running model has '+live.context+' context tokens. Reopen this session to use its actual limit.');}
   options.onPhase?.('processing');
   if(model.kind==='ollama')return ollamaChat(model,body,options);
   if(hasImages(body)){const props=await fetch('http://127.0.0.1:'+model.port+'/props',{signal:options.signal}).then(r=>r.json());if(!props.modalities?.vision&&!props.multimodal?.vision)throw Error('This local model server is running without vision. Restart it with a compatible projector, or choose a vision-capable model.');}
   const payload={...body,model:model.model,stream:true,stream_options:{include_usage:true}};
   delete payload.ramo_work_mode;
   return localChat('http://127.0.0.1:'+model.port+'/v1/chat/completions',payload,options);}finally{modelLock.release();}
  };
  function getService(){if(service)return service;
  service=new WorkService({appDir:path.dirname(__dirname),dataDir,models,hostTool:(name,args)=>new Promise((resolve,reject)=>{const id='tool-'+(++searchSequence);const timer=setTimeout(()=>{hostTools.delete(id);reject(Error('Capability timed out'));},90000);hostTools.set(id,{resolve,reject,timer});getWindow()?.webContents.send('ramo:work:event',{type:'host_tool_request',id,name,args});}),chat:hostChat,browserTool:(tool,args)=>getBrowserHost().runTool(tool,args),readerTool:(mode,args)=>getBrowserHost().internal.extract(String(mode||'content'),args||{}),readerGuard:{annotate:annotateInjection},emailTool:(tool,args)=>emailHost.runTool(tool,args),search:args=>new Promise((resolve,reject)=>{const id='web-'+(++searchSequence);const timer=setTimeout(()=>{searches.delete(id);reject(Error('Web search timed out'));},60000);searches.set(id,{resolve,reject,timer});getWindow()?.webContents.send('ramo:work:event',{type:'search_request',id,args});})});
  service.on('event',event=>{if(event?.type==='agent_start'){vramIdle.noteActivity(true);void gatewayControl.setDiscordPresence(true,discordControlDeps()).catch(()=>{});if(!busyHeartbeat){busyHeartbeat=setInterval(()=>vramIdle.noteActivity(true),60000);busyHeartbeat.unref?.();}}else if(event?.type==='agent_settled'||event?.type==='worker_exit'){if(busyHeartbeat){clearInterval(busyHeartbeat);busyHeartbeat=null;}vramIdle.noteActivity();void gatewayControl.setDiscordPresence(false,discordControlDeps()).catch(()=>{});}const win=getWindow();if(win&&!win.isDestroyed())win.webContents.send('ramo:work:event',event);});return service;
 }
 ipcMain.handle('ramo:memory:read',async(event)=>{
  if(!isProjectSender(event))throw Error('Not authorized');
  watchMemory();
  // The memory tab has to fill on a restart, so the worker that owns the
  // store is started as soon as the projection is read rather than when the
  // first conversation happens. The start is idempotent, and a worker that
  // fails to start still leaves the projection already on disk readable.
  try{await getService().start();}catch{}
  return readMemory();
 });
 ipcMain.handle('ramo:memory:command',async(event,command={})=>{
  if(!isProjectSender(event))throw Error('Not authorized');
  const action=String(command.action||'');
  if(!['edit-fact','add-fact','forget-fact','write-hot','dream','revert-dream','search'].includes(action))throw Error('Unsupported memory command.');
  const id=String(command.id||('cmd_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,8)));
  fs.mkdirSync(memoryInbox,{recursive:true});
  const target=path.join(memoryInbox,id+'.json'),temporary=target+'.'+process.pid+'.tmp';
  fs.writeFileSync(temporary,JSON.stringify({...command,id})+'\n','utf8');
  fs.renameSync(temporary,target);
  return {id};
 });
 ipcMain.handle('ramo:chats:read',async(event)=>{
   if(!isProjectSender(event))throw Error('Not authorized');
   watchChats();
   const payload=chatsPayload();
   lastChatsHash=chatsHash(payload);
   return payload;
  });
  ipcMain.handle('ramo:chats:mirror',async(event,entries=[])=>{
   if(!isProjectSender(event))throw Error('Not authorized');
   watchChats();
   const valid=(Array.isArray(entries)?entries:[]).filter(entry=>entry&&typeof entry.id==='string').map(entry=>({...entry,source:'desktop'}));
   const currentIds=new Set(valid.map(entry=>entry.id));
   // A chat the desktop mirrored before and no longer has was deleted here:
   // tombstone it so the browser window hides the same chat and its kernel
   // session instead of resurrecting it.
   if(desktopMirrorSeen)for(const [id,prev] of prevDesktopEntries)if(!currentIds.has(id))tombstoneEntry(dataDir,id,prev.sessionId||null);
   upsertEntries(dataDir,valid);
   prevDesktopEntries=new Map(valid.map(entry=>[entry.id,entry]));
   desktopMirrorSeen=true;
   emitChatsChanged();
   return {ok:true,count:valid.length};
  });
  ipcMain.handle('ramo:chats:retire',async(event,id,sessionId)=>{
   if(!isProjectSender(event))throw Error('Not authorized');
   watchChats();
   if(typeof id==='string'&&id)tombstoneEntry(dataDir,id,typeof sessionId==='string'?sessionId:null);
   emitChatsChanged();
   return {ok:true};
  });
  ipcMain.handle('ramo:vram:unload-all',async(event)=>{
   if(!isProjectSender(event))throw Error('Not authorized');
   return {cleared:await vramIdle.unloadAll()};
  });
  // Read-only Feed store snapshot for the activity view (saved links, the
  // files they live in, runs.log, the latest report). Never writes; the
  // generator below is the one explicit writer.
  ipcMain.handle('ramo:feed:read',async(event,date)=>{

   if(!isProjectSender(event))throw Error('Not authorized');

   return readFeed(path.join(dataDir,'feed'),date);

  });
  // The daily-report generator: the owner-triggered, one run at a time, through
  // the same hostChat path as chat (lock + model lifecycle included). The
  // report goes to Discord exactly like an automation reply.
  const resolveFeedModel=async(name)=>{
   const row=(await models()).find(m=>m.id==='qwen4basalt');
   if(!row||(name&&!['qwen4-basalt',row.id,row.model,row.label].includes(name)))throw Error('Feed requires Qwen4 35B (Basalt).');
   return row;
  };
  const feedRunner=createFeedRunner({root:path.join(dataDir,'feed'),chat:hostChat,
   resolveModel:resolveFeedModel,
   requireReadEvidence:true,
   webSearch:feedWebSearch,
   readMemory:()=>{const priorities=preferenceBrief(readPreferences(path.join(dataDir,'feed')));try{return priorities+'\n\n'+fs.readFileSync(path.join(dataDir,'memory','MEMORY.md'),'utf8');}catch{return priorities;}},
   onReport:async(messages,summary)=>{
    const owner=discordOwnerId(app.getPath('userData'));if(!owner)return false;
    messages.forEach((text,index)=>{const meta=reportMetaForEntry(summary,index,text);appendDiscordOutboxEntry(dataDir,{sessionKey:`dm:${owner}`,text,automation:'feed-daily',...(meta?{reportMeta:meta}:{})});});
    return 'queued';
   }});
  const ensureFeedBasalt=()=>basaltLifecycle.ensure({beforeStart:async()=>{
   if(gpuBusyNow())throw Error('The GPU is busy. Try the report again when your game or GPU workload is done.');
   await vramIdle.unloadForBasalt();
  }});
  const generateDailyReport=()=>runDailyReport({
   analyze:()=>feedRunner.run({model:'qwen4basalt'}),
   collect:()=>collectPublications(path.join(dataDir,'feed'),feedWebSearch),
  });
  ipcMain.handle('ramo:feed:preferences',(event,value)=>{
   if(!isProjectSender(event))throw Error('Not authorized');
   return savePreferences(path.join(dataDir,'feed'),value);
  });
  ipcMain.handle('ramo:feed:rate', (event, value={})=>{
   if(!isProjectSender(event))throw Error('Not authorized');
   return rateReportItem(path.join(dataDir,'feed'),String(value.postId||''),value.reaction,value.note);
  });
  ipcMain.handle('ramo:feed:run',async(event,options={})=>{
   if(!isProjectSender(event))throw Error('Not authorized');
   await resolveFeedModel(String(options?.model||''));
   await ensureFeedBasalt();
   return generateDailyReport();
  });
  // Manual/test door to the exact scheduler night path (collector + analyst).
  ipcMain.handle('ramo:feed:night',async(event)=>{
   if(!isProjectSender(event))throw Error('Not authorized');
   return runFeedNightNow();
  });
  // Discord bot activation (desktop↔web parity with Settings → Discord):
  // the bot lives in the gateway process, so the desktop probes its API and
  // spawns the gateway when it is not running.
  const discordControlDeps=()=>({appDir:path.resolve(__dirname,'..'),logFile:path.join(dataDir,'gateway-desktop.log'),configPath:path.join(path.dirname(dataDir),'api-providers.json')});
  ipcMain.handle('ramo:discord:status',async(event)=>{
   if(!isProjectSender(event))throw Error('Not authorized');
   return gatewayControl.probeDiscord(discordControlDeps());
  });
  ipcMain.handle('ramo:discord:start',async(event)=>{
   if(!isProjectSender(event))throw Error('Not authorized');
   return gatewayControl.startDiscord(discordControlDeps());
  });
  ipcMain.handle('ramo:discord:stop',async(event)=>{
   if(!isProjectSender(event))throw Error('Not authorized');
   return gatewayControl.stopDiscord(discordControlDeps());
  });
  ipcMain.handle('ramo:work:request',async(event,method,params={})=>{
  if(!isProjectSender(event))throw Error('Not authorized');
  if(method==='assistantHome'){const cwd=path.join(dataDir,'assistant');fs.mkdirSync(cwd,{recursive:true});return cwd;}
  if(method==='hostToolResponse'){const item=hostTools.get(params.id);if(item){clearTimeout(item.timer);hostTools.delete(params.id);params.error?item.reject(Error(params.error)):item.resolve(params.result);}return true;}
  if(method==='prompt'&&params.images)params={...params,images:validateImages(params.images)};
  if(method==='models')return models();if(method==='projects')return [...approved.values()];
  if(method==='chooseProject'){
   const result=await dialog.showOpenDialog(getWindow(),{title:'Choose a project for Ramo',properties:['openDirectory','createDirectory']});if(result.canceled)return null;
   const cwd=fs.realpathSync(result.filePaths[0]);
   if(!approved.has(cwd)){const choice=await dialog.showMessageBox(getWindow(),{type:'question',title:'Trust this project?',message:'Allow Ramo to work in '+cwd+'?',detail:'Project instructions and extensions may execute code. Commands run with your Windows account permissions; this folder is not a sandbox. You can require approval for each command or file change.',buttons:['Trust project','Cancel'],defaultId:1,cancelId:1});if(choice.response!==0)return null;approved.set(cwd,{cwd,name:path.basename(cwd),trusted:true,permission:'ask'});save();}
   return approved.get(cwd);
  }
  if(method==='open'){
   // The unified Chat surface can write files and run commands, so its own
   // folder asks for approval before anything changes, exactly like a
   // trusted project does. A project keeps the permission the user gave it.
   const cwd=fs.realpathSync(params.cwd);const assistant=params.mode==='assistant'&&cwd===path.join(dataDir,'assistant');const project=assistant?null:approved.get(cwd);if(!assistant&&!project)throw Error('Choose and trust this project first');
   const permission=assistant?(['read','ask','full'].includes(String(params.permission))?String(params.permission):'ask'):project.permission;
   return getService().request('open',{...params,cwd,trusted:true,permission});
  }
  if(method==='settings'&&params.permission){if(!['read','ask','full'].includes(params.permission))throw Error('Invalid permission');const state=await getService().request('settings',params);const project=approved.get(state.cwd);if(project){project.permission=state.permission;save();}return state;}
  if(method==='showFolder'){const state=await getService().request('state');if(state.cwd)await shell.openPath(state.cwd);return true;}
  if(method==='exportFile'){
   const result=await getService().request('export',params);if(result.path){await shell.openPath(result.path);return result.path;}
   const dest=await dialog.showSaveDialog(getWindow(),{defaultPath:result.name,filters:[{name:'Ramo session',extensions:['jsonl']}]});if(dest.canceled)return null;fs.writeFileSync(dest.filePath,result.text);return dest.filePath;
  }
  if(method==='importFile'){const result=await dialog.showOpenDialog(getWindow(),{filters:[{name:'Ramo session',extensions:['jsonl']}],properties:['openFile']});if(result.canceled)return null;const file=result.filePaths[0];if(fs.statSync(file).size>32*1024*1024)throw Error('Session exceeds 32 MiB');return getService().request('import',{text:fs.readFileSync(file,'utf8')});}
  if(method==='searchResponse'){const item=searches.get(params.id);if(item){clearTimeout(item.timer);searches.delete(params.id);params.error?item.reject(Error(params.error)):item.resolve(params.result);}return true;}
  return getService().request(method,params);
 });
 let quitting=false;
  // The in-app browser is driven only by main. The renderer never reaches CDP.
 ipcMain.handle('ramo:browser:tool',async(event,tool,args={})=>{if(!isProjectSender(event))throw Error('Not authorized');return getBrowserHost().runTool(String(tool||''),args);});
 ipcMain.handle('ramo:browser:metrics',async(event)=>{if(!isProjectSender(event))throw Error('Not authorized');return browserHost?browserHost.metrics():{rendererPid:null,rendererWorkingSetMb:null};});
 // The visible pane mounts the embedded BrowserView in the app window. Its
 // bounds are content-relative, exactly like the renderer's viewport rect.
 ipcMain.handle('ramo:browser:pane-open',async(event,bounds={})=>{if(!isProjectSender(event))throw Error('Not authorized');return getBrowserHost().showPane(bounds,getWindow());});
 ipcMain.handle('ramo:browser:pane-close',async(event)=>{if(!isProjectSender(event))throw Error('Not authorized');return browserHost?browserHost.hidePane():{visible:false};});
 ipcMain.handle('ramo:browser:pane-bounds',async(event,bounds={})=>{if(!isProjectSender(event))throw Error('Not authorized');return browserHost?browserHost.setPaneBounds(bounds):{visible:false};});
 ipcMain.handle('ramo:browser:take-control',async(event)=>{if(!isProjectSender(event))throw Error('Not authorized');return getBrowserHost().setControlMode('user');});
 ipcMain.handle('ramo:browser:resume',async(event)=>{if(!isProjectSender(event))throw Error('Not authorized');return getBrowserHost().setControlMode('agent');});
 ipcMain.handle('ramo:browser:state',async(event)=>{if(!isProjectSender(event))throw Error('Not authorized');return browserHost?browserHost.paneState():{url:'',title:'Ramo browser',loading:false,visible:false,controlMode:'agent'};});
 app.on('before-quit',async()=>{if(browserHost){try{await browserHost.close();}catch{}browserHost=null;}});
 app.on('before-quit',event=>{try{basaltLifecycle.close();}catch{}automations.stop();vramIdle.stop();clearInterval(emptyPurgeTimer);if(service&&!quitting){event.preventDefault();quitting=true;service.close().finally(()=>app.quit());}});
 return {models,getService,automations};
}
module.exports={installWork,localChat};
