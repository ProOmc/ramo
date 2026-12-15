'use strict';
const http=require('http'),crypto=require('crypto');
// The model request gets its own connection.
//
// The desktop process reaches the same local server for its control plane
// (the model list and the service probe), and those calls use Node's global
// agent, whose keep-alive pool can still hold a socket that the server has
// already closed. A request written to such a socket never reaches the server
// and never fails either: it is silently discarded, and the task hangs until
// the gateway gives up. A fresh connection per model request removes that
// failure mode completely, at the cost of one local handshake.
const modelAgent=new http.Agent({keepAlive:false,maxSockets:Infinity});
// How long the local model may take to start answering.
//
// A cold model loads its weights before the first token, so the bound is
// generous. It covers the response headers only: once the model starts
// answering, the stream is never cut off, because a long answer is normal.
const HEADERS_TIMEOUT_MS=120000;
function ollamaPayload(body,model){const names=new Map();const messages=(body.messages||[]).map(m=>{
 const out={role:m.role==='developer'?'system':m.role,content:typeof m.content==='string'?m.content:''};
 if(Array.isArray(m.content)){out.content=m.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');const images=m.content.filter(c=>c.type==='image_url').map(c=>{const match=/^data:image\/[^;]+;base64,(.+)$/s.exec(c.image_url?.url||'');if(!match)throw Error('Work images must be attached as local image data');return match[1];});if(images.length)out.images=images;}
 if(m.reasoning_content)out.thinking=m.reasoning_content;
 if(m.tool_calls){out.tool_calls=m.tool_calls.map(t=>{names.set(t.id,t.function.name);return {function:{name:t.function.name,arguments:typeof t.function.arguments==='string'?JSON.parse(t.function.arguments||'{}'):t.function.arguments}};});}
 if(m.role==='tool')out.tool_name=names.get(m.tool_call_id)||m.name||'';return out;
 });return {model:model.model,messages,tools:body.tools,stream:true,think:!!body.chat_template_kwargs?.enable_thinking,options:{num_ctx:model.context||32768,num_predict:body.max_tokens??-1,...(Number.isFinite(body.temperature)?{temperature:body.temperature}:{}),...(Number.isFinite(body.top_p)?{top_p:body.top_p}:{}),...(Number.isFinite(body.top_k)?{top_k:body.top_k}:{}),...(Number.isFinite(body.min_p)?{min_p:body.min_p}:{}),...(Number.isFinite(body.seed)?{seed:body.seed}:{})}};
}
function ollamaChunk(packet,state){if(packet.error)throw Error(packet.error);const delta={};if(packet.message?.content)delta.content=packet.message.content;if(packet.message?.thinking)delta.reasoning_content=packet.message.thinking;
 if(packet.message?.tool_calls?.length){state.hasTools=true;delta.tool_calls=packet.message.tool_calls.map(t=>{const index=state.nextTool++;return {index,id:'call_'+state.id+'_'+index,type:'function',function:{name:t.function.name,arguments:JSON.stringify(t.function.arguments||{})}};});}
 return {id:state.id,choices:[{index:0,delta,finish_reason:packet.done?(packet.done_reason==='length'?'length':state.hasTools?'tool_calls':'stop'):null}],...(packet.done?{usage:{prompt_tokens:packet.prompt_eval_count||0,completion_tokens:packet.eval_count||0,total_tokens:(packet.prompt_eval_count||0)+(packet.eval_count||0),prompt_eval_duration:packet.prompt_eval_duration||0,eval_duration:packet.eval_duration||0,total_duration:packet.total_duration||0,load_duration:packet.load_duration||0}}:{})}
}
class OllamaRequestError extends Error {
 constructor(message,status){super(message);this.status=status;}
}

function sendOllamaChat(model,payload,{signal,onChunk,headersTimeoutMs,textOnly}){
 return new Promise((resolve,reject)=>{
  const state={id:crypto.randomBytes(8).toString('hex'),nextTool:0,hasTools:false};
  let done=false;
  const limit=Number.isFinite(Number(headersTimeoutMs))&&Number(headersTimeoutMs)>0?Number(headersTimeoutMs):HEADERS_TIMEOUT_MS;
  const request=http.request({
   host:'127.0.0.1',port:model.port,path:'/api/chat',method:'POST',
   headers:{'Content-Type':'application/json'},signal,agent:modelAgent,
  },response=>{
   request.setTimeout(0);
   let buffer='';
   response.setEncoding('utf8');
   const consume=line=>{
    if(!line.trim())return;
    const packet=JSON.parse(line);
    if(packet.error||response.statusCode!==200)throw new OllamaRequestError(String(packet.error||'Ollama HTTP '+response.statusCode),response.statusCode);
    if(packet.done)done=true;
    if(textOnly&&packet.message?.tool_calls?.length)throw Error('Ollama returned a tool call for a text-only request.');
    onChunk(ollamaChunk(packet,state));
   };
   response.on('data',chunk=>{
    buffer+=chunk;
    try{
     let split;
     while((split=buffer.indexOf('\n'))>=0){consume(buffer.slice(0,split));buffer=buffer.slice(split+1);}
     if(buffer.length>32*1024*1024)throw Error('Ollama stream frame exceeds 32 MiB');
    }catch(error){request.destroy(error);}
   });
   response.on('end',()=>{
    try{
     if(buffer.trim())consume(buffer);
     if(!done)throw Error('Ollama stream ended before completion');
     resolve();
    }catch(error){reject(error);}
   });
   response.on('error',reject);
  });
  request.on('error',reject);
  request.setTimeout(limit,()=>request.destroy(new Error('The local model did not start answering within '+Math.round(limit/1000)+' seconds.')));
  try{request.end(JSON.stringify(payload));}catch(error){request.destroy();reject(error);}
 });
}

const unsupported = new Map();
const rememberForMs = 5 * 60_000;
async function ollamaChat(model,body,options){
 const original=ollamaPayload(body,model);
 const key=model.port+':'+model.model;
 const prior=unsupported.get(key);
 const limits=new Set(prior?.expires>Date.now()?prior.features:[]);
 for(;;){
  options.signal?.throwIfAborted();
  const omitTools=limits.has('tools')&&original.tools?.length>0;
  if(omitTools&&body.tool_choice&&!['auto','none'].includes(body.tool_choice)){
   throw Error('This Ollama model cannot use tools. Choose a model with tool support.');
  }
  const withoutThinking=limits.has('thinking');
  const payload={
   ...original,
   think:withoutThinking?undefined:original.think,
   tools:omitTools?undefined:original.tools,
   messages:withoutThinking?original.messages.map(({thinking,...message})=>message):original.messages,
  };
  if(omitTools)payload.messages=[{role:'system',content:'This model is in text-only mode and has no tools. Do not claim to read, search, or change anything. If a request needs tools, say to switch to a model that supports tools.'},...payload.messages];
  let emitted=false;
  try{
   return await sendOllamaChat(model,payload,{...options,textOnly:omitTools,onChunk:chunk=>{
    // Nothing after an answer, thought, tool request, or terminal event can
    // cause a replay. A tool request already emitted may be acted on elsewhere.
    if(chunk.choices?.some(c=>c.finish_reason||Object.keys(c.delta||{}).length))emitted=true;
    options.onChunk(chunk);
   }});
  }catch(error){
   const feature=error instanceof OllamaRequestError&&[200,400].includes(error.status)
    ? /\bdoes not support (thinking|tools)[.!]?\s*$/i.exec(error.message)?.[1]?.toLowerCase() : undefined;
   if(emitted||options.signal?.aborted||!feature||limits.has(feature))throw error;
   if((feature==='thinking'&&payload.think===undefined)||(feature==='tools'&&!payload.tools?.length))throw error;
   limits.add(feature);
   unsupported.set(key,{features:[...limits],expires:Date.now()+rememberForMs});
   if(unsupported.size>128)unsupported.delete(unsupported.keys().next().value);
  }
 }
}
module.exports={ollamaPayload,ollamaChunk,ollamaChat,HEADERS_TIMEOUT_MS,modelAgent};
