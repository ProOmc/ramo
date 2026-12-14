'use strict';
/**
 * Read-only view of the Feed store for the live/overnight activity view.
 *
 * It never writes: the files it reads are the pipeline's own store
 * (queue.jsonl, items.jsonl, seen.json, feed-index.json, runs.log, reports/).
 * Sizes are capped so the view stays light no matter how large the archive
 * grows; the caps keep the newest records.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {readLock, defaultIsAlive} = require('../feed/lock.cjs');

const DEFAULT_ROOT = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Ramo', 'work', 'feed');

const LIMITS = Object.freeze({
	queue: 80,
	items: 80,
	runs: 40,
	reportChars: 8000,
});

const FILES = Object.freeze({
	watchlist: 'watchlist.md',
	queue: 'queue.jsonl',
	items: 'items.jsonl',
	seen: 'seen.json',
	index: 'feed-index.json',
	runs: 'runs.log',
	reports: 'reports',
	lock: '.lock',
});

function readText(file) {
	try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

/** Parse JSONL, skipping malformed lines; keeps the newest `limit` rows. */
function readJsonl(file, limit) {
	const text = readText(file);
	if (text === null) return { rows: [], total: 0, present: false };
	const all = [];
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try { all.push(JSON.parse(line)); } catch { /* one bad line never hides the rest */ }
	}
	const rows = limit > 0 ? all.slice(-limit) : all;
	return { rows, total: all.length, present: true };
}

function readJson(file, fallback) {
	const text = readText(file);
	if (text === null || !text.trim()) return fallback;
	try { return JSON.parse(text); } catch { return fallback; }
}

/** The newest daily report, exact message array plus a readable joined copy. */
function reportDates(dir) {
	try { return fs.readdirSync(dir).filter(name=>/^\d{4}-\d{2}-\d{2}\.json$/.test(name))
		.sort().reverse().slice(0,30).map(name=>name.slice(0,10)); } catch { return []; }
}

function latestReport(dir, date, dates = reportDates(dir)) {
	const selected = dates.includes(date) ? date : dates[0];
	const name = selected && selected+'.json';
	if (!name) return null;
	const saved = readJson(path.join(dir, name), null);
	if (!saved || !Array.isArray(saved.messages)) return null;
	const messages = saved.messages.map((message) => String(message ?? '').slice(0, LIMITS.reportChars));
	const md = readText(path.join(dir, name.replace(/\.json$/, '.md')));
	return {
		date: String(saved.date || name.slice(0, 10)),
		sent_at: saved.sent_at || null,
		messages,
		text: (md ?? messages.join('\n\n')).slice(0, LIMITS.reportChars * 2),
	};
}

/**
 * One snapshot the activity view can render.
 * Every entry names the file it came from; nothing is invented.
 */
function readFeed(root = DEFAULT_ROOT, date) {
	const base = path.resolve(root);
	const queue = readJsonl(path.join(base, FILES.queue), 0);
	const items = readJsonl(path.join(base, FILES.items), 0);
	const seen = readJson(path.join(base, FILES.seen), {});
	const index = readJson(path.join(base, FILES.index), null);
	const runsText = readText(path.join(base, FILES.runs));
	const runs = runsText === null ? [] : runsText.split(/\r?\n/).filter((line) => line.trim()).slice(-LIMITS.runs);
	const reportsDir = path.join(base, FILES.reports);
	const dates = reportDates(reportsDir);
	const report = latestReport(reportsDir,date,dates);
	const preferences = require('../feed/preferences.cjs').readPreferences(base);
	if (report) {
		const { latestFeedbackByPost, readFeedbackRecords } = require('../feed/feedback.cjs');
		const rated = latestFeedbackByPost(readFeedbackRecords(base));
		report.entries = report.messages.slice(1).map(text => {
			const url = /\bPost: (https?:\/\/[^\s]+)/.exec(text)?.[1];
			const item = url && items.rows.findLast(row => row.url === url);
			const feedback = item && rated.get(String(item.post_id));
			return { text, item: item || undefined, postId: item?.post_id, reaction: feedback?.reaction ?? null, note: feedback?.note || '' };
		});
	}
	const lock = readLock(path.join(base, FILES.lock));
    const locked = defaultIsAlive(lock?.pid);
	const seenIds = seen && typeof seen === 'object' && !Array.isArray(seen) ? Object.keys(seen) : [];
	const done = new Set([...seenIds, ...items.rows.map(row => String(row?.post_id ?? ''))]);
    const pending = new Set(queue.rows.map(row => String(row?.post_id ?? '').trim()).filter(id => id&&!done.has(id))).size;
	const statuses = seenIds.map((id) => String(seen[id]?.status || ''));
	return {
		root: base,
		// The store location, file by file, exactly as the pipeline writes it.
		store: {
			watchlist: path.join(base, FILES.watchlist),
			queue: path.join(base, FILES.queue),
			items: path.join(base, FILES.items),
			seen: path.join(base, FILES.seen),
			index: path.join(base, FILES.index),
			runs: path.join(base, FILES.runs),
			reports: path.join(base, FILES.reports),
		},
		counts: {
			queued: queue.total,
            pending,
			analyzed: items.total,
			seen: seenIds.length,
			merged: statuses.filter((status) => status === 'merged_into').length,
			quarantined: statuses.filter((status) => status === 'quarantined').length,
			indexed: Array.isArray(index?.items) ? index.items.length : 0,
		},
		queue: queue.rows.slice(-LIMITS.queue),
		queueTruncated: queue.total > LIMITS.queue,
		items: items.rows.slice(-LIMITS.items),
		itemsTruncated: items.total > LIMITS.items,
		seen,
		index: index && Array.isArray(index.items) ? { generated_at: index.generated_at || null, items: index.items.slice(-LIMITS.items) } : null,
		runs,
		report, dates, preferences,
		// A live run holds the PID lock; a stale one is the scheduler's to take over.
		locked,
		lockPid: locked ? lock.pid : null,
	};
}

module.exports = { DEFAULT_ROOT, LIMITS, FILES, readFeed, latestReport, readJsonl };
