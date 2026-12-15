'use strict';

// First-run helpers send a fixed request to the user's own Ollama service.
// Downloading arbitrary models and running commands are not exposed here.
const STARTER_MODEL = 'qwen3:1.7b';
function localUrl(port, endpoint) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Enter a valid Ollama port.');
  return 'http://127.0.0.1:' + port + '/api/' + endpoint;
}

async function pullStarterModel(port, { fetchImpl = globalThis.fetch, onProgress = () => {}, signal } = {}) {
  const response = await fetchImpl(localUrl(port, 'pull'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
    signal: signal || AbortSignal.timeout(30 * 60 * 1000),
    body: JSON.stringify({ model: STARTER_MODEL, stream: true }),
  });
  if (!response.ok || !response.body) throw new Error('Ollama could not start the download (HTTP ' + response.status + ').');
  const decoder = new TextDecoder();
  let pending = '', succeeded = false;
  const consume = (line) => {
    if (!line.trim()) return;
    const packet = JSON.parse(line);
    if (packet.error) throw new Error('Ollama download failed: ' + String(packet.error).slice(0, 250));
    if (packet.status === 'success') succeeded = true;
    const total = Number(packet.total), completed = Number(packet.completed);
    const progress = Number.isFinite(total) && total > 0 && Number.isFinite(completed) && completed >= 0
      ? Math.min(100, Math.floor(completed * 100 / total)) : null;
    onProgress({ phase: progress === null ? (succeeded ? 'done' : 'preparing') : 'downloading', percent: progress });
  };
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = pending.indexOf('\n')) >= 0) {
      consume(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
    }
    if (pending.length > 64 * 1024) throw new Error('Ollama sent an invalid download update.');
  }
  consume(pending + decoder.decode());
  if (!succeeded) throw new Error('The download stopped before Ollama reported success. Try again.');
}

async function testLocalModel(port, model, { fetchImpl = globalThis.fetch } = {}) {
  const url = localUrl(port, 'chat');
  const signal = AbortSignal.timeout(120_000);
  const payload = {
    model, stream: false, think: false,
    options: { num_ctx: 2048, num_predict: 32 },
    messages: [{ role: 'user', content: 'Reply with a short hello.' }],
  };
  for (;;) {
    const response = await fetchImpl(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
      signal, body: JSON.stringify(payload),
    });
    const result = await response.json();
    // Some text-only models reject even think:false. Mirror regular chat's
    // narrow capability retry; never repeat a timeout, success or unrelated error.
    if (response.status === 400 && Object.hasOwn(payload, 'think') &&
        /\bdoes not support thinking[.!]?\s*$/i.test(String(result?.error || ''))) {
      delete payload.think;
      continue;
    }
    if (!response.ok) throw new Error('Ollama could not answer: ' + String(result?.error || 'HTTP ' + response.status).slice(0, 250));
    if (typeof result?.message?.content !== 'string' || !result.message.content.trim()) {
      throw new Error('The model returned no text. Try a different model.');
    }
    return;
  }
}

module.exports = { STARTER_MODEL, pullStarterModel, testLocalModel };
