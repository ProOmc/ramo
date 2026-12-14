// The Feed section of the activity view: the pure view model the desktop and
// web strips render. No window, no DOM, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { feedLastRun, feedLinks, feedPendingCount, feedReportMessages, feedRunNotice, feedStoreRows, feedStrip } from '../build/feed-activity.js';

const ROOT = 'C:\\Users\\owner\\AppData\\Roaming\\Ramo\\work\\feed';
const snapshot = {
  root: ROOT,
  counts: { queued: 2, analyzed: 1, seen: 2, merged: 1, indexed: 1 },
  queue: [
    { post_id: '1', url: 'https://x.com/a/status/1', author: '@a', found_by: 'trusted', liked: true, collector_note: 'matched watchlist', saved_at: '2026-12-09T10:00:00-08:00' },
    { post_id: '2', url: 'https://x.com/b/status/2', author: '@b', found_by: 'search', liked: false, collector_note: 'same story', saved_at: '2026-12-09T10:01:00-08:00' },
  ],
  items: [{ post_id: '1', url: 'https://x.com/a/status/1', claim: 'A claim', verdict: 'confirmed', source_url: 'https://model.example/card', application: 'Fits 8GB', importance: 72, action: 'try', topic: 'watch: local models' }],
  seen: {
    '1': { status: 'analyzed', date: '2026-12-09', verdict: 'confirmed' },
    '2': { status: 'merged_into', date: '2026-12-09', canonical_post_id: '1' },
  },
  index: { generated_at: '2026-12-09T08:30:00.000Z', items: [{ rank: 1, post_id: '1' }] },
  runs: ['2026-12-09T08:00:00.000Z run 2026-12-09: 1 item(s), 1 merged, 0 failed'],
  report: { date: '2026-12-09', sent_at: '2026-12-09T08:30:00.000Z', messages: ['Ramo Feed · 2026-12-09 · 1 item', '**A claim** - confirmed'], text: 'Ramo Feed · 2026-12-09 · 1 item\n\n**A claim** - confirmed' },
  locked: true,
  lockPid: 123,
};

test('the collapsed strip is always findable and names what is waiting', () => {
  // the owner could not find the generator when an idle feed hid the strip, so
  // the entry point is always there, even with nothing saved yet.
  assert.equal(feedStrip(null), 'Feed · daily report generator');
  assert.equal(feedStrip({ counts: { queued: 0, analyzed: 0 }, runs: [] }), 'Feed · daily report generator');
  assert.equal(feedStrip(snapshot), 'Feed · 2 saved · 1 analyzed · 1 merged · run in progress');
  assert.match(feedStrip({ ...snapshot, locked: false }), /last run 12-09 08:00:00$/);
  // Waiting = saved links with no verdict yet; the strip says so out loud.
  const waiting = { ...snapshot, locked: false, seen: { '1': snapshot.seen['1'] }, counts: { ...snapshot.counts, seen: 1 } };
  assert.equal(feedPendingCount(waiting), 1);
  assert.match(feedStrip(waiting), /1 waiting/);
  assert.equal(feedPendingCount(snapshot), 0, 'analyzed and merged posts are not waiting');
  assert.equal(feedPendingCount(null), 0);
  // Crash-between-writes window: the item landed but seen.json did not —
  // the post is accounted for, exactly as the runner sees it.
  const crashWindow = {
    ...snapshot, counts: { ...snapshot.counts, seen: 1 },
    seen: { '1': snapshot.seen['1'] },
    items: [...snapshot.items, { post_id: '2', url: 'https://x.com/b/status/2' }],
  };
  assert.equal(feedPendingCount(crashWindow), 0, 'an itemized post is not waiting even before seen.json catches up');
  // Duplicate queue rows count once, matching the runner's dedupe.
  const duplicated = {
    ...snapshot, queueTruncated: false,
    queue: [snapshot.queue[0], snapshot.queue[0], snapshot.queue[1]],
    counts: { ...snapshot.counts, queued: 3, seen: 1 }, seen: { '1': snapshot.seen['1'] }, items: [],
  };
  assert.equal(feedPendingCount(duplicated), 1, 'two rows for one waiting post are one waiting post');
});

test('links join the queue with their verdict, merge and store location', () => {
  const links = feedLinks(snapshot);
  assert.equal(links.length, 2);
  assert.equal(links[0].location, 'items.jsonl', 'an analyzed link lives in items.jsonl');
  assert.equal(links[0].verdict, 'confirmed');
  assert.equal(links[0].liked, true);
  assert.equal(links[0].sourceUrl, 'https://model.example/card');
  assert.equal(links[1].location, 'queue.jsonl', 'an unanalyzed link still lives in queue.jsonl');
  assert.equal(links[1].mergedInto, '1');
  assert.equal(links[1].verdict, '');
});

test('the store rows name every file and where it lives', () => {
  const rows = feedStoreRows(snapshot, snapshot.root);
  assert.equal(rows.length, 6);
  assert.ok(rows.every((row) => row.path.startsWith(snapshot.root)));
  assert.equal(rows.find((row) => row.file === 'queue.jsonl').count, '2 saved link(s)');
  assert.equal(rows.find((row) => row.file === 'items.jsonl').count, '1 analyzed item(s)');
  assert.match(rows.find((row) => row.file === 'seen.json').count, /2 post id\(s\), 1 merged/);
  assert.match(rows.find((row) => row.file === 'reports/').count, /2026-12-09/);
});

test('the overnight record shows the last run and the report exactly as sent', () => {
  assert.deepEqual(feedLastRun(snapshot), { date: '2026-12-09', time: '08:00:00', line: 'run 2026-12-09: 1 item(s), 1 merged, 0 failed' });
  assert.equal(feedLastRun({ runs: [] }), null);
  assert.deepEqual(feedReportMessages(snapshot), snapshot.report.messages);
  assert.deepEqual(feedReportMessages({ report: { text: 'one message' } }), ['one message']);
});

test('run outcomes read as one honest line', () => {
  assert.equal(feedRunNotice(null), '');
  assert.equal(feedRunNotice({ status: 'noop', reason: 'No saved links are waiting.' }), 'No saved links are waiting.');
  assert.equal(feedRunNotice({ status: 'running' }), 'A feed run is already in progress.');
  assert.equal(
    feedRunNotice({ status: 'ran', date: '2026-12-09', items: 2, merged: 1, failed: [{ post_id: '3', error: 'x' }], delivered: true, model: 'Smart', report: { date: '2026-12-09', messages: ['x'] } }),
    'Daily report 2026-12-09 · 2 item(s) · 1 merged · 1 failed · sent to Discord · Smart',
  );
  // All-failed runs write no report: the notice must say failure, not "quiet day".
  assert.match(
    feedRunNotice({ status: 'ran', items: 0, merged: 0, failed: [{ post_id: '9', error: 'model down' }], report: null }),
    /Run failed: all 1 waiting/,
  );
  assert.equal(feedRunNotice({ status: 'skipped' }), 'Another run holds the feed store right now — try again in a moment.');
});
