import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { testSecretCodec as secretCodec } from './settings-codec-fixture.mjs';
const require = createRequire(import.meta.url);
const { RamoApiProviders } = require('../src/native/ramo-api-providers.js');

test('public setup persists only tier names and completion, never credentials', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-public-setup-'));
  const store = new RamoApiProviders({ filePath: path.join(dir, 'providers.json'), fetchImpl: async () => { throw Error('offline'); }, env: {}, secretCodec });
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
  const store = new RamoApiProviders({ filePath: path.join(dir, 'providers.json'), fetchImpl: async () => { throw Error('offline'); }, env: {}, secretCodec });
  await store.setKnown('openai', 'test-provider-key-12345');
  const profile = await store.save({ provider: 'openai', name: 'Cloud fast', model: 'model-id' });
  assert.equal(profile.provider, 'openai');
  assert.equal(profile.providerModel, 'model-id');
  assert.equal(profile.endpoint, RamoApiProviders.KNOWN.openai.endpoint);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('provider keys are protected and can be used by a fresh provider instance', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-protected-keys-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'providers.json');
  const options = { filePath, fetchImpl: async () => { throw Error('offline'); }, env: {}, secretCodec };
  const store = new RamoApiProviders(options);
  const before = 'old-provider-key-for-storage-test', after = 'new-provider-key-for-storage-test';
  await store.setKnown('openai', before);
  const inherited = await store.save({ provider: 'openai', name: 'Inherit', model: 'test-model' });
  const own = await store.save({ provider: 'openai', name: 'Own', model: 'test-model', apiKey: 'independent-key-test' });
  const raw = fs.readFileSync(filePath, 'utf8'), saved = JSON.parse(raw);
  assert.ok(!raw.includes(before) && !raw.includes('independent-key-test'));
  assert.deepEqual(saved.providers.map(({keySource})=>keySource), ['provider','profile']);
  assert.equal(saved.providers[0].key, undefined);
  const other = new RamoApiProviders(options);
  assert.equal(await other._key(other._read().providers.find(p=>p.id===inherited.id)), before);
  await store.setKnown('openai', after);
  assert.equal(await other._key(other._read().providers.find(p=>p.id===inherited.id)), after);
  assert.equal(await other._key(other._read().providers.find(p=>p.id===own.id)), 'independent-key-test');
  await store.clearKnown('openai');
  await assert.rejects(()=>other._key(other._read().providers.find(p=>p.id===inherited.id)), /key is unavailable/);
  assert.equal(await other._key(other._read().providers.find(p=>p.id===own.id)), 'independent-key-test');
});

test('legacy copies of provider slot keys become references during migration', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-migrate-keys-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'providers.json'), key = 'legacy-test-provider-secret';
  fs.writeFileSync(filePath, JSON.stringify({
    version: 1, known: [{ provider: 'openai', key }],
    providers: [{ id: 'inherited', provider: 'openai', key }, { id: 'explicit', provider: 'openai', key: 'legacy-test-explicit-secret' }],
  }));
  const store = new RamoApiProviders({ filePath, env: {}, secretCodec });
  const listing = store.list();
  assert.ok(!JSON.stringify(listing).includes('legacy-test'));
  const raw = fs.readFileSync(filePath, 'utf8');
  assert.ok(!raw.includes('legacy-test'));
  assert.equal(JSON.parse(raw).providers[0].keySource, 'provider');
  await store.clearKnown('openai');
  await assert.rejects(()=>store._key(store._read().providers[0]), /key is unavailable/);
  assert.equal(await store._key(store._read().providers[1]), 'legacy-test-explicit-secret');
});

test('provider environment keys win over file keys', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-env-keys-'));
  const store = new RamoApiProviders({
    filePath: path.join(dir, 'api-providers.json'),
    fetchImpl: async () => { throw Error('offline'); },
    secretCodec,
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

test('provider API errors redact both bearer and x-api-key credentials', async () => {
  const key = 'synthetic-test-provider-key';
  const fake = async () => ({ ok:false, status:401, statusText:key, text:async()=>JSON.stringify({error:{message:key,code:key}}) });
  const store = new RamoApiProviders({filePath:'unused.json', fetchImpl:fake, env:{}, secretCodec});
  for (const headers of [{Authorization:'Bearer '+key}, {'x-api-key':key}]) {
    await assert.rejects(()=>store._deliver('https://test.invalid/chat',headers,{}), error=>error.status===401&&!error.message.includes(key)&&!error.providerCode.includes(key));
  }
});
