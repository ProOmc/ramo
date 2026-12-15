'use strict';

function modelActionError(error, action = 'update model settings') {
  const raw = String(error?.message || error || '').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '');
  if (/cancel(?:led|ed)/i.test(raw)) return 'Canceled.';
  if (/runs remotely through Ollama|not a chat model/i.test(raw)) return raw;
  if (/model.*not found|model name.*required|choose (?:an |a )?(?:installed |ollama )?model/i.test(raw)) return 'Ramo couldn’t find that model. Choose an installed model in Settings → Setup, then try again.';
  if (/ECONNREFUSED|fetch failed|did not (?:respond|answer)|timed out|unreachable/i.test(raw)) return 'Ramo couldn’t reach the local server. Start it, then choose Refresh status.';
  if (/ENOENT|not installed|not configured|does not exist|select an existing/i.test(raw)) return 'A required app or file is missing. For Ollama, check Settings → Setup. For a custom server, check the files you selected.';
  if (/not enough (?:memory|ram)|insufficient (?:memory|ram)|out of memory|available (?:vram|ram)/i.test(raw)) return 'There isn’t enough free memory to load this model. Close other apps or choose a smaller model.';
  if (/port.*(?:between|range|number|already in use)|EADDRINUSE/i.test(raw)) return 'That port is unavailable. Choose another port in the server’s advanced options.';
  if (/name.*(?:required|enter)|enter.*name/i.test(raw)) return 'Enter a name for this server.';
  return 'Ramo couldn’t ' + action + '. Try Refresh status. If it still fails, open the profile’s advanced details for logs.';
}

if (typeof module === 'object' && module.exports) module.exports = { modelActionError };
if (typeof document !== 'undefined') (()=>{
  const api=window.ramoModels;
  const root=document.getElementById('models');
  const message=document.getElementById('message');
  const notify=(msg,err=false)=>{message.textContent=String(msg);message.className='message'+(err?' err':'');};
  const el=(tag,txt,cls)=>{const n=document.createElement(tag);if(txt!=null)n.textContent=String(txt);if(cls)n.className=cls;return n;};
  const button=(label,cb,cls)=>{const b=el('button',label,cls);b.type='button';b.addEventListener('click',async()=>{
    b.disabled=true;try{
      notify('Working…');
      const result=await cb();
      if(result?.status==='failed'||result?.status==='timeout'||result?.error){notify(modelActionError(result.error||result.message,'complete that action'),true);return;}
      if(result?.status==='cancelled')notify('Canceled.');
      else if(label.startsWith('Start'))notify('Start requested. Large models may take a while; choose Refresh status to check.');
      else if(label.startsWith('Stop'))notify('Stop requested.');
      else notify('Done.');
      await render();
    } catch(e){notify(modelActionError(e,'complete that action'),true);}finally{b.disabled=false;}
  });return b;};
  const field=(label,value,type='text')=>{
    const holder=el('label',null,'field');holder.append(el('span',label));const input=el('input');input.type=type;
    if(type==='checkbox')input.checked=!!value;else input.value=value??'';
    holder.append(input);return {holder,input};
  };
  async function render(){
    const rows=await api.status();
    // Status polling must never pull the user to the top of the model list.
    const scrollNodes=[document.scrollingElement,root,...(function*(){let node=root.parentElement;while(node){if(node.scrollHeight>node.clientHeight)yield node;node=node.parentElement;}})()].filter(Boolean);
    const positions=scrollNodes.map(node=>[node,node.scrollTop,node.scrollLeft]);
    root.replaceChildren();
    for(const p of rows){
      const card=el('section',null,'model');
      const top=el('div',null,'top');
      top.append(el('div',p.title,'title'));
      const pill=el('span',(p.state||'Offline')+' · '+p.ownership,'pill '+(p.online?'online':'offline'));
      top.append(pill);card.append(top);
      card.append(el('div',p.description,'meta'));
      card.append(el('div',`${p.kind.toUpperCase()} · ${p.model} · ${p.endpoint}`,'meta'));
      const actions=el('div',null,'actions');
      actions.append(button('Start server',()=>api.start(p.id),'secondary'));
      if(p.canStartServerOnly)actions.append(button('Start without loading a model',()=>api.startServerOnly(p.id),'secondary'));
      if(p.kind==='llama'||p.kind==='custom')actions.append(button('Try loading with limited memory',()=>api.startWithOverride(p.id),'secondary'));
      if(p.kind==='ollama'){
        const installed=p.ollamaModels||(p.installedModels||[]).map(name=>({name,localChat:true}));
        if(installed.length){
          const label=el('label','Model to load '),picker=el('select');
          picker.setAttribute('aria-label','Installed Ollama model');
          for(const row of installed){
            const option=el('option',row.name+(row.remote?' · Remote through Ollama':row.localChat?'':' · Not a chat model'));
            option.value=row.name;option.disabled=!row.localChat;picker.append(option);
          }
          const first=installed.find(row=>row.localChat&&row.name===p.model)||installed.find(row=>row.localChat);
          if(first)picker.value=first.name;
          else card.append(el('p','These models are listed for reference. Add a local chat model in Settings → Setup to load it here.'));
          label.append(picker);actions.append(label);
          if(first)actions.append(button('Load selected model',()=>api.wake(p.id,picker.value)));
        }else card.append(el('p',p.online?'No installed models. Add one in Settings → Setup.':'Start Ollama to see the models on this PC.'));
      }else if(p.model)actions.append(button('Wake / load model',()=>api.wake(p.id)));
      if(p.canStop)actions.append(button('Stop server',()=>api.stop(p.id),'danger'));
      if(p.kind==='script'){
        actions.append(button('Choose launch script (.ps1)',async()=>({message:await api.choose(p.id,'loaderPath')||'Unchanged'}),'secondary'));
      }
      if(p.kind!=='ollama'&&p.kind!=='script'){
        actions.append(button('Choose server program (.exe)',async()=>({message:await api.choose(p.id,'exe')||'Unchanged'}),'secondary'));
        actions.append(button('Choose model file (.gguf)',async()=>({message:await api.choose(p.id,'modelPath')||'Unchanged'}),'secondary'));
      }
      if(p.kind==='bonsai')actions.append(button('Select router preset',async()=>({message:await api.choose(p.id,'preset')||'Unchanged'}),'secondary'));
      if(p.id.startsWith('custom_'))actions.append(button('Delete profile',()=>api.remove(p.id),'danger'));
      card.append(actions);
      if(p.preset)card.append(el('div','Router preset: '+p.preset,'inputpath'));
      if(p.loaderPath)card.append(el('div','Launch script: '+p.loaderPath,'inputpath'));
      if(p.kind==='script'&&!p.loaderPath)card.append(el('div','Choose a launch script only if you trust its source.','inputpath'));
      if(p.exe)card.append(el('div','Server: '+p.exe,'inputpath'));
      if(p.modelPath)card.append(el('div','Model: '+p.modelPath,'inputpath'));
      if(p.id==='qwen36'&&!p.modelPath)card.append(el('div','Choose the Qwen3.6 model file before starting.','inputpath'));
      if(p.id==='qwen36'&&p.modelPath&&p.modelState==='unloaded')card.append(el('div','The server is running but the model is not loaded. It loads on the first request, or use Wake / load model.','inputpath'));
      if(p.kind==='custom'&&!p.modelPath)card.append(el('div','Choose a server program and a model file.','inputpath'));
      const details=el('details',null,'advanced');
      details.append(el('summary','Advanced options and logs'));
      const controls=el('div',null,'row');
      const alias=field('Model name / Ollama tag',p.model);
      const ctx=field('Context tokens',p.context||8192,'number');
      const threads=field('CPU threads',p.threads||8,'number');
      const port=field('Port',p.port,'number');
      const gpu=field('GPU layers',p.gpu||'all');
      const cpuMoe=field('CPU MoE',p.cpuMoe,'checkbox');
      const flash=field('Flash attention',p.flash,'checkbox');
      const kv=field('KV quantization',p.kv||'q8_0');
      if(p.kind!=='ollama')controls.append(alias.holder);
      if(p.kind!=='ollama'&&p.kind!=='script')controls.append(ctx.holder,threads.holder);
      if(p.kind==='custom'||p.kind==='llama')controls.append(port.holder,gpu.holder,cpuMoe.holder,flash.holder,kv.holder);
      if(p.kind==='script')controls.append(port.holder);
      details.append(controls);
      const save=button('Save profile',()=>api.update(p.id,{
        ...((p.kind==='bonsai'||p.kind==='ollama')?{}:{model:alias.input.value}),
        ...(p.kind==='ollama'||p.kind==='script'?{}:{context:Number(ctx.input.value),threads:Number(threads.input.value)}),
        ...((p.kind==='llama'||p.kind==='custom')?{port:Number(port.input.value),gpu:gpu.input.value,cpuMoe:cpuMoe.input.checked,flash:flash.input.checked,kv:kv.input.value}:{}),
        ...(p.kind==='script'?{port:Number(port.input.value)}:{})
      }));
      if(p.kind!=='ollama')details.append(save);
      if(p.kind==='bonsai')details.append(el('p','When a router preset exists, context and GPU settings come from that preset. Select the existing preset you intend to use.'));
      const log=el('pre',p.logs.join('\n')||'No events recorded yet.','logs');details.append(log);card.append(details);
      root.append(card);
    }
    for(const [node,top,left] of positions){node.scrollTop=top;node.scrollLeft=left;}
  }
  document.getElementById('close').addEventListener('click',()=>api.close());
  document.getElementById('refresh').addEventListener('click',async()=>{
    notify('Checking local servers…');
    try { await render(); notify('Status updated.'); } catch(e){notify(modelActionError(e,'check the local servers'),true);}
  });
  document.getElementById('add').addEventListener('click',async()=>{
    try{const name=document.getElementById('new-name').value;const port=Number(document.getElementById('new-port').value);const result=await api.add(name,port,document.getElementById('new-kind').value);notify('Added '+result.title);await render();}
    catch(e){notify(modelActionError(e,'add this server'),true);}
  });
  render().catch(e=>notify(modelActionError(e,'load server settings'),true));
  let lastUserScroll=0;
  root.addEventListener('wheel',()=>{lastUserScroll=Date.now();},{passive:true});
  root.addEventListener('touchmove',()=>{lastUserScroll=Date.now();},{passive:true});
  setInterval(()=>{ if(root.querySelector('details[open]') || root.contains(document.activeElement) || Date.now()-lastUserScroll<15000)return; render().catch(()=>{}); },12000);
})();
