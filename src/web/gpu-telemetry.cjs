'use strict';

const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const { windowsScript, windowsRows } = require('./windows-gpus.cjs');

const execute = promisify(execFile);
const csv = '--format=csv,noheader,nounits';
const fields = 'name,utilization.gpu,memory.used,memory.total,temperature.gpu';
const bounded = (value, limit = Infinity) => {
  if (!/^\d+(?:\.\d+)?$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number <= limit ? number : undefined;
};

function nvidiaRows(output) {
  const rows = [];
  for (const line of String(output).trim().split(/\r?\n/)) {
    const parts = line.split(',').map(value => value.trim());
    const id = /^GPU-[\da-f-]+$/i.test(parts[0]) ? parts.shift() : undefined;
    if (parts.length < 5) continue;
    const name = parts.slice(0, -4).join(', ').replace(/^"|"$/g, '');
    if (!name) continue;
    const [load, used, total, temp] = parts.slice(-4);
    const memoryTotal = bounded(total) || undefined;
    rows.push({
      id, name, source: 'NVIDIA driver', utilization: bounded(load, 100),
      memoryTotal, memoryUsed: bounded(used, memoryTotal), temperature: bounded(temp, 150),
    });
  }
  return rows;
}

// A compute process can guide selection, not prove that any given model is
// resident. Ambiguous/split runners leave the default hardware order intact.
function ollamaDevice(output) {
  const devices = new Set();
  for (const line of String(output).split(/\r?\n/)) {
    const [id, ...name] = line.split(',');
    const executable = path.win32.basename(name.join(',').trim().replace(/^"|"$/g, ''));
    if (/^GPU-[\da-f-]+$/i.test(id.trim()) && /^(?:ollama|ollama_llama_server)(?:\.exe)?$/i.test(executable)) {
      devices.add(id.trim());
    }
  }
  return devices.size === 1 ? [...devices][0] : undefined;
}

const hasCounter = row => [row.utilization, row.memoryUsed, row.memoryTotal, row.temperature].some(Number.isFinite);
const discrete = row => /geforce|quadro|\brtx\b|radeon (?:rx|pro)|arc(?:\(tm\))?\s+[ab]\d{3}/i.test(row.name);

function selectGpu(rows, checkedAt, runtimeDevice) {
  const runtime = runtimeDevice && rows.find(row => row.id === runtimeDevice && hasCounter(row));
  // Avoid oscillating between cards based on load or free memory. Prefer
  // dedicated capacity, then known discrete hardware, then useful telemetry.
  const performanceAdapter = row => row.memoryTotal >= 1024 || discrete(row);
  const chosen = runtime || [...rows].sort((a, b) =>
    Number(performanceAdapter(b)) - Number(performanceAdapter(a)) ||
    (b.memoryTotal || 0) - (a.memoryTotal || 0) ||
    Number(discrete(b)) - Number(discrete(a)) ||
    Number(hasCounter(b)) - Number(hasCounter(a)) ||
    (a.id || a.name).localeCompare(b.id || b.name)
  )[0];
  if (!chosen || !hasCounter(chosen)) {
    return { available: false, name: chosen?.name, reason: 'GPU counters are unavailable.' };
  }
  const { name, utilization, memoryUsed, memoryTotal, temperature, source } = chosen;
  // No process names, UUIDs, adapter identifiers, diagnostics or command lines
  // cross the gateway. Counters always refer to this entire device.
  return { available: true, name, utilization, memoryUsed, memoryTotal, temperature, source,
    selection: runtime ? 'ollama' : 'primary', checkedAt };
}

// Legacy synchronous API for callers supplying their own NVIDIA command.
function gpuStatus(run = execFileSync) {
  try {
    const output = run('nvidia-smi', ['--query-gpu=' + fields, csv], {encoding:'utf8',timeout:3000,windowsHide:true});
    return selectGpu(nvidiaRows(output), Date.now());
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function createGpuMonitor({ platform = process.platform, arch = process.arch, env = process.env,
  clock = Date.now, run = async (exe, args, timeout) => (await execute(exe, args, { timeout, windowsHide:true })).stdout } = {}) {
  const windows = platform === 'win32';
  const system = path.win32.join(env.SystemRoot || 'C:\\Windows', arch === 'ia32' ? 'Sysnative' : 'System32');
  const drivers = windows ? [
    path.win32.join(system, 'nvidia-smi.exe'),
    path.win32.join(env.ProgramW6432 || env.ProgramFiles || 'C:\\Program Files', 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'),
  ] : ['nvidia-smi'];
  const powershell = path.win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let inventory, sample, pending;
  async function nvidia() {
    for (const driver of drivers) {
      try {
        const rows = nvidiaRows(await run(driver, ['--query-gpu=uuid,' + fields, csv], 2500));
        if (rows.length) return { rows, driver };
      } catch { /* try the alternate installation path */ }
    }
    return { rows: [] };
  }
  async function windowsGpus(forceCounters = false) {
    if (!windows) return [];
    const refresh = !inventory || clock() - inventory.at > 120000;
    // Skip repeated PowerShell startup on the common NVIDIA + integrated
    // system. Still rediscover after hotplug, and fall back if SMI disappears.
    if (!forceCounters && !refresh && inventory.skipCounters) return [];
    try {
      const result = JSON.parse(String(await run(powershell, [
        '-NoProfile', '-NonInteractive', '-Command', windowsScript(refresh),
      ], 4500)).replace(/^\uFEFF/, ''));
      if (refresh) inventory = { adapters: result.adapters || [], at: clock() };
      return windowsRows(inventory.adapters, result);
    } catch {
      if (refresh) inventory = { adapters: [], at: clock() };
      return [];
    }
  }
  async function collect() {
    const checkedAt = clock();
    const [nv, snapshots] = await Promise.all([nvidia(), windowsGpus()]);
    // Restore the fallback in the same poll if the preferred driver went away.
    const adapters = inventory?.skipCounters && !nv.rows.some(hasCounter) ? await windowsGpus(true) : snapshots;
    if (inventory) {
      inventory.skipCounters = nv.rows.some(hasCounter) && inventory.adapters.every(a =>
        a.vendor === 0x10de || (a.bytes != null && a.bytes < 2 ** 30 && !discrete(a)));
    }
    // Never attach Windows counters to a driver row by ordinal or similar load.
    const driverRows = nv.rows.filter(hasCounter);
    const allNvidiaCovered = driverRows.length >= adapters.filter(a => a.vendor === 0x10de).length;
    const other = adapters.filter(a =>
      !(a.vendor === 0x10de && allNvidiaCovered) &&
      !driverRows.some(row => row.name.toLowerCase() === a.name.toLowerCase()));
    const rows = [...driverRows, ...other];
    return { rows: rows.length ? rows : nv.rows, driver: nv.driver, checkedAt };
  }
  return async function read(activeKind) {
    if (!sample || clock() - sample.checkedAt >= 5000 || clock() < sample.checkedAt) {
      pending ??= collect().then(value => { sample = value; }).finally(() => { pending = null; });
      await pending;
    }
    const current = sample;
    let runtimeDevice;
    if (activeKind === 'ollama' && current.driver && current.rows.length > 1) {
      current.runtime ??= run(current.driver, ['--query-compute-apps=gpu_uuid,process_name', csv], 1500)
        .then(ollamaDevice).catch(() => undefined);
      runtimeDevice = await current.runtime;
    }
    return selectGpu(current.rows, current.checkedAt, runtimeDevice);
  };
}

module.exports = { gpuStatus, createGpuMonitor, nvidiaRows, selectGpu, ollamaDevice };
