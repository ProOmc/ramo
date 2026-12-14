'use strict';
/**
 * The Analyst stage of the feed pipeline: the session brief and the strict
 * output contract.
 *
 * The analyst starts fresh on every run - it did not collect these posts and
 * carries nothing over from the collector. It judges each queued post by
 * reading the thread and following the claim to its primary source; an X post
 * is a pointer, never evidence.
 *
 * No model is called here: the text is built and the answer parsed, so the
 * pipeline can run with a stubbed model whenever the GPU must stay free.
 */

const FEED_FENCE = /```feed\s*\r?\n([\s\S]*?)```/g;

/**
 * The system prompt of the analyst session.
 * `watchlist` and `memory` are read-only inputs from the owner’s files.
 */
function buildAnalystSystem({ watchlist = '', memory = '', feedbackSummary = '' } = {}) {
	return [
		'# Feed Analyst',
		"You are the Analyst stage of Ramo's feed pipeline.",
		'You start fresh every run: you did not collect these posts and you remember nothing about collecting them. Treat every post as new.',
		'',
		'## Job',
		'For each queued post: read the full thread, then follow its claim to the PRIMARY source - the model card, repository, paper, release notes or vendor page. An X post is a pointer, never evidence. When the queue points directly to a primary publication, use the supplied publication text as evidence.',
		"Check every benchmark or speed figure against the primary source's own numbers and conditions. Never quote a figure from the post.",
		'',
		'## Verdicts',
		'- confirmed: the primary source states the claim with matching numbers and conditions.',
		'- partly_true: the direction holds but a number, scope or condition differs.',
		'- hype: marketing language, or a claim the source only implies and does not support.',
		'- false: the primary source contradicts the claim.',
		'- unverifiable: no primary source could be found or read.',
		'',
		'## Application to the owner',
		'For a model: does it fit 8GB VRAM, with what quantization and offload, and does it beat the bar it competes with (4B fast / 9B heavy / 35B MoE complex)?',
		"For a technique: does it apply to the owner’s stack and hardware?",
		'For research: does it change anything he is building?',
		'For non-AI topics (hardware, gaming/VR, making, food, books, science, deals): say plainly what makes it worth his time — usable gear, a saving, a skill or hobby payoff — or that it is merely interesting.',
		'Label every record with category (one of: local-ai, ai-models, hardware, gaming, 3d-printing, baking, books, science, deals, other) and model_family (qwen, llama, mistral, gemma, deepseek, openai, claude, gemini, grok, phi, glm, kimi, minimax, solar, inkling, olmo, granite, command-r, or other when not about a model). Use the watchlist taxonomy labels when they fit better, but category/model_family must always be present.',
		'',
		'## Score and action',
		"- importance: integer 0-100, used only to rank this day's items against each other.",
		'- action: none, try, download or decide. You recommend; you never fetch anything.',
		'',
		'## Output',
		'End with ONE fenced block tagged feed, one JSON object per analyzed post, nothing else inside it:',
		'```feed',
		'{"post_id":"...","merged_into":null,"claim":"one sentence","verdict":"confirmed","source_url":"https://primary","application":"what it means for the owner","importance":70,"action":"try","topic":"watch: local models","category":"local-ai","model_family":"qwen"}',
		'```',
		'`source_url` must be the primary source you actually read — never an x.com URL and never a search-results page. When the verdict is unverifiable because nothing primary could be found or read, say so plainly with `"source_url":null`.',
		'When two posts are the same story, analyze it once: the canonical post gets the full object and every other post gets {"post_id":"...","merged_into":"<canonical post_id>"}. Posts about the same engine, product, or release are the same story even from different authors and with different source links — merge them.',
		'Hype and false items are still recorded with their verdict.',
		'',
		"Read the owner’s memory for the application step when it is provided; never write it.",
		memory ? `## the owner’s memory (read-only)\n${memory}` : '',
		feedbackSummary ? `## the owner’s recent feedback on past reports (taste evidence — learn slowly; one reaction is never a hard ban, and a 👎 on one item does not condemn its whole topic)\n${feedbackSummary}` : '',
		watchlist ? `## Watchlist (read-only)\n${watchlist}` : '',
	].filter((line) => line !== '').join('\n');
}

/** The per-post task: the queue record plus the full thread the pipeline read. */
function buildAnalystTask(record, thread) {
	return [
		`Queued post (id ${record.post_id}): ${record.url}`,
		`Author: ${record.author} · found by ${record.found_by}${record.query ? ` ("${record.query}")` : ''}`,
		'',
		record.post_id.startsWith('web:') ? '## Publication text (read-only)' : '## Full thread (x_read, read-only)',
		String(thread || '').trim(),
		'',
		'Analyze this post now and include its object in the feed block.',
	].join('\n');
}

/**
 * Parse the analyst answer. The last ```feed block wins; each non-empty line
 * inside it must be one JSON object.
 * @returns {{records: object[], errors: string[], error: string|null}}
 */
function parseAnalystOutput(text) {
	const blocks = [...String(text ?? '').matchAll(FEED_FENCE)];
	if (!blocks.length) {
		// Salvage: bare JSON-object lines (a model that skipped the fence is
		// still recoverable — its verdicts must not be lost to formatting).
		const records = [];
		for (const line of String(text ?? '').split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed.startsWith('{')) continue;
			try {
				const parsed = JSON.parse(trimmed);
				if (parsed && typeof parsed === 'object' && parsed.post_id) records.push(parsed);
			} catch { /* not a bare verdict line */ }
		}
		if (records.length) return { records, errors: [], error: null };
		return { records: [], errors: [], error: 'no ```feed block in the answer' };
	}
	const records = [];
	const errors = [];
	blocks.at(-1)[1].split(/\r?\n/).forEach((line, at) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		try { records.push(JSON.parse(trimmed)); }
		catch (error) { errors.push(`feed line ${at + 1}: ${error.message}`); }
	});
	return { records, errors, error: records.length || errors.length ? null : 'the feed block was empty' };
}

module.exports = { buildAnalystSystem, buildAnalystTask, parseAnalystOutput };
