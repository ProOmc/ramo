/**
 * Ramo Feed, Step 1: store layout, the four schemas, dedup over the
 * seen+queue union, the PID lockfile, the seed watchlist and the contracts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SEED_WATCHLIST } = require('../src/feed/watchlist.cjs');
const { ensureStore, storePaths, appendJsonl, readSeen, writeSeen, readJsonl } = require('../src/feed/store.cjs');
const { validateQueueRecord, validateSeen, validateItem, validateFeedIndex } = require('../src/feed/validate.cjs');
const { storedPostIds, checkDuplicate, isDuplicate } = require('../src/feed/dedup.cjs');
const { acquireLock, releaseLock, readLock } = require('../src/feed/lock.cjs');

const tmpStore = (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-feed-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
};

const QUEUE = { post_id: '1234567890', url: 'https://x.com/example/status/1234567890', author: '@example', found_by: 'for_you', query: null, liked: false, saved_at: '2026-12-10T01:14:00-08:00', collector_note: 'one line: why this matched' };
const SEEN = { '1234567890': { status: 'analyzed', date: '2026-12-10', verdict: 'confirmed' }, '1234567891': { status: 'merged_into', date: '2026-12-10', canonical_post_id: '1234567890' } };
const ITEM = { post_id: '1234567890', url: 'https://x.com/example/status/1234567890', date: '2026-12-10', claim: 'what is asserted', verdict: 'confirmed', source_url: 'https://example.com/primary-source', application: 'what it means for the owner', importance: 72, action: 'none', topic: 'watch: local models' };
const INDEX = { generated_at: '2026-12-10T06:30:00-08:00', items: [{ rank: 1, ...ITEM }] };

test('the store starts with exactly the documented files and empty content', (t) => {
	const root = tmpStore(t);
	const paths = ensureStore(root);
	assert.deepEqual(paths.created.sort(), ['attempts.jsonl', '.lock', 'feed-index.json', 'items.jsonl', 'queue.jsonl', 'runs.log', 'seen.json', 'watchlist.md'].filter((name) => name !== '.lock').sort());
	assert.equal(fs.readFileSync(paths.queue, 'utf8'), '');
	assert.equal(fs.readFileSync(paths.items, 'utf8'), '');
	assert.deepEqual(JSON.parse(fs.readFileSync(paths.seen, 'utf8')), {});
	assert.deepEqual(JSON.parse(fs.readFileSync(paths.index, 'utf8')), { generated_at: null, items: [] });
	assert.ok(fs.statSync(paths.reports).isDirectory());
	assert.equal(fs.existsSync(paths.lock), false, 'the lock is created at run time, not at setup');
	// Idempotent: a second setup never overwrites the store.
	fs.writeFileSync(paths.seen, '{"1":{"status":"analyzed","date":"2026-12-10","verdict":"hype"}}');
	ensureStore(root);
	assert.ok(readSeen(paths.seen)['1']);
});

test('the watchlist file is the seed exactly, with @NFT_Chen under trusted_sources', (t) => {
	const root = tmpStore(t);
	const paths = ensureStore(root);
	assert.equal(fs.readFileSync(paths.watchlist, 'utf8'), SEED_WATCHLIST);
	assert.ok(SEED_WATCHLIST.startsWith('# watchlist.md\n## Watch\n'));
	for (const section of ['## Watch', '## Interest', '## trusted_sources', '## Added from chat']) assert.ok(SEED_WATCHLIST.includes(section), section);
	const trusted = SEED_WATCHLIST.slice(SEED_WATCHLIST.indexOf('## trusted_sources'));
	assert.match(trusted.split('\n')[1], /^- @NFT_Chen https:\/\/x\.com\/NFT_Chen #/);
	assert.ok(!/^- \d{4}-\d{2}-\d{2}/m.test(trusted), 'no chat entries were added');
});

test('all four schemas validate their documented example', () => {
	assert.deepEqual(validateQueueRecord(QUEUE), []);
	assert.deepEqual(validateSeen(SEEN), []);
	assert.deepEqual(validateItem(ITEM), []);
	assert.deepEqual(validateFeedIndex(INDEX), []);
	// null source_url is valid only when unverifiable.
	assert.deepEqual(validateItem({ ...ITEM, verdict: 'unverifiable', source_url: null }), []);
	assert.match(validateItem({ ...ITEM, verdict: 'confirmed', source_url: null }).join('\n'), /null only when the verdict is unverifiable/);
	// seen.json is one object, never JSONL or an array.
	assert.match(validateSeen([SEEN]).join('\n'), /one JSON object/);
});

test('the schemas reject malformed records', () => {
	assert.match(validateQueueRecord({ ...QUEUE, found_by: 'timeline' }).join('\n'), /found_by/);
	assert.match(validateQueueRecord({ ...QUEUE, query: undefined }).join('\n'), /query/);
	assert.match(validateQueueRecord({ ...QUEUE, liked: 'no' }).join('\n'), /liked/);
	assert.match(validateQueueRecord({ ...QUEUE, extra: 1 }).join('\n'), /unexpected key/);
	assert.match(validateSeen({ '1': { status: 'merged_into', date: '2026-12-10' } }).join('\n'), /canonical_post_id/);
	assert.match(validateSeen({ '1': { status: 'analyzed', date: '2026-12-10' } }).join('\n'), /verdict/);
	assert.match(validateSeen({ '1': { status: 'analyzed', date: '10/12/2026', verdict: 'hype' } }).join('\n'), /date/);
	assert.match(validateItem({ ...ITEM, importance: 101 }).join('\n'), /importance/);
	assert.match(validateItem({ ...ITEM, action: 'buy' }).join('\n'), /action/);
	assert.match(validateFeedIndex({ ...INDEX, items: [{ ...ITEM }] }).join('\n'), /rank/);
	assert.match(validateFeedIndex({ generated_at: 'not-a-date', items: [] }).join('\n'), /generated_at/);
});

test('dedup checks the union of seen.json keys and queue.jsonl post_ids', (t) => {
	const root = tmpStore(t);
	const paths = ensureStore(root);
	appendJsonl(paths.queue, { ...QUEUE, post_id: '111' });
	writeSeen(paths.seen, { '222': { status: 'analyzed', date: '2026-12-10', verdict: 'hype' } });
	const ids = storedPostIds(root);
	assert.deepEqual([...ids].sort(), ['111', '222']);
	// Save-time and analysis-time checks both read the union.
	assert.equal(checkDuplicate(root, '111'), true, 'already in the queue');
	assert.equal(checkDuplicate(root, '222'), true, 'already analyzed');
	assert.equal(checkDuplicate(root, '333'), false);
	assert.equal(isDuplicate('111', ids), true);
	assert.equal(isDuplicate('', ids), false);
	// Just appended, so the next check (analysis time) sees it too.
	appendJsonl(paths.queue, { ...QUEUE, post_id: '333' });
	assert.equal(checkDuplicate(root, '333'), true);
	assert.equal(readJsonl(paths.queue).length, 2);
});

test('seen.json is rewritten atomically as one JSON object', (t) => {
	const root = tmpStore(t);
	const paths = ensureStore(root);
	writeSeen(paths.seen, SEEN);
	assert.deepEqual(readSeen(paths.seen), SEEN);
	assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith('seen.json.')), [], 'no temp file is left behind');
	assert.equal(fs.readFileSync(paths.seen, 'utf8').trim().split('\n').length > 1, true);
	assert.equal(fs.readFileSync(paths.seen, 'utf8').trim().startsWith('{'), true);
});

test('a live lock makes the next run skip and log', (t) => {
	const root = tmpStore(t);
	const lock = path.join(root, '.lock');
	const first = acquireLock(lock, { pid: 424242, isAlive: (pid) => pid === 424242 });
	assert.equal(first.acquired, true);
	const logs = [];
	const second = acquireLock(lock, { pid: 555, isAlive: (pid) => pid === 424242, log: (line) => logs.push(line) });
	assert.equal(second.acquired, false);
	assert.equal(second.reason, 'live');
	assert.equal(second.pid, 424242);
	assert.match(logs.join('\n'), /run skipped: another run holds \.lock \(pid 424242\)/);
});

test('a stale lock from a dead PID is taken over and logged', (t) => {
	const root = tmpStore(t);
	const lock = path.join(root, '.lock');
	fs.writeFileSync(lock, JSON.stringify({ pid: 999999, at: Date.now() }));
	const logs = [];
	const run = acquireLock(lock, { pid: process.pid, isAlive: () => false, log: (line) => logs.push(line) });
	assert.equal(run.acquired, true);
	assert.equal(run.tookOver, true);
	assert.match(logs.join('\n'), /stale lock taken over \(pid 999999 is not running\)/);
	assert.equal(readLock(lock).pid, process.pid);
	// Only the owner may release it.
	assert.equal(releaseLock(lock, { pid: 1 }), false);
	assert.equal(fs.existsSync(lock), true);
	assert.equal(releaseLock(lock, { pid: process.pid }), true);
	assert.equal(fs.existsSync(lock), false);
});

test('every interface contract points at a real file in the repo', () => {
	const root = path.resolve('.');
	const pointers = [
		'src/runtime/capabilities/browser.ts',
		'src/runtime/browser-host.cjs',
		'src/runtime/main.cjs',
		'src/native/preload-project.js',
		'src/ui/browser/BrowserPage.tsx',
		'src/ui/browser/BrowserPane.tsx',
		'src/web/web-tools.cjs',
		'src/web/x_read.py',
		'src/runtime/memory/index.ts',
		'src/runtime/worker.ts',
		'src/discord/discord-channel.cjs',
		'src/web/server.cjs',
		'src/runtime/automations.cjs',
		'src/runtime/basalt-lifecycle.cjs',
		'src/runtime/polystrata-lifecycle.cjs',
		'src/runtime/vram-idle.cjs',
		'src/feed/schemas/feed-index.schema.json',
		'src/ui/layout/App.tsx',
		'src/web/ui/app.tsx',
	];
	const missing = pointers.filter((pointer) => !fs.existsSync(path.join(root, pointer)));
	assert.deepEqual(missing, [], `contracts point at missing paths: ${missing.join(', ')}`);
	// contracts.md is an internal spec appendix: it ships in the personal
	// tree but is excluded from the public export, where only the pointer
	// existence check above applies.
	const contractsPath = path.join(root, 'src/feed/contracts.md');
	if (fs.existsSync(contractsPath)) {
		const contracts = fs.readFileSync(contractsPath, 'utf8');
		for (const pointer of pointers) assert.ok(contracts.includes(pointer), `contracts.md mentions ${pointer}`);
		assert.ok(!/STOP-AND-REPORT:/i.test(contracts.replace(/is a STOP-AND-REPORT, not a license/, '')), 'no unresolved contract row');
	}
});

test('the four JSON Schema documents are valid JSON with their required fields', () => {
	const root = path.resolve('.');
	const files = ['queue-record', 'seen', 'item', 'feed-index'];
	for (const name of files) {
		const schema = JSON.parse(fs.readFileSync(path.join(root, `src/feed/schemas/${name}.schema.json`), 'utf8'));
		assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema', name);
		assert.equal(schema.type, 'object', name);
		assert.ok(schema.$id, name);
	}
});

test('readJsonl skips a torn final line but still throws on mid-file corruption', (t) => {
	const root = tmpStore(t);
	const paths = ensureStore(root);
	appendJsonl(paths.items, ITEM);
	fs.appendFileSync(paths.items, '{"post_id":"torn');
	assert.equal(readJsonl(paths.items).length, 1, 'torn tail line skipped');
	fs.appendFileSync(paths.items, '\n{bad json}\n' + JSON.stringify({ ...ITEM, post_id: '9999999999' }) + '\n');
	assert.throws(() => readJsonl(paths.items), /items\.jsonl line \d+/);
});
