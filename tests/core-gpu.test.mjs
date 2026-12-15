import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGpuMonitor, gpuStatus, ollamaDevice } from '../src/web/gpu-telemetry.cjs';
import { windowsRows } from '../src/web/windows-gpus.cjs';
import { createRamoWeb } from '../src/web/server.cjs';

const nv = 'GPU-abc, Smaller GPU, 95, 4000, 4096, 73\nGPU-def, Bigger GPU, 0, 0, 12288, [N/A]';
const igpu = { name: 'Intel UHD', luid: 'luid_0x00000000_0x000000a1', bytes: 128 * 2 ** 20 };
const dgpu = { name: 'AMD Radeon RX', luid: 'luid_0x00000000_0x000000f3', bytes: 16 * 2 ** 30 };
const memory = [
  { name: igpu.luid + '_phys_0', used: 32 * 2 ** 20 },
  { name: dgpu.luid + '_phys_0', used: 5 * 2 ** 30 },
];
const engine = (pid, adapter, engineIndex, load) => ({
  name: 'pid_' + pid + '_' + adapter.luid + '_phys_0_eng_' + engineIndex + '_engtype_3D', load,
});
const engines = [engine(100, igpu, 0, 92), engine(111, dgpu, 0, 18), engine(222, dgpu, 0, 11), engine(111, dgpu, 1, 9)];

test('primary is stable under adapter reordering and unrelated load; one Ollama compute adapter overrides only for a local task', async () => {
  let now = 1000;
  let nvidiaCalls = 0, processCalls = 0;
  const monitor = createGpuMonitor({ platform:'linux', clock:()=>now, run:async (exe, args) => {
    if (args[0].startsWith('--query-compute-apps=')) {
      processCalls++;
      return 'GPU-abc, C:\\Program Files\\Ollama\\ollama.exe\nGPU-def, game.exe';
    }
    nvidiaCalls++;
    return nv;
  }});
  const [idle, cloud] = await Promise.all([monitor(), monitor('api')]);
  assert.equal(nvidiaCalls, 1);
  assert.equal(processCalls, 0);
  assert.equal(cloud.name, 'Bigger GPU');
  assert.equal(cloud.utilization, 0);
  assert.equal(cloud.memoryUsed, 0);
  assert.equal(cloud.temperature, undefined);
  assert.deepEqual(cloud, idle);
  assert.equal(gpuStatus(() => nv.split('\n').reverse().join('\n')).name, idle.name);
  const local = await monitor('ollama');
  assert.equal(local.name, 'Smaller GPU');
  assert.equal(local.selection, 'ollama');
  assert.equal((await monitor('api')).selection, 'primary');
  assert.equal((await monitor('api')).name, 'Bigger GPU');
  assert.equal(processCalls, 1);
  assert.doesNotMatch(JSON.stringify(local), /GPU-abc|ollama\.exe|Program Files/);
  assert.equal(ollamaDevice('GPU-abc, ollama\nGPU-def, ollama_llama_server.exe'), undefined);
  now += 5200;
  assert.equal((await monitor()).checkedAt, now);
  assert.equal(nvidiaCalls, 2);
});

test('Windows AMD, Intel and NVIDIA: assign per-engine and dedicated counters by LUID, never by order or shared memory', async () => {
  const monitor = createGpuMonitor({ platform:'win32', arch:'ia32', run:async (exe, args) => {
    if (exe.endsWith('nvidia-smi.exe')) return nv;
    assert.match(exe, /Sysnative.*powershell\.exe$/);
    assert.ok(args.includes('-NoProfile'));
    return JSON.stringify({adapters:[igpu,dgpu], memory, engines});
  }});
  const gpu = await monitor();
  assert.equal(gpu.name, dgpu.name);
  assert.equal(gpu.memoryTotal, 16384);
  assert.equal(gpu.memoryUsed, 5120);
  assert.equal(gpu.utilization, 29);
  assert.equal(gpu.temperature, undefined);
  const rows = windowsRows([{...igpu,bytes:0}, {name:'Unknown display'}], {memory, engines});
  assert.equal(rows[0].utilization, 92);
  assert.equal(rows[0].memoryUsed, undefined);
  assert.equal(rows[0].memoryTotal, undefined);
  assert.equal(rows[1].utilization, undefined);
});

test('partial driver data, stale hardware and missing counters never invent zeroes or a full gauge', async () => {
  assert.equal(gpuStatus(() => 'GPU, 23, 2049, 2048, 62').memoryUsed, undefined);
  assert.equal(gpuStatus(() => 'GPU, 101, N/A, 0, -1').available, false);
  const [gpu] = windowsRows([dgpu], { memory: [memory[0]], engines: [engines[0]] });
  assert.equal(gpu.utilization, undefined);
  assert.equal(gpu.memoryUsed, undefined);
  let now = 1000;
  const monitor = createGpuMonitor({ platform:'win32', clock:()=>now, run:async exe => {
    if (exe.endsWith('nvidia-smi.exe') && now === 1000) return nv;
    throw new Error('unavailable');
  }});
  assert.equal((await monitor()).available, true);
  now += 5500;
  const unavailable = await monitor();
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.memoryUsed, undefined);
});

test('desktop gateway and phone API return the same device sample without starting inference', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ramo-gpu-'));
  const gpu = gpuStatus(() => nv);
  const {server} = createRamoWeb({
    dataDir:join(root, 'work'), modelPresets:[{id:'api:fixture',kind:'api', model:'fixture', label:'Fixture'}],
    gpuMonitor:async () => gpu,
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const get = async route => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + route);
      assert.ok(response.ok, route);
      return response.json();
    };
    const core = await get('/api/core');
    assert.equal(core.task, null);
    assert.equal(core.gpu.name, 'Bigger GPU');
    assert.equal(core.models[0].kind, 'api');
    assert.ok(core.observedAt >= gpu.checkedAt);
    const {observedAt, ...settingsGpu} = await get('/api/gpu');
    assert.ok(observedAt >= gpu.checkedAt);
    assert.deepEqual(core.gpu, settingsGpu);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(root, {recursive:true, force:true});
  }
});

test('an unavailable driver immediately falls back to Windows, without confusing labels or waiting for the next poll', async () => {
  let now = 1000;
  const local = {...dgpu, name:'NVIDIA RTX Laptop', vendor:0x10de};
  const monitor = createGpuMonitor({ platform:'win32', clock:() => now, run:async (exe) => {
    if (exe.endsWith('powershell.exe')) return JSON.stringify({adapters:[igpu,local], memory, engines});
    if (now === 1000) return 'GPU-123, GeForce RTX Laptop, 33, 5120, 16300, 45';
    throw new Error('Driver reset');
  }});
  assert.equal((await monitor()).temperature, 45);
  now += 5500;
  const fallback = await monitor();
  assert.equal(fallback.name, local.name);
  assert.equal(fallback.source, 'Windows');
  assert.equal(fallback.memoryUsed, 5120);
  assert.equal(fallback.temperature, undefined);
});
