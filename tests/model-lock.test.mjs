/**
 * Cross-frontend model-call lock: one local model read at a time, stale
 * stamps from a dead holder are taken over, and a stopped task stops waiting.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createModelLock } = require('../src/runtime/model-lock.cjs');

function tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'model-call.lock');
}

test('a second holder waits until the first releases', async (t) => {
  const file = tmpFile(t);
  const first = createModelLock({ file, heartbeatMs: 20, pollMs: 10 });
  const second = createModelLock({ file, heartbeatMs: 20, pollMs: 10 });
  await first.acquire();
  let secondHeld = false;
  const waiting = second.acquire().then(() => { secondHeld = true; });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(secondHeld, false, 'the second call waits while the first holds the lock');
  first.release();
  await waiting;
  assert.equal(secondHeld, true);
  second.release();
  assert.equal(fs.existsSync(file), false, 'release removes the lock file');
});

test('a stale lock from a dead holder is taken over', async (t) => {
  const file = tmpFile(t);
  fs.writeFileSync(file, '{"pid":1}');
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(file, old, old);
  const lock = createModelLock({ file, staleMs: 1000, pollMs: 10 });
  await lock.acquire();
  assert.equal(fs.existsSync(file), true);
  lock.release();
});

test('an aborted waiter stops waiting', async (t) => {
  const file = tmpFile(t);
  const holder = createModelLock({ file, heartbeatMs: 20, pollMs: 10 });
  await holder.acquire();
  const controller = new AbortController();
  const waiter = createModelLock({ file, heartbeatMs: 20, pollMs: 10 });
  const pending = waiter.acquire(controller.signal);
  controller.abort();
  await assert.rejects(pending, /Cancelled/);
  holder.release();
});

test('a stale-stolen holder cannot release the successor lock', async (t) => {
  const file = tmpFile(t);
  const first = createModelLock({ file, heartbeatMs: 3600000, pollMs: 10, staleMs: 1000 });
  await first.acquire();
  const stale = new Date(Date.now() - 120000);
  fs.utimesSync(file, stale, stale);
  const second = createModelLock({ file, heartbeatMs: 3600000, pollMs: 10, staleMs: 1000 });
  await second.acquire();
  first.release();
  assert.equal(fs.existsSync(file), true, 'successor lock survives the original holder release');
  second.release();
  assert.equal(fs.existsSync(file), false, 'owner release still removes its own lock');
});
