'use strict';

function parameterBillions(value) {
  const match = /(?:^|[^0-9.])(\d+(?:\.\d+)?)\s*([bm])(?=$|[^a-z0-9.])/i.exec(String(value ?? ''));
  if (!match) return null;
  const amount = Number(match[1]);
  return Number.isFinite(amount) && amount > 0 ? amount / (match[2].toLowerCase() === 'm' ? 1000 : 1) : null;
}

// Ollama's /api/tags includes model names and usually a primary family, but
// not reliable task capabilities. Exclude known specialist families and
// explicit embedding/reranking names; leave unknown/chat/vision/audio chat
// models selectable. Do not search the namespace or quant/personality tag.
const SPECIALISTS = [
  /^(?:all[-_.]?minilm|minilm|bert|nomic[-_.]bert|bge|(?:multilingual[-_.])?e5|embeddinggemma|snowflake[-_.]arctic[-_.]embed2|jina[-_.](?:bert|clip|colbert)|clip)(?:$|[-_.:])/i,
  /(?:^|[-_.])(?:embed(?:der|dings?)?|rerank(?:er)?)(?:$|[-_.:])/i,
  /^(?:(?:glm|deepseek)[-_.]ocr|ocria|paddleocr|dots[-_.]ocr|lightonocr|ocr)(?:$|[-_.:])/i,
  /^(?:(?:distil[-_.]|faster[-_.])?whisperx?|sensevoice(?:small)?|parakeet|moonshine|nemotron[-_.](?:speech|asr)|kokoro|piper[-_.]tts|pocket[-_.]tts|xtts)(?:$|[-_.:])/i,
];

function isLikelyChatModel(row) {
  if (typeof row?.name !== 'string' || !row.name.trim()) return false;
  const capabilities = Array.isArray(row.capabilities) ? row.capabilities : [];
  if (capabilities.length && !capabilities.includes('completion') && !capabilities.includes('chat')) return false;
  const modelName = row.name.trim().split('/').at(-1).split(':')[0];
  const family = typeof row.family === 'string' ? row.family.trim() : '';
  return !SPECIALISTS.some((pattern) => pattern.test(modelName) || pattern.test(family));
}

function isRemoteOllamaModel(row) {
  const hasText = (value) => typeof value === 'string' && !!value.trim();
  if (row?.remote === true || hasText(row?.remote_model) || hasText(row?.remote_host)) return true;
  // Match Ollama's explicit :cloud and legacy :<tag>-cloud syntax, not
  // another tag, publisher, hostname, or model name just containing "cloud".
  return [row?.name, row?.model].some((value) => typeof value === 'string'
    && /:(?:cloud|[^:/]+-cloud)$/i.test(value.trim().split('/').at(-1)));
}

function isLocalOllamaChatModel(row) {
  return isLikelyChatModel(row) && !isRemoteOllamaModel(row);
}

function rankOllamaChatModels(models) {
  const rows = [...new Map(models.filter(isLocalOllamaChatModel).map((row) => [row.name.trim(), {
    name: row.name.trim(),
    parameters: parameterBillions(row.parameters) ?? parameterBillions(row.name),
    size: Number(row.size) > 0 ? Number(row.size) : null,
  }])).values()];
  const sized = rows.filter((row) => row.size !== null);
  const bySize = (a, b) => (a.size ?? Infinity) - (b.size ?? Infinity) || a.name.localeCompare(b.name);
  const known = rows.filter((row) => row.parameters !== null)
    .sort((a, b) => a.parameters - b.parameters || bySize(a, b));
  // Do not rank a model as largest because its size could not be parsed.
  // If all parameter sizes are unknown, disk size is only a fallback estimate.
  const ranked = known.length ? known
    : sized.length ? [...sized].sort(bySize) : [...rows].sort(bySize).slice(0, 1);
  return { rows, ranked, known };
}

function pickOllamaDefaults(models = [], assigned = {}) {
  const { rows, ranked } = rankOllamaChatModels(models);
  const installed = new Set(rows.map((row) => row.name));
  const prefer = (name, fallback) => installed.has(name) ? name : (fallback ?? '');
  return {
    fast: prefer(assigned.fast, ranked[0]?.name),
    smart: prefer(assigned.smart, ranked[Math.floor((ranked.length - 1) / 2)]?.name || ranked[0]?.name),
    superSmart: prefer(assigned.superSmart, ranked.at(-1)?.name),
  };
}

// Quick Start chooses a first conversational model, not the fastest tier in
// a tuned setup. Extremely small models can pass a hello test but struggle
// with a real conversation, so avoid them as an automatic preference.
function pickOllamaStarter(models = []) {
  const { known, ranked } = rankOllamaChatModels(models);
  return (known.find((row) => row.parameters >= 1) || known.at(-1) || ranked[0])?.name || '';
}

module.exports = { parameterBillions, isLikelyChatModel, isRemoteOllamaModel, isLocalOllamaChatModel, pickOllamaDefaults, pickOllamaStarter };
