'use strict';
/**
 * The Feed Collector: finds X posts overnight and saves watchlist matches to
 * queue.jsonl for the Analyst. Runs BEFORE the analyst in the nightly feed
 * automation (see night.cjs); it loads no model — matching is deterministic
 * keyword scoring against the watchlist, so the two stages never contend
 * for VRAM.
 *
 * Hard limits (brief, the owner-approved): no posting, replying, reposting,
 * DMs, or bookmarks. At most 15 likes per night across all stages. At most
 * 40 saves per night. The only follow ever made is the one-time setup
 * follow of the watchlist's trusted source (`ensureTrustedFollow`, once,
 * then a permanent marker in collector-state.json).
 *
 * Everything outside-world is injected:
 *   tool(name, args)   the host browser tool surface (navigate/read/links/
 *                      snapshot/click/wait/scroll)
 *   webSearch(query)   web fallback search -> [{url, title, snippet}]
 *   now()              clock (tests pin it)
 *
 * If X is not logged in, the X stages are skipped, `coverageLost` names
 * them, and the search stage falls back to web search (rows tagged
 * found_by:'web', never liked). A dead X login never kills the night.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ensureStore, storePaths, appendJsonl } = require('./store.cjs');
const { checkDuplicate } = require('./dedup.cjs');
const { classifyTopic, rotationQueriesForDate } = require('./topics.cjs');
const { readFeedbackRecords, summarizeFeedback } = require('./feedback.cjs');

const MAX_SAVED_PER_NIGHT = 40;
const MAX_LIKES_PER_NIGHT = 15;
// the owner’s floor: a night should surface at least ten noteworthy posts (his
// own feed gives him 10–20 daily). The collector escalates scroll/search
// effort until the floor is met or every stage is exhausted — it never
// manufactures saves below the relevance bar to hit the number.
const MIN_SAVED_TARGET = 10;
// Score at/above which a matched post is high-confidence enough to like.
const LIKE_SCORE = 4;
// Diversity caps (the owner, Dec 12): one model family or topic must not be able
// to fill the night's queue. Quality judging still decides matches; these
// only stop a dominant family/category from crowding out everything else.
const FAMILY_SAVE_CAP = 8;
const CATEGORY_SAVE_CAP = 12;
const FAMILY_LIKE_CAP = 3;

const STOPWORDS = new Set([
	'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'you', 'are', 'was', 'were',
	'has', 'have', 'had', 'not', 'but', 'can', 'could', 'should', 'would', 'will', 'than',
	'then', 'them', 'they', 'their', 'what', 'when', 'which', 'while', 'about', 'into',
	'over', 'under', 'more', 'most', 'other', 'some', 'such', 'only', 'also', 'just',
	'like', 'very', 'much', 'many', 'each', 'every', 'best', 'better', 'new', 'next',
	'get', 'gets', 'one', 'two', 'out', 'off', 'per', 'via', 'any', 'all', 'its', 'it',
	'in', 'on', 'at', 'to', 'of', 'a', 'an', 'is', 'be', 'or', 'as', 'by', 'my', 'me',
	'his', 'her', 'who', 'how', 'why', 'now', 'day', 'days', 'way', 'ways', 'thing', 'things',
]);

function tokenize(text) {
	return String(text || '').toLowerCase().match(/[a-z0-9][a-z0-9.+-]*/g) || [];
}

function contentTokens(text) {
	return tokenize(text).filter((token) => {
		if (STOPWORDS.has(token)) return false;
		// Keep short hardware terms (4b, 9b, 8gb, moe, ssd) and real words.
		return token.length >= 3 || /\d/.test(token);
	});
}

/**
 * Parse the live watchlist format: ## Watch / ## Interest bullet lines are
 * the intent; under ## trusted_sources a line like
 * `- @NFT_Chen https://x.com/NFT_Chen # first follow; ...` names the one
 * direct-checked source.
 */
function parseWatchlist(text) {
	const watchLines = [];
	const interestLines = [];
	let trusted = null;
	let section = '';
	for (const rawLine of String(text || '').split(/\r?\n/)) {
		const line = rawLine.trim();
		const heading = /^#{2,}\s+(.+)$/.exec(line);
		if (heading) { section = heading[1].trim().toLowerCase(); continue; }
		const bullet = /^[-*]\s+(.+)$/.exec(line);
		if (!bullet) continue;
		const item = bullet[1].trim();
		if (section === 'trusted_sources') {
			const found = /@([A-Za-z0-9_]+)\s+(https?:\/\/(?:www\.)?x\.com\/\1)/i.exec(item);
			if (found && !trusted) trusted = { handle: `@${found[1]}`, url: found[2] };
			continue;
		}
		if (section === 'watch') watchLines.push(item);
		else if (section === 'interest' || section.includes('notes')) interestLines.push(item);
	}
	return { watchLines, interestLines, trusted };
}

/** Distinctive watchlist terms: content tokens of Watch + Interest lines (both are the owner’s stated intent). */
function watchTerms(watchlist) {
	const terms = new Set();
	for (const line of [...watchlist.watchLines, ...watchlist.interestLines]) for (const token of contentTokens(line)) terms.add(token);
	return terms;
}

/**
 * Deterministic watchlist match. A post matches when it shares at least
 * two distinctive (non-generic) watchlist terms, or four terms overall, or
 * two terms from a single watch/interest line (the line is the intent; two
 * of its terms in one post is a real overlap, not generic vocabulary).
 * Generic words like "model"/"local" alone never carry a match.
 */
const GENERIC_TERMS = new Set(['model', 'models', 'local', 'hardware', 'research', 'general', 'progress', 'release', 'releases']);

function matchPost(post, watchlist, terms = watchTerms(watchlist)) {
	const hayTokens = new Set(contentTokens(`${post.author || ''} ${post.text || ''}`));
	const hits = [...terms].filter((term) => hayTokens.has(term));
	const lines = [];
	for (const line of [...watchlist.watchLines, ...watchlist.interestLines]) {
		const lineTerms = contentTokens(line).filter((token) => hayTokens.has(token));
		if (new Set(lineTerms).size >= 2) lines.push({ line: line.slice(0, 120), terms: [...new Set(lineTerms)] });
	}
	const distinctive = hits.filter((term) => !GENERIC_TERMS.has(term)).length;
	return { matched: distinctive >= 2 || hits.length >= 4 || lines.length > 0, score: hits.length, terms: hits, lines };
}

/** Short search queries distilled from the watchlist, deduped, at most four. */
function deriveSearchQueries(watchlist, max = 4) {
	const queries = [];
	const seen = new Set();
	for (const line of [...watchlist.watchLines, ...watchlist.interestLines]) {
		const words = contentTokens(line).slice(0, 5);
		if (words.length < 2) continue;
		const query = words.join(' ');
		if (!seen.has(query)) { seen.add(query); queries.push(query); }
		if (queries.length >= max) break;
	}
	return queries;
}

const STATUS_URL = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]+)\/status\/(\d+)/i;

/**
 * Posts from a page's visible text + link hrefs (the browser `read` +
 * `links` tools). Status URLs come from hrefs (innerText never carries
 * them); each post's text is the segment around its author's mention.
 */
function extractPostsFromPage(text, links) {
	const body = String(text || '');
	const byId = new Map();
		for (const link of links || []) {
		const match = STATUS_URL.exec(String(link?.href || ''));
		if (!match) continue;
		const [, handle, postId] = match;
		if (byId.has(postId)) continue;
		// Prefer the article-scoped text the host harvests per anchor;
		// fall back to the author-mention segment of the page text.
		const articleText = String(link?.articleText || '').replace(/\s+/g, ' ').trim();
		let snippet = articleText.slice(0, 500);
		if (!snippet) {
			const at = body.indexOf(`@${handle}`);
			if (at >= 0) {
				const after = body.slice(at, at + 600);
				const firstBreak = after.indexOf('\n');
				const nextAuthor = firstBreak >= 0 ? after.indexOf('\n@', firstBreak + 1) : -1;
				snippet = (nextAuthor > 0 ? after.slice(0, nextAuthor) : after).replace(new RegExp(`^@${handle}\\s*`), '').replace(/\s+/g, ' ').trim().slice(0, 500);
			}
		}
		byId.set(postId, {
			post_id: postId,
			url: `https://x.com/${handle}/status/${postId}`,
			author: `@${handle}`,
			text: snippet.replace(/\s+/g, ' ').trim().slice(0, 500),
			liked: /Liked/i.test(String(link?.text || '')),
		});
	}
	return [...byId.values()];
}

/** Web search results (many shapes) -> posts with x.com status URLs only. */
function postsFromWebResults(results) {
	const rows = Array.isArray(results) ? results : results?.sources ?? results?.results ?? [];
	const posts = [];
	const seen = new Set();
	for (const row of rows) {
		const url = String(row?.url || row?.link || '');
		const match = STATUS_URL.exec(url);
		if (!match || seen.has(match[2])) continue;
		seen.add(match[2]);
		posts.push({
			post_id: match[2],
			url: `https://x.com/${match[1]}/status/${match[2]}`,
			author: `@${match[1]}`,
			text: `${row?.title || ''} ${row?.snippet || row?.description || ''}`.replace(/\s+/g, ' ').trim().slice(0, 500),
			liked: false,
			webOnly: true,
		});
	}
	return posts;
}

/**
 * The X driver over a host browser `tool(name, args)` function. Best-effort
 * against the real hosts: navigate/read/links/snapshot/click/wait/scroll.
 * Like/follow clicks need a ref the host actually assigned; when none
 * exists they return false (recorded, never faked).
 */
function classifyXHome({httpStatus, title='', text=''}) {
    const body=String(text).trim().slice(0,4000);
    if(httpStatus===403||httpStatus===429)return 'blocked';
    if(httpStatus>=400)return 'http_error';
    if(!body&&!String(title).trim())return 'blank';
    if(/log in to x|sign in to x|create your account|join today|happening now|continue with (google|apple)|email or username|phone, email, or username|sign in with (google|apple)/i.test(body))return 'logged_out';
    if(/\bfor you\b/i.test(body)&&/\bfollowing\b/i.test(body))return 'logged_in';
    return 'unknown';
}

function createBrowserDriver(tool, hooks = {}) {
	const call = (name, args = {}) => tool(name, args);
	// Plain local timer. (The host `wait` tool polls a full-DOM bodyText on
	// every iteration to check its condition — seconds per poll on X's DOM.
	// Using it as a sleep was the single biggest speed sink in the driver.)
	const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	let scrollErrorLogged = false;
	async function scrollStep() {
		try { await call('scroll', { dy: 1400 }); }
		catch (error) {
			if (!scrollErrorLogged) { scrollErrorLogged = true; hooks.onError?.('scroll', error); }
		}
	}
	// X hydrates posts after load: poll the cheap links harvest first and
	// only pay for a full page-text read once status links actually exist
	// (the old read-every-attempt loop fetched the entire DOM each poll).
	// Tool errors are surfaced once via hooks.onError — never swallowed
	// silently again (that hid the desktop TOOLS allowlist bug for nights).
	let linksErrorLogged = false;
	async function pagePosts() {
		for (let attempt = 0; attempt < 8; attempt++) {
			let links = [];
			try {
				const linksRes = await call('links', {});
				links = linksRes?.links || [];
			} catch (error) {
				if (!linksErrorLogged) {
					linksErrorLogged = true;
					hooks.onError?.('links', error);
				}
			}
			if (links.some((link) => STATUS_URL.test(String(link?.href || '')))) {
				// Article-scoped text rides along with the links harvest now;
				// only fall back to a full page read when no anchor carried it.
				const direct = extractPostsFromPage('', links);
				if (direct.some((post) => post.text)) return direct;
				const read = await call('read', {}).catch(() => ({ text: '' }));
				const posts = extractPostsFromPage(read?.text || '', links);
				if (posts.length) return posts;
			}
			if (attempt < 7) await pause(1000);
		}
		return [];
	}
	async function snapshotWith(predicate, attempts = 3) {
		for (let attempt = 0; attempt < attempts; attempt++) {
			const snap = await call('snapshot', {}).catch(() => ({ outline: '' }));
			const outline = String(snap?.outline || '');
			const hit = predicate(outline);
			if (hit) return hit;
			if (attempt < attempts - 1) await pause(1000);
		}
		return null;
	}
	return {
        async probeLogin() {
            const url='https://x.com/home';
            const nav=await call('navigate',{url});
            if(nav?.ok===false)throw Error(nav.error||'X navigation failed');
            const httpStatus=nav?.httpStatus??null;
            let status='unknown',page;
            for(let attempt=0;attempt<16;attempt++){
                page=await call('read',{});
                if(!page||page.ok===false)throw Error(page?.error||'X page read failed');
                status=classifyXHome({httpStatus,title:page.title,text:page.text});
                if(!['unknown','blank'].includes(status))break;
                if(attempt<15)await (hooks.pause||pause)(1000);
            }
            return {loggedIn:status==='logged_in',status,httpStatus,url:page.url||nav?.url||url,probeText:String(page.text||'').slice(0,120)};
        },
		async forYouPosts(scrollTimes = 3, { navigate = true, timeline = '' } = {}, onBatch = null) {
			if (navigate) await call('navigate', { url: 'https://x.com/home' });
			if (timeline) {
				const match = await snapshotWith(outline => outline.split('\n').find(line =>
					line.startsWith('tab: ') && line.split('[')[0].slice(5).trim().toLowerCase() === timeline.toLowerCase()));
				const ref = match?.match(/\[(e\d+)\]/)?.[1];
				if (!ref) throw Error('Could not open the signed-in '+timeline+' timeline.');
				const selected = await call('click',{ref});
				if (selected?.ok === false) throw Error(selected.error || 'Could not switch X timelines.');
			}
			const found = new Map();
			for (let round = 0; round <= scrollTimes; round++) {
				hooks.onRound?.('for_you');
				const before = new Set(found.keys());
				const posts = await pagePosts();
				if (!posts.length && !found.size) break;
				for (const post of posts) found.set(post.post_id, post);
				if (typeof onBatch === 'function') {
					const fresh = [...found.values()].filter((post) => !before.has(post.post_id));
					if (fresh.length) {
						const cont = await onBatch(fresh);
						if (cont === false) break;
					}
				}
				if (round < scrollTimes) {
					await scrollStep();
					await pause(700);
				}
			}
			return [...found.values()];
		},
		async profilePosts(handle) {
			const name = String(handle || '').replace(/^@/, '');
			await call('navigate', { url: `https://x.com/${name}` });
			const found = new Map();
			for (let round = 0; round <= 2; round++) {
				hooks.onRound?.('trusted');
				for (const post of await pagePosts()) found.set(post.post_id, post);
				if (round < 2) {
					await scrollStep();
					await pause(700);
				}
			}
			return [...found.values()];
		},
		async searchPosts(query) {
			hooks.onRound?.('search');
			await call('navigate', { url: `https://x.com/search?q=${encodeURIComponent(query)}&src=typed_query` });
			return pagePosts();
		},
		async likePost(url) {
			try {
				await call('navigate', { url });
				// Wait for the post chrome to hydrate before snapshotting —
				// an immediate snapshot catches the skeleton, finds no Like
				// button, and silently never likes (the live-night failure).
				await call('wait', { condition: { text: 'Like' }, timeoutMs: 15000 }).catch(() => {});
				// X names the button with its count ("37 Likes" / "37 Liked"),
				// so match /like/i on the name, not the bare word.
				const isLikeLine = (line) => /^button:/i.test(line.trim()) && /like/i.test(line) && !/liked/i.test(line);
				const isLikedLine = (line) => /^button:/i.test(line.trim()) && /liked/i.test(line);
				for (let attempt = 0; attempt < 3; attempt++) {
					const snap = await call('snapshot', {}).catch(() => ({ outline: '' }));
					const outline = String(snap?.outline || '');
					if (outline.split('\n').some(isLikedLine)) return true;
					const likeLine = outline.split('\n').find(isLikeLine) || null;
					if (likeLine) {
						const bracket = /\[([^\]]+)\]/.exec(likeLine);
						const ref = bracket?.[1] || /button:\s*(.+)/i.exec(likeLine)?.[1]?.trim().replace(/\s*\[.*\]$/, '').slice(0, 80) || '';
						if (ref) {
							await call('click', { ref });
							const after = await call('snapshot', {}).catch(() => ({ outline: '' }));
							if (String(after?.outline || '').split('\n').some(isLikedLine)) return true;
						}
					}
					await pause(1200);
				}
				return false;
			} catch { return false; }
		},
		async follow(url) {
			try {
				await call('navigate', { url });
				const following = await snapshotWith((outline) => (/button:\s*following\b/i.test(outline) ? 'following' : null), 2);
				if (following) return true;
				const followLine = await snapshotWith((outline) => outline.split('\n').find((line) => /^button:\s*follow\b/i.test(line.trim())) || null);
				if (!followLine) return false;
				const bracket = /\[([^\]]+)\]/.exec(followLine);
				const ref = bracket?.[1] || 'Follow';
				await call('click', { ref });
				return true;
			} catch { return false; }
		},
	};
}

function statePath(root) {
	return path.join(root, 'collector-state.json');
}

function localDay(now) {
	const pad = (n) => String(n).padStart(2, '0');
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function loadState(root, today) {
	let state = {};
	try { state = JSON.parse(fs.readFileSync(statePath(root), 'utf8')) || {}; } catch { state = {}; }
	if (state.date !== today) state = { followedTrusted: !!state.followedTrusted };
	return { date: today, likes: Number(state.likes) || 0, saved: Number(state.saved) || 0, followedTrusted: !!state.followedTrusted };
}

function saveState(root, state) {
	try {
		fs.mkdirSync(root, { recursive: true });
		const tmp = `${statePath(root)}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
		fs.renameSync(tmp, statePath(root));
	} catch { /* state is bookkeeping; a lost write only risks a re-follow attempt */ }
}

function appendRunLine(root, line) {
	try { fs.appendFileSync(path.join(root, 'runs.log'), `${new Date().toISOString()} ${line}\n`, 'utf8'); }
	catch { /* diagnostics only */ }
}

/** Rewrite one queue row's liked flag after a deferred like attempt lands. */
function updateQueueLiked(root, postId, liked) {
	try {
		const file = path.join(root, 'queue.jsonl');
		const rows = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
		let changed = false;
		for (const row of rows) if (String(row.post_id) === String(postId) && row.liked !== liked) { row.liked = liked; changed = true; }
		if (!changed) return;
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
		fs.renameSync(tmp, file);
	} catch { /* bookkeeping only */ }
}

/** Persisted model verdicts per post (examined.jsonl): a post the model has
 *  judged is never re-judged on later nights — only unexamined fresh posts
 *  spend model calls. Keyword-fallback verdicts are deliberately not
 *  recorded, so a later model run can still judge those posts properly. */
function loadExamined(root) {
	const map = new Map();
	try {
		for (const line of fs.readFileSync(path.join(root, 'examined.jsonl'), 'utf8').split(/\r?\n/)) {
			if (!line.trim()) continue;
			try { const row = JSON.parse(line); if (row?.post_id) map.set(String(row.post_id), row); } catch { /* one bad line never hides the rest */ }
		}
	} catch { /* no file yet */ }
	return map;
}

function recordExamined(root, rows) {
	if (!rows.length) return;
	try {
		fs.mkdirSync(root, { recursive: true });
		fs.appendFileSync(path.join(root, 'examined.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
	} catch { /* bookkeeping only */ }
}

/**
 * One collector night. `driver` is a createBrowserDriver-compatible object;
 * hosts may inject their own. Returns the night summary; per-stage failures
 * are recorded in coverageLost instead of throwing.
 */
function createCollector({ root, driver, tool = null, captureShot = null, webSearch = null, judge = null, now = () => new Date(), log = () => {}, scrollTimes = 3 } = {}) {
	if (!root) throw new Error('createCollector needs the feed root');
	// Evidence screenshots (the owner’s rule): one on every save, plus a
	// heartbeat at most every 10s while searching finds nothing — the
	// timestamped shots in feed/shots/ prove whether the tab is actually
	// scrolling or staring at one page.
	let lastProgressAt = 0;
	let lastShotAt = 0;
	let shotCount = 0;
	let shotFailureLogged = false;
	async function maybeShot(label, force = false) {
		if (typeof captureShot !== 'function' || shotCount >= 250) return;
		const stampMs = Date.now();
		if (!force && stampMs - lastShotAt < 10000) return;
		lastShotAt = stampMs;
		try {
			const data = await captureShot(label);
			if (!data) throw new Error('empty screenshot');
			const dir = path.join(root, 'shots');
			fs.mkdirSync(dir, { recursive: true });
			const stamp = new Date(stampMs).toISOString().replace(/[:.]/g, '-');
			const safe = String(label).replace(/[^a-z0-9-_]/gi, '_').slice(0, 60);
			fs.writeFileSync(path.join(dir, `${stamp}-${safe}.png`), Buffer.from(String(data), 'base64'));
			shotCount++;
		} catch (error) {
			// Evidence must never fail silently again: one log line per run
			// saying screenshots are unavailable and why.
			if (!shotFailureLogged) {
				shotFailureLogged = true;
				appendRunLine(root, `collector: screenshot failed (${String(error?.message || error).slice(0, 120)}) — shot evidence unavailable this run`);
			}
		}
	}
	if (!driver && tool) {
		driver = createBrowserDriver(tool, {
			onRound: (label) => { lastProgressAt = Date.now(); void maybeShot(`searching-${label}`); },
			onError: (name, error) => { appendRunLine(root, `collector: browser tool ${name} failed (${String(error?.message || error).slice(0, 120)}) — extraction degraded`); },
		});
	}
	if (!driver) throw new Error('createCollector needs a browser driver');

	async function collect({ targetQueries = [], allowLikes = true, requireLogin = false } = {}) {
		const paths = ensureStore(root);
		const today = localDay(now());
		const state = loadState(root, today);
		lastProgressAt = Date.now();
		try { fs.mkdirSync(path.join(root, 'shots'), { recursive: true }); } catch { /* created lazily on first shot too */ }
		const heartbeat = setInterval(() => {
			if (Date.now() - lastProgressAt >= 10000) void maybeShot('searching');
		}, 10000);
		heartbeat.unref?.();
		const watchlistText = fs.existsSync(paths.watchlist) ? fs.readFileSync(paths.watchlist, 'utf8') : '';
		const feedbackSummary = summarizeFeedback(readFeedbackRecords(root));
		const judgeWatchlistText = feedbackSummary
			? `${watchlistText}\n\n## the owner’s recent feedback on past reports (taste evidence — learn slowly; one reaction is never a hard ban)\n${feedbackSummary}`
			: watchlistText;
		const watchlist = parseWatchlist(watchlistText);
		const terms = watchTerms(watchlist);
		const coverageLost = [];
		const savedRows = [];
		const pendingLikes = [];
		const judgeLogStart = Array.isArray(judge?.promptsLog) ? judge.promptsLog.length : 0;
		const stages = {};
		const suggestedQueries = [];
		const forYouExamined = new Set();
		const examined = loadExamined(root);
		// What the judge has already picked — this run's saves plus matched
		// verdicts from the last 24h in examined.jsonl — is fed back into
		// every later batch. The judge is stateless per call; without this
		// it picks the same story repeatedly (observed live: five posts on
		// one bill in a single night).
		const pickedHistory = [];
		{
			const cutoff = Date.now() - 24 * 60 * 60 * 1000;
			for (const verdict of examined.values()) {
				if (verdict?.matched !== true) continue;
				const at = Date.parse(verdict.at || '');
				if (Number.isFinite(at) && at < cutoff) continue;
				const note = String(verdict.note || '').trim();
				if (note) pickedHistory.push(note.slice(0, 160));
			}
		}
		let duplicates = 0;
		let matched = 0;
		let cappedSkips = 0;
		const familySaves = new Map();
		const categorySaves = new Map();
		const familyLikes = new Map();
		let judgedByModel = 0;
		let judgedByKeywords = 0;
		let judgeFailureLogged = false;

		const processPosts = async (posts, foundBy, { query = null, likeEligible = true } = {}) => {
			const list = Array.isArray(posts) ? posts : [];
			const stats = stages[foundBy] ||= { seen: 0, matched: 0, saved: 0 };
			stats.seen += list.length;
			if (state.saved >= MAX_SAVED_PER_NIGHT) return;
			// Dedup first (fresh union read per candidate batch): the judge
			// only spends model calls on posts that could actually save.
			const candidates = [];
			for (const post of list) {
				if (foundBy === 'for_you') forYouExamined.add(String(post.post_id));
				if (examined.has(String(post.post_id))) { duplicates++; continue; }
				if (checkDuplicate(root, post.post_id)) { duplicates++; continue; }
				candidates.push(post);
			}
			let verdicts = null;
			if (typeof judge === 'function' && candidates.length) {
				try { verdicts = await judge(candidates, judgeWatchlistText, pickedHistory); }
				catch (error) {
					log(`collector model judge failed, falling back to keywords: ${error?.message || error}`);
					if (!judgeFailureLogged) {
						judgeFailureLogged = true;
						appendRunLine(root, `collector: model judge unavailable (${String(error?.message || error).slice(0, 120)}) — keyword fallback`);
					}
					verdicts = null;
				}
			}
			if (verdicts?.size) {
				const rows = [];
				for (const post of candidates) {
					const verdict = verdicts.get(String(post.post_id));
					if (!verdict) continue;
					examined.set(String(post.post_id), verdict);
					rows.push({ post_id: String(post.post_id), matched: verdict.matched === true, score: verdict.score, like: verdict.like === true, note: String(verdict.note || '').slice(0, 120), at: now().toISOString() });
				}
				recordExamined(root, rows);
			}
			for (const post of candidates) {
				if (state.saved >= MAX_SAVED_PER_NIGHT) break;
				const judged = verdicts?.get?.(String(post.post_id));
				let isMatch; let score; let wantLike; let note;
				if (judged) {
					judgedByModel++;
					isMatch = judged.matched === true;
					score = judged.score;
					wantLike = judged.like === true;
					note = `judge:model score:${score}${judged.note ? ` "${judged.note}"` : ''}`;
					for (const q of judged.searches || []) if (!suggestedQueries.includes(q)) suggestedQueries.push(q);
				} else {
					judgedByKeywords++;
					const verdict = matchPost(post, watchlist, terms);
					isMatch = verdict.matched;
					score = verdict.score;
					wantLike = verdict.score >= LIKE_SCORE;
					note = `judge:keywords score:${score}${verdict.lines[0] ? ` match:"${verdict.lines[0].line.slice(0, 80)}"` : ''}`;
				}
				if (!isMatch) continue;
				matched++;
				stats.matched++;
				const topicInfo = classifyTopic(post);
				if ((topicInfo.modelFamily !== 'other' && (familySaves.get(topicInfo.modelFamily) || 0) >= FAMILY_SAVE_CAP) || (categorySaves.get(topicInfo.category) || 0) >= CATEGORY_SAVE_CAP) { cappedSkips++; examined.set(String(post.post_id), { matched: false, score, note: 'diversity-capped' }); continue; }
				let liked = false;
				// Likes defer until after harvest: liking navigates the shared
				// tab to the post, which would derail the scroll rounds that
				// are still streaming candidates. Intents execute at collect end.
				if (allowLikes && likeEligible && wantLike && post.webOnly !== true && (topicInfo.modelFamily === 'other' || (familyLikes.get(topicInfo.modelFamily) || 0) < FAMILY_LIKE_CAP)) {
					pendingLikes.push({ post_id: String(post.post_id), url: post.url });
					familyLikes.set(topicInfo.modelFamily, (familyLikes.get(topicInfo.modelFamily) || 0) + 1);
				}
				const noteParts = [`stage:${foundBy}`, `topic:${topicInfo.category}/${topicInfo.modelFamily}`, note];
				const row = {
					post_id: String(post.post_id),
					url: post.url,
					author: post.author || '',
					found_by: foundBy,
					query,
					liked,
					saved_at: now().toISOString(),
					collector_note: noteParts.join(' '),
				};
				appendJsonl(paths.queue, row);
				state.saved++;
				familySaves.set(topicInfo.modelFamily, (familySaves.get(topicInfo.modelFamily) || 0) + 1);
				categorySaves.set(topicInfo.category, (categorySaves.get(topicInfo.category) || 0) + 1);
				stats.saved++;
				savedRows.push(row);
				pickedHistory.push(String(judged?.note || row.collector_note || '').slice(0, 160));
				lastProgressAt = Date.now();
				await maybeShot(`saved-${post.post_id}`, true);
			}
		};

        let login;
        try {login=await driver.probeLogin()}
        catch(error){login={status:'probe_error',error:error.message};log('collector login probe failed: '+error.message)}
        const loggedIn=login?.loggedIn===true;
        const loginStatus=login?.status||(loggedIn?'logged_in':'unknown');
        const loginDetail=loginStatus+(login?.httpStatus?' HTTP '+login.httpStatus:'');
        appendRunLine(root,'collector: X home '+loginDetail);
        if (requireLogin && !loggedIn) {
          clearInterval(heartbeat);
          throw Error(login.error || ('Open X in Ramo’s Brave browser and sign in. X Home returned '+loginDetail+'.'));
        }

		// No trusted-profile stage: the owner removed the @NFT_Chen direct-check
		// (Dec 9) — the collector starts at the For You feed gate below and
		// never opens the profile page. The one-time follow already made
		// stands on the account; the pipeline makes no follow attempts.

		// Stage 1: For You scroll — GATED (the owner’s rule): the feed stage does
		// not yield to the searcher until it has delivered at least ten
		// noteworthy saves, or the feed is demonstrably exhausted (~300
		// unique posts examined). Deeper scroll rounds keep going while the
		// floor is unmet; the unmet case is logged, never silently passed.
		if (loggedIn) {
			// Streaming: each scroll round's fresh posts are judged and saved
			// immediately (driver breaks early once the floor is met), so
			// progress lands in the queue round by round instead of after
			// the whole accumulation. Drivers that ignore the callback fall
			// back to bulk processing of their return value.
			let streamed = false;
			const judgeBatch = async (batch) => {
				streamed = true;
				await processPosts(batch, 'for_you', { likeEligible: true });
				return !((stages.for_you?.saved || 0) >= MIN_SAVED_TARGET || forYouExamined.size >= 300);
			};
			try { const fetched = await driver.forYouPosts(scrollTimes, requireLogin ? {navigate:false,timeline:'For you'} : {navigate:true}, judgeBatch); if (!streamed) await processPosts(fetched, 'for_you', { likeEligible: true }); }
			catch (error) { log(`collector for_you stage failed: ${error?.message || error}`); coverageLost.push('for_you'); }
			for (let feedRound = 0; (!requireLogin || forYouExamined.size > 0) && (stages.for_you?.saved || 0) < MIN_SAVED_TARGET && forYouExamined.size < 300 && feedRound < 6; feedRound++) {
				streamed = false;
				try { const fetched = await driver.forYouPosts(15, { navigate: false }, judgeBatch); if (!streamed) await processPosts(fetched, 'for_you', { likeEligible: true }); }
				catch (error) { log(`collector for_you gate round failed: ${error?.message || error}`); break; }
			}
			if ((stages.for_you?.saved || 0) < MIN_SAVED_TARGET) {
				appendRunLine(root, `collector: feed floor UNMET — ${stages.for_you?.matched || 0} matched (${stages.for_you?.saved || 0} saved) from For You after ${forYouExamined.size} examined; X search blocked until the feed delivers ${MIN_SAVED_TARGET}`);
			}
			appendRunLine(root, `collector: for_you stage done — seen ${stages.for_you?.seen || 0}, matched ${stages.for_you?.matched || 0}, saved ${stages.for_you?.saved || 0}`);
		} else coverageLost.push('for_you');

		if (requireLogin) {
			try {
				await processPosts(await driver.forYouPosts(2,{navigate:false,timeline:'Following'}),'following',{likeEligible:false});
			} catch (error) {
				log('collector Following timeline failed: '+error.message);
				coverageLost.push('following');
			}
			if (!forYouExamined.size && !stages.following?.seen) {
				clearInterval(heartbeat);
				throw Error('Brave is signed in to X, but neither timeline returned any readable posts. Open X Home in Ramo to check the timeline.');
			}
		}

		// Stage 2: watchlist searches plus whatever the judge proposed from
		// what it saw — capped at eight queries a night. X search when
		// logged in, web fallback (tagged web, never liked) when gone.
		const rotation = rotationQueriesForDate(today);
		const rotationQueries = [rotation.differentModel.query, rotation.broad.query];
		const queries = [...new Set([...targetQueries, ...deriveSearchQueries(watchlist, 2), ...rotationQueries, ...suggestedQueries])].slice(0, 8);
		appendRunLine(root, `collector: diversity rotation — different-model "${rotation.differentModel.query}", broad ${rotation.broad.category} "${rotation.broad.query}"`);
		const feedFloorMet = (stages.for_you?.saved || 0) >= MIN_SAVED_TARGET;
		if (loggedIn && feedFloorMet) {
			for (const query of queries) {
				try { await processPosts(await driver.searchPosts(query), 'search', { query, likeEligible: true }); }
				catch (error) {
					log('collector X search failed: ' + (error?.message || error));
					coverageLost.push('search-x');
				}
			}
		} else {
			coverageLost.push('search-x');
			if (loggedIn) appendRunLine(root, 'collector: X search skipped — For You saved ' + (stages.for_you?.saved || 0) + '/' + MIN_SAVED_TARGET);
			if (!requireLogin && typeof webSearch === 'function') {
				for (const query of queries) {
					try {
						const results = await webSearch(query + ' site:x.com');
						await processPosts(postsFromWebResults(results), 'web', { query, likeEligible: false });
					} catch (error) { log('collector web search failed: ' + (error?.message || error)); }
				}
			}
		}

		// Escalation to the owner’s floor: at least ten noteworthy saves a night.
		// Deeper For You scrolls (the feed refreshes as it scrolls), then any
		// not-yet-run derived queries. Bounded so a genuinely empty feed
		// still terminates; the runs.log line states met/unmet plainly.
		for (let extraRound = 0; state.saved < MIN_SAVED_TARGET && extraRound < 2; extraRound++) {
			if (loggedIn && (!requireLogin || forYouExamined.size > 0)) {
				try { await processPosts(await driver.forYouPosts(15,requireLogin?{navigate:true,timeline:'For you'}:undefined), 'for_you', { likeEligible: true }); }
				catch (error) { log(`collector escalation scroll failed: ${error?.message || error}`); }
			}
			if (state.saved >= MIN_SAVED_TARGET) break;
			const moreQueries = deriveSearchQueries(watchlist, 16).filter((q) => !queries.includes(q));
			if (loggedIn) {
				// Same hard gate in escalation: X searches stay blocked until
				// the feed itself reaches ten (escalation scrolls above may
				// have just gotten it there).
				if ((stages.for_you?.saved || 0) >= MIN_SAVED_TARGET) {
					for (const query of moreQueries) {
						try { await processPosts(await driver.searchPosts(query), 'search', { query, likeEligible: true }); }
						catch (error) { log(`collector escalation search "${query}" failed: ${error?.message || error}`); }
						if (state.saved >= MIN_SAVED_TARGET) break;
					}
				}
			} else if (!requireLogin && typeof webSearch === 'function') {
				for (const query of moreQueries) {
					try {
						const results = await webSearch(query);
						await processPosts(postsFromWebResults(results), 'web', { query, likeEligible: false });
					} catch (error) { log(`collector escalation web search "${query}" failed: ${error?.message || error}`); }
					if (state.saved >= MIN_SAVED_TARGET) break;
				}
			}
			if (!loggedIn && !moreQueries.length) break;
		}

		clearInterval(heartbeat);
		// Deferred likes execute now, sequentially, under the nightly cap.
		for (const intent of pendingLikes) {
			if (state.likes >= MAX_LIKES_PER_NIGHT) break;
			const ok = await driver.likePost(intent.url).catch(() => false) === true;
			appendRunLine(root, `collector: like ${intent.post_id} ${ok ? 'landed' : 'FAILED'}`);
			if (ok) { state.likes++; updateQueueLiked(root, intent.post_id, true); }
		}
		saveState(root, state);
		if (coverageLost.length) {
			appendRunLine(root, `collector: X coverage lost (${[...new Set(coverageLost)].join(', ')}) — X home ${loginDetail}${queries.length && !loggedIn ? '; web fallback used' : ''}`);
		}
		appendRunLine(root, `collector: ${savedRows.length} saved, ${duplicates} duplicate(s) skipped, ${matched} matched, ${state.likes} like(s), ${cappedSkips ? `${cappedSkips} diversity-capped, ` : ''}judged by ${judgedByModel && judgedByKeywords ? 'model+keywords' : judgedByModel ? 'model' : 'keywords'}${judgedByKeywords ? ` (${judgedByKeywords} keyword verdicts)` : ''}, target ${state.saved >= MIN_SAVED_TARGET ? 'met' : 'UNMET'} (${savedRows.length}/${MIN_SAVED_TARGET}), ${shotCount} screenshot(s)${state.followedTrusted ? ', trusted source followed (setup done)' : ''}`);
		if (Array.isArray(judge?.promptsLog) && judge.promptsLog.length > judgeLogStart) {
			const entries = judge.promptsLog.slice(judgeLogStart);
			appendRunLine(root, `collector: judge batches ${entries.length}, verdicts ${entries.reduce((sum, entry) => sum + (entry.records || 0), 0)}, missing ${entries.reduce((sum, entry) => sum + (entry.missing || 0), 0)}`);
		}
		const judgedBy = judgedByModel && judgedByKeywords ? 'mixed' : judgedByModel ? 'model' : 'keywords';
		return {
			saved: savedRows.length,
			savedRows,
			likes: state.likes,
			duplicatesSkipped: duplicates,
			matched,
			loggedIn,loginStatus,httpStatus:login?.httpStatus??null,
			coverageLost: [...new Set(coverageLost)],
			followedTrusted: state.followedTrusted,
			stages,
			suggestedQueries,
			queriesUsed: queries,
			rotationQueries,
			cappedSkips,
			judgedBy,
			targetMet: state.saved >= MIN_SAVED_TARGET,
			shots: shotCount,
		};
	}

	return { collect };
}

module.exports = {
    classifyXHome,
	MAX_SAVED_PER_NIGHT,
	MAX_LIKES_PER_NIGHT,
	MIN_SAVED_TARGET,
	FAMILY_SAVE_CAP,
	CATEGORY_SAVE_CAP,
	FAMILY_LIKE_CAP,
	parseWatchlist,
	watchTerms,
	matchPost,
	deriveSearchQueries,
	extractPostsFromPage,
	postsFromWebResults,
	createBrowserDriver,
	createCollector,
};
