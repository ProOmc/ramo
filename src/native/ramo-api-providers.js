'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {ReadableStream}=require('node:stream/web');
const {readSettings,updateSettings}=require(path.basename(__dirname)==='native'?'../runtime/settings-store.cjs':'./work/settings-store.cjs');

const GEMINI_ENDPOINT='https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const cleanText=(value,max=160)=>String(value??'').trim().slice(0,max);

const positiveTokens=value=>Number.isSafeInteger(value)&&value>0?value:undefined;
const usageProviders=new Set(['openai','anthropic','openrouter','gemini']);
const chatTool=tool=>tool?.type==='function'&&typeof tool.function?.name==='string';

// Both Setup's test and the worker gateway speak the same internal Chat
// Completions dialect. Translate once, at the provider boundary. The -1
// sentinel and the template flags belong to local model servers, not APIs.
function cloudRequest(provider,payload,responses){
  const {ramo_work_mode:mode,chat_template_kwargs:template,think,options,_chatStream,_ldrNative,
    max_tokens,max_completion_tokens,max_output_tokens,...request}=payload;
  const cap=positiveTokens(max_completion_tokens)??positiveTokens(max_output_tokens)??positiveTokens(max_tokens);
  request.stream=true;
  if(responses)return responsesRequest(request,cap);
  // An explicit direct call to a custom compatible server can still use its
  // configurable template; never pass the worker's generated local template.
  if(provider==='openai-compatible'&&mode===undefined&&template!==undefined)request.chat_template_kwargs=template;
  if(provider==='openai'||provider==='anthropic'||provider==='gemini'){
    delete request.top_k;
    delete request.min_p;
  }
  if(provider==='openai'&&Array.isArray(request.messages)){
    request.messages=request.messages.map(message=>{
      if(message?.role==='assistant'){
        const {reasoning_content,reasoning,reasoning_text,...official}=message;
        return official;
      }
      if(message?.role==='tool'){
        const {name,...official}=message;
        return official;
      }
      return message;
    });
  }
  if(mode!==undefined&&!usageProviders.has(provider))delete request.stream_options;
  if(!request.stream_options&&usageProviders.has(provider))request.stream_options={include_usage:true};
  if(cap!==undefined){
    if(provider==='openai'||provider==='openrouter')request.max_completion_tokens=cap;
    else if(provider==='openai-compatible'&&positiveTokens(max_completion_tokens)!==undefined)request.max_completion_tokens=cap;
    else request.max_tokens=cap;
  }
  // Preserve explicitly provided provider options. Only map a UI switch where
  // an identified model/protocol documents it; unknown models keep defaults.
  if(provider==='gemini'&&request.reasoning_effort===undefined&&!request.extra_body&&mode==='off'&&/^gemini-2\.5-flash(?:$|-)/i.test(request.model))request.reasoning_effort='none';
  return request;
}

function responsesRequest(payload,cap){
  const input=[];
  for(const message of (Array.isArray(payload.messages)?payload.messages:[])){
    if(message?.role==='tool'){
      input.push({type:'function_call_output',call_id:String(message.tool_call_id||''),output:String(message.content??'')});
      continue;
    }
    if(!['system','developer','user','assistant'].includes(message?.role))continue;
    const content=Array.isArray(message.content)?message.content.flatMap(part=>{
      if(typeof part==='string'||part?.type==='text')return [{type:'input_text',text:typeof part==='string'?part:part.text}];
      if(part?.type==='image_url'&&part.image_url?.url)return [{type:'input_image',image_url:part.image_url.url,detail:part.image_url.detail||'auto'}];
      return [];
    }):String(message.content??'');
    if(content.length)input.push({role:message.role,content});
    for(const call of (Array.isArray(message.tool_calls)?message.tool_calls:[])){
      input.push({type:'function_call',call_id:String(call.id||''),name:String(call.function?.name||''),arguments:String(call.function?.arguments||'{}')});
    }
  }
  const request={model:payload.model,input,stream:true};
  if(cap!==undefined)request.max_output_tokens=cap;
  const tools=(Array.isArray(payload.tools)?payload.tools:[]).filter(chatTool).map(({function:tool})=>({type:'function',strict:false,...tool}));
  if(tools.length){
    request.tools=tools;
    if(payload.tool_choice?.type==='function')request.tool_choice={type:'function',name:payload.tool_choice.function?.name};
    else if(['auto','none','required'].includes(payload.tool_choice))request.tool_choice=payload.tool_choice;
  }
  if(typeof payload.parallel_tool_calls==='boolean')request.parallel_tool_calls=payload.parallel_tool_calls;
  if(payload.reasoning)request.reasoning=payload.reasoning;
  else if(payload.reasoning_effort)request.reasoning={effort:payload.reasoning_effort};
  if(payload.text)request.text=payload.text;
  else if(payload.response_format?.type==='json_schema')request.text={format:{type:'json_schema',...payload.response_format.json_schema}};
  else if(payload.response_format?.type==='json_object')request.text={format:{type:'json_object'}};
  for(const key of ['store','temperature','top_p','metadata','include','truncation','service_tier']){
    if(payload[key]!==undefined)request[key]=payload[key];
  }
  return request;
}

function redactProvider(value,headers){
  const key=headers['x-api-key']||/^Bearer (.+)$/i.exec(headers.Authorization||'')?.[1];
  const text=String(value??'');
  return key?text.split(key).join('[configured credential]'):text;
}

function providerError(remote,headers,detail='',status,statusText=''){
  const message=typeof remote?.message==='string'?remote.message:typeof remote==='string'?remote:detail;
  const safe=redactProvider(message,headers).slice(0,1600);
  const error=Error('API provider returned '+(status?'HTTP '+status+(statusText?' '+redactProvider(statusText,headers):''):'a response error')+(safe?': '+safe:''));
  error.status=status;
  error.providerCode=redactProvider(remote?.status??remote?.code??'',headers).slice(0,100);
  return error;
}

function responseEvents(headers){
  let sawText=false,toolIndex=new Map();
  const callDelta=(item,index)=>({index,id:String(item.call_id||item.id||''),type:'function',function:{name:String(item.name||''),arguments:String(item.arguments||'')}});
  const emit=(delta={},finish_reason=null,usage)=>({choices:[{delta,finish_reason}],usage});
  function complete(result){
    if(result?.error||result?.status==='failed')throw providerError(result.error,headers,'The provider could not complete the request.');
    if(!Array.isArray(result?.output)&&typeof result?.output_text!=='string'&&result?.status!=='incomplete')throw Error('API provider returned no Responses result.');
    const delta={};
    const output=Array.isArray(result.output)?result.output:[];
    if(!sawText)delta.content=output.flatMap(item=>item.type==='message'?(item.content||[]):[]).filter(part=>part.type==='output_text').map(part=>part.text||'').join('')||result.output_text;
    const missing=output.filter(item=>item.type==='function_call'&&!toolIndex.has(item.id)).map(item=>{
      const index=toolIndex.size;toolIndex.set(item.id,index);return callDelta(item,index);
    });
    if(missing.length)delta.tool_calls=missing;
    const raw=result.usage;
    const usage=raw?{prompt_tokens:raw.input_tokens,completion_tokens:raw.output_tokens,total_tokens:raw.total_tokens}:undefined;
    const reason=result.status==='incomplete'?(result.incomplete_details?.reason==='max_output_tokens'?'length':'content_filter'):toolIndex.size?'tool_calls':'stop';
    return emit(delta,reason,usage);
  }
  return {
    json:complete,
    event(event){
      if(event.type==='error'||event.type==='response.failed')throw providerError(event.error||event.response?.error||event,headers);
      if(event.type==='response.completed'||event.type==='response.incomplete')return complete(event.response);
      if(event.type==='response.output_text.delta'&&typeof event.delta==='string'){sawText=true;return emit({content:event.delta});}
      if(event.type==='response.reasoning_summary_text.delta'&&typeof event.delta==='string')return emit({reasoning_content:event.delta});
      if(event.type==='response.output_item.added'&&event.item?.type==='function_call'){
        if(toolIndex.has(event.item.id))return;
        const index=toolIndex.size;toolIndex.set(event.item.id,index);
        return emit({tool_calls:[callDelta(event.item,index)]});
      }
      if(event.type==='response.function_call_arguments.delta'&&toolIndex.has(event.item_id))return emit({tool_calls:[{index:toolIndex.get(event.item_id),function:{arguments:event.delta}}]});
    }
  };
}

function normalizeEndpoint(value){
  let url;
  try{url=new URL(String(value||''));}catch{throw Error('Enter a valid API endpoint URL.');}
  if(url.username||url.password||url.search||url.hash||!['http:','https:'].includes(url.protocol))throw Error('Enter a valid API endpoint URL without credentials, query strings, or fragments.');
  const host=url.hostname.toLowerCase().replace(/^\[|\]$/g,'');
  const loopback=host==='localhost'||host==='::1'||/^127(?:\.\d{1,3}){3}$/.test(host);
  if(url.protocol!=='https:'&&!loopback)throw Error('API endpoints must use HTTPS; HTTP is allowed only on loopback.');
  let pathname=url.pathname.replace(/\/+$/,'');
  if(!/\/chat\/completions$/i.test(pathname))pathname=(pathname||'')+'/chat/completions';
  url.pathname=pathname;
  return url.href;
}

/**
 * Derive the model catalogue URL from a user-typed endpoint: strip any
 * trailing slash and any /chat/completions or /models suffix, keep the same
 * HTTPS/loopback rules as chat endpoints, then append /models. Works for
 * OpenAI, OpenRouter, NVIDIA and Google's OpenAI-compatible layer alike.
 */
function normalizeModelsBase(value){
  let url;
  try{url=new URL(String(value||''));}catch{throw Error('Enter a valid API endpoint URL.');}
  if(url.username||url.password||url.search||url.hash||!['http:','https:'].includes(url.protocol))throw Error('Enter a valid API endpoint URL without credentials, query strings, or fragments.');
  const host=url.hostname.toLowerCase().replace(/^\[|\]$/g,'');
  const loopback=host==='localhost'||host==='::1'||/^127(?:\.\d{1,3}){3}$/.test(host);
  if(url.protocol!=='https:'&&!loopback)throw Error('API endpoints must use HTTPS; HTTP is allowed only on loopback.');
  let pathname=url.pathname.replace(/\/+$/,'').replace(/\/(chat\/completions|models)$/i,'');
  url.pathname=pathname;
  url.search='';
  url.hash='';
  return url.href.replace(/\/+$/,'');
}

/**
 * Tolerant parser for the catalogue shapes providers actually return:
 * { data: [...] } (OpenAI/OpenRouter/NVIDIA/Google OpenAI layer),
 * { models: [...] } (Google native), a bare array, or { id/name } rows.
 * Google rows advertising supportedGenerationMethods are kept only when
 * they claim generateContent. Strips a leading "models/" prefix, dedupes,
 * caps at 500 entries, sorts by id.
 */
function extractModelRows(json){
  const raw=Array.isArray(json)?json:(Array.isArray(json?.data)?json.data:(Array.isArray(json?.models)?json.models:null));
  if(!raw)throw Error('The provider did not return a model list.');
  const seen=new Set(),models=[];
  for(const row of raw.slice(0,5000)){
    let id=typeof row==='string'?row:(row?.id??row?.name);
    if(typeof id!=='string')continue;
    id=id.trim().replace(/^models\//,'');
    if(!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,179}$/.test(id)||seen.has(id))continue;
    if(Array.isArray(row?.supportedGenerationMethods)&&!row.supportedGenerationMethods.includes('generateContent'))continue;
    seen.add(id);
    const label=typeof row?.displayName==='string'&&row.displayName.trim()?row.displayName.trim().slice(0,120):null;
    const description=typeof row?.description==='string'&&row.description.trim()?row.description.trim().slice(0,300):null;
    models.push({id,...(label?{label}:{}),...(description?{description}:{})});
    if(models.length>=500)break;
  }
  models.sort((a,b)=>a.id.localeCompare(b.id));
  return models;
}

function safeProfile(row){
  return {id:row.id,model:row.id,label:row.name,name:row.name,provider:row.provider,providerModel:row.model,endpoint:row.endpoint,auth:row.auth,kind:'api',ready:true};
}

function createElectronFetch(electronNet){
  if(typeof electronNet?.fetch==='function')return electronNet.fetch.bind(electronNet);
  if(typeof electronNet?.request!=='function')throw Error('Electron network transport is unavailable.');
  return (input,options={})=>new Promise((resolve,reject)=>{
    const request=electronNet.request({url:String(input),method:options.method||'GET',redirect:'error'});
    let settled=false,streamController=null;
    const fail=error=>{if(settled)return;settled=true;reject(error);};
    const abort=()=>{try{request.abort();}catch{}fail(Object.assign(Error('Request aborted'),{name:'AbortError'}));try{streamController?.error(Error('Request aborted'));}catch{}};
    if(options.signal?.aborted){abort();return;}
    options.signal?.addEventListener('abort',abort,{once:true});
    request.on('redirect',()=>{try{request.abort();}catch{}fail(Error('API endpoint redirects are not allowed.'));});
    request.on('error',error=>fail(error));
    request.on('response',response=>{
      const headers=response.headers||{},getHeader=name=>{const value=headers[String(name).toLowerCase()];return Array.isArray(value)?value.join(', '):value==null?null:String(value);};
      const body=new ReadableStream({start(controller){streamController=controller;response.on('data',chunk=>controller.enqueue(new Uint8Array(chunk)));response.on('end',()=>{try{controller.close();}catch{}options.signal?.removeEventListener('abort',abort);});response.on('error',error=>{try{controller.error(error);}catch{}});},cancel(){try{request.abort();}catch{}}});
      settled=true;
      const readText=async()=>{const reader=body.getReader(),parts=[];while(true){const {value,done}=await reader.read();if(done)break;parts.push(Buffer.from(value));}return Buffer.concat(parts).toString('utf8');};
      resolve({ok:Number(response.statusCode)>=200&&Number(response.statusCode)<300,status:Number(response.statusCode)||0,statusText:String(response.statusMessage||''),headers:{get:getHeader},body,text:readText,async json(){return JSON.parse(await readText());}});
    });
    for(const [name,value] of Object.entries(options.headers||{}))request.setHeader(name,String(value));
    if(options.body!==undefined)request.write(String(options.body));
    request.end();
  });
}

class RamoApiProviders{
  constructor({filePath,fetchImpl=globalThis.fetch,env=process.env,secretCodec}={}){
    if(!filePath)throw Error('API provider storage path is required.');
    if(typeof fetchImpl!=='function')throw Error('API network transport is unavailable.');
    this.filePath=filePath;this.fetchImpl=fetchImpl;this.env=env;this.settingsOptions={secretCodec};
  }
  // Environment variables still take precedence over protected credentials.
  _environmentKey(provider){
    const variable=RamoApiProviders.KNOWN[provider]?.env;
    return variable?String(this.env[variable]||'').trim():'';
  }
  _read(){return readSettings(this.filePath,this.settingsOptions);}
  _update(change){return updateSettings(this.filePath,change,this.settingsOptions);}
  list(){return this._read().providers.map(safeProfile);}
  setup(){
    const setup=this._read().setup;
    const tiers=setup?.tiers&&typeof setup.tiers==='object'?setup.tiers:{};
    const clean={};for(const tier of ['fast','smart','superSmart'])if(typeof tiers[tier]==='string'&&tiers[tier].trim())clean[tier]=tiers[tier].trim().slice(0,180);
    return {tiers:clean,complete:setup?.complete===true,ollamaPort:Number.isInteger(setup?.ollamaPort)?setup.ollamaPort:11434};
  }
  saveSetup(input={}){
    const tiers=input?.tiers&&typeof input.tiers==='object'?input.tiers:{},clean={};
    for(const tier of ['fast','smart','superSmart']){const name=String(tiers[tier]||'').trim();if(name){if(name.length>180||/[\x00-\x1f\x7f]/.test(name))throw Error('Enter a valid model name.');clean[tier]=name;}}
    return this._update(current=>{
      const ollamaPort=input?.ollamaPort===undefined?Number(current.setup?.ollamaPort)||11434:Number(input.ollamaPort);
      if(!Number.isInteger(ollamaPort)||ollamaPort<1||ollamaPort>65535)throw Error('Enter a valid Ollama port.');
      return current.setup={tiers:clean,complete:input?.complete===true,ollamaPort};
    });
  }
  async save(input={}){
    const name=cleanText(input.name,80),requested=String(input.provider||'openai-compatible'),knownProvider=RamoApiProviders.KNOWN[requested]?requested:'',provider=knownProvider||'openai-compatible',model=cleanText(input.model,180);
    if(!name)throw Error('Give this API model a name.');
    if(!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,179}$/.test(model))throw Error('Enter a valid provider model ID.');
    const definition=knownProvider?RamoApiProviders.KNOWN[knownProvider]:null;
    const endpoint=definition?definition.endpoint:normalizeEndpoint(input.endpoint);
    const auth=definition?.auth||(['bearer','x-api-key'].includes(input.auth)?input.auth:'bearer');
    const apiKey=String(input.apiKey||'').trim(),id=String(input.id||'');
    if(apiKey.length>4096||/[\r\n]/.test(apiKey))throw Error('Enter a valid API key.');
    return this._update(data=>{
      const index=data.providers.findIndex(row=>row?.id===id);
      const existing=index>=0?data.providers[index]:null;
      if(id&&!existing)throw Error('That API model profile no longer exists.');
      const known=knownProvider&&(Array.isArray(data.known)?data.known:[]).find(row=>row?.provider===knownProvider);
      const ownKey=apiKey||(existing?.provider===provider&&existing.keySource==='profile'?existing.key:'');
      if(!ownKey&&!known?.key&&!this._environmentKey(knownProvider))throw Error('Enter an API key or save one in the provider slot first.');
      const row={id:existing?.id||'api-'+randomUUID(),name,provider,model,endpoint,auth,keySource:ownKey?'profile':'provider'};
      if(ownKey)row.key=ownKey;
      if(existing)data.providers[index]=row;else data.providers.push(row);
      return safeProfile(row);
    });
  }
  async remove(id){
    return this._update(data=>{
      const before=data.providers.length;
      data.providers=data.providers.filter(row=>row?.id!==String(id));
      return before!==data.providers.length;
    });
  }
  /**
   * Known providers with one key each — the smallest thing that is not a
   * placeholder. Adding a provider here is the entire next feature: one
   * constant below, one row rendered wider in the dialog automatically.
   */
  static KNOWN = {
    openai: { name: 'OpenAI', endpoint: 'https://api.openai.com/v1/chat/completions', env: 'OPENAI_API_KEY' },
    openrouter: { name: 'OpenRouter', endpoint: 'https://openrouter.ai/api/v1/chat/completions', env: 'OPENROUTER_API_KEY' },
    anthropic: { name: 'Anthropic', endpoint: 'https://api.anthropic.com/v1/chat/completions', auth: 'x-api-key', headers: { 'anthropic-version': '2023-06-01' }, env: 'ANTHROPIC_API_KEY' },
    gemini: { name: 'Google Gemini', endpoint: GEMINI_ENDPOINT, env: 'GEMINI_API_KEY' },
    nvidia: { name: 'NVIDIA', endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions', env: 'NVIDIA_API_KEY' },
    coarena: { name: 'CoArena', endpoint: 'https://coarena.ai/api/v1/chat/completions', env: 'COARENA_API_KEY' },
    agentrouter: { name: 'AgentRouter', endpoint: 'https://agentrouter.org/v1/responses', env: 'AGENTROUTER_API_KEY', responses: true, headers: { 'User-Agent': 'claude-cli/1.0.0 (external, cli)' } },
  };

  /** Store (or replace) one OS-protected key for a known provider. */
  async setKnown(provider, apiKey) {
    const key = String(apiKey || '').trim();
    const def = RamoApiProviders.KNOWN[provider];
    if (!def) throw Error('Ramo does not know that provider yet.');
    if (!key) throw Error(`Paste your ${def.name} key first.`);
    if (/\s/.test(key) || key.length < 12 || key.length > 4096) throw Error('Enter the full API key — spaces are not allowed and keys are longer than that.');
    this._update(data=>{
      const known = Array.isArray(data.known) ? data.known.slice(0, 40) : [];
      const entry = { provider, savedAt: Date.now(), key };
      const index = known.findIndex((row) => row && row.provider === provider);
      if (index >= 0) known[index] = entry;
      else known.push(entry);
      data.known=known;
    });
    return this.knownStatus();
  }

  /** Remove one provider's key. */
  async clearKnown(provider) {
    this._update(data=>{
      data.known=(Array.isArray(data.known)?data.known:[]).filter(row=>row&&row.provider!==provider);
    });
    return this.knownStatus();
  }

  /** Masked status per known provider — never returns the key itself. */
  async knownStatus() {
    const data = this._read();
    const known = (Array.isArray(data.known) ? data.known : []).slice(0, 40);
    const rows = Object.entries(RamoApiProviders.KNOWN).map(([id, def]) => {
      const row = known.find((item) => item && item.provider === id);
      const key = this._environmentKey(id) || String(row?.key || '');
      const masked = key ? '••••' + (key.length > 4 ? key.slice(-4) : '') : null;
      return { provider: id, name: def.name, saved: !!masked, masked, savedAt: row?.savedAt || null };
    });
    return rows;
  }

  /**
   * A live call against a known provider with its stored key. Same transport
   * the model profiles use, so a key saved in Settings is genuinely wired into
   * the provider configuration — not a placeholder.
   */
  async knownChat(provider, payload, { signal, onChunk = () => {} } = {}) {
    const def = RamoApiProviders.KNOWN[provider];
    if (!def) throw Error('Ramo does not know that provider yet.');
    const data = this._read();
    const row = (Array.isArray(data.known) ? data.known : []).find((item) => item && item.provider === provider);
    const key = this._environmentKey(provider) || String(row?.key || '');
    if (!key) throw Error(`No ${def.name} key saved. Paste one in Settings → API keys or set ${def.env}.`);
    return this._execute(provider, def.endpoint, def.auth, key, payload, { signal, onChunk });
  }

  /**
   * Fetch the provider's live model catalogue with an API key. When the
   * profile id is supplied (editing an existing row) and no fresh key is
   * typed, the stored key is used and the saved endpoint/auth are kept.
   * Never echoes the key; error text is redacted before it surfaces.
   */
  async fetchModels(input = {}) {
    const editingId = String(input.id || '').trim();
    let endpoint = String(input.endpoint || '').trim();
    let auth = input.auth === 'x-api-key' ? 'x-api-key' : (input.auth === 'bearer' ? 'bearer' : '');
    let key = String(input.apiKey || '').trim();
    if (!key) key = this._environmentKey(String(input.provider || ''));
    if (editingId) {
      const row = this._read().providers.find((item) => item.id === editingId);
      if (row) {
        if (!endpoint) endpoint = row.endpoint;
        if (!auth) auth = row.auth === 'x-api-key' ? 'x-api-key' : 'bearer';
        if (!key) key = await this._key(row);
      } else if (!endpoint || !key) {
        throw Error('That API model profile no longer exists.');
      }
    }
    if (!endpoint) throw Error('Enter the API base URL first, then fetch the model list.');
    if (!auth) auth = 'bearer';
    if (!key) throw Error('Enter the API key first, then fetch the model list.');
    if (/[\r\n]/.test(key) || key.length > 4096) throw Error('Enter a valid API key.');
    const modelsUrl = normalizeModelsBase(endpoint) + '/models';
    const headers = auth === 'x-api-key' ? { 'x-api-key': key } : { 'Authorization': 'Bearer ' + key };
    let response;
    try { response = await this.fetchImpl(modelsUrl, { method: 'GET', headers, redirect: 'error' }); }
    catch (error) {
      if (error?.name === 'AbortError') throw Error('Model list request cancelled.');
      throw Error('The provider could not be reached. Check the endpoint and your network connection.');
    }
    if (!response.ok) {
      let bodyText = '';
      try { if (typeof response.text === 'function') bodyText = await response.text(); } catch {}
      let detail = '';
      try { const parsed = bodyText ? JSON.parse(bodyText) : null; const envelope = Array.isArray(parsed) ? parsed[0] : parsed; const remote = envelope?.error ?? envelope; detail = typeof remote?.message === 'string' ? remote.message : (typeof remote === 'string' ? remote : ''); } catch { detail = bodyText; }
      detail = (key ? String(detail).split(key).join('[configured credential]') : String(detail)).trim().slice(0, 300);
      throw Error('Provider returned HTTP ' + (response.status || 0) + (response.statusText ? ' ' + response.statusText : '') + (detail ? ': ' + detail : '') + '. Check the base URL and the key.');
    }
    let json;
    try { json = typeof response.json === 'function' ? await response.json() : JSON.parse(await response.text()); }
    catch { throw Error('The provider did not return a readable model list (expected JSON).'); }
    const models = extractModelRows(json);
    if (!models.length) throw Error('The provider returned an empty model list. Check the base URL covers chat models.');
    return { models, count: models.length, url: modelsUrl };
  }

  _execute(provider, endpoint, auth, key, payload, { signal, onChunk = () => {} } = {}) {
    const definition=RamoApiProviders.KNOWN[provider];
    const headers={
      ...definition?.headers,
      'Content-Type':'application/json',
      'Accept':'text/event-stream, application/json',
      ...(auth==='x-api-key'?{'x-api-key':key}:{Authorization:'Bearer '+key}),
    };
    const request=cloudRequest(provider,payload,definition?.responses);
    return this._deliver(endpoint,headers,request,{signal,onChunk,responses:definition?.responses});
  }
  async _deliver(endpoint, headers, request, { signal, onChunk = () => {}, responses = false } = {}) {
    if(signal?.aborted)throw Error('API request cancelled.');
    let response;
    try{response=await this.fetchImpl(endpoint,{method:'POST',headers,body:JSON.stringify(request),signal,redirect:'error'});}
    catch(error){if(signal?.aborted||error?.name==='AbortError')throw Error('API request cancelled.');throw Error('API provider could not be reached. Check the endpoint and network connection.');}
    if(!response.ok){
      let payload=null,bodyText='';
      try{
        if(typeof response.text==='function'){bodyText=await response.text();try{payload=JSON.parse(bodyText);}catch{}}
        else payload=await response.json();
      }catch{}
      const envelope=Array.isArray(payload)?payload[0]:payload;
      throw providerError(envelope?.error??envelope,headers,bodyText,response.status,response.statusText);
    }
    const native=responses?responseEvents(headers):null;
    const contentType=response.headers?.get?.('content-type')||'';
    if(!/text\/event-stream/i.test(contentType)){
      let result;try{result=await response.json();}catch{throw Error('API provider returned an unreadable response.');}
      if(result?.error)throw providerError(result.error,headers);
      const choice=result?.choices?.[0],delta={...choice?.message};
      if(Array.isArray(delta.tool_calls))delta.tool_calls=delta.tool_calls.map((call,index)=>({index,...call}));
      const event=native?native.json(result):choice?{choices:[{delta,finish_reason:choice.finish_reason||null}],usage:result.usage}:null;
      if(!event)throw Error('API provider returned no chat completion.');
      onChunk(event);
      return {usage:event.usage||{},finish_reason:event.choices?.[0]?.finish_reason||'stop'};
    }
    if(!response.body?.getReader)throw Error('API provider streaming is unavailable.');
    const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='',eventData=[],usage={},finishReason='stop',completed=false;
    const dispatch=()=>{
      if(!eventData.length)return;
      const raw=eventData.join('\n');eventData=[];
      if(raw.trim()==='[DONE]')return;
      let event;try{event=JSON.parse(raw);}catch{throw Error('API provider returned malformed streaming data.');}
      if(event.error)throw providerError(event.error,headers);
      if(native)event=native.event(event);
      if(!event)return;
      if(event.usage)usage=event.usage;
      const choice=event.choices?.[0];if(choice?.finish_reason){finishReason=String(choice.finish_reason);completed=true;}
      if(event.choices?.length||event.usage)onChunk(event);
    };
    const consumeLine=line=>{
      if(line===''){dispatch();return;}
      if(line.startsWith(':'))return;
      const colon=line.indexOf(':'),field=colon<0?line:line.slice(0,colon),value=colon<0?'':line.slice(colon+1).replace(/^ /,'');
      if(field==='data')eventData.push(value);
    };
    try{
      while(true){
        const {value,done}=await reader.read();buffer+=decoder.decode(value||new Uint8Array(),{stream:!done});
        let newline;while((newline=buffer.indexOf('\n'))>=0){let line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);if(line.endsWith('\r'))line=line.slice(0,-1);consumeLine(line);}
        if(done)break;
        if(signal?.aborted)throw Error('API request cancelled.');
      }
      if(buffer)consumeLine(buffer.endsWith('\r')?buffer.slice(0,-1):buffer);
      dispatch();
      if(native&&!completed)throw Error('The provider closed its Responses stream before it finished. Try again.');
    }catch(error){try{await reader.cancel();}catch{}if(signal?.aborted||error?.name==='AbortError')throw Error('API request cancelled.');throw error;}
    return {usage,finish_reason:finishReason};
  }
  async _key(row,data){
    const envKey=this._environmentKey(row.provider);
    if(envKey)return envKey;
    const known=row.keySource==='provider'?(data||this._read()).known?.find?.(slot=>slot?.provider===row.provider):null;
    const key=String(row.keySource==='provider'?known?.key||'':row.key||'');
    if(!key)throw Error('The saved API key is unavailable. Re-enter it in API model settings or set the provider environment variable.');
    return key;
  }
  // Retain the older caller's method name, but route through the same key
  // lookup, request conversion and stream handling as saved model profiles.
  async knownResponsesChat(provider,payload,options){
    if(!RamoApiProviders.KNOWN[provider]?.responses)throw Error('That provider has no Responses API transport.');
    return this.knownChat(provider,payload,options);
  }
  async chat(id,payload,{signal,onChunk=()=>{}}={}){
    const data=this._read();
    const row=data.providers.find(item=>item?.id===String(id));
    if(!row)throw Error('API model profile was not found.');
    if(signal?.aborted)throw Error('API request cancelled.');
    const key=await this._key(row,data);
    return this._execute(row.provider,row.endpoint,row.auth,key,{...payload,model:row.model},{signal,onChunk});
  }
}

module.exports={RamoApiProviders,GEMINI_ENDPOINT,normalizeEndpoint,normalizeModelsBase,extractModelRows,createElectronFetch};
