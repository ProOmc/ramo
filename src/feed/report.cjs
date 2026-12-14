'use strict';
/**
 * The Discord report of one day's analyzed items.
 *
 * A header message plus one message per item, at most five items. Hype and
 * false items are recorded in the store but never enter the report, and
 * neither does an item without a usable primary source (unverifiable items
 * with a null, X, or search-page source stay in the index only). Every
 * message is kept under Discord's 2000-character limit, and the report is
 * saved to feed/reports/ exactly as it would be sent.
 */
const fs = require('node:fs');
const path = require('node:path');
const { rankItems, isXUrl, isSearchUrl } = require('./results.cjs');
const { classifyTopic, claimContainment } = require('./topics.cjs');

const MAX_ITEMS = 5;
const MAX_MESSAGE = 2000;

/** Verdicts that never reach Discord. */
const rejected = (item) => item.verdict === 'hype' || item.verdict === 'false';

/** Only an item backed by a real primary source may be reported. */
const hasUsableSource = (item) => !!item.source_url && !isXUrl(item.source_url) && !isSearchUrl(item.source_url);

/** Cut to the Discord limit without splitting a surrogate pair. */
function clampMessage(text, limit = MAX_MESSAGE) {
	const value = String(text ?? '');
	if (value.length <= limit - 10) return value;
	return `${value.slice(0, limit - 11).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

/** One item message in the agreed format (brief Step 2, Section 7 of the spec). */
function itemMessage(item) {
	return clampMessage([
		`**${item.claim}** - ${String(item.verdict).replace(/_/g, ' ')}`,
		`Why it matters for you: ${item.application}`,
		`Source: ${item.source_url || 'no primary source found'} Post: ${item.url}`,
		`Action: ${item.action}`,
	].join('\n'));
}

function headerMessage(items, date) {
	return `Ramo Feed · ${date} · ${items.length} item${items.length === 1 ? '' : 's'}\nReact 👍 relevant · 👎 not relevant`;
}

/** Category/family for an item: stored fields win, classifier fills legacy items. */
function classifyItem(item) {
	const classified = classifyTopic(item);
	return {
		item,
		category: typeof item?.category === 'string' && item.category ? item.category : classified.category,
		modelFamily: item?.model_family || item?.modelFamily || classified.modelFamily,
	};
}

const RELEASE_MARKERS = /\b(released|launched|ships|now available|just dropped|announced today)\b/i;

function daysBetween(fromDate, toDate) {
	const a = Date.parse(`${String(fromDate || '').slice(0, 10)}T12:00:00Z`);
	const b = Date.parse(`${String(toDate || '').slice(0, 10)}T12:00:00Z`);
	return Number.isFinite(a) && Number.isFinite(b) ? Math.round((b - a) / 86400000) : null;
}

/**
 * Already-reported stories are demoted, not re-presented as new: same post,
 * or same family + substantially overlapping claim within 14 days — unless
 * an older report (≥7 days) is followed by a genuinely new development.
 */
function isStaleItem(classified, reported = [], today = '') {
	const item = classified?.item || {};
	const day = String(today || item.date || '');
	for (const prior of reported || []) {
		if (!prior?.post_id) continue;
		if (String(prior.post_id) === String(item.post_id)) return true;
		const age = daysBetween(prior.date, day);
		if (age === null || age < 0 || age > 14) continue;
		const containment = claimContainment(item.claim, prior.claim);
		if (containment < 0.5) continue;
		const priorFamily = prior.model_family || prior.modelFamily || 'other';
		const sameFamily = classified.modelFamily !== 'other' && classified.modelFamily === priorFamily;
		if (!sameFamily && containment < 0.65) continue;
		if (age >= 7 && RELEASE_MARKERS.test(String(item.claim || ''))) continue;
		return true;
	}
	return false;
}

const isDifferentModelBucket = (e) => e.category === 'ai-models' || (e.category === 'local-ai' && e.modelFamily !== 'qwen');
const isHardwareBucket = (e) => e.category === 'hardware' || e.category === 'deals';
const isWildcardBucket = (e) => !['local-ai', 'ai-models', 'hardware', 'deals'].includes(e.category);

/**
 * Diversity-aware selection for the daily report (max 5): at most 2 items
 * per model family and at most 3 local-AI items; reserve slots for a
 * different-model/technique item, a hardware/freebie item and a
 * wildcard/non-AI item when qualifying items exist; already-reported
 * stories are demoted below fresh ones. No qualifying item for a reserved
 * slot fills with the best remaining (family cap relaxed only as a last
 * resort) — never weak filler beyond the reportable pool.
 */
function selectReportItems(items, { maxItems = MAX_ITEMS, reported = [], today = '', poolOnly = false, fit = () => 0 } = {}) {
	const pool = reportableItems(items).map(classifyItem).map(entry=>({...entry,fit:fit(entry.item)}));
	pool.sort((a,b)=>Number(b.item.importance)+b.fit-Number(a.item.importance)-a.fit);
	const day = String(today || pool[0]?.item.date || '');
	const annotated = pool.map((entry) => ({ ...entry, stale: isStaleItem(entry, reported, day) }));
	const fresh = annotated.filter((entry) => !entry.stale);
	const stale = annotated.filter((entry) => entry.stale);
	if (poolOnly) return [...fresh, ...stale].slice(0, Math.max(0, maxItems)).map((entry) => entry.item);
	const chosen = [];
	const taken = new Set();
	const fam = new Map();
	let local = 0;
	const famCount = (family) => fam.get(family) || 0;
	const canTake = (entry, { ignoreFamily = false, ignoreLocal = false } = {}) =>
		chosen.length < maxItems && !taken.has(entry.item)
		&& (ignoreFamily || entry.modelFamily === 'other' || famCount(entry.modelFamily) < 2)
		&& (ignoreLocal || !(entry.category === 'local-ai' && local >= 3));
	const take = (entry) => {
		chosen.push(entry);
		taken.add(entry.item);
		fam.set(entry.modelFamily, famCount(entry.modelFamily) + 1);
		if (entry.category === 'local-ai') local++;
	};
	const focused = fresh.some(entry=>entry.fit>=20);
	for (const bucket of [isDifferentModelBucket, isHardwareBucket, isWildcardBucket]) {
		const pick = fresh.find(entry=>bucket(entry) && (!focused || entry.fit>=20) && canTake(entry));
		if (pick) take(pick);
	}
	for (const entry of fresh) { if (chosen.length >= maxItems) break; if (canTake(entry)) take(entry); }
	// Fallback relaxation only for a monochromatic pool: when no non-local
	// item exists at all, fill with the best remaining instead of shipping a
	// short report. With alternatives present the caps stay hard.
	if (!focused && !fresh.some((entry) => entry.category !== 'local-ai')) {
		if (chosen.length < maxItems) for (const entry of fresh) { if (chosen.length >= maxItems) break; if (canTake(entry, { ignoreLocal: true })) take(entry); }
		if (chosen.length < maxItems) for (const entry of fresh) { if (chosen.length >= maxItems) break; if (!taken.has(entry.item)) take(entry); }
	}
	if (chosen.length < maxItems) for (const entry of stale) { if (chosen.length >= maxItems) break; if (!taken.has(entry.item)) take(entry); }
	const order = new Map(pool.map((entry, at) => [entry.item, at]));
	return chosen.sort((a, b) => order.get(a.item) - order.get(b.item)).map((entry) => entry.item);
}

/** True when a composed selection breaks the diversity/staleness rules. */
function selectionViolates(chosenClassified, allClassified, fit) {
	const fam = new Map();
	let local = 0;
	for (const entry of chosenClassified) {
		if (entry.modelFamily !== 'other') fam.set(entry.modelFamily, (fam.get(entry.modelFamily) || 0) + 1);
		if (entry.category === 'local-ai') local++;
	}
	if ([...fam.values()].some((count) => count > 2)) return true;
	if (local > 3) return true;
	const freshPool = allClassified.filter((entry) => !entry.stale);
	if (freshPool.some(entry=>fit(entry.item)>=20)) {
		if (!chosenClassified.some(entry=>!entry.stale && fit(entry.item)>=20)) return true;
	} else {
		if (freshPool.some(isDifferentModelBucket) && !chosenClassified.some(isDifferentModelBucket)) return true;
		if (freshPool.some(isWildcardBucket) && !chosenClassified.some(isWildcardBucket)) return true;
	}
	if (chosenClassified.some((entry) => entry.stale) && freshPool.length >= chosenClassified.length) return true;
	return false;
}

/**
 * The messages to send, in order. An empty or all-rejected day produces NO
 * report at all (the owner: a "quiet day" message hides breakage) - the caller
 * logs a diagnostic instead.
 * @returns {string[]}
 */
function buildReport(items, { date, maxItems = MAX_ITEMS, reported = [], fit } = {}) {
	const real = selectReportItems(items, { maxItems, reported, today: date, fit });
	if (!real.length) return [];
	return [headerMessage(real, date), ...real.map(itemMessage)];
}

/** Ranked, reportable candidates: real verdicts backed by a usable source. */
function reportableItems(items) {
	return rankItems(items ?? []).filter((item) => !rejected(item) && hasUsableSource(item));
}

const REPORT_FENCE = /```report\s*\r?\n([\s\S]*?)```/g;

/** Parse the report-writer agent's answer (last ```report block, JSON lines). */
function parseReportOutput(text) {
	const blocks = [...String(text ?? '').matchAll(REPORT_FENCE)];
	if (!blocks.length) return { records: [], error: 'no ```report block in the answer' };
	const records = [];
	for (const line of blocks.at(-1)[1].split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try { records.push(JSON.parse(trimmed)); } catch { /* skip unparsable lines; assembly validates */ }
	}
	return records.length ? { records, error: null } : { records, error: 'the report block was empty' };
}

/**
 * Validate the report-writer's selection against the candidate records and
 * assemble the final messages, or return null (caller falls back to the
 * deterministic template). Per-item salvage: records that fail validation
 * are skipped, valid ones still compose. Every kept message must cite its
 * record's own claim opening, source URL and post URL.
 */
function assembleComposedReport(records, candidates, { date, maxItems = MAX_ITEMS, reported = [], fit = () => 0 } = {}) {
	if (!Array.isArray(records) || !records.length) return null;
	const byId = new Map((candidates || []).map((item) => [String(item.post_id), item]));
	const seen = new Set();
	const chosen = [];
	for (const record of records) {
		if (chosen.length >= maxItems) break;
		const item = byId.get(String(record?.post_id ?? ''));
		if (!item || seen.has(item.post_id)) continue;
		const message = String(record?.message || '').trim();
		if (!message || !message.includes(item.source_url) || !message.includes(item.url)) continue;
		if (!message.includes(String(item.claim || '').slice(0, 40))) continue;
		seen.add(item.post_id);
		chosen.push({ item, message: clampMessage(message) });
	}
	if (!chosen.length) return null;
	const day = String(date || '');
	const annotate = (entry) => ({ ...entry, stale: isStaleItem(entry, reported, day) });
	const chosenClassified = chosen.map((entry) => annotate(classifyItem(entry.item)));
	const allClassified = (candidates || []).map((item) => annotate(classifyItem(item)));
	if (selectionViolates(chosenClassified, allClassified, fit)) return null;
	return [headerMessage(chosen.map((entry) => entry.item), date), ...chosen.map((entry) => entry.message)];
}

/**
 * Save the report exactly as sent: the message array as JSON, plus a readable
 * Markdown copy. Returns the paths.
 */
function saveReport(paths, messages, { date, sentAt = new Date().toISOString() } = {}) {
	fs.mkdirSync(paths.reports, { recursive: true });
	const base = path.join(paths.reports, String(date));
	const exact = `${base}.json`;
	const readable = `${base}.md`;
	fs.writeFileSync(exact, `${JSON.stringify({ date, sent_at: sentAt, messages }, null, 2)}\n`, 'utf8');
	fs.writeFileSync(readable, `${messages.join('\n\n')}\n`, 'utf8');
	return { exact, readable, messages };
}

module.exports = { MAX_ITEMS, MAX_MESSAGE, clampMessage, itemMessage, buildReport, saveReport, reportableItems, parseReportOutput, assembleComposedReport, selectReportItems, isStaleItem, classifyItem };
