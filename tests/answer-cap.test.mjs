import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  streamAnswerCap,
  streamAnswerCapSSE,
  countAnswerTokens,
  ANSWER_SAFETY_CAP,
} from '../build/memory.js';

test('countAnswerTokens estimates ceil(chars/4); empty = 0', () => {
  assert.equal(countAnswerTokens(''), 0);
  assert.equal(countAnswerTokens('abcd'), 1);
  assert.equal(countAnswerTokens('abcde'), 2);
});

test('ANSWER_SAFETY_CAP is a very high total safety cap', () => {
  assert.ok(ANSWER_SAFETY_CAP >= 100_000);
});

// ----------------------------------------------------------- transport-agnostic streamAnswerCap

test('thinking tokens are NOT counted toward the answer cap', async () => {
  // A huge amount of thinking + a short answer: answer-only cap is tiny.
  async function* open() {
    for (let i = 0; i < 100; i++) yield { thinking: 'x'.repeat(400) }; // 40_000 thinking tokens worth
    yield { answer: 'ok' }; // 1 answer token
  }
  const res = await streamAnswerCap({ maxTokens: 5, open });
  assert.equal(res.text, 'ok');
  assert.equal(res.answerTokens, 1);
  assert.ok(res.thinkingTokens > 1000, 'thinking accumulated separately');
  assert.equal(res.truncated, false, 'thinking must not trigger answer truncation');
  assert.equal(res.answerCapAborted, false);
});

test('aborts the stream the moment the ANSWER exceeds the cap; thinking never triggers it', async () => {
  let yielded = 0;
  let abortSeen = false;
  async function* open(controller) {
    controller.signal.addEventListener('abort', () => { abortSeen = true; }, { once: true });
    // thinking first — must not trigger
    yield { thinking: 't'.repeat(10_000) };
    // answer in small pieces; exceeds maxTokens=4 quickly
    for (let i = 0; i < 1000; i++) {
      yielded++;
      yield { answer: 'aaaa' }; // +1 token per piece
      if (controller.signal.aborted) return;
    }
  }
  const res = await streamAnswerCap({ maxTokens: 4, open });
  assert.equal(res.answerCapAborted, true);
  assert.equal(res.truncated, true);
  assert.ok(abortSeen, 'abort fired on the inner controller');
  assert.ok(yielded < 1000, `stopped early (yielded=${yielded})`);
  assert.ok(res.answerTokens >= 4);
});

test('answer under the cap with no server truncation => not truncated; usage.output NOT counted', async () => {
  async function* open() { yield { answer: 'short answer' }; }
  const res = await streamAnswerCap({
    maxTokens: 50,
    open,
    readUsage: () => ({ input: 3, output: 999_999 }), // total incl. thinking; must not truncate
  });
  assert.equal(res.truncated, false);
  assert.equal(res.usage.output, 999_999);
  assert.equal(res.answerTokens, 3);
});

test('no maxTokens => no answer cap', async () => {
  async function* open() { yield { answer: 'x'.repeat(40_000) }; }
  const res = await streamAnswerCap({ open });
  assert.equal(res.truncated, false);
  assert.ok(res.answerTokens > 1000);
});

test('server truncated (hit safety/context) => truncated, safe', async () => {
  async function* open() { yield { answer: 'partial' }; }
  const res = await streamAnswerCap({ open, readServerTruncated: () => true });
  assert.equal(res.truncated, true);
});

// ----------------------------------------------------------- concrete SSE transport

function startSSEServer(script, capture) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      capture.body = body ? JSON.parse(body) : null;
      capture.url = req.url;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const frame of script) res.write('data: ' + JSON.stringify(frame) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('streamAnswerCapSSE: thinking not counted, answer-only cap, NO hard max_tokens=maxTokens, safety cap sent', async () => {
  const capture = {};
  // lots of reasoning_content (thinking) then a short answer
  const script = [
    { choices: [{ delta: { reasoning_content: 'think '.repeat(500) } }] },
    { choices: [{ delta: { content: 'Hello' } }] },
    { choices: [{ delta: { content: ' world' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 50, total_tokens: 60 } },
  ];
  const server = await startSSEServer(script, capture);
  const port = server.address().port;
  try {
    const res = await streamAnswerCapSSE({
      url: `http://127.0.0.1:${port}/v1/chat/completions`,
      body: { model: 'm', messages: [] },
      maxTokens: 100_000, // huge answer cap; NOT forwarded as server max_tokens
    });
    assert.equal(res.text, 'Hello world');
    assert.equal(res.answerTokens, countAnswerTokens('Hello world'));
    assert.ok(res.thinkingTokens > 100, 'thinking counted separately, not toward cap');
    assert.equal(res.truncated, false);
    assert.equal(res.usage.output, 50);
    // server received STREAMING request, NOT hard max_tokens=100000, but a very high safety cap
    assert.equal(capture.body.stream, true);
    assert.notEqual(capture.body.max_tokens, 100_000);
    assert.equal(capture.body.max_tokens, ANSWER_SAFETY_CAP);
    assert.equal(capture.body.stream_options.include_usage, true);
  } finally {
    server.close();
  }
});

test('streamAnswerCapSSE: answer exceeding maxTokens aborts and reports truncation', async () => {
  const capture = {};
  // stream many answer tokens
  const script = [];
  for (let i = 0; i < 200; i++) script.push({ choices: [{ delta: { content: 'word ' } }] });
  script.push({ choices: [{ delta: {}, finish_reason: 'stop' }] });
  const server = await startSSEServer(script, capture);
  const port = server.address().port;
  try {
    const res = await streamAnswerCapSSE({
      url: `http://127.0.0.1:${port}/v1/chat/completions`,
      body: { model: 'm', messages: [] },
      maxTokens: 3,
    });
    assert.equal(res.answerCapAborted, true);
    assert.equal(res.truncated, true);
    assert.ok(res.answerTokens >= 3);
  } finally {
    server.close();
  }
});
