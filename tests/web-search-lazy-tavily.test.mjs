import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createWebTools } = require('../src/web/web-tools.cjs');

function jsonResponse(body, ok = true, status = 200) { return { ok, status, json: async () => body, text: async () => JSON.stringify(body) }; }

test('lazy keyword check triggers one Tavily redo on zero hits', async () => {
  const prevKey = process.env.RAMO_TAVILY_API_KEY_V1; process.env.RAMO_TAVILY_API_KEY_V1 = 'test-key';
  const calls = [];
  const anySearch = { code: 0, data: { results: [{ title: 'Unrelated', url: 'https://example.com/a', content: 'nothing matching' }] } };
  const tavily = { results: [{ title: 'Qwen4-35B-A3B release', url: 'https://huggingface.co/Qwen/Qwen4-35B-A3B', content: 'release', published_date: '2026-12-03' }] };
  const fetchImpl = async (url, opts) => {
    calls.push(String(url));
    if (String(url).includes('api.anysearch.com')) return jsonResponse(anySearch);
    if (String(url).includes('api.tavily.com')) return jsonResponse(tavily);
    throw new Error('unexpected ' + url);
  };
  const tools = createWebTools(fetchImpl);
  const r = await tools.execute('web_search', { query: '"Qwen4-35B-A3B" Hugging Face release' });
  assert.equal(r.status, 'ok');
  assert.equal(r.provider, 'tavily');
  assert.equal(r.escalation.tavilyTriggered, true);
  assert.equal(r.escalation.tavilyResultsCount, 1);
  assert.equal(calls.filter((u) => u.includes('api.tavily.com')).length, 1, 'one Tavily redo max');
  assert.equal(tools.getSearchEscalationLog().length, 1);
  if (prevKey === undefined) delete process.env.RAMO_TAVILY_API_KEY_V1; else process.env.RAMO_TAVILY_API_KEY_V1 = prevKey;
});

test('lazy check passes keyword hits and does not call Tavily', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return jsonResponse({ code: 0, data: { results: [{ title: 'Rust language', url: 'https://www.rust-lang.org', content: 'Rust systems programming', published_date: '' }] } });
  };
  const tools = createWebTools(fetchImpl);
  const r = await tools.execute('web_search', { query: 'Rust language' });
  assert.equal(r.status, 'ok');
  assert.equal(r.provider, 'anysearch');
  assert.equal(r.escalation.triggered, false);
  assert.equal(calls.filter((u) => u.includes('api.tavily.com')).length, 0);
});

test('old keyword hits do NOT trigger Tavily; no date-based trigger', async () => {
  const prevKey = process.env.RAMO_TAVILY_API_KEY_V1; process.env.RAMO_TAVILY_API_KEY_V1 = 'test-key';
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return jsonResponse({ code: 0, data: { results: [{ title: 'Qwen4-35B-A3B', url: 'https://example.com/old', content: 'Qwen4-35B-A3B', date: '2020-01-01' }] } });
  };
  const tools = createWebTools(fetchImpl);
  const r = await tools.execute('web_search', { query: 'Qwen4-35B-A3B latest release' });
  assert.equal(r.escalation.triggered, false);
  assert.equal(calls.filter((u) => u.includes('api.tavily.com')).length, 0);
  assert.equal(r.escalation.lazyCheck.keywordHitCount > 0, true);
  if (prevKey === undefined) delete process.env.RAMO_TAVILY_API_KEY_V1; else process.env.RAMO_TAVILY_API_KEY_V1 = prevKey;
});

test('fresh=true calls Tavily with date filter; fresh=false does not', async () => {
  const prevKey = process.env.RAMO_TAVILY_API_KEY_V1; process.env.RAMO_TAVILY_API_KEY_V1 = 'test-key';
  const tavilyBodies = [];
  const fetchImpl = async (url, opts) => {
    if (String(url).includes('api.anysearch.com')) return jsonResponse({ code: 0, data: { results: [{ title: 'Rust', url: 'https://www.rust-lang.org', content: 'Rust' }] } });
    if (String(url).includes('api.tavily.com')) { tavilyBodies.push(JSON.parse(opts.body)); return jsonResponse({ results: [{ title: 'Rust', url: 'https://www.rust-lang.org', content: 'Rust' }] }); }
    return jsonResponse({});
  };
  const tools = createWebTools(fetchImpl);
  await tools.execute('web_search', { query: 'Rust language', fresh: true });
  assert.equal(tavilyBodies.length, 1);
  assert.equal(tavilyBodies[0].time_range, 'week');
  assert.equal(tavilyBodies[0].max_age_hours, 24 * 7);
  assert.equal(tavilyBodies[0].search_depth, 'advanced');
  assert.equal(tavilyBodies[0].auto_parameters, false);
  tavilyBodies.length = 0;
  await tools.execute('web_search', { query: 'Rust language', fresh: false });
  assert.equal(tavilyBodies.length, 0);
  if (prevKey === undefined) delete process.env.RAMO_TAVILY_API_KEY_V1; else process.env.RAMO_TAVILY_API_KEY_V1 = prevKey;
});

test('old-info query with fresh=false does not call Tavily', async () => {
  const calls = [];
  const fetchImpl = async (url) => { calls.push(String(url)); return jsonResponse({ code: 0, data: { results: [{ title: 'World War II', url: 'https://example.com/ww2', content: 'World War II', date: '1945-05-08' }] } }); };
  const tools = createWebTools(fetchImpl);
  const r = await tools.execute('web_search', { query: 'World War II', fresh: false });
  assert.equal(r.escalation.triggered, false);
  assert.equal(calls.filter((u) => u.includes('api.tavily.com')).length, 0);
});

test('no Tavily key degrades with stale-data warning instead of failing', async () => {
  const prev = process.env.RAMO_TAVILY_API_KEY_V1; delete process.env.RAMO_TAVILY_API_KEY_V1; delete process.env.TAVILY_API_KEY;
  const calls = [];
  const fetchImpl = async (url) => { calls.push(String(url)); return jsonResponse({ code: 0, data: { results: [{ title: 'Nope', url: 'https://example.com', content: 'nope' }] } }); };
  const tools = createWebTools(fetchImpl);
  const r = await tools.execute('web_search', { query: 'Qwen4-35B-A3B' });
  assert.equal(r.escalation.triggered, true);
  assert.equal(r.escalation.tavilyTriggered, false);
  assert.equal(calls.filter((u) => u.includes('api.tavily.com')).length, 0);
  assert.ok(r.staleDataWarning);
  if (prev !== undefined) process.env.RAMO_TAVILY_API_KEY_V1 = prev;
});

