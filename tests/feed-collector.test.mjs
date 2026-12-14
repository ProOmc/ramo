// The Collector against a fake browser driver: watchlist parsing/matching,
// dedup against the queue∪seen union, the nightly like cap, trusted-source
// matches only, and the logged-out path (X stages skipped, web fallback).
// No browser, no network, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ensureStore, storePaths, readJsonl } = require('../src/feed/store.cjs');
const {
  parseWatchlist, matchPost, createCollector, createBrowserDriver, extractPostsFromPage, MAX_LIKES_PER_NIGHT,
} = require('../src/feed/collector.cjs');

const WATCHLIST = `# watchlist.md
## Watch
- new local models vs 4B / 9B / 35B bar
- new tech or methods to get more out of the hardware I already have — faster inference on my 8GB laptop GPU, better VRAM use, offload and compression tricks
- open-weight releases and small-model progress in general
## Interest
- harness research, eGPU hardware, model compression
## trusted_sources
- @NFT_Chen https://x.com/NFT_Chen # first follow; direct-check daily; watchlist matches only
## Added from chat
(dated entries are appended here whenever the owner says "keep an eye out for X" — do not add any now)
`;

const MATCH_TEXT = 'New open-weight local model: 9B quantized build runs on 8GB VRAM with offload, beats the old 4B bar on inference speed';
const post = (id, text = MATCH_TEXT, author = '@someone') => ({
  post_id: String(id), url: `https://x.com/someone/status/${id}`, author, text, liked: false,
});

const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-feed-collector-'));
function seededStore() {
  const root = temporary();
  ensureStore(root);
  fs.writeFileSync(storePaths(root).watchlist, WATCHLIST);
  return root;
}
const queueRows = (root) => readJsonl(storePaths(root).queue);
const NOW = () => new Date('2026-12-10T01:30:00');

test('the live watchlist format parses: watch lines and the trusted source', () => {
  const parsed = parseWatchlist(WATCHLIST);
  assert.equal(parsed.watchLines.length, 3);
  assert.match(parsed.watchLines[1], /VRAM use, offload and compression/);
  assert.deepEqual(parsed.trusted, { handle: '@NFT_Chen', url: 'https://x.com/NFT_Chen' });
});

test('matching is intent-led: model/hardware posts match, unrelated posts do not', () => {
  const watchlist = parseWatchlist(WATCHLIST);
  assert.equal(matchPost(post('1'), watchlist).matched, true);
  assert.equal(matchPost(post('2', 'Best pasta recipe for Sunday dinner with fresh tomatoes and basil'), watchlist).matched, false);
  assert.equal(matchPost(post('3', 'eGPU enclosure news: new Thunderbolt dock benchmarks for external GPU docks'), watchlist).matched, true);
});

test('page extraction reads status ids from hrefs and text around the author', () => {
  const text = 'Alice\n@alice\nNew open-weight 9B local model quantized for VRAM inference speed\n3h\nBob\n@bob\nUnrelated cooking thread here\n1h';
  const links = [
    { href: 'https://x.com/alice/status/111', text: '3h' },
    { href: 'https://x.com/bob/status/222', text: '1h' },
    { href: 'https://x.com/alice', text: '@alice' },
  ];
  const posts = extractPostsFromPage(text, links);
  assert.deepEqual(posts.map((p) => p.post_id), ['111', '222']);
  assert.match(posts[0].text, /open-weight 9B local model/);
});

test('dedup: a queued post and an analyzed post are both not re-saved', async () => {
  const root = seededStore();
  try {
    fs.appendFileSync(storePaths(root).queue, `${JSON.stringify(post('111'))}\n`);
    fs.writeFileSync(storePaths(root).seen, JSON.stringify({ 222: { status: 'analyzed', date: '2026-12-09', verdict: 'confirmed' } }));
    const calls = [];
    const driver = {
      probeLogin: async () => ({ loggedIn: true }),
      follow: async () => { calls.push('follow'); return true; },
      profilePosts: async () => [],
      forYouPosts: async () => { calls.push('foryou'); return [post('111'), post('222'), post('333')]; },
      searchPosts: async () => [],
      likePost: async () => { calls.push('like'); return true; },
    };
    const collector = createCollector({ root, driver, now: NOW });
    const night = await collector.collect();
    assert.equal(night.saved, 1, 'only the genuinely new matching post is saved');
    assert.ok(night.duplicatesSkipped >= 2, 'one already queued, one already analyzed (plus escalation re-checks)');
    const rows = queueRows(root);
    assert.equal(rows.length, 2, 'seed row plus the one new save');
    assert.equal(rows[1].post_id, '333');
    assert.equal(rows[1].found_by, 'for_you');
    assert.equal(rows[1].liked, true, 'a strong match is liked within budget');
    assert.match(rows[1].saved_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    assert.match(rows[1].collector_note, /stage:for_you/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the nightly like cap holds across every stage', async () => {
  const root = seededStore();
  try {
    const many = Array.from({ length: 24 }, (_, at) => post(String(1000 + at)));
    let likeCalls = 0;
    const driver = {
      probeLogin: async () => ({ loggedIn: true }),
      follow: async () => true,
      profilePosts: async () => [],
      forYouPosts: async () => many.slice(0, 16),
      searchPosts: async () => many.slice(16),
      likePost: async () => { likeCalls++; return true; },
    };
    const collector = createCollector({ root, driver, now: NOW });
    const night = await collector.collect();
    assert.equal(night.saved, 12, 'the per-category diversity cap stops one category filling the queue');
    assert.equal(night.likes, 12, 'likes stop at the cap (uncapped family here)');
    assert.equal(likeCalls, 12, 'the cap is enforced before calling the driver');
    assert.equal(queueRows(root).filter((row) => row.liked).length, 12);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the trusted profile is never opened (the owner removed the direct-check)', async () => {
  const root = seededStore();
  try {
    let profileCalls = 0;
    let followCalls = 0;
    const driver = {
      probeLogin: async () => ({ loggedIn: true }),
      follow: async () => { followCalls++; return true; },
      profilePosts: async () => { profileCalls++; return [post('201')]; },
      forYouPosts: async () => Array.from({ length: 12 }, (_, at) => post(String(5000 + at))),
      searchPosts: async () => [],
      likePost: async () => false,
    };
    const collector = createCollector({ root, driver, now: NOW });
    const night = await collector.collect();
    assert.equal(profileCalls, 0, 'the @NFT_Chen profile page is never opened');
    assert.equal(followCalls, 0, 'the pipeline makes no follow attempts');
    assert.equal(night.saved, 12, 'the feed gate delivers from For You alone');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the browser driver clicks like/follow by snapshot bracket ref or name ref', async () => {
  const clicks = [];
  let liked = false;
  const tool = async (name, args = {}) => {
    if (name === 'navigate') return { ok: true, url: args.url };
    if (name === 'snapshot') return { ok: true, outline: liked ? 'button: Liked [e5]\nbutton: Follow [e9]' : 'button: Reply [e2]\nbutton: Like [e5]\nbutton: Follow [e9]' };
    if (name === 'click') { clicks.push(args.ref); if (args.ref === 'e5') liked = true; return { ok: true }; }
    return { ok: true, text: '' };
  };
  const driver = createBrowserDriver(tool);
  assert.equal(await driver.likePost('https://x.com/a/status/1'), true);
  assert.equal(await driver.follow('https://x.com/NFT_Chen'), true);
  assert.deepEqual(clicks, ['e5', 'e9'], 'bracket refs (web snapshot format) win over names');
});

test('the browser driver falls back to name refs (desktop snapshot format)', async () => {
  const clicks = [];
  let liked = false;
  const tool = async (name, args = {}) => {
    if (name === 'navigate') return { ok: true, url: args.url };
    if (name === 'snapshot') return { ok: true, outline: liked ? 'button: Liked\nbutton: Follow' : 'button: Like\nbutton: Follow' };
    if (name === 'click') { clicks.push(args.ref); if (args.ref === 'Like') liked = true; return { ok: true }; }
    return { ok: true, text: '' };
  };
  const driver = createBrowserDriver(tool);
  assert.equal(await driver.likePost('https://x.com/a/status/1'), true);
  assert.equal(await driver.follow('https://x.com/NFT_Chen'), true);
  assert.deepEqual(clicks, ['Like', 'Follow']);
});

test('a model judge overrides keywords: relevance by meaning, likes by verdict, searches by suggestion', async () => {
  const root = seededStore();
  try {
    const searched = [];
    const driver = {
      probeLogin: async () => ({ loggedIn: true }),
      follow: async () => true,
      profilePosts: async () => [],
      forYouPosts: async () => [
        // Keyword-rich but the judge says no (stale repost of known news).
        post('301', 'New open-weight local model 9B quantized VRAM inference offload compression release'),
        // No watchlist keywords at all; the judge matches it on meaning
        // (a tiny speech model that fits the owner’s stack, from memory).
        post('302', 'Whisper-class tiny transcription engine now runs fully offline on laptop CPUs'),
      ],
      searchPosts: async (query) => { searched.push(query); return []; },
      likePost: async () => true,
    };
    const judge = async (posts) => new Map(posts.map((entry) => [entry.post_id,
      entry.post_id === '302'
        ? { matched: true, score: 88, like: true, note: 'fits the offline stack from memory', searches: ['tiny offline speech model release'] }
        : { matched: false, score: 5, like: false, note: 'stale repost', searches: [] }]));
    const collector = createCollector({ root, driver, judge, now: NOW });
    const night = await collector.collect();
    assert.equal(night.judgedBy, 'model');
    assert.equal(night.saved, 1, 'only the judge-matched post saves, keywords notwithstanding');
    const [row] = queueRows(root);
    assert.equal(row.post_id, '302');
    assert.equal(row.liked, true, 'the judge\u2019s like verdict is honoured within cap');
    assert.match(row.collector_note, /judge:model/);
    assert.ok(night.suggestedQueries.includes('tiny offline speech model release'), 'the judge proposed a follow-up search');
    assert.ok(!searched.includes('tiny offline speech model release'), 'but no X search ran: the feed floor (10 from For You) was not met');
    assert.ok(night.stages.for_you.seen >= 2, 'both posts were seen (and re-seen during escalation)');
    assert.equal(night.stages.for_you.saved, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the judge is fed what was already picked and does not re-pick the same story', async () => {
  const root = seededStore();
  try {
    // A matched verdict from earlier today seeds the history.
    fs.appendFileSync(path.join(root, 'examined.jsonl'), `${JSON.stringify({ post_id: '399', matched: true, score: 90, like: true, note: 'TRACE Act KYC bill threatens local downloads', at: new Date().toISOString() })}\n`);
    const histories = [];
    let forYouCalls = 0;
    const driver = {
      probeLogin: async () => ({ loggedIn: true }),
      follow: async () => true,
      profilePosts: async () => [],
      forYouPosts: async (scrollTimes, options, onBatch) => {
        forYouCalls++;
        if (forYouCalls === 1) await onBatch([post('401', 'Open-weight 7B model release beats the 9B bar')]);
        else if (forYouCalls === 2) await onBatch([post('402', 'Another take on the same 7B open-weight release')]);
        return [];
      },
      searchPosts: async () => [],
      likePost: async () => true,
    };
    const judge = async (posts, _watchlist, picked = []) => {
      histories.push([...picked]);
      return new Map(posts.map((entry) => {
        const alreadyCovered = picked.some((line) => line.includes('7B open-weight release'));
        if (entry.post_id === '402' && alreadyCovered) return [entry.post_id, { matched: false, score: 40, like: false, note: 'same story as 401', searches: [] }];
        return [entry.post_id, { matched: true, score: 85, like: false, note: '7B open-weight release beats the 9B bar', searches: [] }];
      }));
    };
    const collector = createCollector({ root, driver, judge, now: NOW });
    const night = await collector.collect();
    assert.equal(night.saved, 1, 'only the first take on the story saves');
    assert.equal(queueRows(root)[0].post_id, '401');
    assert.ok(histories[0].some((line) => line.includes('TRACE Act')), 'history seeds from the last 24h of examined verdicts');
    assert.ok(histories.some((history) => history.some((line) => line.includes('7B open-weight release'))), 'later batches see what this run already picked');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('likes execute after harvest, not mid-scroll', async () => {
  const root = seededStore();
  try {
    const events = [];
    const driver = {
      probeLogin: async () => ({ loggedIn: true }),
      follow: async () => true,
      profilePosts: async () => [],
      forYouPosts: async () => { events.push('harvest'); return [post('501', 'model release')]; },
      searchPosts: async () => { events.push('search'); return []; },
      likePost: async () => { events.push('like'); return true; },
    };
    const judge = async (posts) => new Map(posts.map((entry) => [entry.post_id, { matched: true, score: 95, like: true, note: 'strong fit', searches: [] }]));
    const collector = createCollector({ root, driver, judge, now: NOW });
    const night = await collector.collect();
    assert.equal(night.likes, 1);
    assert.equal(queueRows(root)[0].liked, true, 'queue row updated after the deferred like lands');
    const lastHarvest = Math.max(events.lastIndexOf('harvest'), events.lastIndexOf('search'));
    assert.ok(events.indexOf('like') > lastHarvest, 'like ran after the final harvest');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the feed gate: For You keeps scrolling until ten saves land before any search runs', async () => {
  const root = seededStore();
  try {
    const order = [];
    let forYouCalls = 0;
    const batch = (from, count) => Array.from({ length: count }, (_, at) => post(String(from + at)));
    const driver = {
      probeLogin: async () => ({ loggedIn: true }),
      follow: async () => true,
      profilePosts: async () => [],
      forYouPosts: async () => {
        forYouCalls++;
        order.push('foryou');
        if (forYouCalls === 1) return batch(4000, 3);
        if (forYouCalls === 2) return batch(4100, 4);
        return batch(4200, 5);
      },
      searchPosts: async () => { order.push('search'); return []; },
      likePost: async () => false,
    };
    const collector = createCollector({ root, driver, now: NOW });
    const night = await collector.collect();
    assert.equal(night.stages.for_you.saved, 12, 'three feed batches deep before the gate yields');
    assert.equal(night.targetMet, true);
    assert.ok(order.indexOf('search') > order.lastIndexOf('foryou'), 'no search ran until the feed floor was met');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the desktop host allowlist includes the collector tools (links/scroll)', () => {
  const { TOOLS } = require('../src/runtime/browser-host.cjs');
  assert.ok(TOOLS.includes('links'), 'links must be callable or extraction silently sees nothing');
  assert.ok(TOOLS.includes('scroll'), 'scroll must be callable or the feed never advances');
});

test('driver tool failures surface through onError instead of vanishing', async () => {
  const errors = [];
  const tool = async (name) => {
    if (name === 'navigate') return { ok: true };
    if (name === 'links') throw new Error('Unsupported browser operation: links');
    if (name === 'read') return { ok: true, text: '' };
    return { ok: true };
  };
  const driver = createBrowserDriver(tool, { onError: (name, error) => errors.push(`${name}:${error.message}`) });
  const posts = await driver.forYouPosts(0);
  assert.equal(posts.length, 0);
  assert.deepEqual(errors, ['links:Unsupported browser operation: links']);
});

test('examined verdicts persist: a judged post is never re-judged next run', async () => {
  const root = seededStore();
  try {
    let judgeCalls = 0;
    const judge = async (posts) => {
      judgeCalls++;
      return new Map(posts.map((entry) => [entry.post_id, { matched: false, score: 1, like: false, note: 'not for the owner', searches: [] }]));
    };
    const driver = {
      probeLogin: async () => ({ loggedIn: true }),
      follow: async () => true,
      profilePosts: async () => [],
      forYouPosts: async () => [post('901', 'Something entirely unrelated to local models today')],
      searchPosts: async () => [],
      likePost: async () => false,
    };
    const collector = createCollector({ root, driver, judge, now: NOW });
    await collector.collect();
    const afterFirst = judgeCalls;
    assert.ok(afterFirst >= 1, 'first run judges the post');
    assert.ok(fs.existsSync(path.join(root, 'examined.jsonl')), 'verdict persisted');
    await collector.collect();
    assert.equal(judgeCalls, afterFirst, 'second run spends no model calls on the already-examined post');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('article-scoped text wins over whole-page snippet attribution', () => {
  const links = [{ href: 'https://x.com/alice/status/111', text: '2h', articleText: 'Real body of post one' }];
  const posts = extractPostsFromPage('', links);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].text, 'Real body of post one');
});

test('likePost verifies the Liked state after clicking, and fails honest when it never flips', async () => {
  const makeTool = (flips) => {
    let clicks = 0;
    return {
      tool: async (name) => {
        if (name === 'navigate') return { ok: true };
        if (name === 'wait') return { ok: true };
        if (name === 'snapshot') return { ok: true, outline: clicks > 0 && flips ? 'button: Liked' : 'button: Like' };
        if (name === 'click') { clicks++; return { ok: true }; }
        return { ok: true, text: '' };
      },
      clicks: () => clicks,
    };
  };
  const ok = makeTool(true);
  assert.equal(await createBrowserDriver(ok.tool).likePost('https://x.com/a/status/1'), true);
  assert.equal(ok.clicks(), 1);
  const never = makeTool(false);
  assert.equal(await createBrowserDriver(never.tool).likePost('https://x.com/a/status/1'), false, 'no Liked state, no claimed like');
  assert.ok(never.clicks() >= 1, 'clicks were attempted before giving up');
});

test('likePost matches count-suffixed Like names ("37 Likes") and verifies the flip', async () => {
  const clicks = [];
  let liked = false;
  const tool = async (name, args = {}) => {
    if (name === 'navigate') return { ok: true };
    if (name === 'wait') return { ok: true };
    if (name === 'snapshot') return { ok: true, outline: liked ? 'button: 37 Liked' : 'button: 37 Likes' };
    if (name === 'click') { clicks.push(args.ref); liked = true; return { ok: true }; }
    return { ok: true, text: '' };
  };
  const driver = createBrowserDriver(tool);
  assert.equal(await driver.likePost('https://x.com/a/status/1'), true);
  assert.deepEqual(clicks, ['37 Likes']);
});

test('page extraction polls through hydration until status links appear', async () => {
  let linkCalls = 0;
  const tool = async (name) => {
    if (name === 'navigate') return { ok: true, url: 'https://x.com/home' };
    if (name === 'read') return { ok: true, text: linkCalls >= 3 ? '@alice\nNew open-weight 9B local model quantized for VRAM\n2h' : 'Loading…' };
    if (name === 'links') {
      linkCalls++;
      return { ok: true, links: linkCalls >= 3 ? [{ href: 'https://x.com/alice/status/4242', text: '2h' }] : [] };
    }
    if (name === 'wait') return { ok: false };
    return { ok: true };
  };
  const driver = createBrowserDriver(tool);
  const posts = await driver.forYouPosts(0);
  assert.equal(posts.length, 1, 'posts are found once hydration settles, not on the first empty read');
  assert.equal(posts[0].post_id, '4242');
  assert.ok(linkCalls >= 3, 'the driver kept polling instead of accepting the first empty page');
});

test('every save leaves a screenshot in feed/shots, and scroll rounds report progress', async () => {
  const root = seededStore();
  try {
    const labels = [];
    const driver = {
      probeLogin: async () => ({ loggedIn: true }),
      follow: async () => true,
      profilePosts: async () => [],
      forYouPosts: async () => [post('777')],
      searchPosts: async () => [],
      likePost: async () => false,
    };
    const collector = createCollector({
      root, driver, now: NOW,
      captureShot: async (label) => { labels.push(label); return Buffer.from('fake-png').toString('base64'); },
    });
    const night = await collector.collect();
    assert.equal(night.saved, 1);
    assert.deepEqual(labels, ['saved-777']);
    const shots = fs.readdirSync(path.join(root, 'shots'));
    assert.equal(shots.length, 1);
    assert.match(shots[0], /saved-777\.png$/);
    assert.equal(night.shots, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the browser driver reports every scroll round to its progress hook', async () => {
  const rounds = [];
  const tool = async (name) => {
    if (name === 'navigate') return { ok: true };
    if (name === 'read') return { ok: true, text: '@alice\nNew open-weight 9B local model quantized for VRAM\n2h' };
    if (name === 'links') return { ok: true, links: [{ href: 'https://x.com/alice/status/4242', text: '2h' }] };
    return { ok: true };
  };
  const { createBrowserDriver: makeDriver } = require('../src/feed/collector.cjs');
  const driver = makeDriver(tool, { onRound: (label) => rounds.push(label) });
  const posts = await driver.forYouPosts(2);
  assert.equal(posts.length, 1);
  assert.deepEqual(rounds, ['for_you', 'for_you', 'for_you']);
});

test('a dead X login loses X coverage but the web fallback still saves (tagged web, never liked)', async () => {
  const root = seededStore();
  try {
    let forYouCalled = false;
    const driver = {
      probeLogin: async () => ({ loggedIn: false }),
      follow: async () => { throw new Error('must not be called when logged out'); },
      profilePosts: async () => { throw new Error('must not be called when logged out'); },
      forYouPosts: async () => { forYouCalled = true; return []; },
      searchPosts: async () => { throw new Error('must not be called when logged out'); },
      likePost: async () => { throw new Error('web rows are never liked'); },
    };
    const webSearch = async () => [{ url: 'https://x.com/someone/status/999', title: 'Open-weight local model', snippet: '9B quantized VRAM inference offload compression' }];
    const collector = createCollector({ root, driver, webSearch, now: NOW });
    const night = await collector.collect();
    assert.equal(forYouCalled, false);
    assert.deepEqual(night.coverageLost, ['for_you', 'search-x']);
    assert.equal(night.saved, 1);
    const [row] = queueRows(root);
    assert.equal(row.found_by, 'web');
    assert.equal(row.liked, false);
    assert.match(fs.readFileSync(storePaths(root).runsLog, 'utf8'), /X coverage lost \(for_you, search-x\)/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('diversity: rotation queries run and one family cannot fill the saves', async () => {
  const root = seededStore();
  try {
    const searched = [];
    let rounds = 0;
    const qwenPost = (id) => post(String(id), `New Qwen local model quantized ${id} runs on 8GB VRAM with offload inference beats 4B bar`, '@qwenfan');
    const driver = {
      probeLogin: async () => ({ loggedIn: true }),
      follow: async () => true,
      profilePosts: async () => [],
      forYouPosts: async () => rounds++ === 0
        ? Array.from({ length: 10 }, (_, i) => qwenPost(7000 + i))
        : [post('7300','New Llama local model quantized runs on 8GB VRAM with offload inference beats 4B bar'),
           post('7301','New Mistral local model quantized runs on 8GB VRAM with offload inference beats 4B bar')],
      searchPosts: async (query) => { assert.equal(queueRows(root).length, 10); searched.push(query); return []; },
      likePost: async () => true,
    };
    const collector = createCollector({ root, driver, now: NOW });
    const night = await collector.collect();
    assert.equal(night.saved, 10, 'two more diverse saves meet the gate');
    assert.equal(night.cappedSkips, 2);
    assert.equal(night.rotationQueries.length, 2);
    assert.ok(searched.includes(night.rotationQueries[0]), 'different-model rotation query ran in search stage');
    assert.ok(searched.includes(night.rotationQueries[1]), 'broad rotation query ran in search stage');
    assert.equal(queueRows(root).filter((row) => /topic:local-ai\/qwen/.test(row.collector_note)).length, 8);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('feedback summary reaches the model judge as watchlist context', async () => {
  const root = seededStore();
  try {
    const paths = storePaths(root);
    fs.appendFileSync(paths.feedback, `${JSON.stringify({ at: '2026-12-10T05:00:00Z', message_id: 'mx', session_key: 'dm:o', post_id: '1', date: '2026-12-10', topic: 'baking', model_family: 'other', claim: 'Sourdough recipe testing thread', reaction: 'up' })}\n`);
    let judgeWatchlist = '';
    const judge = async (candidates, watchlistText) => {
      judgeWatchlist = watchlistText;
      return new Map(candidates.map((p) => [String(p.post_id), { matched: true, score: 9, like: false, note: 'fits', searches: [] }]));
    };
    const driver = {
      probeLogin: async () => ({ loggedIn: false }),
      follow: async () => true,
      profilePosts: async () => [],
      forYouPosts: async () => [],
      searchPosts: async () => [],
      likePost: async () => false,
    };
    const webSearch = async () => [{ url: 'https://x.com/someone/status/4242', title: 'Open-weight local model', snippet: '9B quantized VRAM inference offload' }];
    const collector = createCollector({ root, driver, webSearch, judge, now: NOW });
    await collector.collect();
    assert.match(judgeWatchlist, /the owner’s recent feedback/);
    assert.match(judgeWatchlist, /Sourdough recipe testing thread/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('authenticated mode rejects a signed-out session without anonymous X search', async () => {
  const root = seededStore();
  try {
    const collector = createCollector({root, driver:{probeLogin:async()=>({status:'logged_out',loggedIn:false})},
      webSearch:async()=>assert.fail('Signed-out collection must not search public posts')});
    await assert.rejects(collector.collect({requireLogin:true}),/sign in/);
    assert.equal(queueRows(root).length,0);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});
