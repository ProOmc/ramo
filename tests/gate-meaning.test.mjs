import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFidelity, supersededKeys, countGenuineRepetition, buildLedger, extractAtoms } from '../build/memory.js';

const MEM = `# Memory

Edits you make here are saved, and a deletion is real.

## About you
- the owner C.; Windows 11 laptop.

## Facts
- The DDR5 RAM floor is $140 per pair of 32 GiB sticks.
- The eGPU alert threshold is 22 GiB of VRAM.
- The workstation has 64 GiB of system RAM.

## Preferences
## Commitments
## Projects
## Notes about Muse
`;

const DELTA_PRICE_UPDATE = 'The DDR5 RAM floor fell to $120 per pair in November 2026.';

// ------------------------------------------------------- checkFidelity: MEANING not exact wording

test('reworded-but-correct fact passes (same number/value + claim, paraphrase)', () => {
  const source = MEM;
  const output = MEM
    .replace('- the owner C.; Windows 11 laptop.', '- the owner C., on a Windows 11 laptop.')
    .replace('- The workstation has 64 GiB of system RAM.', '- Workstation: 64 GiB system RAM.')
    .replace('- The eGPU alert threshold is 22 GiB of VRAM.', '- eGPU alert threshold: 22 GiB VRAM.');
  const r = checkFidelity(source, output);
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(r.atomsAbsent.length, 0);
  assert.equal(r.unknownAtoms.length, 0);
});

test('truly-lost fact FAILS (no rewording can save it; safe fallback)', () => {
  const source = MEM;
  const output = MEM.replace('- The workstation has 64 GiB of system RAM.\n', ''); // 64 GiB gone, nothing replaces it
  const r = checkFidelity(source, output);
  assert.equal(r.ok, false);
  assert.ok(r.atomsAbsent.includes('64'), JSON.stringify(r.atomsAbsent));
  assert.match(r.reasons.join(' '), /lost \d+ verbatim fact/);
});

test('value contradicted/not in source FAILS (no invented fact)', () => {
  const source = MEM;
  const output = MEM.replace('$140 per pair', '$999 per pair'); // contradicts + invents $999
  const r = checkFidelity(source, output);
  assert.equal(r.ok, false);
  assert.ok(r.atomsAbsent.includes('$140'), JSON.stringify(r.atomsAbsent));
  assert.ok(r.unknownAtoms.includes('$999'), JSON.stringify(r.unknownAtoms));
});

// ------------------------------------------------------- updated facts

test('explicitly-updated fact passes: old value NOT required; new value present; no contradiction', () => {
  const current = MEM; // has $140
  const daily = DELTA_PRICE_UPDATE; // $140 -> $120
  const source = `${current}\n${daily}`;
  const output = current.replace('- The DDR5 RAM floor is $140 per pair of 32 GiB sticks.', '- The DDR5 RAM floor is $120 per pair of 32 GiB sticks (November 2026).');
  const r = checkFidelity(source, output, buildLedger(current), supersededKeys(current, daily, output));
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.ok(!r.atomsAbsent.includes('$140'), JSON.stringify(r.atomsAbsent)); // $140 not required
  assert.ok(!r.unknownAtoms.includes('$120'), '$120 is from the delta; not unknown');
});

test('supersededKeys: $140 -> $120 supersedes $140; NOT rewording; NOT lost-and-not-updated', () => {
  const current = MEM;
  const outputUpdated = MEM.replace('$140 per pair', '$120 per pair');
  const sup = supersededKeys(current, DELTA_PRICE_UPDATE, outputUpdated);
  assert.ok(sup.includes('$140'), JSON.stringify(sup));
  // no replacement value => not superseded
  const outputLost = MEM.replace('- The DDR5 RAM floor is $140 per pair of 32 GiB sticks.\n', '');
  assert.ok(!supersededKeys(current, '', outputLost).includes('$140'));
  // no update at all => not superseded
  assert.ok(!supersededKeys(current, '', current).includes('$140'));
});

test('updated value + contradiction still FAILS if new value absent / contradicted', () => {
  const current = MEM;
  const daily = DELTA_PRICE_UPDATE;
  const source = `${current}\n${daily}`;
  // model applied update incorrectly to $999, dropping $140 AND $120
  const output = current.replace('- The DDR5 RAM floor is $140 per pair of 32 GiB sticks.', '- The DDR5 RAM floor is $999 per pair.');
  const r = checkFidelity(source, output, buildLedger(current), supersededKeys(current, daily, output));
  assert.equal(r.ok, false);
  assert.ok(r.unknownAtoms.includes('$999'), JSON.stringify(r.unknownAtoms)); // invented value not in source
});

// ------------------------------------------------------- compression repetition

test('prose summary + facts table same number does NOT count as repetition', () => {
  const text = `## Facts summary
- DDR5 RAM floor is one hundred twenty dollars per pair of 32 GiB sticks.

## Facts
- The DDR5 RAM floor is $120 per pair of 32 GiB sticks.`;
  // DDR5 in prose + table; $120 table only; prose spells number out
  const repeated = countGenuineRepetition(text);
  assert.ok(!repeated.some((o) => o.key === 'DDR5'), JSON.stringify(repeated));
});

test('a digit-bearing token in prose AND table across different sections is NOT repetition', () => {
  const body = `## Facts summary
- DDR5 floor one hundred twenty dollars per pair.

## Facts
- The DDR5 RAM floor is $120 per pair.`;
  const repeated = countGenuineRepetition(body);
  assert.equal(repeated.filter((o) => o.key === 'DDR5').length, 0);
});

test('same content printed twice within SAME section/text DOES count as repetition', () => {
  const text = `## Facts
- The DDR5 RAM floor is $120 per pair.
- The DDR5 RAM floor is $120 per pair.`;
  const repeated = countGenuineRepetition(text);
  assert.ok(repeated.length >= 1, JSON.stringify(repeated));
  assert.ok(repeated.some((o) => o.key === '$120') || repeated.some((o) => o.key === 'DDR5'));
});

test('spelled-out numbers are invisible to atoms; not counted as repetition', () => {
  const text = `## Facts summary
- one hundred twenty dollars per pair, sixty-four GiB, forty-one tokens per second.
- one hundred twenty dollars per pair, sixty-four GiB, forty-one tokens per second.`;
  // spelled-out numbers carry no digit => not atoms => not flagged by extractAtoms
  assert.equal(extractAtoms(text).length, 0);
  // but literal duplicated LINES with no digits are not atom-repetition either
  assert.equal(countGenuineRepetition(text).length, 0);
});
