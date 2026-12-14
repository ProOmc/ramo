'use strict';
/**
 * The persistent Feed store: files outside chat context, under Ramo's data dir
 * (%APPDATA%\Ramo\work\feed by default). No credentials, cookies, or session
 * data are ever written here.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { SEED_WATCHLIST } = require('./watchlist.cjs');

const DEFAULT_ROOT = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Ramo', 'work', 'feed');

const FILES = Object.freeze({
	watchlist: 'watchlist.md',
	queue: 'queue.jsonl',
	items: 'items.jsonl',
	seen: 'seen.json',
	index: 'feed-index.json',
	runsLog: 'runs.log',
	attempts: 'attempts.jsonl',
	lock: '.lock',
	reports: 'reports',
	feedback: 'feedback.jsonl',
	discordMessages: 'discord-messages.jsonl',
	reported: 'reported.jsonl',
});

/** Every file the store owns, with its starting content (null = empty file). */
function initialContents() {
	return {
		[FILES.watchlist]: SEED_WATCHLIST,
		[FILES.queue]: '',
		[FILES.items]: '',
		[FILES.seen]: '{}\n',
		[FILES.index]: `${JSON.stringify({ generated_at: null, items: [] }, null, 2)}\n`,
		[FILES.runsLog]: '',
		[FILES.attempts]: '',
	};
}

function storePaths(root = DEFAULT_ROOT) {
	const base = path.resolve(root);
	return {
		root: base,
		watchlist: path.join(base, FILES.watchlist),
		queue: path.join(base, FILES.queue),
		items: path.join(base, FILES.items),
		seen: path.join(base, FILES.seen),
		index: path.join(base, FILES.index),
		runsLog: path.join(base, FILES.runsLog),
		attempts: path.join(base, FILES.attempts),
		lock: path.join(base, FILES.lock),
		reports: path.join(base, FILES.reports),
		// Lazily created by appendJsonl on first use (not part of the seeded set).
		feedback: path.join(base, FILES.feedback),
		discordMessages: path.join(base, FILES.discordMessages),
		reported: path.join(base, FILES.reported),
	};
}

/** Create anything missing. Existing files are never overwritten. */
function ensureStore(root = DEFAULT_ROOT) {
	const paths = storePaths(root);
	fs.mkdirSync(paths.root, { recursive: true });
	fs.mkdirSync(paths.reports, { recursive: true });
	const created = [];
	for (const [name, content] of Object.entries(initialContents())) {
		const file = path.join(paths.root, name);
		if (fs.existsSync(file)) continue;
		fs.writeFileSync(file, content, 'utf8');
		created.push(name);
	}
	return { ...paths, created };
}

/** Append one JSON object as a line (queue.jsonl / items.jsonl). */
function appendJsonl(file, record) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
}

/** Read a JSONL file, skipping blank lines; a malformed line throws with its line number — except a torn final line (crash mid-append), which is skipped. */
function readJsonl(file) {
	if (!fs.existsSync(file)) return [];
	const rows = [];
	const nonEmpty = fs.readFileSync(file, 'utf8').split(/\r?\n/).map((line, index) => ({ line, index })).filter(({ line }) => line.trim());
	nonEmpty.forEach(({ line, index }, position) => {
		try { rows.push(JSON.parse(line)); }
		catch (error) {
			if (position !== nonEmpty.length - 1) throw new Error(`${path.basename(file)} line ${index + 1}: ${error.message}`);
		}
	});
	return rows;
}

/**
 * seen.json is ONE JSON object, rewritten atomically (tmp + rename), never
 * appended to: a torn write would corrupt every key at once.
 */
function readSeen(file) {
	if (!fs.existsSync(file)) return {};
	const parsed = JSON.parse(fs.readFileSync(file, 'utf8') || '{}');
	return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function writeJsonObject(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
	fs.renameSync(tmp, file);
}

module.exports = { DEFAULT_ROOT, FILES, initialContents, storePaths, ensureStore, appendJsonl, readJsonl, readSeen, writeSeen:writeJsonObject, writeJsonObject };
