'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { ensure, discover, connect, location } = require('./agent-controller.cjs');
const { childExited, waitForChildExit } = require('./owned-child.cjs');

function installation(dir, platform = process.platform) {
  const absolute = path.resolve(dir);
  return platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function createDesktopGateway(root, appDir, deps = {}) {
  const discoverAgent = deps.discover || discover;
  const ensureAgent = deps.ensure || ensure;
  const request = deps.connect || connect;
  const settle = deps.graceMs ?? 12000;
  const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  const readRecord = deps.readRecord || (() => {
    try { return JSON.parse(fs.readFileSync(location(root), 'utf8')); } catch { return null; }
  });
  const owner = { install: installation(appDir), launchId: randomUUID() };
  const startup = new AbortController();
  let pending, child, last, quit;
  function info() {
    if (startup.signal.aborted) return Promise.reject(new Error('Ramo is shutting down.'));
    return pending ||= ensureAgent(root, appDir, {
      desktopOwner: owner, signal: startup.signal,
      onSpawn: (process) => { child = process; },
    }).then(record => { last = record; return record; }).finally(() => { pending = null; });
  }
  const ours = (record) => record?.owner?.install === owner.install
    && typeof record.owner.launchId === 'string' && record.owner.launchId.length > 0;
  async function finishAdopted(record) {
    // An earlier desktop instance owns the original child handle. Wait for
    // its manifest to disappear, but never use that manifest to signal it.
    const deadline = Date.now() + settle;
    for (;;) {
      const saved = readRecord();
      if (!saved || saved.pid !== record.pid || saved.token !== record.token) return 'stopped';
      const remaining = deadline - Date.now();
      if (remaining <= 0) return 'unconfirmed';
      await wait(Math.min(75, remaining));
    }
  }
  async function close({ explicit = false } = {}) {
    // Limits new starts before we look for an already running service.
    startup.abort();
    const record = await discoverAgent(root).catch(() => null);
    let ownsHandle = false;
    if (ours(record)) {
      ownsHandle = record.owner.launchId === owner.launchId && child?.pid === record.pid;
      try {
        const result = await request(record, '/api/service/quit', { desktopClose: !explicit });
        if (result?.kept === true) return 'kept';
        if (result?.ok !== true) throw new Error('Ramo did not acknowledge shutdown.');
        if (!ownsHandle) return finishAdopted(record);
        if (await waitForChildExit(child, settle)) return 'stopped';
      } catch (error) {
        // A temporarily unreachable background service may still be doing
        // opted-in phone/scheduled work. Only explicit Quit can force it.
        if (!explicit || !ownsHandle) throw error;
      }
    } else if (record) {
      return 'external';
    } else if (child && !childExited(child) && !last) {
      // The desktop quit before its own spawn ever advertised a service.
      // Give a healthy startup a chance to register and stop normally.
      const deadline = Date.now() + (deps.startupGraceMs ?? 1600);
      let appeared = null;
      do {
        if (childExited(child)) return 'stopped';
        await wait(75);
        appeared = await discoverAgent(root).catch(() => null);
      } while (!appeared && Date.now() < deadline);
      if (appeared) {
        if (!ours(appeared)) return 'external';
        try {
          const result = await request(appeared, '/api/service/quit', { desktopClose: !explicit });
          if (result?.kept === true) return 'kept';
          if (result?.ok !== true) return 'unconfirmed';
          if (appeared.owner.launchId !== owner.launchId || appeared.pid !== child.pid) return finishAdopted(appeared);
          if (await waitForChildExit(child, settle)) return 'stopped';
        } catch (error) { if (!explicit || appeared.owner.launchId !== owner.launchId || appeared.pid !== child.pid) throw error; }
      }
      // If the parent's IPC vanishes while the child is still booting,
      // the child checks its own background leases once startup has settled.
      // Never use a startup timeout as evidence that there are no leases.
      if (!appeared && !explicit) return 'deferred';
      ownsHandle = !appeared || (appeared.owner.launchId === owner.launchId && appeared.pid === child.pid);
    } else if (explicit && child && !childExited(child) && last?.owner?.launchId === owner.launchId && last.pid === child.pid) {
      ownsHandle = true;
    }
    // Use Node's own child handle, never taskkill by image name, port or
    // discovered PID. The service's worker gets its IPC disconnect on exit.
    if (ownsHandle && !childExited(child)) {
      child.kill('SIGKILL');
      return await waitForChildExit(child, 1800) ? 'stopped' : 'unconfirmed';
    }
    return 'not-running';
  }
  return { info, quit: options => quit ||= close(options) };
}

module.exports = { createDesktopGateway };
