import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createWebTools, EXTRACT_ENDPOINT } = require('../src/web/web-tools.cjs');

function toolsFor(content, calls = []) {
  return createWebTools(async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return { ok: true, json: async () => ({ data: { url: 'https://example.com/page', title: 'Example', content } }) };
  });
}

test('web_read caps default output at 10000 chars and appends truncation footer', async () => {
  const tools = toolsFor('x'.repeat(12000));
  const read = await tools.execute('web_read', { url: 'https://example.com/page' });
  const body = read.content.split('\n\n[Showing chars')[0];
  assert.equal(body.length, 10000);
  assert.equal(read.totalChars, 12000);
  assert.equal(read.returnedChars, 10000);
  assert.equal(read.truncated, true);
  assert.match(read.content, /\[Showing chars 0-10000 of 12,000\. Call web_read with query="<terms>" or offset=10000 for more\.\]/);
  assert.equal(read.isError, undefined);
});

test('web_read query filters and ranks paragraphs and headings matching keywords', async () => {
  const content = [
    '# Intro',
    'Irrelevant paragraph about packaging.',
    '',
    '# Decode speed',
    'Qwen4 decode speed is measured. Qwen4 decode notes follow.',
    '',
    '# Memory',
    'VRAM and RAM notes without the query keyword.',
    '',
    'Qwen4 decode can differ on other hardware.',
  ].join('\n');
  const tools = toolsFor(content);
  const read = await tools.execute('web_read', { url: 'https://example.com/page', query: 'Qwen4 decode' });
  assert.match(read.content, /# Decode speed/);
  assert.match(read.content, /Qwen4 decode speed/);
  assert.doesNotMatch(read.content, /Irrelevant paragraph/);
  assert.doesNotMatch(read.content, /VRAM and RAM notes/);
  assert.equal(read.isError, undefined);
});

test('web_read offset paginates cached full text without another provider call', async () => {
  const calls = [];
  const tools = toolsFor('x'.repeat(10500), calls);
  const first = await tools.execute('web_read', { url: 'https://example.com/page#frag' });
  const second = await tools.execute('web_read', { url: 'https://example.com/page', offset: 10000 });
  assert.equal(first.returnedChars, 10000);
  assert.equal(second.offset, 10000);
  assert.equal(second.returnedChars, 500);
  assert.equal(second.truncated, false);
  assert.match(second.content, /\[Showing chars 10000-10500 of 10,500\./);
  assert.equal(calls.length, 1, 'cached URL read should not call AnySearch again');
  assert.equal(calls[0].url, EXTRACT_ENDPOINT);
});

test('web_read schema exposes optional query and offset', async () => {
  const tools = toolsFor('text');
  const tool = tools.declarations.find((t) => t.name === 'web_read');
  assert.equal(tool.parameters.properties.query.type, 'string');
  assert.equal(tool.parameters.properties.offset.type, 'integer');
  assert.equal(tool.parameters.required.includes('query'), false);
  assert.equal(tool.parameters.required.includes('offset'), false);
});
