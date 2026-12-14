import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { RamoApiProviders } = require('../src/native/ramo-api-providers.js');

test('public setup persists only tier names and completion, never credentials', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-public-setup-'));
  const store = new RamoApiProviders({ filePath: path.join(dir, 'providers.json'), fetchImpl: async () => { throw Error('offline'); }, env: {} });
  assert.deepEqual(store.setup(), { tiers: {}, complete: false, ollamaPort: 11434 });
  store.saveSetup({ complete: true, tiers: { fast: 'small:1b', smart: 'mid:7b', superSmart: 'large:35b' }, apiKey: 'must-not-be-written' });
  assert.equal(store.setup().tiers.superSmart, 'large:35b');
  assert.equal(store.setup().complete, true);
  store.saveSetup({ complete: true, ollamaPort: 11440, tiers: { fast: 'api:cloud-fast' } });
  assert.equal(store.setup().ollamaPort, 11440);
  assert.ok(!fs.readFileSync(path.join(dir, 'providers.json'), 'utf8').includes('must-not-be-written'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a cloud model profile can reuse its provider key slot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-cloud-tier-'));
  const store = new RamoApiProviders({ filePath: path.join(dir, 'providers.json'), fetchImpl: async () => { throw Error('offline'); }, env: {} });
  await store.setKnown('openai', 'test-provider-key-12345');
  const profile = await store.save({ provider: 'openai', name: 'Cloud fast', model: 'model-id' });
  assert.equal(profile.provider, 'openai');
  assert.equal(profile.providerModel, 'model-id');
  assert.equal(profile.endpoint, RamoApiProviders.KNOWN.openai.endpoint);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('provider keys round-trip as plain text and can be deleted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-plain-keys-'));
  const file = path.join(dir, 'api-providers.json');
  const store = new RamoApiProviders({ filePath: file, fetchImpl: async () => { throw Error('offline'); }, env: {} });
  const dummy = 'dummy-provider-key-for-storage-test';
  await store.setKnown('nvidia', dummy);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.known.find((row) => row.provider === 'nvidia').key, dummy);
  assert.equal(saved.known.some((row) => 'keyCiphertext' in row), false);
  assert.equal(await store._key({ provider: 'nvidia', key: saved.known.find((row) => row.provider === 'nvidia').key }), dummy);
  assert.equal((await store.knownStatus()).find((row) => row.provider === 'nvidia').saved, true);
  await store.clearKnown('nvidia');
  const removed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(removed.known.some((row) => row.provider === 'nvidia'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('provider environment keys win over file keys', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-env-keys-'));
  const store = new RamoApiProviders({
    filePath: path.join(dir, 'api-providers.json'),
    fetchImpl: async () => { throw Error('offline'); },
    env: { NVIDIA_API_KEY: 'dummy-environment-key-12345' },
  });
  await store.setKnown('nvidia', 'dummy-file-key-12345');
  assert.equal(await store._key({ provider: 'nvidia', key: 'dummy-file-key-12345' }), 'dummy-environment-key-12345');
  assert.equal((await store.knownStatus()).find((row) => row.provider === 'nvidia').masked.endsWith('2345'), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('public provider slots include the major OpenAI-compatible services', () => {
  assert.deepEqual(Object.keys(RamoApiProviders.KNOWN).sort(), ['agentrouter', 'anthropic', 'coarena', 'gemini', 'nvidia', 'openai', 'openrouter']);
  assert.equal(RamoApiProviders.KNOWN.anthropic.auth, 'x-api-key');
});
