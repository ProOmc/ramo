'use strict';
/**
 * PID lockfile (feed/.lock): one pipeline run at a time. A run that finds a
 * live lock skips and logs instead of racing; a dead PID's lock is stale and
 * may be taken over, which is logged. Created at run time, never at setup.
 */
const fs = require('node:fs');
const path = require('node:path');

/** True when a process with this PID exists (EPERM still means it exists). */
function defaultIsAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; }
	catch (error) { return error?.code === 'EPERM'; }
}

function readLock(file) {
	try {
		const value = JSON.parse(fs.readFileSync(file, 'utf8'));
		return { pid: Number(value?.pid) || 0, at: Number(value?.at) || 0 };
	} catch { return null; }
}

/**
 * @returns {{acquired:true,pid:number,tookOver:boolean}|{acquired:false,reason:'live'|'race',pid?:number}}
 */
function acquireLock(file, { pid = process.pid, isAlive = defaultIsAlive, log = () => {}, now = Date.now() } = {}) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	let tookOver = false;
	for (let tries = 0; tries < 2; tries++) {
		try {
			const fd = fs.openSync(file, 'wx');
			try { fs.writeSync(fd, JSON.stringify({ pid, at: now })); } finally { fs.closeSync(fd); }
			return { acquired: true, pid, tookOver };
		} catch (error) {
			if (error?.code !== 'EEXIST') throw error;
			const holder = readLock(file);
			const holderPid = holder?.pid || 0;
			if (holderPid && isAlive(holderPid)) {
				log(`run skipped: another run holds ${path.basename(file)} (pid ${holderPid})`);
				return { acquired: false, reason: 'live', pid: holderPid };
			}
			log(`stale lock taken over (pid ${holderPid || 'unknown'} is not running)`);
			tookOver = true;
			try { fs.rmSync(file, { force: true }); } catch { /* raced */ }
		}
	}
	return { acquired: false, reason: 'race' };
}

/** Remove the lock only when this process owns it. */
function releaseLock(file, { pid = process.pid, log = () => {} } = {}) {
	const holder = readLock(file);
	if (holder?.pid && holder.pid !== pid) { log(`lock left in place: held by pid ${holder.pid}`); return false; }
	try { fs.rmSync(file, { force: true }); return true; } catch { return false; }
}

module.exports = { acquireLock, releaseLock, readLock, defaultIsAlive };
