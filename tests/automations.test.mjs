import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  parseDuration,
  nextCronSlot,
  followingDue,
  decodeCodeResult,
  runCodeProgram,
  createToolsBridge,
  createAutomationScheduler,
  loadConfig,
  configPath,
} = require('../src/runtime/automations.cjs');

const quietLog = { warn() {}, error() {}, log() {}, info() {} };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-automations-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeConfig(dataDir, automations, enabled = true) {
  fs.mkdirSync(path.join(dataDir, 'automations'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'automations.json'), JSON.stringify({ enabled, automations }, null, 2));
}

function scheduler(dataDir, deliverPrompt) {
  const calls = [];
  const sched = createAutomationScheduler({
    dataDir,
    log: quietLog,
    deliverPrompt: deliverPrompt || (async (input) => { calls.push(input); return { sessionId: 'ses-auto-test' }; }),
  });
  return { sched, calls };
}

test('duration parsing follows OpenCode duration strings', () => {
  assert.equal(parseDuration('90 seconds'), 90000);
  assert.equal(parseDuration('5 minutes'), 300000);
  assert.equal(parseDuration('1 hour'), 3600000);
  assert.equal(parseDuration('1h30m'), 5400000);
  assert.equal(parseDuration('15s'), 15000);
  assert.equal(parseDuration('0 seconds'), null);
  assert.equal(parseDuration('bogus'), null);
  assert.equal(parseDuration(''), null);
});

test('cron slots: weekday schedule, steps, dom/dow OR, leap day', () => {
  const monday = new Date(2026, 9, 26, 8, 0, 0).getTime(); // Mon 2026-10-26 08:00 local
  const next9 = nextCronSlot('0 9 * * 1-5', monday);
  const d = new Date(next9);
  assert.equal(d.getHours(), 9);
  assert.equal(d.getMinutes(), 0);
  assert.equal(d.getDay(), 1);

  const quarter = nextCronSlot('*/15 * * * *', monday);
  assert.equal(new Date(quarter).getMinutes(), 15);

  const fridayEvening = new Date(2026, 9, 30, 10, 0, 0).getTime(); // Fri 2026-10-30 10:00
  const afterWeekend = new Date(nextCronSlot('0 9 * * 1-5', fridayEvening));
  assert.equal(afterWeekend.getDay(), 1); // Monday, weekend skipped

  const leap = nextCronSlot('0 0 29 2 *', monday);
  assert.ok(leap, 'leap-day cron resolves');
  assert.equal(new Date(leap).getFullYear(), 2028);
  assert.equal(new Date(leap).getMonth(), 1);
  assert.equal(new Date(leap).getDate(), 29);

  assert.equal(nextCronSlot('61 * * * *', monday), undefined);
  assert.equal(nextCronSlot('* * * *', monday), undefined);
});

test('every slots keep phase and skip missed slots (OpenCode following())', () => {
  const due = 1_000_000;
  const every = 60_000;
  const now = due + 3.5 * every;
  assert.equal(followingDue({ type: 'every', every: '1 minute' }, due, now), due + 4 * every);
  assert.equal(followingDue({ type: 'at', at: '2026-01-01T00:00' }, due, now), undefined);
});

test('code result contract: nothing, state/done/send, excess keys rejected', () => {
  assert.deepEqual(decodeCodeResult(undefined), {});
  assert.deepEqual(decodeCodeResult(null), {});
  assert.deepEqual(decodeCodeResult({ state: { n: 1 }, done: true }), { state: { n: 1 }, done: true });
  assert.deepEqual(decodeCodeResult({ send: { prompt: 'hello' } }), { send: { prompt: 'hello' } });
  assert.throws(() => decodeCodeResult({ nope: 1 }), /unexpected key/);
  assert.throws(() => decodeCodeResult({ send: { prompt: '   ' } }), /non-empty/);
  assert.throws(() => decodeCodeResult(42), /expected nothing or an object/);
  const circular = {};
  circular.self = circular;
  assert.throws(() => decodeCodeResult({ state: circular }), /not JSON-serializable/);
});

test('script runner: bindings, captured console, no ambient host access', async (t) => {
  const dir = tempDir(t);
  const outcome = await runCodeProgram(`
    console.log('runs=' + runs, 'args=' + JSON.stringify(args));
    if (typeof fetch !== 'undefined') console.log('FETCH LEAK');
    if (typeof process !== 'undefined') console.log('PROCESS LEAK');
    return { state: { seen: runs } };
  `, { cwd: dir, tools: createToolsBridge(dir), input: { state: null, now: 123, runs: 3, args: { a: 1 } } });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.state, { seen: 3 });
  assert.match(outcome.output, /runs=3/);
  assert.doesNotMatch(outcome.output, /LEAK/);
});

test('example disk-space automation: healthy is silent (zero model calls), low space sends one prompt', async (t) => {
  const dataDir = tempDir(t);
  const example = fs.readFileSync(path.join(import.meta.dirname, '../src/runtime/automations/examples/disk-space-check.js'), 'utf8');
  fs.mkdirSync(path.join(dataDir, 'automations'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'automations', 'disk-space-check.js'), example);
  writeConfig(dataDir, [{
    name: 'disk-space-check',
    trigger: { type: 'every', every: '1 hour' },
    action: { type: 'code', script: 'disk-space-check.js', args: { path: os.tmpdir(), minFreeBytes: 0 } },
  }]);
  const { sched, calls } = scheduler(dataDir);
  const id = sched.list()[0].id;

  const healthy = await sched.runNow(id);
  assert.equal(calls.length, 0, 'healthy check must not invoke the model path at all');
  assert.equal(healthy.lastOutcome, 'fired');
  assert.match(healthy.lastOutput, /free \d+ of \d+ bytes/);

  // Same script, impossible threshold: now it must hand Ramo exactly one prompt.
  const configFile = path.join(dataDir, 'automations.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  config.automations[0].action.args.minFreeBytes = Number.MAX_SAFE_INTEGER;
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));

  const low = await sched.runNow(id);
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /low on space/);
  assert.match(calls[0].text, /disk-space-check/);
  assert.equal(low.sessionId, 'ses-auto-test', 'delivery session is kept for reuse');
  assert.match(low.lastOutput, /Prompted ses-auto-test/);
  sched.stop();
});

test('state persists across runs; invalid returns fail without delivery; unknown tools skip', async (t) => {
  const dataDir = tempDir(t);
  writeConfig(dataDir, [
    {
      name: 'counter',
      trigger: { type: 'every', every: '15 seconds' },
      action: { type: 'code', code: `const n = (state?.n || 0) + 1; console.log('run ' + n); return { state: { n } };` },
    },
    {
      name: 'broken',
      trigger: { type: 'every', every: '15 seconds' },
      action: { type: 'code', code: 'return 42;' },
    },
    {
      name: 'needs-missing-tool',
      trigger: { type: 'every', every: '15 seconds' },
      action: { type: 'code', code: 'await tools.nope(); return;' },
    },
  ]);
  const { sched, calls } = scheduler(dataDir);
  const [counter, broken, missing] = sched.list();

  await sched.runNow(counter.id);
  const second = await sched.runNow(counter.id);
  assert.equal(second.state.n, 2);
  assert.equal(second.lastOutput, 'run 2');

  const failed = await sched.runNow(broken.id);
  assert.equal(failed.lastOutcome, 'failed');
  assert.equal(failed.failures, 1);
  assert.match(failed.lastOutput, /expected nothing or an object/);

  const skipped = await sched.runNow(missing.id);
  assert.equal(skipped.lastOutcome, 'skipped');
  assert.match(skipped.lastOutput, /skipped: nope unavailable/);

  assert.equal(calls.length, 0, 'none of these runs may invoke the model');
  sched.stop();
});

test('scheduler ticks due automations once and advances the phase', async (t) => {
  const dataDir = tempDir(t);
  writeConfig(dataDir, [{
    name: 'ticker',
    trigger: { type: 'every', every: '15 seconds' },
    action: { type: 'code', code: `console.log('tick'); return;` },
  }]);
  const { sched, calls } = scheduler(dataDir);
  const start = 1_800_000_000_000;

  await sched.tickOnce(start); // only schedules the first slot
  let [entry] = sched.list();
  assert.equal(entry.runtime.runCount || 0, 0);
  assert.equal(entry.runtime.nextDueAt, start + 15000);

  await sched.tickOnce(start + 16000); // due: runs once
  [entry] = sched.list();
  assert.equal(entry.runtime.runCount, 1);
  assert.equal(entry.runtime.lastOutcome, 'fired', 'within a minute of due is not late');
  assert.ok(entry.runtime.nextDueAt > start + 16000, 'next slot is in the future');
  assert.ok(entry.runtime.nextDueAt <= start + 16000 + 15000, 'missed slots are skipped, not burst');

  await sched.tickOnce(start + 16000); // same instant again: not due, no double run
  [entry] = sched.list();
  assert.equal(entry.runtime.runCount, 1);
  assert.equal(calls.length, 0);
  sched.stop();
});

test('prompt action delivers through the host prompt path', async (t) => {
  const dataDir = tempDir(t);
  writeConfig(dataDir, [{
    name: 'hello',
    trigger: { type: 'every', every: '1 minute' },
    action: { type: 'prompt', prompt: 'Say hello from the automation.' },
  }]);
  const { sched, calls } = scheduler(dataDir);
  const result = await sched.runNow(sched.list()[0].id);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, 'Say hello from the automation.');
  assert.equal(result.lastOutcome, 'fired');
  assert.match(result.lastOutput, /Prompted ses-auto-test/);
  sched.stop();
});

test('corrupt automations.json is quarantined, not silently overwritten', (t) => {
  const dir = tempDir(t);
  const file = configPath(dir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, '{corrupt json');
  const loaded = loadConfig(dir);
  assert.deepEqual(loaded.automations, []);
  assert.equal(fs.existsSync(file), false, 'corrupt file moved aside');
  const quarantined = fs.readdirSync(dir).filter((name) => name.startsWith('automations.json.corrupt-'));
  assert.equal(quarantined.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, quarantined[0]), 'utf8'), '{corrupt json', 'original bytes preserved');
  // A missing file afterwards is a normal empty load, no new quarantine.
  assert.deepEqual(loadConfig(dir).automations, []);
  assert.equal(fs.readdirSync(dir).filter((name) => name.startsWith('automations.json.corrupt-')).length, 1);
});
