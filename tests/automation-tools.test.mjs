import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createAutomation, listAutomations, deleteAutomation, loadConfig } = require('../src/runtime/automations.cjs');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-automation-tools-'));
}

test('agent-created one-shot reminder defaults to Discord delivery and persists', () => {
  const dataDir = tmpDir();
  const now = Date.now();
  const entry = createAutomation(dataDir, {
    name: 'stretch reminder',
    prompt: 'Remind the owner to stretch.',
    trigger: { type: 'at', at: 'in 10 minutes' },
    now,
  });
  assert.equal(entry.action.type, 'prompt');
  assert.equal(entry.discord, true);
  const atMs = Date.parse(entry.trigger.at);
  assert.ok(atMs > now && atMs <= now + 11 * 60_000, `at=${entry.trigger.at}`);
  const stored = loadConfig(dataDir);
  assert.equal(stored.automations.length, 1);
  assert.equal(stored.automations[0].id, entry.id);
  const listed = listAutomations(dataDir);
  assert.equal(listed[0].id, entry.id);
  assert.equal(listed[0].discord, true);
});

test('identical automation_create calls are idempotent (weak-brain loop guard)', () => {
  const dataDir = tmpDir();
  const now = Date.now();
  const input = { name: 'stretch reminder', prompt: 'Remind the owner to stretch.', trigger: { type: 'at', at: 'in 10 minutes' }, now };
  const first = createAutomation(dataDir, input);
  const second = createAutomation(dataDir, input);
  assert.equal(second.id, first.id);
  assert.equal(second.deduplicated, true);
  assert.equal(loadConfig(dataDir).automations.length, 1, 'no duplicate stacked by a looping brain');
  const third = createAutomation(dataDir, { ...input, prompt: 'Remind the owner to drink water.' });
  assert.notEqual(third.id, first.id);
  assert.equal(loadConfig(dataDir).automations.length, 2);
});

test('trigger validation rejects past times, bad cron and too-fast repeats', () => {
  const dataDir = tmpDir();
  assert.throws(() => createAutomation(dataDir, { name: 'x', prompt: 'y', trigger: { type: 'at', at: '2000-01-01T00:00:00Z' } }), /future/);
  assert.throws(() => createAutomation(dataDir, { name: 'x', prompt: 'y', trigger: { type: 'cron', cron: 'not a cron' } }), /cron/);
  assert.throws(() => createAutomation(dataDir, { name: 'x', prompt: 'y', trigger: { type: 'every', every: '5 seconds' } }), /at least 1 minute/);
  assert.throws(() => createAutomation(dataDir, { name: 'x', prompt: 'y', trigger: { type: 'event' } }), /unsupported trigger/);
  assert.equal(loadConfig(dataDir).automations.length, 0);
});

test('every/cron triggers and explicit discord=false persist; delete removes by id', () => {
  const dataDir = tmpDir();
  const a = createAutomation(dataDir, { name: 'hourly check', prompt: 'Check the disk.', trigger: { type: 'every', every: '1 hour' }, discord: false });
  const b = createAutomation(dataDir, { name: 'morning brief', prompt: 'Summarise the day.', trigger: { type: 'cron', cron: '0 9 * * *' }, discord: 'dm:123' });
  assert.equal(a.discord, false);
  assert.equal(b.discord, 'dm:123');
  assert.equal(listAutomations(dataDir).length, 2);
  assert.equal(deleteAutomation(dataDir, a.id).deleted, true);
  assert.equal(deleteAutomation(dataDir, 'morning brief').deleted, true);
  assert.equal(deleteAutomation(dataDir, 'nope').deleted, false);
  assert.equal(listAutomations(dataDir).length, 0);
});
