import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { classifyTopic, modelFamilyOf, rotationQueriesForDate, claimContainment } = require('../src/feed/topics.cjs');

test('classifier puts local-model posts in local-ai with their family', () => {
  assert.deepEqual(
    classifyTopic({ claim: 'New Qwen4 35B GGUF quantized build runs on 8GB VRAM with llama.cpp offload' }),
    { category: 'local-ai', modelFamily: 'qwen' },
  );
  assert.equal(classifyTopic({ claim: 'Ollama adds day-one support for a tiny local model' }).category, 'local-ai');
});

test('classifier separates different model families from local AI', () => {
  const deepseek = classifyTopic({ claim: 'DeepSeek releases a frontier reasoning model, beats GPT on benchmarks' });
  assert.equal(deepseek.category, 'ai-models');
  assert.equal(deepseek.modelFamily, 'deepseek');
  assert.equal(modelFamilyOf('Mistral Small 4 paper results'), 'mistral');
  assert.equal(modelFamilyOf('a sourdough starter timeline'), 'other');
});

test('classifier covers the broader exploration categories', () => {
  assert.equal(classifyTopic({ claim: 'New eGPU enclosure for laptop graphics cards reviewed' }).category, 'hardware');
  assert.equal(classifyTopic({ claim: 'Meta Quest 3 gets a new VR game release this week' }).category, 'gaming');
  assert.equal(classifyTopic({ claim: 'Cheaper PETG filament for 3D printing launches' }).category, '3d-printing');
  assert.equal(classifyTopic({ claim: 'Best sourdough baking recipe with a killer cake variation' }).category, 'baking');
  assert.equal(classifyTopic({ claim: 'BookTok picks its top novel releases for book club' }).category, 'books');
  assert.equal(classifyTopic({ claim: 'NASA rocket launch science breakthrough announced' }).category, 'science');
  assert.equal(classifyTopic({ claim: 'Free tier credits giveaway for developers, deal ends Friday' }).category, 'deals');
  assert.equal(classifyTopic({ claim: 'Local weather forecast for the weekend' }).category, 'other');
});

test('rotation is deterministic per date and varies across days', () => {
  const a = rotationQueriesForDate('2026-12-12');
  const b = rotationQueriesForDate('2026-12-12');
  assert.deepEqual(a, b);
  assert.equal(a.differentModel.category, 'ai-models');
  assert.ok(a.differentModel.query.length > 5);
  assert.ok(a.broad.query.length > 5);
  const tomorrow = rotationQueriesForDate('2026-12-13');
  assert.notDeepEqual(tomorrow, a);
});

test('claim containment detects same-story overlap', () => {
  const a = 'ISTA GSQ-RCO chip shipping date and pricing announced for laptop module';
  const b = 'ISTA GSQ-RCO laptop module chip pricing shipping date details';
  assert.ok(claimContainment(a, b) >= 0.5);
  assert.equal(claimContainment(a, 'best sourdough bread recipe for weekend baking at home'), 0);
});
