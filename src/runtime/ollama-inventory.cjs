'use strict';
const http = require('node:http');
const { isRemoteOllamaModel, isLocalOllamaChatModel } = require('./ollama-tier-defaults.cjs');
const ollamaPort = value => Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 65535 ? Number(value) : 11434;
const clean = value => typeof value === 'string' ? value.trim() : '';
const modelNameKey = value => clean(value).replace(/^ollama:/, '').replace(/:latest$/, '');

function normalizeModelList(models) {
  const found = new Map();
  for (const item of models.slice(0, 512)) {
    const name = clean(item?.name || item?.model);
    if (!name || name.length > 180 || /[\x00-\x1f\x7f\s]/.test(name)) continue;
    const remote = isRemoteOllamaModel(item);
    if (found.has(name) && (!remote || found.get(name).remote)) continue;
    const remoteHost = clean(item.remote_host);
    let safeHost = '';
    try {
      const url = new URL(remoteHost);
      if (['http:', 'https:'].includes(url.protocol)) safeHost = (url.username || url.password || url.search || url.hash) ? url.origin + url.pathname : remoteHost;
    } catch { /* Keep the remote flag even if the upstream host is malformed. */ }
    found.set(name, {
      name, family: clean(item.details?.family).slice(0, 80),
      parameters: clean(item.details?.parameter_size).slice(0, 40),
      quantization: clean(item.details?.quantization_level).slice(0, 40),
      size: Number.isFinite(Number(item.size)) ? Math.max(0, Number(item.size)) : null,
      remote,
      remote_model: clean(item.remote_model).slice(0, 180),
      remote_host: safeHost.slice(0, 1024),
      capabilities: Array.isArray(item.capabilities)
        ? [...new Set(item.capabilities.slice(0, 24).map(value => clean(value).toLowerCase()).filter(value => /^[a-z0-9_-]{1,32}$/.test(value)))]
        : [],
    });
  }
  return [...found.values()].sort((a,b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

async function localOllamaChatName(port, model, { inventory, fetchImpl = globalThis.fetch } = {}) {
  const requested = { name: clean(model).replace(/^ollama:/, '') };
  if (isRemoteOllamaModel(requested)) throw Error('This model runs remotely through Ollama. Choose a chat model on this PC instead.');
  const found = inventory?.port === ollamaPort(port) ? inventory : await readOllamaInventory(port);
  if (!found.online) throw Error('Ollama is not running. Open Ollama and check the model list.');
  const key = modelNameKey(requested.name);
  const matching = found.models.filter(row => modelNameKey(row.name) === key);
  if (matching.some(isRemoteOllamaModel)) throw Error('This model runs remotely through Ollama. Choose a chat model on this PC instead.');
  const selected = matching.find(row => row.name === requested.name) || matching[0];
  if (!selected) throw Error('That model is not installed. Choose another model from the list.');
  if (!isLocalOllamaChatModel(selected)) throw Error('That Ollama model is not a chat model. Choose a chat model instead.');
  // Ollama 0.40+ supports an explicit local source flag, rejecting aliases
  // rewritten to remote even between the inventory request and inference.
  // Older installations still require the fresh, verified local tags above.
  try {
    const res = await fetchImpl('http://127.0.0.1:' + found.port + '/api/version', { redirect: 'error', signal: AbortSignal.timeout(1200) });
    if (res.ok) {
      const match = /^(\d+)\.(\d+)\./.exec((await res.json())?.version || '');
      if (match && (Number(match[1]) > 0 || Number(match[2]) >= 40)) {
        return /:local$/i.test(selected.name) ? selected.name : selected.name + ':local';
      }
    }
  } catch { /* Older or compatible Ollama servers may not provide /api/version. */ }
  return selected.name;
}

function readOllamaInventory(value) {
  const port = ollamaPort(value);
  const offline = () => ({online:false,port,models:[],error:'Ollama did not respond on port '+port+'. Open Ollama, then check again.'});
  return new Promise(resolve => {
    const req = http.get({host:'127.0.0.1',port,path:'/api/tags',agent:false,signal:AbortSignal.timeout(3000)}, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > 1048576) req.destroy(Error('Model list is too large.'));
      });
      response.on('error', () => resolve(offline()));
      response.on('end', () => {
        try {
          const data=JSON.parse(body);
          if (response.statusCode !== 200 || !Array.isArray(data.models)) return resolve(offline());
          resolve({online:true,port,models:normalizeModelList(data.models),error:''});
        } catch { resolve(offline()); }
      });
    });
    req.on('error', () => resolve(offline()));
  });
}

function createInventoryCache(read = readOllamaInventory, maxAgeMs = 4000) {
  let slot;
  return {
    current: port => slot?.port === ollamaPort(port) ? slot.value : undefined,
    load(value, force = false) {
      const port = ollamaPort(value);
      if (slot?.port === port && (slot.promise || (!force && Date.now() - slot.at < maxAgeMs))) return slot.promise || Promise.resolve(slot.value);
      const next = { port, value: slot?.port === port ? slot.value : undefined };
      slot = next;
      next.promise = read(port).then(result => { next.value = result; next.at = Date.now(); return result; }).finally(() => { next.promise = null; });
      return next.promise;
    }
  };
}

module.exports = { ollamaPort, modelNameKey, normalizeModelList, readOllamaInventory, localOllamaChatName, createInventoryCache };
