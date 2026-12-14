import { modelPresets } from './fixtures/model-presets.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const { createRamoWeb } = require('../src/web/server.cjs');

class FakeService extends EventEmitter {
  constructor() {
    super();
    this.sessions = new Map();
    this.current = null;
    this.prompts = [];
    this.opens = [];
  }
  state(id) {
    const session = this.sessions.get(id);
    return { sessionId: id, cwd: session.cwd, messages: session.messages, context: { tokens: 0, contextWindow: 131072, percent: 0 }, compaction: { count: 0 } };
  }
  async request(method, params = {}) {
    if (method === 'sessions') {
      return [...this.sessions.entries()].map(([id, session]) => ({
        id, cwd: session.cwd, created: new Date(session.created), modified: new Date(session.created),
        firstMessage: session.messages.find((m) => m.role === 'user')?.content?.[0]?.text,
      }));
    }
    if (method === 'open') {
      const id = params.sessionId || `sess-${this.sessions.size + 1}`;
      if (!this.sessions.has(id)) this.sessions.set(id, { cwd: params.cwd, created: Date.now(), messages: [] });
      this.current = id;
      this.opens.push({ id, model: params.model, memoryIsolation: params.memoryIsolation });
      return this.state(id);
    }
    if (method === 'prompt') {
      this.prompts.push({ model: params.model, text: params.text });
      const session = this.sessions.get(this.current);
      session.messages.push({ role: 'user', content: [{ type: 'text', text: params.text }], timestamp: Date.now() });
      session.messages.push({ role: 'assistant', content: [{ type: 'text', text: this.answerText || 'basalt answer' }], stopReason: 'stop', timestamp: Date.now() });
      return this.state(this.current);
    }
    if (method === 'state') return this.current ? this.state(this.current) : null;
    if (method === 'tree') return [];
    if (method === 'settings') return this.state(this.current);
    throw new Error(`Unexpected fake request: ${method}`);
  }
  async close() {}
}

function fakeLifecycles(calls, { basaltFails = false } = {}) {
  return {
    polyLifecycle: {
      unload: async (key) => { calls.push(`unload:${key}`); return { unloaded: true }; },
      switchTo: async (key) => { calls.push(`switchTo:${key}`); },
    },
    basaltLifecycle: {
      // Auto-start is the contract now: ensure() loads Basalt if it is down.
      ensure: async () => { calls.push('basalt:ensure'); if (basaltFails) throw new Error('Qwen 4 35B (Basalt) startup timed out after five minutes.'); return { ready: true }; },
      requireReady: async () => { calls.push('basalt:probe'); if (basaltFails) throw new Error('Qwen 4 35B (Basalt) startup timed out after five minutes.'); return { ready: true }; },
      stopExternal: async () => { calls.push('basalt:stopExternal'); return { stopped: true }; },
      stop: async () => { calls.push('basalt:stop'); return { stopped: true }; },
      close: () => {},
    },
  };
}

function fakeDmMessage(sent) {
  return {
    id: 'dm-msg-1',
    author: { id: 'user-1', bot: false, username: 'owner' },
    channel: { id: 'dm-1', name: null, sendTyping: async () => {} },
    guild: null,
    content: 'hello from discord',
    created_timestamp: 1735689600000,
    reply: async (payload) => {
      sent.push(typeof payload === 'string' ? payload : payload?.content);
      return { id: `reply-${sent.length}`, edit: async () => {}, delete: async () => {}, react: async () => {} };
    },
  };
}

async function withGateway(lifecycles, run) {
  process.env.RAMO_DISCORD_ALLOWLIST = 'user-1';
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-discord-default-'));
  const service = new FakeService();
  const { server, discordChannel } = createRamoWeb({ modelPresets, dataDir, service, ...lifecycles });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run({ service, discordChannel, dataDir });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    delete process.env.RAMO_DISCORD_ALLOWLIST;
  }
}

test('new Discord sessions default to Basalt Qwen4 and auto-start it before prompting', async () => {
  const calls = [];
  await withGateway(fakeLifecycles(calls), async ({ service, discordChannel }) => {
    const sent = [];
    const result = await discordChannel.handleMessage(fakeDmMessage(sent));
    assert.equal(result.handled, true);
    assert.deepEqual(sent, ['basalt answer']);
    // Chat was created + opened on the Basalt profile, shared memory on.
    assert.equal(service.opens[0].model, 'qwen4-basalt');
    assert.equal(service.opens[0].memoryIsolation, false);
    assert.equal(service.prompts[0].model, 'qwen4-basalt');
    assert.deepEqual(calls,['basalt:ensure'],'Basalt auto-starts before prompting, no manual load');
    assert.equal(discordChannel.status().allowlistCount, 1);
  });
});

test('ATTACH: lines in the reply deliver the file as a Discord attachment', async () => {
  const calls = [];
  await withGateway(fakeLifecycles(calls), async ({ service, discordChannel, dataDir }) => {
    const assistantDir = path.join(dataDir, 'assistant');
    fs.mkdirSync(assistantDir, { recursive: true });
    const file = path.join(assistantDir, 'hello.txt');
    fs.writeFileSync(file, 'hello from the test');
    service.answerText = `Done — see attached.\nATTACH: ${file}`;
    const payloads = [];
    const msg = {
      id: 'dm-attach-1',
      author: { id: 'user-1', bot: false, username: 'owner' },
      channel: { id: 'dm-1', name: null, sendTyping: async () => {} },
      guild: null,
      content: 'make a hello file and attach it',
      created_timestamp: 1735689600000,
      reply: async (payload) => {
        payloads.push(payload);
        return { id: 'reply-attach-1', edit: async () => {}, delete: async () => {}, react: async () => {} };
      },
    };
    const result = await discordChannel.handleMessage(msg);
    assert.equal(result.handled, true);
    const withFile = payloads.find((p) => typeof p === 'object' && p.files?.length);
    assert.ok(withFile, 'a payload should carry the file attachment');
    assert.equal(withFile.files[0].name, 'hello.txt');
    assert.equal(withFile.files[0].attachment.toString(), 'hello from the test');
    assert.ok(!String(withFile.content || '').includes('ATTACH:'), 'directive line stripped from delivered text');
  });
});

test('an offline Basalt server is reported in Discord instead of erroring silently', async () => {
  const calls = [];
  await withGateway(fakeLifecycles(calls, { basaltFails: true }), async ({ service, discordChannel }) => {
    const sent = [];
    await discordChannel.handleMessage(fakeDmMessage(sent));
    assert.equal(service.prompts.length, 0, 'no prompt runs while offline');
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Qwen 4 35B \(Basalt\) startup timed out/);
    assert.match(sent[0], /\/model/);
  });
});
