'use strict';
/**
 * One Analyst run over the feed queue.
 *
 * Flow: take the PID lock, read queue.jsonl, skip anything already analyzed,
 * read each thread with x_read, ask the analyst model for a verdict, then write
 * items.jsonl, seen.json and the derived feed-index.json, and build the Discord
 * report. Everything that needs the outside world is injected:
 *
 *   readThread(url) -> {status:'ok', text} | {status:'unavailable'|'error', error}
 *   analyze({system, task, record, thread}) -> the model's answer text
 *
 * That keeps the mechanics testable with no GPU, no model load and no network.
 * A post that fails stays un-seen, so the next run retries it; finished
 * verdicts are written one by one and stand.
 */
const fs = require('node:fs');
const { ensureStore, readJsonl, readSeen, writeSeen, appendJsonl } = require('./store.cjs');
const { acquireLock, releaseLock } = require('./lock.cjs');
const { buildAnalystSystem, buildAnalystTask, parseAnalystOutput } = require('./analyst.cjs');
const { localDate, itemFromRecord, saveAnalysis, saveMerge, regenerateIndex } = require('./results.cjs');
const { buildReport, saveReport, assembleComposedReport, selectReportItems, isStaleItem, classifyItem } = require('./report.cjs');
const { claimContainment } = require('./topics.cjs');
const { summarizeFeedback, latestFeedbackByPost } = require('./feedback.cjs');
const { readPreferences, personalFit } = require('./preferences.cjs');

function appendRunLog(paths, line) {
	try { fs.appendFileSync(paths.runsLog, `${new Date().toISOString()} ${line}\n`, 'utf8'); }
	catch { /* the log is diagnostics only */ }
}

function appendAttempt(paths, postId, kind, error) {
	try { fs.appendFileSync(paths.attempts, `${JSON.stringify({ post_id: String(postId), kind, error: String(error).slice(0, 200), at: new Date().toISOString() })}\n`, 'utf8'); }
	catch { /* diagnostics only */ }
}

function loadAttemptCounts(paths) {
	const counts = new Map();
	try {
		for (const line of fs.readFileSync(paths.attempts, 'utf8').split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				const row = JSON.parse(line);
				if (!row?.post_id) continue;
				const entry = counts.get(String(row.post_id)) || { invalid: 0, thread: 0 };
				if (row.kind === 'thread') entry.thread++;
				else if (row.kind === 'invalid-output' || row.kind === 'invalid-item') entry.invalid++;
				counts.set(String(row.post_id), entry);
			} catch { /* one bad line never hides the rest */ }
		}
	} catch { /* no attempts file yet */ }
	return counts;
}

const QUARANTINE_INVALID = 3;
const QUARANTINE_THREAD = 2;

/** Post ids already itemized, so a crash between the two writes cannot duplicate. */
function itemizedPostIds(paths) {
	return new Set(readJsonl(paths.items).map((item) => String(item?.post_id ?? '')).filter(Boolean));
}

/** Host + path of a source URL, ignoring scheme, www, query and fragment. */
function sourceKey(value) {
	if (!value) return '';
	try {
		const url = new URL(String(value));
		return `${url.hostname.toLowerCase().replace(/^www\./, '')}${url.pathname.toLowerCase().replace(/\/+$/, '')}`;
	} catch { return String(value).toLowerCase(); }
}

const DUPLICATE_CLAIM_CONTAINMENT = 0.5;

/** The earlier item of this run covering the same story, if any. */
function findDuplicate(item, earlierItems) {
	const key = sourceKey(item.source_url);
	return earlierItems.find((other) =>
		(key && other.source_url && sourceKey(other.source_url) === key)
		|| claimContainment(item.claim, other.claim) >= DUPLICATE_CLAIM_CONTAINMENT) || null;
}

async function runAnalyst({ root, analyze, readThread, memory = '', today, now = new Date(), log = () => {}, maxPosts = Infinity, composeReport = null }) {
	if (typeof analyze !== 'function' || typeof readThread !== 'function') throw new Error('runAnalyst needs readThread and analyze');
	const paths = ensureStore(root);
	const date = today || localDate(now);
	const lock = acquireLock(paths.lock, { log });
	if (!lock.acquired) {
		appendRunLog(paths, `run skipped: lock ${lock.reason}${lock.pid ? ` (pid ${lock.pid})` : ''}`);
		return { status: 'skipped', reason: lock.reason };
	}
	const summary = { status: 'ran', date, items: [], merged: [], failed: [], report: null };
	try {
		const seen = readSeen(paths.seen);
		const done = new Set([...Object.keys(seen), ...itemizedPostIds(paths)]);
		const pending = [];
		for (const row of readJsonl(paths.queue)) {
			const id = String(row?.post_id ?? '').trim();
			if (!id || done.has(id)) continue;
			done.add(id);
			pending.push({ ...row, post_id: id });
		}
		const priorItems = readJsonl(paths.items);
		// Dead-letter: posts that keep failing deterministically (invalid
		// output/item ≥3, thread gone ≥2) are quarantined in seen.json so
		// they stop burning a full analyst call every night. Transient
		// model/transport failures never count toward quarantine.
		const attemptCounts = loadAttemptCounts(paths);
		const runnable = [];
		for (const row of pending) {
			const counts = attemptCounts.get(row.post_id) || { invalid: 0, thread: 0 };
			if (counts.invalid >= QUARANTINE_INVALID || counts.thread >= QUARANTINE_THREAD) {
				const seenNow = readSeen(paths.seen);
				if (!seenNow[row.post_id]) {
					seenNow[row.post_id] = { status: 'quarantined', date };
					writeSeen(paths.seen, seenNow);
					appendRunLog(paths, `run ${date}: quarantined ${row.post_id} (${counts.invalid} invalid attempt(s), ${counts.thread} thread failure(s))`);
				}
				continue;
			}
			runnable.push(row);
		}
		const watchlist = fs.existsSync(paths.watchlist) ? fs.readFileSync(paths.watchlist, 'utf8') : '';
		const feedback = readJsonl(paths.feedback);
		const feedbackSummary = summarizeFeedback(feedback);
		const fit = personalFit(readPreferences(root),[...latestFeedbackByPost(feedback).values()],now.getTime());
		const system = buildAnalystSystem({ watchlist, memory, feedbackSummary });
		const merges = [];
		for (const row of runnable.slice(0, maxPosts)) {
			let thread;
			try { thread = await readThread(row.url, row); }
			catch (error) { thread = { status: 'error', error: String(error?.message || error) }; }
			if (!thread || thread.status !== 'ok' || !String(thread.text ?? '').trim()) {
				const error = `thread read failed: ${thread?.error || thread?.status || 'empty'}`;
				summary.failed.push({ post_id: row.post_id, error });
				appendRunLog(paths, `${row.post_id}: ${error}`);
				appendAttempt(paths, row.post_id, 'thread', error);
				continue;
			}
			let answer;
			try { answer = await analyze({ system, task: buildAnalystTask(row, thread.text), record: row, thread: thread.text, threadData: thread }); }
			catch (error) {
				const message = String(error?.message || error);
				summary.failed.push({ post_id: row.post_id, error: `analyst failed: ${message}` });
				appendRunLog(paths, `${row.post_id}: analyst failed: ${message}`);
				appendAttempt(paths, row.post_id, 'analyst-failed', message);
				continue;
			}
			const parsed = parseAnalystOutput(answer);
			if (parsed.error || parsed.errors.length) {
				const error = `invalid analyst output: ${parsed.error || parsed.errors.join('; ')}`;
				summary.failed.push({ post_id: row.post_id, error });
				appendRunLog(paths, `${row.post_id}: ${error}`);
				appendAttempt(paths, row.post_id, 'invalid-output', error);
				continue;
			}
			const record = parsed.records.find((entry) => String(entry?.post_id ?? '') === row.post_id);
			if (!record) {
				const error = 'invalid analyst output: no record for this post';
				summary.failed.push({ post_id: row.post_id, error });
				appendRunLog(paths, `${row.post_id}: ${error}`);
				appendAttempt(paths, row.post_id, 'invalid-output', error);
				continue;
			}
			if (record.merged_into) {
				merges.push({ postId: row.post_id, canonicalId: String(record.merged_into) });
				continue;
			}
			// Validate first: only a record that would actually save can be a
			// duplicate worth merging (an invalid record fails and retries).
			const checked = itemFromRecord(record, row, date);
			if (checked.errors.length) {
				const error = `invalid item: ${checked.errors.join('; ')}`;
				summary.failed.push({ post_id: row.post_id, error });
				appendRunLog(paths, `${row.post_id}: ${error}`);
				appendAttempt(paths, row.post_id, 'invalid-item', error);
				continue;
			}
			// Deterministic duplicate guard: two valid records in one run are
			// the same story when they cite the same source (host+path,
			// query ignored) or their claims substantially overlap — the
			// later one merges into the first instead of double-reporting.
			// Checked against this run's items AND every prior item: the
			// same story reposted on a later night merges into the original.
			const duplicateOf = findDuplicate(checked.item, [...priorItems, ...summary.items]);
			if (duplicateOf) {
				merges.push({ postId: row.post_id, canonicalId: String(duplicateOf.post_id) });
				continue;
			}
			const saved = saveAnalysis(paths, { record, queueRow: row, date });
			if (!saved.saved) {
				const error = `invalid item: ${saved.errors.join('; ')}`;
				summary.failed.push({ post_id: row.post_id, error });
				appendRunLog(paths, `${row.post_id}: ${error}`);
				continue;
			}
			summary.items.push(saved.item);
		}
		// Merges are resolved only after every full item of the run is known;
		// canonicals from prior runs are already analyzed and also resolve.
		const analyzed = new Set([...summary.items.map((item) => String(item.post_id)), ...priorItems.map((item) => String(item.post_id))]);
		for (const merge of merges) {
			if (merge.canonicalId === merge.postId || !analyzed.has(merge.canonicalId)) {
				const error = `merge target ${merge.canonicalId} was not analyzed in this run`;
				summary.failed.push({ post_id: merge.postId, error });
				appendRunLog(paths, `${merge.postId}: ${error}`);
				appendAttempt(paths, merge.postId, 'merge-target', error);
				continue;
			}
			saveMerge(paths, { postId: merge.postId, canonicalId: merge.canonicalId, date });
			summary.merged.push({ post_id: merge.postId, canonical_post_id: merge.canonicalId });
		}
		regenerateIndex(paths, new Date());
		// No "quiet day" message (the owner, Dec 13): an empty report hides real
		// breakage, so nothing is written or delivered unless there is actual
		// content; the log line says why the run was empty instead.
		const attempted = summary.items.length + summary.merged.length + summary.failed.length;
		{
			// Report-writer pass (the owner’s design): when the host provides a
			// composer, it comparatively chooses/orders the strongest
			// candidates from structured records only. Any failure or
			// invalid selection falls back to the deterministic template.
			let messages = null;
			const reported = readJsonl(paths.reported);
			if (typeof composeReport === 'function') {
				const candidates = selectReportItems(summary.items, { maxItems: 8, reported, today: date, poolOnly: true, fit })
					.map((item) => ({ ...item, personalFit:fit(item), stale: isStaleItem(classifyItem(item), reported, date) }));
				if (candidates.length >= 2) {
					try {
						const records = await composeReport(candidates, { date });
						messages = assembleComposedReport(records, candidates, { date, reported, fit });
						if (!messages) appendRunLog(paths, `run ${date}: report composer output rejected — template fallback`);
					} catch (error) {
						appendRunLog(paths, `run ${date}: report composer failed (${String(error?.message || error).slice(0, 120)}) — template fallback`);
					}
				}
			}
			const finalMessages = messages || buildReport(summary.items, { date, reported, fit });
			if (!finalMessages.length) {
				summary.report = null;
				appendRunLog(paths, `run ${date}: nothing to report (${summary.items.length} item(s), ${summary.merged.length} merged, ${attempted} attempted) — no message sent; if content was expected, check the collector/X login and the queue`);
			} else {
			const savedReport = saveReport(paths, finalMessages, { date, sentAt: new Date().toISOString() });
			const chosenItems = [];
			if (savedReport.messages.length > 1) {
				for (const message of savedReport.messages.slice(1)) {
					const hit = summary.items.find((item) => !chosenItems.includes(item) && message.includes(String(item.url)));
					if (hit) chosenItems.push(hit);
				}
			}
			for (const item of chosenItems) {
				const classified = classifyItem(item);
				appendJsonl(paths.reported, { post_id: String(item.post_id), date, category: classified.category, model_family: classified.modelFamily, claim: String(item.claim || '').slice(0, 200) });
			}
			summary.report = { ...savedReport, items: chosenItems.map((item) => { const classified = classifyItem(item); return { post_id: String(item.post_id), topic: item.topic, category: classified.category, model_family: classified.modelFamily, claim: item.claim }; }) };
			}
		}
		appendRunLog(paths, `run ${date}: ${summary.items.length} item(s), ${summary.merged.length} merged, ${summary.failed.length} failed`);
		return summary;
	} finally {
		releaseLock(paths.lock, { log });
	}
}

module.exports = { runAnalyst };
