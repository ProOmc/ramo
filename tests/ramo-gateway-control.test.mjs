import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  tailscaleAddress, gatewayBaseUrl, probeDiscord, startDiscord, stopDiscord, setDiscordPresence,
  findGatewayScript, gatewayScriptCandidates, gatewayNodeExe,
} = require('../src/runtime/gateway-control.cjs');

function fakeGateway(state) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    calls.push({ url, method });
    if (!state.up) throw new Error('ECONNREFUSED');
    if (url.endsWith('/api/discord/start') && method === 'POST') { state.running = true; state.connected = true; }
    if (url.endsWith('/api/discord/stop') && method === 'POST') { state.running = false; state.connected = false; }
    return { status: 200, json: async () => ({ configured: state.configured, running: state.running, connected: state.connected, allowlistCount: 1 }) };
  };
  return { calls, fetchImpl };
}

function baseDeps(state, extra = {}) {
  const gateway = fakeGateway(state);
  const spawned = [];
  const deps = {
    env: {},
    execImpl: () => '100.101.2.3\n',
    fetchImpl: gateway.fetchImpl,
    sleep: async () => {},
    appDir: 'C:\\fake\\app',
    existsSync: () => true,
    spawnImpl: (cmd, args, opts) => {
      spawned.push({ cmd, args, opts });
      state.up = true;
      return { unref() {} };
    },
    ...extra,
  };
  return { deps, calls: gateway.calls, spawned };
}

test('tailscaleAddress honors RAMO_WEB_HOST, parses tailscale ip output, and falls back to interfaces', () => {
  assert.equal(tailscaleAddress({ env: { RAMO_WEB_HOST: '100.55.0.9' } }), '100.55.0.9');
  assert.equal(
    tailscaleAddress({ env: {}, execImpl: () => '192.168.1.5\n100.101.2.3\nfd7a::1\n' }),
    '100.101.2.3',
  );
  assert.equal(
    tailscaleAddress({
      env: {},
      execImpl: () => { throw new Error('tailscale missing'); },
      interfaces: {Ethernet: [{ family: 'IPv4', internal: false, address: '192.168.1.5' }], Tailscale: [{ family: 'IPv4', internal: false, address: '100.99.0.1' }]},
    }),
    '100.99.0.1',
  );
});

test('gatewayBaseUrl uses the tailscale address and RAMO_WEB_PORT override', () => {
  assert.equal(gatewayBaseUrl({ env: {}, execImpl: () => '100.101.2.3\n' }), 'http://100.101.2.3:8787');
  assert.equal(gatewayBaseUrl({ env: { RAMO_WEB_PORT: '9999' }, execImpl: () => '100.101.2.3' }), 'http://100.101.2.3:9999');
});

test('probeDiscord reports unreachable gateway and maps a live status payload', async () => {
  const down = { up: false, configured: true, running: false, connected: false };
  const { deps } = baseDeps(down);
  const off = await probeDiscord(deps);
  assert.equal(off.gateway, false);
  assert.equal(off.problem, 'unreachable');

  const up = { up: true, configured: true, running: true, connected: true };
  const { deps: deps2 } = baseDeps(up);
  const on = await probeDiscord(deps2);
  assert.equal(on.gateway, true);
  assert.equal(on.configured, true);
  assert.equal(on.running, true);
  assert.equal(on.connected, true);
});

test('startDiscord uses the API only when the gateway is already up (no spawn)', async () => {
  const state = { up: true, configured: true, running: false, connected: false };
  const { deps, calls, spawned } = baseDeps(state);
  const out = await startDiscord(deps);
  assert.equal(spawned.length, 0);
  assert.equal(out.startedDiscord, true);
  assert.equal(out.spawnedGateway, false);
  assert.equal(out.running, true);
  assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/discord/start')));
});

test('startDiscord spawns the gateway when it is down, then reports the auto-started bot', async () => {
  const state = { up: false, configured: true, running: true, connected: true };
  const { deps, spawned } = baseDeps(state, { env: { ELECTRON_RUN_AS_NODE: '1', KEEP: 'yes' } });
  const out = await startDiscord(deps);
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].args[0], /server\.cjs$/);
  assert.equal(spawned[0].opts.detached, true);
  assert.equal(spawned[0].opts.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(spawned[0].opts.env.KEEP, 'yes');
  assert.equal(out.spawnedGateway, true);
  assert.equal(out.startedDiscord, true);
  assert.equal(out.connected, true);
});

test('startDiscord API-starts the bot after spawning a gateway whose bot stayed off', async () => {
  const state = { up: false, configured: true, running: false, connected: false };
  const { deps, calls } = baseDeps(state);
  const out = await startDiscord(deps);
  assert.equal(out.spawnedGateway, true);
  assert.equal(out.startedDiscord, true);
  assert.equal(out.running, true);
  assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/discord/start')));
});

test('stopDiscord posts to the gateway API and reports the stopped state', async () => {
  const state = { up: true, configured: true, running: true, connected: true };
  const { deps, calls } = baseDeps(state);
  const out = await stopDiscord(deps);
  assert.equal(out.stoppedDiscord, true);
  assert.equal(out.running, false);
  assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/discord/stop')));
});

test('stopDiscord with no gateway reports stoppedDiscord false without spawning', async () => {
  const state = { up: false, configured: true, running: false, connected: false };
  const { deps, spawned } = baseDeps(state);
  const out = await stopDiscord(deps);
  assert.equal(out.gateway, false);
  assert.equal(out.stoppedDiscord, false);
  assert.equal(spawned.length, 0);
});

test('gateway script candidates prefer the bundled layout and node exe falls back to PATH', () => {
  const candidates = gatewayScriptCandidates('C:\\fake\\app');
  assert.match(candidates[0], /work.web.server\.cjs$/);
  assert.equal(findGatewayScript('C:\\fake\\app', (p) => p === candidates[1]), candidates[1]);
  assert.equal(gatewayNodeExe('C:\\fake\\app', () => true), path.join('C:\\fake\\app', 'work', 'node', 'node.exe'));
  assert.equal(gatewayNodeExe('C:\\fake\\app', () => false), 'node');
});

test('setDiscordPresence posts desktop working state to the gateway presence endpoint', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
    return { status: 200, json: async () => ({}) };
  };
  const deps = { env: {}, execImpl: () => '100.101.2.3\n', fetchImpl };
  assert.equal(await setDiscordPresence(true, deps), true);
  assert.equal(await setDiscordPresence(false, deps), true);
  assert.deepEqual(calls.map((c) => [c.method, c.body]), [
    ['POST', { source: 'desktop', working: true }],
    ['POST', { source: 'desktop', working: false }],
  ]);
  assert.match(calls[0].url, /\/api\/discord\/presence$/);
  const down = { env: {}, execImpl: () => '100.101.2.3\n', fetchImpl: async () => { throw new Error('refused'); } };
  assert.equal(await setDiscordPresence(true, down), false);
});
