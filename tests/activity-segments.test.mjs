import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createActivity, recordActivity, finishActivity } = require('../src/compat/ramo-harness-core.js');

test('thinking chunks segmented at tool boundaries stay interleaved with steps', () => {
  const run = createActivity(0, 1000);
  const sess = 'session-1';
  recordActivity(run, { type: 'model_thinking_chunk', call_id: `${sess}#0`, text: 'first thought ', at: 1100 });
  recordActivity(run, { type: 'model_thinking_chunk', call_id: `${sess}#0`, text: 'continues', at: 1200 });
  recordActivity(run, { type: 'activity', kind: 'search', message: 'Searched — newest agent', at: 2000 });
  recordActivity(run, { type: 'model_thinking_chunk', call_id: `${sess}#1`, text: 'after the search', at: 3000 });
  finishActivity(run, 'complete', 4000);

  assert.equal(run.calls.length, 2, 'each tool boundary starts a new thinking segment');
  assert.equal(run.calls[0].thinking, 'first thought continues');
  assert.equal(run.calls[1].thinking, 'after the search');

  // The timeline sorts calls and steps by timestamp: reasoning must land
  // after the step it followed, not at the top of the turn.
  const groups = [
    ...run.calls.map((call, i) => ({ at: call.at, index: i, kind: 'reason' })),
    ...run.steps.map((step, i) => ({ at: step.at, index: 1000 + i, kind: 'step' })),
  ].sort((a, b) => a.at - b.at || a.index - b.index);
  assert.deepEqual(groups.map((g) => g.kind), ['reason', 'step', 'reason']);
});
