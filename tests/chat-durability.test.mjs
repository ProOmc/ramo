import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { createRamoWeb } from '../src/web/server.cjs';
import { readRegistry, writeRegistry, upsertEntries, tombstoneEntry } from '../src/runtime/shared-chats.cjs';
import { createSessionTools } from '../src/web/session-tools.cjs';
import { SessionStore } from '../src/runtime/kernel/session.ts';
import { modelPresets } from './fixtures/model-presets.mjs';

function profile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-chat-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function gateway(t, dataDir, service) {
  const app = createRamoWeb({ dataDir, modelPresets, service });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    app.server.closeAllConnections();
    app.server.close();
    app.attachments.cleanup();
    app.unboundLauncher.close();
  });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  return (route, body) => fetch(base + '/api/' + route, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : undefined);
}

test('a damaged chat index blocks edits and preserves both originals and the last verified copy', async t => {
  const root = profile(t), file = path.join(root, 'chats.json');
  const rows = [{ id: 'one', sessionId: 'saved-one', memoryIsolation: true, pinned: true }, { id: 'two', deleted: true }];
  fs.writeFileSync(file, JSON.stringify(rows)); // legacy array
  upsertEntries(root, [{ id: 'one', model: 'fast' }]);
  const good = fs.readFileSync(file, 'utf8');
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), good);
  const send = await gateway(t, root, Object.assign(new EventEmitter(), { request: async () => [] }));
  for (const damaged of ['{broken', '{}', '{"chats":[{"id":"ok"},{}]}', '{"version":2,"chats":[]}', '{"chats":[{"id":"a"},{"id":"a"}]}']) {
    fs.writeFileSync(file, damaged);
    assert.throws(() => upsertEntries(root, [{ id: 'new' }]), /chats.json/);
    assert.throws(() => tombstoneEntry(root, 'one'), /chats.json/);
    assert.throws(() => writeRegistry(root, []), /chats.json/);
    assert.equal(fs.readFileSync(file, 'utf8'), damaged);
    assert.equal(fs.readFileSync(file + '.bak', 'utf8'), good);
  }
  const response = await send('chat/new', { model: 'fast' });
  assert(!response.ok);
  assert.match((await response.json()).error, /chats.json/);
  fs.unlinkSync(file);
  assert.throws(() => upsertEntries(root, [{ id: 'new' }]), /chats.json/);
  assert(!fs.existsSync(file));
  fs.copyFileSync(file + '.bak', file);
  upsertEntries(root, [{ id: 'one', title: 'Restored' }]);
  assert.deepEqual(readRegistry(root), [{ ...rows[0], model: 'fast', title: 'Restored' }, rows[1]]);
});

test('a live writer is never bypassed, and temporary file contention is retried', t => {
  const root = profile(t), file = path.join(root, 'chats.json'), lock = file + '.lock';
  writeRegistry(root, [{ id: 'original' }]);
  fs.writeFileSync(lock, String(process.pid) + ' 100');
  fs.utimesSync(lock, 1, 1);
  assert.throws(() => upsertEntries(root, [{ id: 'dropped' }]), /busy/);
  assert(fs.existsSync(lock));
  assert.deepEqual(readRegistry(root), [{ id: 'original' }]);
  fs.unlinkSync(lock);
  const read = fs.readFileSync, rename = fs.renameSync;
  let reads = 0, renames = 0;
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file && ++reads === 1) throw Object.assign(Error('busy'), { code: 'EBUSY' });
    return read(name, ...args);
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file && ++renames === 1) throw Object.assign(Error('busy'), { code: 'EPERM' });
    return rename(from, to);
  });
  upsertEntries(root, [{ id: 'new' }]);
  assert.equal(reads, 2);
  assert.equal(renames, 2);
  assert.deepEqual(readRegistry(root), [{ id: 'original' }, { id: 'new' }]);
});

test('a persistent read error must not turn a merge into a replacement', t => {
  const root = profile(t), file = path.join(root, 'chats.json');
  writeRegistry(root, [{ id: 'original' }]);
  const read = fs.readFileSync, good = read(file, 'utf8');
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file) throw Object.assign(Error('unavailable'), { code: 'EIO' });
    return read(name, ...args);
  });
  assert.throws(() => upsertEntries(root, [{ id: 'new' }]), /chats.json/);
  assert.equal(read(file, 'utf8'), good);
  assert.equal(read(file + '.bak', 'utf8'), good);
  assert(!fs.existsSync(file + '.lock'));
});

test('opening the gateway and starting fresh chats preserve pinned desktop drafts', async t => {
  const root = profile(t);
  const draft = { id: 'desktop', pinned: true, updated: 1 };
  writeRegistry(root, [draft]);
  const service = Object.assign(new EventEmitter(), {
    request: async method => method === 'open' ? { sessionId: 'new', messages: [] } : [],
  });
  const send = await gateway(t, root, service);
  assert.deepEqual(readRegistry(root), [draft]);
  assert((await send('chat/new', { model: 'fast' })).ok);
  assert.deepEqual(readRegistry(root).find(row => row.id === draft.id), draft);
});

test('session_read and session_search follow the kernel leaf and verify the file header', async t => {
  const root = profile(t), dir = path.join(root, 'sessions');
  const store = SessionStore.create(dir, root, { id: 'target' });
  const other = SessionStore.create(dir, root, { id: 'other' });
  const message = (role, text) => ({ role, content: [{ type: 'text', text }], timestamp: Date.now() });
  other.appendMessage(message('user', 'unrelated'));
  fs.renameSync(other.path, path.join(dir, 'target.jsonl')); // misleading bare-ID file
  store.appendMessage(message('user', 'landmark'));
  const first = store.currentLeaf();
  store.appendMessage(message('toolResult', 'previous output'));
  store.appendMessage(message('assistant', 'abandoned branch'));
  store.setLeaf(first);
  store.appendMessage(message('toolResult', 'current output'));
  store.appendMessage(message('assistant', 'kept branch'));
  fs.appendFileSync(store.path, '{"type":"message"'); // interrupted append
  const tools = createSessionTools(root);
  const search = query => tools.execute('session_search', { query }, 'target');
  assert.equal((await search('landmark')).results[0].excerpt, 'landmark\nkept branch');
  assert.equal((await search('unrelated abandoned')).status, 'empty');
  const result = await tools.execute('session_read', { kind: 'tool', index: 0, turn: 1 }, 'target');
  assert.equal(result.content, 'current output');
  fs.renameSync(store.path, path.join(dir, 'renamed.jsonl'));
  assert.equal((await search('kept')).status, 'ok');
  assert.equal((await tools.execute('session_search', { query: 'unrelated' }, 'other')).status, 'ok');
});

test('HTTP sidebar reads each transcript once and refreshes only changed files', async t => {
  const root = profile(t), dir = path.join(root, 'sessions');
  const stores = Array.from({ length: 12 }, (_, i) => {
    const store = SessionStore.create(dir, root, { id: 'fixture-' + i });
    store.appendMessage({ role: 'user', content: 'Chat ' + i, timestamp: Date.now() });
    return store;
  });
  const first = stores[0];
  first.append({ type: 'session_info', name: 'Saved', mode: 'project' });
  first.append({ type: 'model_change', provider: 'local', modelId: 'fast' });
  first.append({ type: 'thinking_level_change', level: 'off' });
  const service = Object.assign(new EventEmitter(), { request: async method => {
    assert.equal(method, 'sessions');
    return JSON.parse(JSON.stringify(SessionStore.list(dir)));
  }});
  const send = await gateway(t, root, service);
  const read = fs.readFileSync;
  const reads = [];
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (String(name).endsWith('.jsonl')) reads.push(name);
    return read(name, ...args);
  });
  const chats = async () => (await send('chats')).json();
  const initial = await chats();
  assert.equal(initial.length, stores.length);
  const row = initial.find(chat => chat.id === first.id);
  assert.deepEqual([row.title, row.mode, row.model, row.thinking], ['Saved', 'project', 'fast', 'off']);
  assert.equal(reads.length, stores.length);
  reads.length = 0;
  assert.deepEqual(await chats(), initial);
  assert.deepEqual(reads, []);
  first.setName('Renamed');
  fs.unlinkSync(stores[1].path);
  const updated = await chats();
  assert.equal(updated.length, stores.length - 1);
  assert.equal(updated.find(chat => chat.id === first.id).title, 'Renamed');
  assert.deepEqual(reads, [first.path]);
  assert.equal(SessionStore.list(dir, 'different-cwd').length, 0);
  assert.equal(SessionStore.list(dir, root).length, updated.length);
});

test('a completed send retries after restart without saving history or rerunning the prompt', async t => {
  const root = profile(t), dir = path.join(root, 'sessions');
  const store = SessionStore.create(dir, root, { id: 'receipt-session' });
  const message = (role, text) => ({ role, content: [{ type: 'text', text }], timestamp: Date.now() });
  store.appendMessage(message('user', 'old-private-history'.repeat(10000)));
  store.appendMessage(message('assistant', 'Previous answer.'));
  const priorLeaf = store.currentLeaf();
  writeRegistry(root, [{ id: 'phone-chat', title: 'Phone', model: 'fast', sessionId: store.id }]);
  const state = () => {
    const entries = SessionStore.open(store.path).branchEntries().filter(row => row.type === 'message');
    return {
      sessionId: store.id, cwd: root, messages: entries.map(row => row.message),
      messageEntryIds: entries.map(row => row.id), changes: [{ before: 'old file contents' }],
      context: { tokens: 123, contextWindow: 4096 }, compaction: { count: 2 },
    };
  };
  let prompts = 0, opens = 0;
  const worker = () => Object.assign(new EventEmitter(), { request: async (method, params) => {
    if (method === 'sessions') return SessionStore.list(dir);
    if (method === 'open') { opens++; return state(); }
    if (method === 'prompt') {
      prompts++;
      store.appendMessage(message('user', params.text));
      store.appendMessage(message('assistant', 'New answer.'));
      return state();
    }
    assert.fail('Unexpected operation: ' + method);
  }});
  const body = { requestId: 'durable-send', chatId: 'phone-chat', text: 'Next question' };
  const send = await gateway(t, root, worker());
  const first = await (await send('chat', body)).json();
  assert.equal(first.messages.length, 4);
  assert.equal(first.state.messages.length, 4);
  const file = path.join(root, 'tasks', first.taskId, 'result.json');
  const receipt = fs.readFileSync(file, 'utf8');
  assert(receipt.length < 1024);
  assert(!receipt.includes('old-private-history') && !receipt.includes('old file contents'));
  assert.equal(JSON.parse(receipt).taskId, first.taskId);

  const retry = await gateway(t, root, worker());
  const delivery = await (await retry('chat/delivery?' + new URLSearchParams(body))).json();
  assert.equal(delivery.task.id, first.taskId);
  assert.equal(delivery.task.status, 'completed');
  const again = await (await retry('chat', body)).json();
  assert.equal(again.taskId, first.taskId);
  assert.deepEqual(again.messages, first.messages);
  assert.deepEqual(again.context, first.context);
  assert.deepEqual(again.compaction, first.compaction);
  assert.equal(again.chat.id, first.chat.id);
  assert(!(await retry('chat', { ...body, text: 'Changed intent' })).ok);

  store.setLeaf(priorLeaf);
  const rewound = await (await retry('chat', body)).json();
  assert.equal(rewound.messages.length, 2);
  assert.equal(rewound.messages.at(-1).text, 'Previous answer.');
  assert.equal(rewound.context, undefined);
  // Earlier versions wrote the entire result. Existing receipts remain readable.
  fs.writeFileSync(file, JSON.stringify({ taskId: first.taskId, messages: [{ text: 'legacy result' }] }));
  const legacy = await (await retry('chat', body)).json();
  assert.equal(legacy.messages[0].text, 'legacy result');
  assert.equal(opens, 1);
  assert.equal(prompts, 1);
});
