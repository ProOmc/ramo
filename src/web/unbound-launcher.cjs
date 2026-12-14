'use strict';

// Standalone equivalent of PolyStrata's existing Unbound launcher. The desktop
// app and its ModelManager are untouched; these are the exact executable,
// arguments, config and working directory from run-inkling-inkling-2-mini-
// unbound-v3-iq2_m.bat on the owner’s PC.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const DIRECTORY = 'D:\\PolyStrata\\terminal';
const EXECUTABLE = path.join(DIRECTORY, '.venv', 'Scripts', 'python.exe');
const SERVER = path.join(DIRECTORY, 'serve', 'server.py');
const CONFIG = path.join(DIRECTORY, 'strata-inkling-inkling-2-mini-unbound-v3-iq2_m.json');
const MODEL = 'inkling-unbound-v3';

function models() {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: 8080, path: '/v1/models', timeout: 1800, agent: false }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try {
          const body = JSON.parse(raw);
          if (res.statusCode !== 200 || !Array.isArray(body.data)) return reject(new Error('Port 8080 is not the expected model API.'));
          resolve(body.data);
        } catch (error) { reject(error); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Model API probe timed out.')));
    req.on('error', reject);
  });
}
function state(row) {
  return String(typeof row?.status === 'string' ? row.status : row?.status?.value || '').toLowerCase();
}
function ready(rows) {
  const row = rows.find((entry) => entry.id === MODEL || entry.aliases?.includes(MODEL));
  return !!row && (!state(row) || ['loaded', 'ready', 'running'].includes(state(row)));
}
function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function wake() {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: 8080, path: '/v1/chat/completions', method: 'POST', headers: { 'Content-Type': 'application/json' }, timeout: 300000, agent: false }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('timeout', () => req.destroy(new Error('Unbound wake request timed out.')));
    req.on('error', reject);
    req.end(JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'Reply READY.' }], stream: false, max_tokens: 1, reasoning_effort: 'none' }));
  });
}

function createUnboundLauncher({ onStatus = () => {}, logFile } = {}) {
  let pending = null;
  let child = null;
  async function ensure() {
    if (pending) return pending;
    pending = (async () => {
      let existing = null;
      try { existing = await models(); } catch { /* nothing suitable is listening; start below */ }
      if (existing && ready(existing)) return { started: false, ready: true };
      let started = null;
      if (!existing) {
        for (const file of [EXECUTABLE, SERVER, CONFIG]) if (!fs.existsSync(file)) throw new Error('PolyStrata Unbound launcher is missing: ' + file);
        onStatus('starting', 'Starting Unbound v3 with PolyStrata…');
        const output = logFile ? fs.openSync(logFile, 'a') : 'ignore';
        child = spawn(EXECUTABLE, [SERVER, '--engine', 'strata', '--config', CONFIG, '--port', '8080'], {
          cwd: DIRECTORY, windowsHide: true, shell: false, stdio: ['ignore', output, output],
        });
        if (logFile) fs.closeSync(output);
        started = child;
        child.once('error', (error) => onStatus('error', error.message));
        child.once('exit', () => { if (child === started) child = null; });
      }
      const deadline = Date.now() + 300000;
      let advertised = false, wakeRequested = false;
      while (Date.now() < deadline) {
        if (started && started.exitCode !== null) throw new Error('PolyStrata exited during Unbound startup. See ' + (logFile || 'the PolyStrata log') + '.');
        try {
          const rows = await models();
          advertised = true;
          if (ready(rows)) { onStatus('ready', 'Unbound v3 is ready.'); return { started: !!started, ready: true, pid: started?.pid }; }
          const row = rows.find((entry) => entry.id === MODEL || entry.aliases?.includes(MODEL));
          if (['failed', 'error'].includes(state(row))) throw new Error('Unbound reports ' + state(row) + ' during startup.');
          if (row && ['unloaded', 'sleeping'].includes(state(row)) && !wakeRequested) {
            wakeRequested = true;
            onStatus('loading', 'Loading Unbound v3 weights…');
            await wake();
            continue;
          }
          onStatus('loading', row ? 'Loading Unbound v3 weights…' : 'Waiting for the Unbound model alias…');
        } catch (error) {
          if (error.message.includes('exited') || error.message.includes('reports')) throw error;
          onStatus('loading', advertised ? 'Waiting for Unbound v3 to load…' : 'Starting the PolyStrata API…');
        }
        await wait(900);
      }
      throw new Error('Unbound startup timed out after five minutes.');
    })().finally(() => { pending = null; });
    return pending;
  }
  function close() {
    if (!child || child.exitCode !== null) return;
    if (process.platform === 'win32') spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', shell: false });
    else child.kill('SIGTERM');
    child = null;
  }
  return { ensure, close, get child() { return child; } };
}

module.exports = { createUnboundLauncher, EXECUTABLE, SERVER, CONFIG, MODEL };
