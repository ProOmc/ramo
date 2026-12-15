'use strict';
/**
 * PolyStrata model lifecycle shared by the desktop main process and the
 * web server: ensure a model's server is up and loaded, and unload the
 * previously active PolyStrata model when switching, so two large
 * models are never resident on the 8GB card at once. Servers are the
 * externally configured PolyStrata serve.py instances (same launch
 * shape as the Unbound launcher); unloading uses the server's own
 * POST /unload control endpoint (JSON body, no Origin header).
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

function resolveDirectory() {
  if (process.env.RAMO_POLYSTRATA_DIR) return process.env.RAMO_POLYSTRATA_DIR;
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(local, 'PolyStrata', 'terminal'),
    path.join(os.homedir(), 'PolyStrata', 'terminal'),
    'D:\\PolyStrata\\terminal',
    'C:\\PolyStrata\\terminal',
  ];
  return candidates.find((candidate) => { try { return fs.existsSync(candidate); } catch { return false; } }) || candidates[2];
}

const DIRECTORY = resolveDirectory();
const EXECUTABLE = path.join(DIRECTORY, '.venv', 'Scripts', 'python.exe');
const SERVER = path.join(DIRECTORY, 'serve', 'server.py');

const PROFILES = Object.freeze({
  unbound: {
    id: 'unbound', port: 8080, model: 'inkling-unbound-v3',
    config: path.join(DIRECTORY, 'strata-inkling-inkling-2-mini-unbound-v3-iq2_m.json'),
    label: 'Unbound v3',
  },
  qwen4: {
    id: 'qwen4', port: 8081, model: 'qwen4-35b-a3b',
    config: path.join(DIRECTORY, 'strata-qwen4-35b-a3b-ud-iq2_m.json'),
    label: 'Qwen4 35B-A3B',
  },
});

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function requestJson(port, pathName, { method = 'GET', body = null, timeout = 300000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path: pathName, method, timeout, agent: false,
      headers: payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch { parsed = null; }
        resolve({ status: res.statusCode, body: parsed, raw });
      });
    });
    req.on('timeout', () => req.destroy(new Error('PolyStrata request timed out.')));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function stateOf(row) {
  return String(typeof row?.status === 'string' ? row.status : row?.status?.value || '').toLowerCase();
}

function createPolystrataLifecycle({ logFileFor = null, onStatus = () => {} } = {}) {
  const pending = new Map();
  const children = new Map();

  async function probe(profile) {
    try {
      const res = await requestJson(profile.port, '/v1/models', { timeout: 3000 });
      if (res.status !== 200 || !Array.isArray(res.body?.data)) return null;
      return res.body.data;
    } catch {
      return null;
    }
  }

  function rowReady(rows, profile) {
    const row = rows?.find((entry) => entry.id === profile.model || entry.aliases?.includes(profile.model));
    return !!row && (!stateOf(row) || ['loaded', 'ready', 'running'].includes(stateOf(row)));
  }

  async function loadModel(profile) {
    const res = await requestJson(profile.port, '/load', { method: 'POST', body: {}, timeout: 300000 });
    return res.status >= 200 && res.status < 300;
  }

  async function wake(profile) {
    await requestJson(profile.port, '/v1/chat/completions', {
      method: 'POST', timeout: 300000,
      body: { model: profile.model, messages: [{ role: 'user', content: 'Reply READY.' }], stream: false, max_tokens: 1, reasoning_effort: 'none' },
    });
  }

  async function ensure(key) {
    const profile = PROFILES[key];
    if (!profile) throw new Error('Unknown PolyStrata model: ' + String(key));
    if (pending.has(key)) return pending.get(key);
    const run = (async () => {
      let rows = await probe(profile);
      if (rows && rowReady(rows, profile)) return { started: false, ready: true };
      let started = null;
      if (!rows) {
        for (const file of [EXECUTABLE, SERVER, profile.config]) if (!fs.existsSync(file)) throw new Error('PolyStrata launcher is missing: ' + file);
        onStatus('starting', `Starting ${profile.label} with PolyStrata…`);
        const logFile = logFileFor ? logFileFor(profile) : null;
        const output = logFile ? fs.openSync(logFile, 'a') : 'ignore';
        started = spawn(EXECUTABLE, [SERVER, '--engine', 'strata', '--config', profile.config, '--port', String(profile.port)], {
          cwd: DIRECTORY, windowsHide: true, shell: false, stdio: ['ignore', output, output],
        });
        if (logFile) fs.closeSync(output);
        children.set(key, started);
        started.once('exit', () => { if (children.get(key) === started) children.delete(key); });
      }
      const deadline = Date.now() + 300000;
      let wakeRequested = false;
      while (Date.now() < deadline) {
        if (started && started.exitCode !== null) throw new Error(`PolyStrata exited during ${profile.label} startup.`);
        rows = await probe(profile);
        if (rows) {
          const row = rows.find((entry) => entry.id === profile.model || entry.aliases?.includes(profile.model));
          if (['failed', 'error'].includes(stateOf(row))) throw new Error(`${profile.label} reports ${stateOf(row)} during startup.`);
          if (rowReady(rows, profile)) { onStatus('ready', `${profile.label} is ready.`); return { started: !!started, ready: true, pid: started?.pid }; }
          if (row && ['unloaded', 'sleeping'].includes(stateOf(row)) && !wakeRequested) {
            wakeRequested = true;
            onStatus('loading', `Loading ${profile.label} weights…`);
            const loaded = await loadModel(profile).catch(() => false);
            if (!loaded) await wake(profile).catch(() => {});
            continue;
          }
          onStatus('loading', row ? `Loading ${profile.label} weights…` : `Waiting for the ${profile.label} model alias…`);
        } else {
          onStatus('loading', `Starting the PolyStrata API for ${profile.label}…`);
        }
        await wait(900);
      }
      throw new Error(`${profile.label} startup timed out after five minutes.`);
    })().finally(() => { pending.delete(key); });
    pending.set(key, run);
    return run;
  }

  async function unload(key) {
    const profile = PROFILES[key];
    const owned = children.get(key);
    if (!profile || !owned?.pid || owned.exitCode != null || owned.signalCode != null) {
      return { unloaded: false, skipped: true, reason: 'not-owned' };
    }
    // Never unload a model out from under a live generation in the other
    // frontend (its busy heartbeat stamp says so). Manual unload-all in
    // vram-idle.cjs goes direct and is unaffected.
    try {
      if (logFileFor) {
        const { otherFrontendBusy } = require('./vram-idle.cjs');
        if (otherFrontendBusy(path.dirname(logFileFor(profile)))) {
          return { unloaded: false, skipped: true, reason: 'busy-other-frontend' };
        }
      }
    } catch { /* stamp unreadable: proceed */ }
    const rows = await probe(profile);
    if (owned !== children.get(key) || owned.exitCode != null || owned.signalCode != null ||
        !rows?.some(row => row.id === profile.model || row.aliases?.includes(profile.model))) {
      return { unloaded: false, skipped: true };
    }
    const res = await requestJson(profile.port, '/unload?wait=15', { method: 'POST', body: {}, timeout: 60000 });
    return { unloaded: res.status === 200, status: res.body?.status || res.status };
  }

  async function switchTo(key, opts = {}) {
    for (const other of Object.keys(PROFILES)) {
      if (other === key) continue;
      try { await unload(other); } catch { /* best effort: unload must not block the switch */ }
    }
    if (opts.unloadOnly) return { unloadedOthers: true };
    return ensure(key);
  }

  function close() {
    for (const child of children.values()) {
      if (!child || child.exitCode !== null) continue;
      if (process.platform === 'win32') spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', shell: false });
      else child.kill('SIGTERM');
    }
    children.clear();
  }

  return { ensure, unload, switchTo, close, profiles: PROFILES };
}

module.exports = { createPolystrataLifecycle, PROFILES };
