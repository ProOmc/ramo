'use strict';

/**
 * Idle VRAM clearing: after 10 minutes without a chat anywhere (desktop or
 * browser — both hosts stamp the same activity file in the shared data
 * dir), automatically release only model processes owned by this host.
 * Only an explicit Unload all action uses the shared-backend controls:
 * - PolyStrata servers (Unbound :8080, Qwen4 :8081): POST /unload drops the
 *   weights but leaves the server process up, so the next chat just reloads.
 * - Basalt Qwen4 (:8082): no unload endpoint, so the listening process tree
 *   is stopped; the next Basalt chat respawns it via the lifecycle. This is
 *   what actually frees its ~10 GB of RAM-resident experts.
 * - Ollama (:11434): models listed by /api/ps are unloaded with
 *   keep_alive=0; the next chat lazy-loads them again as usual.
 * Qwen3.6 (:60880, plain llama.cpp) has no unload endpoint — stopping its
 * process would break the web window's next Qwen3.6 chat, so it is left
 * alone and documented rather than killed.
 *
 * The stamp file is `<dataDir>/vram-activity.json` (`{ lastChatAt }`),
 * written by both hosts on every chat. Missing stamp = host just started,
 * so the idle clock starts at process start.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { matchesBasaltRow, BASALT_PROFILE } = require('./basalt-lifecycle.cjs');

const IDLE_MS = 10 * 60_000;
const CHECK_MS = 30_000;
const POLYSTRATA_PORTS = [
	{ id: 'unbound', port: 8080 },
	{ id: 'qwen4', port: 8081 },
];
const BASALT_PORT = 8082;

function request(port, method, urlPath, body) {
	return new Promise((resolve) => {
		const payload = body === undefined ? null : JSON.stringify(body);
		const req = http.request({
			host: '127.0.0.1', port, path: urlPath, method,
			headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
			timeout: 20000, agent: false,
		}, (res) => {
			let raw = '';
			res.on('data', (chunk) => { raw += chunk; if (raw.length > 1048576) req.destroy(); });
			res.on('end', () => {
				try { resolve({ status: res.statusCode, body: JSON.parse(raw || '{}') }); }
				catch { resolve({ status: res.statusCode, body: null }); }
			});
		});
		req.on('error', () => resolve({ status: 0, body: null }));
		req.on('timeout', () => req.destroy());
		if (payload) req.write(payload);
		req.end();
	});
}

async function defaultProbeLoaded(ollamaPort) {
	const loaded = [];
	for (const profile of POLYSTRATA_PORTS) {
		const res = await request(profile.port, 'GET', '/v1/models');
		const rows = res.body?.data;
		if (res.status === 200 && Array.isArray(rows) && rows.some((row) => row?.status?.value === 'loaded')) {
			loaded.push({ kind: 'polystrata', id: profile.id, port: profile.port });
		}
	}
	{
		const res = await request(BASALT_PORT, 'GET', '/v1/models');
		const rows = res.body?.data;
		if (res.status === 200 && Array.isArray(rows) && rows.some((row) => matchesBasaltRow(BASALT_PROFILE.model,row) && row?.status?.value === 'loaded')) {
			loaded.push({ kind: 'basalt', id: 'qwen4-basalt', port: BASALT_PORT });
		}
	}
	const port = typeof ollamaPort === 'function' ? ollamaPort() : ollamaPort;
	if (port) {
		const res = await request(port, 'GET', '/api/ps');
		const rows = res.body?.models;
		if (res.status === 200 && Array.isArray(rows)) {
			for (const row of rows) if (row?.name) loaded.push({ kind: 'ollama', id: row.name, port });
		}
	}
	return loaded;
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

async function defaultUnload(item) {
	if (item.kind === 'basalt') {
		return killPortOwner(item.port || BASALT_PORT);
	}
	if (item.kind === 'polystrata') {
		const res = await request(item.port, 'POST', '/unload?wait=15', {});
		return res.status >= 200 && res.status < 300;
	}
	if (item.kind === 'ollama') {
		const res = await request(item.port, 'POST', '/api/generate', { model: item.id, prompt: '', stream: false, keep_alive: 0 });
		return res.status >= 200 && res.status < 300;
	}
	return false;
}

function createVramIdleClearer({ dataDir, ollamaPort = 11434, idleMs, log = console, probeLoaded = defaultProbeLoaded, unload = defaultUnload, unloadOwned = async () => false, nowFn = Date.now } = {}) {
	if (!dataDir) throw new Error('createVramIdleClearer needs dataDir');
	const idleLimit = Number(idleMs ?? process.env.RAMO_VRAM_IDLE_MS) || IDLE_MS;
	const stampFile = path.join(dataDir, 'vram-activity.json');
	let startedAt = nowFn();
	let lastWrittenAt = 0;
	let timer = null;
	let checking = false;

	const readLastChatAt = () => {
		try {
			const parsed = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
			const value = Number(parsed?.lastChatAt);
			return Number.isFinite(value) && value > 0 ? value : startedAt;
		} catch {
			return startedAt;
		}
	};

	const noteActivity = (busy = false) => {
		const now = nowFn();
		startedAt = now;
		if (now - lastWrittenAt < 1000) return;
		lastWrittenAt = now;
		try {
			fs.mkdirSync(dataDir, { recursive: true });
			const tmp = `${stampFile}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, `${JSON.stringify({ lastChatAt: now, busy: !!busy, pid: process.pid })}\n`, 'utf8');
			fs.renameSync(tmp, stampFile);
		} catch {}
	};

	const unloadLoaded = async (release, stillIdle = null, include = () => true) => {
		const loaded = await probeLoaded(typeof ollamaPort === 'function' ? ollamaPort() : ollamaPort);
		const cleared = [];
		for (const item of loaded.filter(include)) {
			// Re-check the activity stamp before EVERY unload: a chat that
			// started during probing must never lose its just-loaded model.
			if (stillIdle && !stillIdle()) break;
			try {
				if (await release(item)) cleared.push(item);
			} catch {}
		}
		return cleared;
	};

	const checkNow = async () => {
		if (checking) return { cleared: [] };
		const now = nowFn();
		const lastChatAt = readLastChatAt();
		if (now - lastChatAt < idleLimit) return { cleared: [], idleMs: now - lastChatAt };
		checking = true;
		try {
			const stillIdle = () => nowFn() - readLastChatAt() >= idleLimit;
			const cleared = await unloadLoaded(unloadOwned, stillIdle);
			if (cleared.length) log?.log?.(`VRAM idle clear: unloaded ${cleared.map((i) => i.id).join(', ')} after ${Math.round((now - lastChatAt) / 1000)}s without a chat`);
			return { cleared, idleMs: now - lastChatAt };
		} finally {
			checking = false;
		}
	};

	/** Manual unload-all (Settings buttons): clears VRAM now, regardless of idle time. */
	const unloadAll = async () => {
		const cleared = await unloadLoaded(unload);
		if (cleared.length) log?.log?.(`VRAM manual clear: unloaded ${cleared.map((i) => i.id).join(', ')}`);
		return cleared;
	};

	return {
		noteActivity,
		checkNow,
		unloadAll,
		unloadForBasalt: signal => unloadLoaded(unloadOwned, () => !signal?.aborted, item => item.kind !== 'basalt'),
		lastChatAt: readLastChatAt,
		idleLimit,
		start() {
			if (timer) return;
			startedAt = nowFn();
			timer = setInterval(() => { checkNow().catch(() => {}); }, CHECK_MS);
			timer.unref?.();
		},
		stop() {
			if (timer) clearInterval(timer);
			timer = null;
		},
	};
}

/**
 * True when the OTHER frontend process is mid-turn (busy stamp younger than
 * two minutes, written by its heartbeat). Model-switch evictions consult
 * this so one window cannot unload/kill a model out from under a live
 * generation in the other window. Manual unload-all does not consult it.
 */
function otherFrontendBusy(dataDir) {
	try {
		const stamp = JSON.parse(fs.readFileSync(path.join(dataDir, 'vram-activity.json'), 'utf8'));
		return stamp?.busy === true
			&& Number(stamp.pid) !== process.pid
			&& Date.now() - Number(stamp.lastChatAt || 0) < 120_000;
	} catch {
		return false;
	}
}

module.exports = {
	IDLE_MS,
	CHECK_MS,
	POLYSTRATA_PORTS,
	BASALT_PORT,
	createVramIdleClearer,
	defaultProbeLoaded,
	defaultUnload,
	killPortOwner,
	otherFrontendBusy,
};
