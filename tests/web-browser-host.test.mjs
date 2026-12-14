import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { createWebBrowserHost } = require('../src/web/browser-host.cjs');

test('peekPage reports closed without launching a browser', () => {
  const profileDir = path.join(os.tmpdir(), `ramo-peek-test-${process.pid}-${Date.now()}`);
  const host = createWebBrowserHost({ profileDir });
  assert.equal(host.peekPage(), null, 'no page before any explicit launch');
  assert.equal(host.state().url, '', 'state stays offline');
  assert.equal(fs.existsSync(profileDir), false, 'peeking created no profile / launched nothing');
});

test('the browser stream frame loop peeks instead of launching', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const server = fs.readFileSync(path.join(root, 'src/web/server.cjs'), 'utf8');
  const start = server.indexOf('async function getBrowserSession');
  const end = server.indexOf('async function handleBrowserCommand', start);
  assert.ok(start > 0 && end > start, 'browser session handler found');
  const frameLoop = server.slice(start, end);
  assert.match(frameLoop, /peekPage\(\)/, 'frame loop peeks at the page');
  assert.doesNotMatch(frameLoop, /await webBrowserHost\.ensurePage\(\)/, 'streaming never launches Chrome');
});
