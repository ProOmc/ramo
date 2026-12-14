'use strict';
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto');
const {discover,location,migrate}=require('./agent-controller.cjs');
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
 let gateway=null,installGateway=null,closing=false,phoneError=null,installError=null;
 // Env wins; otherwise the saved phone port (Settings → Connections → Phone).
 // With no saved section this stays 8787, exactly as before.
 let savedPhonePort=8787;
 try{savedPhonePort=require('./gateway-control.cjs').webPhoneConfig({configPath:path.join(path.dirname(root),'api-providers.json')}).port||8787}catch{}
 const phonePort=Number(process.env.RAMO_WEB_PORT)||savedPhonePort||8787;
 const installPort=Number(process.env.RAMO_PHONE_LOOPBACK_PORT)||8789;
 const phoneStatus=()=>({running:!!gateway,port:phonePort,...gateway?.address(),error:phoneError,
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
   await listen(g,phonePort,host);gateway=g;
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
  agent.tasks.shutdown();await web(false);
  agent.server.close();agent.server.closeAllConnections();
  for(const s of agent.wss.clients)s.terminate();
  try{await agent.service.close();await agent.browserHost.close();agent.unboundLauncher.close();await agent.basaltLifecycle.stop();agent.attachments.cleanup()}finally{
   fs.rmSync(info,{force:true});process.exit(0)
  }
 }
 const agent=createRamoWeb({dataDir:root,token,web,phoneStatus,shutdown:()=>setTimeout(close,100)});
 const port=await listen(agent.server,8788,'127.0.0.1').catch(e=>{if(e.code!=='EADDRINUSE')throw e;return listen(agent.server,0,'127.0.0.1')});
 const phone=path.join(path.dirname(info),'phone.json');
 if(fs.existsSync(phone)&&JSON.parse(fs.readFileSync(phone,'utf8')).enabled)await web(true).catch(e=>console.error('Phone offline:',e.message));
 atomic(info,{pid:process.pid,port,token,version:1});
 process.on('SIGINT',close);process.on('SIGTERM',close);
}
if(require.main===module)start(process.env.RAMO_DATA_DIR).catch(e=>{console.error(e);process.exit(1)});
module.exports={start};
