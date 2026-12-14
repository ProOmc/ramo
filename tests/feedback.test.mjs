import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  appendDiscordMessageMappings, reportMetaForEntry, planFeedbackRecords,
  latestFeedbackByPost, summarizeFeedback, ingestFeedFeedback,
} = require('../src/feed/feedback.cjs');
const { storePaths, readJsonl } = require('../src/feed/store.cjs');
const { SEED_WATCHLIST } = require('../src/feed/watchlist.cjs');

const tmpRoot = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-feedback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const ROW = { at: '2026-12-11T10:00:00Z', session_key: 'dm:owner', message_id: 'm1', post_id: '111', date: '2026-12-11', topic: 'local models', model_family: 'qwen', claim: 'Qwen4 quant beats the bar' };

test('message mappings append one row per sent chunk and read back', (t) => {
  const root = tmpRoot(t);
  const file = storePaths(root).discordMessages;
  const rows = appendDiscordMessageMappings(file, 'dm:owner', { post_id: '111', date: '2026-12-11', topic: 'local', model_family: 'qwen', claim: 'A claim' }, [{ id: 'm1' }, { id: 'm2' }, {}]);
  assert.equal(rows.length, 2);
  const read = readJsonl(file);
  assert.deepEqual(read.map((r) => r.message_id), ['m1', 'm2']);
  assert.equal(read[0].post_id, '111');
});

test('reportMetaForEntry maps header and items, with post-url fallback', () => {
  const summary = { date: '2026-12-12', report: { items: [{ post_id: '111', topic: 'local', claim: 'Claim one' }] } };
  assert.deepEqual(reportMetaForEntry(summary, 0, 'Ramo Feed · 2026-12-12 · 1 item'), { header: true, date: '2026-12-12' });
  const item = reportMetaForEntry(summary, 1, '**Claim one** ... Post: https://x.com/a/status/111');
  assert.equal(item.post_id, '111');
  assert.equal(item.claim, 'Claim one');
  const fallback = reportMetaForEntry({ date: '2026-12-12', report: {} }, 1, 'text https://x.com/a/status/222 more');
  assert.equal(fallback.post_id, '222');
});

test('ingest planning: the owner-only, dedupe on re-read, changed and removed reactions append', () => {
  const now = new Date('2026-12-12T10:00:00Z');
  const reactions = { m1: { up: ['owner', 'someone-else'], down: [] } };
  const planned = planFeedbackRecords({ existing: [], messages: [ROW], reactionsByMessageId: reactions, ownerUserId: 'owner', now });
  assert.equal(planned.length, 1);
  assert.equal(planned[0].reaction, 'up');
  assert.equal(planned[0].post_id, '111');

  const again = planFeedbackRecords({ existing: planned, messages: [ROW], reactionsByMessageId: reactions, ownerUserId: 'owner', now });
  assert.equal(again.length, 0, 'unchanged reaction is not re-appended');

  const changed = planFeedbackRecords({ existing: planned, messages: [ROW], reactionsByMessageId: { m1: { up: [], down: ['owner'] } }, ownerUserId: 'owner', now });
  assert.equal(changed.length, 1);
  assert.equal(changed[0].reaction, 'down');

  const removed = planFeedbackRecords({ existing: changed.length ? [...planned, ...changed] : planned, messages: [ROW], reactionsByMessageId: { m1: { up: [], down: [] } }, ownerUserId: 'owner', now });
  assert.equal(removed.length, 1);
  assert.equal(removed[0].reaction, null);

  const notowner = planFeedbackRecords({ existing: [], messages: [ROW], reactionsByMessageId: { m1: { up: ['someone-else'], down: [] } }, ownerUserId: 'owner', now });
  assert.equal(notowner[0].reaction, null, 'other people\'s reactions alone produce a neutral observation');
});

test('summary uses latest stance per post, respects the window, and ignores removed reactions', () => {
  const now = Date.parse('2026-12-12T10:00:00Z');
  const records = [
    { at: '2026-12-11T10:00:00Z', message_id: 'm1', post_id: '111', reaction: 'down', topic: 'local', model_family: 'qwen', claim: 'Old stance' },
    { at: '2026-12-12T09:00:00Z', message_id: 'm1', post_id: '111', reaction: 'up', topic: 'local', model_family: 'qwen', claim: 'Changed mind' },
    { at: '2026-10-01T09:00:00Z', message_id: 'm2', post_id: '222', reaction: 'down', topic: 'baking', model_family: 'other', claim: 'Too old' },
    { at: '2026-12-12T08:00:00Z', message_id: 'm3', post_id: '333', reaction: 'down', topic: 'books', model_family: 'other', claim: 'Removed later' },
    { at: '2026-12-12T09:30:00Z', message_id: 'm3', post_id: '333', reaction: null, topic: 'books', model_family: 'other', claim: 'Removed later' },
  ];
  const summary = summarizeFeedback(records, { now, days: 21 });
  assert.match(summary, /👍 relevant.*Changed mind/);
  assert.doesNotMatch(summary, /Old stance/);
  assert.doesNotMatch(summary, /Too old/);
  assert.doesNotMatch(summary, /Removed later/);
  assert.equal(latestFeedbackByPost(records).get('111').reaction, 'up');
  assert.equal(summarizeFeedback([], { now }), '');
});

test('ingestFeedFeedback end to end: appends once, second run appends nothing', async (t) => {
  const root = tmpRoot(t);
  const paths = storePaths(root);
  appendDiscordMessageMappings(paths.discordMessages, 'dm:owner', { post_id: '111', date: '2026-12-11', topic: 'local', model_family: 'qwen', claim: 'A claim' }, [{ id: 'm1' }]);
  const fetchReactions = async () => ({ up: ['owner'], down: [] });
  const now = new Date('2026-12-12T10:00:00Z');
  const first = await ingestFeedFeedback({ root, fetchReactions, ownerUserId: 'owner', now });
  assert.equal(first.appended, 1);
  assert.equal(first.checked, 1);
  const second = await ingestFeedFeedback({ root, fetchReactions, ownerUserId: 'owner', now });
  assert.equal(second.appended, 0, 'repeated read dedupes');
  const records = readJsonl(paths.feedback);
  assert.equal(records.length, 1);
  assert.equal(records[0].reaction, 'up');
});

test('seed watchlist carries the owner\'s notes and preserves the original bar', () => {
  assert.match(SEED_WATCHLIST, /4B-class model for fast work, a 9B-class model for heavy work, and a 35B-class MoE/);
  assert.match(SEED_WATCHLIST, /## the owner’s notes/);
  assert.match(SEED_WATCHLIST, /More topic and model diversity/);
  assert.match(SEED_WATCHLIST, /Non-AI items are welcome/);
  assert.match(SEED_WATCHLIST, /3D printing, baking\/sweets, books/);
  assert.match(SEED_WATCHLIST, /Avoid known poor fits: drones/);
  assert.match(SEED_WATCHLIST, /## trusted_sources/);
});

test('an app review overrides older Discord feedback and carries the note into the next prompt', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'ramo-app-review-'));
  const {ensureStore,appendJsonl}=require('../src/feed/store.cjs');
  const {rateReportItem,readFeedbackRecords}=require('../src/feed/feedback.cjs');
  try {
    const paths=ensureStore(root);
    appendJsonl(paths.reported,{post_id:'123',date:'2026-12-13',claim:'New driver',category:'hardware'});
    appendJsonl(paths.feedback,{post_id:'123',message_id:'discord-id',at:new Date().toISOString(),reaction:'up'});
    assert.throws(()=>rateReportItem(root,'other','up'),/saved report/);
    rateReportItem(root,'123','down','Prefer tests on consumer GPUs.');
    const summary=summarizeFeedback(readFeedbackRecords(root));
    assert.match(summary,/less like this/);
    assert.match(summary,/consumer GPUs/);
    rateReportItem(root,'123',null);
    assert.equal(summarizeFeedback(readFeedbackRecords(root)),'');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});
