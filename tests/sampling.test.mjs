/**
 * Vendor-aligned sampling with the owner’s 0.7 general-chat default: Qwen4 and
 * Unbound chat run 0.7, agentic work 0.6; Inkling/Unbound keep top_p 1.0/
 * top_k 0; utility (summary/repair) calls stay low. Id or model name resolves.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { samplingFor, familyOf } = require('../src/runtime/sampling.cjs');

test('Qwen4 (PolyStrata and Basalt) runs 0.7 for chat and 0.6 for agentic work', () => {
  for (const key of ['qwen4-35b-a3b', 'qwen4-basalt', 'qwen4basalt', 'qwen4', 'Qwen4-35B-A3B-NVFP4.basalt']) {
    assert.deepEqual(samplingFor(key), { temperature: 0.7, topP: 0.95, topK: 20, minP: 0 });
    assert.deepEqual(samplingFor(key, { agentic: true }), { temperature: 0.6, topP: 0.95, topK: 20, minP: 0 });
  }
});

test('Inkling / Unbound v3: 0.7 chat, 0.6 agentic, top_p 1.0 and top_k 0', () => {
  for (const key of ['inkling-unbound-v3', 'inkling-unbound-v3-polystrata', 'unbound', 'inkling-2-mini']) {
    assert.deepEqual(samplingFor(key), { temperature: 0.7, topP: 1.0, topK: 0, minP: 0 });
    assert.deepEqual(samplingFor(key, { agentic: true }), { temperature: 0.6, topP: 1.0, topK: 0, minP: 0 });
  }
});

test('9B and 4B use the Qwen3.5 thinking values for chat and 0.6 for work', () => {
  for (const key of ['qwen35-9b', 'heretic-9b-vision', 'fast', 'heretic-4b-vision']) {
    assert.deepEqual(samplingFor(key), { temperature: 1.0, topP: 0.95, topK: 20, minP: 0 });
    assert.deepEqual(samplingFor(key, { agentic: true }), { temperature: 0.6, topP: 0.95, topK: 20, minP: 0 });
  }
});

test('Qwen 3.6 35B keeps 0.6/0.95/20 in both modes', () => {
  assert.deepEqual(samplingFor('qwen36-35b'), { temperature: 0.6, topP: 0.95, topK: 20, minP: 0 });
  assert.deepEqual(samplingFor('qwen36-tune', { agentic: true }), { temperature: 0.6, topP: 0.95, topK: 20, minP: 0 });
});

test('utility calls (summaries, repair drafts) stay low regardless of mode', () => {
  assert.deepEqual(samplingFor('qwen4-basalt', { agentic: true, utility: true }), { temperature: 0.3, topP: 0.9, topK: 0, minP: 0 });
  assert.deepEqual(samplingFor('unbound', { utility: true }), { temperature: 0.3, topP: 0.9, topK: 0, minP: 0 });
});

test('unknown models fall back to the conservative general-purpose values', () => {
  assert.equal(familyOf('some-cloud-model'), null);
  assert.deepEqual(samplingFor('some-cloud-model'), { temperature: 0.6, topP: 0.95, topK: 20, minP: 0 });
  assert.deepEqual(samplingFor(''), { temperature: 0.6, topP: 0.95, topK: 20, minP: 0 });
});

test('returned values are copies, not the shared profile objects', () => {
  const values = samplingFor('qwen4-basalt');
  values.temperature = 99;
  assert.equal(samplingFor('qwen4-basalt').temperature, 0.7);
});
