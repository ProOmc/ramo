import { modelPresets } from './fixtures/model-presets.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  readRegistry,
  upsertEntries,
  tombstoneEntry,
  deletedSets,
  projectSessions,
  purgeEmptySessions,
} = require('../src/runtime/shared-chats.cjs');
const { createRamoWeb } = require('../src/web/server.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-shared-chats-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('shared registry merges per chat, tombstones, and revives only from a newer live entry', (t) => {
  const dataDir = tempDir(t);
  upsertEntries(dataDir, [{ id: 'chat_a', title: 'First', created: 100, updated: 100, source: 'desktop' }]);
  upsertEntries(dataDir, [{ id: 'chat_a', model: 'qwen4-35b-a3b', sessionId: 'sess-1', updated: 200, source: 'web' }]);
  let [entry] = readRegistry(dataDir);
  assert.equal(entry.title, 'First', 'fields the writer did not send survive the merge');
  assert.equal(entry.model, 'qwen4-35b-a3b');
  assert.equal(entry.sessionId, 'sess-1');

  upsertEntries(dataDir, [{ id: 'chat_b', title: 'Second', created: 150, updated: 150 }]);
  assert.deepEqual(readRegistry(dataDir).map((row) => row.id).sort(), ['chat_a', 'chat_b']);

  tombstoneEntry(dataDir, 'chat_a', 'sess-1');
  const deleted = deletedSets(readRegistry(dataDir));
  assert.ok(deleted.ids.has('chat_a'));
  assert.ok(deleted.sessionIds.has('sess-1'));

  // A stale live echo must not resurrect a tombstoned chat.
  upsertEntries(dataDir, [{ id: 'chat_a', title: 'First', updated: 100 }]);
  assert.equal(readRegistry(dataDir).find((row) => row.id === 'chat_a').deleted, true);

  // A newer live entry (the cleared `main` chatting again) revives the id.
  const now = Date.now();
  upsertEntries(dataDir, [{ id: 'chat_a', title: 'First again', sessionId: 'sess-2', updated: now }]);
  const revived = readRegistry(dataDir).find((row) => row.id === 'chat_a');
  assert.notEqual(revived.deleted, true);
  assert.equal(revived.sessionId, 'sess-2');
});

test('shared registry rewrite is skipped when nothing changed', (t) => {
  const dataDir = tempDir(t);
  upsertEntries(dataDir, [{ id: 'chat_a', title: 'Same', created: 1, updated: 1 }]);
  const file = path.join(dataDir, 'chats.json');
  const before = fs.statSync(file).mtimeMs;
  upsertEntries(dataDir, [{ id: 'chat_a', title: 'Same', created: 1, updated: 1 }]);
  assert.equal(fs.statSync(file).mtimeMs, before);
});

test('session projection reads metadata and only the current branch messages', (t) => {
  const dataDir = tempDir(t);
  const sessionsDir = path.join(dataDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const stamp = '2026-01-01T00:00:0';
  const entries = [
    { type: 'session', version: 3, id: 'sess-branch', timestamp: `${stamp}0.000Z`, cwd: 'C:\\assistant' },
    { id: 'e1', parentId: null, timestamp: `${stamp}1.000Z`, type: 'session_info', name: 'Branched chat' },
    { id: 'e2', parentId: 'e1', timestamp: `${stamp}2.000Z`, type: 'model_change', provider: 'local', modelId: 'qwen4-35b-a3b' },
    { id: 'e3', parentId: 'e2', timestamp: `${stamp}3.000Z`, type: 'thinking_level_change', thinkingLevel: 'off' },
    { id: 'm1', parentId: 'e3', timestamp: `${stamp}4.000Z`, type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: 1 } },
    { id: 'm2', parentId: 'm1', timestamp: `${stamp}5.000Z`, type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'abandoned reply' }], timestamp: 2 } },
    { id: 'm3', parentId: 'm1', timestamp: `${stamp}6.000Z`, type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'kept branch' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }], timestamp: 3 } },
    { id: 'm4', parentId: 'm3', timestamp: `${stamp}7.000Z`, type: 'message', message: { role: 'toolResult', toolCallId: 'call-web-read', toolName: 'web_read', content: [{ type: 'text', text: 'page body' }], timestamp: 4 } },
  ];
  fs.writeFileSync(path.join(sessionsDir, 'sess-branch.jsonl'), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');

  const [session] = projectSessions(dataDir);
  assert.equal(session.sessionId, 'sess-branch');
  assert.equal(session.title, 'Branched chat');
  assert.equal(session.model, 'qwen4-35b-a3b');
  assert.equal(session.thinking, 'off');
  assert.deepEqual(session.messages.map((message) => message.role), ['user', 'user', 'toolResult']);
  assert.deepEqual(session.messages.map((message) => message.text), ['hello', 'kept branch', 'page body']);
  assert.equal(session.messages[1].images[0].data, 'AAAA');
  assert.equal(session.messages[2].toolCallId, 'call-web-read');
});

test('web chat list unions desktop registry chats and hides tombstoned ones', async (t) => {
  const dataDir = tempDir(t);
  const sessionsDir = path.join(dataDir, 'sessions');
  fs.mkdirSync(path.join(dataDir, 'assistant'), { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });

  class ScratchService extends EventEmitter {
    constructor() { super(); this.current = null; }
    entries(id) {
      const file = path.join(sessionsDir, `${id}.jsonl`);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : [];
    }
    write(id, entries) { fs.writeFileSync(path.join(sessionsDir, `${id}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n'); }
    state(id) {
      const entries = this.entries(id);
      return { sessionId: id, cwd: entries[0]?.cwd || dataDir, messages: entries.filter((entry) => entry.type === 'message').map((entry) => entry.message), context: { tokens: 0, contextWindow: 65536, percent: 0 }, compaction: { count: 0 } };
    }
    async request(method, params = {}) {
      if (method === 'sessions') {
        return fs.readdirSync(sessionsDir).filter((name) => name.endsWith('.jsonl')).map((name) => {
          const entries = this.entries(name.slice(0, -6));
          const first = entries.find((entry) => entry.type === 'message' && entry.message.role === 'user');
          return { id: entries[0].id, cwd: entries[0].cwd, created: new Date(entries[0].timestamp), modified: fs.statSync(path.join(sessionsDir, name)).mtime, firstMessage: first?.message.content?.[0]?.text };
        }).sort((a, b) => b.created - a.created);
      }
      if (method === 'open') {
        const id = params.sessionId || crypto.randomUUID();
        if (!fs.existsSync(path.join(sessionsDir, `${id}.jsonl`))) this.write(id, [{ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd: params.cwd }]);
        this.current = id; this.activeModelId = params.model;
        return this.state(id);
      }
      if (method === 'prompt') {
        const entries = this.entries(this.current);
        entries.push({ id: crypto.randomUUID(), parentId: entries.at(-1)?.id || null, timestamp: new Date().toISOString(), type: 'message', message: { role: 'user', content: [{ type: 'text', text: params.text }], timestamp: Date.now() } });
        this.write(this.current, entries);
        return this.state(this.current);
      }
      if (method === 'state') return this.current ? this.state(this.current) : null;
      if (method === 'settings') return this.state(this.current);
      throw new Error(`Unexpected scratch request: ${method}`);
    }
    async close() {}
  }

  // A desktop-side chat that has never been prompted: registry only.
  upsertEntries(dataDir, [{ id: 'chat_desktop1', title: 'From the desktop', model: 'qwen4-35b-a3b', thinking: 'on', created: Date.now() - 1000, updated: Date.now() - 1000, source: 'desktop' }]);

  const service = new ScratchService();
  const { server } = createRamoWeb({ modelPresets, dataDir, service });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (route, body = {}) => {
    const response = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json();
    assert.ok(response.ok, `${route}: ${data.error || response.status}`);
    return data;
  };
  try {
    const boot = await fetch(base + '/api/bootstrap').then((response) => response.json());
    const listed = boot.chats.find((chat) => chat.id === 'chat_desktop1');
    assert.ok(listed, 'desktop registry chat is listed in the browser window');
    assert.equal(listed.title, 'From the desktop');
    assert.equal(listed.model, 'qwen4-35b-a3b');

    const selected = await post('/api/chat/select', { id: 'chat_desktop1' });
    assert.equal(selected.activeId, 'chat_desktop1');
    const linked = readRegistry(dataDir).find((row) => row.id === 'chat_desktop1');
    assert.ok(linked.sessionId, 'opening the chat linked a kernel session in the shared registry');
    assert.ok(fs.existsSync(path.join(sessionsDir, `${linked.sessionId}.jsonl`)));

    const answer = await post('/api/chat', { text: 'hello from the browser' });
    assert.equal(answer.messages[0].text, 'hello from the browser');
    assert.equal(answer.chat.title, 'From the desktop', 'the desktop title survives a browser prompt');

    // The desktop deletes the same chat: the tombstone hides it here too.
    tombstoneEntry(dataDir, 'chat_desktop1', linked.sessionId);
    const boot2 = await fetch(base + '/api/bootstrap').then((response) => response.json());
    assert.ok(!boot2.chats.some((chat) => chat.id === 'chat_desktop1'), 'tombstoned chat is hidden in the browser window');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('empty session purge removes message-less sessions and tombstones them, grace protects fresh ones', (t) => {
  const dataDir = tempDir(t);
  const sessionsDir = path.join(dataDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const now = Date.now();
  const header = (id, at) => JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date(at).toISOString(), cwd: 'C:\\assistant' });
  const user = (id, parentId, at) => JSON.stringify({ id, parentId, timestamp: new Date(at).toISOString(), type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: at } });
  fs.writeFileSync(path.join(sessionsDir, 'empty.jsonl'), header('sess-empty', now - 3600_000) + '\n');
  fs.writeFileSync(path.join(sessionsDir, 'full.jsonl'), header('sess-full', now - 3600_000) + '\n' + user('m1', null, now - 3500_000) + '\n');
  fs.writeFileSync(path.join(sessionsDir, 'fresh.jsonl'), header('sess-fresh', now) + '\n');
  upsertEntries(dataDir, [
    { id: 'chat_empty', sessionId: 'sess-empty', title: 'Empty', created: now - 3600_000, updated: now - 3600_000 },
    { id: 'chat_full', sessionId: 'sess-full', title: 'Full', created: now - 3600_000, updated: now - 3600_000 },
  ]);

  const purged = purgeEmptySessions(dataDir, { now, graceMs: 5 * 60_000 });
  assert.deepEqual(purged, ['sess-empty']);
  assert.ok(!fs.existsSync(path.join(sessionsDir, 'empty.jsonl')));
  assert.ok(fs.existsSync(path.join(sessionsDir, 'full.jsonl')), 'chat with messages is kept');
  assert.ok(fs.existsSync(path.join(sessionsDir, 'fresh.jsonl')), 'fresh empty chat is inside the grace window');
  const deleted = deletedSets(readRegistry(dataDir));
  assert.ok(deleted.ids.has('chat_empty'));
  assert.ok(deleted.sessionIds.has('sess-empty'));
});
