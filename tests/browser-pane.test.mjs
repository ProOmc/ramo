import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BROWSER_PANE_ID, BROWSER_VIEWPORT_ID, DEFAULT_BROWSER_URL, clampBounds, canAgentTool,
  normalizeBrowserAddress, normalizeState, statusFrom, controlLabel, PREVIEW_REFRESH_MS, isBrowserTool, browserCardVisible,
  paneVisibleRect, visibleBounds,
} from '../build/browser-pane-wire.js';

test('the pane keeps stable ids and a bounded preview refresh', () => {
  assert.equal(BROWSER_PANE_ID, 'ramo-browser-pane-v1');
  assert.equal(BROWSER_VIEWPORT_ID, 'ramo-browser-viewport-v1');
  assert.equal(DEFAULT_BROWSER_URL, 'https://www.google.com');
  assert.ok(PREVIEW_REFRESH_MS >= 1000);
});

test('pane bounds stay inside the display and never collapse', () => {
  const clamped = clampBounds({ x: 1800, y: 900, width: 900, height: 700 }, { width: 1920, height: 1080 });
  assert.equal(clamped.x, 1020);
  assert.equal(clamped.y, 380);
  assert.equal(clamped.width, 900);
  assert.equal(clamped.height, 700);
  const tiny = clampBounds({ x: -10, y: -10, width: 0, height: 0 }, { width: 800, height: 600 });
  assert.deepEqual(tiny, { x: 0, y: 0, width: 320, height: 240 });
});

test('taking control pauses agent actions but not read-only observation', () => {
  for (const tool of ['navigate', 'click', 'type']) assert.equal(canAgentTool(tool, 'user'), false, tool);
  for (const tool of ['snapshot', 'read', 'screenshot', 'wait']) assert.equal(canAgentTool(tool, 'user'), true, tool);
  for (const tool of ['navigate', 'click', 'type', 'snapshot']) assert.equal(canAgentTool(tool, 'agent'), true, tool);
});

test('state normalisation exposes url, loading and control mode with a live status', () => {
  const state = normalizeState({ url: 'https://example.test/a', title: 'Example', loading: true, visible: true, controlMode: 'user', lastTool: 'navigate' });
  assert.equal(state.url, 'https://example.test/a');
  assert.equal(state.title, 'Example');
  assert.equal(state.loading, true);
  assert.equal(state.visible, true);
  assert.equal(state.controlMode, 'user');
  assert.equal(state.status, 'Opening page...');
  assert.equal(controlLabel('user'), 'You control the browser');
  assert.equal(controlLabel('agent'), 'Ramo controls the browser');
});

test('browser tools are recognised for the live chat card', () => {
  for (const tool of ['browser_navigate', 'browser_click', 'browser_read', 'browser_screenshot', 'navigate', 'click', 'snapshot', 'read']) assert.equal(isBrowserTool(tool), true, tool);
  for (const tool of ['write', 'read_file', 'shell', '', undefined]) assert.equal(isBrowserTool(tool), false, String(tool));
});

test('an unknown tool still yields a bounded status line', () => {
  assert.equal(statusFrom('', false), 'Watching the page');
  assert.equal(statusFrom('read', false), 'Reading page...');
  assert.equal(statusFrom('unknown-tool', false), 'Watching the page');
});

test('the address bar accepts hostnames and http(s), never script URLs', () => {
  assert.equal(normalizeBrowserAddress('example.com'), 'https://example.com/');
  assert.equal(normalizeBrowserAddress('http://localhost:8080/a'), 'http://localhost:8080/a');
  assert.throws(() => normalizeBrowserAddress('javascript:alert(1)'), /http:\/\/ or https:\/\//);
  assert.throws(() => normalizeBrowserAddress('not a url'), /web address/);
});

test('the inline browser card is scoped to the chat that drove the browser', () => {
  const owner = 'chat-a';
  assert.equal(browserCardVisible({ browserLive: true, browserChatId: owner, activeChatId: owner, lastTool: 'navigate' }), true);
  // Switching to another chat (or a new one) hides it, even while the browser is live.
  assert.equal(browserCardVisible({ browserLive: true, browserChatId: owner, activeChatId: 'chat-b', lastTool: 'navigate' }), false);
  // Coming back to the owning chat shows it again.
  assert.equal(browserCardVisible({ browserLive: true, browserChatId: owner, activeChatId: owner }), true);
  // A browser tool reported by the host shows it in the owning chat without the flag.
  assert.equal(browserCardVisible({ browserLive: false, browserChatId: owner, activeChatId: owner, lastTool: 'screenshot' }), true);
  // No known owner (e.g. after a restart): never leak into a chat.
  assert.equal(browserCardVisible({ browserLive: false, browserChatId: null, activeChatId: owner, lastTool: 'read' }), false);
  assert.equal(browserCardVisible({ browserLive: true, browserChatId: null, activeChatId: owner }), false);
});

test('visible bounds intersect every clip, including the window', () => {
  assert.deepEqual(
    visibleBounds({ left: -50, top: -50, right: 150, bottom: 150 }, [{ left: 0, top: 0, right: 100, bottom: 100 }]),
    { x: 0, y: 0, width: 100, height: 100 },
  );
  assert.equal(visibleBounds({ left: 200, top: 0, right: 300, bottom: 100 }, [{ left: 0, top: 0, right: 100, bottom: 100 }]), null);
  assert.deepEqual(visibleBounds({ left: 10, top: 20, right: 60, bottom: 70 }), { x: 10, y: 20, width: 50, height: 50 }, 'no clips means the rect itself');
});

test('a pane scrolled above the viewport fully goes off-screen instead of pinning its top', () => {
  // The regression: the card's top edge is above the chat viewport. The old
  // code clamped y to the clip's top and kept showing the page's top part.
  const clip = { left: 0, top: 100, right: 1000, bottom: 800 };
  assert.equal(paneVisibleRect({ left: 10, top: 40, right: 500, bottom: 300 }, [clip]), null);
  // Fully inside: the exact rect.
  assert.deepEqual(paneVisibleRect({ left: 10, top: 120, right: 500, bottom: 300 }, [clip]), { x: 10, y: 120, width: 490, height: 180 });
  // Only the bottom is clipped: keep the visible part.
  assert.deepEqual(paneVisibleRect({ left: 10, top: 700, right: 500, bottom: 900 }, [clip]), { x: 10, y: 700, width: 490, height: 100 });
  // Fully below or too small to be usable: hide.
  assert.equal(paneVisibleRect({ left: 10, top: 850, right: 500, bottom: 900 }, [clip]), null);
  assert.equal(paneVisibleRect({ left: 10, top: 120, right: 500, bottom: 170 }, [clip]), null);
});
