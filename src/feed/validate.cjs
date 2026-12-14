'use strict';
/**
 * Runtime validators for the four Feed records, matching the JSON Schemas in
 * src/feed/schemas/. Each returns an array of error strings: empty means valid.
 * No dependency is added for this; the checks are the schema in code.
 */

const FOUND_BY = Object.freeze(['for_you', 'following', 'search', 'trusted', 'web']);
const VERDICTS = Object.freeze(['confirmed', 'partly_true', 'hype', 'false', 'unverifiable']);
const ACTIONS = Object.freeze(['none', 'try', 'download', 'decide']);
const SEEN_STATUS = Object.freeze(['analyzed', 'merged_into', 'quarantined']);

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isUrl = (value) => typeof value === 'string' && /^https?:\/\/[^\s]+$/.test(value);
const isDate = (value) => typeof value === 'string' && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const isIso = (value) => typeof value === 'string' && ISO.test(value) && !Number.isNaN(Date.parse(value));
const isNonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;

function unknownKeys(value, allowed, where, errors) {
	for (const key of Object.keys(value)) if (!allowed.includes(key)) errors.push(`${where}: unexpected key "${key}"`);
}

function validateQueueRecord(record) {
	const errors = [];
	if (!isObject(record)) return ['queue record: not an object'];
	const allowed = ['post_id', 'url', 'author', 'found_by', 'query', 'liked', 'saved_at', 'collector_note'];
	unknownKeys(record, allowed, 'queue record', errors);
	if (!isNonEmpty(record.post_id)) errors.push('queue record.post_id: required non-empty string');
	if (!isUrl(record.url)) errors.push('queue record.url: required http(s) URL');
	if (!isNonEmpty(record.author)) errors.push('queue record.author: required non-empty string');
	if (!FOUND_BY.includes(record.found_by)) errors.push(`queue record.found_by: one of ${FOUND_BY.join(', ')}`);
	if (!(record.query === null || typeof record.query === 'string')) errors.push('queue record.query: string or null');
	if (typeof record.liked !== 'boolean') errors.push('queue record.liked: boolean');
	if (!isIso(record.saved_at)) errors.push('queue record.saved_at: ISO date-time with offset');
	if (!isNonEmpty(record.collector_note)) errors.push('queue record.collector_note: required non-empty string');
	return errors;
}

function validateSeenEntry(postId, entry) {
	const errors = [];
	const where = `seen["${postId}"]`;
	if (!isNonEmpty(postId)) errors.push('seen: post id keys are non-empty strings');
	if (!isObject(entry)) return [...errors, `${where}: not an object`];
	unknownKeys(entry, ['status', 'date', 'verdict', 'canonical_post_id'], where, errors);
	if (!SEEN_STATUS.includes(entry.status)) errors.push(`${where}.status: one of ${SEEN_STATUS.join(', ')}`);
	if (!isDate(entry.date)) errors.push(`${where}.date: YYYY-MM-DD`);
	if (entry.status === 'analyzed') {
		if (!VERDICTS.includes(entry.verdict)) errors.push(`${where}.verdict: required for analyzed, one of ${VERDICTS.join(', ')}`);
		if (entry.canonical_post_id !== undefined) errors.push(`${where}.canonical_post_id: only for merged_into`);
	}
	if (entry.status === 'merged_into') {
		if (!isNonEmpty(entry.canonical_post_id)) errors.push(`${where}.canonical_post_id: required for merged_into`);
		if (entry.verdict !== undefined) errors.push(`${where}.verdict: only for analyzed`);
	}
	if (entry.status === 'quarantined') {
		if (entry.verdict !== undefined) errors.push(`${where}.verdict: only for analyzed`);
		if (entry.canonical_post_id !== undefined) errors.push(`${where}.canonical_post_id: only for merged_into`);
	}
	return errors;
}

function validateSeen(seen) {
	if (!isObject(seen)) return ['seen: must be one JSON object, not an array or JSONL'];
	return Object.entries(seen).flatMap(([postId, entry]) => validateSeenEntry(postId, entry));
}

function validateItem(item) {
	const errors = [];
	if (!isObject(item)) return ['item: not an object'];
	const allowed = ['post_id', 'url', 'date', 'claim', 'verdict', 'source_url', 'application', 'importance', 'action', 'topic', 'category', 'model_family'];
	unknownKeys(item, allowed, 'item', errors);
	if (!isNonEmpty(item.post_id)) errors.push('item.post_id: required non-empty string');
	if (!isUrl(item.url)) errors.push('item.url: required http(s) URL');
	if (!isDate(item.date)) errors.push('item.date: YYYY-MM-DD');
	if (!isNonEmpty(item.claim)) errors.push('item.claim: required non-empty string');
	if (!VERDICTS.includes(item.verdict)) errors.push(`item.verdict: one of ${VERDICTS.join(', ')}`);
	if (!(item.source_url === null || isUrl(item.source_url))) errors.push('item.source_url: primary-source URL or null when unverifiable');
	if (item.verdict !== 'unverifiable' && item.source_url === null) errors.push('item.source_url: null only when the verdict is unverifiable');
	if (!isNonEmpty(item.application)) errors.push('item.application: required non-empty string');
	if (!Number.isInteger(item.importance) || item.importance < 0 || item.importance > 100) errors.push('item.importance: integer 0-100');
	if (!ACTIONS.includes(item.action)) errors.push(`item.action: one of ${ACTIONS.join(', ')}`);
	if (!isNonEmpty(item.topic)) errors.push('item.topic: required non-empty string');
	if (item.category !== undefined && !isNonEmpty(item.category)) errors.push('item.category: optional non-empty string');
	if (item.model_family !== undefined && !isNonEmpty(item.model_family)) errors.push('item.model_family: optional non-empty string');
	return errors;
}

function validateFeedIndex(index) {
	if (!isObject(index)) return ['feed index: not an object'];
	const errors = [];
	unknownKeys(index, ['generated_at', 'items'], 'feed index', errors);
	if (!(index.generated_at === null || isIso(index.generated_at))) errors.push('feed index.generated_at: ISO date-time or null before the first generation');
	if (!Array.isArray(index.items)) return [...errors, 'feed index.items: array'];
	const ranks = new Set();
	index.items.forEach((entry, at) => {
		const { rank, ...item } = (entry && typeof entry === 'object' ? entry : {});
		const itemErrors = validateItem(item);
		for (const error of itemErrors) errors.push(`feed index.items[${at}]: ${error}`);
		if (!Number.isInteger(rank) || rank < 1) errors.push(`feed index.items[${at}].rank: integer >= 1`);
		else if (ranks.has(rank)) errors.push(`feed index.items[${at}].rank: duplicate ${rank}`);
		else ranks.add(rank);
	});
	return errors;
}

module.exports = {
	FOUND_BY, VERDICTS, ACTIONS, SEEN_STATUS,
	validateQueueRecord, validateSeenEntry, validateSeen, validateItem, validateFeedIndex,
};
