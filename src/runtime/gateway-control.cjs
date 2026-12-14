'use strict';
/**
 * Desktop → gateway Discord control. The Discord bot lives in the Ramo Web
 * gateway process (src/web/server.cjs); the desktop app only queues
 * proactive messages for it. This module lets the desktop main process
 * probe the gateway's /api/discord surface and, when the gateway is not
 * running, spawn it — so Settings → Discord works from the desktop app
 * exactly like the web Settings toggle (desktop↔web parity).
 *
 * Built-ins only; transport/process dependencies are injectable for tests.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');

let readIntegrationsConfig = null;
try { ({ readConfig: readIntegrationsConfig } = require('./integrations.cjs')); } catch { readIntegrationsConfig = null; }

/** Saved phone settings (Settings → Connections → Phone), when a config path is supplied. Env still wins. */
function webPhoneConfig(deps = {}) {
  if (!deps.configPath || !readIntegrationsConfig) return {};
  try {
    const section = readIntegrationsConfig(deps.configPath).webPhone;
    return section && typeof section === 'object' ? section : {};
  } catch { return {}; }
}

function tailscaleAddress(deps = {}) {
  const env = deps.env || process.env;
  if (env.RAMO_WEB_HOST) return env.RAMO_WEB_HOST;
  if (deps.webHost && /^100\.\d+\.\d+\.\d+$/.test(String(deps.webHost))) return String(deps.webHost);
  const configuredHost = String(webPhoneConfig(deps).host || '').trim();
  if (/^100\.\d+\.\d+\.\d+$/.test(configuredHost)) return configuredHost;
  const exec = deps.execImpl || execFileSync;
  try {
    const out = exec('tailscale', ['ip', '-4'], { encoding: 'utf8', timeout: deps.execTimeoutMs || 5000 });
    const address = String(out).split(/\r?\n/).map((line) => line.trim()).find((line) => /^100\.\d+\.\d+\.\d+$/.test(line));
    if (address) return address;
  } catch { /* fall through to interface scan */ }
  const interfaces = deps.interfaces || os.networkInterfaces();
  for (const list of Object.values(interfaces || {})) {
    for (const entry of list || []) {
      if (entry && entry.family === 'IPv4' && !entry.internal && /^100\.\d+\.\d+\.\d+$/.test(entry.address)) return entry.address;
    }
  }
  return null;
}

function gatewayBaseUrl(deps = {}) {
  const host = tailscaleAddress(deps);
  if (!host) return null;
  const env = deps.env || process.env;
  const configuredPort = Number(webPhoneConfig(deps).port);
  const port = Number(env.RAMO_WEB_PORT) || (Number.isInteger(configuredPort) && configuredPort >= 1 && configuredPort <= 65535 ? configuredPort : 8787);
  return `http://${host}:${port}`;
}

async function httpJson(url, deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return null;
  const timeoutMs = deps.timeoutMs || 3000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (timer.unref) timer.unref();
  try {
    const response = await fetchImpl(url, {
      method: deps.method || 'GET',
      headers: deps.body ? { 'Content-Type': 'application/json' } : undefined,
      body: deps.body ? JSON.stringify(deps.body) : undefined,
      signal: controller.signal,
    });
    let json = null;
    try { json = typeof response.json === 'function' ? await response.json() : null; } catch { json = null; }
    return { status: response.status, json };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function probeDiscord(deps = {}) {
  const baseUrl = gatewayBaseUrl(deps);
  const off = (problem) => ({ gateway: false, configured: false, running: false, connected: false, allowlistCount: 0, problem, baseUrl });
  if (!baseUrl) return off('no-tailscale-address');
  const result = await httpJson(`${baseUrl}/api/discord`, deps);
  if (!result || result.status !== 200 || !result.json) return off('unreachable');
  return {
    gateway: true,
    configured: !!result.json.configured,
    running: !!result.json.running,
    connected: !!result.json.connected,
    allowlistCount: Number(result.json.allowlistCount) || 0,
    problem: null,
    baseUrl,
  };
}

function gatewayScriptCandidates(appDir) {
  return [
    path.join(appDir, 'work', 'web', 'server.cjs'),
    path.join(appDir, '..', '..', 'src', 'web', 'server.cjs'),
    path.join(appDir, '..', '..', '..', '..', 'src', 'web', 'server.cjs'),
  ];
}

function findGatewayScript(appDir, existsSync = fs.existsSync) {
  return gatewayScriptCandidates(appDir).find((candidate) => existsSync(candidate)) || null;
}

function gatewayNodeExe(appDir, existsSync = fs.existsSync) {
  const bundled = path.join(appDir, 'work', 'node', 'node.exe');
  return existsSync(bundled) ? bundled : 'node';
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startDiscord(deps = {}) {
  const sleep = deps.sleep || defaultSleep;
  let probe = await probeDiscord(deps);
  if (probe.gateway) {
    const baseUrl = probe.baseUrl || gatewayBaseUrl(deps);
    const result = await httpJson(`${baseUrl}/api/discord/start`, { ...deps, method: 'POST' });
    if (result && result.status === 200) return { ...(await probeDiscord(deps)), startedDiscord: true, spawnedGateway: false };
    return { ...probe, startedDiscord: false, spawnedGateway: false, problem: 'api-start-failed' };
  }

  const existsSync = deps.existsSync || fs.existsSync;
  const script = deps.appDir ? findGatewayScript(deps.appDir, existsSync) : null;
  if (!script) return { ...probe, startedDiscord: false, spawnedGateway: false, problem: 'gateway-script-not-found' };

  const env = { ...(deps.env || process.env) };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  let stdio = 'ignore';
  let logStream = null;
  if (deps.logFile) {
    try {
      logStream = fs.createWriteStream(deps.logFile, { flags: 'a' });
      stdio = ['ignore', logStream, logStream];
    } catch { stdio = 'ignore'; }
  }
  const spawnImpl = deps.spawnImpl || spawn;
  const child = spawnImpl(gatewayNodeExe(deps.appDir, existsSync), [script], {
    cwd: path.dirname(path.dirname(script)),
    windowsHide: true,
    detached: true,
    stdio,
    env,
  });
  child.unref?.();

  const attempts = deps.probeAttempts || 40;
  for (let i = 0; i < attempts; i++) {
    await sleep(deps.probeDelayMs || 500);
    probe = await probeDiscord(deps);
    if (probe.gateway) break;
  }
  if (!probe.gateway) return { ...probe, startedDiscord: false, spawnedGateway: true, problem: 'gateway-did-not-start' };
  if (probe.configured && !probe.running) {
    const result = await httpJson(`${probe.baseUrl}/api/discord/start`, { ...deps, method: 'POST' });
    if (result && result.status === 200) return { ...(await probeDiscord(deps)), startedDiscord: true, spawnedGateway: true };
    return { ...probe, startedDiscord: false, spawnedGateway: true, problem: 'api-start-failed' };
  }
  return { ...probe, startedDiscord: probe.running, spawnedGateway: true };
}

async function stopDiscord(deps = {}) {
  let probe = await probeDiscord(deps);
  if (!probe.gateway) return { ...probe, stoppedDiscord: false };
  const result = await httpJson(`${probe.baseUrl}/api/discord/stop`, { ...deps, method: 'POST' });
  if (!result || result.status !== 200) return { ...probe, stoppedDiscord: false, problem: 'api-stop-failed' };
  return { ...(await probeDiscord(deps)), stoppedDiscord: true };
}

async function setDiscordPresence(working, deps = {}) {
  const baseUrl = gatewayBaseUrl(deps);
  if (!baseUrl) return false;
  const result = await httpJson(`${baseUrl}/api/discord/presence`, { ...deps, method: 'POST', body: { source: 'desktop', working: !!working } });
  return !!result && result.status === 200;
}

module.exports = {
  tailscaleAddress,
  gatewayBaseUrl,
  webPhoneConfig,
  probeDiscord,
  startDiscord,
  stopDiscord,
  setDiscordPresence,
  gatewayScriptCandidates,
  findGatewayScript,
  gatewayNodeExe,
};
