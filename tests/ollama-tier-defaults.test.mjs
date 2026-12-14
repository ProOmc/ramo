import test from 'node:test';
import assert from 'node:assert/strict';
import { parameterBillions, pickOllamaDefaults } from '../src/runtime/ollama-tier-defaults.cjs';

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
