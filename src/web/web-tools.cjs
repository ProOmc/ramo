'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { anySearchCredential, tavilyCredential, tavilySearchRequest } = require('../compat/domain/helpers.js');

const SEARCH_ENDPOINT = 'https://api.anysearch.com/v1/search';
const EXTRACT_ENDPOINT = 'https://api.anysearch.com/v1/extract';

// No credential lives in source: the key comes from the environment
// (RAMO_ANYSEARCH_API_KEY / ANYSEARCH_API_KEY), the local config
// (`search.anysearchApiKey` in api-providers.json), or the renderer's
// stored credential when embedded. Without one, requests go anonymous
// (the compat layer's established fallback) and Tavily escalation applies.

const WEB_READ_DEFAULT_CAP = 10000;
const WEB_READ_FULL_CAP = 50000;
const WEB_READ_CACHE_TTL_MS = 5 * 60 * 1000;
const WEB_READ_CACHE_MAX_ENTRIES = 50;

const WEB_HOST_TOOLS = [
  {
    name: 'web_search',
    description: 'Search the web for current facts, prices, named things and sources to cite. Returns real search results with source URLs.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A focused web search query.' },
        purpose: { type: 'string', description: 'What the result is needed for.' },
        fresh: { type: 'boolean', description: 'Set true when the answer could have changed recently — latest release, current version, news, "does X exist now", a model/tool that just launched; use Tavily. Leave false/default for history, old info, old websites, fixed past dates, where old sources are correct.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'web_read',
    description: 'Read a web page returned by web_search or supplied by the user. Returns extracted page text, capped at 10000 chars by default; use query to rank matching paragraphs/headings or offset for later chunks.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The full http(s) URL to read.' },
        query: { type: 'string', description: 'Optional keywords; extract and rank paragraphs/headings matching the query.' },
        offset: { type: 'integer', minimum: 0, description: 'Character offset for reading subsequent chunks.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_read',
    description: 'Recover a full attachment or recorded tool result from THIS conversation by turn number and index. Use offset for additional text.',
    parameters: {
      type: 'object',
      properties: { turn: { type: 'integer' }, kind: { type: 'string', enum: ['attachment', 'tool'] }, index: { type: 'integer' }, offset: { type: 'integer' } },
      required: ['turn', 'kind', 'index'],
      additionalProperties: false,
    },
  },
  {
    name: 'chat_note_save',
    description: 'Save a note in THIS conversation only. Use it when the user asks to keep something for this chat. Personal memory that follows the user everywhere is saved with memory_save, which the worker owns.',
    parameters: {
      type: 'object',
      properties: { content: { type: 'string' }, quote: { type: 'string' } },
      required: ['content', 'quote'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_search',
    description: 'Search older messages in THIS chat only. Use when the relevant detail is not in recent conversation context. Does not access other chats or personal memory.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'todo_list',
    description: 'Read this chat task list, or replace it with a validated plan for multi-step work. Task status records progress, not proof of completed actions.',
    parameters: {
      type: 'object',
      properties: {
        todos: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, content: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'cancelled'] } }, required: ['id', 'content', 'status'] } },
        revision: { type: 'integer' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'skill_read',
    description: 'Load a user-created reusable procedure by name from the available skills catalog. Skills do not grant additional tool permissions.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'document_search',
    description: 'Search the saved local document library. Returns actual passages.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'academic_search',
    description: 'Find scholarly publications using OpenAlex. Returns bibliographic metadata and available abstracts, not full paper text. Choose this for literature questions.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A focused academic search query.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'x_read',
    description: 'Read a public X (Twitter) post or thread from a URL or post ID. Returns the full thread text with context. Call this when the user shares an x.com/twitter.com status link. The post text is context for understanding the topic, NOT evidence: research the actual topic through linked and other primary sources using web_search/web_read. Never treat the post itself as proof. One build per link; do not retry a failed or unavailable fetch in a loop; fall back to web_read or the streamed browser.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'The X/Twitter status URL, fxtwitter/vxtwitter mirror URL, publish.twitter.com oembed URL, or bare numeric post ID.' } },
      required: ['url'],
      additionalProperties: false,
    },
  },
];

function clean(value, limit = 26000) {
  return String(value ?? '').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').trim().slice(0, limit);
}


function normalizeReadUrl(url) {
  const trimmed = String(url ?? '').trim();
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return trimmed;
  }
}

function readOffset(value) {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

const QUERY_STOPWORDS = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'it', 'of', 'on', 'or', 'the', 'to', 'with']);

function queryKeywords(query) {
  const words = clean(query, 300).toLowerCase().match(/[a-z0-9][a-z0-9_-]*/g) || [];
  return [...new Set(words)].filter((word) => word.length > 1 && !QUERY_STOPWORDS.has(word));
}

function keywordCount(text, keyword) {
  let count = 0;
  let index = 0;
  const lower = text.toLowerCase();
  while (index >= 0) {
    index = lower.indexOf(keyword, index);
    if (index >= 0) { count++; index += keyword.length || 1; }
  }
  return count;
}

function isHeading(block) {
  return /^\s*#{1,6}\s+/.test(block) || /^\s*[^\n]+\n(?:={3,}|-{3,})\s*$/.test(block);
}

function filterAndRank(text, query) {
  const keywords = queryKeywords(query);
  if (!keywords.length) return text;
  const blocks = String(text ?? '')
    .replace(/\r/g, '')
    .split(/\n\s*\n+|(?=^\s*#{1,6}\s)/m)
    .map((block, index) => ({ block: block.trim(), index }))
    .filter((entry) => entry.block);
  return blocks
    .map((entry) => {
      let score = 0;
      for (const keyword of keywords) score += keywordCount(entry.block, keyword);
      if (score > 0 && isHeading(entry.block)) score += 2;
      return { ...entry, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.block)
    .join('\n\n');
}

function webReadFooter(start, end, total, query) {
  const hasMore = end < total;
  const range = `${start}-${end}`;
  const totalText = total.toLocaleString('en-US');
  const q = query ? `query="${clean(query, 120)}" or ` : 'query="<terms>" or ';
  const more = hasMore ? ` Call web_read with ${q}offset=${end} for more.` : '';
  return `[Showing chars ${range} of ${totalText}.${more}]`;
}

function formatWebRead(record, query, offset) {
  const sourceText = query ? filterAndRank(record.content, query) : record.content;
  const total = sourceText.length;
  const start = Math.min(readOffset(offset), total);
  const chunk = sourceText.slice(start, start + WEB_READ_DEFAULT_CAP);
  const end = start + chunk.length;
  const truncated = end < total;
  const needsFooter = truncated || start > 0;
  const footer = needsFooter ? `\n\n${webReadFooter(start, end, total, query)}` : '';
  return {
    status: 'read',
    url: record.url,
    title: record.title,
    content: chunk + footer,
    totalChars: total,
    offset: start,
    returnedChars: chunk.length,
    truncated,
  };
}

const STOPWORDS = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'it', 'of', 'on', 'or', 'the', 'to', 'with', 'search', 'find', 'latest', 'current', 'newest', 'release', 'released', 'recent', 'official', 'docs', 'documentation', 'official docs', 'hugging', 'face']);

function normText(value) { return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function queryTerms(query) {
  const words = normText(query).match(/[a-z0-9][a-z0-9_-]*/g) || [];
  return [...new Set(words)].filter((w) => w.length > 1 && !STOPWORDS.has(w));
}
function quotedPhrases(query) {
  return [...String(query ?? '').matchAll(/"([^"]+)"/g)].map((m) => normText(m[1])).filter(Boolean);
}
function lazySearchCheck(query, sources) {
  const top = (Array.isArray(sources) ? sources : []).slice(0, 8);
  const phrases = quotedPhrases(query);
  const terms = queryTerms(query);
  const keys = [...new Set([...phrases, ...terms])];
  const hay = top.map((s) => normText(`${s.title || ''} ${s.url || ''} ${s.snippet || s.content || s.text || ''}`));
  const hitCount = top.reduce((n, _s, i) => n + (keys.some((k) => k && hay[i].includes(k)) ? 1 : 0), 0);
  const phraseHitCount = phrases.length ? top.reduce((n, _s, i) => n + (phrases.some((k) => hay[i].includes(k)) ? 1 : 0), 0) : hitCount;
  const zeroHits = keys.length > 0 && hitCount === 0;
  const empty = top.length === 0;
  const trigger = empty || zeroHits;
  return {
    checkedTopN: top.length, keys, phrases, keywordHitCount: hitCount, phraseHitCount,
    pass: !trigger, trigger,
    reason: trigger ? (empty ? 'no_results' : 'zero_keyword_hits') : null,
  };
}
function anySearchReason(e, endpoint) {
  let msg = String((e && e.message) || e || 'unknown error');
  const timeout = (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) || /timeout|aborted/i.test(msg);
  let status = '';
  const m = /HTTP (\d+)/.exec(msg) || /(\d{3})/.exec(msg);
  if (m) status = m[1];
  // Do NOT repeat credential-like strings in errors.
  msg = msg.replace(/(as_sk_|sk-|Bearer\s+|api[_-]?key["':\s=]+|token["':\s=]+|key["':\s=]+)[A-Za-z0-9_\-.]{4,}/gi, '$1[redacted]');
  msg = msg.replace(/as_sk_[A-Za-z0-9_-]{4,}/gi, 'as_sk_[redacted]');
  const label = timeout ? 'timeout' : (status || 'error');
  return 'AnySearch error ' + label + ': ' + clean(msg, 200).replace(/\s+/g, ' ') + ' (' + endpoint + ') - do not retry immediately';
}

function createWebTools(fetchImpl = fetch, dataDir = '') {
  const webReadCache = new Map();
  function cacheGet(key) {
    const hit = webReadCache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) { webReadCache.delete(key); return null; }
    webReadCache.delete(key);
    webReadCache.set(key, hit);
    return hit;
  }
  function cacheSet(key, record) {
    webReadCache.delete(key);
    webReadCache.set(key, { ...record, expiresAt: Date.now() + WEB_READ_CACHE_TTL_MS });
    while (webReadCache.size > WEB_READ_CACHE_MAX_ENTRIES) webReadCache.delete(webReadCache.keys().next().value);
  }
  const escalationLog = [];
  let tavilyDay = new Date().toISOString().slice(0, 10);
  let tavilyCount = 0;
  const tavilyDailyLimit = Math.max(0, Number(process.env.TAVILY_DAILY_LIMIT || 1000) || 1000);
  function tavilyHost() {
    const fromState = (name) => { try { return globalThis.RamoState?.get?.(name) || ''; } catch { return ''; } };
    const stored = (name) => {
      try { return globalThis.localStorage?.getItem?.(name) || ''; } catch { return ''; }
    };
    return {
      variable: (name) => (name === 'Tavily API Key' || name === 'AnySearch API Key') ? (fromState(name) || '') : '',
      _storageGet: (name) => {
        if (name === 'RAMO_TAVILY_API_KEY_V1') return stored(name) || fromState('Tavily API Key') || process.env.RAMO_TAVILY_API_KEY_V1 || process.env.TAVILY_API_KEY || '';
        if (name === 'AI_SEARCH_API_KEY_V1') return stored(name) || fromState('AnySearch API Key') || process.env.RAMO_ANYSEARCH_API_KEY || process.env.ANYSEARCH_API_KEY || '';
        return '';
      },
    };
  }
  function anySearchKey() {
    const envKey = (process.env.RAMO_ANYSEARCH_API_KEY || process.env.ANYSEARCH_API_KEY || '').trim();
    if (envKey) return envKey;
    try {
      const credential = anySearchCredential(tavilyHost());
      if (credential?.key) return credential.key;
    } catch { /* fall through to the local config */ }
    if (dataDir) {
      try {
        const cfg = JSON.parse(fs.readFileSync(path.join(path.dirname(dataDir), 'api-providers.json'), 'utf8'));
        const configured = String(cfg?.search?.anysearchApiKey || cfg?.anysearch?.apiKey || '').trim();
        if (configured) return configured;
      } catch { /* no local config: anonymous */ }
    }
    return '';
  }
  async function tavilyGet(url, options, signal, timeoutMs) {
    const response = await fetchImpl(url, { ...options, signal });
    const text = await response.text();
    if (!response.ok) throw new Error('Tavily HTTP ' + response.status + ' ' + clean(text, 300));
    return text ? JSON.parse(text) : {};
  }
  async function tavilyRedo(query, check, signal) {
    const base = { provider: 'tavily', query, why: check.reason, check, oneRedoPerQueryMax: true };
    if (!tavilyCredential(tavilyHost()).key) {
      const rec = { ...base, triggered: true, tavilyTriggered: false, skipped: 'no Tavily key configured', tavilyResultsCount: 0 };
      escalationLog.push(rec); return { result: null, escalation: rec };
    }
    const day = new Date().toISOString().slice(0, 10);
    if (day !== tavilyDay) { tavilyDay = day; tavilyCount = 0; }
    if (tavilyCount >= tavilyDailyLimit) {
      const rec = { ...base, triggered: true, tavilyTriggered: false, skipped: 'daily Tavily pool spent', dailyUsed: tavilyCount, dailyLimit: tavilyDailyLimit, tavilyResultsCount: 0 };
      escalationLog.push(rec); return { result: null, escalation: rec };
    }
    tavilyCount++;
    const transport = { get: tavilyGet };
    const host = tavilyHost();
    const result = await tavilySearchRequest(transport, host, query, { max_results: 8, time_range: check.timeRange, max_age_hours: check.maxAgeHours }, signal);
    const count = Array.isArray(result?.data?.results) ? result.data.results.length : 0;
    const rec = { ...base, triggered: true, tavilyTriggered: true, dailyUsed: tavilyCount, dailyLimit: tavilyDailyLimit, tavilyResultsCount: count };
    escalationLog.push(rec); return { result, escalation: rec };
  }
  async function request(url, body, timeoutMs) {
    const key = anySearchKey();
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = 'Bearer ' + key;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) throw new Error(clean(result?.message, 500) || `Web provider returned HTTP ${response.status}.`);
    if (result?.code !== undefined && Number(result.code) !== 0) throw new Error(clean(result.message, 500) || 'Web provider failed.');
    return result;
  }
  return {
    declarations: dataDir ? [...WEB_HOST_TOOLS, {
      name: 'research_publish', description: 'Save a completed grounded research report with actual source URLs from web_search/web_read.',
      parameters: { type: 'object', properties: { title: { type: 'string' }, report: { type: 'string' }, status: { type: 'string', enum: ['complete', 'partial'] }, sources: { type: 'array', items: { type: 'string' } } }, required: ['title', 'report', 'status'], additionalProperties: false },
    }] : WEB_HOST_TOOLS,
    searchEscalationLog: escalationLog,
    getSearchEscalationLog() { return escalationLog; },
    async execute(name,args={},task=null){
      const result=await this.perform(name,args,task);
      if(task&&result&&!result.isError){
        task.evidence??={};
        for(const row of result.sources||[])if(row.url)task.evidence[row.url]??='found';
        if(name==='web_read'&&result.url&&result.status!=='empty'){
          task.evidence[result.url]='read';if(args.url)task.evidence[args.url]='read';
        }
      }
      return result;
    },
    async perform(name, args = {},task=null) {
      if (name === 'web_search') {
        const query = clean(args.query, 300);
        const fresh = args.fresh === true;
        if (!query) throw new Error('A search query is required.');
        // non-200 / timeout / empty => isError:true + concise reason; do not burn retries.
        let result = null; let anySearchError = null;
        try { result = await request(SEARCH_ENDPOINT, { query, max_results: 8, format: 'json' }, 30000); }
        catch (e) { anySearchError = e; }
        const codeBad = result?.code !== undefined && Number(result.code) !== 0;
        const anySearchReasonText = anySearchError ? anySearchReason(anySearchError, SEARCH_ENDPOINT) : codeBad ? anySearchReason(new Error(clean(result.message, 500) || `code ${result.code}`), SEARCH_ENDPOINT) : null;
        const rows = Array.isArray(result?.data?.results) ? result.data.results : [];
        const mapSources = (list, provider) => list.slice(0, 8).map((row, index) => ({
          id: `S${index + 1}`, title: clean(row.title, 300), url: clean(row.url, 2000),
          snippet: clean(row.content || row.snippet, 4000), date: clean(row.published_date || row.published_at || row.date, 100),
          provider,
        })).filter((row) => row.title && /^https?:\/\//.test(row.url));
        let check = lazySearchCheck(query, rows);
        if (anySearchReasonText || !rows.length) check = { ...check, trigger: true, pass: false, reason: anySearchReasonText ? 'anysearch_failed_or_empty' : check.reason || 'no_results' };
        if (fresh) check = { ...check, trigger: true, pass: false, reason: check.trigger ? check.reason : 'fresh', timeRange: 'week', maxAgeHours: 24 * 7 };
        let escalation = { checked: true, triggered: false, tavilyTriggered: false, fresh, lazyCheck: check };
        if (check.trigger) {
          try {
            const redo = await tavilyRedo(query, check, undefined);
            escalation = { checked: true, triggered: true, tavilyTriggered: !!redo.escalation.tavilyTriggered, why: check.reason, fresh, lazyCheck: check, ...redo.escalation };
            if (redo.result) {
              const tRows = Array.isArray(redo.result?.data?.results) ? redo.result.data.results : [];
              return { status: 'ok', query, checked_at: new Date().toISOString(), provider: 'tavily', sources: mapSources(tRows, 'tavily'), escalation, staleDataWarning: tRows.length ? undefined : 'Tavily returned no results; AnySearch results may be stale', originalProvider: anySearchReasonText ? 'anysearch_failed_or_empty' : 'anysearch' };
            }
          } catch (e) {
            escalation = { checked: true, triggered: true, tavilyTriggered: true, why: check.reason, lazyCheck: check, tavilyError: clean(e.message, 300), tavilyResultsCount: 0 };
          }
        }
        const staleDataWarning = check.trigger ? 'lazy keyword/freshness check failed and no fresh Tavily results; answer may use stale data' : undefined;
        if (anySearchReasonText || !rows.length) {
          return { isError: true, status: rows.length ? 'error' : 'no_evidence', error: anySearchReasonText || `AnySearch error: empty payload (no results) for query "${clean(query, 120)}" - do not retry immediately`, sources: mapSources(rows, 'anysearch'), query, checked_at: new Date().toISOString(), escalation, staleDataWarning };
        }
        return {
          status: 'ok', query, checked_at: new Date().toISOString(), provider: 'anysearch', sources: mapSources(rows, 'anysearch'), escalation, staleDataWarning,
        };
      }
      if (name === 'web_read') {
        const url = clean(args.url, 2000);
        if (!/^https?:\/\//i.test(url)) throw new Error('A full http(s) URL is required.');
        const key = normalizeReadUrl(url);
        const query = clean(args.query, 300);
        const offset = readOffset(args.offset);
        let record = cacheGet(key);
        const fromCache = !!record;
        if (!record) {
          let result;
          try { result = await request(EXTRACT_ENDPOINT, { url }, 45000); }
          catch (e) { return { isError: true, status: 'error', error: anySearchReason(e, EXTRACT_ENDPOINT), url }; }
          if (result?.code !== undefined && Number(result.code) !== 0) return { isError: true, status: 'error', error: anySearchReason(new Error(clean(result.message, 500) || `code ${result.code}`), EXTRACT_ENDPOINT), url };
          const data = result?.data || {};
          const content = clean(data.content, WEB_READ_FULL_CAP);
          if (!content) return { isError: true, status: 'empty', error: 'AnySearch error: empty payload (no content) - do not retry immediately', url: clean(data.url || url, 2000) };
          record = { url: clean(data.url || url, 2000), title: clean(data.title, 300), content };
          cacheSet(key, record);
          if (record.url !== url) cacheSet(normalizeReadUrl(record.url), record);
        }
        return { ...formatWebRead(record, query, offset), cached: fromCache };
      }
      if (name === 'academic_search') {
        const query = clean(args.query, 300);
        if (!query) throw new Error('An academic search query is required.');
        const url = `https://api.openalex.org/works?search=${encodeURIComponent(query)}&per_page=6&select=id,doi,title,publication_year,authorships,primary_location,abstract_inverted_index,is_retracted`;
        const response = await fetchImpl(url, { signal: AbortSignal.timeout(30000) });
        if (!response.ok) throw new Error(`OpenAlex returned HTTP ${response.status}.`);
        const data = await response.json();
        const rows = Array.isArray(data?.results) ? data.results : [];
        return {
          status: rows.length ? 'ok' : 'no_evidence', query, checked_at: new Date().toISOString(),
          sources: rows.map((row, index) => {
            let abstract = '';
            if (row.abstract_inverted_index) {
              const words = [];
              for (const [word, positions] of Object.entries(row.abstract_inverted_index)) {
                for (const pos of positions) words[pos] = word;
              }
              abstract = words.filter(Boolean).join(' ');
            }
            const authors = (row.authorships || []).slice(0, 12).map(a => a.author?.display_name || '').filter(Boolean);
            return {
              id: `S${index + 1}`, title: clean(row.title, 300), url: row.doi ? `https://doi.org/${row.doi}` : (row.id || ''),
              doi: row.doi || '', openalex_id: row.id || '', authors, year: row.publication_year || null,
              journal: row.primary_location?.source?.display_name || '', is_retracted: !!row.is_retracted,
              snippet: clean(abstract, 3000), evidence_kind: abstract ? 'abstract' : 'metadata_only',
              abstract_available: !!abstract, abstract_characters: abstract.length,
            };
          }),
        };
      }
      if (name === 'x_read') {
        const url = clean(args.url, 2000);
        if (!url) return { status: 'error', error: 'An X/Twitter URL or post ID is required.' };
        try {
          // Async spawn: the old spawnSync blocked the whole gateway event
          // loop for up to 60s on every x_read.
          const { spawn } = require('node:child_process');
          const scriptPath = path.join(__dirname, 'x_read.py');
          const output = await new Promise((resolve, reject) => {
            const child = spawn('python', [scriptPath, url], { windowsHide: true });
            let out = '';
            let settled = false;
            const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
            const timer = setTimeout(() => {
              try { child.kill(); } catch { /* already gone */ }
              finish(reject, new Error('x_read timed out after 60 seconds'));
            }, 60000);
            timer.unref?.();
            child.stdout?.on('data', (chunk) => {
              out += chunk.toString();
              if (out.length > 64 * 1024 * 1024) {
                try { child.kill(); } catch { /* already gone */ }
                finish(reject, new Error('x_read output exceeded the size limit'));
              }
            });
            child.stderr?.on('data', () => {});
            child.on('error', (error) => finish(reject, error));
            child.on('close', () => finish(resolve, out.trim()));
          });
          if (!output) {
            return { status: 'unavailable', error: 'x_read returned no output' };
          }
          const parsed = JSON.parse(output);
          // Normalize response: always return text field with the digest, without dropping identity/media/gap fields.
          if (parsed.status === 'ok' && parsed.text) {
            return { ...parsed, status: 'ok' };
          }
          if (parsed.status === 'unavailable') {
            // Keep clean unavailability while preserving identity/self-report fields.
            return { ...parsed, status: 'unavailable' };
          }
          return { status: 'error', error: parsed.error || 'x_read returned unexpected result' };
        } catch (e) {
          return { status: 'unavailable', error: `x_read failed: ${e.message}` };
        }
      }
      if (name === 'research_publish' && dataDir) {
        const title = clean(args.title, 300), report = clean(args.report, 200000);
        if (!title || !report) throw new Error('A research title and report are required.');
        const file = path.join(dataDir, 'research.json');
        let rows = [];
        try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); } catch(e){if(e.code!=='ENOENT')throw e}
        const record = { id: 'research_'+require('node:crypto').randomUUID(), title, content: report, status: args.status === 'complete' ? 'complete' : 'partial', sources: Array.isArray(args.sources) ? args.sources.map((url) => clean(url, 2000)).filter((url) => /^https?:\/\//.test(url)) : [], checked_at: new Date().toISOString() };
        const evidence=task?.evidence||{};
        if(record.sources.some(url=>!evidence[url]))throw Error('Only cite URLs returned by this assignment.');
        if(record.status==='complete'&&(!record.sources.length||!record.sources.every(url=>evidence[url]==='read')))throw Error('Read each cited page before marking research complete.');
        record.evidence=evidence;record.taskId=task?.id;record.model=task?.model;record.chatId=task?.chatId;
        record.verification='source_identity_only';
        if(task)task.partial=record.status!=='complete';
        rows.unshift(record);
        const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
        try {
          fs.writeFileSync(tmpFile, JSON.stringify(rows, null, 2));
          fs.renameSync(tmpFile, file);
        } finally {
          try { fs.unlinkSync(tmpFile); } catch { /* renamed away */ }
        }
        return { status: 'saved', id: record.id, title, sources: record.sources, verification: record.verification };
      }
      throw new Error(`Unknown web capability: ${name}`);
    },
  };
}

module.exports = { WEB_HOST_TOOLS, createWebTools, SEARCH_ENDPOINT, EXTRACT_ENDPOINT };



