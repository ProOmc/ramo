/**
 * Desktop model alias matching: a served pack may advertise a variant tag of
 * the same family ("Qwen4-35B-A3B-Unbound v1.1") instead of the configured
 * alias ("Qwen4-35B-A3B-NVFP4.basalt"). Exact/alias/prefix still win, and a
 * different model sharing only a first word must not match.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { matchesModelRow, modelFamily } = require('../src/native/model-alias.js');

test('the v1.1 Basalt variant tag matches the configured Basalt alias', () => {
  const configured = 'Qwen4-35B-A3B-NVFP4.basalt';
  assert.equal(matchesModelRow(configured, { id: 'Qwen4-35B-A3B-Unbound v1.1' }), true);
  assert.equal(matchesModelRow(configured, { id: 'Qwen4-35B-A3B' }), true, 'short family id (old prefix path)');
  assert.equal(matchesModelRow(configured, { id: configured }), true, 'exact name');
  assert.equal(matchesModelRow(configured, { id: 'other', aliases: [configured] }), true, 'alias list');
});

test('a different model that only shares a first word does not match', () => {
  assert.equal(matchesModelRow('inkling-2-mini', { id: 'inkling-unbound-v3' }), false);
  assert.equal(matchesModelRow('Qwen4-35B-A3B-NVFP4.basalt', { id: 'Qwen3.6-35B-A3B' }), false);
  assert.equal(matchesModelRow('qwen3.5:9b', { id: 'qwen3.5:4b' }), false);
  assert.equal(matchesModelRow('heretic-9b-vision', { id: 'heretic-4b-vision' }), false);
});

test('rows without an id never match; the family needs at least three segments', () => {
  assert.equal(matchesModelRow('Qwen4-35B-A3B-NVFP4.basalt', {}), false);
  assert.equal(matchesModelRow('Qwen4-35B-A3B-NVFP4.basalt', null), false);
  assert.equal(modelFamily('gpt-4o'), '');
  assert.equal(modelFamily('Qwen4-35B-A3B-Unbound v1.1'), 'qwen4-35b-a3b');
});
