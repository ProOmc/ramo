'use strict';
/**
 * The on-demand Feed Analyst run, shared by the desktop host and the web
 * gateway. the owner presses "Generate daily report" in the Feed activity view;
 * this runs the pipeline (run-analyst.cjs) with the real thread reader and a
 * direct model call through the host's own chat path - the same function the
 * chat sessions use, so model lifecycle (Basalt/PolyStrata/Ollama start),
 * the cross-frontend model lock and VRAM bookkeeping all apply exactly as
 * they do for a normal turn. No chat session is created, so an analyst run
 * never appears as a conversation in the sidebar.
 *
 * Everything host-specific is injected:
 *   chat(model, body, {signal, onPhase, onChunk})  the host's model caller
 *   resolveModel(name)                             the host's model list
 *   readThread(url)                                defaults to x_read
 *   readMemory()                                   MEMORY.md text ('' if none)
 *   onReport(messages, summary)                    Discord delivery, if any
 *
 * Guards, in order: one run at a time in this process; the store's own PID
 * lock (inside runAnalyst) across processes; and an exact pending check so
 * pressing the button with nothing waiting never rewrites today's report
 * with an empty one.
 */
const { parseAnalystOutput } = require('../feed/analyst.cjs');
const { isXUrl, isSearchUrl } = require('../feed/results.cjs');
const { runAnalyst } = require('../feed/run-analyst.cjs');
const { parseReportOutput } = require('../feed/report.cjs');
const { classifyTopic } = require('../feed/topics.cjs');
const { readFeedbackRecords, summarizeFeedback } = require('../feed/feedback.cjs');
const { storePaths, readJsonl, readSeen } = require('../feed/store.cjs');
const { readXThread } = require('../feed/xread.cjs');
const { samplingFor } = require('./sampling.cjs');
const { isBasaltQwen4Profile } = require('./vision.cjs');

/**
 * Finite output budget for one analyst call, in the same spirit as the
 * worker's answerRoom: context minus the projected prompt minus a reserve,
 * clamped to a sane band for a one-object JSON answer. Basalt in particular
 * refuses an unbounded request.
 */
function analystMaxTokens(contextTokens, projectedChars) {
	const ctx = Number(contextTokens) > 0 ? Math.floor(Number(contextTokens)) : 32768;
	const projected = Math.max(0, Math.ceil(Number(projectedChars || 0) / 4));
	const reserve = Math.max(2048, Math.floor(ctx * 0.1));
	const room = ctx - projected - reserve;
	return Math.max(512, Math.min(8192, room));
}

/** Queue ids not yet analyzed or merged - the exact pending set, from disk. */
function pendingFeedCount(root) {
	const paths = storePaths(root);
	const seen = readSeen(paths.seen);
	const done = new Set(Object.keys(seen));
	for (const item of readJsonl(paths.items)) {
		const id = String(item?.post_id ?? '').trim();
		if (id) done.add(id);
	}
	const pending = new Set();
	for (const row of readJsonl(paths.queue)) {
		const id = String(row?.post_id ?? '').trim();
		if (id && !done.has(id)) pending.add(id);
	}
	return pending.size;
}

/** Concatenate the answer text from OpenAI-style streamed chunks. */
function collectChunks(chat, model, body) {
	let text = '';
	const controller = new AbortController();
	return Promise.resolve(chat(model, body, {
		signal: controller.signal,
		onPhase: () => {},
		onChunk: (chunk) => {
			const delta = chunk?.choices?.[0]?.delta;
			if (typeof delta?.content === 'string') text += delta.content;
			else if (typeof chunk?.message?.content === 'string') text += chunk.message.content;
		},
	})).then(() => text);
}

/**
 * One analyst round with tool capture: streamed text plus any tool calls
 * (Ollama and OpenAI chunk shapes both accumulate by tool-call index).
 */
async function collectRound(chat, model, body) {
	let text = '';
	const calls = new Map();
	const controller = new AbortController();
	await chat(model, body, {
		signal: controller.signal,
		onPhase: () => {},
		onChunk: (chunk) => {
			const delta = chunk?.choices?.[0]?.delta;
			if (typeof delta?.content === 'string') text += delta.content;
			else if (typeof chunk?.message?.content === 'string') text += chunk.message.content;
			for (const part of delta?.tool_calls || []) {
				const index = Number.isFinite(Number(part?.index)) ? Number(part.index) : calls.size;
				const entry = calls.get(index) || { id: '', name: '', arguments: '' };
				if (part?.id) entry.id = String(part.id);
				if (part?.function?.name) entry.name += String(part.function.name);
				if (typeof part?.function?.arguments === 'string') entry.arguments += part.function.arguments;
				calls.set(index, entry);
			}
		},
	});
	const toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, entry], at) => ({
		id: entry.id || `call_${at}`,
		name: entry.name,
		arguments: entry.arguments || '{}',
	})).filter((entry) => entry.name);
	return { text, toolCalls };
}

/** The analyst's research tools (spec §6): find the primary source yourself. */
function analystTools(hasSearch) {
	const tools = [];
	if (hasSearch) {
		tools.push({
			type: 'function',
			function: {
				name: 'web_search',
				description: 'Search the web for the primary source behind a claim: model card, repository, paper, release notes, or vendor page. Use it whenever the thread alone does not prove the claim.',
				parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
			},
		});
	}
	tools.push({
		type: 'function',
		function: {
			name: 'read_page',
			description: 'Fetch a public web page and return its readable text. Use it to check benchmark/speed figures against the source\u2019s own numbers and conditions.',
			parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
		},
	});
	return tools;
}

function formatSearchResults(results) {
	const rows = Array.isArray(results) ? results : results?.sources ?? results?.results ?? [];
	return rows.slice(0, 5).map((row) => {
		const url = String(row?.url || row?.link || '');
		const title = String(row?.title || '').replace(/\s+/g, ' ').trim();
		const snippet = String(row?.snippet || row?.description || '').replace(/\s+/g, ' ').trim().slice(0, 400);
		return url ? `- ${title} ${url} — ${snippet}` : '';
	}).filter(Boolean).join('\n');
}

/**
 * Fetch one primary-source page and reduce it to text (script/style/head
 * stripped, tags removed, whitespace collapsed, capped). Any failure —
 * network, non-200, junk — yields '' and the analyst simply proceeds
 * without that source. No cookies, no login: public pages only.
 */
async function defaultReadPage(url) {
	try {
		const response = await fetch(url, {
			headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) RamoFeed/1.0' },
			redirect: 'follow',
			signal: AbortSignal.timeout(20000),
		});
		if (!response.ok) return '';
		// Text only: an image (or other binary) fetched as a "source" becomes
		// thousands of junk tokens in the analyst's context. The analyst
		// never sees image bytes — post media stay pointers, like the post.
		const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
		if (contentType && !/text\/|application\/(json|xhtml\+xml)/.test(contentType)) return '';
		const html = await response.text();
		return html
			.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
			.replace(/<[^>]+>/g, ' ')
			.replace(/&nbsp;/gi, ' ')
			.replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 4000);
	} catch { return ''; }
}

const EXTERNAL_URL = /https?:\/\/[^\s)>\]]+/g;

const IMAGE_PATH = /\.(jpe?g|png|webp|gif|bmp|avif|svg)$/i;

/** Direct image links are media, never readable primary sources. */
function isImageUrl(url) {
	try {
		const parsed = new URL(url);
		if (/(^|\.)pbs\.twimg\.com$/i.test(parsed.hostname)) return true;
		return IMAGE_PATH.test(parsed.pathname);
	} catch { return false; }
}

/** Non-X source candidate URLs from a thread, deduped, order preserved. */
function sourceCandidates(threadText, max = 3) {
	const urls = [];
	const seen = new Set();
	for (const match of String(threadText || '').matchAll(EXTERNAL_URL)) {
		const url = match[0].replace(/[.,;:]+$/, '');
		try {
			const parsed = new URL(url);
			if (/(^|\.)x\.com$|(^|\.)twitter\.com$/i.test(parsed.hostname)) continue;
		} catch { continue; }
		if (isImageUrl(url)) continue;
		if (seen.has(url)) continue;
		seen.add(url);
		urls.push(url);
		if (urls.length >= max) break;
	}
	return urls;
}

/** A short search query distilled from a thread's opening words. */
function deriveThreadQuery(threadText) {
	const words = String(threadText || '').match(/[a-z0-9][a-z0-9.+-]{3,}/gi) || [];
	const seen = new Set();
	const picked = [];
	for (const word of words) {
		const key = word.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		picked.push(word);
		if (picked.length >= 6) break;
	}
	return picked.join(' ');
}

/**
 * Post media (photos/videos) from a parsed thread, in reading order: root
 * posts first, then quoted, replies, ancestors. Deduped by URL and capped
 * like chat attachments (4 photos / 2 videos). Local media_files descriptors
 * (no http URL) never qualify — only downloadable remote media.
 */
function collectThreadMedia(threadData, { maxPhotos = 4, maxVideos = 2 } = {}) {
	const photos = [];
	const videos = [];
	const visit = (entry) => {
		if (!entry || typeof entry !== 'object') return;
		for (const ph of entry.media_photos || entry.media || []) {
			if (!ph?.url || !/^https?:\/\//i.test(ph.url)) continue;
			if (photos.length >= maxPhotos || photos.some((seen) => seen.url === ph.url)) continue;
			photos.push({ url: ph.url, width: ph.width || null, height: ph.height || null, alt: String(ph.alt || '') });
		}
		for (const v of entry.media_videos || []) {
			if (!v?.url || !/^https?:\/\//i.test(v.url)) continue;
			if (videos.length >= maxVideos || videos.some((seen) => seen.url === v.url)) continue;
			videos.push({ url: v.url, contentType: v.content_type || v.contentType || 'video/mp4' });
		}
	};
	for (const p of threadData?.posts || []) visit(p);
	for (const q of threadData?.quoted || []) visit(q);
	for (const p of threadData?.replies || []) visit(p);
	for (const p of threadData?.ancestors || []) visit(p);
	return { photos, videos };
}

const MEDIA_PHOTO_MAX_BYTES = 4 * 1024 * 1024;
const MEDIA_VIDEO_MAX_BYTES = 25 * 1024 * 1024;

function sniffImageMime(bytes) {
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
	if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
	return '';
}

function sniffVideoMime(bytes) {
	if (bytes.length > 8 && bytes.toString('ascii', 4, 8) === 'ftyp') return 'video/mp4';
	if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video/webm';
	return '';
}

/** Download one media item's bytes with MIME sniffing, or null (degrades to text-only). */
async function downloadMediaBytes(item, kind) {
	try {
		const cap = kind === 'video' ? MEDIA_VIDEO_MAX_BYTES : MEDIA_PHOTO_MAX_BYTES;
		const declared = Number(item.contentLength) || 0;
		if (declared > cap) return null;
		const response = await fetch(item.url, {
			headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) RamoFeed/1.0' },
			redirect: 'follow',
			signal: AbortSignal.timeout(20000),
		});
		if (!response.ok) return null;
		const bytes = Buffer.from(await response.arrayBuffer());
		if (!bytes.length || bytes.length > cap) return null;
		const mime = kind === 'video' ? sniffVideoMime(bytes) : sniffImageMime(bytes);
		return mime ? { bytes, mime } : null;
	} catch { return null; }
}

/** Download one media item as a multimodal content part, or null (degrades to text-only). */
async function downloadMediaPart(item, kind) {
	const got = await downloadMediaBytes(item, kind).catch(() => null);
	if (!got) return null;
	return kind === 'video'
		? { type: 'video_url', video_url: { url: `data:${got.mime};base64,${got.bytes.toString('base64')}` } }
		: { type: 'image_url', image_url: { url: `data:${got.mime};base64,${got.bytes.toString('base64')}` } };
}

/**
 * Media sub-agent scan for one video: a clean-context call (its own prompt,
 * no analyst history, no MEMORY) that watches the video and reports factual
 * notes as text. The main analyst then works from the notes — its context
 * never carries ~12k video tokens. Sequential by construction (one GPU).
 */
async function scanVideoNotes(chat, model, sampling, videoPart) {
	const system = [
		'# Video Analyst (media sub-agent)',
		'You watch one video from a social-media post and report its factual content back as text for another agent that cannot see the video.',
		'Extract: every spoken claim; all on-screen text; every number, benchmark or speed figure WITH its conditions (hardware, batch size, settings); and what is actually demonstrated.',
		'Be specific and concise. Never speculate beyond what the video contains. If there is no speech, describe what is shown.',
	].join('\n');
	const answer = await collectChunks(chat, model, {
		messages: [
			{ role: 'system', content: system },
			{ role: 'user', content: [{ type: 'text', text: 'Analyze this video and report its key information.' }, videoPart] },
		],
		max_tokens: 1024,
		temperature: sampling.temperature,
		top_p: sampling.topP,
		...(sampling.topK ? { top_k: sampling.topK } : {}),
		...(sampling.minP ? { min_p: sampling.minP } : {}),
		reasoning_effort: 'none',
		chat_template_kwargs: { enable_thinking: false },
	});
	return String(answer || '').replace(/\s+/g, ' ').trim().slice(0, 3000);
}

/** Non-X result URLs from the many web-search result shapes. */
function resultUrls(results) {
	const rows = Array.isArray(results) ? results : Array.isArray(results?.results) ? results.results : [];
	const urls = [];
	for (const row of rows) {
		const url = String(row?.url || row?.link || '');
		try {
			const parsed = new URL(url);
			if (/(^|\.)x\.com$|(^|\.)twitter\.com$/i.test(parsed.hostname)) continue;
		} catch { continue; }
		if (url && !urls.includes(url)) urls.push(url);
		if (urls.length >= 3) break;
	}
	return urls;
}

function createFeedRunner({ root, chat, resolveModel, readThread = readXThread, readMemory = () => '', readPage = defaultReadPage, webSearch = null, onReport = null, requireReadEvidence = false, log = () => {} } = {}) {
	if (typeof chat !== 'function') throw new Error('createFeedRunner needs the host chat function');
	if (typeof resolveModel !== 'function') throw new Error('createFeedRunner needs a model resolver');
	let running = false;

	async function run({ model: requested = '' } = {}) {
		if (running) return { status: 'running', reason: 'A feed run is already in progress.' };
		const pending = pendingFeedCount(root);
		if (!pending) return { status: 'noop', reason: 'No saved links are waiting to be analyzed.', pending: 0 };
		running = true;
		try {
			const model = await resolveModel(String(requested || ''));
			if (!model) throw new Error('No local model is available for the analyst. Choose a model in Ramo first.');
			const sampling = samplingFor(model.id || model.model || model.label || '', { utility: true });
			const analyze = async ({ system, task, thread, threadData, record }) => {
				const evidence = new Set();
				const sourceKey = (raw) => {
					try {
						const url = new URL(raw);
						if (!['https:','http:'].includes(url.protocol) || isXUrl(raw) || isSearchUrl(raw)) return '';
						url.hash = '';
						return url.href;
					} catch { return ''; }
				};
				const readEvidence = async (raw) => {
					const url = sourceKey(raw);
					if (!url) return '';
					const content = String((await readPage(raw)) || '').trim();
					if (content) evidence.add(url);
					return content;
				};
				if (threadData?.publication) evidence.add(sourceKey(record.url));
				// Primary-source fetching (spec §6): candidate non-X links from
				// the thread are fetched and appended to the task, so verdicts
				// are checked against the source's own numbers — the X post
				// stays a pointer, never evidence. Failures degrade silently
				// to thread-only judging.
				let fullTask = task;
				if (!threadData?.publication) try {
					// Thread-linked sources are the best evidence; the distilled
					// web search only runs when the thread links none of its own,
					// and its results are labelled unverified, never "primary".
					const origins = new Map();
					const urls = sourceCandidates(thread, 2);
					for (const url of urls) origins.set(url, 'thread-linked');
					if (!urls.length && typeof webSearch === 'function') {
						const query = deriveThreadQuery(thread);
						if (query) {
							try {
								for (const url of resultUrls(await webSearch(query))) {
									if (!urls.includes(url) && urls.length < 2) { urls.push(url); origins.set(url, 'search result (unverified)'); }
								}
							} catch { /* thread-only judging still applies */ }
						}
					}
					if (urls.length && typeof readPage === 'function') {
						const fetched = await Promise.all(urls.map(async (url) => {
							try { return { url, text: await readEvidence(url) }; }
							catch { return { url, text: '' }; }
						}));
						const sections = fetched.filter((entry) => entry.text.trim()).map((entry) => `### ${entry.url} (${origins.get(entry.url) || 'fetched'})\n${entry.text}`);
						if (sections.length) {
							const anySearch = urls.some((url) => origins.get(url) !== 'thread-linked');
							fullTask = `${task}\n\n## ${anySearch ? 'Source pages fetched by the pipeline (search results are unverified)' : 'Primary source pages (fetched by the pipeline)'}\n${sections.join('\n\n')}\n\nCheck every benchmark or speed figure against these pages' own numbers and conditions. Link the primary source in source_url.`;
						}
					}
				} catch { /* thread-only judging */ }
				// Post media rides along as multimodal content when the
				// analyst model can see it (Basalt Qwen4 serves images and
				// video; the harness gates video to that profile). Numbers
				// that live only in a benchmark screenshot or a video demo
				// are otherwise invisible — thread text carries captions
				// only. Every download failure degrades to text-only.
				let mediaParts = [];
				try {
					if (isBasaltQwen4Profile(model)) {
						const media = collectThreadMedia(threadData);
						// Photos ride along directly (bounded image tokens; prefix
						// cache reuses them across rounds). Downloads are network
						// only — every model call below stays strictly sequential.
						if (media.photos.length) {
							const settled = await Promise.allSettled(media.photos.map((item) => downloadMediaPart(item, 'photo')));
							mediaParts = settled.filter((entry) => entry.status === 'fulfilled' && entry.value).map((entry) => entry.value);
						}
						if (mediaParts.length) {
							fullTask += `\n\nAttached media from this post: ${mediaParts.length} photo(s) (those that downloaded). Inspect them directly — numbers or text visible only in the media are evidence; still cite the primary page URL in source_url when you verified against one.`;
						}
						// Videos go through the clean-context media sub-agent, one
						// sequential scan per video: it reports text notes and the
						// analyst's context never carries ~12k video tokens.
						if (media.videos.length) {
							const videoNotes = [];
							for (const item of media.videos) {
								const bytes = await downloadMediaBytes(item, 'video').catch(() => null);
								if (!bytes) { videoNotes.push('- video attached but could not be downloaded'); continue; }
								try {
									const note = await scanVideoNotes(chat, model, sampling, { type: 'video_url', video_url: { url: `data:${bytes.mime};base64,${bytes.bytes.toString('base64')}` } });
									videoNotes.push(note ? `- ${note}` : '- video scanned: no speech or readable content found');
								} catch { videoNotes.push('- video scan failed'); }
							}
							if (videoNotes.length) fullTask += `\n\n## Video notes (from media sub-agent scan)\n${videoNotes.join('\n')}`;
						}
					}
				} catch { mediaParts = []; }
				const samplingBody = {
					max_tokens: analystMaxTokens(model.context, system.length + fullTask.length + mediaParts.length * 4096),
					temperature: sampling.temperature,
					top_p: sampling.topP,
					...(sampling.topK ? { top_k: sampling.topK } : {}),
					...(sampling.minP ? { min_p: sampling.minP } : {}),
					// Thinking tokens are discarded by collectRound (only content
					// is kept), so deliberation here is pure decode waste — off,
					// matching the chat worker's fields.
					reasoning_effort: 'none',
					chat_template_kwargs: { enable_thinking: false },
				};
				// Agentic research loop: the model decides its own searches and
				// page reads, follows results, and cross-checks numbers before
				// it verdicts — bounded at six rounds so a post can never loop
				// forever. A model that answers directly (no tool calls) exits
				// on round one, exactly as before.
				const messages = [
					{ role: 'system', content: system },
					{ role: 'user', content: mediaParts.length ? [{ type: 'text', text: fullTask }, ...mediaParts] : fullTask },
				];
				const tools = analystTools(typeof webSearch === 'function');
				let answer = '';
				for (let round = 0; round < 6; round++) {
					if (round === 5) {
						// Final round: force the verdict block instead of letting
						// research run past the cap with no answer (observed live:
						// posts failing with "no feed block" after 6 tool rounds).
						messages.push({ role: 'user', content: 'Final round: do not call any more tools. Reply with exactly one ```feed block containing your verdict JSON for this post.' });
					}
					const out = await collectRound(chat, model, { messages, tools, ...(round === 5 ? { tool_choice: 'none' } : {}), ...samplingBody, ...(round < 5 ? { max_tokens: Math.min(samplingBody.max_tokens, 1024) } : {}) });
					answer = out.text;
					if (!out.toolCalls.length) break;
					messages.push({
						role: 'assistant',
						content: out.text || '',
						tool_calls: out.toolCalls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })),
					});
					// Tool calls in one round are independent (network only, no
					// GPU): run them concurrently, keep messages in call order.
					const toolResults = await Promise.all(out.toolCalls.map(async (call) => {
						let args = {};
						try { args = JSON.parse(call.arguments || '{}'); } catch { args = {}; }
						if (call.name === 'web_search' && typeof webSearch === 'function') {
							try { return formatSearchResults(await webSearch(String(args.query || ''))) || 'web_search returned no usable results'; }
							catch (error) { return `web_search failed: ${error?.message || error}`; }
						}
						if (call.name === 'read_page') {
							try {
								const content = (await readEvidence(String(args.url || ''))).slice(0, 4000);
								return content || 'read_page returned no readable text';
							} catch { return 'read_page returned no readable text'; }
						}
						return `unknown tool ${call.name}`;
					}));
					out.toolCalls.forEach((call, at) => messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: toolResults[at] }));
				}
				if (requireReadEvidence) {
					const parsed = parseAnalystOutput(answer);
					if (!parsed.error && !parsed.errors.length) {
						for (const verdict of parsed.records) {
							if (!verdict.merged_into && !evidence.has(sourceKey(verdict.source_url))) {
								verdict.verdict = 'unverifiable';
								verdict.source_url = null;
							}
						}
						return ['```feed',...parsed.records.map(row=>JSON.stringify(row)),'```'].join('\n');
					}
				}
				return answer;
			};
			// Report-writer pass: one extra model call over structured item
			// records only (no threads re-fed — context separation kept).
			// It comparatively chooses/orders the strongest items and writes
			// their messages; runAnalyst validates strictly and falls back
			// to the deterministic template on any problem.
			const composeReport = async (candidates, { date } = {}) => {
				const system = [
					'# Report Writer — Ramo Feed Daily Report',
					'You receive fact-checked feed items as structured records. Choose the strongest up to five, best first, and write one Discord message per chosen item.',
					'Rules:',
					'- Lead with what the owner explicitly follows and what changes a decision this week. Use the personalFit field as a signal. Honor his requests for less of something. Keep diversity among useful stories, with at most 2 per model family and 3 local-AI items. Leave out weak matches even if the report has fewer than five.',
					'- Candidates marked stale:true were already reported in a recent report — do not choose them over fresh items unless nothing else qualifies.',
					'- the owner\'s recent 👍/👎 feedback (when provided below) is taste evidence: lean toward more of what he marked relevant, less of what he marked not relevant — slowly, never as a hard ban from one reaction.',
					'- Drop near-duplicates: if two candidates cover the same story, engine, product or release, keep only the stronger one.',
					'- Prefer confirmed or partly_true verdicts with a concrete application to the owner; include unverifiable only when genuinely important and backed by a readable source.',
					'- Order best first. Explain the direct payoff or limitation for the owner in one or two short sentences. Avoid generic hardware comparisons or claims that an incompatible model is useful unless there is a concrete implication.',
					'- Each message EXACTLY four lines: **<claim>** - <verdict words> / Why it matters for you: <application> / Source: <source_url> Post: <post_url> / Action: <action> (real newlines inside the JSON string).',
					'- Keep the opening of each claim and make a concise headline. Preserve the verdict and links. Use line breaks so the report is readable in Discord. Never invent facts, links or numbers.',
					'',
					'## Output',
					'End with ONE fenced block tagged report, one JSON object per chosen item, nothing else inside it:',
					'```report',
					'{"post_id":"...","message":"**claim** - confirmed | Why it matters for you: application | Source: https://primary Post: https://x.com/example/status/1 | Action: try"}',
					'```',
				].join('\n');
				const feedbackSummary = summarizeFeedback(readFeedbackRecords(root));
				const task = [
					`Date: ${date || ''}`,
					'Candidate items:',
					...candidates.map((item) => { const c = classifyTopic(item); return JSON.stringify({ post_id: item.post_id, claim: item.claim, verdict: item.verdict, source_url: item.source_url, post_url: item.url, application: item.application, importance: item.importance, personalFit:item.personalFit, action: item.action, topic: item.topic, category: item.category || c.category, model_family: item.model_family || c.modelFamily, stale: item.stale === true }); }),
					"Consider the owner’s stated interests when ranking verified items.",
					String((await readMemory()) || '').slice(0, 8000),
					...(feedbackSummary ? ['', '## the owner\'s recent feedback (taste evidence, learn slowly)', feedbackSummary] : []),
					'',
					'Write the report now.',
				].join('\n');
				const answer = await collectChunks(chat, model, {
					messages: [
						{ role: 'system', content: system },
						{ role: 'user', content: task },
					],
					max_tokens: Math.min(4096, analystMaxTokens(model.context, system.length + task.length)),
					temperature: sampling.temperature,
					top_p: sampling.topP,
					...(sampling.topK ? { top_k: sampling.topK } : {}),
					...(sampling.minP ? { min_p: sampling.minP } : {}),
					reasoning_effort: 'none',
					chat_template_kwargs: { enable_thinking: false },
				});
				const parsed = parseReportOutput(answer);
				if (parsed.error) throw new Error(`composer output invalid: ${parsed.error}`);
				return parsed.records;
			};
			const readCandidate = async (url, row) => {
				if (!row.post_id.startsWith('web:')) return readThread(url);
				const text = await readPage(url);
				return { status: text ? 'ok' : 'empty', publication: true, text };
			};
			const summary = await runAnalyst({ root, analyze, readThread: readCandidate, memory: String((await readMemory()) || ''), log, composeReport });
			// A lock skip returns only {status, reason} — no arrays. Report it
			// cleanly instead of crashing on summary.items.length.
			if (summary.status === 'skipped') {
				return { status: 'skipped', reason: summary.reason === 'live' ? 'Another feed run is already in progress.' : 'The feed store changed under this run — try again.', pending, items: 0, merged: 0, failed: [], report: null, delivered: false, model: model.label || model.model || model.id || '' };
			}
			const items = Array.isArray(summary.items) ? summary.items : [];
			const merged = Array.isArray(summary.merged) ? summary.merged : [];
			const failed = Array.isArray(summary.failed) ? summary.failed : [];
			// Nothing is delivered unless the host confirms it: onReport
			// returns true only when a Discord target existed and the
			// messages were appended to the outbox.
			let delivered = false;
			let delivery = summary.report?.messages?.length ? 'not sent' : undefined;
			if (onReport && summary.report?.messages?.length) {
				try {
                    const outcome = await onReport(summary.report.messages, summary);
                    delivered = outcome === true;
                    delivery = delivered ? 'sent' : outcome === 'queued' ? 'queued' : 'not sent';
                }
				catch (error) { delivery = 'failed'; log(`feed report delivery failed: ${error?.message || error}`); }
			}
			return {
				status: summary.status,
				date: summary.date,
				pending,
				items: items.length,
				merged: merged.length,
				failed,
				report: summary.report ? { date: summary.date, messages: summary.report.messages, items: summary.report.items || [] } : null,
				delivered, delivery,
				model: model.label || model.model || model.id || '',
			};
		} finally {
			running = false;
		}
	}

	return { run, get running() { return running; } };
}

module.exports = { createFeedRunner, analystMaxTokens, pendingFeedCount, defaultReadPage, sourceCandidates, deriveThreadQuery, resultUrls, isImageUrl, collectThreadMedia, downloadMediaPart };
