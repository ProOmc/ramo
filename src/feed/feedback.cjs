'use strict';
/**
 * the owner’s Discord reaction feedback for feed reports.
 *
 * Every report item message sent to Discord is mapped (channel/session +
 * message id → post) in discord-messages.jsonl at send time. At the start
 * of a later feed run the gateway fetches the owner’s 👍/👎 reactions on those
 * messages and appends observations to feedback.jsonl. Summaries of the
 * latest stance per post feed the collector judge, search planning, the
 * analyst and report selection — taste evidence, learned slowly: one
 * reaction is never a hard ban.
 */
const fs = require('node:fs');
const path = require('node:path');
const { appendJsonl, readJsonl, storePaths } = require('./store.cjs');

const UP_EMOJI = '👍';
const DOWN_EMOJI = '👎';

/** Append send-time message mappings (one row per Discord message chunk). */
function appendDiscordMessageMappings(file, sessionKey, meta, refs) {
	if (!meta?.post_id || !Array.isArray(refs) || !refs.length) return [];
	const rows = [];
	for (const ref of refs) {
		const messageId = String(ref?.id || '');
		if (!messageId) continue;
		rows.push({
			at: new Date().toISOString(),
			session_key: String(sessionKey || ''),
			message_id: messageId,
			post_id: String(meta.post_id),
			date: String(meta.date || ''),
			topic: String(meta.topic || ''),
			model_family: String(meta.model_family || meta.modelFamily || ''),
			claim: String(meta.claim || '').slice(0, 200),
		});
	}
	for (const row of rows) appendJsonl(file, row);
	return rows;
}

/**
 * Per-outbox-entry metadata for a report message: index 0 is the header
 * (date only), later indices map to summary.report.items in order, with a
 * post-URL fallback so older summaries still map.
 */
function reportMetaForEntry(summary, index, message) {
	const date = String(summary?.date || summary?.report?.date || '');
	if (index === 0) return { header: true, date };
	const item = Array.isArray(summary?.report?.items) ? summary.report.items[index - 1] : null;
	const text = String(message || '');
	const urlMatch = /status\/(\d+)/.exec(text);
	const postId = String(item?.post_id || urlMatch?.[1] || '');
	if (!postId) return null;
	return {
		post_id: postId,
		date,
		topic: String(item?.topic || ''),
		model_family: String(item?.model_family || item?.modelFamily || ''),
		claim: String(item?.claim || text.split('\n')[0].replace(/^\*\*|\*\*$/g, '')).slice(0, 200),
	};
}

function latestByMessage(records) {
	const byMessage = new Map();
	for (const record of records || []) {
		if (!record?.message_id) continue;
		const prev = byMessage.get(record.message_id);
		if (!prev || String(record.at || '') >= String(prev.at || '')) byMessage.set(record.message_id, record);
	}
	return byMessage;
}

/** Latest stance per message → aggregated stance per post (any 👍 wins over 👎). */
function latestFeedbackByPost(records) {
	const byMessage = latestByMessage(records);
	const byPost = new Map();
	for (const record of byMessage.values()) {
		const postId = String(record.post_id || '');
		if (!postId) continue;
		const current = byPost.get(postId);
		if (!current) { byPost.set(postId, { ...record }); continue; }
		if (current.session_key === 'feed-ui' || record.session_key === 'feed-ui') {
			if (record.session_key === 'feed-ui') byPost.set(postId, { ...record });
			continue;
		}
		if (current.reaction === 'up') continue;
		if (record.reaction === 'up' || String(record.at || '') >= String(current.at || '')) byPost.set(postId, { ...record });
	}
	return byPost;
}

/**
 * Pure ingestion planner: from the mapping rows, the owner’s reactions per
 * message and the existing feedback records, decide which observations to
 * append. Only the owner’s own 👍/👎 count; other reactors and other emoji are
 * ignored by construction (the fetcher only reports these two). A changed
 * or removed reaction appends a new latest record; an unchanged read
 * appends nothing.
 */
function planFeedbackRecords({ existing = [], messages = [], reactionsByMessageId = {}, ownerUserId = '', now = new Date() } = {}) {
	const owner = String(ownerUserId || '');
	if (!owner) return [];
	const latest = latestByMessage(existing);
	const at = (now instanceof Date ? now : new Date(now)).toISOString();
	const planned = [];
	const seenMessages = new Set();
	for (const row of messages) {
		const messageId = String(row?.message_id || '');
		if (!messageId || seenMessages.has(messageId)) continue;
		seenMessages.add(messageId);
		const reactions = reactionsByMessageId instanceof Map ? reactionsByMessageId.get(messageId) : reactionsByMessageId[messageId];
		if (!reactions) continue;
		const up = (reactions.up || []).map(String).includes(owner);
		const down = (reactions.down || []).map(String).includes(owner);
		const reaction = up && !down ? 'up' : down && !up ? 'down' : null;
		const prev = latest.get(messageId);
		if (prev && (prev.reaction ?? null) === reaction) continue;
		planned.push({
			at,
			message_id: messageId,
			session_key: String(row.session_key || ''),
			post_id: String(row.post_id || ''),
			date: String(row.date || ''),
			topic: String(row.topic || ''),
			model_family: String(row.model_family || row.modelFamily || ''),
			claim: String(row.claim || '').slice(0, 200),
			reaction,
		});
	}
	return planned;
}

/**
 * Compact recent-taste summary for prompts. Latest stance per post within
 * the window; empty string when there is nothing to learn from yet.
 */
function summarizeFeedback(records, { now = Date.now(), days = 21, maxEntries = 10 } = {}) {
	const byPost = latestFeedbackByPost(records);
	const cutoff = now - days * 86400000;
	const recent = [...byPost.values()]
		.filter((record) => (record.reaction || record.note) && Date.parse(record.at || '') >= cutoff)
		.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
		.slice(0, maxEntries);
	if (!recent.length) return '';
	return recent.map((record) => {
		const label = record.reaction === 'up' ? '👍 relevant, more like this' : record.reaction === 'down' ? '👎 not relevant, less like this' : 'Opinion';
		const where = [record.topic, record.model_family].filter(Boolean).join(' / ');
		return [`- ${label}: ${String(record.claim || '').slice(0, 160)}${where ? ` (${where})` : ''}`, record.note ? 'the owner’s note: ' + JSON.stringify(record.note) : ''].filter(Boolean).join(' · ');
	}).join('\n');
}

/**
 * Gateway-side ingestion: read mappings, fetch the owner’s reactions through
 * the injected fetcher, append only changed observations. Never throws —
 * feedback must not break the feed run that asked for it.
 */
async function ingestFeedFeedback({ root, fetchReactions, ownerUserId = '', now = new Date(), maxAgeDays = 45, log = () => {} } = {}) {
	try {
		if (typeof fetchReactions !== 'function' || !String(ownerUserId || '')) return { appended: 0, checked: 0 };
		const paths = storePaths(root);
		const cutoff = now.getTime() - maxAgeDays * 86400000;
		const messages = readJsonl(paths.discordMessages).filter((row) => Date.parse(row?.at || '') >= cutoff);
		if (!messages.length) return { appended: 0, checked: 0 };
		const reactionsByMessageId = {};
		for (const row of messages) {
			try {
				const reactions = await fetchReactions(row.session_key, row.message_id);
				if (reactions) reactionsByMessageId[row.message_id] = reactions;
			} catch { /* one unreadable message never blocks the rest */ }
		}
		const existing = readJsonl(paths.feedback);
		const planned = planFeedbackRecords({ existing, messages, reactionsByMessageId, ownerUserId, now });
		for (const record of planned) appendJsonl(paths.feedback, record);
		if (planned.length) log(`feed feedback: ${planned.length} new/changed reaction(s) recorded`);
		return { appended: planned.length, checked: messages.length };
	} catch (error) {
		log(`feed feedback ingest failed: ${String(error?.message || error).slice(0, 160)}`);
		return { appended: 0, checked: 0 };
	}
}

function rateReportItem(root, postId, reaction, note = '') {
	const paths = storePaths(root);
	const reports = readJsonl(paths.reported);
	const reported = reports.findLast(row => String(row.post_id) === postId);
	if (!reported) throw Error('Choose an item from a saved report.');
	if (!['up', 'down', null].includes(reaction)) throw Error('Choose More like this or Less like this.');
	const item = readJsonl(paths.items).findLast(row => String(row.post_id) === postId);
	const record = {
		at: new Date().toISOString(), session_key: 'feed-ui', message_id: 'feed-ui:' + postId,
		post_id: postId, date: reported.date, topic: item?.topic || reported.category || '',
		model_family: reported.model_family || '', claim: reported.claim || '', reaction,
		note: String(note || '').trim().slice(0, 400),
	};
	appendJsonl(paths.feedback, record);
	return record;
}

function readFeedbackRecords(root) {
	try { return readJsonl(storePaths(root).feedback); } catch { return []; }
}

module.exports = {
	UP_EMOJI,
	DOWN_EMOJI,
	appendDiscordMessageMappings,
	reportMetaForEntry,
	planFeedbackRecords,
	latestFeedbackByPost,
	summarizeFeedback,
	ingestFeedFeedback,
	readFeedbackRecords,
	rateReportItem,
};
