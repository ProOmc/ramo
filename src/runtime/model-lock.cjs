'use strict';
/**
 * Cross-frontend model-call lock.
 *
 * The desktop app and the web gateway are two windows onto ONE agent and share
 * one local model server. Two concurrent reads of the same prompt (a retry, or
 * both frontends prompting at once) thrash the expert cache and can drop
 * prefill from thousands of tokens/s to ~130. This file lock makes local model
 * calls strictly one at a time across processes.
 *
 * The holder heartbeats the file's mtime while it works; a waiter takes over
 * only when the stamp is stale, so a crashed frontend cannot wedge the other.
 * Cloud/API models are not locked (they have no shared GPU).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STALE_MS = 60_000;
const HEARTBEAT_MS = 10_000;
const POLL_MS = 250;

function createModelLock({ file, staleMs = STALE_MS, heartbeatMs = HEARTBEAT_MS, pollMs = POLL_MS } = {}) {
	let held = false;
	let heldToken = null;
	let timer = null;
	const touch = () => {
		try { const now = new Date(); fs.utimesSync(file, now, now); } catch { /* best-effort heartbeat */ }
	};
	async function acquire(signal) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		while (true) {
			if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { error_class: 'cancelled' });
			try {
				const fd = fs.openSync(file, 'wx');
				const token = crypto.randomUUID();
				try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token })); } finally { fs.closeSync(fd); }
				held = true;
				heldToken = token;
				timer = setInterval(touch, heartbeatMs);
				timer.unref?.();
				return;
			} catch (error) {
				if (error?.code !== 'EEXIST') throw error;
				try {
					const stat = fs.statSync(file);
					if (Date.now() - stat.mtimeMs > staleMs) { fs.rmSync(file, { force: true }); continue; }
				} catch { continue; }
				await new Promise((resolve) => setTimeout(resolve, pollMs));
			}
		}
	}
	function release() {
		if (!held) return;
		held = false;
		if (timer) clearInterval(timer);
		timer = null;
		// Only unlink a lock still carrying our token: after a stale takeover
		// the file belongs to the successor, and removing it would unguard
		// concurrent GPU calls.
		try {
			const current = JSON.parse(fs.readFileSync(file, 'utf8'));
			if (current && heldToken && current.token === heldToken) fs.rmSync(file, { force: true });
		} catch { /* already gone or replaced */ }
		heldToken = null;
	}
	return { acquire, release };
}

module.exports = { createModelLock };
