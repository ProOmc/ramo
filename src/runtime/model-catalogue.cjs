'use strict';
const { RamoApiProviders } = require('../native/ramo-api-providers.js');
const { ollamaPort: validPort, modelNameKey } = require('./ollama-inventory.cjs');
const { isLocalOllamaChatModel } = require('./ollama-tier-defaults.cjs');
const tiers = ['fast', 'smart', 'superSmart'];

function configuredModels({ tierModels = {}, ollamaPort = 11434, profiles = [], presets = [], inventory } = {}) {
  const catalogue = new Map();
  const add = (row, tier) => {
    if (!row?.id || !row.model) return;
    if (row.kind === 'ollama' && !isLocalOllamaChatModel(installed.get(modelNameKey(row.model)) || { name: row.model })) return;
    const existing = catalogue.get(row.id);
    const assigned = [...new Set([...(existing?.tiers || []), ...(tier ? [tier] : [])])];
    catalogue.set(row.id, { ...row, tiers: assigned, tier: assigned[0] });
  };
  const api = profiles.filter(row => row.id).map(row => ({
    id: 'api:' + row.id, profileId: row.id, model: row.id, label: row.label || row.name || row.id, provider: row.provider, providerModel: row.providerModel,
    detail: 'Cloud model · sends this conversation to the provider', kind: 'api', context: 32768,
    ready: true, vision: false, memoryTier: 'standard',
  }));
  const port = validPort(ollamaPort);
  const discovered = inventory?.port === port ? inventory : undefined;
  const installed = new Map((discovered?.models || []).map(row => [modelNameKey(row.name), row]));
  const local = (model, info) => ({
    id: 'ollama:' + model, model, label: model, kind: 'ollama', port, context: 32768,
    vision: info?.capabilities?.includes('vision') || /vision|vl|llava/i.test(model), memoryTier: 'standard',
    endpoint: 'http://127.0.0.1:' + port + '/api/chat',
    online: discovered?.online, ready: discovered?.online === true && !!info, installed: !!info,
    detail: info ? 'Chat model installed on this PC' : 'Saved in Setup · checks this PC when Ollama is running',
  });
  for (const tier of tiers) {
    const assigned = String(tierModels[tier] || '').trim();
    if (!assigned) continue;
    const match = [...api, ...presets].find(row => row.id === assigned || row.model === assigned);
    if (match) add(match, tier);
    else if (!assigned.startsWith('api:')) {
      const model = assigned.replace(/^ollama:/, '');
      const info = installed.get(modelNameKey(model));
      if (model && (!discovered?.online || info)) add(local(info?.name || model, info), tier);
    }
  }
  for (const info of installed.values()) {
    const row = local(info.name, info);
    if (!catalogue.has(row.id)) add(row);
  }
  for (const row of [...presets, ...api]) {
    if (!catalogue.has(row.id)) add(row, row.tier);
  }
  return [...catalogue.values()];
}

function readModelSettings(filePath) {
  const providers = new RamoApiProviders({ filePath });
  const { tiers: tierModels, ollamaPort } = providers.setup();
  return { tierModels, ollamaPort, profiles: providers.list() };
}

module.exports = { configuredModels, readModelSettings };
