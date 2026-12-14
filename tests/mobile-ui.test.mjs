/**
 * Mobile UI layout (Muse-inspired, Ramo screens only): circular menu chip
 * + centered avatar/name top bar, sectioned drawer with gear/Search-pill/
 * compose bottom bar, five-icon bottom nav over Ramo's existing pages,
 * message bubbles (dark incoming, blue outgoing), and a single-row rounded
 * composer with a blue circular send. No Muse features (Feed/Ideas/Goals/
 * Library), no "Muse" branding, and every existing screen stays reachable:
 * settings via the drawer gear and the composer model chip.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel) => fs.readFileSync(path.join(path.resolve('src'), rel), 'utf8');

test('chat uses a compact identity and keeps PC telemetry out of the transcript', () => {
  const source=read('web/ui/app.tsx');
  assert.ok(source.includes('className="web-chat-title"'));
  assert.ok(!source.includes('RamoMark'));
  assert.ok(source.includes('<ChatWelcome'));
  assert.ok(!source.includes("fetch('/api/gpu')"));
  const details=source.slice(source.indexOf('<details className="web-reply-stats">'),source.indexOf('<details className="web-reply-stats">')+950);
  assert.ok(details.includes('<summary>Details</summary>'));
  assert.ok(details.includes('tokens/s'));
});

test('drawer: sectioned chat list with gear / search pill / compose bottom bar', () => {
  const source = read('web/ui/app.tsx');
  assert.ok(source.includes('web-drawer-section'), 'drawer has a section header');
  assert.ok(source.includes('web-drawer-bottom'), 'drawer bottom bar exists');
  assert.ok(source.includes('web-drawer-gear'), 'settings gear in the drawer bottom bar');
  assert.ok(source.includes('web-drawer-search'), 'search pill in the drawer bottom bar');
  assert.ok(source.includes('web-drawer-compose'), 'new-chat compose button in the drawer bottom bar');
  assert.ok(source.includes("placeholder=\"Search\""), 'search pill keeps the existing chat search');
  assert.ok(source.includes("setPage('settings'); setDrawer(false)"), 'gear still opens the existing Settings screen');
});

test('bottom nav keeps chat destinations and settings reachable', () => {
  const source = read('web/ui/app.tsx');
  assert.ok(source.includes('web-bottom-nav'), 'bottom navigation bar exists');
  for (const page of ['chat', 'browser', 'memory', 'sessions']) {
    assert.ok(source.includes(`['${page}'`), `bottom nav includes existing page ${page}`);
  }
  assert.ok(!source.includes("['research', 'Research'"), 'Research has no navigation entry');
  assert.ok(!source.includes("['core', 'Core'"), 'Core lives inside chat');
  assert.ok(source.includes('<CoreReadout reading={core}'), 'chat header shows the Core readout');
  assert.ok(source.includes("setPage('settings')"), 'settings screen remains reachable');
  for (const museOnly of ['>Feed<', '>Ideas<', '>Goals<', '>Library<', 'Create a space']) {
    assert.ok(!source.includes(museOnly), `no Muse-only element ${museOnly}`);
  }
});

test('chat uses the Ramo palette and a readable reply column', () => {
  const css = read('web/ui/web.css');
  assert.ok(css.includes('.web-message.user {'), 'outgoing bubble rule exists');
  assert.ok(css.includes('color-mix(in srgb, var(--oc-accent) 12%, var(--oc-surface))'));
  assert.ok(css.includes('.web-message.assistant {'), 'incoming bubble rule exists');
  assert.ok(css.includes('background: var(--oc-surface)'), 'incoming bubble is the dark surface grey');
  assert.ok(css.includes('.web-bottom-nav button.active'), 'active bottom-nav icon is highlighted');
  assert.ok(css.includes('.web-drawer-search'), 'search pill styling exists');
});

test('existing composer capabilities survive the restyle (attach, thinking, model, queue, stop)', () => {
  const source = read('web/ui/app.tsx');
  assert.ok(source.includes('aria-label="Attach files"'), 'attach button kept');
  assert.ok(source.includes('Thinking {active?.thinking'), 'thinking toggle kept');
  assert.ok(source.includes('aria-label="Chat settings"'), 'chat settings have one entry point');
  assert.ok(source.includes('web-model-list'), 'model picker lives in settings');
  assert.ok(!source.includes('web-workspace-panel'), 'workspace no longer opens over the transcript');
  assert.ok(source.includes('aria-label="Follow-up mode"'), 'queue/steer select kept');
  assert.ok(source.includes('aria-label="Stop response"'), 'stop button kept');
  assert.ok(source.includes("<Icon name=\"up\" />"), 'send button uses the up-arrow');
});
