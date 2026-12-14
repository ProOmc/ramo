import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// Point the lifecycle at files that do not exist: ensure() must refuse
// loudly instead of spawning anything.
process.env.RAMO_BASALT_EXE = 'C:\\nonexistent\\basalt.exe';
process.env.RAMO_BASALT_CONFIG = 'C:\\nonexistent\\basalt_config.json';
const { createBasaltLifecycle, matchesBasaltRow, BASALT_PROFILE } = require('../src/runtime/basalt-lifecycle.cjs');

test('Basalt profile pins the 8082 pack, Python 3.13 launcher and advertised model id', () => {
  assert.equal(BASALT_PROFILE.port, 8082);
  assert.equal(BASALT_PROFILE.model, 'Qwen4-35B-A3B-NVFP4.basalt');
  assert.match(BASALT_PROFILE.exe, /basalt\.exe$/i);
  assert.match(BASALT_PROFILE.python, /Python313[\\/]python\.exe$/i);
});

test('advertised v1.1 variant tag still matches the Basalt profile row', () => {
  const id = 'Qwen4-35B-A3B-NVFP4.basalt';
  assert.equal(matchesBasaltRow(id, { id: 'Qwen4-35B-A3B-Unbound v1.1' }), true, 'v1.1 pack tag');
  assert.equal(matchesBasaltRow(id, { id: 'Qwen4-35B-A3B' }), true, 'short family id');
  assert.equal(matchesBasaltRow(id, { id }), true, 'exact pack name');
  assert.equal(matchesBasaltRow(id, { id: 'something-else' }), false);
  assert.equal(matchesBasaltRow(id, {}), false);
});

test('ensure() refuses to spawn when the Basalt files are missing', async () => {
  const lifecycle = createBasaltLifecycle();
  const rows = await lifecycle.probe().catch(() => null);
  if (rows) return; // a Basalt server is present in this environment; the spawn-refusal path is not exercisable
  await assert.rejects(() => lifecycle.ensure(), /Basalt launcher is missing/);
});

test('stopExternal() is a no-op when no Basalt server is listening', async () => {
  const lifecycle = createBasaltLifecycle();
  const rows = await lifecycle.probe().catch(() => null);
  if (rows) return; // a real Basalt is up in this environment; do not kill it from a test
  const result = await lifecycle.stopExternal();
  assert.equal(result.stopped, false);
});

test('stop() never kills a server it did not start', async () => {
  const lifecycle = createBasaltLifecycle();
  const result = await lifecycle.stop();
  assert.equal(result.stopped, false);
  assert.equal(result.external, true);
});
