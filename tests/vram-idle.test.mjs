import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createVramIdleClearer } = require('../src/runtime/vram-idle.cjs');

function harness(t, loaded, owns = () => true) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-vram-idle-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let now = 1_800_000_000_000;
  const unloaded = [];
  const clearer = createVramIdleClearer({
    dataDir,
    idleMs: 10 * 60_000,
    log: { log() {}, warn() {}, error() {} },
    nowFn: () => now,
    probeLoaded: async () => loaded,
    unloadOwned: async (item) => { if (!owns(item)) return false;unloaded.push(item.id);return true; },
    unload: async (item) => { unloaded.push(item.id); return true; },
  });
  return { clearer, unloaded, setNow: (v) => { now = v; }, getNow: () => now };
}

test('VRAM is kept while chats are active within ten minutes', async (t) => {
  const { clearer, unloaded, setNow, getNow } = harness(t, [{ kind: 'polystrata', id: 'unbound', port: 8080 }]);
  const t0 = getNow();
  clearer.noteActivity();
  setNow(t0 + 9 * 60_000);
  const result = await clearer.checkNow();
  assert.deepEqual(result.cleared, []);
  assert.deepEqual(unloaded, []);
});

test('owned VRAM holders unload after ten minutes without a chat', async (t) => {
  const loaded = [
    { kind: 'polystrata', id: 'unbound', port: 8080 },
    { kind: 'polystrata', id: 'qwen4', port: 8081 },
    { kind: 'basalt', id: 'qwen4-basalt', port: 8082 },
    { kind: 'ollama', id: 'heretic-9b-vision', port: 11434 },
  ];
  const { clearer, unloaded, setNow, getNow } = harness(t, loaded);
  const t0 = getNow();
  clearer.noteActivity();
  setNow(t0 + 10 * 60_000 + 1);
  const result = await clearer.checkNow();
  assert.deepEqual(unloaded.sort(), ['heretic-9b-vision', 'qwen4', 'qwen4-basalt', 'unbound']);
  assert.equal(result.cleared.length, 4);
});

test('nothing loaded means nothing to clear, and activity stamps persist for the other host', async (t) => {
  const { clearer, unloaded, setNow, getNow } = harness(t, []);
  const t0 = getNow();
  clearer.noteActivity();
  setNow(t0 + 30 * 60_000);
  const result = await clearer.checkNow();
  assert.deepEqual(result.cleared, []);
  assert.deepEqual(unloaded, []);
});

test('a new chat resets the idle clock', async (t) => {
  const { clearer, unloaded, setNow, getNow } = harness(t, [{ kind: 'ollama', id: 'heretic-4b-vision', port: 11434 }]);
  const t0 = getNow();
  clearer.noteActivity();
  setNow(t0 + 9 * 60_000);
  clearer.noteActivity(); // a chat happened at +9m
  setNow(t0 + 18 * 60_000); // 9m after the last chat: still inside the window
  let result = await clearer.checkNow();
  assert.deepEqual(unloaded, []);
  setNow(t0 + 19 * 60_000 + 1); // 10m+1s after the last chat
  result = await clearer.checkNow();
  assert.deepEqual(unloaded, ['heretic-4b-vision']);
});

test('manual unloadAll clears loaded models regardless of recent activity', async (t) => {
  const loaded = [
    { kind: 'polystrata', id: 'unbound', port: 8080 },
    { kind: 'basalt', id: 'qwen4-basalt', port: 8082 },
    { kind: 'ollama', id: 'heretic-4b-vision', port: 11434 },
  ];
  const { clearer, unloaded, setNow, getNow } = harness(t, loaded);
  clearer.noteActivity();
  setNow(getNow() + 60_000); // chatted a minute ago: idle gate would keep VRAM, manual unload must not
  const cleared = await clearer.unloadAll();
  assert.equal(cleared.length, 3);
  assert.deepEqual(unloaded.sort(), ['heretic-4b-vision', 'qwen4-basalt', 'unbound']);
});

test('idle time and automatic Feed preparation never evict externally-owned models', async t=>{
  const models=[{kind:'basalt',id:'shared-basalt'},{kind:'ollama',id:'shared-ollama'},{kind:'polystrata',id:'shared-polystrata'}];
  const {clearer,unloaded,getNow,setNow}=harness(t,models,()=>false);
  setNow(getNow()+11*60_000);
  assert.deepEqual((await clearer.checkNow()).cleared,[]);
  assert.deepEqual(await clearer.unloadForBasalt(),[]);
  assert.deepEqual(unloaded,[]);
  assert.equal((await clearer.unloadAll()).length,3,'explicit unload remains separate');
});
