import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { testSecretCodec as secretCodec } from './settings-codec-fixture.mjs';

const require = createRequire(import.meta.url);
const {
  loadIntegrationsStatus, saveIntegrations, testDiscordConnection, testEmailConnection,
  parseTailscaleStatusJson, tailscaleStatus, maskSecret,
} = require('../src/runtime/integrations.cjs');
const { RamoApiProviders } = require('../src/native/ramo-api-providers.js');
const { loadDiscordConfig } = require('../src/discord/discord-channel.cjs');
const { readSettings } = require('../src/runtime/settings-store.cjs');
const { parseEmailConfig } = require('../src/runtime/email-host.cjs');
const { gatewayBaseUrl } = require('../src/runtime/gateway-control.cjs');

function tempConfig(t, seed = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-integrations-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'api-providers.json');
  fs.writeFileSync(file, JSON.stringify(seed, null, 2));
  return file;
}

const seedWithSecrets = () => ({
  version: 1,
  providers: [{ id: 'p1', name: 'Keep Me' }],
  setup: { complete: true, tiers: { fast: 'some-model' } },
  discord: { token: 'saved-discord-token', appId: '123', allowlist: ['111'] },
  email: { account: 'owner@example.com', appPassword: 'saved-app-password' },
  webPhone: { port: 8791, token: 'saved-phone-token' },
});

test('status is masked and never carries secret values', (t) => {
  const file = tempConfig(t, seedWithSecrets());
  const status = loadIntegrationsStatus(file);
  const serialized = JSON.stringify(status);
  assert.ok(!serialized.includes('saved-discord-token'));
  assert.ok(!serialized.includes('saved-app-password'));
  assert.ok(!serialized.includes('saved-phone-token'));
  assert.equal(status.discord.tokenMasked, '••••' + 'oken');
  assert.equal(status.email.passwordMasked, '••••' + 'word');
  assert.equal(status.webPhone.tokenMasked, '••••' + 'oken');
  assert.equal(status.webPhone.port, 8791);
  assert.equal(maskSecret(''), null);
});

test('saves preserve every other section and blank secrets keep saved values', (t) => {
  const file = tempConfig(t, seedWithSecrets());
  const before = JSON.parse(fs.readFileSync(file, 'utf8'));
  saveIntegrations(file, { discord: { token: '', appId: '456', allowlist: [' 222 ', '222', '333'] } }, { secretCodec });
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('saved-discord-token') && !raw.includes('saved-app-password') && !raw.includes('saved-phone-token'));
  const after = readSettings(file, { secretCodec });
  assert.deepEqual(after.providers.map(({keySource,...profile})=>profile), before.providers);
  assert.deepEqual(after.setup, before.setup);
  assert.deepEqual(after.discord.token, 'saved-discord-token');
  assert.equal(after.discord.appId, '456');
  assert.deepEqual(after.discord.allowlist, ['222', '333']);
  assert.deepEqual(after.email, before.email);
  assert.deepEqual(after.webPhone, before.webPhone);
});

test('explicit clear flags remove only that secret', (t) => {
  const file = tempConfig(t, seedWithSecrets());
  saveIntegrations(file, { discord: { clearToken: true }, email: { clearPassword: true }, webPhone: { clearToken: true } });
  const status = loadIntegrationsStatus(file);
  assert.equal(status.discord.hasToken, false);
  assert.equal(status.email.hasPassword, false);
  assert.equal(status.webPhone.hasToken, false);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.discord.appId, '123');
  assert.deepEqual(raw.discord.allowlist, ['111']);
  assert.equal(raw.email.account, 'owner@example.com');
});

test('invalid email/phone/discord values are rejected without writing', (t) => {
  const file = tempConfig(t, seedWithSecrets());
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => saveIntegrations(file, { email: { account: 'not-an-email' } }), /valid email address/);
  assert.throws(() => saveIntegrations(file, { email: { imap: { host: 'https://bad.example.com' } } }), /plain server name/);
  assert.throws(() => saveIntegrations(file, { email: { smtp: { port: 70000 } } }), /port number between 1 and 65535/);
  assert.throws(() => saveIntegrations(file, { webPhone: { port: 'nope' } }), /port number between 1 and 65535/);
  assert.throws(() => saveIntegrations(file, { discord: { token: 'x'.repeat(501) } }), /too long/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('email config: legacy shape and Gmail defaults still parse; custom servers win', () => {
  const legacy = parseEmailConfig({ email: { defaultAccount: 'a@example.com', accounts: { 'a@example.com': { password: 'pw-one' } } } }, '');
  assert.equal(legacy.account, 'a@example.com');
  assert.equal(legacy.imap.host, 'imap.gmail.com');
  assert.equal(legacy.imap.port, 993);
  assert.equal(legacy.smtp.host, 'smtp.gmail.com');
  const custom = parseEmailConfig({ email: { account: 'b@example.net', appPassword: 'pw two', imap: { host: 'imap.example.net', port: 1143, secure: false }, smtp: { host: 'smtp.example.net', port: 465, secure: true } } }, '');
  assert.equal(custom.password, 'pwtwo');
  assert.deepEqual(custom.imap, { host: 'imap.example.net', port: 1143, secure: false });
  assert.deepEqual(custom.smtp, { host: 'smtp.example.net', port: 465, secure: true });
  assert.throws(() => parseEmailConfig({ email: { appPassword: 'pw' } }, ''), (error) => error.code === 'EMAIL_NOT_CONFIGURED');
});

test('discord test uses the saved token, never echoes it, and explains a 401', async (t) => {
  const file = tempConfig(t, seedWithSecrets());
  const ok = await testDiscordConnection({ configPath: file, secretCodec, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ id: '999', username: 'Ramo' }) }) });
  assert.deepEqual(ok, { ok: true, botId: '999', botName: 'Ramo' });
  await assert.rejects(
    testDiscordConnection({ configPath: file, secretCodec, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }) }),
    (error) => /rejected this token/.test(error.message) && !error.message.includes('saved-discord-token'),
  );
});

test('email test signs in over IMAP and verifies SMTP without leaking the password', async (t) => {
  const file = tempConfig(t, seedWithSecrets());
  const calls = [];
  const result = await testEmailConnection({
    configPath: file, secretCodec,
    imapFactory: (creds) => {
      calls.push(['imap', creds.imap.host, creds.account]);
      return { connect: async () => {}, logout: async () => {}, close() {} };
    },
    smtpFactory: (creds) => {
      calls.push(['smtp', creds.smtp.host, creds.account]);
      return { verify: async () => ({ ok: true }) };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [['imap', 'imap.gmail.com', 'owner@example.com'], ['smtp', 'smtp.gmail.com', 'owner@example.com']]);
  await assert.rejects(
    testEmailConnection({
      configPath: file, secretCodec,
      imapFactory: () => { throw new Error('login failed for saved-app-password'); },
    }),
    (error) => !error.message.includes('saved-app-password'),
  );
});

test('tailscale status: missing binary, signed-in JSON, and IP fallback', async () => {
  const missing = async () => { const e = new Error('spawn ENOENT'); e.code = 'ENOENT'; throw e; };
  assert.equal((await tailscaleStatus({ runner: missing })).installed, false);
  const parsed = parseTailscaleStatusJson(JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'pc.tailnet.ts.net.', HostName: 'pc', TailscaleIPs: ['100.64.0.1', 'fd7a::1'] } }));
  assert.equal(parsed.online, true);
  assert.equal(parsed.dnsName, 'pc.tailnet.ts.net');
  const viaStatus = await tailscaleStatus({ runner: async () => ({ stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'pc.ts.net.', TailscaleIPs: ['100.64.0.2'] } }) }) });
  assert.equal(viaStatus.address, '100.64.0.2');
  const viaIp = await tailscaleStatus({ runner: async (args) => { if (args[0] === 'status') throw new Error('exit'); return { stdout: '100.64.0.3\n' }; } });
  assert.equal(viaIp.address, '100.64.0.3');
});

test('gateway base URL honors the saved phone port but env still wins', (t) => {
  const file = tempConfig(t, { webPhone: { port: 8799 } });
  const deps = { env: {}, execImpl: () => '100.101.2.3\n', configPath: file };
  assert.equal(gatewayBaseUrl(deps), 'http://100.101.2.3:8799');
  assert.equal(gatewayBaseUrl({ ...deps, env: { RAMO_WEB_PORT: '8801' } }), 'http://100.101.2.3:8801');
});

test('Connections can be saved before first-run completes; each public section survives reopening', (t) => {
  const rows = [
    {discord:{token:'dummy-discord-token',appId:'123',allowlist:['456']}},
    {email:{account:'demo@example.net',appPassword:'dummy-email-password'}},
    {webPhone:{port:8791,token:'dummy-phone-token'}},
  ];
  for (const patch of rows) {
    const file = tempConfig(t);
    fs.unlinkSync(file);
    const getStore = () => new RamoApiProviders({filePath:file, env:{}, secretCodec});
    assert.equal(getStore().setup().complete, false);
    saveIntegrations(file, patch, {secretCodec});
    const written = fs.readFileSync(file, 'utf8');
    assert.ok(!written.includes('dummy-'));
    assert.deepEqual(JSON.parse(written).providers, []);
    assert.equal(getStore().saveSetup({complete:true,tiers:{fast:'test-local:latest'}}).complete, true);
    assert.equal(getStore().setup().tiers.fast, 'test-local:latest');
    const status = loadIntegrationsStatus(file, {secretCodec});
    assert.ok(status.discord.hasToken || status.email.hasPassword || status.webPhone.hasToken);
    if (patch.discord) assert.equal(loadDiscordConfig({configPath:file, env:{}, secretCodec}).token, patch.discord.token);
  }
});

test('a web settings save is not overwritten by a later desktop setup save', (t) => {
  const file = tempConfig(t, { version: 1, providers: [], setup:{complete:true, tiers:{fast:'old:latest'}} });
  const desktop = new RamoApiProviders({filePath:file, env:{}, secretCodec});
  desktop.setup();
  saveIntegrations(file, {webPhone:{port:9998,token:'dummy-phone-token'}}, {secretCodec});
  desktop.saveSetup({complete:true,tiers:{fast:'updated:latest'}});
  assert.equal(readSettings(file, {secretCodec}).webPhone.token, 'dummy-phone-token');
  assert.equal(loadIntegrationsStatus(file, {secretCodec}).webPhone.port, 9998);
});

test('failure to protect a new key leaves the existing settings file untouched', (t) => {
  const file = tempConfig(t, {version:1,providers:[],webPhone:{port:8799}});
  const before = fs.readFileSync(file,'utf8');
  const bad = {secretCodec:()=>{throw new Error('dummy-secret-that-must-not-leak')}};
  assert.throws(()=>saveIntegrations(file,{webPhone:{token:'dummy-secret-that-must-not-leak'}},bad), error=>/credential protection is unavailable/.test(error.message)&&!error.message.includes('dummy-secret'));
  assert.equal(fs.readFileSync(file,'utf8'),before);
});

test('Windows DPAPI production codec protects and interoperates with an unmocked reader', {skip:process.platform!=='win32'}, (t) => {
  // The production (public-mode) codec, forced explicitly: the personal
  // build defaults to plain-text storage and is covered by the tests above.
  process.env.RAMO_APP_MODE = 'public';
  t.after(() => { delete process.env.RAMO_APP_MODE; });
  const file = tempConfig(t, {discord:{token:'legacy-demo-token',allowlist:['456']}});
  assert.equal(loadDiscordConfig({configPath:file,env:{}}).token,'legacy-demo-token');
  assert.ok(!fs.readFileSync(file, 'utf8').includes('legacy-demo-token'));
  assert.equal(loadIntegrationsStatus(file).discord.hasToken,true);
});

test('independent desktop and phone process writers keep both settings', {timeout:10000}, async (t) => {
  const file = tempConfig(t);
  const module = require.resolve('../src/runtime/settings-store.cjs');
  // Ensure the second process tries while the first is between read and rename.
  // No model, account or network access is involved.
  const code = `const {updateSettings}=require(process.argv[1]);
  updateSettings(process.argv[2], data=>{
    if(process.argv[3]==='desktop'){
      process.stdout.write('locked');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,650);
      data.setup={complete:true,tiers:{fast:'test'}};
    }else data.webPhone={port:9900};
  });`;
  function writer(who){
    const child=spawn(process.execPath,['-e',code,module,file,who],{stdio:['ignore','pipe','pipe']});
    let err='';
    child.stderr.on('data',chunk=>err+=chunk);
    const done=new Promise((resolve,reject)=>{
      child.on('error',reject);
      child.on('close',exit=>exit===0?resolve():reject(new Error(err||'Settings writer failed '+exit)));
    });
    return {child,done};
  }
  const desktop=writer('desktop');
  const locked=new Promise((resolve,reject)=>{
    desktop.child.stdout.once('data',resolve);
    desktop.child.once('error',reject);
  });
  await Promise.race([locked,desktop.done]);
  const phone=writer('phone');
  await Promise.all([desktop.done,phone.done]);
  assert.deepEqual(readSettings(file).setup, {complete:true,tiers:{fast:'test'}});
  assert.deepEqual(readSettings(file).webPhone, {port:9900});
});
