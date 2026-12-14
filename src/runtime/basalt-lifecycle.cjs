'use strict';
/**
 * Basalt Qwen4 lifecycle, sibling to polystrata-lifecycle.cjs: ensure the
 * externally configured Basalt serve process is up and loaded, and stop
 * it again when another large model is selected. Basalt's Qwen4 pack is
 * near the 8GB card's limit (~7.9GB peak) and cannot coexist with Unbound
 * (~6.1GB resident), so switching always stops the other side first.
 *
 * Basalt's launcher requires Python 3.12+, so the serve command pins a
 * Python 3.13 install when one is found. Install locations are detected
 * (environment first, then the standard per-user locations, then any
 * versioned Basalt folder under the user's Basalt directory); when
 * nothing is found the lifecycle simply reports the missing launcher.
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

function firstExisting(candidates) {
  return candidates.find((candidate) => { try { return !!candidate && fs.existsSync(candidate); } catch { return false; } }) || null;
}

function resolveBasaltExe() {
  if (process.env.RAMO_BASALT_EXE) return process.env.RAMO_BASALT_EXE;
  const dir = path.join(os.homedir(), 'Basalt');
  const preferred = path.join(dir, 'basalt-v0.7.3-windows-x64', 'bin', 'basalt.exe');
  const found = firstExisting([preferred]);
  if (found) return found;
  try {
    for (const entry of fs.readdirSync(dir).sort().reverse()) {
      const candidate = path.join(dir, entry, 'bin', 'basalt.exe');
      if (firstExisting([candidate])) return candidate;
    }
  } catch { /* no Basalt directory: report the preferred path as missing */ }
  return preferred;
}

function resolveBasaltPython() {
  if (process.env.RAMO_BASALT_PYTHON) return process.env.RAMO_BASALT_PYTHON;
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const preferred = path.join(local, 'Programs', 'Python', 'Python313', 'python.exe');
  return firstExisting([
    preferred,
    path.join(local, 'Programs', 'Python', 'Python312', 'python.exe'),
    path.join(local, 'Programs', 'Python', 'Python311', 'python.exe'),
  ]) || preferred;
}

const PROFILE = Object.freeze({
  id: 'qwen4basalt',
  port: 8082,
  model: 'Qwen4-35B-A3B-NVFP4.basalt',
  exe: resolveBasaltExe(),
  config: process.env.RAMO_BASALT_CONFIG || path.join(os.homedir(), 'Basalt', 'basalt_config.json'),
  python: resolveBasaltPython(),
  label: 'Qwen 4 35B (Basalt)',
});

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/** The model family every Qwen4 pack on Basalt advertises. */
const MODEL_FAMILY = 'Qwen4-35B-A3B';

/**
 * Whether a /v1/models row is this lifecycle's Basalt model. Packs advertise
 * the full pack name, the short family id, or a variant tag such as
 * "Qwen4-35B-A3B-Unbound v1.1" (which broke the old exact/prefix match and
 * made ensure() time out on a ready server).
 */
function matchesBasaltRow(profileModel, entry) {
  if (!entry?.id) return false;
  return entry.id === profileModel
    || entry.aliases?.includes(profileModel)
    || profileModel.startsWith(entry.id)
    || entry.id.startsWith(MODEL_FAMILY);
}

function createBasaltLifecycle({ logFileFor = null, onStatus = () => {}, spawnProcess = spawn } = {}) {
  const profile = PROFILE;
  let pending = null;
  let child = null;

  async function probe() {
    try {
      const res = await new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port: profile.port, path: '/v1/models', timeout: 3000, agent: false }, (response) => {
          let raw = '';
          response.on('data', (chunk) => { raw += chunk; });
          response.on('end', () => {
            try { resolve({ status: response.statusCode, body: JSON.parse(raw) }); }
            catch { resolve({ status: response.statusCode, body: null }); }
          });
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('Basalt probe timed out.')));
      });
      if (res.status !== 200 || !Array.isArray(res.body?.data)) return null;
      return res.body.data;
    } catch {
      return null;
    }
  }

  // The server advertises the full pack name, the short "Qwen4-35B-A3B",
  // or a variant tag such as "Qwen4-35B-A3B-Unbound v1.1" depending on the
  // pack and launch mode; all of them start with the model family.
  const rowMatches = (entry) => matchesBasaltRow(profile.model, entry);
  function rowState(rows) {
    const row = rows?.find(rowMatches);
    if (!row) return null;
    return String(typeof row.status === 'string' ? row.status : row.status?.value || '').toLowerCase();
  }
  const inactive = ['unloaded','sleeping','stopped'];
  const rowReady = (rows) => {
    const state = rowState(rows);
    return state !== null && state !== '' ? !['starting', 'loading', 'failed', 'error', ...inactive].includes(state) : !!rows?.some(rowMatches);
  };

  async function requireReady(){
    const rows=await probe();
    if(!rowReady(rows))throw Error('Start Qwen4 35B (Basalt) manually before assigning work.');
    return {ready:true};
  }

  async function ensure({signal,beforeStart,onProgress=onStatus} = {}) {
    signal?.throwIfAborted();
    if (pending) return pending;
    let started = null;
    pending = (async () => {
      let rows = await probe();
      signal?.throwIfAborted();
      if (rowReady(rows)) return { started: false, ready: true };
      let launchError;
      if (!rows || inactive.includes(rowState(rows))) {
        for (const file of [profile.exe, profile.config, profile.python]) {
          if (!fs.existsSync(file)) throw new Error('Basalt launcher is missing: '+file);
        }
        await beforeStart?.();
        signal?.throwIfAborted();
        if (rows) {
          const result = await stopExternal();
          if (!result.stopped) throw Error('Could not restart the inactive Basalt server.');
          signal?.throwIfAborted();
        }
        onProgress('starting','Starting '+profile.label+'…');
        const logFile = logFileFor ? logFileFor(profile) : null;
        const output = logFile ? fs.openSync(logFile, 'a') : 'ignore';
        try {
          const env = { ...process.env, PATH: path.dirname(profile.python)+';'+(process.env.PATH || '') };
          started = spawnProcess(profile.exe,['serve','--config',profile.config,'--python',profile.python],{
            cwd:path.dirname(profile.config),windowsHide:true,shell:false,stdio:['ignore',output,output],env,
          });
        } finally {
          if (logFile) fs.closeSync(output);
        }
        child = started;
        started.once('error',error=>{launchError=error;if(child===started)child=null});
        started.once('exit',()=>{if(child===started)child=null});
      }
      const deadline = Date.now()+300000;
      while (Date.now()<deadline) {
        signal?.throwIfAborted();
        if (launchError) throw launchError;
        if (started && started.exitCode !== null) throw Error('Basalt exited during '+profile.label+' startup.');
        rows = await probe();
        signal?.throwIfAborted();
        const state = rowState(rows);
        // 'unloaded'/'sleeping' can be the row's first state right after spawn,
        // before weights begin loading (seen on a fresh start); only a real
        // failure aborts. The deadline still bounds a server that never loads.
        if (['failed','error'].includes(state)) throw Error(profile.label+' reports '+state+' during startup.');
        if (rowReady(rows)) return {started:!!started,ready:true,pid:started?.pid};
        onProgress('loading','Loading '+profile.label+'…');
        await wait(900);
      }
      throw Error(profile.label+' startup timed out after five minutes.');
    })().catch(async error=>{
      if (started && child === started) await stop();
      throw error;
    }).finally(()=>{pending=null});
    return pending;
  }

  async function stop() {
    if (!child || child.exitCode !== null) return { stopped: false, external: true };
    const target = child;
    child = null;
    if (process.platform === 'win32') {
      await new Promise((resolve) => {
        const killer = spawnProcess('taskkill.exe', ['/PID', String(target.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', shell: false });
        killer.once?.('exit', resolve);
        killer.once?.('error', resolve);
        setTimeout(resolve, 5000);
      });
    } else {
      try { target.kill('SIGTERM'); } catch { /* already gone */ }
    }
    return { stopped: true };
  }

  function killPortOwner(port) {
    return new Promise((resolve) => {
      execFile('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true }, (error, stdout) => {
        if (error || !stdout) return resolve(false);
        const match = stdout.split(/\r?\n/).find((line) => line.includes(`:${port} `) && line.includes('LISTENING'));
        const pid = match && /(\d+)\s*$/.exec(match.trim())?.[1];
        if (!pid) return resolve(false);
        execFile('taskkill.exe', ['/PID', pid, '/T', '/F'], { windowsHide: true }, (killError) => resolve(!killError));
      });
    });
  }

  /**
   * Stop Basalt even when this process did not start it (orphan from a dead
   * parent, or started by the other frontend). Used on model switches and
   * manual unload, where exclusivity matters more than ownership: Basalt
   * cannot sit next to another large model on the 8GB card.
   */
  async function stopExternal() {
    if (child && child.exitCode === null) return stop();
    // Never kill a Basalt that belongs to a live generation in the other
    // frontend: its busy heartbeat stamp says so.
    try {
      if (logFileFor) {
        const { otherFrontendBusy } = require('./vram-idle.cjs');
        if (otherFrontendBusy(path.dirname(logFileFor(profile)))) {
          return { stopped: false, external: true, reason: 'busy-other-frontend' };
        }
      }
    } catch { /* stamp unreadable: proceed with the eviction */ }
    const rows = await probe();
    if (!rows) return { stopped: false, external: true, reason: 'not-running' };
    const stopped = await killPortOwner(profile.port);
    return { stopped, external: true };
  }

  function close() {
    if (child && child.exitCode === null) {
      if (process.platform === 'win32') spawnProcess('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', shell: false });
      else { try { child.kill('SIGTERM'); } catch { /* already gone */ } }
    }
    child = null;
  }

  return { requireReady, ensure, stop, stopExternal, close, probe, profile };
}

module.exports = { createBasaltLifecycle, matchesBasaltRow, BASALT_PROFILE: PROFILE };
