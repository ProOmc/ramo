import test from 'node:test';
import assert from 'node:assert/strict';
import { isLikelyChatModel, parameterBillions, pickOllamaDefaults, pickOllamaStarter } from '../src/runtime/ollama-tier-defaults.cjs';

test('normalizes Ollama billion and million parameter sizes', () => {
  assert.equal(parameterBillions('smollm2:360m'), 0.36);
  assert.equal(parameterBillions('360 M'), 0.36);
  assert.equal(parameterBillions('TinyLlama 1.1B'), 1.1);
  assert.equal(parameterBillions('ollama:1.7b-instruct'), 1.7);
  assert.equal(parameterBillions('unknown'), null);
  assert.equal(parameterBillions('0 B'), null);
});

test('selects tier defaults from installed models and never treats unknown size as largest', () => {
  const rows = [
    { name: 'tinyllama:1.1b-chat', parameters: '1.1B' },
    { name: 'lfm3:1.7b', parameters: 'unavailable' },
    { name: 'smollm2:360m' },
    { name: 'custom', size: 7e9 },
  ];
  assert.deepEqual(pickOllamaDefaults(rows), {
    fast: 'smollm2:360m', smart: 'tinyllama:1.1b-chat', superSmart: 'lfm3:1.7b',
  });
  assert.deepEqual(pickOllamaDefaults(rows, { fast: 'custom', smart: 'removed' }), {
    fast: 'custom', smart: 'tinyllama:1.1b-chat', superSmart: 'lfm3:1.7b',
  });
});

test('uses measured disk sizes only if no model reports parameter count', () => {
  const rows = [{ name: 'unknown' }, { name: 'large', size: 2e9 }, { name: 'small', size: 1e9 }];
  assert.deepEqual(pickOllamaDefaults(rows), { fast: 'small', smart: 'small', superSmart: 'large' });
  assert.deepEqual(pickOllamaDefaults(rows.slice(0, 1)), { fast: 'unknown', smart: 'unknown', superSmart: 'unknown' });
  assert.deepEqual(pickOllamaDefaults([]), { fast: '', smart: '', superSmart: '' });
});

test('recognizes common specialist families even when Ollama reports text as the model type', () => {
  const specialistNames = [
    'all-minilm:latest', 'nomic-ai/nomic-embed-text:v1.5', 'bge-m3:latest',
    'multilingual-e5-large:latest', 'mxbai-embed-large', 'snowflake-arctic-embed2',
    'jina-embeddings-v2-base-en', 'qwen3-embedding:0.6b', 'embeddinggemma',
    'deepseek-ocr:latest', 'glm-ocr:latest', 'ocria-nano-1.5', 'whisper:large-v3',
    'pocket-tts', 'mxbai-reranker-v2:latest',
  ];
  for (const name of specialistNames) {
    assert.equal(isLikelyChatModel({ name }), false, name);
  }
  assert.equal(isLikelyChatModel({ name: 'my-search-alias:latest', family: 'nomic-bert' }), false);
});

test('keeps chat and multimodal models even with specialist words in a namespace or variant tag', () => {
  const rows = [
    { name: 'qwen3-vl:8b', family: 'qwen3vl' },
    { name: 'qwen2-audio:7b', family: 'qwen2' },
    { name: 'ollama/llava:ocr-tuned', family: 'llama', families: ['llama', 'clip'] },
    { name: 'nomic-ai/gpt4all-j:latest' },
    { name: 'jina/llama3.2:3b' },
    { name: 'snowflake-arctic:instruct' },
    { name: 'my-model:latest' },
  ];
  for (const row of rows) {
    assert.equal(isLikelyChatModel(row), true, row.name);
  }
});

test('ignores a previously selected specialist model and leaves no defaults if none can chat', () => {
  const embedding = { name: 'all-minilm:latest', family: 'bert', parameters: '22.7M' };
  const ocr = { name: 'glm-ocr:latest', family: 'glm4', parameters: '0.9B' };
  const chat = { name: 'qwen3.5:4b', family: 'qwen35', parameters: '4.0B' };
  const expected = { fast: chat.name, smart: chat.name, superSmart: chat.name };
  assert.deepEqual(pickOllamaDefaults([embedding, ocr, chat]), expected);
  assert.deepEqual(pickOllamaDefaults([embedding, ocr, chat], { fast: embedding.name }), expected);
  assert.deepEqual(pickOllamaDefaults([embedding, ocr], { fast: embedding.name }), { fast: '', smart: '', superSmart: '' });
});

test('Quick Start prefers the smallest chat model of at least one billion parameters; Fast remains configurable for tiny models', () => {
  const models = [{ name: 'smollm2:135m', parameters: '135M' }, { name: 'qwen3.5:9b' }, { name: 'qwen3.5:4b' }];
  assert.equal(pickOllamaStarter(models), 'qwen3.5:4b');
  assert.equal(pickOllamaDefaults(models).fast, 'smollm2:135m');
  assert.equal(pickOllamaStarter([...models, { name: 'a-chat:1000m' }]), 'a-chat:1000m');
  assert.equal(pickOllamaStarter([...models, { name: 'qwen3-embedding:1b' }]), 'qwen3.5:4b');
});

test('Quick Start falls back to the largest known chat model when only sub-billion sizes are known', () => {
  const a = { name: 'smollm2:135m' };
  const b = { name: 'smollm2:360m' };
  const specialist = { name: 'all-minilm:latest', family: 'bert', parameters: '600M' };
  assert.equal(pickOllamaStarter([a, b, specialist, { name: 'custom-chat', size: 1e9 }]), b.name);
  assert.equal(pickOllamaStarter([a, specialist]), a.name);
  assert.equal(pickOllamaStarter([specialist]), '');
  assert.equal(pickOllamaStarter([{ name: 'unknown-large', size: 2e9 }, { name: 'unknown-small', size: 1e9 }]), 'unknown-small');
});
