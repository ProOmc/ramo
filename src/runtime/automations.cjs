'use strict';

/**
 * Ramo automations — a port of OpenCode's automations framework
 * (sst/opencode `dev` branch: `packages/core/src/automation.ts`,
 * `packages/core/src/automation/code.ts`, `packages/schema/src/automation.ts`,
 * runner limits from `packages/codemode`).
 *
 * Semantics kept from OpenCode:
 * - Triggers: `at` (once), `every` (duration), `cron` (5-field). Missed
 *   slots are skipped, never burst-run; `every` keeps its phase.
 * - Code actions run in a Node vm sandbox with NO model call. The sandbox
 *   is not a security boundary (no require/process/fetch handles are
 *   exposed, but a determined script can reach the host): scripts are
 *   operator-authored automation code, treated like local scripts.
 *   The script receives `input = { state, now, runs, args }` (also as
 *   globals) and host tools as `tools.<name>(...)`.
 * - A script returns nothing (zero tokens, model never invoked) or
 *   `{ state?, done?, send? }`. `state` is JSON kept for the next run,
 *   `done: true` stops the automation, `send: { prompt }` hands one prompt
 *   to Ramo as a task. Any other return shape is an error.
 * - 30s run timeout, 32 KiB bounded output, late runs marked `late`,
 *   failed deliveries retry after 5 minutes, one leader process at a time.
 *
 * Ramo wiring differs from OpenCode where Ramo has no equivalent:
 * - Config is a plain file, `<dataDir>/automations.json`, instead of the
 *   SQLite `automation` table; runtime fields live on each entry under
 *   `runtime`. Scripts may be inline (`action.code`) or a file
 *   (`action.script`, resolved in `<dataDir>/automations/`).
 * - The CodeMode sandbox is Node `vm`: no `require`, `process`, `fetch`
 *   or filesystem handles inside; only the bridged `tools` plus captured
 *   `console`. (OpenCode scans the AST to authorize tools at creation;
 *   Ramo scans for `tools.<name>` references and treats an unknown tool
 *   as unavailable, like OpenCode's skipped run.)
 * - Tools are Ramo host functions (read-only filesystem checks), not MCP.
 * - Prompt delivery opens/prompts a Ramo WorkService session (the same
 *   kernel both windows use) in a per-automation session that is reused.
 * - `event` triggers (MCP push) and `shell` actions are not ported yet;
 *   config entries using them are skipped with a warning.
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 32 * 1024;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MIN_PROMPT_INTERVAL = MINUTE;
const MIN_CODE_INTERVAL = 15_000;
const LATE_AFTER = MINUTE;
const FAILED_RETRY = 5 * MINUTE;
const LEASE_STALE_MS = 45_000;

function boundedOutput(text) {
	const value = String(text ?? '');
	if (Buffer.byteLength(value) <= MAX_OUTPUT_BYTES) return value;
	const slice = Buffer.from(value, 'utf8').subarray(0, MAX_OUTPUT_BYTES - 3).toString('utf8');
	return `${slice}…`;
}

function handoffOutput(delivery, logs) {
	return boundedOutput(logs === undefined || logs === '' ? delivery : `${delivery}\n${logs}`);
}

const DURATION_UNITS = {
	ms: 1, msec: 1, msecs: 1, millisecond: 1, milliseconds: 1,
	s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000,
	m: MINUTE, min: MINUTE, mins: MINUTE, minute: MINUTE, minutes: MINUTE,
	h: HOUR, hr: HOUR, hrs: HOUR, hour: HOUR, hours: HOUR,
	d: 24 * HOUR, day: 24 * HOUR, days: 24 * HOUR,
	w: 7 * 24 * HOUR, week: 7 * 24 * HOUR, weeks: 7 * 24 * HOUR,
};

/** Milliseconds in a duration string such as "90 seconds" or "1h30m", or null. */
function parseDuration(value) {
	if (typeof value !== 'string' || !value.trim()) return null;
	let rest = value.trim().toLowerCase();
	let total = 0;
	let matched = false;
	while (rest) {
		const m = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+)\s*/.exec(rest);
		if (!m || !(m[2] in DURATION_UNITS)) return null;
		total += Number(m[1]) * DURATION_UNITS[m[2]];
		matched = true;
		rest = rest.slice(m[0].length);
	}
	return matched && total > 0 ? Math.round(total) : null;
}

function tzOffsetMinutes(epochMs, tz) {
	try {
		const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(epochMs));
		const get = (type) => Number(parts.find((p) => p.type === type)?.value || 0);
		const asUTC = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
		return Math.round((asUTC - Math.floor(epochMs / 1000) * 1000) / 60000);
	} catch {
		return null;
	}
}

/** Parse "in 10 minutes", an ISO instant with offset, or a wall-clock time in `tz` (default local). */
function parseTime(raw, tz, now) {
	if (typeof raw !== 'string' || !raw.trim()) return null;
	const input = raw.trim();
	const relative = /^in\s+(.+)$/i.exec(input);
	if (relative) {
		const delay = parseDuration(relative[1]);
		return delay !== null && delay > 0 ? now + delay : null;
	}
	if (/\d(?:z|[+-]\d{2}:?\d{2})$/i.test(input)) {
		const parsed = Date.parse(input);
		return Number.isFinite(parsed) ? parsed : null;
	}
	const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(input);
	if (!m) return null;
	const [, y, mo, d, h, mi, sec] = m.map(Number);
	const wallAsUTC = Date.UTC(y, mo - 1, d, h, mi, sec || 0);
	if (!tz) return wallAsUTC + new Date(wallAsUTC).getTimezoneOffset() * 60000;
	const offset = tzOffsetMinutes(wallAsUTC, tz);
	if (offset === null) return null;
	return wallAsUTC - offset * 60000;
}

function parseCronField(field, min, max) {
	if (field === '*') return null; // unrestricted
	const values = new Set();
	for (const part of field.split(',')) {
		const stepMatch = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part.trim());
		if (!stepMatch) return undefined;
		const lo = stepMatch[1] === '*' ? min : Number(stepMatch[1]);
		const hi = stepMatch[2] === undefined ? (stepMatch[1] === '*' ? max : lo) : Number(stepMatch[2]);
		const step = stepMatch[3] === undefined ? 1 : Number(stepMatch[3]);
		if (step < 1 || lo < min || hi > max || hi < lo) return undefined;
		for (let v = lo; v <= hi; v += step) values.add(v);
	}
	return values;
}

/** Next minute-aligned slot strictly after `fromMs` for a 5-field cron, or undefined within a year. */
function nextCronSlot(expression, fromMs, tz) {
	if (typeof expression !== 'string') return undefined;
	const fields = expression.trim().split(/\s+/);
	if (fields.length !== 5) return undefined;
	const parsed = [
		parseCronField(fields[0], 0, 59),
		parseCronField(fields[1], 0, 23),
		parseCronField(fields[2], 1, 31),
		parseCronField(fields[3], 1, 12),
		parseCronField(fields[4], 0, 7),
	];
	if (parsed.some((f) => f === undefined)) return undefined;
	const [mins, hours, doms, months, dows] = parsed;
	const offsetAt = (epoch) => (tz ? tzOffsetMinutes(epoch, tz) : -new Date(epoch).getTimezoneOffset());
	const startOffset = offsetAt(fromMs);
	if (startOffset === null) return undefined;
	// Iterate in wall-clock-as-UTC space, then convert each candidate back.
	let wall = Math.floor((fromMs + startOffset * 60000) / MINUTE) * MINUTE + MINUTE;
	const wallLimit = wall + 1830 * 24 * HOUR + 2 * HOUR; // ~5 years, so leap-day crons resolve
	const dowMatches = (dow) => dows === null || dows.has(dow) || dows.has(dow === 0 ? 7 : dow);
	while (wall <= wallLimit) {
		const d = new Date(wall);
		const month = d.getUTCMonth() + 1;
		if (months !== null && !months.has(month)) { wall = Date.UTC(d.getUTCFullYear(), month, 1); continue; }
		const domOk = doms === null || doms.has(d.getUTCDate());
		const dowOk = dowMatches(d.getUTCDay());
		const dayOk = doms !== null && dows !== null ? domOk || dowOk : domOk && dowOk;
		if (!dayOk) { wall = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1); continue; }
		if (hours !== null && !hours.has(d.getUTCHours())) { wall = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours() + 1); continue; }
		if (mins !== null && !mins.has(d.getUTCMinutes())) { wall += MINUTE; continue; }
		let epoch = wall - (offsetAt(wall) ?? startOffset) * 60000;
		epoch = wall - (offsetAt(epoch) ?? startOffset) * 60000;
		if (epoch + (offsetAt(epoch) ?? startOffset) * 60000 === wall && epoch > fromMs) return epoch;
		wall += HOUR; // DST gap/fold: step past this wall time like OpenCode's nextCron.
	}
	return undefined;
}

/** "HH:MM" -> minutes after midnight, or null. */
function parseWindowMinutes(value) {
	const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || ''));
	return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function dailyWindowDateKey(date) {
	const pad = (n) => String(n).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * One randomized start inside the window per day: the minute is seeded by
 * the date, so every tick that day agrees on the same target with no state
 * to persist, and settle (followingDue) lands on tomorrow's seed. Local
 * time; the window itself is after-midnight by construction (start>=00:00).
 */
function dailyWindowTarget(trigger, dateKey) {
	const start = parseWindowMinutes(trigger?.windowStart);
	const end = parseWindowMinutes(trigger?.windowEnd);
	if (start === null || end === null || end <= start) return null;
	let hash = 0;
	for (const ch of `${trigger.windowStart}-${trigger.windowEnd}:${dateKey}`) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
	const total = start + (hash % (end - start + 1));
	const [year, month, day] = dateKey.split('-').map(Number);
	return new Date(year, month - 1, day, Math.floor(total / 60), total % 60).getTime();
}

/** The next daily-window slot strictly after `now` (today's seed, else tomorrow's). */
function nextDailyWindow(trigger, now) {
	const today = new Date(now);
	const todayTarget = dailyWindowTarget(trigger, dailyWindowDateKey(today));
	if (todayTarget === null) return undefined;
	if (todayTarget > now) return todayTarget;
	const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
	return dailyWindowTarget(trigger, dailyWindowDateKey(tomorrow)) ?? undefined;
}

/** The first slot strictly after `now` for a trigger (undefined for `at`/`event`). Missed slots are skipped. */
function followingDue(trigger, nextDueAt, now) {
	switch (trigger?.type) {
		case 'at':
		case 'event':
			return undefined;
		case 'daily-window':
			return nextDailyWindow(trigger, now);
		case 'every': {
			const every = parseDuration(trigger.every);
			if (every === null) return undefined;
			const due = nextDueAt ?? now;
			return due + (Math.floor((now - due) / every) + 1) * every;
		}
		case 'cron':
			return nextCronSlot(trigger.cron, now, trigger.tz);
		default:
			return undefined;
	}
}

/** Validate + decode a code result. Returns {state?, done?, send?} or throws with a reason. */
function decodeCodeResult(value) {
	if (value === undefined || value === null) return {};
	if (typeof value !== 'object' || Array.isArray(value)) throw new Error('expected nothing or an object');
	for (const key of Object.keys(value)) {
		if (!['state', 'done', 'send'].includes(key)) throw new Error(`unexpected key "${key}"`);
	}
	const out = {};
	if ('state' in value) {
		try {
			out.state = JSON.parse(JSON.stringify(value.state ?? null));
		} catch {
			throw new Error('state is not JSON-serializable');
		}
	}
	if ('done' in value) {
		if (typeof value.done !== 'boolean') throw new Error('done must be a boolean');
		out.done = value.done;
	}
	if ('send' in value && value.send !== undefined) {
		const send = value.send;
		if (!send || typeof send !== 'object' || Array.isArray(send)) throw new Error('send must be an object');
		for (const key of Object.keys(send)) {
			if (!['prompt', 'to'].includes(key)) throw new Error(`unexpected send key "${key}"`);
		}
		if (typeof send.prompt !== 'string' || !/\S/.test(send.prompt)) throw new Error('send.prompt must be non-empty text');
		out.send = { prompt: send.prompt };
	}
	return out;
}

function createToolsBridge(cwd) {
	const resolve = (p) => path.resolve(cwd, String(p ?? '.'));
	const read = async (parts, fn) => { try { return await fn(); } catch { return null; } };
	return {
		diskSpace: async (p) => read(p, async () => {
			const target = resolve(p ?? '.');
			const stats = fs.statfsSync(target);
			return {
				path: target,
				totalBytes: stats.blocks * stats.bsize,
				freeBytes: stats.bfree * stats.bsize,
				availableBytes: stats.bavail * stats.bsize,
			};
		}),
		fileExists: async (p) => fs.existsSync(resolve(p)),
		stat: async (p) => read(p, async () => {
			const s = fs.statSync(resolve(p));
			return { size: s.size, isFile: s.isFile(), isDirectory: s.isDirectory(), modifiedMs: s.mtimeMs };
		}),
		readText: async (p, maxBytes = 65536) => read(p, async () => {
			const buf = fs.readFileSync(resolve(p));
			return buf.subarray(0, Math.max(0, Number(maxBytes) || 0)).toString('utf8');
		}),
		listDir: async (p) => read(p, async () => fs.readdirSync(resolve(p)).sort().slice(0, 1000)),
	};
}

/** Run one code automation program. Returns {ok:true, ...decoded, output} or {ok:false, error, output?, unavailable?}. */
async function runCodeProgram(code, { input, tools, cwd }) {
	const referenced = new Set();
	for (const m of String(code).matchAll(/\btools\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*['"]([^'"]+)['"]\s*\])/g)) {
		referenced.add(m[1] || m[2]);
	}
	for (const name of referenced) {
		if (!(name in tools)) return { ok: false, unavailable: true, error: `${name} unavailable` };
	}
	const logs = [];
	const timers = new Set();
	const sandboxConsole = {};
	for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
		sandboxConsole[level] = (...args) => logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
	}
	const sandboxSetTimeout = (fn, ms, ...args) => {
		const id = setTimeout(() => { timers.delete(id); fn(...args); }, Math.max(0, Number(ms) || 0));
		timers.add(id);
		return id;
	};
	const sandboxClearTimeout = (id) => { clearTimeout(id); timers.delete(id); };
	const context = vm.createContext({
		console: sandboxConsole,
		tools,
		state: input.state,
		now: input.now,
		runs: input.runs,
		args: input.args ?? null,
		input,
		setTimeout: sandboxSetTimeout,
		clearTimeout: sandboxClearTimeout,
	}, { codeGeneration: { strings: false, wasm: false } });
	const wrapped = `;(async () => { globalThis.__automationResult = await (async () => {\n${code}\n})(); })()`;
	let timer = null;
	try {
		const promise = new vm.Script(wrapped, { filename: 'automation-code.js' }).runInContext(context, { timeout: TIMEOUT_MS });
		const value = await Promise.race([
			promise,
			new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out after ${TIMEOUT_MS}ms`)), TIMEOUT_MS); }),
		]);
		void value;
		const decoded = decodeCodeResult(context.__automationResult);
		return { ok: true, ...decoded, output: logs.length ? boundedOutput(logs.join('\n')) : undefined };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error), output: logs.length ? boundedOutput(logs.join('\n')) : undefined };
	} finally {
		if (timer) clearTimeout(timer);
		for (const id of timers) clearTimeout(id);
	}
}

function configPath(dataDir) {
	return path.join(dataDir, 'automations.json');
}

function loadConfig(dataDir) {
	let rawText;
	try {
		rawText = fs.readFileSync(configPath(dataDir), 'utf8');
	} catch {
		return { enabled: true, automations: [] };
	}
	let raw;
	try {
		raw = JSON.parse(rawText);
	} catch {
		// Corrupt config must never be silently overwritten by the next save:
		// quarantine the original bytes first, then start from empty.
		try { fs.renameSync(configPath(dataDir), `${configPath(dataDir)}.corrupt-${Date.now()}`); } catch { /* keep going */ }
		return { enabled: true, automations: [] };
	}
	{
		const list = Array.isArray(raw?.automations) ? raw.automations : [];
		return {
			enabled: raw?.enabled !== false,
			// Backfill stable ids onto legacy id-less entries at load, so
			// every lookup path resolves the same id (the next save
			// persists it). Index-derived ids must never depend on which
			// caller happens to resolve the entry.
			automations: list.map((entry, index) => (
				entry && typeof entry === 'object' && !(typeof entry.id === 'string' && entry.id)
					? { ...entry, id: automationId(entry, index) }
					: entry
			)),
		};
	}
}

function saveConfig(dataDir, config) {
	fs.mkdirSync(dataDir, { recursive: true });
	const file = configPath(dataDir);
	const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
		fs.renameSync(tmp, file);
	} finally {
		try { fs.unlinkSync(tmp); } catch { /* renamed away */ }
	}
}

/** Validate + normalise a model/user-created trigger. Throws with a readable reason. */
function validateAutomationTrigger(trigger, now = Date.now()) {
	if (!trigger || typeof trigger !== 'object' || Array.isArray(trigger)) throw new Error('trigger must be an object like {type:"at",at:"in 10 minutes"}');
	switch (trigger.type) {
		case 'at': {
			const atMs = parseTime(trigger.at, trigger.tz, now);
			if (atMs === null) throw new Error('trigger.at must be an ISO date/time or a relative time like "in 10 minutes"');
			if (atMs <= now) throw new Error('trigger.at must be in the future');
			return { type: 'at', at: new Date(atMs).toISOString(), ...(trigger.tz ? { tz: String(trigger.tz) } : {}) };
		}
		case 'every': {
			const ms = parseDuration(trigger.every);
			if (ms === null) throw new Error('trigger.every must be a duration like "1 hour" or "30 minutes"');
			if (ms < MIN_PROMPT_INTERVAL) throw new Error('trigger.every must be at least 1 minute for prompt automations');
			return { type: 'every', every: String(trigger.every) };
		}
		case 'cron': {
			if (nextCronSlot(trigger.cron, now, trigger.tz) === undefined) throw new Error('trigger.cron must be a valid 5-field cron expression');
			return { type: 'cron', cron: String(trigger.cron), ...(trigger.tz ? { tz: String(trigger.tz) } : {}) };
		}
		case 'daily-window': {
			const start = parseWindowMinutes(trigger.windowStart);
			const end = parseWindowMinutes(trigger.windowEnd);
			if (start === null || end === null) throw new Error('trigger.windowStart/windowEnd must be HH:MM times');
			if (end <= start) throw new Error('trigger.windowEnd must be after trigger.windowStart');
			return { type: 'daily-window', windowStart: String(trigger.windowStart), windowEnd: String(trigger.windowEnd) };
		}
		default:
			throw new Error(`unsupported trigger type: ${String(trigger.type)} (use at, every, or cron)`);
	}
}

/** Create a prompt automation (agent-facing helper behind the worker tools). */
function createAutomation(dataDir, input = {}) {
	const now = Number(input.now ?? Date.now());
	const name = String(input.name || '').trim().slice(0, 80);
	if (!name) throw new Error('automation needs a name');
	const prompt = String(input.prompt || '').trim();
	if (!prompt) throw new Error('automation needs prompt text to run later');
	const trigger = validateAutomationTrigger(input.trigger, now);
	const discord = input.discord === undefined ? true : input.discord;
	if (!(discord === true || discord === false || (typeof discord === 'string' && discord.trim()))) {
		throw new Error('discord must be true, false, or a Discord session key like "dm:<user id>"');
	}
	const config = loadConfig(dataDir);
	// Idempotency for looping weak brains: an identical prompt automation
	// (same validated trigger + prompt + discord target) returns the
	// existing entry instead of stacking duplicates on every retry.
	const fingerprint = (entry) => JSON.stringify({ t: entry.trigger, a: entry.action, d: entry.discord ?? null });
	const candidate = { trigger, action: { type: 'prompt', prompt }, discord };
	const existing = config.automations.find((entry) => fingerprint(entry) === fingerprint(candidate));
	if (existing) return { ...existing, deduplicated: true };
	let id = '';
	do {
		id = `aut_${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	} while (config.automations.some((entry, index) => automationId(entry, index) === id));
	const entry = { id, name, trigger, action: { type: 'prompt', prompt }, discord };
	config.automations.push(entry);
	saveConfig(dataDir, config);
	return entry;
}

/** List automations with ids (agent-facing helper). */
function listAutomations(dataDir) {
	return loadConfig(dataDir).automations.map((entry, index) => ({
		id: automationId(entry, index),
		name: entry.name,
		trigger: entry.trigger,
		actionType: entry.action?.type || null,
		discord: entry.discord ?? null,
		runtime: entry.runtime ? { status: entry.runtime.status || null, nextDueAt: entry.runtime.nextDueAt || null, lastOutcome: entry.runtime.lastOutcome || null } : null,
	}));
}

/** Delete one automation by id or exact name. */
function deleteAutomation(dataDir, idOrName) {
	const key = String(idOrName || '').trim();
	if (!key) throw new Error('automation id or name is required');
	const config = loadConfig(dataDir);
	const index = config.automations.findIndex((entry, i) => automationId(entry, i) === key || entry.id === key || entry.name === key);
	if (index === -1) return { deleted: false };
	const [entry] = config.automations.splice(index, 1);
	saveConfig(dataDir, config);
	return { deleted: true, entry };
}

function automationId(entry, index) {
	if (typeof entry?.id === 'string' && entry.id) return entry.id;
	return `aut_${index}_${String(entry?.name || 'automation').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40)}`;
}

/** Upsert an automation by stable id (host-registered definitions, e.g. the feed nightly). Preserves runtime state. */
function ensureAutomation(dataDir, def = {}) {
	const id = String(def.id || '').trim();
	if (!id) throw new Error('ensureAutomation needs a stable id');
	const trigger = validateAutomationTrigger(def.trigger, Date.now());
	const config = loadConfig(dataDir);
	const index = config.automations.findIndex((entry, at) => automationId(entry, at) === id || entry.id === id);
	const fields = {
		id,
		name: String(def.name || id),
		trigger,
		action: def.action || { type: 'prompt' },
		discord: def.discord === undefined ? true : def.discord,
		enabled: def.enabled !== false,
	};
	if (index >= 0) {
		const runtime = config.automations[index].runtime;
		config.automations[index] = { ...config.automations[index], ...fields, ...(runtime ? { runtime } : {}) };
		saveConfig(dataDir, config);
		return { created: false, entry: config.automations[index] };
	}
	const entry = { ...fields };
	config.automations.push(entry);
	saveConfig(dataDir, config);
	return { created: true, entry };
}

function createAutomationScheduler({ dataDir, deliverPrompt, deliverFeedNight, log = console } = {}) {
	if (!dataDir) throw new Error('createAutomationScheduler needs dataDir');
	const bridgeCwd = path.join(dataDir, 'assistant');
	const lockFile = path.join(dataDir, 'automations.lock');
	let timer = null;
	let leader = false;
	let leaseToken = null;
	let ticking = false;
	const inflight = new Set();

	const readLease = () => {
		try { return JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch { return null; }
	};
	const leaseOwnedByUs = () => {
		if (!leaseToken) return false;
		const owner = readLease();
		return !!owner && owner.pid === process.pid && owner.token === leaseToken;
	};

	const saveRuntime = (id, runtime) => {
		try {
			// Fencing: a process that lost the lease (stale-steal by a newer
			// leader) must not commit runtime over the winner's writes.
			if (leaseToken && !leaseOwnedByUs()) {
				leader = false;
				log?.error?.(`automation runtime save fenced for ${id}: lease lost`);
				return false;
			}
			const config = loadConfig(dataDir);
			let changed = false;
			config.automations = config.automations.map((entry, index) => {
				if (automationId(entry, index) !== id) return entry;
				changed = true;
				return { ...entry, id, runtime: { ...(entry.runtime || {}), ...runtime } };
			});
			if (changed) saveConfig(dataDir, config);
			return changed;
		} catch (error) {
			log?.error?.('automation runtime save failed', error);
			return false;
		}
	};

	const acquireLease = () => {
		try {
			fs.mkdirSync(dataDir, { recursive: true });
			const fd = fs.openSync(lockFile, 'wx');
			leaseToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
			fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token: leaseToken }), 'utf8');
			fs.closeSync(fd);
			leader = true;
			return true;
		} catch {
			try {
				const stat = fs.statSync(lockFile);
				const fresh = Date.now() - stat.mtimeMs < LEASE_STALE_MS;
				const owner = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
				// We already hold it (re-acquire on each tick): keep our token.
				if (owner.pid === process.pid && leaseToken && owner.token === leaseToken) {
					leader = true;
					return true;
				}
				let alive = false;
				try { process.kill(owner.pid, 0); alive = true; } catch {}
				if (fresh && alive && owner.pid !== process.pid) { leader = false; return false; }
			} catch {}
			try {
				leaseToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
				fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token: leaseToken }), 'utf8');
				leader = true;
				return true;
			} catch {
				return false;
			}
		}
	};

	const releaseLease = () => {
		if (!leader) return;
		leader = false;
		try {
			const owner = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
			if (owner.pid === process.pid && owner.token === leaseToken) fs.unlinkSync(lockFile);
		} catch {}
	};

	const heartbeat = () => {
		if (!leader) return;
		// Never overwrite another leader's lease: only refresh our own.
		if (!leaseOwnedByUs()) { leader = false; return; }
		try { fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token: leaseToken }), 'utf8'); } catch {}
	};

	const resolveCode = (action) => {
		if (typeof action?.code === 'string' && action.code) return action.code;
		if (typeof action?.script === 'string' && action.script) {
			const file = path.isAbsolute(action.script) ? action.script : path.join(dataDir, 'automations', action.script);
			return fs.readFileSync(file, 'utf8');
		}
		throw new Error('code action needs `code` or `script`');
	};

	const settleRun = (entry, runtime, ended) => {
		const trigger = entry.trigger || {};
		const expires = entry.expires ? parseTime(entry.expires, trigger.tz, ended) : null;
		let next = followingDue(trigger, runtime.nextDueAt ?? null, ended);
		if (next !== undefined && expires !== null && next > expires) next = undefined;
		if (runtime.done || next === undefined) {
			return { ...runtime, status: 'done', nextDueAt: null, updatedAt: ended };
		}
		return { ...runtime, status: entry.enabled === false ? 'paused' : 'active', nextDueAt: next, updatedAt: ended };
	};

	async function runEntry(entry, now, manual = false) {
		const id = automationId(entry, configIndex(entry));
		const runtime = { ...(entry.runtime || {}) };
		const run = Number(runtime.runCount || 0) + 1;
		const dueAt = manual ? now : (runtime.nextDueAt ?? now);
		const late = now - dueAt >= LATE_AFTER;
		const endedAt = Math.max(now, Date.now());
		const commit = (values) => {
			const next = { ...runtime, ...values, runCount: run, lastRunAt: now, retryAt: null };
			if (!manual) Object.assign(next, settleRun(entry, next, endedAt));
			else if (values.done) { next.status = 'done'; next.nextDueAt = null; }
			next.lastOutcome = values.lastOutcome || (late && !manual ? 'late' : 'fired');
			saveRuntime(id, next);
			return next;
		};
		// Commit-before-deliver: persist the advanced slot BEFORE prompting,
		// so a crash between delivery and the final commit can never refire
		// the same slot. If the slot cannot be persisted, do not deliver.
		const commitFiring = () => {
			if (manual) return;
			const firing = { ...runtime, runCount: run, lastRunAt: now, lastOutcome: 'firing', retryAt: null };
			Object.assign(firing, settleRun(entry, firing, endedAt));
			if (!saveRuntime(id, firing)) {
				throw new Error(`automation ${id} could not persist its firing slot; refusing to deliver`);
			}
		};
		try {
			const action = entry.action || {};
			if (action.type === 'prompt') {
				if (typeof action.prompt !== 'string' || !action.prompt.trim()) throw new Error('prompt action needs prompt text');
				commitFiring();
				const delivered = await deliverPrompt({ automation: { id, name: entry.name, discord: entry.discord ?? null }, text: action.prompt, sessionId: runtime.sessionId || null, run });
				return commit({ failures: 0, lastOutput: handoffOutput(`Prompted ${delivered?.sessionId || 'session'}`, undefined), ...(delivered?.sessionId ? { sessionId: delivered.sessionId } : {}) });
			}
			if (action.type === 'feed-night') {
				if (typeof deliverFeedNight !== 'function') throw new Error('feed-night action needs a host deliverFeedNight handler');
				commitFiring();
				const delivered = await deliverFeedNight({ automation: { id, name: entry.name, discord: entry.discord ?? null }, run });
				return commit({ failures: 0, lastOutput: boundedOutput(delivered?.summary || 'feed night complete'), ...(delivered?.state ? { state: delivered.state } : {}) });
			}
			if (action.type !== 'code') throw new Error(`unsupported action type: ${action.type}`);
			const code = resolveCode(action);
			const cwd = entry.directory && fs.existsSync(entry.directory) ? entry.directory : bridgeCwd;
			const outcome = await runCodeProgram(code, {
				cwd,
				tools: createToolsBridge(cwd),
				input: { state: runtime.state ?? null, now, runs: Number(runtime.runCount || 0), args: action.args ?? null },
			});
			const output = outcome.output;
			if (!outcome.ok && outcome.unavailable) {
				const next = { ...runtime, lastOutcome: 'skipped', lastOutput: boundedOutput(`skipped: ${outcome.error}`), retryAt: null, updatedAt: Date.now() };
				if (!manual) Object.assign(next, settleRun(entry, next, endedAt));
				saveRuntime(id, next);
				return next;
			}
			if (!outcome.ok) {
				const reason = output ? `${outcome.error}\n${output}` : outcome.error;
				const next = { ...runtime, failures: Number(runtime.failures || 0) + 1, lastOutcome: 'failed', lastOutput: boundedOutput(reason), retryAt: null, updatedAt: Date.now() };
				if (!manual) Object.assign(next, settleRun(entry, next, endedAt));
				saveRuntime(id, next);
				return next;
			}
			const values = {
				failures: 0,
				...(outcome.state !== undefined ? { state: outcome.state } : {}),
				lastOutput: output ?? null,
			};
			if (!outcome.send) return commit({ ...values, done: outcome.done === true });
			commitFiring();
			const delivered = await deliverPrompt({ automation: { id, name: entry.name, discord: outcome.send?.discord ?? entry.discord ?? null }, text: outcome.send.prompt, sessionId: runtime.sessionId || null, run });
			return commit({
				...values,
				done: outcome.done === true,
				lastOutput: handoffOutput(`Prompted ${delivered?.sessionId || 'session'}`, output),
				...(delivered?.sessionId ? { sessionId: delivered.sessionId } : {}),
			});
		} catch (error) {
			// Delivery/host failures back off instead of retrying every tick (OpenCode FAILED_RETRY).
			const next = {
				...runtime,
				failures: Number(runtime.failures || 0) + 1,
				lastOutcome: 'failed',
				lastOutput: boundedOutput(error instanceof Error ? error.message : String(error)),
				retryAt: now + FAILED_RETRY,
				updatedAt: now,
			};
			saveRuntime(id, next);
			log?.warn?.(`automation ${id} failed`, error);
			return next;
		}
	}

	const indexById = new Map();
	function configIndex(entry) {
		return indexById.get(automationId(entry, 0)) ?? 0;
	}

	function list() {
		const config = loadConfig(dataDir);
		return config.automations.map((entry, index) => {
			const id = automationId(entry, index);
			indexById.set(id, index);
			return {
				id,
				name: entry.name || id,
				trigger: entry.trigger,
				action: entry.action,
				enabled: config.enabled && entry.enabled !== false,
				runtime: entry.runtime || configIndexRuntime(entry),
				running: inflight.has(id),
			};
		});
	}
	function configIndexRuntime(entry) { return entry.runtime || {}; }

	function firstDueFor(entry, now) {
		const trigger = entry.trigger || {};
		switch (trigger.type) {
			case 'event':
				return null;
			case 'at': {
				const at = parseTime(trigger.at, trigger.tz, now);
				return at;
			}
			case 'every': {
				const every = parseDuration(trigger.every);
				return every === null ? null : now + every;
			}
			case 'cron':
				return nextCronSlot(trigger.cron, now, trigger.tz) ?? null;
			case 'daily-window':
				return nextDailyWindow(trigger, now) ?? null;
			default:
				return null;
		}
	}

	async function tickOnce(now = Date.now()) {
		if (ticking) return;
		if (!acquireLease()) return;
		ticking = true;
		try {
			heartbeat();
			const config = loadConfig(dataDir);
			if (!config.enabled) return;
			for (let index = 0; index < config.automations.length; index++) {
				const entry = config.automations[index];
				if (!entry || entry.enabled === false) continue;
				const id = automationId(entry, index);
				indexById.set(id, index);
				if (!entry.name || !entry.trigger?.type || !entry.action?.type) continue;
				if (entry.trigger.type === 'event' || entry.action.type === 'shell') {
					log?.warn?.(`automation ${id} skipped: ${entry.trigger.type === 'event' ? 'event triggers' : 'shell actions'} are not ported yet`);
					continue;
				}
				const runtime = { ...(entry.runtime || {}) };
				if (runtime.status === 'done' || runtime.status === 'paused') continue;
				if (runtime.retryAt && runtime.retryAt > now) continue;
				let due = runtime.nextDueAt ?? null;
				if (due === null || due === undefined) {
					due = firstDueFor(entry, now);
					if (due === null) continue;
					saveRuntime(id, { status: 'active', nextDueAt: due, createdAt: runtime.createdAt || now, updatedAt: now });
					if (due > now) continue;
				}
				if (due > now) continue;
				if (entry.expires) {
					const expires = parseTime(entry.expires, entry.trigger.tz, now);
					if (expires !== null && now > expires && now - due >= LATE_AFTER) {
						saveRuntime(id, { status: 'done', nextDueAt: null, lastOutcome: 'expired', retryAt: null, updatedAt: now });
						continue;
					}
				}
				inflight.add(id);
				try {
					await runEntry(entry, now, false);
				} finally {
					inflight.delete(id);
				}
			}
		} finally {
			ticking = false;
		}
	}

	async function runNow(id) {
		const config = loadConfig(dataDir);
		const index = config.automations.findIndex((entry, i) => automationId(entry, i) === id);
		if (index < 0) throw new Error(`Automation not found: ${id}`);
		indexById.set(id, index);
		const entry = config.automations[index];
		inflight.add(id);
		try {
			return await runEntry(entry, Date.now(), true);
		} finally {
			inflight.delete(id);
		}
	}

	return {
		start() {
			if (timer) return;
			fs.mkdirSync(path.join(dataDir, 'automations'), { recursive: true });
			fs.mkdirSync(bridgeCwd, { recursive: true });
			acquireLease();
			tickOnce().catch((error) => log?.error?.('automation tick failed', error));
			timer = setInterval(() => {
				heartbeat();
				tickOnce().catch((error) => log?.error?.('automation tick failed', error));
			}, 5000);
			timer.unref?.();
		},
		stop() {
			if (timer) clearInterval(timer);
			timer = null;
			releaseLease();
		},
		tickOnce,
		runNow,
		list,
		isLeader: () => leader,
	};
}

module.exports = {
	TIMEOUT_MS,
	MAX_OUTPUT_BYTES,
	MIN_CODE_INTERVAL,
	MIN_PROMPT_INTERVAL,
	boundedOutput,
	handoffOutput,
	parseDuration,
	parseTime,
	nextCronSlot,
	followingDue,
	decodeCodeResult,
	createToolsBridge,
	runCodeProgram,
	loadConfig,
	saveConfig,
	configPath,
	validateAutomationTrigger,
	createAutomation,
	listAutomations,
	deleteAutomation,
	ensureAutomation,
	nextDailyWindow,
	dailyWindowTarget,
	createAutomationScheduler,
};
