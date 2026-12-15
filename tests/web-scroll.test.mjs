import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = fs.readFileSync(path.join(root, 'src/web/ui/app.tsx'), 'utf8').replace(/\r\n/g, '\n');
const css = fs.readFileSync(path.join(root, 'src/web/ui/web.css'), 'utf8');

test('web transcript pinning is instant, not a per-token smooth animation', () => {
  const rule = css.match(/\.web-transcript \{[^}]*\}/)?.[0] || '';
  assert.doesNotMatch(rule, /scroll-behavior:\s*smooth/, 'smooth scrolling makes every streamed token restart a yank to the bottom');
});

test('web transcript releases the stick on upward gestures, not only scroll events', () => {
  assert.match(app, /interactingRef/, 'touch interaction is tracked');
  assert.match(app, /addEventListener\('wheel'/, 'wheel-up releases the stick');
  assert.match(app, /addEventListener\('touchmove'/, 'finger-down (reading up) releases the stick');
});

test('web transcript re-measures distance before pinning instead of trusting a stale stick flag', () => {
  const pin = app.slice(app.indexOf("useEffect(() => {\n    const node = scrollRef.current;\n    if (!node) return;\n    // Never trust a stale stick flag"));
  assert.ok(pin.length > 0, 'pin effect found');
  assert.match(pin.slice(0, 900), /if \(distance > 24\) \{ stickRef\.current = false; return; \}/);
  assert.match(pin.slice(0, 900), /!interactingRef\.current/);
});
