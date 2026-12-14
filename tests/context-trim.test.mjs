/**
 * Semi-compaction the model drives: trim_context calls in the transcript make
 * the wire projection stub dropped tool results and protect kept ones, on
 * every request, without deleting anything from the session.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { toWireMessages, modelTrimChoices } = require('../build/kernel-wire.js');
const { createContextTrimCapability } = require('../build/context-trim.js');

const user = (text = 'go', at = 0) => ({ role: 'user', content: text, timestamp: at });
const result = (callId, text, at = 1) => ({ role: 'toolResult', toolCallId: callId, toolName: 'web_search', content: [{ type: 'text', text }], timestamp: at });
const trimCall = (args, at = 2) => ({ role: 'assistant', content: [{ type: 'toolCall', id: 'call_trim_' + at, name: 'trim_context', arguments: args }], timestamp: at });

test('a dropped result is stubbed even under the masking threshold; kept ones survive', () => {
  const messages = [
    user('research', 0),
    result('call_a', 'A'.repeat(800), 1),
    result('call_b', 'B'.repeat(800), 2),
    trimCall({ drop: ['call_a'], keep: ['call_b'] }, 3),
  ];
  assert.deepEqual([...modelTrimChoices(messages).drop], ['call_a']);
  assert.deepEqual([...modelTrimChoices(messages).keep], ['call_b']);
  const wire = toWireMessages(messages, 131072);
  const toolA = wire.find((m) => m.role === 'tool' && m.tool_call_id === 'call_a');
  const toolB = wire.find((m) => m.role === 'tool' && m.tool_call_id === 'call_b');
  assert.ok(String(toolA.content).startsWith('[Old tool output cleared to save context space]'), 'dropped result is a descriptive stub');
  assert.ok(String(toolA.content).includes('recall_tool_output'), 'the stub says how to get it back');
  assert.equal(String(toolB.content), 'B'.repeat(800), 'kept result stays verbatim');
});

test('a kept result is protected from the automatic prune when context is tight', () => {
  const messages = [user('go', 0)];
  for (let i = 0; i < 8; i++) messages.push(result('call_' + i, String(i).repeat(1200), i + 1));
  messages.push(trimCall({ keep: ['call_1'] }, 20));
  const wire = toWireMessages(messages, 2000); // tiny window: the threshold passes
  const kept = wire.find((m) => m.role === 'tool' && m.tool_call_id === 'call_1');
  assert.equal(String(kept.content), '1'.repeat(1200), 'kept result is not masked');
  const automatic = wire.find((m) => m.role === 'tool' && m.tool_call_id === 'call_2');
  assert.ok(!String(automatic.content).startsWith('2'.repeat(100)), 'an unkept old result is trimmed/masked');
});

test('trim_context reports what it matched and never mutates the transcript', async () => {
  const messages = [user('go', 0), result('call_a', 'A'.repeat(400), 1), result('call_b', 'B'.repeat(400), 2)];
  const before = JSON.stringify(messages);
  const cap = createContextTrimCapability({ getMessages: () => messages });
  assert.equal(cap.name, 'trim_context');
  assert.equal(cap.readOnly, true);
  const out = await cap.execute('t1', { drop: ['call_a', 'call_missing'], keep: ['call_b'] });
  assert.equal(out.isError, undefined);
  assert.match(out.content[0].text, /Dropping 1 of 2/);
  assert.match(out.content[0].text, /Protecting 1 of 1/);
  assert.match(out.content[0].text, /Not found: call_missing/);
  assert.equal(JSON.stringify(messages), before, 'the transcript is untouched');
  const empty = await cap.execute('t2', {});
  assert.equal(empty.isError, true);
});
