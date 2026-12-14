// The Analyst stage, driven against a real temp store: prompts, strict output
// parsing, items/seen/index writes, merges, the Discord report and crash
// safety. The model is a stub and the thread reader is a fixture - no GPU, no
// model load, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ensureStore, storePaths, readJsonl, readSeen } = require('../src/feed/store.cjs');
const { validateItem, validateSeen, validateFeedIndex } = require('../src/feed/validate.cjs');
const { buildAnalystSystem, buildAnalystTask, parseAnalystOutput } = require('../src/feed/analyst.cjs');
const { buildIndex } = require('../src/feed/results.cjs');
const { buildReport, assembleComposedReport, parseReportOutput } = require('../src/feed/report.cjs');
const { runAnalyst } = require('../src/feed/run-analyst.cjs');

const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-feed-analyst-'));
const post = (id, extra = {}) => ({
  post_id: id, url: `https://x.com/example/status/${id}`, author: '@example',
  found_by: 'trusted', query: null, liked: false,
  saved_at: '2026-12-09T10:00:00.000Z', collector_note: 'matched: local models', ...extra,
});
const queue = (root, record) => fs.appendFileSync(storePaths(root).queue, `${JSON.stringify(record)}\n`);
const answer = (record) => `Checked the primary source.\n\n\`\`\`feed\n${JSON.stringify(record)}\n\`\`\``;
const good = (id, extra = {}) => ({
  post_id: id, merged_into: null, claim: 'A 4B model runs on an 8GB laptop GPU.',
  verdict: 'confirmed', source_url: 'https://huggingface.co/example/model',
  application: 'Fits 8GB at Q4; beats the 4B bar.', importance: 70,
  action: 'try', topic: 'watch: local models', ...extra,
});
/** A stored item: the analyst object without the merge marker, with identity. */
const full = (id, extra = {}) => {
  const { merged_into, ...item } = good(id, extra);
  return { url: `https://x.com/example/status/${id}`, date: '2026-12-09', ...item };
};

test('the analyst brief carries the watchlist, memory and thread', () => {
  const system = buildAnalystSystem({ watchlist: '## Watch\n- local models', memory: '# MEMORY.md\n- the owner uses Windows' });
  assert.match(system, /never evidence/);
  assert.match(system, /local models/);
  assert.match(system, /the owner uses Windows/);
  assert.match(system, /read-only/);
  const task = buildAnalystTask(post('1'), 'Thread body here');
  assert.match(task, /https:\/\/x\.com\/example\/status\/1/);
  assert.match(task, /Thread body here/);
});

test('the analyst output is one feed block of JSON lines', () => {
  const parsed = parseAnalystOutput(answer(good('1')));
  assert.deepEqual(parsed.records.map((record) => record.post_id), ['1']);
  assert.equal(parsed.error, null);
  // Prose outside the block is ignored; the last feed block wins.
  const two = parseAnalystOutput(`first\n\`\`\`feed\n${JSON.stringify(good('a'))}\n\`\`\`\nsecond\n\`\`\`feed\n${JSON.stringify(good('b'))}\n\`\`\``);
  assert.deepEqual(two.records.map((record) => record.post_id), ['b']);
  // A missing block and a broken line are errors, never a silent empty success.
  assert.match(parseAnalystOutput('just prose').error, /no .*feed block/);
  const broken = parseAnalystOutput('```feed\n{"post_id":"1"}\nnot json\n```');
  assert.equal(broken.errors.length, 1);
  // Bare JSON verdict lines (model skipped the fence) are salvaged, not lost.
  const bare = parseAnalystOutput(`Here is my verdict:\n${JSON.stringify(good('9'))}\nDone.`);
  assert.equal(bare.error, null);
  assert.deepEqual(bare.records.map((record) => record.post_id), ['9']);
});

test('two posts citing the identical primary source merge instead of double-reporting', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    queue(root, post('2'));
    const analyze = async ({ record }) => answer(good(record.post_id));
    const summary = await runAnalyst({ root, analyze, readThread: async () => ({ status: 'ok', text: 'thread' }), today: '2026-12-09' });
    assert.equal(summary.items.length, 1, 'one item for the shared source');
    assert.deepEqual(summary.merged, [{ post_id: '2', canonical_post_id: '1' }]);
    assert.equal(readJsonl(storePaths(root).items).length, 1);
    assert.equal(readSeen(storePaths(root).seen)['2'].status, 'merged_into');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a queued post is analyzed once and never again', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    const calls = [];
    const analyze = async ({ task, system }) => { calls.push({ task, system }); return answer(good('1')); };
    const readThread = async () => ({ status: 'ok', text: 'the full thread' });
    const first = await runAnalyst({ root, analyze, readThread, today: '2026-12-09' });
    assert.equal(first.items.length, 1);
    assert.equal(calls.length, 1);
    assert.match(calls[0].task, /the full thread/, 'the model sees the thread');
    const second = await runAnalyst({ root, analyze, readThread, today: '2026-12-09' });
    assert.equal(second.items.length, 0);
    assert.equal(calls.length, 1, 'a seen post is never analyzed again');
    const items = readJsonl(storePaths(root).items);
    assert.equal(items.length, 1);
    assert.deepEqual(validateItem(items[0]), []);
    assert.deepEqual(validateSeen(readSeen(storePaths(root).seen)), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('duplicate posts about one story produce one item and merged_into entries', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    queue(root, post('2'));
    const analyze = async ({ record }) => answer(record.post_id === '1' ? good('1') : { post_id: '2', merged_into: '1' });
    const summary = await runAnalyst({ root, analyze, readThread: async () => ({ status: 'ok', text: 'thread' }), today: '2026-12-09' });
    assert.deepEqual(summary.items.map((item) => item.post_id), ['1']);
    assert.deepEqual(summary.merged, [{ post_id: '2', canonical_post_id: '1' }]);
    const seen = readSeen(storePaths(root).seen);
    assert.equal(seen['1'].status, 'analyzed');
    assert.deepEqual(seen['2'], { status: 'merged_into', date: '2026-12-09', canonical_post_id: '1' });
    assert.deepEqual(validateSeen(seen), []);
    assert.equal(readJsonl(storePaths(root).items).length, 1, 'the merged post gets no item record');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a hype item is recorded but never reported, and an X post as source is rejected', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    queue(root, post('2'));
    const analyze = async ({ record }) => answer(record.post_id === '1'
      ? good('1', { verdict: 'hype', source_url: 'https://vendor.example/landing' })
      : good('2', { source_url: 'https://x.com/example/status/2' }));
    const summary = await runAnalyst({ root, analyze, readThread: async () => ({ status: 'ok', text: 'thread' }), today: '2026-12-09' });
    assert.equal(summary.items.length, 1, 'only the hype item is saved');
    assert.equal(summary.failed.length, 1);
    assert.match(summary.failed[0].error, /pointer, not a primary source/);
    const seen = readSeen(storePaths(root).seen);
    assert.equal(seen['2'], undefined, 'a rejected post stays unseen for a retry');
    assert.equal(summary.report, null, 'hype never reaches the report');
    for (const item of readJsonl(storePaths(root).items)) assert.deepEqual(validateItem(item), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('unverifiable items citing an X post or a search page are recorded with a null source; a sourced search citation still fails', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    queue(root, post('2'));
    queue(root, post('3'));
    queue(root, post('4'));
    const records = {
      '1': good('1', { verdict: 'unverifiable', claim: 'A rumoured 2B model allegedly beats every 9B on reasoning benchmarks.', source_url: 'https://x.com/example/status/1' }),
      '2': good('2', { verdict: 'unverifiable', claim: 'A bipartisan bill would add KYC checks to open-weight model downloads.', source_url: 'https://www.congress.gov/search?q=%7B%22search%22%3A%22TRACE%22%7D' }),
      '3': good('3', { verdict: 'unverifiable', claim: 'A tiny audio model reportedly transcribes speech faster than Whisper large.', source_url: null }),
      '4': good('4', { verdict: 'confirmed', claim: 'A new kernel release doubles llama.cpp token throughput on consumer GPUs.', source_url: 'https://www.google.com/search?q=llama.cpp+kernels' }),
    };
    const analyze = async ({ record }) => answer(records[record.post_id]);
    const summary = await runAnalyst({ root, analyze, readThread: async () => ({ status: 'ok', text: 'thread' }), today: '2026-12-09' });
    assert.equal(summary.items.length, 3, 'the three unverifiable records save with a null source');
    assert.deepEqual(summary.items.map((item) => item.source_url), [null, null, null]);
    assert.equal(summary.failed.length, 1, 'a confirmed verdict backed only by a search page is refused');
    assert.match(summary.failed[0].error, /search-results page is not a primary source/);
    const seen = readSeen(storePaths(root).seen);
    assert.equal(seen['1'].status, 'analyzed');
    assert.equal(seen['2'].status, 'analyzed');
    assert.equal(seen['3'].status, 'analyzed');
    assert.equal(seen['4'], undefined, 'the refused post stays unseen for a retry');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('same-story claims merge even with different sources; distinct stories do not', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    queue(root, post('2'));
    queue(root, post('3'));
    const records = {
      '1': good('1', { claim: 'Nanbeige4.3-3B, a dense 4.17B open-weights reasoning model, scores 15 on the Artificial Analysis Intelligence Index, the best under 20B parameters.', source_url: 'https://huggingface.co/Nanbeige/Nanbeige4.3-3B' }),
      '2': good('2', { claim: 'Nanbeige4.3-3B, a 4.17B dense open-weights reasoning model, scores 15 on the AA Intelligence Index and leads open weights under 20B total parameters.', source_url: 'https://artificialanalysis.ai/models/nanbeige4-3-3b' }),
      '3': good('3', { claim: 'CUDA 13.5 adds faster kernels with async copies and work stealing on Blackwell GPUs for inference pipelines.', source_url: 'https://docs.nvidia.com/cuda/guide.html' }),
    };
    const analyze = async ({ record }) => answer(records[record.post_id]);
    const summary = await runAnalyst({ root, analyze, readThread: async () => ({ status: 'ok', text: 'thread' }), today: '2026-12-09' });
    assert.equal(summary.items.length, 2, 'the two Nanbeige records are one story; CUDA is its own');
    assert.deepEqual(summary.merged, [{ post_id: '2', canonical_post_id: '1' }]);
    assert.equal(readSeen(storePaths(root).seen)['2'].status, 'merged_into');
    assert.equal(readJsonl(storePaths(root).items).length, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the report excludes items without a usable primary source', () => {
  const messages = buildReport([
    full('1', { verdict: 'unverifiable', source_url: null, importance: 90, claim: 'An unverifiable rumour with no source at all.' }),
    full('2', { importance: 50 }),
  ], { date: '2026-12-09' });
  assert.match(messages[0], /· 1 item\nReact 👍 relevant/);
  assert.equal(messages.length, 2, 'header plus the one sourced item');
  assert.doesNotMatch(messages.join('\n'), /unverifiable rumour/);
  assert.deepEqual(buildReport([full('1', { verdict: 'unverifiable', source_url: null })], { date: '2026-12-09' }), []);
});

test('the report is a header plus one message per item, capped at five, each under 2000 characters', () => {
  const items = Array.from({ length: 7 }, (_, at) => full(String(at + 1), { importance: 90 - at }));
  const messages = buildReport(items, { date: '2026-12-09' });
  assert.equal(messages.length, 6, 'header + five items');
  for (const message of messages) assert.ok(message.length < 2000, `message too long: ${message.length}`);
  assert.match(messages[0], /Ramo Feed · 2026-12-09 · 5 items/);
  assert.match(messages[1], /\*\*A 4B model runs on an 8GB laptop GPU\.\*\* - confirmed/);
  assert.match(messages[1], /Why it matters for you: Fits 8GB/);
  assert.match(messages[1], /Source: https:\/\/huggingface/);
  assert.match(messages[1], /Post: https:\/\/x\.com/);
  assert.match(messages[1], /Action: try/);
  // A very long application is clamped, never past the limit.
  const long = buildReport([full('9', { application: 'x'.repeat(5000) })], { date: '2026-12-09' });
  assert.ok(long[1].length < 2000);
});

test('an empty or all-rejected day is the honest one-line report', () => {
  assert.deepEqual(buildReport([], { date: '2026-12-09' }), [], 'an empty day produces no report at all');
  assert.deepEqual(buildReport([good('1', { verdict: 'false' }), good('2', { verdict: 'hype' })], { date: '2026-12-09' }), []);
});

test('a failed thread read stays unseen and is retried on the next run', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    queue(root, post('2'));
    const tries = { '1': 0 };
    const readThread = async (url) => {
      if (url.endsWith('/1')) { tries['1'] += 1; return tries['1'] === 1 ? { status: 'unavailable', error: 'x_read timed out' } : { status: 'ok', text: 'thread 1' }; }
      return { status: 'ok', text: 'thread 2' };
    };
    const analyze = async ({ record }) => answer(good(record.post_id, record.post_id === '1'
      ? { claim: 'A 4B dense model fits an 8GB laptop GPU at Q4 with headroom to spare.', source_url: 'https://huggingface.co/example/m1' }
      : { claim: 'Graphcore IPU runtimes cut token latency for small-batch inference dramatically.', source_url: 'https://example.com/ipu' }));
    const first = await runAnalyst({ root, analyze, readThread, today: '2026-12-09' });
    assert.deepEqual(first.items.map((item) => item.post_id), ['2']);
    assert.equal(first.failed.length, 1);
    assert.equal(readSeen(storePaths(root).seen)['1'], undefined);
    // The post is retried next run and only then marked seen.
    const second = await runAnalyst({ root, analyze, readThread, today: '2026-12-09' });
    assert.deepEqual(second.items.map((item) => item.post_id), ['1']);
    assert.equal(readSeen(storePaths(root).seen)['1'].status, 'analyzed');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('composed report assembly validates the writer selection strictly', () => {
  const candidates = [full('1'), full('2')];
  const messageFor = (item) => `**${item.claim}** - confirmed\nWhy it matters for you: ${item.application}\nSource: ${item.source_url} Post: ${item.url}\nAction: ${item.action}`;
  assert.equal(assembleComposedReport([{ post_id: '9', message: messageFor(candidates[0]) }], candidates, { date: '2026-12-09' }), null, 'unknown post id');
  assert.equal(assembleComposedReport([{ post_id: '1', message: 'missing links' }], candidates, { date: '2026-12-09' }), null, 'message must cite its source and post');
  const salvaged = assembleComposedReport([{ post_id: '1', message: messageFor(candidates[0]) }, { post_id: '1', message: messageFor(candidates[0]) }], candidates, { date: '2026-12-09' });
  assert.match(salvaged[0], /· 1 item\nReact 👍 relevant/, 'duplicate selections salvage to the valid subset');
  const ok = assembleComposedReport([{ post_id: '2', message: messageFor(candidates[1]) }], candidates, { date: '2026-12-09' });
  assert.match(ok[0], /· 1 item\nReact 👍 relevant/);
  assert.match(ok[1], /huggingface\.co\/example\/model/);
  assert.equal(parseReportOutput('no fence').error, 'no ```report block in the answer');
});

test('a same-story post on a later run merges into the earlier item', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    const first = await runAnalyst({
      root,
      analyze: async () => answer(good('1', { claim: 'Nanbeige4.3-3B, a dense 4.17B open-weights reasoning model, scores 15 on the Artificial Analysis Intelligence Index, the best under 20B parameters.', source_url: 'https://huggingface.co/Nanbeige/Nanbeige4.3-3B' })),
      readThread: async () => ({ status: 'ok', text: 'thread' }), today: '2026-12-09',
    });
    assert.equal(first.items.length, 1);
    queue(root, post('2'));
    const second = await runAnalyst({
      root,
      analyze: async () => answer(good('2', { claim: 'Nanbeige4.3-3B, a 4.17B dense open-weights reasoning model, scores 15 on the AA Intelligence Index and leads open weights under 20B total parameters.', source_url: 'https://artificialanalysis.ai/models/nanbeige4-3-3b' })),
      readThread: async () => ({ status: 'ok', text: 'thread' }), today: '2026-12-10',
    });
    assert.equal(second.items.length, 0, 'no second item for the same story');
    assert.deepEqual(second.merged, [{ post_id: '2', canonical_post_id: '1' }]);
    assert.equal(readJsonl(storePaths(root).items).length, 1);
    assert.equal(readSeen(storePaths(root).seen)['2'].canonical_post_id, '1');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a post failing invalid-output three times is quarantined and skipped', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    let calls = 0;
    const analyze = async () => { calls++; return 'prose without any block'; };
    const readThread = async () => ({ status: 'ok', text: 'thread' });
    for (let i = 0; i < 3; i++) {
      const run = await runAnalyst({ root, analyze, readThread, today: '2026-12-09' });
      assert.equal(run.failed.length, 1);
    }
    assert.equal(calls, 3);
    const fourth = await runAnalyst({ root, analyze, readThread, today: '2026-12-10' });
    assert.equal(calls, 3, 'quarantined post never reaches the analyst again');
    assert.equal(fourth.items.length, 0);
    assert.deepEqual(readSeen(storePaths(root).seen)['1'], { status: 'quarantined', date: '2026-12-10' });
    assert.deepEqual(validateSeen(readSeen(storePaths(root).seen)), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the index never presents a legacy X or search-page source', () => {
  const legacy = full('7', { verdict: 'unverifiable', source_url: 'https://x.com/example/status/7' });
  const searchy = full('8', { verdict: 'unverifiable', source_url: 'https://www.congress.gov/search?q=TRACE' });
  const fine = full('9');
  const index = buildIndex([legacy, searchy, fine], '2026-12-10T00:00:00.000Z');
  const byId = new Map(index.items.map((item) => [item.post_id, item]));
  assert.equal(byId.get('7').source_url, null);
  assert.equal(byId.get('8').source_url, null);
  assert.equal(byId.get('9').source_url, 'https://huggingface.co/example/model');
  assert.deepEqual(validateFeedIndex(index), []);
});

test('a valid report-writer selection replaces the template; invalid or failing composers fall back', async () => {
  const records = {
    '1': good('1', { claim: 'A 4B dense model fits an 8GB laptop GPU at Q4 with headroom to spare.', source_url: 'https://huggingface.co/example/m1', importance: 80 }),
    '2': good('2', { claim: 'Graphcore IPU runtimes cut token latency for small-batch inference dramatically.', source_url: 'https://example.com/ipu', importance: 60 }),
    '3': good('3', { claim: 'CUDA 13.5 adds faster kernels with async copies on Blackwell GPUs.', source_url: 'https://docs.nvidia.com/cuda/guide.html', importance: 70 }),
  };
  const analyze = async ({ record }) => answer(records[record.post_id]);
  const runWith = async (composeReport) => {
    const root = temporary();
    try {
      ensureStore(root);
      for (const id of ['1', '2', '3']) queue(root, post(id));
      const summary = await runAnalyst({ root, analyze, composeReport, readThread: async () => ({ status: 'ok', text: 'thread' }), today: '2026-12-09' });
      return summary;
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  };
  const composed = await runWith(async (candidates) => {
    assert.equal(candidates.length, 3, 'all three sourced items reach the writer');
    const byId = new Map(candidates.map((item) => [item.post_id, item]));
    const messageFor = (id) => {
      const item = byId.get(id);
      return { post_id: id, message: `**${item.claim}** - confirmed\nWhy it matters for you: ${item.application}\nSource: ${item.source_url} Post: ${item.url}\nAction: ${item.action}` };
    };
    return [messageFor('3'), messageFor('1')];
  });
  assert.match(composed.report.messages[0], /· 2 items\nReact 👍 relevant/);
  assert.match(composed.report.messages[1], /CUDA 13\.5/);
  assert.match(composed.report.messages[2], /4B dense model/);
  assert.doesNotMatch(composed.report.messages.join('\n'), /Graphcore/, 'the writer dropped the weakest candidate');
  const invalid = await runWith(async () => [{ post_id: '1', message: 'no links at all' }]);
  assert.match(invalid.report.messages[0], /· 3 items\nReact 👍 relevant/, 'invalid composer output falls back to the template');
  const throwing = await runWith(async () => { throw new Error('model unavailable'); });
  assert.match(throwing.report.messages[0], /· 3 items\nReact 👍 relevant/, 'a failing composer falls back to the template');
});

test('the report is saved exactly as sent', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    const summary = await runAnalyst({ root, analyze: async () => answer(good('1')), readThread: async () => ({ status: 'ok', text: 'thread' }), today: '2026-12-09', now: new Date('2026-12-09T20:00:00.000Z') });
    const exact = JSON.parse(fs.readFileSync(path.join(storePaths(root).reports, '2026-12-09.json'), 'utf8'));
    assert.deepEqual(exact.messages, summary.report.messages);
    assert.equal(exact.date, '2026-12-09');
    // sent_at is the actual write time, not the run-start clock.
    assert.ok(!Number.isNaN(Date.parse(exact.sent_at)), 'sent_at is a valid timestamp');
    assert.notEqual(exact.sent_at, '2026-12-09T20:00:00.000Z');
    assert.ok(fs.existsSync(path.join(storePaths(root).reports, '2026-12-09.md')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an unverifiable item keeps a null source in the index but stays out of the report', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    const summary = await runAnalyst({
      root,
      analyze: async () => answer(good('1', { verdict: 'unverifiable', source_url: null })),
      readThread: async () => ({ status: 'ok', text: 'thread' }),
      today: '2026-12-09',
    });
    assert.equal(summary.items.length, 1);
    assert.deepEqual(validateItem(summary.items[0]), []);
    assert.equal(summary.items[0].source_url, null);
    assert.equal(summary.report, null, 'no usable source, no report slot');
    // A non-unverifiable verdict without a source is refused instead.
    queue(root, post('2'));
    const second = await runAnalyst({
      root,
      analyze: async ({ record }) => answer(good(record.post_id, { source_url: null })),
      readThread: async () => ({ status: 'ok', text: 'thread' }),
      today: '2026-12-09',
    });
    assert.equal(second.items.length, 0);
    assert.match(second.failed[0].error, /source_url/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('partial verdicts stand when the analyst crashes mid-queue', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    queue(root, post('2'));
    const summary = await runAnalyst({
      root,
      analyze: async ({ record }) => {
        if (record.post_id === '2') throw new Error('model died');
        return answer(good('1'));
      },
      readThread: async () => ({ status: 'ok', text: 'thread' }),
      today: '2026-12-09',
    });
    assert.deepEqual(summary.items.map((item) => item.post_id), ['1']);
    assert.equal(readSeen(storePaths(root).seen)['1'].status, 'analyzed');
    assert.equal(readSeen(storePaths(root).seen)['2'], undefined, 'the crashed post is retried next run');
    assert.equal(readJsonl(storePaths(root).items).length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the index ranks rejected items below real ones and validates', () => {
  const index = buildIndex([full('1', { verdict: 'hype', importance: 99 }), full('2', { importance: 10 })], '2026-12-09T12:00:00.000Z');
  assert.deepEqual(index.items.map((item) => [item.post_id, item.rank]), [['2', 1], ['1', 2]]);
  assert.deepEqual(validateFeedIndex(index), []);
});
