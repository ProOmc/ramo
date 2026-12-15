import { modelPresets } from './fixtures/model-presets.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { modelRows, visibleMessages, MODEL_IDS, createRamoWeb, gpuStatus } = require('../src/web/server.cjs');
const { WEB_HOST_TOOLS, createWebTools, SEARCH_ENDPOINT, EXTRACT_ENDPOINT } = require('../src/web/web-tools.cjs');
const { promptWithAttachment, attachmentFromText, flattenTree } = require('../src/web/features.cjs');

test('Ramo Web reads GPU counters without starting inference and handles unavailable GPUs', () => {
  const status = gpuStatus(() => 'NVIDIA GeForce RTX 5060 Laptop GPU, 37, 5818, 8151, 63\n');
  assert.equal(status.available, true);
  assert.equal(status.name, 'NVIDIA GeForce RTX 5060 Laptop GPU');
  assert.equal(status.utilization, 37);
  assert.equal(status.memoryUsed, 5818);
  assert.equal(status.memoryTotal, 8151);
  assert.equal(status.temperature, 63);
  const unavailable = gpuStatus(() => { throw new Error('nvidia-smi not found'); });
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.reason, 'nvidia-smi not found');
});

test('unavailable NVIDIA fields neither become zero nor hide valid independent counters', () => {
  const noTemperature = gpuStatus(() => 'Test NVIDIA GPU, 0, 0, 8192, [N/A]\n');
  assert.equal(noTemperature.available, true);
  assert.equal(noTemperature.utilization, 0);
  assert.equal(noTemperature.memoryUsed, 0);
  assert.equal(noTemperature.memoryTotal, 8192);
  assert.equal(noTemperature.temperature, undefined);
  const noMemory = gpuStatus(() => 'Test NVIDIA GPU, 28, , 8192, 44\n');
  assert.equal(noMemory.available, true);
  assert.equal(noMemory.memoryUsed, undefined);
  assert.equal(noMemory.utilization, 28);
  assert.equal(noMemory.temperature, 44);
  assert.equal(gpuStatus(() => 'Test NVIDIA GPU, , [N/A], 0, [Not Supported]\n').available, false);
});

test('Ramo Web exposes only the pinned local model profiles in picker order', () => {
  assert.deepEqual(MODEL_IDS, ['inkling-unbound-v3-polystrata', 'qwen4-35b-a3b', 'qwen4-basalt', 'qwen35-9b', 'fast', 'qwen36-35b', 'lfm3', 'bonsai-2-2b', 'bonsai-2-4b']);
  const rows = modelRows();
  // The pinned bench table ships only in the personal build. Where it is
  // absent (public builds), rows fall back to generic local Ollama rows:
  // same ids/order and loopback-only endpoints, no personal model pins.
  const { existsSync } = require('node:fs');
  const { fileURLToPath } = require('node:url');
  if (!existsSync(fileURLToPath(new URL('../src/runtime/self-eval-pc-models.cjs', import.meta.url)))) {
    assert.deepEqual(rows.map((row) => row.id), MODEL_IDS);
    assert.equal(rows[4].memoryTier, 'fast');
    assert.ok(rows.every((row) => row.endpoint.startsWith('http://127.0.0.1:')));
    return;
  }
  assert.equal(rows[0].endpoint, 'http://127.0.0.1:8080/v1/chat/completions');
  assert.equal(rows[0].context, 131072);
  assert.equal(rows[1].model, 'qwen4-35b-a3b');
  assert.equal(rows[1].context, 131072);
  assert.equal(rows[1].endpoint, 'http://127.0.0.1:8081/v1/chat/completions');
  assert.equal(rows[2].id, 'qwen4-basalt');
  assert.equal(rows[2].label, 'Qwen 4 35B (Basalt)');
  assert.equal(rows[2].model, 'Qwen4-35B-A3B-NVFP4.basalt');
  assert.equal(rows[2].context, 131072);
  assert.equal(rows[2].vision, true); // Basalt config vision: dynamic (verified live)
  assert.equal(rows[2].endpoint, 'http://127.0.0.1:8082/v1/chat/completions');
  assert.equal(rows[3].endpoint, 'http://127.0.0.1:11434/api/chat');
  assert.equal(rows[4].model, 'heretic-4b-vision');
  assert.equal(rows[4].memoryTier, 'fast');
  assert.equal(rows[4].endpoint, 'http://127.0.0.1:11434/api/chat');
  assert.equal(rows[5].endpoint, 'http://127.0.0.1:60880/v1/chat/completions');
  assert.ok(rows.every((row) => row.endpoint.startsWith('http://127.0.0.1:')));
});

test('Ramo Web transcript projection retains thinking, tool calls and tool results', () => {
  const messages = visibleMessages({ messages: [
    { role: 'user', content: [{ type: 'text', text: 'Hello' }], timestamp: 1 },
    { role: 'assistant', content: [
      { type: 'thinking', thinking: 'Checking current sources.' },
      { type: 'text', text: 'I will search.' },
      { type: 'toolCall', id: 'call1', name: 'web_search', arguments: { query: 'current prices' } },
    ], timestamp: 2 },
    { role: 'toolResult', toolCallId: 'call1', toolName: 'web_search', content: [{ type: 'text', text: '{"sources":[]}' }], isError: false, timestamp: 3 },
  ] });
  assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant', 'tool']);
  assert.equal(messages[1].thinking, 'Checking current sources.');
  assert.equal(messages[1].toolCalls[0].name, 'web_search');
  assert.deepEqual(messages[1].toolCalls[0].arguments, { query: 'current prices' });
  assert.equal(messages[2].toolName, 'web_search');
  assert.equal(messages[2].text, '{"sources":[]}');
  assert.equal(messages.find(message => message.role === 'tool').toolCallId, 'call1');
});

test('Ramo Web offers search and page reading through the AnySearch transport', async () => {
  assert.deepEqual(WEB_HOST_TOOLS.map((tool) => tool.name), ['web_search', 'web_read', 'session_read', 'chat_note_save', 'session_search', 'todo_list', 'skill_read', 'document_search', 'academic_search', 'x_read']);
  const calls = [];
  const tools = createWebTools(async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const search = url === SEARCH_ENDPOINT;
    return { ok: true, json: async () => search
      ? { data: { results: [{ title: 'Retailer', url: 'https://example.com/gpu', content: 'Current price: $379', published_date: '2026-12-02' }] } }
      : { data: { url: 'https://example.com/gpu', title: 'Retailer', content: 'Full current listing text' } } };
  });
  const search = await tools.execute('web_search', { query: 'RTX 5060 Ti current price' });
  assert.equal(search.status, 'ok');
  assert.equal(search.sources[0].snippet, 'Current price: $379');
  const read = await tools.execute('web_read', { url: 'https://example.com/gpu' });
  assert.equal(read.content, 'Full current listing text');
  assert.equal(calls[0].url, SEARCH_ENDPOINT);
  assert.equal(calls[1].url, EXTRACT_ENDPOINT);
  assert.equal(calls[1].body.url, 'https://example.com/gpu');
});

test('Ramo Web document attachments are embedded for the model but projected as file cards', () => {
  const prompt = promptWithAttachment('What does it say?', { name: 'report.pdf', content: 'PDF body text', originalCharacters: 13, truncated: false, convertedBy: 'markitdown', ocrUsed: false });
  assert.ok(prompt.includes('PDF body text'));
  const parsed = attachmentFromText(prompt);
  assert.equal(parsed.text, 'What does it say?');
  assert.equal(parsed.attachments[0].name, 'report.pdf');
  assert.equal(parsed.attachments[0].convertedBy, 'markitdown');
  assert.ok(!parsed.text.includes('PDF body text'));
});

test('Ramo Web session tree projection preserves branch depth', () => {
  const rows = flattenTree([{ entry: { id: 'a', type: 'message' }, children: [{ entry: { id: 'b', type: 'compaction' }, children: [] }] }]);
  assert.deepEqual(rows.map((row) => [row.id, row.depth]), [['a', 0], ['b', 1]]);
});

test('x_read tool declaration exists with correct schema', () => {
  const xReadTool = WEB_HOST_TOOLS.find(t => t.name === 'x_read');
  assert.ok(xReadTool, 'x_read tool should be declared');
  assert.equal(xReadTool.name, 'x_read');
  assert.ok(xReadTool.description.includes('X (Twitter)'));
  assert.ok(xReadTool.description.includes('thread'));
  assert.deepEqual(xReadTool.parameters.required, ['url']);
  assert.equal(xReadTool.parameters.properties.url.type, 'string');
});

test('x_read extracts post ID from various URL formats', async () => {
  // Test the URL parsing via the Python script directly
  const { spawnSync } = require('node:child_process');
  const path = require('node:path');
  const { fileURLToPath } = require('node:url');
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const scriptPath = path.join(__dirname, '..', 'src', 'web', 'x_read.py');
  
  const testUrls = [
    'https://x.com/user/status/1234567890123456789',
    'https://twitter.com/user/status/1234567890123456789',
    'https://mobile.twitter.com/user/status/1234567890123456789',
    'https://m.twitter.com/user/status/1234567890123456789',
    'https://fxtwitter.com/user/status/1234567890123456789',
    'https://vxtwitter.com/user/status/1234567890123456789',
    'https://publish.twitter.com/oembed?url=https://twitter.com/user/status/1234567890123456789',
    '1234567890123456789', // bare ID
  ];
  
  for (const url of testUrls) {
    const result = spawnSync('python', [scriptPath, url], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
    const output = result.stdout.trim();
    // Should at least produce JSON output (not error about invalid input)
    assert.ok(output.startsWith('{'), `Should produce JSON for URL: ${url}`);
    const parsed = JSON.parse(output);
    // Either ok or unavailable (depending on whether post exists), but not 'error' from invalid input
    assert.ok(['ok', 'unavailable'].includes(parsed.status), `Should not error on valid URL format: ${url}`);
  }
});

test('x_read returns unavailable status for non-existent post', async () => {
  const { spawnSync } = require('node:child_process');
  const path = require('node:path');
  const { fileURLToPath } = require('node:url');
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const scriptPath = path.join(__dirname, '..', 'src', 'web', 'x_read.py');
  
  // Use a clearly invalid/non-existent post ID
  const result = spawnSync('python', [scriptPath, '9999999999999999999'], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
  const output = result.stdout.trim();
  const parsed = JSON.parse(output);
  assert.equal(parsed.status, 'unavailable', 'Should return unavailable for non-existent post');
  assert.ok(parsed.error && parsed.error.includes('unavailable'), 'Error message should indicate unavailability');
});

test('x_read returns ok with digest shape for valid post', async () => {
  const { spawnSync } = require('node:child_process');
  const path = require('node:path');
  const { fileURLToPath } = require('node:url');
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const scriptPath = path.join(__dirname, '..', 'src', 'web', 'x_read.py');
  
  // Use the known working post from the verification
  const result = spawnSync('python', [scriptPath, 'https://x.com/antinuous_/status/2128223592383234203'], { encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024 });
  const output = result.stdout.trim();
  const parsed = JSON.parse(output);
  
  if (parsed.status === 'ok') {
    assert.ok(parsed.text && typeof parsed.text === 'string', 'Should have text digest');
    assert.ok(parsed.text.includes('[x-thread]'), 'Digest should have x-thread header');
    assert.ok(parsed.text.includes('@antinuous_'), 'Digest should include author');
    assert.ok(parsed.post_id === '2128223592383234203', 'Should have correct post_id');
    assert.ok(parsed.author === 'antinuous_', 'Should have correct author');
    assert.ok(typeof parsed.post_count === 'number' && parsed.post_count > 0, 'Should have post_count');
  } else if (parsed.status === 'unavailable') {
    // This is acceptable - syndication endpoint might be temporarily unavailable
    console.log('Post temporarily unavailable via syndication - acceptable for CI');
  } else {
    assert.fail(`Unexpected status: ${parsed.status}`);
  }
});

test('x_read handles invalid input gracefully', async () => {
  const { spawnSync } = require('node:child_process');
  const path = require('node:path');
  const { fileURLToPath } = require('node:url');
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const scriptPath = path.join(__dirname, '..', 'src', 'web', 'x_read.py');
  
  // Test completely invalid input
  const result = spawnSync('python', [scriptPath, 'not-a-url-or-id'], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
  const output = result.stdout.trim();
  const parsed = JSON.parse(output);
  assert.equal(parsed.status, 'error', 'Should return error for invalid input');
  assert.ok(parsed.error && parsed.error.length > 0, 'Should have error message');
});

test('Ramo Web persists new chats independently and deletes the selected session file', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const { EventEmitter } = require('node:events');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-web-chat-lifecycle-'));
  const sessionsDir = path.join(dataDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });

  class ScratchService extends EventEmitter {
    constructor() { super(); this.current = null; this.opens = []; }
    entries(id) {
      const file = path.join(sessionsDir, `${id}.jsonl`);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : [];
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
        this.opens.push({ id, memoryIsolation: params.memoryIsolation });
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
    const first = await post('/api/chat/new');
    const firstId = first.chat.id;
    assert.equal(first.activeId, firstId);
    assert.equal(service.opens.at(-1).memoryIsolation, false);
    assert.ok(fs.existsSync(path.join(sessionsDir, `${firstId}.jsonl`)));
    const firstAnswer = await post('/api/chat', { text: 'first chat only' });
    assert.equal(firstAnswer.messages[0].text, 'first chat only');
    const filledSearch = await (await fetch(base + '/api/chat/search?q=first')).json();
    assert.ok(filledSearch.ids.length > 0, 'chat appears in lists after its first message');

    const second = await post('/api/chat/new');
    const secondId = second.chat.id;
    assert.notEqual(secondId, firstId);
    assert.equal(second.activeId, secondId);
    assert.equal(service.opens.at(-1).memoryIsolation, false, 'new chats share personal memory by default');
    const secondAnswer = await post('/api/chat', { text: 'second chat only' });
    assert.equal(secondAnswer.messages.length, 1);
    assert.equal(secondAnswer.messages[0].text, 'second chat only');

    const selected = await post('/api/chat/select', { id: firstId });
    assert.equal(selected.activeId, firstId);
    assert.equal(selected.messages[0].text, 'first chat only');
    assert.ok(!selected.messages.some((message) => message.text === 'second chat only'));

    await post('/api/chat/select', { id: secondId });
    const deleted = await post('/api/chat/delete', { id: secondId });
    assert.equal(deleted.activeId, firstId);
    assert.ok(!deleted.chats.some((chat) => chat.id === secondId));
    assert.ok(!fs.existsSync(path.join(sessionsDir, `${secondId}.jsonl`)));
    assert.ok(fs.existsSync(path.join(sessionsDir, `${firstId}.jsonl`)));
    assert.equal(deleted.messages[0].text, 'first chat only');

    // An empty chat that is no longer active is hidden from chat lists
    // (draft semantics), without being deleted: switching back still works.
    const third = await post('/api/chat/new');
    await post('/api/chat/select', { id: firstId });
    const hiddenSearch = await (await fetch(base + '/api/chat/search?q=New')).json();
    assert.ok(!hiddenSearch.ids.includes(third.chat.id), 'non-active empty chat is hidden from chat lists');
    const boot = await (await fetch(base + '/api/bootstrap')).json();
    assert.ok(boot.chats.some((c) => c.id === firstId), 'filled chat stays listed');
    assert.ok(!boot.chats.some((c) => c.id === third.chat.id), 'non-active empty chat is absent from the chat list');

    const discordStatus = await (await fetch(base + '/api/discord')).json();
    assert.equal(typeof discordStatus.configured, 'boolean');
    assert.equal(discordStatus.running, false);
    const discordStart = await post('/api/discord/start');
    if (!discordStatus.configured) assert.equal(discordStart.started, false);
    const discordStopped = await post('/api/discord/stop');
    assert.equal(discordStopped.running, false);
    const presencePost = await post('/api/discord/presence', { source: 'desktop', working: true });
    assert.equal(typeof presencePost.configured, 'boolean');
    assert.equal(presencePost.presenceAccepted, false, 'presence is not accepted while the bot is stopped');
    assert.equal(presencePost.presence.status, 'invisible');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Ramo Web transcript projection preserves thinking, text and tool-call order as parts', () => {
  const messages = visibleMessages({ messages: [
    { role: 'assistant', content: [
      { type: 'thinking', thinking: 'first thought' },
      { type: 'text', text: 'I will look it up.' },
      { type: 'toolCall', id: 'c1', name: 'web_search', arguments: { query: 'ramo' } },
      { type: 'thinking', thinking: 'second thought' },
      { type: 'text', text: 'Found it.' },
    ], timestamp: 2 },
  ] });
  assert.deepEqual(messages[0].parts.map((part) => part.type), ['thinking', 'text', 'toolCall', 'thinking', 'text']);
  assert.equal(messages[0].parts[3].text, 'second thought');
  assert.equal(messages[0].parts[2].call.name, 'web_search');
  assert.equal(messages[0].thinking, 'first thought\nsecond thought');
  assert.equal(messages[0].toolCalls.length, 1);
});
