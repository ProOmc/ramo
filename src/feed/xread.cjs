'use strict';
/**
 * Live X thread reader for the Analyst stage: the same x_read.py the web tools
 * use, spawned asynchronously with a 60 s timeout and a size cap. Read-only -
 * no login, no browser, and the X account is never touched.
 *
 * Tests inject their own readThread; nothing here runs without a real URL.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MAX_OUTPUT = 64 * 1024 * 1024;

/**
 * @returns {Promise<{status:'ok',text:string,[key:string]:unknown}|{status:'unavailable'|'error',error:string}>}
 */
function defaultScriptPath() {
	// src layout: ../web/x_read.py. Packaged layout (app/feed, app/work):
	// the script ships beside the runtime modules in app/work.
	const candidates = [
		path.join(__dirname, '..', 'web', 'x_read.py'),
		path.join(__dirname, '..', 'work', 'x_read.py'),
		path.join(__dirname, 'x_read.py'),
	];
	return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

function readXThread(url, options = {}) {
	const scriptPath = options.scriptPath || defaultScriptPath();
	const timeoutMs = options.timeoutMs || 60000;
	const spawnImpl = options.spawnImpl || spawn;
	return new Promise((resolve) => {
		let child;
		try {
			child = spawnImpl('python', [scriptPath, String(url)], { windowsHide: true });
		} catch (error) {
			resolve({ status: 'unavailable', error: `x_read failed: ${error.message}` });
			return;
		}
		let out = '';
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(value);
		};
		const timer = setTimeout(() => {
			try { child.kill(); } catch { /* already gone */ }
			finish({ status: 'unavailable', error: 'x_read timed out after 60 seconds' });
		}, timeoutMs);
		timer.unref?.();
		child.stdout?.on('data', (chunk) => {
			out += chunk.toString();
			if (out.length > MAX_OUTPUT) {
				try { child.kill(); } catch { /* already gone */ }
				finish({ status: 'unavailable', error: 'x_read output exceeded the size limit' });
			}
		});
		child.stderr?.on('data', () => {});
		child.on('error', (error) => finish({ status: 'unavailable', error: `x_read failed: ${error.message}` }));
		child.on('close', () => {
			const text = out.trim();
			if (!text) return finish({ status: 'unavailable', error: 'x_read returned no output' });
			let parsed;
			try { parsed = JSON.parse(text); }
			catch { return finish({ status: 'unavailable', error: 'x_read output was not JSON' }); }
			if (parsed?.status === 'ok' && parsed.text) return finish({ ...parsed, status: 'ok' });
			if (parsed?.status === 'unavailable') return finish({ ...parsed, status: 'unavailable' });
			return finish({ status: 'error', error: parsed?.error || 'x_read returned unexpected result' });
		});
	});
}

module.exports = { readXThread };
