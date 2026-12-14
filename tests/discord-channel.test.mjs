import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const discord = require('discord.js');
const {
  loadDiscordConfig, splitDiscordText, suppressDiscordLinkEmbeds, guildAddressedText, sessionKeyFor, parseDiscordSessionKey,
  appendDiscordOutbox, createDiscordOutboxWatcher,
  createBusyTracker, buildDiscordCommands, createDiscordChannel,
} = require('../src/discord/discord-channel.cjs');

const contentOf = (payload) => typeof payload === 'string' ? payload : payload?.content;

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-discord-'));
  const file = path.join(dir, 'api-providers.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

let sentSeq = 0;
function fakeSent() {
  const sent = {
    id: `reply-${++sentSeq}`,
    edits: [],
    deleted: false,
    reactions: [],
    async edit(payload) { sent.edits.push(payload); return sent; },
    async delete() { sent.deleted = true; },
    async react(emoji) { sent.reactions.push(emoji); },
  };
  return sent;
}

function fakeMessage(overrides = {}) {
  const sentPayloads = [];
  const sentObjs = [];
  const msg = {
    id: overrides.id || 'msg-1',
    author: { id: 'user-1', bot: false, username: 'owner' },
    channel: { id: 'dm-1', name: null, sendTyping: async () => {} },
    guild: null,
    content: 'hello ramo',
    created_timestamp: 1735689600000,
    reply: async (payload) => { sentPayloads.push(payload); const obj = fakeSent(); sentObjs.push(obj); return obj; },
    ...overrides,
  };
  return { msg, sentPayloads, sentObjs, sentTexts: () => sentPayloads.map(contentOf) };
}

const allowed = { configured: true, token: 't', appId: '', allowlist: ['user-1'] };

test('config: token/appId/allowlist from local config; env overrides; empty allowlist = nobody', () => {
  const file = tmpConfig({ discord: { appId: '111', token: 'cfg', allowlist: ['user-1', 'owner2'] } });
  const cfg = loadDiscordConfig({ configPath: file, env: {} });
  assert.deepEqual({ appId: cfg.appId, configured: cfg.configured, allowlist: cfg.allowlist }, { appId: '111', configured: true, allowlist: ['user-1', 'owner2'] });
  const envCfg = loadDiscordConfig({ configPath: file, env: { RAMO_DISCORD_TOKEN: 'env-tok', RAMO_DISCORD_ALLOWLIST: 'user-9' } });
  assert.equal(envCfg.token, 'env-tok');
  assert.deepEqual(envCfg.allowlist, ['user-9']);
  const empty = loadDiscordConfig({ configPath: tmpConfig({ discord: { token: 'x' } }), env: {} });
  assert.deepEqual(empty.allowlist, []);
  assert.equal(loadDiscordConfig({ configPath: path.join(os.tmpdir(), 'ramo-no-such.json'), env: {} }).configured, false);
});

test('session keys: DM by user id, guild by guild+channel', () => {
  assert.equal(sessionKeyFor({ userId: 'u1', guildId: null, channelId: 'c9' }), 'dm:u1');
  assert.equal(sessionKeyFor({ userId: 'u1', guildId: 'g1', channelId: 'c9' }), 'guild:g1:c9');
});

test('DM from the allowlisted owner routes with identity, session key and timestamp', async () => {
  const calls = [];
  const channel = createDiscordChannel({ config: allowed, chat: async (req) => { calls.push(req); return 'hi from ramo'; } });
  const { msg, sentTexts } = fakeMessage();
  const result = await channel.handleMessage(msg);
  assert.equal(result.handled, true);
  assert.equal(calls[0].username, 'owner');
  assert.equal(calls[0].channelKey, 'dm:user-1');
  assert.match(calls[0].timestamp, /^2025-/);
  assert.deepEqual(sentTexts(), ['hi from ramo']);
});

test('non-allowlisted users and bots are ignored entirely', async () => {
  let calls = 0;
  const channel = createDiscordChannel({ config: allowed, chat: async () => { calls++; return 'x'; } });
  const stranger = fakeMessage({ author: { id: 'user-2', bot: false, username: 'mallory' } });
  assert.equal((await channel.handleMessage(stranger.msg)).reason, 'not-allowlisted');
  const bot = fakeMessage({ author: { id: 'user-1', bot: true, username: 'owner' } });
  assert.equal((await channel.handleMessage(bot.msg)).reason, 'bot');
  const noList = createDiscordChannel({ config: { configured: true, token: 't', allowlist: [] }, chat: async () => { calls++; return 'x'; } });
  assert.equal((await noList.handleMessage(fakeMessage().msg)).reason, 'not-allowlisted');
  assert.equal(calls, 0);
});

test('guild messages need a mention (or /ask); session key is guild+channel', async () => {
  const calls = [];
  const channel = createDiscordChannel({ config: allowed, chat: async (req) => { calls.push(req); return 'sure'; } });
  const guild = { id: 'g1', name: 'the owner Server' };
  const plain = fakeMessage({ guild, channel: { id: 'c1', name: 'general', sendTyping: async () => {} }, content: 'just chatting' });
  assert.equal((await channel.handleMessage(plain.msg)).reason, 'not-addressed');
  const addressed = fakeMessage({ guild, client: { user: { id: '999' } }, channel: { id: 'c1', name: 'general', sendTyping: async () => {} }, content: '<@999> what is the weather?' });
  assert.equal((await channel.handleMessage(addressed.msg)).handled, true);
  assert.equal(calls.at(-1).text, 'what is the weather?');
  assert.equal(calls.at(-1).channelKey, 'guild:g1:c1');
  const slash = fakeMessage({ guild, channel: { id: 'c1', name: 'general', sendTyping: async () => {} }, content: '/ask summarise this' });
  assert.equal((await channel.handleMessage(slash.msg)).handled, true);
  assert.equal(calls.at(-1).text, 'summarise this');
  assert.equal(guildAddressedText('no mention', '999'), null);
});

test('long answers split at sentence/paragraph boundaries; very long attach as .md file', async () => {
  const long = Array.from({ length: 260 }, (_, i) => `Sentence number ${i} explains one complete idea.`).join(' ');
  const channel = createDiscordChannel({ config: allowed, chat: async () => long });
  const { msg, sentPayloads } = fakeMessage();
  await channel.handleMessage(msg);
  for (const payload of sentPayloads) assert.ok(contentOf(payload).length <= 2000);
  const filePayload = sentPayloads.find((p) => typeof p === 'object' && p.files);
  assert.ok(filePayload, 'very long answer should attach a file');
  assert.equal(filePayload.files[0].name, 'ramo-answer.md');
  assert.equal(filePayload.files[0].attachment.toString('utf8'), long);
  assert.match(sentPayloads.at(-1).content || contentOf(sentPayloads.at(-1)), /full answer attached/);
  const chunks = splitDiscordText(long, 500);
  assert.ok(chunks.length > 3);
  for (const chunk of chunks.slice(0, -1)) assert.ok(/[.?!]$/.test(chunk), `chunk ends mid-sentence: …${chunk.slice(-30)}`);
});

test('suppressDiscordLinkEmbeds wraps bare URLs so Discord shows no preview card', () => {
  assert.equal(
    suppressDiscordLinkEmbeds('Source: https://example.com/story?id=1'),
    'Source: <https://example.com/story?id=1>',
  );
  assert.equal(
    suppressDiscordLinkEmbeds('One https://a.example/1 and two https://b.example/2'),
    'One <https://a.example/1> and two <https://b.example/2>',
  );
  // Trailing sentence punctuation is prose, not part of the URL.
  assert.equal(
    suppressDiscordLinkEmbeds('See https://example.com/a.'),
    'See <https://example.com/a>.',
  );
  // Unbalanced closers stay outside; balanced parens inside a URL are kept.
  assert.equal(
    suppressDiscordLinkEmbeds('(https://example.com/a_(b))'),
    '(<https://example.com/a_(b)>)',
  );
});

test('suppressDiscordLinkEmbeds leaves already-suppressed, masked and code URLs untouched', () => {
  assert.equal(
    suppressDiscordLinkEmbeds('Already <https://example.com/a>'),
    'Already <https://example.com/a>',
  );
  assert.equal(
    suppressDiscordLinkEmbeds('[the story](https://example.com/a)'),
    '[the story](https://example.com/a)',
  );
  assert.equal(
    suppressDiscordLinkEmbeds('Run `curl https://example.com/a` now'),
    'Run `curl https://example.com/a` now',
  );
  assert.equal(suppressDiscordLinkEmbeds('no links here'), 'no links here');
});

test('typing indicator is re-triggered while a long turn runs', async () => {
  let typings = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const channel = createDiscordChannel({
    config: allowed,
    typingIntervalMs: 20,
    chat: async () => { await gate; return 'done'; },
  });
  const { msg } = fakeMessage({ channel: { id: 'dm-1', name: null, sendTyping: async () => { typings++; } } });
  const pending = channel.handleMessage(msg);
  await new Promise((r) => setTimeout(r, 90));
  release();
  await pending;
  assert.ok(typings >= 3, `expected >=3 typing triggers, got ${typings}`);
});

test('slash /ask defers and edits the reply; /new /model /thinking go to control', async () => {
  const calls = [];
  const controlCalls = [];
  const channel = createDiscordChannel({
    config: allowed,
    models: [{ id: 'inkling-unbound-v3-polystrata', label: 'Inkling 2 Mini Unbound' }],
    chat: async (req) => { calls.push(req); return 'slash answer'; },
    control: async (req) => {
      controlCalls.push(req);
      if (req.name === 'model') return { text: 'Model switched.', presence: 'Inkling 2 Mini Unbound' };
      if (req.name === 'thinking') return { text: 'Reasoning: because.' };
      return { text: 'Fresh session started.' };
    },
  });
  const events = [];
  const interaction = {
    id: 'ix-1',
    isChatInputCommand: () => true,
    commandName: 'ask',
    options: { getString: () => 'capital of France?' },
    user: { id: 'user-1', username: 'owner' },
    channelId: 'dm-9',
    guild: null,
    channel: { id: 'dm-9', name: null },
    createdTimestamp: 1735689600000,
    deferReply: async () => events.push('defer'),
    editReply: async (payload) => { events.push(`edit:${contentOf(payload)}`); return fakeSent(); },
    followUp: async (payload) => { events.push(`follow:${contentOf(payload)}`); return fakeSent(); },
  };
  assert.equal((await channel.handleInteraction(interaction)).handled, true);
  assert.equal(calls[0].text, 'capital of France?');
  assert.deepEqual(events, ['defer', 'edit:slash answer']);

  const mkControl = (commandName, options) => ({
    id: `ix-${commandName}`,
    isChatInputCommand: () => true,
    commandName,
    options,
    user: { id: 'user-1', username: 'owner' },
    channelId: 'dm-9',
    guild: null,
    channel: { id: 'dm-9', name: null },
    deferReply: async () => {},
    editReply: async (payload) => { events.push(`${commandName}:${contentOf(payload)}`); },
    followUp: async () => {},
  });
  await channel.handleInteraction(mkControl('new', {}));
  await channel.handleInteraction(mkControl('model', { getString: () => 'inkling-unbound-v3-polystrata' }));
  await channel.handleInteraction(mkControl('thinking', { getSubcommand: () => 'show' }));
  assert.deepEqual(controlCalls.map((c) => c.name), ['new', 'model', 'thinking']);
  assert.equal(controlCalls[1].args.profile, 'inkling-unbound-v3-polystrata');
  assert.equal(controlCalls[2].args.mode, 'show');
  assert.ok(events.includes('model:Model switched.'));
  assert.ok(events.includes('thinking:Reasoning: because.'));
});

test('regenerate button and 🔄 reaction replace the answer in place', async () => {
  let round = 0;
  const channel = createDiscordChannel({
    config: allowed,
    chat: async () => `answer ${++round}`,
  });
  const { msg, sentObjs } = fakeMessage({ id: 'msg-regen' });
  await channel.handleMessage(msg);
  const replyObj = sentObjs[0];
  assert.equal(replyObj.reactions.includes('🔄'), true);
  const button = {
    isButton: () => true,
    customId: 'ramo:regen:msg-regen',
    user: { id: 'user-1', username: 'owner' },
    deferUpdate: async () => {},
  };
  assert.equal((await channel.handleInteraction(button)).handled, true);
  assert.equal(replyObj.edits.length, 1);
  assert.equal(contentOf(replyObj.edits[0]), 'answer 2');
  const reaction = { emoji: { name: '🔄' }, message: { id: replyObj.id } };
  assert.equal((await channel.handleMessageReaction(reaction, { id: 'user-1', username: 'owner' })).handled, true);
  assert.equal(contentOf(replyObj.edits.at(-1)), 'answer 3');
});

test('regenerate drops the old turn from history before re-asking (true redo)', async () => {
  const order = [];
  let round = 0;
  const channel = createDiscordChannel({
    config: allowed,
    chat: async () => { order.push(`chat${++round}`); return { text: `answer ${round}`, meta: { beforeEntryId: round === 1 ? 'entry-1' : 'entry-2' } }; },
    onTurnDeleted: async (exchange) => { order.push(`drop:${exchange.meta.beforeEntryId}`); },
  });
  const { msg, sentObjs } = fakeMessage({ id: 'msg-redo' });
  await channel.handleMessage(msg);
  const button = {
    isButton: () => true,
    customId: 'ramo:regen:msg-redo',
    user: { id: 'user-1', username: 'owner' },
    deferUpdate: async () => {},
  };
  await channel.handleInteraction(button);
  assert.deepEqual(order, ['chat1', 'drop:entry-1', 'chat2']);
  assert.equal(contentOf(sentObjs[0].edits.at(-1)), 'answer 2');
});

test('editing the user message regenerates and edits the reply in place', async () => {
  const calls = [];
  const channel = createDiscordChannel({
    config: allowed,
    chat: async (req) => { calls.push(req.text); return `ans:${req.text}`; },
  });
  const { msg, sentObjs } = fakeMessage({ id: 'msg-edit', content: 'first wording' });
  await channel.handleMessage(msg);
  const edited = { ...msg, content: 'second wording' };
  const result = await channel.handleMessageUpdate(edited, msg);
  assert.equal(result.handled, true);
  assert.deepEqual(calls, ['first wording', 'second wording']);
  assert.equal(contentOf(sentObjs[0].edits.at(-1)), 'ans:second wording');
});

test('deleting the user message deletes Ramo reply and drops the turn (host hook)', async () => {
  const dropped = [];
  const channel = createDiscordChannel({
    config: allowed,
    chat: async () => ({ text: 'answer', meta: { beforeEntryId: 'entry-42' } }),
    onTurnDeleted: async (exchange) => { dropped.push(exchange); },
  });
  const { msg, sentObjs } = fakeMessage({ id: 'msg-del' });
  await channel.handleMessage(msg);
  const result = await channel.handleMessageDelete({ id: 'msg-del' });
  assert.equal(result.reason, 'turn-deleted');
  assert.equal(sentObjs[0].deleted, true);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].meta.beforeEntryId, 'entry-42');
  // Deleting Ramo's own reply afterwards is a no-op for the session (never a reset).
  assert.equal((await channel.handleMessageDelete({ id: sentObjs[0].id })).handled, false);
});

test('receipt sent outside deliver() is attached and deleted with the prompt', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const channel = createDiscordChannel({ config: allowed, chat: async () => { await gate; return 'answer'; } });
  const { msg } = fakeMessage({ id: 'msg-attach' });
  const pending = channel.handleMessage(msg);
  await new Promise((r) => setTimeout(r, 20));
  const receipt = { id: 'receipt-1', deleted: false, async delete() { this.deleted = true; } };
  assert.equal(channel.attachExternalSent('dm:user-1', [{ id: 'receipt-1', delete: async () => receipt.delete() }]), true);
  const delPromise = channel.handleMessageDelete({ id: 'msg-attach', channelId: 'dm-1' });
  release();
  await pending;
  const del = await delPromise;
  assert.equal(del.reason, 'turn-deleted');
  assert.equal(receipt.deleted, true);
});

test('prompt deletion also removes untracked replies found by reference', async () => {
  const orphan = {
    id: 'reply-x', author: { id: 'bot-1' }, reference: { messageId: 'msg-fb' }, components: [], createdTimestamp: 1,
    deleted: false, async delete() { this.deleted = true; },
  };
  const fakeChannel = {
    id: 'dm-1',
    messages: { fetch: async (arg) => (arg && arg.limit ? new Map([['reply-x', orphan]]) : null) },
  };
  const client = {
    user: { id: 'bot-1', tag: 'Ramo#6443', setPresence: async () => {} },
    on: () => {},
    login: async () => 'ok',
    channels: { fetch: async () => fakeChannel, cache: new Map() },
  };
  const channel = createDiscordChannel({
    config: allowed,
    clientFactory: () => client,
    chat: async () => ({ text: 'answer', meta: { beforeEntryId: 'entry-fb' } }),
  });
  assert.equal(await channel.start(), true);
  const { msg } = fakeMessage({ id: 'msg-fb' });
  await channel.handleMessage(msg);
  const result = await channel.handleMessageDelete({ id: 'msg-fb', channelId: 'dm-1' });
  assert.equal(result.reason, 'turn-deleted');
  assert.equal(orphan.deleted, true);
  await channel.stop();
});

test('/clear deletes Ramo messages in the channel and confirms', async () => {
  const bulkCalls = [];
  const botMsg = (id) => ({ id, author: { id: 'bot-1' }, deleted: false, async delete() { this.deleted = true; } });
  const b1 = botMsg('b1');
  const b2 = botMsg('b2');
  const userMsg = { id: 'u1', author: { id: 'user-1' } };
  const listed = new Map([['b1', b1], ['u1', userMsg], ['b2', b2]]);
  const fakeChannel = {
    id: 'dm-1',
    messages: { fetch: async () => listed },
    bulkDelete: async (msgs) => { bulkCalls.push(msgs.map((m) => m.id)); return new Map(msgs.map((m) => [m.id, m])); },
  };
  const client = {
    user: { id: 'bot-1', tag: 'Ramo#6443', setPresence: async () => {} },
    on: () => {},
    login: async () => 'ok',
    channels: { fetch: async () => fakeChannel, cache: new Map() },
  };
  const channel = createDiscordChannel({ config: allowed, chat: async () => 'x', clientFactory: () => client });
  assert.equal(await channel.start(), true);
  const edits = [];
  const interaction = {
    id: 'ix-clear',
    isChatInputCommand: () => true,
    commandName: 'clear',
    options: {},
    user: { id: 'user-1', username: 'owner' },
    channelId: 'dm-1',
    guild: null,
    channel: { id: 'dm-1' },
    deferReply: async () => {},
    editReply: async (payload) => { edits.push(contentOf(payload)); },
  };
  const result = await channel.handleInteraction(interaction);
  assert.equal(result.handled, true);
  assert.equal(result.deleted, 2);
  assert.deepEqual(bulkCalls.flat().sort(), ['b1', 'b2']);
  assert.deepEqual(edits, ['Cleared 2 Ramo message(s) from this chat.']);
  await channel.stop();
});

test('/stop bypasses the busy session queue and reaches control immediately', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const controlCalls = [];
  const channel = createDiscordChannel({
    config: allowed,
    typingIntervalMs: 0,
    chat: async () => { await gate; return 'slow answer'; },
    control: async (req) => { controlCalls.push(req.name); return { text: 'Stopped.' }; },
  });
  const { msg } = fakeMessage({ id: 'msg-stop', content: 'long task' });
  const pending = channel.handleMessage(msg);
  await new Promise((r) => setTimeout(r, 30));
  const edits = [];
  const interaction = {
    id: 'ix-stop',
    isChatInputCommand: () => true,
    commandName: 'stop',
    options: {},
    user: { id: 'user-1', username: 'owner' },
    channelId: 'dm-1',
    guild: null,
    channel: { id: 'dm-1' },
    deferReply: async () => {},
    editReply: async (payload) => { edits.push(contentOf(payload)); },
  };
  const result = await channel.handleInteraction(interaction);
  assert.equal(result.handled, true);
  assert.deepEqual(controlCalls, ['stop'], 'control ran while the chat work was still gated');
  assert.deepEqual(edits, ['Stopped.']);
  release();
  await pending;
  await channel.stop();
});

test('image attachments are passed through as vision input', async () => {
  const calls = [];
  const channel = createDiscordChannel({ config: allowed, chat: async (req) => { calls.push(req); return 'nice picture'; } });
  const attachments = new Map([['1', { url: 'https://cdn.example/x.png', contentType: 'image/png', name: 'x.png', size: 10 }]]);
  const { msg } = fakeMessage({ attachments, content: 'what is this?' });
  await channel.handleMessage(msg);
  assert.equal(calls[0].images.length, 1);
  assert.equal(calls[0].images[0].url, 'https://cdn.example/x.png');
});

test('slash command definitions carry user-install contexts and model choices', () => {
  const commands = buildDiscordCommands(discord, [{ id: 'inkling-unbound-v3-polystrata', label: 'Inkling 2 Mini Unbound' }]);
  assert.deepEqual(commands.map((c) => c.name), ['chats', 'switch', 'current', 'tasks', 'status', 'resume', 'ask', 'new', 'redo', 'model', 'thinking', 'clear', 'stop', 'unload']);
  for (const command of commands) {
    assert.deepEqual(command.integration_types, [0, 1]); // GuildInstall + UserInstall
    assert.deepEqual(command.contexts, [0, 1, 2]); // Guild + BotDM + PrivateChannel
  }
  const model = commands.find((c) => c.name === 'model');
  assert.equal(model.options.length, 1); // one option carrying all choices (duplicate option names are rejected by Discord)
  assert.equal(model.options[0].choices[0].value, 'inkling-unbound-v3-polystrata');
  const thinking = commands.find((c) => c.name === 'thinking');
  assert.deepEqual(thinking.options.map((o) => o.name), ['show', 'on', 'off']);
});

test('unconfigured channel never builds a client (no gateway connection)', async () => {
  let built = 0;
  const channel = createDiscordChannel({
    config: loadDiscordConfig({ configPath: '', env: {} }),
    clientFactory: () => { built++; return {}; },
    chat: async () => 'x',
  });
  assert.equal(await channel.start(), false);
  assert.equal(built, 0);
  assert.equal(channel.status().configured, false);
});

test('same-session asks are serialised (one generation at a time)', async () => {
  const order = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const channel = createDiscordChannel({
    config: allowed,
    typingIntervalMs: 0,
    chat: async (req) => {
      order.push(`start:${req.text}`);
      if (req.text === 'first') await gate;
      order.push(`end:${req.text}`);
      return `answer ${req.text}`;
    },
  });
  const p1 = channel.handleMessage(fakeMessage({ content: 'first' }).msg);
  await new Promise((r) => setTimeout(r, 30));
  const p2 = channel.handleMessage(fakeMessage({ id: 'msg-2', content: 'second' }).msg);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(order, ['start:first']);
  release();
  await Promise.all([p1, p2]);
  assert.deepEqual(order, ['start:first', 'end:first', 'start:second', 'end:second']);
});

test('proactive sends reach a DM (createDM) and a guild channel without any inbound message', async () => {
  const dmSent = [];
  const guildSent = [];
  const client = {
    user: { id: 'bot-1', tag: 'Ramo#6443', setPresence: async () => {} },
    on: () => {},
    login: async () => 'ok',
    users: { fetch: async (id) => ({ id, createDM: async () => ({ send: async (p) => { dmSent.push(p); } }) }) },
    channels: { fetch: async (id) => ({ id, send: async (p) => { guildSent.push(p); } }) },
  };
  const channel = createDiscordChannel({ config: allowed, chat: async () => 'x', clientFactory: () => client });
  assert.equal(await channel.start(), true);
  assert.deepEqual(parseDiscordSessionKey('dm:user-1'), { kind: 'dm', userId: 'user-1' });
  assert.deepEqual(parseDiscordSessionKey('guild:g1:c9'), { kind: 'guild', guildId: 'g1', channelId: 'c9' });
  assert.equal(parseDiscordSessionKey('nonsense'), null);
  const r1 = await channel.sendProactive('dm:user-1', 'Reminder: stretch your legs.');
  assert.equal(r1.sent, true);
  assert.deepEqual(dmSent.map(contentOf), ['Reminder: stretch your legs.']);
  const r2 = await channel.sendProactive('guild:g1:c9', 'Standup notes are ready.');
  assert.equal(r2.sent, true);
  assert.deepEqual(guildSent.map(contentOf), ['Standup notes are ready.']);
  assert.equal((await channel.sendProactive('bogus', 'hi')).sent, false);
  await channel.stop();
});

test('outbox watcher delivers complete lines only and never replays old entries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-outbox-'));
  const file = path.join(dir, 'discord-outbox.jsonl');
  appendDiscordOutbox(dir, { sessionKey: 'dm:user-1', text: 'old entry' });
  const sent = [];
  const watcher = createDiscordOutboxWatcher({ file, send: async (entry) => { sent.push(entry); } });
  watcher.start(); // starts at end of file: the old entry is not replayed
  await watcher.pollNow();
  assert.equal(sent.length, 0);
  appendDiscordOutbox(dir, { sessionKey: 'dm:user-1', text: 'fresh reminder' });
  await watcher.pollNow();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'fresh reminder');
  // partial line is held until completed
  fs.appendFileSync(file, '{"sessionKey":"dm:user-1","text":"par');
  await watcher.pollNow();
  assert.equal(sent.length, 1);
  fs.appendFileSync(file, 'tial"}\n');
  await watcher.pollNow();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].text, 'partial');
  watcher.stop();
});

test('exchanges persist across restarts: delete still removes Ramo replies in a new process', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-exchanges-'));
  const file = path.join(dir, 'discord-exchanges.json');
  const first = createDiscordChannel({ config: allowed, exchangesFile: file, chat: async () => 'persisted answer' });
  const { msg, sentObjs } = fakeMessage({ id: 'msg-persist' });
  await first.handleMessage(msg);
  assert.equal(fs.existsSync(file), true);
  // Simulate a gateway restart: a fresh channel instance loads the file.
  const replyObj = sentObjs[0];
  const fakeChannel = {
    id: 'dm-1',
    messages: { fetch: async (id) => (id === replyObj.id ? replyObj : null) },
    sendTyping: async () => {},
  };
  const client = {
    user: { id: 'bot-1', tag: 'Ramo#6443', setPresence: async () => {} },
    on: () => {},
    login: async () => 'ok',
    channels: { fetch: async () => fakeChannel, cache: new Map() },
  };
  const second = createDiscordChannel({ config: allowed, exchangesFile: file, chat: async () => 'x', clientFactory: () => client });
  assert.equal(await second.start(), true);
  const result = await second.handleMessageDelete({ id: 'msg-persist', channelId: 'dm-1' });
  assert.equal(result.reason, 'turn-deleted');
  assert.equal(replyObj.deleted, true);
  await second.stop();
});

test('delete fallback finds Ramo replies by reference when no exchange is tracked', async () => {
  const orphan = {
    id: 'reply-orphan',
    author: { id: 'bot-1' },
    reference: { messageId: 'msg-gone' },
    components: [],
    deleted: false,
    async delete() { this.deleted = true; },
  };
  const fakeChannel = {
    id: 'dm-1',
    messages: { fetch: async () => new Map([['reply-orphan', orphan]]) },
  };
  const client = {
    user: { id: 'bot-1', tag: 'Ramo#6443', setPresence: async () => {} },
    on: () => {},
    login: async () => 'ok',
    channels: { fetch: async () => fakeChannel, cache: new Map() },
  };
  const channel = createDiscordChannel({ config: allowed, chat: async () => 'x', clientFactory: () => client });
  assert.equal(await channel.start(), true);
  const result = await channel.handleMessageDelete({ id: 'msg-gone', channelId: 'dm-1' });
  assert.equal(result.reason, 'fallback-cleaned');
  assert.equal(orphan.deleted, true);
  await channel.stop();
});

test('orphan sweep deletes replies whose original is gone and drops their exchange', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-sweep-'));
  const file = path.join(dir, 'discord-exchanges.json');
  const first = createDiscordChannel({ config: allowed, exchangesFile: file, chat: async () => ({ text: 'orphan answer', meta: { beforeEntryId: 'entry-9' } }) });
  const { msg, sentObjs } = fakeMessage({ id: 'msg-sweep' });
  await first.handleMessage(msg);
  const replyObj = sentObjs[0];
  replyObj.reference = { messageId: 'msg-sweep' };
  const keepMsg = { id: 'keep-1', author: { id: 'bot-1' }, reference: { messageId: 'user-keep' }, deleted: false, async delete() { this.deleted = true; } };
  const userKeep = { id: 'user-keep', author: { id: 'user-1' } };
  const listed = new Map([['r1', replyObj], ['r2', keepMsg], ['u1', userKeep]]);
  const fakeChannel = {
    id: 'dm-1',
    messages: {
      fetch: async (arg) => {
        if (arg && arg.limit) return listed;
        if (arg === 'msg-sweep') { const e = new Error('Unknown Message'); e.code = 10008; throw e; }
        return replyObj;
      },
    },
    sendTyping: async () => {},
  };
  const dropped = [];
  const client = {
    user: { id: 'bot-1', tag: 'Ramo#6443', setPresence: async () => {} },
    on: () => {},
    login: async () => 'ok',
    channels: { fetch: async () => fakeChannel, cache: new Map() },
  };
  const second = createDiscordChannel({
    config: allowed,
    exchangesFile: file,
    chat: async () => 'x',
    clientFactory: () => client,
    onTurnDeleted: async (ex) => { dropped.push(ex.id); },
  });
  assert.equal(await second.start(), true);
  const result = await second.sweepOrphans();
  assert.equal(replyObj.deleted, true);
  assert.equal(keepMsg.deleted, false);
  assert.deepEqual(dropped, ['msg-sweep']);
  assert.ok(result.swept >= 1);
  await second.stop();
});

test('deleting the latest message reverts (redoable) and /redo restores it', async () => {
  const controlCalls = [];
  const resent = [];
  const fakeChannel = {
    id: 'dm-1',
    send: async (payload) => { resent.push(payload); return fakeSent(); },
    sendTyping: async () => {},
  };
  const client = {
    user: { id: 'bot-1', tag: 'Ramo#6443', setPresence: async () => {} },
    on: () => {},
    login: async () => 'ok',
    channels: { fetch: async () => fakeChannel, cache: new Map() },
  };
  const channel = createDiscordChannel({
    config: allowed,
    clientFactory: () => client,
    chat: async () => ({ text: 'answer one', meta: { beforeEntryId: 'pre-1', userEntryId: 'u-1' } }),
    control: async (req) => { controlCalls.push(req); return { text: 'Restored.' }; },
    onTurnDeleted: async () => ({ redoEntryId: 'tip-9', reverted: true }),
  });
  assert.equal(await channel.start(), true);
  const { msg, sentObjs } = fakeMessage({ id: 'msg-redo-flow' });
  await channel.handleMessage(msg);
  const del = await channel.handleMessageDelete({ id: 'msg-redo-flow', channelId: 'dm-1' });
  assert.equal(del.reason, 'turn-reverted');
  assert.equal(sentObjs[0].deleted, true);
  assert.equal(channel.exchanges().has('msg-redo-flow'), true);
  const interaction = {
    id: 'ix-redo',
    isChatInputCommand: () => true,
    commandName: 'redo',
    options: { getString: () => null, getSubcommand: () => '' },
    user: { id: 'user-1', username: 'owner' },
    channelId: 'dm-1',
    guild: null,
    channel: fakeChannel,
    deferReply: async () => {},
    editReply: async () => {},
    followUp: async () => {},
  };
  const r = await channel.handleInteraction(interaction);
  assert.equal(r.handled, true);
  assert.equal(controlCalls[0].args.redoEntryId, 'tip-9');
  assert.equal(resent.length, 1);
  assert.equal(contentOf(resent[0]), 'answer one');
  assert.equal(channel.exchanges().get('msg-redo-flow').meta.redoEntryId, undefined);
  await channel.stop();
});

test('fetchHistoryFor groups the owner turns with Ramo replies (DM)', async () => {
  const msgs = [
    { id: 'm3', author: { id: 'bot-1', username: 'Ramo' }, content: 'answer two', reference: { messageId: 'm2' }, createdTimestamp: 3000, attachments: new Map() },
    { id: 'm2', author: { id: 'user-1', username: 'owner' }, content: 'second question', createdTimestamp: 2000, attachments: new Map() },
    { id: 'm1', author: { id: 'user-1', username: 'owner' }, content: 'first question', createdTimestamp: 1000, attachments: new Map() },
    { id: 'm4', author: { id: 'bot-1', username: 'Ramo' }, content: 'answer one', reference: { messageId: 'm1' }, createdTimestamp: 1500, attachments: new Map() },
  ];
  const fakeChannel = {
    id: 'dm-1',
    name: null,
    guild: null,
    messages: {
      fetch: async ({ limit, before }) => {
        let list = msgs;
        if (before) {
          const at = list.findIndex((m) => m.id === before);
          list = at >= 0 ? list.slice(at + 1) : [];
        }
        return new Map(list.slice(0, limit).map((m) => [m.id, m]));
      },
    },
  };
  const client = {
    user: { id: 'bot-1', tag: 'Ramo#6443', setPresence: async () => {} },
    on: () => {},
    login: async () => 'ok',
    users: { fetch: async () => ({ createDM: async () => fakeChannel }) },
    channels: { fetch: async () => fakeChannel, cache: new Map() },
  };
  const channel = createDiscordChannel({ config: allowed, chat: async () => 'x', clientFactory: () => client });
  assert.equal(await channel.start(), true);
  const history = await channel.fetchHistoryFor('dm:user-1');
  assert.deepEqual(history.turns.map((t) => t.id), ['m1', 'm2']);
  assert.equal(history.turns[0].replyText, 'answer one');
  assert.equal(history.turns[1].replyText, 'answer two');
  assert.deepEqual(history.botMessages.map((b) => b.id), ['m4', 'm3']);
  await channel.stop();
});

test('outbox watcher resumes from a persisted offset (no replay, no loss across restarts)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-outbox-offset-'));
  const file = path.join(dir, 'discord-outbox.jsonl');
  const offsetFile = path.join(dir, 'discord-outbox.offset');
  appendDiscordOutbox(dir, { sessionKey: 'dm:user-1', text: 'before first run' });
  const sent1 = [];
  const w1 = createDiscordOutboxWatcher({ file, offsetFile, send: async (e) => { sent1.push(e.text); } });
  w1.start();
  await w1.pollNow();
  assert.deepEqual(sent1, []); // first run anchors at EOF: history not replayed
  appendDiscordOutbox(dir, { sessionKey: 'dm:user-1', text: 'live one' });
  await w1.pollNow();
  assert.deepEqual(sent1, ['live one']);
  w1.stop();
  appendDiscordOutbox(dir, { sessionKey: 'dm:user-1', text: 'written while down' });
  const sent2 = [];
  const w2 = createDiscordOutboxWatcher({ file, offsetFile, send: async (e) => { sent2.push(e.text); } });
  w2.start();
  await w2.pollNow();
  assert.deepEqual(sent2, ['written while down']); // resumed, not replayed, not lost
  w2.stop();
});

test('busy tracker follows agent_start / agent_settled on the shared service', async () => {
  const service = new EventEmitter();
  const tracker = createBusyTracker(service);
  assert.equal(await tracker.waitIdle(50), true);
  service.emit('event', { type: 'agent_start' });
  const waiting = tracker.waitIdle(1000);
  service.emit('event', { type: 'agent_settled' });
  assert.equal(await waiting, true);
});

test('presence follows work: dnd while generating, online afterwards, invisible when stopped', async () => {
  const seen = [];
  const client = {
    user: { id: 'bot-1', tag: 'Ramo#6443', setPresence: async (value) => { seen.push({ status: value.status, name: value.activities?.[0]?.name }); } },
    on: () => {},
    login: async () => 'ok',
    channels: { fetch: async () => null, cache: new Map() },
  };
  const channel = createDiscordChannel({
    config: allowed,
    presenceText: 'Qwen 4 35B (Basalt)',
    clientFactory: () => client,
    chat: async () => 'answer',
  });
  assert.equal(await channel.start(), true);
  const { msg } = fakeMessage({ id: 'msg-presence', content: 'do the thing' });
  await channel.handleMessage(msg);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await channel.stop();
  const working = seen.find((entry) => /^Working/.test(entry.name));
  const idle = seen.find((entry) => /^Idle/.test(entry.name));
  assert.equal(working?.status, 'dnd', JSON.stringify(seen));
  assert.equal(idle?.status, 'online', JSON.stringify(seen));
  assert.match(working?.name || '', /Qwen 4 35B/);
  assert.deepEqual(channel.status().presence, { status: 'invisible', text: '' }, 'stopped bot reports invisible/offline presence');
});

test('fetchMessageReactions returns the owner and others thumbs up/down user ids', async () => {
  const message = {
    id: 'm1',
    reactions: {
      cache: new Map([
        ['👍', { users: { fetch: async () => new Map([['user-1', {}], ['someone-else', {}]]) } }],
        ['👎', { users: { fetch: async () => new Map([['user-1', {}]]) } }],
        ['🔥', { users: { fetch: async () => new Map([['user-1', {}]]) } }],
      ]),
    },
  };
  const dmChannel = { id: 'dm-chan', messages: { fetch: async () => message } };
  const client = {
    user: { id: 'bot-1', tag: 'Ramo#6443', setPresence: async () => {} },
    on: () => {},
    login: async () => 'ok',
    users: { fetch: async (id) => ({ id, createDM: async () => dmChannel }) },
    channels: { fetch: async () => dmChannel, cache: new Map() },
  };
  const channel = createDiscordChannel({ config: allowed, clientFactory: () => client, chat: async () => 'ok' });
  assert.equal(await channel.start(), true);
  const reactions = await channel.fetchMessageReactions('dm:user-1', 'm1');
  assert.deepEqual(reactions.up.sort(), ['someone-else', 'user-1']);
  assert.deepEqual(reactions.down, ['user-1']);
  await channel.stop();
});
