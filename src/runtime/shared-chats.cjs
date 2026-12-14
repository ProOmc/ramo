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

function readRegistry(dataDir) {
	try {
		const raw = JSON.parse(fs.readFileSync(registryPath(dataDir), 'utf8'));
		const rows = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.chats) ? raw.chats : []);
		return rows.filter((row) => row && typeof row.id === 'string');
	} catch {
		return [];
	}
}

function writeRegistry(dataDir, entries) {
	fs.mkdirSync(dataDir, { recursive: true });
	const file = registryPath(dataDir);
	const body = `${JSON.stringify({ version: 1, chats: entries }, null, 1)}\n`;
	try {
		if (fs.readFileSync(file, 'utf8') === body) return entries;
	} catch {}
	const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		fs.writeFileSync(tmp, body, 'utf8');
		fs.renameSync(tmp, file);
	} finally {
		try { fs.unlinkSync(tmp); } catch { /* renamed away */ }
	}
	return entries;
}

/**
 * Best-effort cross-process lock around a registry read-modify-write, so
 * the desktop and web hosts cannot lose each other's merges in the window
 * between read and write. Acquisition is exclusive-create with a stale
 * steal (dead holder) and a bounded wait; on timeout it proceeds unlocked
 * rather than failing the write.
 */
function withRegistryLock(dataDir, fn) {
	fs.mkdirSync(dataDir, { recursive: true });
	const lockFile = `${registryPath(dataDir)}.lock`;
	let fd = null;
	const deadline = Date.now() + 2000;
	while (fd === null && Date.now() < deadline) {
		try {
			fd = fs.openSync(lockFile, 'wx');
			fs.writeFileSync(fd, `${process.pid} ${Date.now()}`);
		} catch (error) {
			if (error.code !== 'EEXIST') break;
			try {
				if (Date.now() - fs.statSync(lockFile).mtimeMs > 5000) fs.unlinkSync(lockFile);
			} catch { /* holder released */ }
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
	try {
		return fn();
	} finally {
		if (fd !== null) {
			try { fs.closeSync(fd); } catch {}
			try { fs.unlinkSync(lockFile); } catch {}
		}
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
	return withRegistryLock(dataDir, () => {
		const byId = new Map(readRegistry(dataDir).map((row) => [row.id, row]));
		for (const entry of incoming) {
			if (!entry || typeof entry.id !== 'string') continue;
			byId.set(entry.id, mergeEntry(byId.get(entry.id), entry));
		}
		return writeRegistry(dataDir, [...byId.values()]);
	});
}

/** Tombstone one chat id (and optionally its kernel session) on both sides. */
function tombstoneEntry(dataDir, id, sessionId) {
	if (typeof id !== 'string') return readRegistry(dataDir);
	return withRegistryLock(dataDir, () => {
		const byId = new Map(readRegistry(dataDir).map((row) => [row.id, row]));
		const prev = byId.get(id) || {};
		byId.set(id, {
			...prev,
			id,
			sessionId: sessionId ?? prev.sessionId ?? null,
			deleted: true,
			updated: Date.now(),
		});
		return writeRegistry(dataDir, [...byId.values()]);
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
		const st = fs.statSync(file);
		cacheStamp = `${st.mtimeMs}:${st.size}`;
		const hit = projectionCache.get(file);
		if (hit && hit.stamp === cacheStamp) return structuredClone(hit.result);
	} catch { /* read below surfaces the real error */ }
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
	let title;
	let model;
	let thinking;
	for (const entry of entries) {
		if (entry.type === 'session_info' && entry.name) title = entry.name;
		else if (entry.type === 'model_change' && entry.modelId) model = entry.modelId;
		else if (entry.type === 'thinking_level_change') thinking = entry.level || entry.thinkingLevel || thinking;
	}
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const branch = [];
	let current = entries[entries.length - 1];
	const seen = new Set();
	while (current && !seen.has(current.id)) {
		seen.add(current.id);
		branch.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	branch.reverse();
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

/**
 * Delete kernel session files that hold no messages at all (created but
 * never prompted, on either frontend), tombstoning their registry entries
 * so both windows drop them. `graceMs` protects a just-created chat on the
 * other window that has not been prompted yet.
 */
function purgeEmptySessions(dataDir, { now = Date.now(), graceMs = 5 * 60_000, keepSessionIds = new Set() } = {}) {
	const dir = path.join(dataDir, 'sessions');
	let names;
	try {
		names = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
	} catch {
		return [];
	}
	const registryBySession = new Map(readRegistry(dataDir).filter((r) => r.sessionId).map((r) => [r.sessionId, r.id]));
	const purged = [];
	for (const name of names) {
		const file = path.join(dir, name);
		let parsed;
		try { parsed = parseSessionFile(file); } catch { continue; }
		if (!parsed || parsed.messages.length > 0) continue;
		if (keepSessionIds.has(parsed.sessionId)) continue;
		if (now - (parsed.created || 0) < graceMs) continue;
		try { fs.unlinkSync(file); } catch { continue; }
		tombstoneEntry(dataDir, registryBySession.get(parsed.sessionId) || parsed.sessionId, parsed.sessionId);
		purged.push(parsed.sessionId);
	}
	return purged;
}

module.exports = {
	REGISTRY_FILE,
	registryPath,
	readRegistry,
	writeRegistry,
	upsertEntries,
	tombstoneEntry,
	deletedSets,
	projectSessions,
	parseSessionFile,
	purgeEmptySessions,
};
