import test from 'node:test';
import assert from 'node:assert/strict';
import quickStart from '../src/native/quick-start.cjs';

const { STARTER_MODEL, pullStarterModel, testLocalModel } = quickStart;

test('first-run download uses the fixed tag and selected local port and decodes split progress', async () => {
  const progress = [];
  await pullStarterModel(12345, {
    onProgress: (entry) => progress.push(entry),
    fetchImpl: async (url, options) => {
      assert.equal(url, 'http://127.0.0.1:12345/api/pull');
      assert.equal(options.redirect, 'error');
      assert.deepEqual(JSON.parse(options.body), { model: STARTER_MODEL, stream: true });
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(encoder.encode('{"status":"pulling","total":20,'));
        controller.enqueue(encoder.encode('"completed":10}\n{"status":"success"}'));
        controller.close();
      } }));
    },
  });
  assert.deepEqual(progress, [{ phase: 'downloading', percent: 50 }, { phase: 'done', percent: null }]);
});

test('first-run download requires Ollama to report success', async () => {
  await assert.rejects(() => pullStarterModel(11434, {
    fetchImpl: async () => new Response('{"status":"preparing"}'),
  }), /before Ollama reported success/);
  await assert.rejects(() => pullStarterModel(11434, {
    fetchImpl: async () => new Response('{"error":"disk space"}'),
  }), /disk space/);
});

test('a local first reply sends a fixed prompt and requires answer text', async () => {
  await testLocalModel(11434, 'my-model', { fetchImpl: async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:11434/api/chat');
    const request = JSON.parse(options.body);
    assert.equal(request.model, 'my-model');
    assert.equal(request.stream, false);
    assert.equal(request.options.num_predict, 32);
    assert.equal(request.messages.length, 1);
    return Response.json({ message: { content: 'Hello!' } });
  } });
  await assert.rejects(() => testLocalModel(11434, 'my-model', {
    fetchImpl: async () => Response.json({ message: { content: ' ' } }),
  }), /returned no text/);
  await assert.rejects(() => testLocalModel(65536, 'my-model', {
    fetchImpl: async () => { throw new Error('should not reach fetch'); },
  }), /valid Ollama port/);
});
