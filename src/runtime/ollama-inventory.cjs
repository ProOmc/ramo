'use strict';
const http = require('node:http');
const ollamaPort = value => Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 65535 ? Number(value) : 11434;
const clean = value => typeof value === 'string' ? value.trim() : '';
const modelNameKey = value => clean(value).replace(/^ollama:/, '').replace(/:latest$/, '');

function normalizeModelList(models) {
  const found = new Map();
  for (const item of models.slice(0, 512)) {
    const name = clean(item?.name || item?.model);
    if (!name || name.length > 180 || /[\x00-\x1f\x7f\s]/.test(name) || found.has(name)) continue;
    found.set(name, {
      name, family: clean(item.details?.family).slice(0, 80),
      parameters: clean(item.details?.parameter_size).slice(0, 40),
      quantization: clean(item.details?.quantization_level).slice(0, 40),
      size: Number.isFinite(Number(item.size)) ? Math.max(0, Number(item.size)) : null,
    });
  }
  return [...found.values()].sort((a,b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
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

module.exports = { ollamaPort, modelNameKey, normalizeModelList, readOllamaInventory, createInventoryCache };
