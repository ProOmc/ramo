import {useEffect,useState,useRef} from 'react';
import './agent-views.css';
import { useRamoDialog } from './dialogs/RamoDialog';
const native=()=> (window as any).ramoDesktop?.work;
import {agent} from './agent-client';
import {cleanModelName} from './lib/models';
const taskLabels: Record<string,string> = {queued:'Queued',preparing:'Preparing',running:'Working',cancelling:'Stopping',completed:'Completed',partial:'Partially completed',failed:'Failed',cancelled:'Stopped',interrupted:'Interrupted'};
export function TaskList(){
 const {confirmAction}=useRamoDialog();
 const [rows,set]=useState<any[] | null>(null),[error,fail]=useState(''), [loadError,setLoadError]=useState('');
 useEffect(()=>{
  let active=true;
  const refresh=async()=>{try{const data=await agent.tasks();if(active){set(data.filter((r:any)=>r.source!=='control'));setLoadError('')}}catch(e){if(active)setLoadError(String(e))}};
  void refresh();const timer=setInterval(refresh,2500);return()=>{active=false;clearInterval(timer)}
 },[]);
 async function act(id:string,action:string){
  try{fail('');await agent.control(id,action)}
  catch(e){fail(String(e))}
 }
 const [status,setStatus]=useState('');
 useEffect(()=>{if(native())void native().request('health').then(({phone,local}:any)=>{
  if(local)setStatus('Local · '+local.port+' · Phone '+(phone.running?phone.address+':'+phone.port:phone.error||'off'));
 }).catch((e:any)=>fail(String(e)))},[]);
 async function manage(enabled?:boolean){
   try{
    if(enabled===undefined){if(await confirmAction({title:'Quit Ramo?',description:'Phone and Discord access and scheduled work from this app will stop. Unfinished tasks can be resumed when you reopen Ramo.',accept:'Quit Ramo',danger:true}))await native().request('quitAgent');return}
    const result=await native().request('webGateway',{enabled});setStatus(result.address?'Phone · http://'+result.address+':'+result.port:'Phone access off')
   }catch(e){fail(String(e))}
 }
 return <section className="ramo-jobs"><h2>Tasks</h2>
 {native()&&<details><summary>Phone access and background service</summary>
 <button onClick={()=>void manage(true)}>Enable phone</button><button onClick={()=>void manage(false)}>Disable phone</button><button onClick={()=>void manage()}>Quit Ramo</button><p>{status}</p></details>}{error&&<p role="alert">{error}</p>}{loadError&&<p role="alert">Could not load tasks. {loadError}</p>}{!rows&&!loadError&&<p role="status">Loading tasks…</p>}{rows?.length===0&&!loadError&&<p>No assignments yet. Ask Ramo in chat to get started.</p>}
 {rows?.map(r=><article key={r.id}><strong>{r.continuation?'Continuation requested':taskLabels[r.status]||r.status}</strong> <time>{new Date(r.created).toLocaleString()}</time>
 <div>{String(r.text||'Assignment').slice(0,180)}</div>
 {(r.summary||r.reason)&&<p>{String(r.summary||r.reason).split('\n').find(Boolean)?.replace(/\*\*/g,'').slice(0,180)}</p>}
 <details><summary>Task details</summary><div>{cleanModelName(r.model||'')} · {r.steps.length} recorded tool steps · {r.source}</div><div>{r.chatId} {r.cwd}</div>{r.steps.map((s:any,i:number)=><div key={i}>{s.name} {s.path||''} {s.error?'failed':'finished'}</div>)}{r.inFlight&&<div>Unconfirmed action · {r.inFlight}</div>}<p>{r.summary||r.reason}</p>{r.delivery&&<p>Delivery · {r.delivery}</p>}</details>
 {(r.status==='interrupted'&&!r.continuation?['resume','dismiss']:r.status==='queued'?['prioritize','stop']:['running','preparing'].includes(r.status)?['stop']:[]).map(a=><button key={a} onClick={()=>void act(r.id,a)}>{a}</button>)}</article>)}</section>
}
export function AgentBrowser({ startUrl }: {startUrl?: string} = {}){
 const socket=useRef<ReturnType<typeof agent.watch>|null>(null),touch=useRef(0),[url,setUrl]=useState(''),[frame,setFrame]=useState(''),[state,setState]=useState<any>({}),[error,fail]=useState('');
 const editing=useRef(false);
 const [commandError,setCommandError]=useState('');
 const [opening,setOpening]=useState(false);
 const [zoom,setZoom]=useState(false);
 useEffect(()=>{
  let active=true,timer=0,last='';
  function clearFrame(){if(last)URL.revokeObjectURL(last);last='';setFrame('');}
  function open(){
   if(!active)return;
   function reconnect(){if(active){socket.current?.close();clearFrame();setState({});setOpening(false);fail('Disconnected. Reconnecting…');timer=window.setTimeout(open,2000)}}
   try{
    socket.current=agent.watch(data=>{
     if(!active)return;
     if(data===null)return reconnect();
     if(data instanceof Blob){const next=URL.createObjectURL(data);setFrame(next);if(last)URL.revokeObjectURL(last);last=next;return}
     const message=JSON.parse(data);
     if(message.commandError){setCommandError(message.commandError);setOpening(false);return}
     if(message.error){setOpening(false);return fail(message.error)}
     if(!message.closed)setOpening(false);
     if(message.closed)clearFrame();
     fail('');setState(message);if(!editing.current)setUrl(message.url||'');
    });
   }catch(e){fail(String(e));timer=window.setTimeout(open,3000)}
  }
  void open();return()=>{active=false;clearTimeout(timer);socket.current?.close();if(last)URL.revokeObjectURL(last)}
 },[]);
 const send=async(type:string,args={})=>{
  setCommandError('');
  try {
   if(!socket.current)throw Error('The browser connection is still opening. Try again shortly.');
   await socket.current.send({type,...args});
   return true;
  }catch(reason){setCommandError(String((reason as Error)?.message || reason));setOpening(false);return false}
 };
 const openBrowser=async()=>{
  setOpening(true);
  if(await send('take'))await send('navigate',{url:startUrl||'about:blank'});
 };

 const user=state.controlMode==='user';
 return <section className="agent-screen">
 <header>
  {state.closed
    ? <button type="button" disabled={opening} onClick={openBrowser}>{opening?'Opening…':'Open browser'}</button>
    : <button type="button" disabled={!state.controlMode} onClick={()=>void send(user?'resume':'take')}>{user?'Return control':'Take control'}</button>}
  {state.closed&&user&&<button type="button" onClick={()=>void send('resume')}>Return control</button>}
  <span>{state.browserName && state.browserName+' · '}{state.closed?'Browser closed':state.title||(state.url==='about:blank'?'New tab':'Connecting…')}</span>
 </header>
 {!state.closed&&state.controlMode&&<div role="status">{user?'You control the browser. Click a page field, then type or use the input below.':'Take control to navigate or type.'}</div>}
 {state.closed&&<p>Open the browser to navigate or sign in.</p>}
 <form onSubmit={e=>{e.preventDefault();editing.current=false;if(url.trim())void send('navigate',{url})}}>
 <button type="button" aria-label="Back" disabled={!user||state.closed} onClick={()=>void send('back')}>←</button><button type="button" aria-label="Forward" disabled={!user||state.closed} onClick={()=>void send('forward')}>→</button><button type="button" aria-label="Reload" disabled={!user||state.closed} onClick={()=>void send('reload')}>↻</button>
 <input aria-label="Browser address" placeholder="Enter a web address" value={url==='about:blank'?'':url} readOnly={!user} onChange={e=>{editing.current=true;setUrl(e.target.value)}} onKeyDown={e=>{if(e.key==='Escape'){editing.current=false;setUrl(state.url||'')}}}/><button disabled={!user||!url.trim()||url==='about:blank'}>Go</button></form>
 {error&&<p role="alert">{error}</p>}
 {commandError&&<p role="alert">{commandError}</p>}
 {frame&&<><button type="button" className="agent-zoom" aria-pressed={zoom} onClick={()=>setZoom(v=>!v)}>{zoom?'Fit to width':'Enlarge page'}</button>
 <div className={zoom?'agent-frame enlarged':'agent-frame'}><img src={frame} alt="Agent browser" tabIndex={0} style={{touchAction:user&&!zoom?'none':'auto'}} onClick={e=>{if(!user)return;e.currentTarget.focus();const r=e.currentTarget.getBoundingClientRect();send('click',{x:(e.clientX-r.left)/r.width,y:(e.clientY-r.top)/r.height})}}
 onWheel={e=>user&&!zoom&&send('scroll',{deltaY:e.deltaY,deltaX:e.deltaX})} onTouchStart={e=>touch.current=e.touches[0].clientY} onTouchMove={e=>{const y=e.touches[0].clientY;if(user&&!zoom)send('scroll',{deltaY:3*(touch.current-y)});touch.current=y}}
 onKeyDown={e=>{if(user&&!['Control','Shift','Alt','Meta'].includes(e.key)){e.preventDefault();send('key',{key:e.key,ctrl:e.ctrlKey,alt:e.altKey,shift:e.shiftKey,meta:e.metaKey})}}}/></div></>}
 {user&&!state.closed&&<form className="agent-browser-input" onSubmit={e=>{e.preventDefault();const input=e.currentTarget.querySelector('input')!;send('text',{text:input.value});input.value=''}}><input aria-label="Type into browser" placeholder="Type or paste into selected field" autoComplete="off" autoCapitalize="off"/><button>Insert</button><button type="button" onClick={()=>send('key',{key:'Enter'})}>Enter</button></form>}
 </section>
}
