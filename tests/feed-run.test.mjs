// The on-demand feed runner (the "Generate daily report" action): stub model
// chat and stub thread reads against a real temp store. No GPU, no model
// load, no network, no Discord.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ensureStore, storePaths, readJsonl } = require('../src/feed/store.cjs');
const { createFeedRunner, analystMaxTokens, pendingFeedCount, defaultReadPage, sourceCandidates, isImageUrl, collectThreadMedia } = require('../src/runtime/feed-run.cjs');

const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-feed-runner-'));
const post = (id) => ({
  post_id: id, url: `https://x.com/example/status/${id}`, author: '@example',
  found_by: 'web', query: null, liked: false,
  saved_at: '2026-12-09T10:00:00.000Z', collector_note: 'hand-saved',
});
const queue = (root, record) => fs.appendFileSync(storePaths(root).queue, `${JSON.stringify(record)}\n`);
const good = (id, extra = {}) => ({
  post_id: id, merged_into: null, claim: 'A 4B model runs on an 8GB laptop GPU.',
  verdict: 'confirmed', source_url: 'https://huggingface.co/example/model',
  application: 'Fits 8GB at Q4; beats the 4B bar.', importance: 70,
  action: 'try', topic: 'watch: local models', ...extra,
});
const readThread = async () => ({ status: 'ok', text: 'the full thread' });
const model = { id: 'fast', model: 'qwen3.5:4b', label: 'Fast', kind: 'ollama', port: 11434, context: 32768 };

/** A host chat stub: streams one feed block per call, records every body. */
function stubChat(answerFor) {
  const calls = [];
  const chat = async (m, body, options) => {
    calls.push({ model: m, body });
    const task = body.messages[1].content;
    const id = /id (\S+)\):/.exec(task)?.[1];
    const text = answerFor(id, body);
    options.onChunk({ choices: [{ delta: { content: text.slice(0, 10) } }] });
    options.onChunk({ choices: [{ delta: { content: text.slice(10) } }] });
  };
  return { chat, calls };
}

test('a run analyzes the waiting links, saves the report and hands it to the sender', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    queue(root, post('2'));
    assert.equal(pendingFeedCount(root), 2);
    const { chat, calls } = stubChat((id) => `\`\`\`feed\n${JSON.stringify(good(id, { source_url: `https://huggingface.co/example/model-${id}`, claim: id === '1' ? 'A 4B dense model fits an 8GB laptop GPU at Q4 with headroom to spare.' : 'Graphcore IPU runtimes cut token latency for small-batch inference dramatically.' }))}\n\`\`\``);
    const sent = [];
    const runner = createFeedRunner({
      root, chat, readThread,
      resolveModel: async () => model,
      readMemory: () => '# MEMORY.md\n- the owner uses Windows',
      onReport: async (messages) => { sent.push(messages); },
    });
    const result = await runner.run({ model: 'fast' });
    assert.equal(result.status, 'ran');
    assert.equal(result.items, 2);
    assert.equal(result.pending, 2);
    assert.equal(calls.length, 3, 'one model call per waiting post, plus the report-writer pass');
    assert.match(calls[2].body.messages[0].content, /Report Writer/, 'the extra call is the composer over structured records');
    assert.ok(Number.isFinite(calls[0].body.max_tokens) && calls[0].body.max_tokens >= 512, 'finite output budget (Basalt-safe)');
    assert.match(calls[0].body.messages[0].content, /the owner uses Windows/, 'memory reaches the analyst');
    assert.equal(sent.length, 1, 'the report was handed to the sender once');
    assert.match(sent[0][0], /Ramo Feed · \d{4}-\d{2}-\d{2} · 2 items/);
    assert.equal(readJsonl(storePaths(root).items).length, 2);
    assert.equal(pendingFeedCount(root), 0);
    // A second press with nothing waiting must not touch the model or the
    // report on disk - regenerating an empty day would clobber today's.
    const reportBefore = fs.readFileSync(path.join(storePaths(root).reports, `${result.date}.md`), 'utf8');
    const again = await runner.run({});
    assert.equal(again.status, 'noop');
    assert.equal(calls.length, 3, 'no model call for an empty run');
    assert.equal(fs.readFileSync(path.join(storePaths(root).reports, `${result.date}.md`), 'utf8'), reportBefore);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a second run while one is in flight reports running instead of double-analyzing', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { chat, calls } = stubChat((id) => `\`\`\`feed\n${JSON.stringify(good(id))}\n\`\`\``);
    const slowChat = async (m, body, options) => { await gate; return chat(m, body, options); };
    const runner = createFeedRunner({ root, chat: slowChat, readThread, resolveModel: async () => model });
    const first = runner.run({});
    const second = await runner.run({});
    assert.equal(second.status, 'running');
    release();
    const done = await first;
    assert.equal(done.status, 'ran');
    assert.equal(calls.length, 1);
    assert.equal(runner.running, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a run held by another host reports skipped instead of crashing', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    // A live lock (this process) stands in for the other host mid-run.
    fs.writeFileSync(storePaths(root).lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const { chat, calls } = stubChat((id) => `\`\`\`feed\n${JSON.stringify(good(id))}\n\`\`\``);
    const runner = createFeedRunner({ root, chat, readThread, resolveModel: async () => model });
    const result = await runner.run({});
    assert.equal(result.status, 'skipped');
    assert.equal(result.items, 0);
    assert.equal(result.report, null);
    assert.equal(calls.length, 0, 'the model is never called when the store is locked');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an all-failed run writes no report and delivers nothing', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    const sent = [];
    const runner = createFeedRunner({
      root, readThread,
      chat: async () => { throw new Error('model down'); },
      resolveModel: async () => model,
      onReport: async (messages) => { sent.push(messages); return true; },
    });
    const result = await runner.run({});
    assert.equal(result.status, 'ran');
    assert.equal(result.items, 0);
    assert.equal(result.failed.length, 1);
    assert.equal(result.report, null, 'no Quiet day is saved over a failed run');
    assert.equal(result.delivered, false);
    assert.equal(sent.length, 0, 'nothing reaches Discord');
    assert.equal(fs.readdirSync(storePaths(root).reports).filter((name) => name.endsWith('.json')).length, 0);
    assert.equal(pendingFeedCount(root), 1, 'the failed post stays queued');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('delivered is false when the host has nowhere to send', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    const { chat } = stubChat((id) => `\`\`\`feed\n${JSON.stringify(good(id))}\n\`\`\``);
    const runner = createFeedRunner({
      root, chat, readThread,
      resolveModel: async () => model,
      onReport: async () => false, // no Discord owner configured
    });
    const result = await runner.run({});
    assert.equal(result.items, 1);
    assert.ok(result.report, 'the report file is still saved');
    assert.equal(result.delivered, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('primary sources are fetched into the analyst task; X links are never fetched', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('7'));
    const fetched = [];
    const { chat, calls } = stubChat((id) => `\`\`\`feed\n${JSON.stringify(good(id))}\n\`\`\``);
    const runner = createFeedRunner({
      root, chat,
      readThread: async () => ({ status: 'ok', text: 'claim thread https://x.com/example/status/7 and https://huggingface.co/example/model-card details inside' }),
      readPage: async (url) => { fetched.push(url); return 'PRIMARY SOURCE BODY: 122 tok/s on M5 Max, 50% less RAM.'; },
      resolveModel: async () => model,
    });
    const result = await runner.run({});
    assert.equal(result.items, 1);
    assert.deepEqual(fetched, ['https://huggingface.co/example/model-card'], 'only the non-X source was fetched');
    const task = calls[0].body.messages[1].content;
    assert.match(task, /Primary source pages \(fetched by the pipeline\)/);
    assert.match(task, /PRIMARY SOURCE BODY/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the analyst researches agenticly: its own search, page read, then verdict', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('7'));
    const order = [];
    let round = 0;
    const chat = async (m, body, options) => {
      round++;
      if (round === 1) {
        order.push('search-call');
        options.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: 'Motion Qwen4 video editor official' }) } }] } }] });
        return;
      }
      if (round === 2) {
        order.push('read-call');
        const toolMsg = body.messages.find((x) => x.role === 'tool');
        assert.match(toolMsg?.content || '', /motion\.so/, 'the search result reached the model as a tool result');
        options.onChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c2', type: 'function', function: { name: 'read_page', arguments: JSON.stringify({ url: 'https://motion.so/' }) } }] } }] });
        return;
      }
      order.push('verdict');
      const record = good('7', { verdict: 'hype', source_url: 'https://motion.so/' });
      options.onChunk({ choices: [{ delta: { content: `\`\`\`feed\n${JSON.stringify(record)}\n\`\`\`` } }] });
    };
    const searched = [];
    const runner = createFeedRunner({
      root, chat,
      readThread: async () => ({ status: 'ok', text: 'Motion AI video editor powered by Qwen4, export to Premiere' }),
      webSearch: async (query) => { searched.push(query); return [{ title: 'Motion — AI video editor', url: 'https://motion.so/', snippet: 'Cloud editor, export anywhere' }]; },
      readPage: async (url) => { assert.equal(url, 'https://motion.so/'); return 'OFFICIAL SITE: closed cloud SaaS. No model card, no benchmarks.'; },
      resolveModel: async () => model,
    });
    const result = await runner.run({});
    assert.deepEqual(order, ['search-call', 'read-call', 'verdict'], 'the model chose search, then read, then verdict');
    assert.ok(searched.includes('Motion Qwen4 video editor official'), 'the model\u2019s own search ran (after the thread-derived prefetch)');
    assert.equal(result.items, 1, 'the hype verdict is recorded after research');
    assert.equal(result.failed.length, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('analystMaxTokens stays finite and inside the context window', () => {
  assert.ok(analystMaxTokens(131072, 4000) <= 8192);
  assert.ok(analystMaxTokens(131072, 4000) >= 512);
  assert.equal(analystMaxTokens(undefined, 0), 8192, 'unknown context falls back to 32k with the 8k cap');
  assert.ok(analystMaxTokens(8192, 200000) >= 512, 'an oversized prompt still gets the floor and fails honestly');
  assert.ok(analystMaxTokens(32768, 100000) < analystMaxTokens(32768, 4000), 'bigger prompts leave less room');
});

test('image URLs are never source candidates and binary pages never enter the analyst context', async () => {
  const thread = 'results https://pbs.twimg.com/media/abc123.jpg chart https://example.com/chart.png model https://huggingface.co/example/model';
  assert.deepEqual(sourceCandidates(thread), ['https://huggingface.co/example/model']);
  assert.equal(isImageUrl('https://pbs.twimg.com/media/abc123.jpg'), true);
  assert.equal(isImageUrl('https://example.com/page.html'), false);
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      headers: { get: () => 'image/jpeg' },
      text: async () => 'ÿØÿ binary junk <html>not a page',
    });
    assert.equal(await defaultReadPage('https://example.com/chart.jpg'), '', 'binary content-type yields no source text');
    globalThis.fetch = async () => ({
      ok: true,
      headers: { get: () => 'text/html; charset=utf-8' },
      text: async () => '<html><body><p>Real source text</p><script>evil()</script></body></html>',
    });
    assert.equal(await defaultReadPage('https://example.com/model'), 'Real source text');
  } finally { globalThis.fetch = realFetch; }
});

test('post media attaches as multimodal content for a Basalt analyst, text-only otherwise', async () => {
  const basalt = { id: 'qwen4-basalt', model: 'Qwen4-35B-A3B-NVFP4.basalt', label: 'Basalt', kind: 'openai', port: 8082, context: 131072 };
  const mediaThread = async () => ({
    status: 'ok', text: 'the full thread',
    posts: [{ media_photos: [{ url: 'https://pbs.twimg.com/media/x.jpg', width: 1920, height: 1080, alt: '' }] }],
    quoted: [], replies: [], ancestors: [],
  });
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const run = async (modelRow) => {
    const root = temporary();
    try {
      ensureStore(root);
      queue(root, post('1'));
      const calls = [];
      const chat = async (m, body, options) => {
        calls.push(body);
        options.onChunk({ choices: [{ delta: { content: `\`\`\`feed\n${JSON.stringify(good('1'))}\n\`\`\`` } }] });
      };
      const runner = createFeedRunner({ root, chat, readThread: mediaThread, resolveModel: async () => modelRow, readMemory: () => '# MEMORY' });
      const result = await runner.run({ model: 'x' });
      assert.equal(result.items, 1);
      return calls[0].messages[1].content;
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  };
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => jpeg.buffer });
    const withMedia = await run(basalt);
    assert.ok(Array.isArray(withMedia), 'Basalt analyst gets multimodal content');
    assert.equal(withMedia[0].type, 'text');
    assert.match(withMedia[0].text, /Attached media from this post/);
    assert.equal(withMedia[1].type, 'image_url');
    assert.match(withMedia[1].image_url.url, /^data:image\/jpeg;base64,/);
    const textOnly = await run(model);
    assert.equal(typeof textOnly, 'string', 'non-Basalt analyst stays text-only');
    const media = collectThreadMedia({
      posts: [{ media_photos: [{ url: 'https://a.test/1.jpg' }, { url: 'https://a.test/1.jpg' }] }],
      quoted: [{ media_photos: [{ url: 'https://a.test/2.jpg' }], media_videos: [{ url: 'https://v.test/1.mp4' }, { url: 'https://v.test/2.mp4' }, { url: 'https://v.test/3.mp4' }] }],
    });
    assert.deepEqual(media.photos.map((entry) => entry.url), ['https://a.test/1.jpg', 'https://a.test/2.jpg']);
    assert.equal(media.videos.length, 2, 'video cap holds');
  } finally { globalThis.fetch = realFetch; }
});

test('the report-writer pass composes the final report from structured records', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    queue(root, post('2'));
    const claims = {
      '1': 'A 4B dense model fits an 8GB laptop GPU at Q4 with headroom to spare.',
      '2': 'Graphcore IPU runtimes cut token latency for small-batch inference dramatically.',
    };
    const chat = async (m, body, options) => {
      let text;
      if (String(body.messages[0].content).includes('Report Writer')) {
        const candidates = body.messages[1].content.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
        const chosen = candidates.find((entry) => entry.post_id === '2');
        const message = `**${chosen.claim}** - ${String(chosen.verdict).replace(/_/g, ' ')}\nWhy it matters for you: ${chosen.application}\nSource: ${chosen.source_url} Post: ${chosen.post_url}\nAction: ${chosen.action}`;
        text = `\`\`\`report\n${JSON.stringify({ post_id: chosen.post_id, message })}\n\`\`\``;
      } else {
        const id = /id (\S+)\):/.exec(String(body.messages[1].content))?.[1];
        text = `\`\`\`feed\n${JSON.stringify(good(id, { claim: claims[id], source_url: `https://huggingface.co/example/model-${id}` }))}\n\`\`\``;
      }
      options.onChunk({ choices: [{ delta: { content: text } }] });
    };
    const sent = [];
    const runner = createFeedRunner({
      root, chat, readThread,
      resolveModel: async () => model,
      readMemory: () => '# MEMORY.md',
      onReport: async (messages) => { sent.push(messages); return true; },
    });
    const result = await runner.run({});
    assert.equal(result.status, 'ran');
    assert.equal(result.items, 2);
    assert.equal(result.delivered, true);
    assert.match(result.report.messages[0], /· 1 item\nReact 👍 relevant/);
    assert.match(result.report.messages[1], /Graphcore IPU/);
    assert.doesNotMatch(result.report.messages.join('\n'), /4B dense model/, 'the writer chose only the stronger item here');
    assert.deepEqual(sent[0], result.report.messages, 'the composed report is what was delivered');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('videos are scanned by a clean-context sub-agent; the analyst sees notes, not video tokens', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('1'));
    const mp4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const order = [];
    const chat = async (m, body, options) => {
      const system = String(body.messages[0].content);
      if (system.includes('Video Analyst')) {
        order.push('scan');
        const user = body.messages[1].content;
        assert.ok(Array.isArray(user) && user.some((part) => part.type === 'video_url'), 'scan call carries the video');
        options.onChunk({ choices: [{ delta: { content: 'The video shows a benchmark table: 2,309 tok/s at batch 32 on an RTX 5090.' } }] });
        return;
      }
      order.push('analyst');
      const content = body.messages[1].content;
      assert.equal(typeof content, 'string', 'analyst context stays text-only (no video tokens)');
      assert.match(content, /Video notes \(from media sub-agent scan\)/);
      assert.match(content, /2,309 tok\/s/);
      assert.equal(body.reasoning_effort, 'none', 'thinking is off on analyst rounds');
      options.onChunk({ choices: [{ delta: { content: `\`\`\`feed\n${JSON.stringify(good('1'))}\n\`\`\`` } }] });
    };
    const threadWithVideo = async () => ({
      status: 'ok', text: 'thread',
      posts: [{ media_photos: [], media_videos: [{ url: 'https://video.twimg.com/ext_tw_video/1/pu/vid.mp4' }] }],
      quoted: [], replies: [], ancestors: [],
    });
    const basalt = { id: 'qwen4-basalt', model: 'Qwen4-35B-A3B-NVFP4.basalt', label: 'Basalt', kind: 'openai', port: 8082, context: 131072 };
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => ({ ok: true, headers: { get: () => 'video/mp4' }, arrayBuffer: async () => mp4.buffer });
      const runner = createFeedRunner({ root, chat, readThread: threadWithVideo, resolveModel: async () => basalt, readMemory: () => '# MEMORY' });
      const result = await runner.run({});
      assert.equal(result.items, 1);
      assert.deepEqual(order, ['scan', 'analyst'], 'scan completes before the analyst round (sequential)');
    } finally { globalThis.fetch = realFetch; }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('publisher fallback reads the publication directly and generates a report', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    const url = 'https://github.com/ggml-org/llama.cpp/releases/tag/b1234';
    queue(root, {...post('web:123'),url});
    const {chat,calls} = stubChat(id => ['```feed',JSON.stringify(good(id,{source_url:url})),'```'].join('\n'));
    const runner = createFeedRunner({
      root, chat, resolveModel: async () => model,
      readThread: async () => assert.fail('Publication must not go through x_read'),
      readPage: async candidate => {
        assert.equal(candidate,url);
        return 'Publisher evidence for the new release.';
      },
    });
    const result = await runner.run();
    assert.match(calls[0].body.messages[1].content,/Publication text.*\nPublisher evidence/);
    assert.equal(result.items,1);
    assert.match(result.report.messages.join('\n'),/releases\/tag\/b1234/);
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('a verdict cannot cite a publication the analyst never read', async () => {
  const root = temporary();
  try {
    ensureStore(root);
    queue(root, post('999'));
    const evidence = 'https://example.org/release';
    const { chat } = stubChat(id => ['```feed',JSON.stringify(good(id)), '```'].join('\n'));
    const runner = createFeedRunner({
      root,chat,resolveModel:async()=>model,requireReadEvidence:true,
      readThread:async()=>({status:'ok',text:'Release notes at '+evidence}),
      readPage:async()=> 'Readable release notes',
    });
    const result=await runner.run();
    assert.equal(result.report,null);
    const [saved]=readJsonl(storePaths(root).items);
    assert.equal(saved.verdict,'unverifiable');
    assert.equal(saved.source_url,null);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});
