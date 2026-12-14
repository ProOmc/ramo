import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildReport, selectReportItems, assembleComposedReport, isStaleItem, classifyItem } = require('../src/feed/report.cjs');

let seq = 0;
const item = (over = {}) => {
  const n = ++seq;
  return {
    post_id: String(1000 + n),
    url: `https://x.com/a/status/${1000 + n}`,
    date: '2026-12-12',
    claim: `Claim number ${n} about something specific`,
    verdict: 'confirmed',
    source_url: `https://example.com/source-${n}`,
    application: 'Useful for the owner',
    importance: 50,
    action: 'try',
    topic: 'topic',
    ...over,
  };
};
const ids = (items) => items.map((i) => i.post_id);

test('selection caps same-family at 2 and reserves different-model + wildcard slots', () => {
  const q = (n, imp) => item({ claim: `Qwen${n} local quantized model release beats bar ${n}`, category: 'local-ai', model_family: 'qwen', importance: imp });
  const items = [
    q(1, 95), q(2, 94), q(3, 93), q(4, 92),
    item({ claim: 'DeepSeek frontier model release beats GPT benchmarks', category: 'ai-models', model_family: 'deepseek', importance: 60 }),
    item({ claim: 'Best sourdough baking recipe for weekend bread at home', category: 'baking', model_family: 'other', importance: 55 }),
  ];
  const chosen = selectReportItems(items, { today: '2026-12-12' });
  assert.equal(chosen.length, 4);
  assert.equal(chosen.filter((i) => i.model_family === 'qwen').length, 2, 'same-family cap');
  assert.ok(chosen.some((i) => i.model_family === 'deepseek'), 'different-model reserved');
  assert.ok(chosen.some((i) => i.category === 'baking'), 'wildcard reserved');
});

test('selection caps local-AI at 3 across different families', () => {
  const locals = ['qwen', 'llama', 'mistral', 'gemma', 'phi'].map((family, i) =>
    item({ claim: `${family} local quantized model ${i} runs on laptop`, category: 'local-ai', model_family: family, importance: 90 - i * 5 }));
  const hardware = item({ claim: 'New eGPU enclosure for laptop graphics', category: 'hardware', model_family: 'other', importance: 40 });
  const chosen = selectReportItems([...locals, hardware], { today: '2026-12-12' });
  assert.equal(chosen.filter((i) => i.category === 'local-ai').length, 3);
  assert.ok(chosen.some((i) => i.category === 'hardware'));
});

test('fallback fills with best remaining when no wildcard/different-model qualifies', () => {
  const items = [95, 94, 93, 92, 91].map((imp, i) =>
    item({ claim: `Qwen local model variant ${i} quantized release`, category: 'local-ai', model_family: 'qwen', importance: imp }));
  const chosen = selectReportItems(items, { today: '2026-12-12' });
  assert.equal(chosen.length, 5, 'report still fills to five from the best remaining, no weak filler beyond the pool');
});

test('already-reported story is demoted below fresh items, and fills only when fresh runs out', () => {
  const reported = [{ post_id: '999', date: '2026-12-05', category: 'local-ai', model_family: 'qwen', claim: 'ISTA GSQ-RCO chip shipping date and pricing announced for laptop module' }];
  const staleItem = item({ claim: 'ISTA GSQ-RCO chip shipping date pricing announced laptop module details', category: 'local-ai', model_family: 'qwen', importance: 99, date: '2026-12-08' });
  const fresh = [90, 89, 88, 87, 86].map((imp, i) =>
    item({ claim: `Fresh distinct story ${i} about hardware gadget ${i}`, category: 'hardware', model_family: 'other', importance: imp }));
  assert.equal(isStaleItem(classifyItem(staleItem), reported, '2026-12-12'), true);
  const chosen = selectReportItems([staleItem, ...fresh], { reported, today: '2026-12-12' });
  assert.ok(!ids(chosen).includes(staleItem.post_id), 'stale demoted when five fresh items exist');
  const chosen2 = selectReportItems([staleItem, fresh[0], fresh[1]], { reported, today: '2026-12-12' });
  assert.ok(ids(chosen2).includes(staleItem.post_id), 'stale fills only when fresh pool is short');
});

test('genuinely new development after a week is not stale', () => {
  const reported = [{ post_id: '999', date: '2026-12-01', category: 'local-ai', model_family: 'qwen', claim: 'ISTA GSQ-RCO chip shipping date and pricing announced for laptop module' }];
  const updated = item({ claim: 'ISTA GSQ-RCO chip now released shipping date pricing announced laptop module', category: 'local-ai', model_family: 'qwen', date: '2026-12-12' });
  assert.equal(isStaleItem(classifyItem(updated), reported, '2026-12-12'), false);
});

test('report header carries the short reaction hint', () => {
  const messages = buildReport([item({ claim: 'Qwen local model release quantized', category: 'local-ai', model_family: 'qwen' })], { date: '2026-12-12' });
  assert.match(messages[0], /React 👍 relevant · 👎 not relevant/);
  assert.equal(messages.length, 2);
});

test('composed selections violating diversity caps are rejected to the template fallback', () => {
  const q = (n, imp) => item({ claim: `Qwen${n} local quantized model release beats bar ${n}`, category: 'local-ai', model_family: 'qwen', importance: imp });
  const candidates = [
    q(1, 95), q(2, 94), q(3, 93),
    item({ claim: 'DeepSeek frontier model release beats GPT benchmarks', category: 'ai-models', model_family: 'deepseek', importance: 60 }),
  ];
  const messageFor = (it) => `**${it.claim}** - confirmed\nWhy it matters for you: ${it.application}\nSource: ${it.source_url} Post: ${it.url}\nAction: ${it.action}`;
  const violating = assembleComposedReport(
    [candidates[0], candidates[1], candidates[2]].map((it) => ({ post_id: it.post_id, message: messageFor(it) })),
    candidates, { date: '2026-12-12' },
  );
  assert.equal(violating, null, 'three same-family picks rejected');
  const compliant = assembleComposedReport(
    [candidates[0], candidates[1], candidates[3]].map((it) => ({ post_id: it.post_id, message: messageFor(it) })),
    candidates, { date: '2026-12-12' },
  );
  assert.ok(compliant, 'two qwen + deepseek accepted');
  assert.match(compliant[0], /React 👍/);
});
