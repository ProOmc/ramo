'use strict';
const { RamoApiProviders } = require('../native/ramo-api-providers.js');
const tiers = ['fast', 'smart', 'superSmart'];

function configuredModels({ tierModels = {}, ollamaPort = 11434, profiles = [], presets = [] } = {}) {
  const catalogue = new Map();
  const add = (row, tier) => {
    if (!row?.id || !row.model) return;
    const existing = catalogue.get(row.id);
    const assigned = [...new Set([...(existing?.tiers || []), ...(tier ? [tier] : [])])];
    catalogue.set(row.id, { ...row, tiers: assigned, tier: assigned[0] });
  };
  const api = profiles.filter(row => row.id).map(row => ({
    id: 'api:' + row.id, profileId: row.id, model: row.id, label: row.label || row.name || row.id,
    detail: 'Cloud model · sends this conversation to the provider', kind: 'api', context: 32768,
    ready: true, vision: false, memoryTier: 'standard',
  }));
  const port = Number.isInteger(ollamaPort) && ollamaPort > 0 && ollamaPort <= 65535 ? ollamaPort : 11434;
  for (const tier of tiers) {
    const assigned = String(tierModels[tier] || '').trim();
    if (!assigned) continue;
    const match = [...api, ...presets].find(row => row.id === assigned || row.model === assigned);
    if (match) add(match, tier);
    else if (!assigned.startsWith('api:')) {
      const model = assigned.replace(/^ollama:/, '');
      add({ id: 'ollama:' + model, model, label: model, kind: 'ollama', port, context: 32768,
        vision: /vision|vl|llava/i.test(model), memoryTier: 'standard',
        endpoint: 'http://127.0.0.1:' + port + '/api/chat', detail: 'Local Ollama model',
      }, tier);
    }
  }
  for (const row of [...presets, ...api]) {
    if (!catalogue.has(row.id)) add(row, row.tier);
  }
  return [...catalogue.values()];
}

function readModelCatalogue(filePath, presets) {
  const providers = new RamoApiProviders({ filePath });
  const { tiers: tierModels, ollamaPort } = providers.setup();
  return configuredModels({ tierModels, ollamaPort, profiles: providers.list(), presets });
}

module.exports = { configuredModels, readModelCatalogue };
