/**
 * `social_read` (Monid free tier): endpoint shape, missing-key message,
 * trimming, and the 50/hr + 200/day local quota (empty results don't count).
 * Live API testing is pending a real Monid key; these use fixtures.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createSocialReadCapability, resolveMonidKey, buildSocialInput } = require('../build/social-tool.js');

function tmpDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-monid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeFetch(calls, body, status = 200) {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
}

const okRun = (output) => ({ status: 'COMPLETED', output, providerResponse: { httpStatus: 200 }, resultCount: 3 });

test('without a key the tool says plainly where to get a free one and makes no call', async (t) => {
  const calls = [];
  const cap = createSocialReadCapability({ dataDir: tmpDataDir(t), fetchImpl: fakeFetch(calls, {}), getKey: () => '' });
  const result = await cap.execute('s1', { platform: 'reddit', operation: 'search', query: 'claude code' });
  assert.equal(result.isError, true);
  assert.ok(result.content[0].text.includes('freeapi.so'));
  assert.ok(result.content[0].text.toLowerCase().includes('no card'));
  assert.equal(calls.length, 0);
});

test('reddit search posts to /v1/run with the free endpoint and returns trimmed results', async (t) => {
  const calls = [];
  const posts = [1, 2, 3].map((i) => ({ title: `Post ${i}`, subreddit: 'ClaudeCode', score: i * 100, numComments: i * 7, permalink: `/r/ClaudeCode/comments/x${i}/` }));
  const cap = createSocialReadCapability({
    dataDir: tmpDataDir(t),
    fetchImpl: fakeFetch(calls, okRun({ posts })),
    getKey: () => 'test-key',
  });
  const result = await cap.execute('s2', { platform: 'reddit', operation: 'search', query: 'claude code', timeframe: 'week' });
  assert.equal(result.isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.monid.ai/v1/run');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-key');
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.provider, 'sft');
  assert.equal(sent.endpoint, '/free/reddit/search');
  assert.equal(sent.input.query, 'claude code');
  // Search endpoints are strict upstream (additionalProperties: false):
  // sort/timeframe/limit are NOT sent unless the schema allows them.
  assert.equal(sent.input.timeframe, undefined);
  assert.deepEqual(Object.keys(sent.input), ['query']);
  assert.ok(result.content[0].text.includes('Post 1'));
  assert.equal(result.details.counted, true);
  assert.equal(result.details.usage.dayCount, 1);
  assert.equal(result.details.usage.hourCount, 1);
});

test('comments and long texts are trimmed for context', async (t) => {
  const comments = Array.from({ length: 30 }, (_, i) => ({ author: `u${i}`, body: `comment ${i} ` + 'x'.repeat(600), score: i }));
  const cap = createSocialReadCapability({
    dataDir: tmpDataDir(t),
    fetchImpl: fakeFetch([], okRun({ comments, transcript: 'word '.repeat(6000) })),
    getKey: () => 'test-key',
  });
  const result = await cap.execute('s3', { platform: 'youtube', operation: 'comments', video_id: 'abc123' });
  assert.equal(result.isError, undefined);
  const text = result.content[0].text;
  // 30 comments in, top 10 out; long bodies cut with an ellipsis.
  assert.equal((text.match(/"author"/g) || []).length, 10);
  assert.ok(text.includes('comment 0'));
  assert.ok(!text.includes('comment 25'));
  assert.ok(text.includes('…'), 'over-long strings are cut with an ellipsis');
  assert.ok(text.length < 14000, 'total output stays bounded');
});

test('quota: at the hourly cap the tool stops plainly and makes no call', async (t) => {
  const dataDir = tmpDataDir(t);
  const now = new Date('2026-12-07T15:30:00.000Z');
  fs.writeFileSync(path.join(dataDir, 'monid-usage.json'), JSON.stringify({
    day: '2026-12-07', hour: '2026-12-07T15', dayCount: 60, hourCount: 50,
  }));
  const calls = [];
  const cap = createSocialReadCapability({
    dataDir,
    fetchImpl: fakeFetch(calls, okRun({ posts: [1] })),
    getKey: () => 'test-key',
    nowFn: () => now,
  });
  const result = await cap.execute('s4', { platform: 'reddit', operation: 'search', query: 'anything' });
  assert.equal(result.isError, true);
  assert.ok(result.content[0].text.includes('50/50'));
  assert.equal(calls.length, 0);
});

test('empty results do not consume quota', async (t) => {
  const dataDir = tmpDataDir(t);
  const cap = createSocialReadCapability({
    dataDir,
    fetchImpl: fakeFetch([], okRun({ posts: [] })),
    getKey: () => 'test-key',
  });
  const result = await cap.execute('s5', { platform: 'reddit', operation: 'search', query: 'nothing matches this' });
  assert.equal(result.isError, undefined);
  assert.equal(result.details.counted, false);
  const usageFile = path.join(dataDir, 'monid-usage.json');
  const usage = fs.existsSync(usageFile) ? JSON.parse(fs.readFileSync(usageFile, 'utf8')) : {};
  assert.equal(usage.dayCount || 0, 0);
});

test('provider errors surface plainly and do not consume quota', async (t) => {
  const dataDir = tmpDataDir(t);
  const cap = createSocialReadCapability({
    dataDir,
    fetchImpl: fakeFetch([], {
      status: 'COMPLETED', output: null,
      providerResponse: { httpStatus: 404, error: { message: 'No match found for the given query' } },
    }),
    getKey: () => 'test-key',
  });
  const result = await cap.execute('s6', { platform: 'youtube', operation: 'video', video_id: 'nope-nope' });
  assert.equal(result.isError, true);
  assert.ok(result.content[0].text.includes('No match found'));
  assert.equal(fs.existsSync(path.join(dataDir, 'monid-usage.json')), false);
});

test('unknown operations and missing search queries are plain errors', async (t) => {
  const cap = createSocialReadCapability({ dataDir: tmpDataDir(t), fetchImpl: fakeFetch([], {}), getKey: () => 'test-key' });
  const unknown = await cap.execute('s7', { platform: 'reddit', operation: 'bogus' });
  assert.equal(unknown.isError, true);
  assert.ok(unknown.content[0].text.includes('reddit.search'));
  const noQuery = await cap.execute('s8', { platform: 'tiktok', operation: 'search' });
  assert.equal(noQuery.isError, true);
  assert.ok(noQuery.content[0].text.includes('needs query'));
});

test('buildSocialInput sends only canonical fields (inspect-verified schemas)', () => {
  // reddit.post/comments require the literal `post` field.
  assert.deepEqual(
    buildSocialInput('reddit.post', { url: 'https://www.reddit.com/r/Deno/comments/1x/' }),
    { post: 'https://www.reddit.com/r/Deno/comments/1x/' },
  );
  assert.deepEqual(buildSocialInput('reddit.post', { post_id: 'abc' }), { post: 'abc' });
  assert.deepEqual(buildSocialInput('reddit.comments', { id: 'abc', limit: 999 }), { post: 'abc', limit: 50 });
  // Search: query + limit only — sort/timeframe never sent (upstream 400).
  assert.deepEqual(
    buildSocialInput('reddit.search', { query: 'q', sort: 'new', timeframe: 'week', limit: 3 }),
    { query: 'q', limit: 3 },
  );
  assert.deepEqual(buildSocialInput('tiktok.search', { query: 'q', limit: 99 }), { query: 'q', limit: 20 });
  assert.deepEqual(buildSocialInput('youtube.search', { query: 'q' }), { query: 'q' });
  // subreddit-posts is the one search-like op that accepts sort (hot|new|top).
  assert.deepEqual(
    buildSocialInput('reddit.subreddit-posts', { subreddit: 'Deno', sort: 'new' }),
    { subreddit: 'Deno', sort: 'new' },
  );
  assert.deepEqual(
    buildSocialInput('reddit.subreddit-posts', { subreddit: 'Deno', sort: 'relevance' }),
    { subreddit: 'Deno' },
  );
  // Video/channel ops map aliases onto video/channel, nothing else.
  assert.deepEqual(buildSocialInput('tiktok.video', { url: 'https://tiktok.com/@a/video/1' }), { video: 'https://tiktok.com/@a/video/1' });
  assert.deepEqual(buildSocialInput('tiktok.transcript', { video_id: '123' }), { video: '123' });
  assert.deepEqual(buildSocialInput('youtube.transcript', { id: 'abc', language: 'en' }), { video: 'abc', language: 'en' });
  assert.deepEqual(buildSocialInput('youtube.channel-videos', { handle: '@foo', limit: 5 }), { channel: '@foo', limit: 5 });
  assert.deepEqual(buildSocialInput('youtube.comments', { video: 'abc', limit: 99 }), { video: 'abc', limit: 20 });
  // Handles: reddit.user / tiktok.profile / x.profile.
  assert.deepEqual(buildSocialInput('reddit.user', { username: 'spez' }), { handle: 'spez' });
  assert.deepEqual(buildSocialInput('tiktok.profile', { handle: '@foo' }), { handle: '@foo' });
  assert.deepEqual(buildSocialInput('x.profile', { username: 'elonmusk' }), { handle: 'elonmusk' });
  // No limit field at all when the schema has none / model passed none.
  assert.deepEqual(buildSocialInput('reddit.user', { handle: 'spez', limit: 5 }), { handle: 'spez' });
  assert.deepEqual(buildSocialInput('x.search', { query: 'q' }), { query: 'q' });
});

test('x.search runs through the free endpoint; missing post identifier errors plainly', async (t) => {
  const calls = [];
  const cap = createSocialReadCapability({
    dataDir: tmpDataDir(t),
    fetchImpl: fakeFetch(calls, okRun({ posts: [{ id: '1', text: 'hello' }] })),
    getKey: () => 'test-key',
  });
  const searched = await cap.execute('sx1', { platform: 'x', operation: 'search', query: 'claude code', sort: 'latest' });
  assert.equal(searched.isError, undefined);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.endpoint, '/free/x/search');
  assert.deepEqual(sent.input, { query: 'claude code' });
  assert.ok(searched.content[0].text.includes('hello'));

  const noPost = await cap.execute('sx2', { platform: 'reddit', operation: 'post' });
  assert.equal(noPost.isError, true);
  assert.ok(noPost.content[0].text.includes('needs post'));
  assert.equal(calls.length, 1, 'missing-field errors make no API call');
});

test('key resolution precedence: env, then local config, then defaults variable', () => {
  const defaults = { abc: { name: 'Monid API Key', value: 'defaults-key' } };
  assert.equal(resolveMonidKey({ RAMO_MONID_API_KEY: 'env-key' }, { search: { monidApiKey: 'cfg-key' } }, defaults), 'env-key');
  assert.equal(resolveMonidKey({}, { search: { monidApiKey: 'cfg-key' } }, defaults), 'cfg-key');
  assert.equal(resolveMonidKey({}, null, defaults), 'defaults-key');
  assert.equal(resolveMonidKey({}, null, null), '');
});
