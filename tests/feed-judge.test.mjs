// The collector's model judge: parse contract and batched verdicts against
// a stub host chat. No model load, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createModelJudge, parseJudgeOutput } = require('../src/runtime/feed-judge.cjs');

const block = (rows) => `\`\`\`judge\n${rows.map((row) => JSON.stringify(row)).join('\n')}\n\`\`\``;

test('judge output parses the last feed-style block and rejects prose-only answers', () => {
  const parsed = parseJudgeOutput(`thinking done\n${block([{ post_id: '1', matched: true, score: 80, like: true, note: 'fits', searches: ['q1'] }])}`);
  assert.equal(parsed.error, null);
  assert.equal(parsed.records[0].post_id, '1');
  assert.match(parseJudgeOutput('no fences here').error, /no .*judge block/);
  const broken = parseJudgeOutput('```judge\n{"post_id":"1"}\nnot json\n```');
  assert.equal(broken.errors.length, 1);
});

test('the judge brief covers Chinese posts and cold-start strictness', async () => {
  const { buildJudgeSystem } = require('../src/runtime/feed-judge.cjs');
  const system = buildJudgeSystem({ watchlist: '## Watch\n- local models', memory: '' });
  assert.match(system, /Chinese/);
  assert.match(system, /Cold start/);
  assert.doesNotMatch(system, /Already picked/, 'no history section without picked posts');
  const withPicked = buildJudgeSystem({ watchlist: '', memory: '', picked: ['TRACE Act KYC bill threatens local downloads'] });
  assert.match(withPicked, /Already picked — do not pick the same story again/);
  assert.match(withPicked, /TRACE Act KYC bill threatens local downloads/);
});

test('a failed batch is salvaged by splitting instead of discarding every verdict', async () => {
  let calls = 0;
  const chat = async (model, body, options) => {
    calls++;
    const task = body.messages[1].content;
    // Fail only the first (full-batch) attempt with prose instead of a block.
    if (calls === 1) { options.onChunk({ choices: [{ delta: { content: 'I cannot judge these.' } }] }); return; }
    const ids = [...task.matchAll(/\[(\d+)\]/g)].map((m) => m[1]);
    const rows = ids.map((id) => ({ post_id: id, matched: true, score: 50, like: false, note: 'ok', searches: [] }));
    options.onChunk({ choices: [{ delta: { content: block(rows) } }] });
  };
  const judge = createModelJudge({ chat, resolveModel: async () => ({ id: 'fast', model: 'qwen', context: 32768 }) });
  const posts = Array.from({ length: 4 }, (_, at) => ({ post_id: String(at + 1), author: '@a', text: `post ${at}` }));
  const verdicts = await judge(posts, '## Watch\n- local models');
  assert.equal(verdicts.size, 4, 'split retry recovered every verdict');
  assert.ok(calls >= 3, 'one failed attempt plus two half-batch retries');
});

test('the judge batches posts and returns verdicts keyed by post id', async () => {
  const calls = [];
  const chat = async (model, body, options) => {
    calls.push(body);
    const task = body.messages[1].content;
    const ids = [...task.matchAll(/\[(\d+)\]/g)].map((m) => m[1]);
    const rows = ids.map((id) => ({ post_id: id, matched: id !== '2', score: id === '1' ? 90 : 10, like: id === '1', note: 'because', searches: id === '1' ? ['new model release'] : [] }));
    options.onChunk({ choices: [{ delta: { content: block(rows) } }] });
  };
  const judge = createModelJudge({
    chat,
    resolveModel: async () => ({ id: 'fast', model: 'qwen', context: 32768 }),
    memory: '# MEMORY.md\n- the owner cares about 8GB local models',
  });
  const posts = Array.from({ length: 20 }, (_, at) => ({ post_id: String(at + 1), author: '@a', text: `post ${at}` }));
  const verdicts = await judge(posts, '## Watch\n- local models vs 4B bar');
  assert.equal(calls.length, 2, 'twenty posts are judged in two batches of sixteen');
  assert.equal(verdicts.size, 20);
  assert.equal(verdicts.get('1').matched, true);
  assert.equal(verdicts.get('1').like, true);
  assert.deepEqual(verdicts.get('1').searches, ['new model release']);
  assert.equal(verdicts.get('2').matched, false);
  assert.ok(Number.isFinite(calls[0].max_tokens), 'finite output budget');
  assert.match(calls[0].messages[0].content, /the owner cares about 8GB/, 'memory reaches the judge');
});
