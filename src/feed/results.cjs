'use strict';
/**
 * Applying analyst records to the store: items.jsonl append, seen.json update
 * (analyzed / merged_into) and the derived feed-index.json.
 *
 * Writes happen per post, in this order (item first, then seen), so a crash
 * never loses a finished verdict and never marks an unfinished one as done.
 */
const fs = require('node:fs');
const { appendJsonl, readJsonl, readSeen, writeSeen } = require('./store.cjs');
const { validateItem, validateFeedIndex } = require('./validate.cjs');
const { classifyTopic } = require('./topics.cjs');

/** The X post itself can never be the primary source. */
const isXUrl = (value) => typeof value === 'string' && /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\//i.test(value);

const SEARCH_HOSTS = new Set(['duckduckgo.com', 'bing.com', 'yahoo.com', 'baidu.com', 'yandex.com', 'brave.com', 'startpage.com']);
/** A search-results page is a pointer to sources, never a primary source itself. */
function isSearchUrl(value) {
	if (typeof value !== 'string') return false;
	let url;
	try { url = new URL(value); } catch { return false; }
	const host = url.hostname.toLowerCase().replace(/^www\./, '');
	if (SEARCH_HOSTS.has(host) || /^google\./.test(host)) return true;
	return url.pathname.toLowerCase().split('/').includes('search');
}

/** Local calendar date, YYYY-MM-DD. */
function localDate(now = new Date()) {
	const pad = (n) => String(n).padStart(2, '0');
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Rank the feed. Only the hard rules are applied: hype and false always rank
 * below everything real, then the analyst's own importance orders the rest.
 * There is deliberately no numeric formula - the analyst owns the ordering
 * and explains it when it is not obvious.
 */
function rankItems(items) {
	const rejected = (item) => item.verdict === 'hype' || item.verdict === 'false';
	return [...items].sort((left, right) =>
		Number(rejected(left)) - Number(rejected(right))
		|| Number(right.importance) - Number(left.importance)
		|| String(left.post_id).localeCompare(String(right.post_id)));
}

/** feed-index.json from every item ever written, ranked and numbered. */
function buildIndex(items, generatedAt) {
	return {
		generated_at: generatedAt,
		items: rankItems(items).map((item, at) => ({
			...item,
			// Legacy hygiene: pre-validation items may cite an X post or a
			// search page as their source; the index never presents those.
			source_url: item.verdict === 'unverifiable' && (isXUrl(item.source_url) || isSearchUrl(item.source_url)) ? null : item.source_url,
			rank: at + 1,
		})),
	};
}

/**
 * The stored item for one analyst object, or the errors that keep it out.
 * Identity fields come from the queue record, never from the model.
 */
function itemFromRecord(record, queueRow, date) {
	const classified = classifyTopic({ claim: record.claim, topic: record.topic, application: record.application, url: queueRow.url });
	const item = {
		post_id: queueRow.post_id,
		url: queueRow.url,
		date,
		claim: record.claim,
		verdict: record.verdict,
		source_url: record.source_url ?? null,
		application: record.application,
		importance: record.importance,
		action: record.action,
		topic: record.topic,
		category: typeof record.category === 'string' && record.category.trim() ? record.category.trim() : classified.category,
		model_family: typeof record.model_family === 'string' && record.model_family.trim() ? record.model_family.trim() : classified.modelFamily,
	};
	// An unverifiable verdict means "no primary source could be found" — if
	// the analyst still cited the X post or a search page, record the honest
	// null instead of failing the post forever. A sourced verdict citing a
	// pointer is refused below and retries.
	if (item.verdict === 'unverifiable' && (isXUrl(item.source_url) || isSearchUrl(item.source_url))) item.source_url = null;
	const errors = validateItem(item);
	if (isXUrl(item.source_url)) errors.push('source_url: the X post is a pointer, not a primary source');
	if (isSearchUrl(item.source_url)) errors.push('source_url: a search-results page is not a primary source');
	return { item, errors };
}

/** Append one analyzed post and mark it seen. Nothing is written on errors. */
function saveAnalysis(paths, { record, queueRow, date }) {
	const { item, errors } = itemFromRecord(record, queueRow, date);
	if (errors.length) return { saved: false, errors };
	appendJsonl(paths.items, item);
	const seen = readSeen(paths.seen);
	seen[queueRow.post_id] = { status: 'analyzed', date, verdict: item.verdict };
	writeSeen(paths.seen, seen);
	return { saved: true, item };
}

/** Record a duplicate post as merged into its canonical one. */
function saveMerge(paths, { postId, canonicalId, date }) {
	const seen = readSeen(paths.seen);
	seen[postId] = { status: 'merged_into', date, canonical_post_id: canonicalId };
	writeSeen(paths.seen, seen);
	return true;
}

/** Rewrite feed-index.json from items.jsonl. */
function regenerateIndex(paths, now = new Date()) {
	const index = buildIndex(readJsonl(paths.items), now.toISOString());
	const errors = validateFeedIndex(index);
	if (errors.length) throw new Error(`feed index invalid: ${errors.slice(0, 3).join('; ')}`);
	fs.writeFileSync(paths.index, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
	return index;
}

module.exports = { isXUrl, isSearchUrl, localDate, rankItems, buildIndex, itemFromRecord, saveAnalysis, saveMerge, regenerateIndex };
