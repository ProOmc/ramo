type BrowserStream={send:(value:object)=>Promise<void>;close:()=>void};
export type CoreStatus = {
 observedAt?: number;
 gpu: { available: boolean; source?: string; selection?: 'primary' | 'ollama'; name?: string; utilization?: number; memoryUsed?: number; memoryTotal?: number; temperature?: number; checkedAt?: number };
 task: { title: string; model?: string; status: string; tool?: string } | null;
 queued: number;
 models: { id: string; label: string; kind?: string; ready?: boolean; starting?: boolean }[];
};
type AgentClient={
 coreStatus():Promise<CoreStatus>;
 tasks():Promise<any[]>;
 control(id:string,action:string):Promise<unknown>;
 watch(receive:(packet:string|Blob|null)=>void):BrowserStream;
};
const desktop=(window as any).ramoDesktop;
async function request(path:string,body?:object){
 const response=await fetch(path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});
 const result=await response.json();
 if(!response.ok)throw Error(result.error);
 return result;
}
export const agent:AgentClient=desktop?.work?{
 coreStatus:()=>desktop.work.request('coreStatus'),
 tasks:()=>desktop.work.request('tasks'),
 control:(id,action)=>desktop.work.request('taskControl',{id,action}),
 watch(receive){
  const browser=desktop.browser;
  const unsubscribe=browser.onFrame((value:Uint8Array<ArrayBuffer>|string|null)=>receive(typeof value==='string'||value===null?value:new Blob([value],{type:'image/jpeg'})));
  void browser.stream('open').catch(()=>receive(null));
  return {send:value=>browser.stream(value),close(){unsubscribe();void browser.stream('close')}};
 }
}:{
 coreStatus:()=>request('/api/core'),
 tasks:()=>request('/api/tasks'),
 control:(id,action)=>request('/api/tasks/'+encodeURIComponent(id)+'/'+action,{}),
 watch(receive){
  const url=new URL('/api/browser/ws',window.location.href);
  url.protocol=url.protocol==='https:'?'wss:':'ws:';
  const socket=new WebSocket(url);
  socket.onmessage=e=>receive(e.data);
  socket.onclose=()=>receive(null);
  return {async send(value){
    if(socket.readyState!==WebSocket.OPEN)throw Error('The browser connection is still opening. Try again shortly.');
    socket.send(JSON.stringify(value));
  },close:()=>socket.close()};
 }
};
