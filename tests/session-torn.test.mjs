/**
 * A session file whose last line was torn by a killed append must still
 * open: valid entries survive instead of the whole chat bricking. No model.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { WorkService } = require('../app/work/service.cjs');

const chunk = (onChunk, text) => onChunk({ choices: [{ delta: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });

function findSessionFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findSessionFiles(full));
    else if (entry.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

test('a torn final session line is skipped on reopen instead of bricking the chat', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-session-torn-'));
  const cwd = path.join(tmp, 'project');
  fs.mkdirSync(cwd);
  const dataDir = path.join(tmp, 'data');
  const model = { id: 'fixture', model: 'fixture', label: 'Fixture', context: 16384 };
  const service = new WorkService({
    appDir: path.resolve('app'), dataDir, models: async () => [model], hostTool: async () => ({ ok: true }),
    chat: async (_m, _body, { onChunk }) => chunk(onChunk, 'Hello back.'),
  });
  t.after(async () => { await service.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  await service.request('open', { cwd, trusted: true, permission: 'full', mode: 'project', model: 'fixture' });
  const before = await service.request('prompt', { text: 'hello torn test', model: 'fixture' });
  const sessionId = before.sessionId;
  assert.ok(sessionId, 'prompt returns the session id');

  const file = findSessionFiles(dataDir).find((f) => fs.readFileSync(f, 'utf8').includes('hello torn test'));
  assert.ok(file, 'session file written');
  fs.appendFileSync(file, '\n{"type":"message","id":"torn');

  const reopened = await service.request('open', { cwd, trusted: true, permission: 'full', mode: 'project', model: 'fixture', sessionId });
  assert.ok(
    reopened.messages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes('hello torn test')),
    'valid entries survive a torn tail line',
  );
});
