'use strict';

const { ensureStore, appendJsonl } = require('./store.cjs');
const { storedPostIds } = require('./dedup.cjs');
const { createHash } = require('node:crypto');

const PUBLICATION_QUERIES = [
	'recent local LLM inference releases llama.cpp Ollama GPU benchmarks site:github.com',
	'recent open weight AI model releases and research site:huggingface.co',
	'recent GPU performance SDK updates site:amd.com OR site:nvidia.com',
];

async function collectPublications(root, search, signal, topics = []) {
	const known = storedPostIds(root);
	const paths = ensureStore(root);
	const failures = [];
	let saved = 0;
	const queries = [...topics.slice(0, 3).map(topic => topic + ' recent release or research primary source'), ...PUBLICATION_QUERIES];
	const outcomes = await Promise.allSettled(queries.map(query => search(query)));
	signal?.throwIfAborted();
	for (const [index, outcome] of outcomes.entries()) {
		const result = outcome.value;
		if (outcome.status === 'rejected' || result?.isError) {
			failures.push(String(outcome.reason?.message || result?.error || 'Web search failed.'));
			continue;
		}
		let added = 0;
		const rows = Array.isArray(result) ? result : result?.sources ?? result?.results ?? [];
		for (const row of rows) {
			let url;
			try { url = new URL(row.url || row.link); } catch { continue; }
			if (url.protocol !== 'https:' || !row.title) continue;
			if (url.hostname === 'github.com' && !/^\/[^/]+\/[^/]+\/releases\/tag\//.test(url.pathname)) continue;
			if (url.hostname.endsWith('.huggingface.co') && url.hostname !== 'www.huggingface.co') continue;
			if (url.hostname === 'www.huggingface.co') url.hostname = 'huggingface.co';
			if (url.hostname === 'huggingface.co' && !/^\/blog\/.+/.test(url.pathname)) continue;
			if (!['github.com','huggingface.co','amd.com','nvidia.com'].some(host => url.hostname === host || url.hostname.endsWith('.'+host))) continue;
			if (url.pathname === '/' || /\/(search|blog|releases|docs|news)\/?$/.test(url.pathname)) continue;
			url.hash = '';
			url.search = '';
			const id = 'web:' + createHash('sha256').update(url.href).digest('hex').slice(0, 24);
			if (known.has(id)) continue;
			appendJsonl(paths.queue, {
				post_id: id, url: url.href, author: url.hostname, found_by: 'web', query: queries[index],
				liked: false, saved_at: new Date().toISOString(), collector_note: String(row.title).slice(0, 300),
			});
			known.add(id);
			saved++;
			if (++added === 2 || saved >= 8) break;
		}
		if (saved >= 8) break;
	}
	return { saved, failures };
}

async function runDailyReport({ analyze, collect, signal }) {
	signal?.throwIfAborted();
	const first = await analyze();
	if (first.report?.messages?.length || ['running', 'skipped'].includes(first.status)) return first;
	signal?.throwIfAborted();
	const found = await collect();
	const result = found.saved ? await analyze() : first;
	signal?.throwIfAborted();
	if (result.report?.messages?.length || ['running', 'skipped'].includes(result.status)) return result;
	const count = result.failed?.length || 0;
	const detail = count ? `Could not verify ${count} candidate(s). ${result.failed[0].error}`
		: found.failures[0] || (found.saved ? 'The publications did not produce a verifiable report item.' : 'Search returned no new publisher links.');
	return { ...result, status: 'error', reason: `Daily report could not be generated. ${detail}`};
}

/**
 * The nightly feed run, as one automation action: collector first, analyst
 * second, strictly in that order. The collector loads no model (matching is
 * deterministic), so by the time the analyst stage starts — and loads its
 * model through the host chat path — the collector has completely finished:
 * the stages never contend for VRAM or for the feed PID lock.
 *
 * `collectNight()` resolves to the collector summary (saved count, likes,
 * coverageLost). `analyzeRun()` resolves to the feed runner result. A
 * collector failure degrades to coverageLost:['collector'] and the analyst
 * still runs over whatever the queue already held — a dead X login or a
 * broken stage never eats the night's report.
 */

/** The registered automation definition (id stable so re-registering upserts). */
const FEED_NIGHT_AUTOMATION = Object.freeze({
	id: 'feed-nightly',
	name: 'Feed nightly collector + report',
	// Randomized start inside 00:15–02:30, once a day, after midnight only
	// (the scheduler seeds the exact minute from the date — see automations.cjs).
	trigger: Object.freeze({ type: 'daily-window', windowStart: '00:15', windowEnd: '02:30' }),
	action: Object.freeze({ type: 'feed-night' }),
	discord: true,
	enabled: true,
});

async function runFeedNight({ collectNight, analyzeRun, gpuBusy = null, requireCollection = false, log = () => {} } = {}) {
	if (typeof collectNight !== 'function' || typeof analyzeRun !== 'function') {
		throw new Error('runFeedNight needs collectNight and analyzeRun');
	}
	// GPU-busy defer (spec §8): never fight a game or a live session for the
	// card. The slot is consumed either way in v1 — the queue simply waits
	// for tomorrow; nothing is half-collected.
	if (gpuBusy) {
		try {
			if (await gpuBusy()) {
				log('feed night deferred: GPU busy');
				return { status: 'deferred', collected: null, coverageLost: [], analyzed: null, summary: 'deferred: GPU busy — night skipped, queue waits' };
			}
		} catch { /* a failed GPU check must not eat the night */ }
	}
	let collected = null;
	let coverageLost = [];
	try {
		collected = await collectNight();
		coverageLost = Array.isArray(collected?.coverageLost) ? collected.coverageLost : [];
	} catch (error) {
		log(`feed night collector failed: ${error?.message || error}`);
		coverageLost = ['collector'];
		if (requireCollection) {
			const reason = String(error?.message || error);
			return {status:'error',reason,collected,coverageLost,analyzed:{status:'error',reason},summary:reason};
		}
	}
	let analyzed = null;
	try {
		analyzed = await analyzeRun();
	} catch (error) {
		log(`feed night analyst failed: ${error?.message || error}`);
		analyzed = { status: 'error', reason: String(error?.message || error) };
	}
	const saved = Number(collected?.saved) || 0;
	const likes = Number(collected?.likes) || 0;
	const parts = [
		`collected ${saved} link(s)`,
		`${likes} like(s)`,
		`analyst ${analyzed?.status || 'unknown'}: ${Number(analyzed?.items) || 0} item(s), ${Array.isArray(analyzed?.failed) ? analyzed.failed.length : Number(analyzed?.failed) || 0} failed`,
	];
	if (analyzed?.reason && analyzed.status === 'error') parts.push(analyzed.reason);
	if (coverageLost.length) parts.push(`X coverage lost: ${coverageLost.join(', ')}`);
	if (analyzed?.delivered) parts.push('report sent to Discord');
	else if (analyzed?.delivery === 'queued') parts.push('report queued for Discord');
	return { status: 'ran', collected, coverageLost, analyzed, summary: parts.join(' · ') };
}

/** GPU utilization busy check for the night defer (nvidia-smi; false on any failure). */
function gpuBusyNow(threshold = 40) {
	try {
		const { execFileSync } = require('node:child_process');
		const out = execFileSync('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 5000 });
		const util = Number(String(out).trim().split(/\r?\n/)[0]);
		return Number.isFinite(util) && util >= threshold;
	} catch { return false; }
}

module.exports = { FEED_NIGHT_AUTOMATION, runFeedNight, gpuBusyNow, collectPublications, runDailyReport };
