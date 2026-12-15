import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { testSecretCodec } from './settings-codec-fixture.mjs';

const require = createRequire(import.meta.url);
const { readSettings, updateSettings, isSecretUnavailable, plainCodec } = require('../src/runtime/settings-store.cjs');
const { loadIntegrationsStatus, saveIntegrations } = require('../src/runtime/integrations.cjs');
const { RamoApiProviders } = require('../src/native/ramo-api-providers.js');

function fixture(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-settings-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const file = path.join(dir, 'api-providers.json');
  const envelope = { type:'ramo-dpapi-v1', value:'opaque-for-a-different-account' };
  fs.writeFileSync(file, JSON.stringify({ version:1, providers:[], setup:{complete:true,ollamaPort:11443,tiers:{fast:'local:4b'}}, discord:{token:envelope}, ...extra }));
  return { file, envelope };
}

test('an unreadable Discord credential does not prevent local model setup or other settings', async t => {
  const good = {type:'ramo-dpapi-v1',value:testSecretCodec('protect',['synthetic-email-password'])[0]};
  const { file, envelope } = fixture(t, { email:{account:'owner@example.test',appPassword:good} });
  const opts = { secretCodec:testSecretCodec };
  const store = new RamoApiProviders({filePath:file,...opts});
  assert.equal(store.setup().ollamaPort, 11443);
  const initial = readSettings(file, opts);
  assert.equal(initial.discord.token, undefined);
  assert(isSecretUnavailable(initial.discord,'token'));
  assert.equal(initial.email.appPassword, 'synthetic-email-password');
  const status = loadIntegrationsStatus(file, opts);
  assert.equal(status.discord.hasToken, true);
  assert.equal(status.discord.configured, false);
  assert.equal(status.discord.tokenMasked, null);
  assert.equal(status.discord.tokenUnavailable, true);
  assert.equal(status.email.configured, true);
  store.saveSetup({complete:true,ollamaPort:11444,tiers:{fast:'other:4b'}});
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')).discord.token, envelope);
  saveIntegrations(file,{discord:{token:'replacement-fixture-token'}},opts);
  assert.equal(readSettings(file,opts).discord.token,'replacement-fixture-token');
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).email.appPassword.value, good.value);
});

test('phone secret stays unavailable until explicitly replaced or cleared; unrelated saves preserve its bytes', t => {
  const phone = {type:'ramo-dpapi-v1',value:'not-from-this-account'};
  const { file } = fixture(t,{webPhone:{port:8789,token:phone}});
  const opts = {secretCodec:testSecretCodec};
  assert(isSecretUnavailable(readSettings(file,opts).webPhone,'token'));
  saveIntegrations(file,{webPhone:{port:8790,token:''}},opts);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')).webPhone.token,phone);
  assert(isSecretUnavailable(readSettings(file,opts).webPhone,'token'));
  saveIntegrations(file,{webPhone:{clearToken:true}},opts);
  assert.equal(isSecretUnavailable(readSettings(file,opts).webPhone,'token'),false);
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).webPhone.token,undefined);
});

test('personal mode preserves opaque legacy records and writes deliberate replacements as before', t => {
  const {file,envelope} = fixture(t);
  const opts = {secretCodec:plainCodec};
  assert(isSecretUnavailable(readSettings(file,opts).discord,'token'));
  saveIntegrations(file,{webPhone:{port:8790}},opts);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')).discord.token,envelope);
  saveIntegrations(file,{discord:{token:'personal-fixture-replacement'}},opts);
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).discord.token,'personal-fixture-replacement');
});

test('new envelope objects or an unsuccessful protection call never overwrite the saved file', t => {
  const {file} = fixture(t);
  const original = fs.readFileSync(file, 'utf8');
  assert.throws(() => updateSettings(file, d => {d.discord.token={type:'ramo-dpapi-v1',value:'not-an-existing-value'};},{secretCodec:testSecretCodec}), /protection is unavailable/);
  assert.throws(() => saveIntegrations(file,{discord:{token:'replacement-fixture-token'}},{secretCodec:()=>{throw new Error('synthetic codec failure');}}), /protection is unavailable/);
  assert.equal(fs.readFileSync(file,'utf8'),original);
});
