/**
 * Live activity view (web + desktop): while a turn runs, a slim strip shows
 * the current step in plain words plus the active model; expanding reveals
 * recent steps and a compact turn summary (steps taken, elapsed time). It
 * reuses the collapsible-by-default pattern (same remembered preference),
 * hides when idle, reads only turn state that already exists, and never
 * appears on Discord (chat-only there).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel) => fs.readFileSync(path.join(path.resolve('src'), rel), 'utf8');

test('web: activity strip derives plain current step from live segments, folded by default', () => {
  const source = read('web/ui/app.tsx');
  assert.ok(source.includes('function ActivityStrip'));
  assert.ok(source.includes('function toolStepLabel'), 'tool names map to plain-words steps');
  assert.ok(source.includes('Searching the web'));
  assert.ok(source.includes('Thinking…'));
  assert.ok(source.includes('<Collapsible summary={current} className="web-activity">'), 'only the current step is shown before expanding');
  assert.ok(source.includes('web-activity-summary'), 'expanded view carries the turn summary');
  assert.ok(source.includes('elapsed'), 'expanded view shows elapsed time');
});

test('web: strip renders only inside the busy live article (hidden when idle), clock is local-only', () => {
  const source = read('web/ui/app.tsx');
  const busyAt = source.indexOf("busy && (!liveChatId || liveChatId === active?.id)");
  const stripAt = source.indexOf('<ActivityStrip');
  assert.ok(busyAt >= 0 && stripAt > busyAt, 'strip lives inside the busy-gated live message, so idle shows nothing');
  assert.ok(source.includes('setInterval(() => setNowTick(Date.now()), 1000)'), 'elapsed comes from a local 1s clock, no network polling');
  assert.ok(source.includes('setLiveSince(Date.now())'), 'turn clock stamps at agent_start');
});

test('desktop: the current step is visible while live, with diagnostics in the expanded summary', () => {
  const source = read('ui/conversation/ActivityTimeline.tsx');
  assert.ok(source.includes('{live ? currentStep : statusLabel}'));
  assert.ok(source.includes('activeModel'));
  assert.ok(!source.includes('oc-activity-model'));
  assert.ok(source.includes("? 'Thinking…' : stepLabel(lastGroup.step)"), 'current step derives from the newest recorded group');
  assert.ok(source.includes('oc-activity-summary'), 'expanded body opens with the compact turn summary');
  assert.ok(source.includes('elapsed'), 'summary includes elapsed time');
  assert.ok(source.includes('const [expanded, setExpanded] = useState(false)'));
});

test('discord stays chat-only: no activity widget code in the Discord adapter', () => {
  const channel = read('discord/discord-channel.cjs');
  const media = read('discord/discord-media.cjs');
  for (const [name, source] of [['discord-channel.cjs', channel], ['discord-media.cjs', media]]) {
    assert.ok(!source.includes('ActivityStrip'), `${name} has no activity strip`);
    assert.ok(!source.includes('oc-activity'), `${name} has no activity classes`);
    assert.ok(!source.includes('web-activity'), `${name} has no web activity classes`);
  }
});
