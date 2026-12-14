import test from 'node:test';
import assert from 'node:assert/strict';
import { toWireMessages } from '../build/kernel-wire.js';

const sys = { role: 'system', content: 'sys', timestamp: 0 };
const user = (t) => ({ role: 'user', content: t, timestamp: 0 });
const asst = (text, thinking, sig = 'reasoning_content') => ({
  role: 'assistant', timestamp: 0, content: [
    ...(thinking ? [{ type: 'thinking', thinking, thinkingSignature: sig }] : []),
    { type: 'text', text },
  ],
});
const tool = (id, name, text) => ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError: false, timestamp: 0 });

function reasoningOf(msg) { return msg.reasoning_content ?? msg.reasoning ?? msg.reasoning_text; }

// ------------------------------------------------------------ item 2: strip reasoning across user-turn boundaries

test('reasoning kept inside the active multi-step tool loop (index > lastUserIdx)', () => {
  const msgs = [sys, user('q'), asst('working', 'think-1'), tool('t1', 'read', 'data'), asst('answer', 'think-2')];
  const wire = toWireMessages(msgs);
  const assistants = wire.filter((m) => m.role === 'assistant');
  // lastUserIdx = 1; assistants at 2 and 4 are inside active loop
  assert.equal(reasoningOf(assistants[0]), 'think-1');
  assert.equal(reasoningOf(assistants[1]), 'think-2');
});

test('reasoning stripped from completed prior user turns (index < lastUserIdx)', () => {
  const msgs = [
    sys, user('q1'), asst('a1', 'old-think'), tool('t', 'read', 'x'),
    user('q2'), asst('a2', 'new-think'),
  ];
  const wire = toWireMessages(msgs);
  const assistants = wire.filter((m) => m.role === 'assistant');
  assert.equal(reasoningOf(assistants[0]), undefined, 'prior turn reasoning omitted');
  assert.equal(reasoningOf(assistants[1]), 'new-think', 'active loop reasoning kept');
  // transcript itself lossless:
  assert.equal(msgs[2].content.find((b) => b.type === 'thinking').thinking, 'old-think');
});

test('empty / whitespace-only thinking omitted entirely', () => {
  const msgs = [sys, user('q'), asst('answer', '   \n\t  '), asst('x', '')];
  const wire = toWireMessages(msgs);
  for (const a of wire.filter((m) => m.role === 'assistant')) {
    assert.ok(!('reasoning_content' in a) && !('reasoning' in a) && !('reasoning_text' in a), JSON.stringify(a));
  }
});

test('empty thinking omitted, no empty-string serialization', () => {
  const msgs = [sys, user('q'), { role: 'assistant', timestamp: 0, content: [{ type: 'thinking', thinking: '', thinkingSignature: 'reasoning_content' }, { type: 'text', text: 'hi' }] }];
  const a = toWireMessages(msgs).find((m) => m.role === 'assistant');
  assert.ok(!('reasoning_content' in a));
});

test('tool results from completed prior turns are stubbed on the wire; active-turn results stay verbatim', () => {
  const msgs = [
    sys, user('first question'),
    asst('working', null), tool('t1', 'web_search', 'x'.repeat(5000)),
    asst('first answer', null),
    user('follow-up question'),
    asst('again', null), tool('t2', 'read', 'y'.repeat(5000)),
  ];
  const wire = toWireMessages(msgs, 131072); // far below any size threshold
  const tools = wire.filter((m) => m.role === 'tool');
  assert.equal(tools.length, 2);
  assert.match(String(tools[0].content), /\[Old tool output cleared to save context space\]/);
  assert.equal(String(tools[1].content), 'y'.repeat(5000), 'active-turn result verbatim');
  // transcript itself lossless:
  assert.equal(msgs[3].content[0].text.length, 5000);
});

test('short prior-turn tool results are kept verbatim', () => {
  const msgs = [sys, user('q1'), asst('a', null), tool('t', 'ls', 'short listing'), user('q2'), asst('b', null)];
  const wire = toWireMessages(msgs, 131072);
  const tools = wire.filter((m) => m.role === 'tool');
  assert.equal(String(tools[0].content), 'short listing');
});

// ------------------------------------------------------------ item 3b: rolling observation masking

function bigTool(id, name, n) { return tool(id, name, 'x'.repeat(n)); }

test('no masking below 70% of n_ctx', () => {
  const msgs = [sys, user('q'), ...[1, 2, 3, 4, 5].map((i) => bigTool('t' + i, 'read', 50)), asst('done', null)];
  const wire = toWireMessages(msgs, 100000); // est tokens tiny vs n_ctx
  const tools = wire.filter((m) => m.role === 'tool');
  assert.ok(tools.every((t) => !String(t.content).includes('Observation masked')));
});

test('masking at/above 70% of n_ctx masks tool results older than most recent 3', () => {
  // 5 tool results, each ~4000 chars (~1000 tokens); total > 70% of n_ctx=4000
  const msgs = [sys, user('q'), ...[1, 2, 3, 4, 5].map((i) => bigTool('t' + i, 'web_read', 4000)), asst('done', null)];
  const wire = toWireMessages(msgs, 4000);
  const tools = wire.filter((m) => m.role === 'tool');
  assert.equal(tools.length, 5);
  // protected head + pruned middle + last 3 unmasked
  assert.ok(String(tools[0].content).startsWith('[Observation masked:'), tools[0].content.slice(0, 40));
  assert.ok(String(tools[1].content).startsWith('[Old tool output cleared to save context space'));
  assert.ok(!String(tools[2].content).includes('Old tool output cleared'));
  assert.ok(!String(tools[3].content).includes('Old tool output cleared'));
  assert.ok(!String(tools[4].content).includes('Old tool output cleared'));
  // pruned placeholder
  assert.match(String(tools[1].content), /\[Old tool output cleared to save context space\]/);
});

test('masking keeps most recent K=3 tool results unmasked', () => {
  const msgs = [sys, user('q'), ...[1, 2, 3, 4].map((i) => bigTool('t' + i, 'read', 8000)), asst('d', null)];
  const wire = toWireMessages(msgs, 4000);
  const tools = wire.filter((m) => m.role === 'tool');
  assert.equal(tools.length, 4);
  assert.ok(String(tools[0].content).startsWith('[Observation masked:'));
  assert.ok(!String(tools[1].content).includes('Observation masked'));
  assert.ok(!String(tools[2].content).includes('Observation masked'));
  assert.ok(!String(tools[3].content).includes('Observation masked'));
  // lossless transcript:
  assert.equal(msgs[2].content[0].text.length, 8000);
});

test('non-tool messages never masked', () => {
  const msgs = [sys, user('q'.repeat(20000)), bigTool('t', 'read', 8000), asst('d', null)];
  const wire = toWireMessages(msgs, 4000);
  assert.ok(!wire.filter((m) => m.role !== 'tool').some((m) => String(m.content).includes('Observation masked')));
});
