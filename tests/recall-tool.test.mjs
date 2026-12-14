/**
 * `recall_tool_output`: past tool outputs are stubbed on the wire for
 * completed turns, but remain recallable by id or keyword from the
 * lossless transcript — exact facts without re-running the tool.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createRecallToolOutputCapability, RECALL_CAP_CHARS } = require('../build/recall-tool.js');
const { toWireMessages, buildToolOutputIndex } = require('../build/kernel-wire.js');
const { WorkService } = require('../app/work/service.cjs');

const sys = { role: 'system', content: 'sys', timestamp: 0 };
const user = (t) => ({ role: 'user', content: t, timestamp: 0 });
const asst = (text) => ({ role: 'assistant', timestamp: 0, content: [{ type: 'text', text }] });
const tool = (id, name, text, timestamp = 1000) => ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError: false, timestamp });

const SEARCH_A = JSON.stringify({ status: 'ok', query: 'Pew Research Center public attitudes artificial intelligence survey', results: [{ title: 'Public awareness of AI', url: 'https://example.org/pew', snippet: 'padding '.repeat(150) }] });
const SEARCH_B = JSON.stringify({ status: 'ok', query: 'Ecklund religion attitudes biotechnology survey', results: [{ title: 'Religion and science attitudes', url: 'https://example.org/ecklund', snippet: 'padding '.repeat(150) }] });
const FILE_TEXT = 'Alpha findings line one\nZEBRA_MARKER_42 the exact passage the owner needs\n' + 'filler line of ordinary findings text\n'.repeat(12) + 'Omega closing line\n';

function transcript() {
  return [
    sys,
    user('first question'),
    asst('working'),
    tool('call-a', 'web_search', SEARCH_A, 1000),
    tool('call-b', 'web_search', SEARCH_B, 2000),
    asst('first answer'),
    user('follow-up'),
    asst('again'),
    tool('call-c', 'read', FILE_TEXT, 3000),
  ];
}

function recallFor(messages) {
  return createRecallToolOutputCapability({ getMessages: () => messages });
}

test('recall by id returns the exact stored output', async () => {
  const cap = recallFor(transcript());
  const index = buildToolOutputIndex(transcript());
  const target = index.find((e) => e.toolName === 'web_search' && e.text.includes('Ecklund'));
  const result = await cap.execute('r1', { id: target.id });
  assert.equal(result.isError, undefined);
  assert.ok(result.content[0].text.includes('Ecklund religion attitudes'));
  assert.ok(result.content[0].text.includes('https://example.org/ecklund'));
  assert.equal(result.details.id, target.id);
  assert.equal(result.details.truncated, false);
});

test('recall by keyword finds the right output among several', async () => {
  const cap = recallFor(transcript());
  const result = await cap.execute('r2', { query: 'Ecklund religion biotechnology' });
  assert.equal(result.isError, undefined);
  assert.ok(result.content[0].text.includes('Ecklund'));
  const ecklund = buildToolOutputIndex(transcript()).find((e) => e.text.includes('Ecklund'));
  assert.equal(result.details.id, ecklund.id);
  const zebra = await cap.execute('r3', { query: 'ZEBRA_MARKER_42' });
  assert.ok(zebra.content[0].text.includes('ZEBRA_MARKER_42 the exact passage'));
});

test('recall truncation caps at the limit, notes it, and pages with offset', async () => {
  const big = 'x'.repeat(3000) + 'MIDDLE_MARKER' + 'y'.repeat(3000);
  const messages = [sys, user('q'), asst('a'), tool('big', 'read', big, 5000)];
  const cap = recallFor(messages);
  const index = buildToolOutputIndex(messages);
  const first = await cap.execute('r4', { id: index[0].id });
  assert.equal(first.details.truncated, true);
  assert.equal(first.details.returnedChars, RECALL_CAP_CHARS);
  assert.ok(first.content[0].text.includes('offset 4000'));
  const second = await cap.execute('r5', { id: index[0].id, offset: RECALL_CAP_CHARS });
  assert.ok(second.content[0].text.includes('y'.repeat(100)));
  assert.equal(second.details.truncated, false);
});

test('recall misses are honest errors; no-args lists recent outputs', async () => {
  const cap = recallFor(transcript());
  const miss = await cap.execute('r6', { id: 'out_doesnotexist' });
  assert.equal(miss.isError, true);
  const noMatch = await cap.execute('r7', { query: 'nonexistenttopiczzz' });
  assert.equal(noMatch.isError, true);
  const listed = await cap.execute('r8', {});
  assert.equal(listed.isError, undefined);
  assert.ok(listed.content[0].text.includes('web_search'));
  assert.ok(listed.content[0].text.includes('out_'));
});

test('recall never mutates the transcript', async () => {
  const messages = transcript();
  const before = JSON.stringify(messages);
  const cap = recallFor(messages);
  const index = buildToolOutputIndex(messages);
  await cap.execute('r9', { id: index[0].id });
  await cap.execute('r10', { query: 'Pew' });
  await cap.execute('r11', {});
  assert.equal(JSON.stringify(messages), before);
});

test('wire stubs carry tool name, gist, id and the recall hint; ids match the index', () => {
  const msgs = transcript();
  const wire = toWireMessages(msgs, 131072);
  const tools = wire.filter((m) => m.role === 'tool');
  const stubbed = tools[0];
  assert.ok(String(stubbed.content).startsWith('[Old tool output cleared to save context space]'));
  assert.ok(String(stubbed.content).includes('web_search'));
  assert.ok(String(stubbed.content).includes('Pew Research'));
  assert.ok(String(stubbed.content).includes('recall_tool_output'));
  const idFromStub = /\(id: (out_[0-9a-f]+)\)/.exec(String(stubbed.content))?.[1];
  assert.ok(idFromStub, 'stub carries an output id');
  const index = buildToolOutputIndex(msgs);
  assert.ok(index.some((e) => e.id === idFromStub), 'stub id resolves in the recall index');
  // current-turn result stays verbatim:
  const active = tools.at(-1);
  assert.equal(String(active.content), FILE_TEXT);
});

test('end to end through the shipped worker: turn two recalls turn one read output', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-recall-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'papers.txt'), FILE_TEXT, 'utf8');
  const model = { id: 'fixture', model: 'fixture', label: 'Protocol fixture', context: 16384 };
  const bodies = [];
  const answer = (onChunk, text) => onChunk({ choices: [{ delta: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 } });
  const toolCall = (onChunk, name, args) => onChunk({ choices: [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] });
  const chat = async (_model, body, { onChunk }) => {
    bodies.push(body);
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    const userCount = body.messages.filter((m) => m.role === 'user').length;
    // State-based script:
    if (toolMsgs.some((m) => m.name === 'recall_tool_output')) {
      const lastTool = String(toolMsgs.at(-1)?.content || '');
      if (lastTool.startsWith('Full schema for')) toolCall(onChunk, 'recall_tool_output', { query: 'ZEBRA_MARKER_42' });
      else answer(onChunk, `Recalled: ${lastTool.slice(0, 200)}`);
    } else if (userCount >= 2) {
      toolCall(onChunk, 'recall_tool_output', { query: 'ZEBRA_MARKER_42' });
    } else if (toolMsgs.length === 0) {
      toolCall(onChunk, 'read', { path: 'papers.txt' });
    } else {
      answer(onChunk, 'Read done.');
    }
  };
  const service = new WorkService({ appDir: path.resolve('app'), dataDir: path.join(tmp, 'data'), models: async () => [model], chat, hostTool: async () => ({ ok: true }) });
  t.after(async () => { await service.close(); });
  service.on('event', (event) => {
    if (event.type === 'ui_request') void service.request('uiResponse', { id: event.id, value: true });
  });
  await service.request('open', { cwd, trusted: true, permission: 'ask', mode: 'assistant', model: 'fixture', key: 'main' });
  await service.request('prompt', { text: 'Read papers.txt', model: 'fixture' });
  const state = await service.request('prompt', { text: 'What was the exact zebra passage from that read? Recall it, do not re-read the file.', model: 'fixture' });
  const last = state.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.equal(last?.stopReason, 'stop', `turn failed: ${last?.errorMessage || 'no answer'}`);
  assert.ok(JSON.stringify(last).includes('ZEBRA_MARKER_42'), 'final answer quotes the recalled passage');
  // A turn-two request carried a descriptive stub, not the raw read output:
  const sawStub = bodies.some((body) => (body.messages || []).some((m) => m.role === 'tool' && String(m.content).includes('Old tool output cleared') && String(m.content).includes('recall_tool_output')));
  assert.ok(sawStub, 'prior read result was stubbed with a recall hint');
});
