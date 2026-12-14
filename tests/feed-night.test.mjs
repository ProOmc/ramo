// The nightly feed automation: registration, the seeded daily-window
// trigger (randomized 00:15–02:30, once a day, after midnight), stage order
// (collector fully finishes before the analyst starts), and lock semantics.
// Everything runs on temp dirs with stub stage functions — no model, no
// browser, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createAutomationScheduler, ensureAutomation, listAutomations, nextDailyWindow, loadConfig, saveConfig, configPath } = require('../src/runtime/automations.cjs');
const { FEED_NIGHT_AUTOMATION, runFeedNight, collectPublications, runDailyReport } = require('../src/feed/night.cjs');
const { acquireLock } = require('../src/feed/lock.cjs');

const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-feed-night-'));
const TRIGGER = { type: 'daily-window', windowStart: '00:15', windowEnd: '02:30' };

test('the feed automation registers once and lists with its trigger and action', () => {
  const dataDir = temporary();
  try {
    const first = ensureAutomation(dataDir, FEED_NIGHT_AUTOMATION);
    assert.equal(first.created, true);
    const second = ensureAutomation(dataDir, FEED_NIGHT_AUTOMATION);
    assert.equal(second.created, false, 're-registering upserts instead of duplicating');
    const listed = listAutomations(dataDir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 'feed-nightly');
    assert.deepEqual(listed[0].trigger, TRIGGER);
    assert.equal(listed[0].actionType, 'feed-night');
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('the daily window seeds one start inside 00:15–02:30, stable per day', () => {
  const at = (iso) => new Date(iso).getTime();
  const target = nextDailyWindow(TRIGGER, at('2026-12-10T00:20:00'));
  assert.ok(target > at('2026-12-10T00:20:00'), 'target is in the future');
  const date = new Date(target);
  assert.equal(date.getDate(), 10, 'falls the same day when the seed is still ahead');
  const minutes = date.getHours() * 60 + date.getMinutes();
  assert.ok(minutes >= 15 && minutes <= 150, `start ${minutes} is inside 00:15–02:30`);
  assert.equal(nextDailyWindow(TRIGGER, at('2026-12-10T00:21:00')), target, 'every tick that day agrees on the same start');
  const afterWindow = nextDailyWindow(TRIGGER, at('2026-12-10T03:00:00'));
  assert.equal(new Date(afterWindow).getDate(), 11, 'past the window, the next slot is tomorrow');
});

test('a due feed automation fires the night action once, then settles to tomorrow', async () => {
  const dataDir = temporary();
  const scheduler = createAutomationScheduler({
    dataDir,
    deliverPrompt: async () => { throw new Error('prompt delivery must not be used for feed nights'); },
    deliverFeedNight: async () => {
      calls.push('night');
      return { summary: 'collected 1 link(s) · 0 like(s) · analyst ran: 1 item(s), 0 failed' };
    },
  });
  const calls = [];
  try {
    ensureAutomation(dataDir, FEED_NIGHT_AUTOMATION);
    // Force the slot due: pretend the seeded time already passed today.
    const config = loadConfig(dataDir);
    config.automations[0].runtime = { status: 'active', nextDueAt: Date.now() - 1000, runCount: 0 };
    saveConfig(dataDir, config);
    await scheduler.tickOnce();
    assert.deepEqual(calls, ['night'], 'the due slot fired the feed-night action once');
    await scheduler.tickOnce();
    assert.deepEqual(calls, ['night'], 'no same-day second fire (settled to tomorrow)');
    const listed = scheduler.list();
    assert.equal(listed[0].runtime.runCount, 1);
    const nextDue = new Date(listed[0].runtime.nextDueAt);
    assert.ok(nextDue.getTime() > Date.now(), 'next due is in the future');
    assert.match(String(listed[0].runtime.lastOutput || ''), /collected 1 link/);
  } finally {
    scheduler.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('night stages run collector-then-analyst, and a collector failure still analyzes', async () => {
  const order = [];
  const ok = await runFeedNight({
    collectNight: async () => { order.push('collect'); return { saved: 2, likes: 1, coverageLost: [] }; },
    analyzeRun: async () => { order.push('analyze'); return { status: 'ran', items: 1, failed: [], delivered: true }; },
  });
  assert.deepEqual(order, ['collect', 'analyze']);
  assert.match(ok.summary, /collected 2 link\(s\)/);
  assert.match(ok.summary, /report sent to Discord/);

  const degraded = await runFeedNight({
    collectNight: async () => { throw new Error('browser died'); },
    analyzeRun: async () => ({ status: 'ran', items: 0, failed: [], delivered: false }),
  });
  assert.deepEqual(degraded.coverageLost, ['collector']);
  assert.match(degraded.summary, /X coverage lost: collector/);
});

test('a GPU-busy night defers without touching either stage', async () => {
  const calls = [];
  const result = await runFeedNight({
    gpuBusy: async () => true,
    collectNight: async () => { calls.push('collect'); return { saved: 0, coverageLost: [] }; },
    analyzeRun: async () => { calls.push('analyze'); return { status: 'ran', items: 0, failed: [] }; },
  });
  assert.equal(result.status, 'deferred');
  assert.deepEqual(calls, [], 'neither stage ran');
  assert.match(result.summary, /GPU busy/);
});

test('feed lock: a live holder skips, a dead holder is taken over', () => {
  const root = temporary();
  try {
    const lockFile = path.join(root, '.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const held = acquireLock(lockFile, {});
    assert.equal(held.acquired, false);
    assert.equal(held.reason, 'live');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, at: Date.now() - 100000 }));
    const taken = acquireLock(lockFile, {});
    assert.equal(taken.acquired, true);
    assert.equal(taken.tookOver, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an empty queue searches publisher sources and analyzes new links before completing', async () => {
  const root = temporary();
  try {
    const { readJsonl, storePaths } = require('../src/feed/store.cjs');
    const search = async () => ({sources:[
      {title:'Broken publisher API link',url:'https://api-inference.huggingface.co/blog/not-an-article'},
      {title:'Project index',url:'https://github.com/ggml-org/llama.cpp/releases'},
      {title:'Release',url:'https://github.com/ggml-org/llama.cpp/releases/tag/b1234?tracked=1'},
      {title:'Mirror',url:'https://example.org/releases/tag/b1234'},
    ]});
    const collect = () => collectPublications(root, search);
    let analyses = 0;
    const run = await runDailyReport({
      collect,
      analyze: async () => {
        analyses++;
        const rows = readJsonl(storePaths(root).queue);
        if (!rows.length) return {status:'noop'};
        assert.equal(rows.length, 1);
        assert.equal(rows[0].url, 'https://github.com/ggml-org/llama.cpp/releases/tag/b1234');
        assert.equal(rows[0].liked, false);
        return {status:'ran', report:{messages:['Verified fixture']}};
      },
    });
    assert.equal(analyses, 2);
    assert.equal(run.report.messages[0], 'Verified fixture');
    assert.equal((await collect()).saved, 0);
  } finally {
    fs.rmSync(root, {recursive:true,force:true});
  }
});

test('report runs surface unavailable search or unusable analysis as failures', async () => {
  const missing = await runDailyReport({
    analyze: async () => ({status:'noop'}),
    collect: async () => ({saved:0, failures:['AnySearch is unavailable.']}),
  });
  assert.equal(missing.status, 'error');
  assert.match(missing.reason, /AnySearch is unavailable/);
  const unverified = await runDailyReport({
    analyze: async () => ({status:'ran', failed:[{error:'thread read failed'}]}),
    collect: async () => ({saved:1,failures:[]}),
  });
  assert.equal(unverified.status, 'error');
  assert.match(unverified.reason, /thread read failed/);
});

test('authenticated Feed never analyzes or reports after collection is blocked', async () => {
  const run = await runFeedNight({
    requireCollection:true,
    collectNight:async()=>{throw Error('X requires sign-in')},
    analyzeRun:async()=>assert.fail('Blocked collection must stop the report'),
  });
  assert.equal(run.status,'error');
  assert.match(run.reason,/requires sign-in/);
});


test('saved interests and reviews influence the shortlist while sources still have to qualify', () => {
  const root=temporary();
  try {
    const {savePreferences,readPreferences,personalFit,preferenceQueries}=require('../src/feed/preferences.cjs');
    const {selectReportItems}=require('../src/feed/report.cjs');
    const saved=savePreferences(root,{follow:'3D printing\n3d printing',less:'Cloud APIs'});
    assert.deepEqual(readPreferences(root),saved);
    assert.deepEqual(preferenceQueries(saved),['3d printing latest updates']);
    const now=Date.now();
    const reviewed={reaction:'up',at:new Date(now).toISOString(),claim:'New Prusa firmware adds sensor compensation for multi-material 3D printing'};
    const fit=personalFit(saved,[reviewed],now);
    const preferred={post_id:'one',claim:reviewed.claim,category:'3d-printing',importance:66,verdict:'confirmed',source_url:'https://example.com/prusa'};
    const cloud={post_id:'two',claim:'Cloud APIs add premium reasoning',category:'ai-models',importance:95,verdict:'confirmed',source_url:'https://example.com/api'};
    const rumor={...preferred,post_id:'three',verdict:'unverifiable',source_url:null};
    assert.ok(fit(preferred)>25);
    assert.ok(fit(cloud)<0);
    assert.deepEqual(selectReportItems([preferred,cloud,rumor],{maxItems:1,fit}).map(row=>row.post_id),['one']);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});
