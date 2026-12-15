'use strict';

/**
 * The one chat registry both frontends share.
 *
 * Desktop and browser are two windows onto the same agent, so the chat list
 * cannot live in either window alone: the desktop renderer keeps its store
 * in localStorage and the web gateway derives its list from kernel session
 * files. This module is the shared on-disk index (`<dataDir>/chats.json`)
 * that both hosts merge-write, plus a projection of the kernel session files
 * (`<dataDir>/sessions/*.jsonl`) that both hosts read. The session files
 * stay canonical for messages; the registry carries the metadata the
 * session files do not own (desktop chat ids, pin/archive, and chats that
 * exist on one side before their first kernel session is opened).
 *
 * Entry shape:
 *   { id, sessionId|null, title, model, thinking, mode, cwd, permission,
 *     pinned, archived, created, updated, deleted?, source? }
 *
 * Merges are per-chat: a writer only sends the fields it owns, tombstones
 * (`deleted: true`) hide a chat on both sides, and a later live entry with
 * an equal-or-newer `updated` revives a tombstoned id (clearing a chat is
 * not deleting it).
 */

const fs = require('node:fs');
const path = require('node:path');

const REGISTRY_FILE = 'chats.json';

function registryPath(dataDir) {
	return path.join(dataDir, REGISTRY_FILE);
}

const sleep = new Int32Array(new SharedArrayBuffer(4));
function retryBusy(operation) {
	// A scanner or a second Windows process can briefly deny a read/rename.
	for (let attempt = 0; ; attempt++) {
		try { return operation(); } catch (error) {
			if (attempt >= 3 || !['EBUSY', 'EACCES', 'EPERM'].includes(error.code)) throw error;
			Atomics.wait(sleep, 0, 0, 10 << attempt);
		}
	}
}

function validateRows(rows) {
	if (!Array.isArray(rows)) throw Error('Expected a chat list');
	const ids = new Set();
	for (const row of rows) {
		if (typeof row?.id !== 'string' || !row.id.trim() || ids.has(row.id)) throw Error('Invalid or duplicate chat ID');
		ids.add(row.id);
	}
	return rows;
}

function loadRegistry(dataDir) {
	const file = registryPath(dataDir);
	try {
		let body;
		try { body = retryBusy(() => fs.readFileSync(file, 'utf8')); }
		catch (error) {
			if (error.code !== 'ENOENT') throw error;
			// A missing primary beside an existing backup isn't a new profile.
			try { fs.statSync(file + '.bak'); } catch (backupError) {
				if (backupError.code === 'ENOENT') return { rows: [] };
				throw backupError;
			}
			throw error;
		}
		const raw = JSON.parse(body);
		const envelope = Array.isArray(raw) ? undefined : raw;
		if (envelope?.version !== undefined && envelope.version !== 1) throw Error('Unsupported chat registry version');
		const rows = validateRows(Array.isArray(raw) ? raw : raw?.chats);
		return { body, rows, envelope };
	} catch (cause) {
		// A stale backup can undo a tombstone or change a chat's memory scope.
		// Don't use it as a writable baseline or silently fall back to defaults.
		throw Error('Cannot read chats.json. No chat metadata was replaced. Retry or restore a verified copy (check chats.json.bak) with Ramo closed.', { cause });
	}
}

function readRegistry(dataDir) {
	return loadRegistry(dataDir).rows;
}

function replaceFile(file, body) {
	const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600, flush: true });
		retryBusy(() => fs.renameSync(tmp, file));
	} finally {
		try { fs.unlinkSync(tmp); } catch { /* renamed away */ }
	}
}

/** Every edit, even an explicit replacement, starts from a validated snapshot under the lock. */
function updateRegistry(dataDir, transform) {
	return withRegistryLock(dataDir, () => {
		const original = loadRegistry(dataDir);
		const rows = validateRows(transform(original.rows));
		const file = registryPath(dataDir);
		const body = `${JSON.stringify({ ...original.envelope, version: 1, chats: rows }, null, 1)}\n`;
		if (original.body === body) return rows;
		replaceFile(file, body);
		// Never report a committed change as failed if only the extra copy failed.
		try { replaceFile(file + '.bak', body); }
		catch { console.warn('[Ramo] Saved chats.json but could not refresh the recovery copy.'); }
		return rows;
	});
}

function writeRegistry(dataDir, entries) {
	return updateRegistry(dataDir, () => entries);
}

// Recheck stale locks under a second exclusive claim: two processes must
// not unlink one another's newly acquired lock while reclaiming a dead one.
function reclaimDeadLock(lockFile) {
	const claim = lockFile + '.reap';
	let fd;
	try {
		if (Date.now() - fs.statSync(lockFile).mtimeMs < 5000) return;
		fd = fs.openSync(claim, 'wx');
		if (Date.now() - fs.statSync(lockFile).mtimeMs < 5000) return;
		const pid = Number(fs.readFileSync(lockFile, 'utf8').split(' ')[0]);
		if (Number.isSafeInteger(pid) && pid > 0) {
			try { process.kill(pid, 0); return; }
			catch (error) { if (error.code !== 'ESRCH') return; }
		}
		fs.unlinkSync(lockFile);
	} catch { /* holder released it or another process is checking it */ }
	finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch {}
			try { fs.unlinkSync(claim); } catch {}
		}
	}
}

function withRegistryLock(dataDir, fn) {
	fs.mkdirSync(dataDir, { recursive: true });
	const lockFile = `${registryPath(dataDir)}.lock`;
	const deadline = Date.now() + 500;
	let fd;
	for (;;) {
		try { fd = fs.openSync(lockFile, 'wx'); break; }
		catch (error) {
			if (!['EEXIST', 'EBUSY', 'EACCES', 'EPERM'].includes(error.code)) throw error;
			if (Date.now() >= deadline) throw Error('chats.json is busy. Retry the change.');
			if (error.code === 'EEXIST') reclaimDeadLock(lockFile);
			Atomics.wait(sleep, 0, 0, 10);
		}
	}
	try {
		fs.writeFileSync(fd, `${process.pid} ${Date.now()}`);
		return fn();
	} finally {
		try { fs.closeSync(fd); } catch {}
		try { retryBusy(() => fs.unlinkSync(lockFile)); } catch {}
	}
}

function mergeEntry(existing, incoming) {
	if (!existing) return { ...incoming };
	if (existing.deleted && incoming.deleted !== true && Number(incoming.updated || 0) < Number(existing.updated || 0)) {
		return existing;
	}
	// Live-vs-live: a stale writer (older `updated` snapshot) must not
	// revert a newer rename/pin/model. Writers without a timestamp merge
	// as before (legacy partial updates).
	if (incoming.deleted !== true && !existing.deleted) {
		const incomingUpdated = Number(incoming.updated || 0);
		const existingUpdated = Number(existing.updated || 0);
		if (incomingUpdated > 0 && existingUpdated > 0 && incomingUpdated < existingUpdated) {
			return existing;
		}
	}
	const out = { ...existing };
	for (const [key, value] of Object.entries(incoming)) {
		if (value !== undefined) out[key] = value;
	}
	if (incoming.deleted !== true) delete out.deleted;
	return out;
}

/** Merge entries into the registry (per chat id) and persist. Returns the registry. */
function upsertEntries(dataDir, incoming = []) {
	return updateRegistry(dataDir, (rows) => {
		const byId = new Map(rows.map((row) => [row.id, row]));
		for (const entry of incoming) {
			if (!entry || typeof entry.id !== 'string') continue;
			byId.set(entry.id, mergeEntry(byId.get(entry.id), entry));
		}
		return [...byId.values()];
	});
}

/** Tombstone one chat id (and optionally its kernel session) on both sides. */
function tombstoneEntry(dataDir, id, sessionId) {
	if (typeof id !== 'string') return readRegistry(dataDir);
	return updateRegistry(dataDir, (rows) => {
		const byId = new Map(rows.map((row) => [row.id, row]));
		const prev = byId.get(id) || {};
		byId.set(id, {
			...prev,
			id,
			sessionId: sessionId ?? prev.sessionId ?? null,
			deleted: true,
			updated: Date.now(),
		});
		return [...byId.values()];
	});
}

/** Tombstone sets derived from a registry: chat ids and kernel session ids to hide. */
function deletedSets(registry) {
	const ids = new Set();
	const sessionIds = new Set();
	for (const row of registry || []) {
		if (!row || !row.deleted) continue;
		if (row.id) { ids.add(row.id); sessionIds.add(row.id); }
		if (row.sessionId) sessionIds.add(row.sessionId);
	}
	return { ids, sessionIds };
}

function textOf(content) {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	return content.filter((block) => block && block.type === 'text').map((block) => block.text || '').join('\n');
}

function timeOf(value) {
	const time = new Date(value).getTime();
	return Number.isFinite(time) ? time : 0;
}

/** Read only the first line (the session header) without loading whole files. */
function readFirstLine(file) {
	const fd = fs.openSync(file, 'r');
	try {
		const buffer = Buffer.alloc(65536);
		const n = fs.readSync(fd, buffer, 0, buffer.length, 0);
		const text = buffer.subarray(0, n).toString('utf8');
		const nl = text.indexOf('\n');
		return (nl >= 0 ? text.slice(0, nl) : text).replace(/\r$/, '');
	} finally {
		fs.closeSync(fd);
	}
}
function sessionHeaderOf(file) {
	try { return JSON.parse(readFirstLine(file)); } catch { return null; }
}

/** File names are hints, not identity. Imported/legacy files may have arbitrary names. */
function findSessionFile(dataDir, sessionId) {
	if (!sessionId) return;
	const dir = path.join(dataDir, 'sessions');
	let files;
	try { files = fs.readdirSync(dir).filter(name => name.endsWith('.jsonl')); }
	catch (error) { if (error.code === 'ENOENT') return; throw error; }
	const matches = name => name === sessionId + '.jsonl' || name.endsWith('_' + sessionId + '.jsonl');
	for (const name of [...files.filter(matches), ...files.filter(name => !matches(name))]) {
		const file = path.join(dir, name);
		const header = sessionHeaderOf(file);
		if (header?.type === 'session' && header.id === sessionId) return file;
	}
}

function readSessionLog(file) {
	const raw = fs.readFileSync(file, 'utf-8');
	const lines = raw.split(/\r?\n/).filter((line) => line.trim());
	if (!lines.length) return null;
	const header = JSON.parse(lines[0]);
	if (!header || header.type !== 'session' || typeof header.id !== 'string') return null;
	const entries = [];
	for (const line of lines.slice(1)) {
		try {
			const entry = JSON.parse(line);
			if (entry && typeof entry.id === 'string') entries.push(entry);
		} catch {}
	}
	return { header, entries };
}

/** The last entry is the leaf, including after a rewind or a new turn after a rewind. */
function activeBranch(entries) {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const branch = [];
	let current = entries[entries.length - 1];
	const seen = new Set();
	while (current && !seen.has(current.id)) {
		seen.add(current.id);
		branch.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	return branch.reverse();
}

function readSessionBranch(dataDir, sessionId) {
	const file = findSessionFile(dataDir, sessionId);
	if (!file) return [];
	const log = readSessionLog(file);
	return log?.header.id === sessionId ? activeBranch(log.entries) : [];
}

function projectSession(dataDir, sessionId) {
	const file = findSessionFile(dataDir, sessionId);
	const result = file && parseSessionFile(file);
	return result?.sessionId === sessionId ? result : undefined;
}

/**
 * Parse one kernel session file into the shared projection: metadata from
 * the header and the session_info/model_change/thinking entries, and the
 * current-branch messages (walked from the last entry through its parents,
 * the same branch the kernel itself reads).
 */
const projectionCache = new Map();

function parseSessionFile(file) {
	let cacheStamp = null;
	try {
		const st = fs.statSync(file, { bigint: true });
		cacheStamp = `${st.dev}:${st.ino}:${st.ctimeNs}:${st.mtimeNs}:${st.size}`;
		const hit = projectionCache.get(file);
		if (hit && hit.stamp === cacheStamp) return structuredClone(hit.result);
	} catch { /* read below surfaces the real error */ }
	const log = readSessionLog(file);
	if (!log) return null;
	const { header, entries } = log;
	let title;
	let model;
	let thinking;
	for (const entry of entries) {
		if (entry.type === 'session_info' && entry.name) title = entry.name;
		else if (entry.type === 'model_change' && entry.modelId) model = entry.modelId;
		else if (entry.type === 'thinking_level_change') thinking = entry.level || entry.thinkingLevel || thinking;
	}
	const branch = activeBranch(entries);
	const messages = [];
	for (const entry of branch) {
		if (entry.type !== 'message' || !entry.message) continue;
		const message = entry.message;
		const at = timeOf(entry.timestamp) || Number(message.timestamp) || 0;
		if (message.role === 'user') {
			const images = Array.isArray(message.content)
				? message.content.filter((block) => block && block.type === 'image' && typeof block.data === 'string').map((block) => ({ data: block.data, mimeType: block.mimeType || 'image/png' }))
				: [];
			messages.push({ entryId: entry.id, role: 'user', text: textOf(message.content), at, ...(images.length ? { images } : {}) });
		} else if (message.role === 'assistant') {
			const blocks = Array.isArray(message.content) ? message.content : [];
			messages.push({
				entryId: entry.id,
				role: 'assistant',
				text: blocks.filter((block) => block && block.type === 'text').map((block) => block.text || '').join('\n\n'),
				thinking: blocks.filter((block) => block && block.type === 'thinking').map((block) => block.thinking || '').join('\n'),
				toolCalls: blocks.filter((block) => block && block.type === 'toolCall').map((block) => ({ id: block.id, name: block.name, arguments: block.arguments })),
				at,
				model: message.model || undefined,
				usage: message.usage,
				durationMs: message.durationMs,
				stopReason: message.stopReason || undefined,
                errorMessage:message.errorMessage,
                parts:blocks.flatMap(b=>b?.type==='text'?[{type:'text',text:b.text}]:b?.type==='thinking'?[{type:'thinking',text:b.thinking}]:b?.type==='toolCall'?[{type:'toolCall',call:{id:b.id,name:b.name,arguments:b.arguments}}]:[]),
			});
		} else if (message.role === 'toolResult') {
			messages.push({ entryId: entry.id, role: 'toolResult', toolCallId: message.toolCallId, toolName: message.toolName || '', text: textOf(message.content), isError: message.isError === true, at });
		}
	}
	const firstUser = messages.find((message) => message.role === 'user' && message.text.trim());
	const result = {
		sessionId: header.id,
		title: title || (firstUser ? firstUser.text.replace(/\s+/g, ' ').trim().slice(0, 72) : undefined),
		model,
		thinking,
		cwd: header.cwd || undefined,
		mode: undefined,
		created: timeOf(header.timestamp),
		updated: entries.reduce((latest, entry) => Math.max(latest, timeOf(entry.timestamp)), timeOf(header.timestamp)),
		messages,
	};
	if (cacheStamp !== null) {
		projectionCache.set(file, { stamp: cacheStamp, result });
		while (projectionCache.size > 256) projectionCache.delete(projectionCache.keys().next().value);
	}
	return structuredClone(result);
}

/** Project every kernel session under `<dataDir>/sessions`, oldest first. */
function projectSessions(dataDir) {
	const dir = path.join(dataDir, 'sessions');
	let names;
	try {
		names = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
	} catch {
		return [];
	}
	const sessions = [];
	for (const name of names) {
		try {
			const parsed = parseSessionFile(path.join(dir, name));
			if (parsed) sessions.push(parsed);
		} catch {}
	}
	return sessions.sort((left, right) => (left.created || 0) - (right.created || 0));
}

module.exports = {
	REGISTRY_FILE,
	registryPath,
	readRegistry,
	writeRegistry,
	updateRegistry,
	upsertEntries,
	tombstoneEntry,
	deletedSets,
	findSessionFile,
	readSessionBranch,
	projectSession,
	projectSessions,
	parseSessionFile,
};
