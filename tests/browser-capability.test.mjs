import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { createBrowserCapabilities, browserOperationNames } from '../build/browser-capabilities.js';
const require = createRequire(import.meta.url);
const browserHost = require('../src/runtime/browser-host.cjs');

/** A gateway stand-in that records the typed operation and returns a result. */
function startGateway() {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw || '{}') });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: 'https://example.test/', text: 'page text' }));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })));
}

test('the host permits local artifacts, refuses unsafe schemes and exposes no eval operation', () => {
  assert.deepEqual(browserHost.TOOLS, ['navigate', 'snapshot', 'click', 'type', 'read', 'screenshot', 'wait', 'links', 'scroll']);
  assert.equal(browserHost.TOOLS.includes('eval'), false);
  assert.equal(browserHost.safeUrl('https://example.test/a'), 'https://example.test/a');
  assert.equal(browserHost.safeUrl('file:///C:/built/app.html'), 'file:///C:/built/app.html');
  for (const value of ['javascript:alert(1)', 'data:text/html,x', 'about:blank', 'not a url']) {
    assert.throws(() => browserHost.safeUrl(value), /http\(s\)|http, https and file/, value);
  }
});

test('the host denies popups, external opens, notifications, display capture and media', () => {
  assert.deepEqual([...browserHost.DENIED_PERMISSIONS].sort(),
    ['display-capture', 'media', 'notifications', 'openExternal'].sort());
});

test('the AX snapshot mints bracket refs and keeps name-less controls', () => {
  const tree = { nodes: [
    { role: { value: 'button' }, name: { value: 'Settings' }, backendDOMNodeId: 42, nodeId: '99' },
    { role: { value: 'button' }, name: { value: '' }, backendDOMNodeId: 43, nodeId: '100' },
    { role: { value: 'generic' }, name: { value: 'x' }, backendDOMNodeId: 44 },
    { role: { value: 'heading' }, name: { value: 'Feed' }, backendDOMNodeId: 45, properties: [{ name: 'level', value: { value: 2 } }] },
    { role: { value: 'button' }, name: { value: 'Delete' }, backendDOMNodeId: 46, properties: [{ name: 'disabled', value: { value: true } }] },
  ] };
  const snap = browserHost.buildAxSnapshot(tree);
  assert.match(snap.outline, /button: Settings \[e1\]/);
  assert.match(snap.outline, /button: \(no name\) \[e2\]/);
  assert.match(snap.outline, /heading: Feed \[e3\]/);
  assert.match(snap.outline, /button: Delete \[e4\] \(disabled\)/);
  const withItem = browserHost.buildAxSnapshot({ nodes: [
    { nodeId: 'li1', role: { value: 'listitem' }, name: { value: '' }, childIds: ['t1', 't2'] },
    { nodeId: 't1', role: { value: 'StaticText' }, name: { value: 'Ranked item headline text' } },
    { nodeId: 't2', role: { value: 'StaticText' }, name: { value: 'confirmed' } },
  ] });
  assert.match(withItem.outline, /listitem: Ranked item headline text confirmed/, 'nameless listitems surface their text instead of vanishing');
  assert.equal(browserHost.normalizeNavigateUrl('example.com'), 'https://example.com');
  assert.equal(browserHost.normalizeNavigateUrl('https://x.com/home'), 'https://x.com/home');
  assert.equal(browserHost.normalizeNavigateUrl('localhost:3000/app'), 'https://localhost:3000/app');
  assert.equal(browserHost.normalizeNavigateUrl('ftp://files.example.com'), 'ftp://files.example.com', 'schemed URLs pass through for safeUrl to judge');
  assert.equal(browserHost.normalizeNavigateUrl('about:blank'), 'about:blank');
  assert.equal(snap.refs.get('e1'), 42, 'refs resolve through backendDOMNodeId, not the AX string id');
  assert.equal(snap.refs.get('Settings'), 42, 'name alias still works for name-based callers');
});

test('snapshot refs resolve through backendDOMNodeId, never the string AX nodeId', () => {
  // Live X detail page (Dec 10): AX nodeId is the string "47071" in the AX
  // id space; DOM commands reject it and find no node under it. The backend
  // id in the backendNodeId parameter is what actually clicks.
  const axNode = { nodeId: '47071', backendDOMNodeId: 47071, role: { value: 'button' }, name: { value: '115 Likes. Like' } };
  assert.equal(browserHost.backendIdForAxNode(axNode), 47071);
  assert.equal(browserHost.backendIdForAxNode({ nodeId: '42' }), 42, 'numeric-string AX ids still coerce as a fallback');
  assert.equal(browserHost.backendIdForAxNode({ nodeId: 'root' }), null);
  assert.deepEqual(browserHost.refTargetParams(47071), { backendNodeId: 47071 });
  assert.deepEqual(browserHost.refTargetParams('47071'), { backendNodeId: 47071 });
  assert.equal(browserHost.refTargetParams('#like-btn'), null, 'CSS selectors keep the querySelector path');
});

test('the browser exposes exactly seven typed operations and no eval', () => {
  assert.deepEqual(browserOperationNames(), [
    'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type',
    'browser_read', 'browser_screenshot', 'browser_wait',
  ]);
  const caps = createBrowserCapabilities({ baseUrl: 'http://127.0.0.1:1/v1', token: 't' });
  assert.equal(caps.length, 7);
  assert.equal(caps.some(c => /eval|javascript|execute_script/.test(c.name)), false);
  for (const cap of caps) {
    assert.equal(cap.parameters.type, 'object');
    assert.equal(cap.parameters.additionalProperties, false);
  }
});

test('the host sanitizer strips hidden, script, comments and markup locally', () => {
  const units = [
    { kind: 'text', text: '  Hello   <b>world</b> <!-- hidden --> ', domPath: 'body > p' },
    { kind: 'text', text: 'secret', hidden: true, domPath: 'body > div' },
    { kind: 'text', text: 'script alert(1)', domPath: 'body > script' },
    { kind: 'control', text: 'Search', domPath: 'body > button', selector: '#search' },
    { kind: 'bad', text: 'nope', domPath: 'body' },
  ];
  const clean = browserHost.sanitizeUnits(units);
  assert.deepEqual(clean.map(u => u.text), ['Hello world', 'Search']);
  assert.equal(clean[0].domPath, 'body > p');
});

test('reader schemas declare task and expose no arbitrary code', () => {
  const caps = createBrowserCapabilities({ baseUrl: 'http://127.0.0.1:1/v1', token: 't' });
  for (const name of ['browser_read', 'browser_snapshot']) {
    const params = caps.find(c => c.name === name).parameters;
    assert.equal(params.properties.task.type, 'string');
    assert.equal(params.properties.maxUnits.type, 'integer');
    assert.equal(params.additionalProperties, false);
    assert.equal(JSON.stringify(params).includes('eval'), false);
  }
});

test('read operations are read-only, writes are not, and each declares strict arguments', () => {
  const caps = createBrowserCapabilities({ baseUrl: 'http://127.0.0.1:1/v1', token: 't' });
  const byName = new Map(caps.map(c => [c.name, c]));
  for (const name of ['browser_snapshot', 'browser_read', 'browser_screenshot', 'browser_wait']) {
    assert.equal(byName.get(name).readOnly, true, name);
  }
  for (const name of ['browser_navigate', 'browser_click', 'browser_type']) {
    assert.notEqual(byName.get(name).readOnly, true, name);
  }
  assert.deepEqual(byName.get('browser_navigate').parameters.required, ['url']);
  assert.deepEqual(byName.get('browser_type').parameters.required, ['ref', 'text']);
});

test('the reader capabilities use the /reader route and never expose raw DOM', async () => {
  const { server, seen, port } = await startGateway();
  try {
    const caps = createBrowserCapabilities({ baseUrl: `http://127.0.0.1:${port}/v1`, token: 'secret' });
    const snap = caps.find(c => c.name === 'browser_snapshot');
    const result = await snap.execute('call-1', { task: 'find weather', maxUnits: 5 });
    assert.equal(result.isError, undefined);
    assert.equal(result.details.kind, 'untrusted-reader-result');
    assert.equal(result.details.untrusted === undefined, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, '/reader');
    assert.equal(seen[0].auth, 'Bearer secret');
    assert.deepEqual(seen[0].body, { mode: 'controls', args: { mode: 'controls', task: 'find weather', maxUnits: 5 } });
    assert.equal(JSON.stringify(result).includes('page text'), false);
    assert.equal(JSON.stringify(result).includes('<script'), false);
  } finally {
    server.close();
  }
});

test('a failed gateway call is reported as an error the model can see', async () => {
  const server = http.createServer((_req, res) => { res.writeHead(502); res.end('bad gateway'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const cap = createBrowserCapabilities({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, token: 't' })
      .find(c => c.name === 'browser_read');
    const result = await cap.execute('call-2', {});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /browser_read failed/);
  } finally {
    server.close();
  }
});
