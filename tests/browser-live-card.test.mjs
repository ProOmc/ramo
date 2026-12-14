import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const css = fs.readFileSync(path.join(root, 'src/ui/browser/browser-live-card.css'), 'utf8');
const host = fs.readFileSync(path.join(root, 'src/runtime/browser-host.cjs'), 'utf8');

test('the chat browser card uses project tokens instead of the old blue theme', () => {
  for (const token of ['--oc-rule', '--oc-paper', '--oc-surface', '--oc-text', '--oc-muted']) assert.match(css, new RegExp(token.replace('-', '\\-')));
  for (const blue of ['147,197,253', '30,41,59', '15,23,42', '96,165,250', '93,c5,fd']) assert.doesNotMatch(css, new RegExp(blue.replaceAll(',', '\\s*,\\s*')));
});

test('the inline card shows the whole page without a cropped cover or reversed URL', () => {
  assert.match(css, /width:100%/);
  assert.match(css, /object-fit:contain/);
  assert.doesNotMatch(css, /object-fit:cover/);
  assert.doesNotMatch(css, /direction:rtl/);
  assert.match(css, /max-width:min\(760px,100%\)/);
});

test('showPane never loads the default page during an in-flight navigation', () => {
  assert.match(host, /if\s*\(\s*(?:!options\.skipDefaultLoad\s*&&\s*)?!defaultLoaded\s*&&\s*!contents\.isLoading\(\)\s*&&\s*\(\s*!contents\.getURL\(\)\s*\|\|\s*contents\.getURL\(\)\s*===\s*'about:blank'\s*\)/);
});
