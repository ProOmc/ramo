import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDiscordChannel, createDiscordOutboxWatcher, loadDiscordConfig} from '../src/discord/discord-channel.cjs';
import {createDiscordFeature} from '../src/discord/discord-feature.cjs';
import {saveIntegrations} from '../src/runtime/integrations.cjs';
import {createPhoneSessions, phoneCode} from '../src/runtime/phone-session.cjs';
import {readSettings, plainCodec} from '../src/runtime/settings-store.cjs';
import {testSecretCodec as secretCodec} from './settings-codec-fixture.mjs';

// Real settings transactions and channel lifecycle. No network, external
// Discord library, service process, account, or live phone connections.
function bot(t, {env = {}, login = async () => {}} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-connections-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const configPath = path.join(dir, 'api-providers.json');
  const deps = {configPath, env, secretCodec};
  const read = () => loadDiscordConfig(deps);
  const save = discord => saveIntegrations(configPath, {discord}, {secretCodec});
  const clients = [];
  function open() {
    const config = read();
    const outbox = {active: false, start() { this.active = true; }, stop() { this.active = false; }};
    const channel = createDiscordChannel({
      config, chat: async () => {},
      clientFactory() {
        const client = Object.assign(new EventEmitter(), {
          user: {id: 'fixture'}, destroyed: false,
          async login() { await login(); this.emit('ready'); },
          async destroy() { this.destroyed = true; },
        });
        clients.push(client);
        return client;
      },
    });
    const feature = createDiscordFeature({...deps, config, outbox, channel});
    t.after(() => feature.close());
    return {...feature, outbox, config};
  }
  return {read, save, open, clients};
}

test('Discord requires a separate Start, restores it on launch, and remembers Stop without deleting the token', async t => {
  const fixture = bot(t);
  fixture.save({token: 'fixture-token', allowlist: ['111'], enabled: true});
  const first = fixture.open();
  assert.equal(await first.restore(), false);
  await first.refresh();
  assert.equal(fixture.clients.length, 0);
  assert.equal(await first.start(), true);
  assert.equal(fixture.read().enabled, true);
  assert.equal(first.outbox.active, true);
  await first.close();
  const second = fixture.open();
  assert.equal(await second.restore(), true);
  assert.equal(second.status().connected, true);
  await second.stop();
  assert.equal(fixture.read().token, 'fixture-token');
  assert.equal(fixture.read().enabled, false);
  assert.equal(second.outbox.active, false);
  assert.equal(await fixture.open().restore(), false);
  assert.equal(fixture.clients.length, 2);
});

test('live allowlist edits take effect; removing or replacing a token detaches the bot and its outbox', async t => {
  const fixture = bot(t);
  const feature = fixture.open();
  fixture.save({token: 'first'});
  assert.equal(await feature.start(), false, 'an allowed user is required');
  fixture.save({allowlist: ['111']});
  await feature.start();
  fixture.save({allowlist: ['222']});
  await feature.refresh();
  assert.deepEqual(feature.config.allowlist, ['222']);
  assert.equal(feature.status().connected, true);
  assert.equal(fixture.clients.length, 1);
  fixture.save({token: 'replacement'});
  await feature.refresh();
  assert.equal(fixture.clients[0].destroyed, true);
  assert.equal(feature.active(), false);
  assert.equal(fixture.read().enabled, false);
  assert.equal(await feature.start(), true);
  fixture.save({clearToken: true});
  await feature.refresh();
  assert.equal(fixture.clients[1].destroyed, true);
  assert.equal(feature.status().connected, false);
  assert.equal(feature.outbox.active, false);
  assert.equal(fixture.read().token, '');
  assert.equal(await fixture.open().restore(), false);
});

test('an environment token is not an autostart flag or a reason to ignore Remove token', async t => {
  const fixture = bot(t, {env: {RAMO_DISCORD_TOKEN: 'override'}});
  fixture.save({token: 'stored', allowlist: ['111']});
  const feature = fixture.open();
  assert.equal(await feature.restore(), false);
  assert.equal(await feature.start(), true);
  fixture.save({clearToken: true});
  await feature.refresh();
  assert.equal(feature.active(), false);
  assert.equal(await fixture.open().restore(), false);
});

test('Stop during login wins even if the old client finishes later', async t => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const fixture = bot(t, {login() { entered.resolve(); return finish.promise; }});
  fixture.save({token: 'fixture', allowlist: ['111']});
  const feature = fixture.open();
  const pending = feature.start();
  await entered.promise;
  assert.equal(feature.active(), true);
  await feature.stop();
  assert.equal(fixture.clients[0].destroyed, true);
  finish.resolve();
  assert.equal(await pending, false);
  assert.equal(feature.status().connected, false);
  assert.equal(feature.outbox.active, false);
  assert.equal(fixture.read().enabled, false);
});

test('a failed first login does not leave a client or enable startup', async t => {
  const fixture = bot(t, {login: async () => { throw Error('login unavailable'); }});
  fixture.save({token: 'fixture', allowlist: ['111']});
  const feature = fixture.open();
  await assert.rejects(feature.start(), /login unavailable/);
  assert.equal(feature.active(), false);
  assert.equal(fixture.clients[0].destroyed, true);
  assert.equal(await fixture.open().restore(), false);
});

test('rotating a phone code closes phone streams only; editing other settings does not', () => {
  let settings = {webPhone: {token: 'initial'}};
  const sessions = createPhoneSessions({readCode: () => phoneCode(() => settings, {})});
  const cookie = sessions.cookie(sessions.refresh(), false);
  const closed = [];
  for (const name of ['events', 'browser', 'desktop']) {
    sessions.track({phone: name !== 'desktop', headers: {cookie}}, () => closed.push(name));
  }
  settings.webPhone.port = 8800;
  sessions.refresh();
  assert.deepEqual(closed, []);
  settings.webPhone.token = 'next';
  sessions.refresh();
  assert.deepEqual(closed, ['events', 'browser']);
  sessions.revoke();
  assert.deepEqual(closed, ['events', 'browser']);
});

test('existing phone streams expire on their own cookie deadline and release their timers', t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1000});
  const sessions = createPhoneSessions({readCode: () => 'fixture'});
  const events = [];
  const open = name => sessions.track({
    phone: true, headers: {cookie: sessions.cookie(sessions.refresh(), false)},
  }, () => events.push(name));
  open('events');
  open('closed')();
  t.mock.timers.tick(2000);
  open('browser');
  t.mock.timers.tick(7 * 86400000 - 2000);
  assert.deepEqual(events, ['events']);
  t.mock.timers.tick(2000);
  assert.deepEqual(events, ['events', 'browser']);
});

test('adding or clearing a code and losing access to settings close existing phone sessions', () => {
  let code = '', closed = 0;
  const sessions = createPhoneSessions({readCode: () => {
    if (code == null) throw Error('settings unavailable');
    return code;
  }});
  for (const next of ['fixture', '', null]) {
    sessions.track({phone: true, headers: {cookie: code ? sessions.cookie(code, false) : ''}}, () => closed++);
    code = next;
    if (next == null) assert.throws(sessions.refresh, /settings unavailable/);
    else sessions.refresh();
  }
  assert.equal(closed, 3);
});

test('Remove token also cancels login when an environment token takes precedence', async t => {
  const finish = Promise.withResolvers(), entered = Promise.withResolvers();
  const fixture = bot(t, {
    env: {RAMO_DISCORD_TOKEN: 'override'},
    login() { entered.resolve(); return finish.promise; },
  });
  fixture.save({token: 'stored', allowlist: ['111']});
  const feature = fixture.open();
  const pending = feature.start();
  await entered.promise;
  fixture.save({clearToken: true});
  await feature.refresh();
  finish.resolve();
  assert.equal(await pending, false);
  assert.equal(feature.active(), false);
  assert.equal(fixture.read().enabled, false);
});

test('Stop leaves the rest of an in-progress delivery batch alone', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-outbox-stop-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'outbox.jsonl'), sent = [];
  const watcher = createDiscordOutboxWatcher({file, send: async entry => {
    sent.push(entry.id);
    watcher.stop();
  }});
  watcher.start();
  fs.writeFileSync(file, '{"id":1}\n{"id":2}\n');
  await watcher.pollNow();
  assert.deepEqual(sent, [1]);
});

test('an unavailable saved phone credential is not treated as a deliberately empty code', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-phone-code-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({webPhone: {token: {type: 'ramo-dpapi-v1', value: 'fixture'}}}));
  const read = () => readSettings(file, {secretCodec: plainCodec});
  assert.throws(() => phoneCode(read, {}), /code is unavailable/);
});
