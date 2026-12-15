'use strict';
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto');
const {GATEWAY_VERSION,discover,location,migrate}=require('./agent-controller.cjs');
const {atomic}=require('./task-manager.cjs');
async function start(root){
 const info=location(root),lock=info+'.lock';
 fs.mkdirSync(path.dirname(info),{recursive:true});
 try{fs.writeFileSync(lock,String(process.pid),{flag:'wx'})}catch(e){
  if(e.code!=='EEXIST')throw e;
  const pid=Number(fs.readFileSync(lock,'utf8'));if(!pid)throw Error('Incomplete service lock at '+lock);
  try{process.kill(pid,0);return}catch(err){if(err.code!=='ESRCH')throw err}
  fs.unlinkSync(lock);fs.writeFileSync(lock,String(process.pid),{flag:'wx'});
 }
 process.on('exit',()=>{try{if(fs.readFileSync(lock,'utf8')===String(process.pid))fs.unlinkSync(lock)}catch{}});
 if(await discover(root))return;
 migrate(root);
 const token=crypto.randomUUID(),{createRamoWeb,tailscaleAddress}=require('../web/server.cjs');
 let owner=null;
 try {
  const claim=JSON.parse(process.env.RAMO_DESKTOP_OWNER||'null');
  if(typeof claim?.install==='string'&&typeof claim.launchId==='string')owner=claim;
 } catch {}
 let gateway=null,installGateway=null,closing=false,phoneError=null,installError=null;
 // Read the saved port at each enable so Turn off → Turn on applies it.
 const configPath=path.join(path.dirname(root),'api-providers.json');
 const phonePort=()=>Number(process.env.RAMO_WEB_PORT)||require('./gateway-control.cjs').webPhoneConfig({configPath}).port||8787;
 const installPort=Number(process.env.RAMO_PHONE_LOOPBACK_PORT)||8789;
 const phoneStatus=()=>({running:!!gateway,port:phonePort(),...gateway?.address(),error:phoneError,
  installPort:installGateway?.address()?.port||null,installError});
 const listen=(server,port,host)=>new Promise((resolve,reject)=>{
  server.once('error',reject);server.listen(port,host,()=>{server.removeListener('error',reject);resolve(server.address().port)});
 });
 const sockets=new Set();
 async function web(enabled){
  try{const status=await changePhone(enabled);phoneError=null;return status}
  catch(e){phoneError=e.message;throw e}
 }
 function createPhoneGateway(){
  const server=http.createServer((req,res)=>{req.phone=true;agent.server.emit('request',req,res)});
  server.on('upgrade',(req,socket,head)=>{req.phone=true;agent.server.emit('upgrade',req,socket,head)});
  server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket))});
  return server;
 }
 async function changePhone(enabled){
  if(enabled===undefined)return gateway?.address()||{running:false};
  if(enabled&&!gateway){
   const host=tailscaleAddress();if(!/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(host))throw Error('Tailscale IPv4 required');
   const g=createPhoneGateway();
   await listen(g,phonePort(),host);gateway=g;
  }
  if(enabled&&!installGateway){
   const local=createPhoneGateway();
   try {await listen(local,installPort,'127.0.0.1');installGateway=local;installError=null}
   catch(error){installError=error.message}
  }
  if(!enabled&&gateway){
   gateway.close();gateway=null;installGateway?.close();installGateway=null;
   for(const socket of sockets)socket.destroy();
  }
  if(!closing)atomic(path.join(path.dirname(info),'phone.json'),{enabled:!!gateway});
  return gateway?.address()||{running:false};
 }
 async function close(){
  if(closing)return;closing=true;
  let exitCode=0;
  const stop=async fn=>{
   try{await fn();}
   catch(e){exitCode=1;console.warn('[Ramo shutdown]',e.message);}
  };
  await stop(()=>agent.tasks.shutdown());
  await stop(()=>web(false));
  await stop(()=>{
   agent.server.close();agent.server.closeAllConnections();
   for(const s of agent.wss.clients)s.terminate();
  });
  await stop(()=>agent.service.close());
  await stop(()=>agent.browserHost.close());
  await stop(()=>agent.unboundLauncher.close());
  await stop(()=>agent.polyLifecycle.close?.());
  await stop(()=>agent.basaltLifecycle.stop());
  await stop(()=>agent.attachments.cleanup());
  await stop(()=>fs.rmSync(info,{force:true}));
  process.exit(exitCode);
 }
 const agent=createRamoWeb({dataDir:root,token,owner,web,phoneStatus,shutdown:close});
 const port=await listen(agent.server,8788,'127.0.0.1').catch(e=>{if(e.code!=='EADDRINUSE')throw e;return listen(agent.server,0,'127.0.0.1')});
 const phone=path.join(path.dirname(info),'phone.json');
 if(fs.existsSync(phone)&&JSON.parse(fs.readFileSync(phone,'utf8')).enabled)await web(true).catch(e=>console.error('Phone offline:',e.message));
 atomic(info,{pid:process.pid,port,token,version:GATEWAY_VERSION});
 // The detached desktop child has a parent IPC channel, unlike a standalone
 // service. Attach the listener first, then check connected for a disconnect
 // that happened during migration, restoring a phone listener, or startup.
 if(owner && process.env.RAMO_DESKTOP_IPC==='1'){
  const parentGone=()=>{
   if(closing)return;
   try { if(!agent.keepsBackground())void close(); }
   catch { console.warn('[Ramo shutdown] Background settings could not be checked. Use Quit Ramo for an explicit stop.'); }
  };
  process.once('disconnect',parentGone);
  if(!process.connected)parentGone();
 }
 process.on('SIGINT',close);process.on('SIGTERM',close);
}
if(require.main===module)start(process.env.RAMO_DATA_DIR).catch(e=>{console.error(e);process.exit(1)});
module.exports={start};
