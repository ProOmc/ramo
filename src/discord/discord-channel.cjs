'use strict';
/**
 * Ramo Discord channel — another frontend to the SAME agent, like the web
 * window and the desktop window: same kernel worker, same shared chats and
 * memory under %APPDATA%\Ramo\work, same local models. the owner DMs the bot
 * 1:1 or mentions it in a guild channel.
 *
 * Sessions (the owner’s Dec 6 logistics): ONE Ramo session per place — a DM is
 * keyed by the user's Discord id, a guild channel by (guild id, channel
 * id). Separate histories, one shared markdown memory across all of them
 * (the host wiring opens Discord sessions with shared memory, exactly like
 * web/desktop chats). Deleting Discord messages never resets a session;
 * `/new` is the explicit fresh start. (Deleting one user message deletes
 * Ramo's reply to it and drops that turn via the host's onTurnDeleted.)
 *
 * Access: allowlist only. `loadDiscordConfig` reads `discord.allowlist`
 * (user ids, or explicit `name:<username>` entries) from the local config
 * — empty means NOBODY is answered, so the owner adds his own user id first.
 * The bot token lives in
 * the same local config (%APPDATA%\Ramo\api-providers.json, the built-in-
 * key store) or RAMO_DISCORD_TOKEN / RAMO_DISCORD_APP_ID env vars; empty
 * by default. A token is not consent to start. The token is never logged.
 *
 * Bot account only (discord.js gateway client). No self-bot / user-account
 * automation: banned by Discord, ruled out by the owner.
 */

const fs = require('node:fs');
const path = require('node:path');
const {readSettings} = require('../runtime/settings-store.cjs');
const { allAttachmentsOf, isImageAttachment, isAudioAttachment } = require('./discord-media.cjs');

const DISCORD_LIMIT = 2000;
const REGEN_CUSTOM_ID = 'ramo:regen:';
const REGEN_EMOJI = '🔄';

// A legacy token, including one supplied by the environment, does not
// opt this installation into an unattended connection on every launch.
function discordConfigFrom(section, env = process.env) {
  const raw = Array.isArray(section?.allowlist) ? section.allowlist
    : Array.isArray(section?.allowUserIds) ? section.allowUserIds : [];
  const saved = typeof section?.token === 'string' ? section.token.trim() : '';
  const token = String(env.RAMO_DISCORD_TOKEN || saved).trim();
  const users = env.RAMO_DISCORD_ALLOWLIST ? String(env.RAMO_DISCORD_ALLOWLIST).split(',') : raw;
  return {
    appId: String(env.RAMO_DISCORD_APP_ID || section?.appId || '').trim(),
    token, configured: token.length > 0, hasSavedToken: !!saved, enabled: section?.enabled === true,
    allowlist: users.map(value => String(value).trim()).filter(Boolean),
  };
}

function loadDiscordConfig({configPath, env, secretCodec} = {}) {
  try {
    const data = configPath ? readSettings(configPath, {secretCodec}) : {};
    return discordConfigFrom(data.discord, env);
  } catch {
    // No reliable opt-in or allowlist until settings are readable again.
    return discordConfigFrom(null, {});
  }
}

/** One session per place: DM by user id, guild channel by guild+channel. */
function sessionKeyFor({ userId, guildId, channelId }) {
  return guildId ? `guild:${guildId}:${channelId}` : `dm:${userId}`;
}

/** Inverse of sessionKeyFor, for proactive sends (reminders/automations). */
function parseDiscordSessionKey(key) {
  const value = String(key || '');
  if (value.startsWith('dm:')) return { kind: 'dm', userId: value.slice(3) };
  const parts = value.split(':');
  if (parts[0] === 'guild' && parts.length >= 3) return { kind: 'guild', guildId: parts[1], channelId: parts.slice(2).join(':') };
  return null;
}

/** Append one proactive Discord delivery to the shared outbox file. */
function appendDiscordOutbox(dataDir, entry) {
  const file = path.join(dataDir, 'discord-outbox.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ ...entry, at: entry.at || Date.now() }) + '\n');
  return file;
}

/**
 * Poll the outbox file and hand each complete JSON line to `send`.
 * Starts at the current end of file (old entries are never re-sent).
 */
function createDiscordOutboxWatcher({ file, send, intervalMs = 2000, log = () => {}, offsetFile = '' } = {}) {
  const nodeFs = fs;
  let offset = 0;
  let timer = null;
  let busy = false;
  let offsetLoaded = false;
  let generation = 0;
  if (offsetFile) {
    try { const saved = Number(fs.readFileSync(offsetFile, 'utf8').trim()); if (Number.isFinite(saved) && saved >= 0) { offset = Math.floor(saved); offsetLoaded = true; } } catch { /* first run: start() anchors at EOF */ }
  }
  const persistOffset = () => {
    if (!offsetFile) return;
    try { fs.mkdirSync(path.dirname(offsetFile), { recursive: true }); fs.writeFileSync(offsetFile, String(offset)); } catch { /* best-effort */ }
  };
  async function pollNow() {
    if (busy) return;
    const id = generation;
    busy = true;
    try {
      let size;
      try { size = nodeFs.statSync(file).size; } catch { return; }
      if (size < offset) offset = 0;
      if (size === offset) return;
      // Read a bounded window with a proper read loop (one readSync may
      // short-read), then deliver line by line: the persisted offset only
      // advances past an entry after its send was attempted, so a crash
      // mid-batch resumes at the first unsent entry instead of losing the
      // remainder of the batch.
      const MAX_READ = 1024 * 1024;
      const want = Math.min(size - offset, MAX_READ);
      const buffer = Buffer.alloc(want);
      const fd = nodeFs.openSync(file, 'r');
      let readTotal = 0;
      try {
        while (readTotal < want) {
          const n = nodeFs.readSync(fd, buffer, readTotal, want - readTotal, offset + readTotal);
          if (n <= 0) break;
          readTotal += n;
        }
      } finally { nodeFs.closeSync(fd); }
      const text = buffer.subarray(0, readTotal).toString('utf8');
      // Every segment except the last was newline-terminated in the buffer;
      // the last is a partial line (or the empty tail) and stays for the
      // next poll. The offset advances per entry, after its send attempt.
      const segments = text.split('\n');
      // A stop or credential change may interrupt an in-flight delivery.
      // Leave the remaining entries untouched until a later explicit Start.
      for (let i = 0; i < segments.length - 1 && id === generation; i++) {
        const line = segments[i];
        if (line.trim()) {
          try {
            const entry = JSON.parse(line);
            await send(entry);
          } catch (error) {
            log('discord outbox entry failed:', String(error?.message || error).split('\n')[0]);
            // Dead-letter: preserve the failed entry for inspection instead
            // of losing it when the offset advances past it.
            try { nodeFs.appendFileSync(file.replace(/\.jsonl$/i, '.dead.jsonl'), `${JSON.stringify({ entry: line, error: String(error?.message || error), at: Date.now() })}\n`); } catch {}
          }
        }
        offset += Buffer.byteLength(line) + 1;
        persistOffset();
      }
    } catch (error) {
      log('discord outbox watch failed:', String(error?.message || error).split('\n')[0]);
    } finally {
      busy = false;
    }
  }
  return {
    start() {
      if (!offsetFile) {
        try { offset = nodeFs.statSync(file).size; } catch { offset = 0; }
      } else if (!offsetLoaded) {
        try { offset = nodeFs.statSync(file).size; } catch { offset = 0; }
        persistOffset();
      } else {
        // Resume from the persisted offset; clamp if the file was truncated.
        try { if (offset > nodeFs.statSync(file).size) offset = 0; } catch { offset = 0; }
      }
      if (!timer) { timer = setInterval(() => { void pollNow(); }, intervalMs); timer.unref?.(); }
      void pollNow();
    },
    stop() { generation++; if (timer) { clearInterval(timer); timer = null; } },
    pollNow,
  };
}

/**
 * Split a reply into Discord-sized chunks at paragraph boundaries first,
 * then sentence ends — never mid-sentence when a boundary exists within
 * the limit. (A single over-limit sentence still hard-wraps; the full
 * text always remains in the Ramo chat and, for very long answers, in
 * the attached .md file.)
 */
function splitDiscordText(text, limit = DISCORD_LIMIT) {
  const value = String(text ?? '');
  if (!value) return [];
  if (value.length <= limit) return [value];
  const chunks = [];
  let rest = value;
  while (rest.length > limit) {
    const head = rest.slice(0, limit);
    let cut = head.lastIndexOf('\n\n');
    if (cut < limit * 0.35) cut = head.lastIndexOf('\n');
    if (cut < limit * 0.35) {
      const sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
      cut = sentence > 0 ? sentence + 1 : -1;
    }
    if (cut < limit * 0.35) cut = head.lastIndexOf(' ');
    if (cut <= 0) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

/**
 * Wrap bare URLs in angle brackets so Discord suppresses its link-preview
 * embeds (Discord renders <https://…> as a plain, embed-free link).
 * Already-wrapped URLs, masked markdown links and inline code are left
 * untouched. Applied at Discord send time only — stored text stays clean.
 */
function suppressDiscordLinkEmbeds(text) {
  const value = String(text ?? '');
  if (!value.includes('http')) return value;
  const protectedSpans = [];
  const protect = (match) => {
    const token = `\u0001${protectedSpans.length}\u0002`;
    protectedSpans.push(match);
    return token;
  };
  let out = value
    .replace(/`[^`\n]*`/g, protect)
    .replace(/\[[^\]\n]*\]\((?:https?:\/\/[^\s)]+)\)/gi, protect)
    .replace(/<https?:\/\/[^>\s]+>/gi, protect);
  out = out.replace(/https?:\/\/[^\s<>]+/gi, (match) => {
    let core = match;
    let suffix = '';
    // Sentence punctuation stuck to the end of a bare URL is prose, not URL.
    while (core.length > 0 && /[.,;:!?*]$/.test(core)) { suffix = core.slice(-1) + suffix; core = core.slice(0, -1); }
    // Unbalanced closers belong to the surrounding prose/markdown.
    for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
      while (core.endsWith(close) && core.split(close).length - 1 > core.split(open).length - 1) {
        suffix = close + suffix;
        core = core.slice(0, -1);
      }
    }
    return `<${core}>${suffix}`;
  });
  return out.replace(/\u0001(\d+)\u0002/g, (_m, i) => protectedSpans[Number(i)] ?? _m);
}

/**
 * In a guild the bot only answers when addressed: a bot mention, or the
 * plain-text `/ask …` fallback. Returns the text for Ramo, or null.
 */
function guildAddressedText(content, botUserId) {
  const raw = String(content || '');
  const mention = botUserId ? new RegExp(`<@!?${botUserId}>`) : null;
  if (mention && mention.test(raw)) {
    return raw.replace(mention, '').replace(/<@!?\d+>/g, '').trim();
  }
  const slash = raw.trim().match(/^\/ask\s+([\s\S]+)$/);
  return slash ? slash[1].trim() : null;
}

/** Image attachments on a Discord message -> vision inputs for the host. */
function imageAttachmentsOf(message) {
  const attachments = message?.attachments;
  let rows = [];
  if (Array.isArray(attachments)) rows = attachments;
  else if (attachments && typeof attachments.values === 'function') rows = [...attachments.values()];
  else if (attachments && typeof attachments === 'object') rows = Object.values(attachments);
  return rows
    .filter((item) => item?.url && (String(item.contentType || '').startsWith('image/')
      || /\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i.test(String(item.name || item.url))))
    .map((item) => ({
      url: String(item.url),
      contentType: String(item.contentType || 'image/png'),
      name: String(item.name || 'image'),
      size: Number(item.size || 0),
    }));
}

/** Track "a turn is running" on the shared service so Discord asks wait. */
function createBusyTracker(service) {
  let active = 0;
  const waiters = new Set();
  const releaseAll = () => {
    active = 0;
    for (const waiter of [...waiters]) waiter(true);
  };
  const settleOne = () => {
    active = Math.max(0, active - 1);
    if (active === 0) for (const waiter of [...waiters]) waiter(true);
  };
  service.on?.('event', (event) => {
    if (event?.type === 'agent_start') active += 1;
    else if (event?.type === 'agent_settled') settleOne();
    else if (event?.type === 'worker_exit') releaseAll();
  });
  return {
    busy: () => active > 0,
    waitIdle: async (timeoutMs = 30 * 60 * 1000) => {
      if (active === 0) return true;
      return new Promise((resolve) => {
        let done = false;
        const waiter = (value) => {
          if (done) return;
          done = true;
          waiters.delete(waiter);
          clearTimeout(timer);
          resolve(value);
        };
        const timer = setTimeout(() => waiter(false), timeoutMs);
        timer.unref?.();
        waiters.add(waiter);
      });
    },
  };
}

/** Slash commands: /ask, /new, /redo, /model, /thinking, /clear, /stop, /unload — user-installable. */
function buildDiscordCommands(discord, models = []) {
  const base = (name, description) => new discord.SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    // User-installable too: works in DMs and in servers the owner is already
    // in, without a server invite for the bot account itself.
    .setIntegrationTypes([discord.ApplicationIntegrationType.GuildInstall, discord.ApplicationIntegrationType.UserInstall])
    .setContexts([discord.InteractionContextType.Guild, discord.InteractionContextType.BotDM, discord.InteractionContextType.PrivateChannel]);
  const ask = base('ask', 'Ask Ramo (your local assistant on the owner\'s PC)')
    .addStringOption((option) => option.setName('text').setDescription('What to ask Ramo').setRequired(true));
  const fresh = base('new', 'Start a fresh Ramo session in this Discord chat');
  const redo = base('redo', 'Restore the last deleted/reverted turn (undo a deletion)');
  const model = base('model', 'Switch the model for this Discord session')
    .addStringOption((option) => {
      option.setName('profile').setDescription('Model profile').setRequired(true);
      const choices = models.slice(0, 25).map((item) => ({ name: String(item.label || item.id).slice(0, 100), value: String(item.id).slice(0, 100) }));
      if (choices.length) option.addChoices(...choices);
      return option;
    });
  const thinking = base('thinking', 'Show the last reasoning, or toggle thinking for this session')
    .addSubcommand((option) => option.setName('show').setDescription('Show the reasoning behind the last answer'))
    .addSubcommand((option) => option.setName('on').setDescription('Turn thinking on for this session'))
    .addSubcommand((option) => option.setName('off').setDescription('Turn thinking off for this session'));
  const clear = base('clear', 'Delete Ramo\'s visible messages in this Discord chat');
  const stop = base('stop', 'Stop the reply Ramo is working on right now');
  const unload = base('unload', 'Unload all models from the GPU (next message reloads what it needs)');
  const extra=['chats','switch','current','tasks','status','resume'].map(name=>{
    const cmd=base(name,({chats:'List recent conversations',switch:'Open a saved conversation',current:'Show the current conversation',tasks:'List assignments',status:'Show progress here',resume:'Resume interrupted work'})[name]);
    if(name==='switch'||name==='resume')cmd.addStringOption(o=>o.setName('id').setDescription('ID from /chats or /tasks').setRequired(true));
    return cmd.toJSON();
  });
  return [...extra,ask.toJSON(), fresh.toJSON(), redo.toJSON(), model.toJSON(), thinking.toJSON(), clear.toJSON(), stop.toJSON(), unload.toJSON()];
}

function createDiscordChannel(options = {}) {
  const config = options.config || { configured: false, allowlist: [] };
  const chat = options.chat;
  const control = options.control || null;
  const onTurnDeleted = options.onTurnDeleted || null;
  const log = options.logger || (() => {});
  const typingIntervalMs = options.typingIntervalMs ?? 8000;
  const longThreshold = options.longThreshold ?? 6000;
  const summaryChars = options.summaryChars ?? 1200;
  const tails = new Map(); // sessionKey -> promise chain (one ask at a time per place)
  const exchanges = new Map(); // user message id -> exchange record
  const exchangesFile = options.exchangesFile || '';
  let client = null;
  let botUserId = '';
  let lastPresence = { status: '', text: '' };
  let started = false;
  let startPromise = null;
  let sweepTimer = null;

  async function resolveChannel(channelId) {
    if (!channelId || !client) return null;
    try { return client.channels.cache?.get?.(channelId) || await client.channels.fetch(channelId); } catch { return null; }
  }
  async function fetchMessageById(channelId, id) {
    const channel = await resolveChannel(channelId);
    return channel.messages.fetch(id);
  }
  function lazyRef(channelId, id) {
    return {
      id,
      edit: async (payload) => (await fetchMessageById(channelId, id)).edit(payload),
      delete: async () => (await fetchMessageById(channelId, id)).delete(),
      react: async (emoji) => { const m = await fetchMessageById(channelId, id); return m.react ? m.react(emoji) : undefined; },
    };
  }
  function saveExchanges() {
    if (!exchangesFile) return;
    try {
      const rows = [...exchanges.values()].slice(-500).map((ex) => ({
        id: ex.id,
        kind: ex.kind || 'message',
        sourceMessageId: ex.sourceMessageId || '',
        requestBase: { ...ex.requestBase, typing: undefined },
        replyIds: [...new Set([...(ex.replyRefs || []), ...(ex.externalRefs || [])].map((ref) => ref.id).filter(Boolean))],
        replyTexts: (ex.replyTexts || []).join('\n').length <= 60000 ? (ex.replyTexts || []) : [],
        reverted: !!ex.reverted,
        meta: ex.meta || {},
      }));
      fs.mkdirSync(path.dirname(exchangesFile), { recursive: true });
      // Atomic replace via a unique temp file: a crash mid-write can no
      // longer truncate the only copy of the exchange tracking.
      const temporary = `${exchangesFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      try {
        fs.writeFileSync(temporary, JSON.stringify(rows));
        fs.renameSync(temporary, exchangesFile);
      } finally {
        try { fs.unlinkSync(temporary); } catch { /* renamed away */ }
      }
    } catch (error) { log('discord exchanges save failed:', String(error?.message || error).split('\n')[0]); }
  }
  function trimExchanges(keepId) {
    while (exchanges.size > 1000) {
      const oldest = exchanges.keys().next().value;
      if (oldest === keepId || oldest === undefined) break;
      exchanges.delete(oldest);
    }
  }
  (function loadExchanges() {
    if (!exchangesFile) return;
    try {
      const rows = JSON.parse(fs.readFileSync(exchangesFile, 'utf8'));
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!row?.id || !row.requestBase) continue;
        const channelId = row.requestBase.channelId || '';
        exchanges.set(row.id, {
          id: row.id,
          kind: row.kind || (row.requestBase?.attachments ? 'message' : 'interaction'),
          sourceMessageId: row.sourceMessageId || '',
          requestBase: {
            ...row.requestBase,
            typing: () => resolveChannel(channelId).then((ch) => ch?.sendTyping?.()).catch(() => {}),
          },
          sourceMessage: null,
          sourceChannel: null,
          replyRefs: (row.replyIds || []).map((replyId) => lazyRef(channelId, replyId)),
          replyTexts: row.replyTexts || [],
          reverted: !!row.reverted,
          meta: row.meta || {},
          sendNew: async (payload) => { const ch = await resolveChannel(channelId); return ch?.send(payload); },
        });
      }
    } catch { /* no persisted exchanges yet */ }
  })();

  async function findBotReplies(channelId, userMessageId) {
    const channel = await resolveChannel(channelId);
    if (!channel?.messages?.fetch) return [];
    let msgs;
    try { msgs = await channel.messages.fetch({ limit: 100 }); } catch { return []; }
    if (!msgs) return [];
    const list = typeof msgs.values === 'function' ? [...msgs.values()] : Array.isArray(msgs) ? [...msgs] : [];
    const selfId = botUserId || client?.user?.id || '';
    const replies = list.filter((m) => (!selfId || m.author?.id === selfId) && (
      m.reference?.messageId === userMessageId
      || (m.components || []).some((row) => (row.components || []).some((c) => String(c.customId || '') === `${REGEN_CUSTOM_ID}${userMessageId}`))
    ));
    // Oldest first: replyRefs[i] must be chunk i when redelivering in place.
    replies.sort((a, b) => (Number(a.createdTimestamp || 0) - Number(b.createdTimestamp || 0))
      || String(a.id || '').length - String(b.id || '').length
      || String(a.id || '').localeCompare(String(b.id || '')));
    return replies;
  }

  // Derived per check (not captured once) so Settings → Connections saves
  // apply to a running bot without restarting the gateway.
  const currentAllowlist = () => (config.allowlist || []).map((value) => String(value).trim()).filter(Boolean);
  const isAllowed = (user) => {
    if (!user) return false;
    const allowlist = currentAllowlist();
    if (!allowlist.length) return false; // the owner adds their own id first; nobody else, ever, by default
    const id = String(user.id || '');
    const username = String(user.username || '').toLowerCase();
    return allowlist.some((entry) => {
      // Entries are user IDs (compared to the immutable id only — a bare
      // username comparison would let an account squatting the owner’s numeric
      // id as its username in). Usernames are accepted only explicitly,
      // with the `name:` prefix.
      if (entry === id) return true;
      return entry.toLowerCase().startsWith('name:') && entry.slice(5).toLowerCase() === username;
    });
  };

  const enqueue = (sessionKey, work) => {
    const tail = tails.get(sessionKey) || Promise.resolve();
    const run = tail.then(work, work);
    const stored = run.catch(() => {});
    tails.set(sessionKey, stored);
    stored.finally(() => {
      if (tails.get(sessionKey) === stored) tails.delete(sessionKey);
    });
    return run;
  };

  function regenComponents(exchangeId) {
    try {
      const discord = require('discord.js');
      const row = new discord.ActionRowBuilder().addComponents(
        new discord.ButtonBuilder().setCustomId(`${REGEN_CUSTOM_ID}${exchangeId}`).setLabel('Regenerate').setStyle(discord.ButtonStyle.Secondary),
      );
      return [row];
    } catch { return undefined; }
  }

  function normalizeResult(result) {
    if (typeof result === 'string' || result == null) return { text: String(result ?? '') };
    return {
      text: String(result.text ?? ''),
      file: result.file || null,
      attachments: Array.isArray(result.attachments) ? result.attachments : [],
      meta: result.meta || {},
    };
  }

  function withLongFile(text, file) {
    let value = String(text || '').trim();
    let outFile = file || null;
    if (!outFile && value.length > longThreshold) {
      const preview = splitDiscordText(value, summaryChars)[0] || value.slice(0, summaryChars);
      outFile = { name: 'ramo-answer.md', content: value };
      value = `${preview}\n\n…(full answer attached as a file)`;
    }
    return { text: value, file: outFile };
  }

  function prepareDeliverables(normalized) {
    let { text, file } = withLongFile(normalized.text, normalized.file);
    text = String(text || '').trim();
    if (!text && file) text = 'Full answer attached.';
    if (!text) text = '(Ramo replied with no text)';
    return { chunks: splitDiscordText(text), file, attachments: normalized.attachments || [] };
  }

  function payloadFor(index, chunks, file, exchangeId, attachments = []) {
    const last = index === chunks.length - 1;
    const components = last ? regenComponents(exchangeId) : undefined;
    const files = [];
    if (last && file) {
      files.push({
        attachment: Buffer.isBuffer(file.attachment) ? file.attachment : Buffer.from(String(file.content ?? file.attachment ?? ''), 'utf8'),
        name: file.name || 'ramo-answer.md',
      });
    }
    if (last) {
      for (const item of attachments) {
        files.push({
          attachment: Buffer.isBuffer(item.attachment) ? item.attachment : Buffer.from(String(item.content ?? item.attachment ?? ''), 'utf8'),
          name: item.name || 'attachment',
        });
      }
    }
    if (!last && !files.length) return chunks[index];
    const payload = { content: chunks[index] };
    if (files.length) payload.files = files;
    if (components) payload.components = components;
    return payload;
  }

  async function runChat(request) {
    // Presence follows the actual work: dnd while generating, online when idle
    // (the model may still be resident; it unloads on idle).
    void setPresence(`Working · ${presenceLabel()}`, 'dnd');
    let timer = null;
    try { await request.typing?.(); } catch { /* typing is best-effort */ }
    if (typingIntervalMs > 0 && request.typing) {
      timer = setInterval(() => {
        try { void Promise.resolve(request.typing()).catch(() => {}); } catch { /* typing is best-effort */ }
      }, typingIntervalMs);
      timer.unref?.();
    }
    try {
      return normalizeResult(await chat(request));
    } catch (error) {
      const firstLine = String(error?.message || error || 'unknown error').split('\n')[0].slice(0, 300);
      log('discord ask failed:', firstLine);
      return { text: `Ramo hit an error${firstLine ? `: ${firstLine}` : ''}` };
    } finally {
      if (timer) clearInterval(timer);
      void setPresence(`Idle · ${presenceLabel()}`, 'online');
    }
  }

  function refOf(sent) {
    if (!sent) return null;
    return {
      id: sent.id ? String(sent.id) : '',
      edit: async (payload) => (sent.edit ? sent.edit(payload) : sent),
      delete: async () => (sent.delete ? sent.delete() : undefined),
      react: async (emoji) => (sent.react ? sent.react(emoji) : undefined),
    };
  }

  /**
   * Attach messages the host sent outside deliver() (mid-turn receipts the
   * gateway forwards via sendToChannel) to the exchange currently being
   * answered in that place. They live in `externalRefs`, separate from the
   * answer chunks, so deleting the user's prompt later removes them too —
   * this was the "I delete mine but Ramo's opening message stays" gap.
   */
  function attachExternalSent(channelKey, refs) {
    let target = null;
    for (const ex of exchanges.values()) {
      if (ex.requestBase?.channelKey === channelKey && ex.started && !ex.deleted) target = ex;
    }
    if (!target || !Array.isArray(refs) || !refs.length) return false;
    target.externalRefs = target.externalRefs || [];
    for (const ref of refs) {
      if (ref?.id && !target.externalRefs.some((existing) => existing.id === ref.id)) target.externalRefs.push(ref);
    }
    saveExchanges();
    return true;
  }

  async function deliver(exchange, normalized, sendPayload) {
    const { chunks, file, attachments } = prepareDeliverables(normalized);
    const refs = [];
    exchange.replyRefs = refs;
    exchange.replyTexts = [];
    for (let i = 0; i < chunks.length; i++) {
      // The prompt message may have been deleted mid-turn: never resurrect
      // an answer for it. The delete handler snapshots exchange.replyRefs
      // (already containing every chunk sent so far) and removes them.
      if (exchange.deleted) break;
      const sent = await sendPayload(payloadFor(i, chunks, file, exchange.id, attachments), i === 0);
      const ref = refOf(sent);
      if (ref) refs.push(ref);
      exchange.replyTexts.push(chunks[i]);
      exchange.meta = normalized.meta || {};
      saveExchanges();
    }
    if (exchange.deleted) return refs;
    exchange.meta = normalized.meta || {};
    saveExchanges();
    const lastRef = refs.at(-1);
    try { await lastRef?.react?.(REGEN_EMOJI); } catch { /* reaction is a fallback affordance */ }
    return refs;
  }

  async function redeliverInPlace(exchange, normalized, sendNew) {
    if (exchange.deleted) return;
    const { chunks, file, attachments } = prepareDeliverables(normalized);
    const refs = exchange.replyRefs || [];
    for (let i = 0; i < chunks.length; i++) {
      const payload = payloadFor(i, chunks, file, exchange.id, attachments);
      if (refs[i]) {
        try { await refs[i].edit(payload); continue; } catch { /* fall through to a fresh send */ }
      }
      const sent = await sendNew(payload);
      const ref = refOf(sent);
      if (ref) {
        const replaced = refs[i];
        refs[i] = ref;
        // The fresh send replaced a message whose edit failed: remove the
        // old one instead of leaving a duplicate on screen.
        if (replaced && replaced !== ref) {
          try { await replaced.delete?.(); } catch { /* already gone */ }
        }
      }
    }
    const keptExcess = [];
    for (let i = chunks.length; i < refs.length; i++) {
      try { await refs[i]?.delete?.(); } catch { keptExcess.push(refs[i]); }
    }
    exchange.replyRefs = [...refs.slice(0, chunks.length).filter(Boolean), ...keptExcess.filter(Boolean)];
    exchange.replyTexts = chunks;
    exchange.meta = normalized.meta || {};
    saveExchanges();
    try { await exchange.replyRefs.at(-1)?.react?.(REGEN_EMOJI); } catch { /* best-effort */ }
  }

  function requestBaseForMessage(message, text) {
    const guildId = message.guild?.id || null;
    const userId = message.author?.id || '';
    return {
      channelId: String(message.channel?.id || ''),
      channelKey: sessionKeyFor({ userId, guildId, channelId: String(message.channel?.id || '') }),
      username: message.author?.username || userId,
      userId,
      text,
      attachments: allAttachmentsOf(message),
      images: imageAttachmentsOf(message),
      isDM: !guildId,
      guildName: message.guild?.name || null,
      channelName: message.channel?.name || null,
      timestamp: message.createdAt ? new Date(message.createdAt).toISOString() : ((message.createdTimestamp ?? message.created_timestamp) ? new Date(message.createdTimestamp ?? message.created_timestamp).toISOString() : ''),
      typing: () => message.channel?.sendTyping?.(),
    };
  }

  async function answerExchange(exchange, sendPayload, sendNew) {
    const normalized = await runChat({ ...exchange.requestBase, typing: exchange.requestBase.typing });
    await deliver(exchange, normalized, sendPayload);
    exchange.sendNew = sendNew;
  }

  async function regenerateExchange(exchange, textOverride) {
    exchange.queued = true;
    return enqueue(exchange.requestBase.channelKey, async () => {
      exchange.queued = false;
      exchange.started = true;
      const base = { ...exchange.requestBase };
      if (textOverride !== undefined) base.text = textOverride;
      // True redo: drop/revert the old turn first, so the fresh answer is
      // not conditioned on (or appended after) the old one.
      let dropInfo = null;
      // Rebuild exchanges carry no entry ids; the host falls back to
      // matching by user/reply text (meta.replyText), so still call it.
      if (onTurnDeleted && (exchange.meta?.beforeEntryId !== undefined || exchange.meta?.userEntryId !== undefined || exchange.meta?.rebuilt)) {
        try { dropInfo = await onTurnDeleted(exchange); } catch (error) { log('discord turn drop before regenerate failed:', String(error?.message || error).split('\n')[0]); }
      }
      const normalized = await runChat(base);
      await redeliverInPlace(exchange, normalized, exchange.sendNew || (async (payload) => {
        if (exchange.sourceMessage?.reply) return exchange.sourceMessage.reply(payload);
        return exchange.sourceChannel?.send(payload);
      }));
      if (dropInfo?.reverted) { delete exchange.meta.redoEntryId; exchange.reverted = false; saveExchanges(); }
      if (textOverride !== undefined) exchange.requestBase = base;
      exchange.started = false;
      return { handled: true, reason: 'regenerated' };
    });
  }

  async function handleMessage(message) {
    const author = message?.author;
    if (!author?.id || author.bot) return { handled: false, reason: 'bot' };
    const selfId = botUserId || message.client?.user?.id || '';
    if (selfId && author.id === selfId) return { handled: false, reason: 'self' };
    if (!isAllowed(author)) return { handled: false, reason: 'not-allowlisted' };
    if (!message.channel?.id) return { handled: false, reason: 'no-channel' };
    const isDM = !message.guild;
    let text = String(message.content || '').trim();
    if (!isDM) {
      const addressed = guildAddressedText(text, selfId);
      if (addressed === null) return { handled: false, reason: 'not-addressed' };
      text = addressed;
    }
    const images = imageAttachmentsOf(message);
    const attachments = allAttachmentsOf(message);
    const sendPayload = async (payload) => {
      if (message.reply) return message.reply(payload);
      return message.channel?.send(payload);
    };
    if (!text && !images.length && !attachments.length) {
      await sendPayload('Ask me anything — or use /ask <your question>.');
      return { handled: true, reason: 'empty' };
    }
    const base = requestBaseForMessage(message, text);
    log('message from', author.username || author.id, 'session', base.channelKey, 'attachments', base.attachments.length);
    // A new message supersedes any pending redo in this session (OpenCode
    // semantics: redo is only available until the conversation continues).
    for (const ex of exchanges.values()) {
      if (ex.requestBase?.channelKey === base.channelKey && ex.meta?.redoEntryId) exchanges.delete(ex.id);
    }
    saveExchanges();
    const exchange = {
      id: String(message.id || `${base.channelKey}-${Date.now()}`),
      kind: 'message',
      sourceMessageId: String(message.id || ''),
      requestBase: base,
      sourceMessage: message,
      sourceChannel: message.channel,
      replyRefs: [],
      meta: {},
      queued: true,
    };
    exchanges.set(exchange.id, exchange);
    trimExchanges(exchange.id);
    return enqueue(base.channelKey, async () => {
      exchange.queued = false;
      exchange.started = true;
      await answerExchange(exchange, sendPayload, sendPayload);
      exchange.started = false;
      return { handled: true, reason: 'answered' };
    });
  }

  async function runControl(request, label) {
    if (!control) return { text: `${label} is not wired up on this host yet.` };
    try { return normalizeResult(await control(request)); }
    catch (error) {
      log('discord control failed:', String(error?.message || error).split('\n')[0]);
      return { text: `Ramo hit an error: ${String(error?.message || error).split('\n')[0].slice(0, 300)}` };
    }
  }

  async function handleInteraction(interaction) {
    // Regenerate button under an answer.
    if (interaction?.isButton?.()) {
      const customId = String(interaction.customId || '');
      if (!customId.startsWith(REGEN_CUSTOM_ID)) return { handled: false };
      if (!isAllowed(interaction.user)) {
        try { await interaction.reply({ content: 'Ramo on Discord is only configured for its owner.', ephemeral: true }); } catch { /* acked already */ }
        return { handled: false, reason: 'not-allowlisted' };
      }
      const exchange = exchanges.get(customId.slice(REGEN_CUSTOM_ID.length));
      try { await interaction.deferUpdate?.(); } catch { /* best-effort */ }
      if (!exchange) return { handled: false, reason: 'unknown-exchange' };
      return regenerateExchange(exchange);
    }
    if (!interaction?.isChatInputCommand?.()) return { handled: false };
    const name = interaction.commandName;
    if (!['chats','switch','current','tasks','status','resume','ask', 'new', 'redo', 'model', 'thinking', 'clear', 'stop', 'unload'].includes(name)) return { handled: false };
    const user = interaction.user;
    if (!isAllowed(user)) {
      try { await interaction.reply({ content: 'Ramo on Discord is only configured for its owner.', ephemeral: true }); } catch { /* acked already */ }
      return { handled: false, reason: 'not-allowlisted' };
    }
    const guildId = interaction.guild?.id || null;
    const channelId = String(interaction.channelId || interaction.channel?.id || '');
    const sessionKey = sessionKeyFor({ userId: user?.id || '', guildId, channelId });
    const common = {
      channelId,
      channelKey: sessionKey,
      username: user?.username || user?.id || 'the owner',
      userId: user?.id || '',
      isDM: !guildId,
      guildName: interaction.guild?.name || null,
      channelName: interaction.channel?.name || null,
      timestamp: interaction.createdTimestamp ? new Date(interaction.createdTimestamp).toISOString() : '',
    };
    if (name === 'redo') {
      const ex = [...exchanges.values()].reverse().find((e) => e.requestBase?.channelKey === sessionKey && e.meta?.redoEntryId);
      // Ack inside Discord's window even when a turn is queued ahead of us.
      let deferred = false;
      try { await interaction.deferReply?.({ ephemeral: true }); deferred = true; } catch { try { await interaction.deferReply?.(); deferred = true; } catch { /* best-effort */ } }
      return enqueue(sessionKey, async () => {
        if (!deferred) { try { await interaction.deferReply({ ephemeral: true }); } catch { try { await interaction.deferReply(); } catch { /* best-effort */ } } }
        if (!ex) {
          await interaction.editReply('Nothing to redo in this session.').catch(() => {});
          return { handled: true, reason: 'redo-empty' };
        }
        const result = await runControl({ name: 'redo', args: { redoEntryId: ex.meta.redoEntryId }, ...common }, '/redo');
        if (!String(result.text || '').startsWith('Ramo hit an error')) {
          const channel = await resolveChannel(ex.requestBase.channelId);
          const texts = ex.replyTexts?.length ? ex.replyTexts : ['(restored)'];
          const refs = [];
          for (let i = 0; i < texts.length; i++) {
            const payload = i < texts.length - 1 ? texts[i] : { content: texts[i], components: regenComponents(ex.id) };
            try {
              const sent = await channel.send(payload);
              const ref = refOf(sent);
              if (ref) refs.push(ref);
            } catch { /* channel gone */ }
          }
          // Only consume the redo when the restored messages actually
          // landed; a failed send leaves the turn redoable.
          if (refs.length) {
            ex.replyRefs = refs;
            delete ex.meta.redoEntryId;
            ex.reverted = false;
            saveExchanges();
          }
        }
        await interaction.editReply(splitDiscordText(result.text || 'Restored.')[0]).catch(() => {});
        return { handled: true, reason: 'redo' };
      });
    }
    if (['chats','switch','current','tasks','status','resume','stop','unload'].includes(name)) {
      // Immediate by design: these must not queue behind the very work they
      // exist to interrupt (the per-session tail) — run them right away.
      try { await interaction.deferReply?.({ ephemeral: true }); } catch { try { await interaction.deferReply?.(); } catch { /* best-effort */ } }
      const result = await runControl({ name, args: {id:interaction.options?.getString?.('id')}, ...common }, `/${name}`);
      await interaction.editReply(splitDiscordText(result.text || 'Done.')[0]).catch(() => {});
      return { handled: true, reason: name };
    }
    if (name === 'clear') {
      // The explicit way to delete Ramo's messages: remove every bot-authored
      // message visible in this place (receipts, answers, proactive sends),
      // then forget their tracking refs. the owner’s own messages are untouched
      // (a bot cannot delete them anyway) — deleting a prompt still cascades
      // to its tracked replies via handleMessageDelete.
      let deferred = false;
      try { await interaction.deferReply?.({ ephemeral: true }); deferred = true; } catch { try { await interaction.deferReply?.(); deferred = true; } catch { /* best-effort */ } }
      return enqueue(sessionKey, async () => {
        if (!deferred) { try { await interaction.deferReply({ ephemeral: true }); } catch { try { await interaction.deferReply(); } catch { /* best-effort */ } } }
        const deleted = await deleteBotMessagesInChannel(channelId);
        await interaction.editReply(deleted ? `Cleared ${deleted} Ramo message(s) from this chat.` : 'No Ramo messages to clear here.').catch(() => {});
        return { handled: true, reason: 'clear', deleted };
      });
    }
    if (name === 'new' || name === 'model' || name === 'thinking') {
      const args = name === 'model' ? { profile: String(interaction.options?.getString?.('profile') || '') }
        : name === 'thinking' ? { mode: String(interaction.options?.getSubcommand?.() || 'show') }
          : {};
      let deferred = false;
      try { await interaction.deferReply?.({ ephemeral: true }); deferred = true; } catch { try { await interaction.deferReply?.(); deferred = true; } catch { /* best-effort */ } }
      return enqueue(sessionKey, async () => {
        if (!deferred) { try { await interaction.deferReply({ ephemeral: true }); } catch { try { await interaction.deferReply(); } catch { /* best-effort */ } } }
        const result = await runControl({ name, args, ...common }, `/${name}`);
        const text = result.text || 'Done.';
        const chunks = splitDiscordText(text);
        for (let i = 0; i < chunks.length; i++) {
          if (i === 0) await interaction.editReply(chunks[i]).catch(() => {});
          else await interaction.followUp(chunks[i]).catch(() => {});
        }
        if (result.presence) void setPresence(result.presence, 'online');
        return { handled: true, reason: name };
      });
    }
    // /ask
    const text = String(interaction.options?.getString?.('text') || '').trim();
    if (!text) {
      try { await interaction.reply({ content: 'Type /ask <your question>.', ephemeral: true }); } catch { /* acked already */ }
      return { handled: true, reason: 'empty' };
    }
    const base = { ...common, text, images: [] };
    const exchange = {
      // An interaction id is NOT a message id: the startup sweep must
      // never treat this exchange as a deleted user message.
      id: String(interaction.id || `${sessionKey}-${Date.now()}`),
      kind: 'interaction',
      sourceMessageId: '',
      requestBase: base,
      sourceMessage: null,
      sourceChannel: interaction.channel || null,
      replyRefs: [],
      meta: {},
      queued: true,
    };
    exchanges.set(exchange.id, exchange);
    trimExchanges(exchange.id);
    // Ack immediately; a busy session queue must not expire the interaction.
    let deferred = false;
    try { await interaction.deferReply?.(); deferred = true; } catch { /* best-effort */ }
    return enqueue(sessionKey, async () => {
      exchange.queued = false;
      exchange.started = true;
      if (!deferred) { try { await interaction.deferReply(); } catch { /* already deferred */ } }
      let first = true;
      const sendPayload = async (payload) => {
        if (first) { first = false; return interaction.editReply(payload); }
        return interaction.followUp(payload);
      };
      await answerExchange(exchange, sendPayload, async (payload) => interaction.followUp(payload));
      exchange.started = false;
      return { handled: true, reason: 'answered' };
    });
  }

  async function handleMessageUpdate(newMessage, oldMessage) {
    let message = newMessage;
    if (message?.partial && message.fetch) {
      try { message = await message.fetch(); } catch { /* use what we have */ }
    }
    const author = message?.author;
    if (!author?.id || author.bot || !isAllowed(author)) return { handled: false };
    let exchange = exchanges.get(String(message.id || ''));
    log('messageUpdate', String(message.id || ''), exchange ? 'exchange found' : 'no exchange');
    // "Unchanged" only when the old message is fully known (not partial)
    // and its attachments match too; a partial old message with unknown
    // content must not suppress a real edit, nor fake one.
    const attachmentKey = (m) => JSON.stringify(allAttachmentsOf(m).map((a) => a.id || a.url || a.name || ''));
    const oldKnown = oldMessage && !oldMessage.partial && typeof oldMessage.content === 'string';
    if (oldKnown && String(oldMessage.content || '') === String(message.content || '') && attachmentKey(oldMessage) === attachmentKey(message)) {
      return { handled: false, reason: 'unchanged' };
    }
    const selfId = botUserId || message.client?.user?.id || '';
    let text = String(message.content || '').trim();
    if (message.guild) {
      const addressed = guildAddressedText(text, selfId);
      if (addressed === null) return { handled: false, reason: 'not-addressed' };
      text = addressed;
    }
    if (!text && !allAttachmentsOf(message).length) return { handled: false, reason: 'empty' };
    if (!exchange) {
      // Exchange predates persistence (or was lost): rebuild it from the
      // bot replies that reference this message, then redo as usual.
      const replies = await findBotReplies(message.channel?.id, String(message.id || ''));
      if (!replies.length) return { handled: false, reason: 'unknown-exchange' };
      exchange = {
        id: String(message.id),
        kind: 'message',
        sourceMessageId: String(message.id),
        requestBase: requestBaseForMessage(message, text),
        sourceMessage: message,
        sourceChannel: message.channel,
        replyRefs: replies.map((m) => refOf(m)).filter(Boolean),
        meta: { rebuilt: true, replyText: String(replies[0]?.content || '') },
      };
      exchanges.set(exchange.id, exchange);
      trimExchanges(exchange.id);
      log('messageUpdate rebuilt exchange from', replies.length, 'existing replie(s)');
    }
    exchange.requestBase = { ...exchange.requestBase, text, attachments: allAttachmentsOf(message), images: imageAttachmentsOf(message) };
    // An edit that lands while the original answer is still queued needs
    // no second run: the queued work reads requestBase when it starts and
    // will answer the edited text exactly once.
    if (exchange.queued && !exchange.started) return { handled: true, reason: 'edit-coalesced' };
    return regenerateExchange(exchange);
  }

  /**
   * Startup reconciliation: delete Ramo replies whose original user message
   * no longer exists (deleted while the gateway was down, or before exchange
   * tracking was persisted), and drop those turns from history.
   */
  async function sweepOrphans() {
    if (!client?.user) return { swept: 0 };
    let swept = 0;
    const channelIds = new Set();
    for (const ex of exchanges.values()) if (ex.requestBase?.channelId) channelIds.add(ex.requestBase.channelId);
    for (const key of exchanges.keys()) { /* ids are message ids, not channels */ }
    for (const channelId of channelIds) {
      const channel = await resolveChannel(channelId);
      if (!channel?.messages?.fetch) continue;
      let msgs;
      try { msgs = await channel.messages.fetch({ limit: 100 }); } catch { continue; }
      const list = typeof msgs.values === 'function' ? [...msgs.values()] : [...msgs];
      const present = new Set(list.map((m) => String(m.id)));
      for (const m of list) {
        if (m.author?.id !== client.user.id) continue;
        const refId = m.reference?.messageId;
        if (refId && !present.has(refId)) {
          // Absence from the newest-100 window is NOT proof of deletion:
          // verify the referenced message directly, and only an explicit
          // "unknown message" (10008) counts as gone.
          let stillThere = false;
          try { await channel.messages.fetch(refId); stillThere = true; }
          catch (verifyError) {
            if (verifyError?.code !== 10008 && verifyError?.code !== 10003) continue;
          }
          if (stillThere) continue;
          try { await m.delete(); swept++; log('sweep deleted orphan reply', m.id); } catch (error) { log('sweep orphan delete failed:', String(error?.message || error).split('\n')[0]); continue; }
          // History side: revert/splice the orphaned turn when we can map
          // this channel back to a session key.
          if (onTurnDeleted) {
            const sibling = [...exchanges.values()].find((e) => e.requestBase?.channelId === channelId);
            const channelKey = sibling?.requestBase?.channelKey || (m.guildId ? `guild:${m.guildId}:${channelId}` : null);
            if (channelKey) {
              const synthetic = { id: refId, requestBase: { channelKey, channelId, text: '' }, meta: { replyText: String(m.content || '') } };
              try {
                const info = await onTurnDeleted(synthetic);
                if (info?.reverted && info.redoEntryId) {
                  exchanges.set(refId, { id: refId, kind: 'message', sourceMessageId: String(refId), requestBase: synthetic.requestBase, sourceMessage: null, sourceChannel: null, replyRefs: [], replyTexts: [String(m.content || '')], reverted: true, meta: { redoEntryId: info.redoEntryId } });
                }
              } catch (error) { log('sweep turn drop failed:', String(error?.message || error).split('\n')[0]); }
            }
          }
        }
      }
    }
    for (const ex of [...exchanges.values()]) {
      // /ask exchanges are keyed by interaction id, not a message id, and
      // a just-reverted exchange is awaiting a possible /redo: neither is
      // sweepable history.
      if (ex.kind === 'interaction') continue;
      if (ex.meta?.redoEntryId) continue;
      const channel = await resolveChannel(ex.requestBase?.channelId || '');
      if (!channel?.messages?.fetch) continue;
      let exists = true;
      try { await channel.messages.fetch(ex.sourceMessageId || ex.id); }
      catch (fetchError) {
        // Only an explicit unknown-message/channel means deleted; a
        // transient failure must never drop history.
        if (fetchError?.code !== 10008 && fetchError?.code !== 10003) continue;
        exists = false;
      }
      if (exists) continue;
      for (const ref of ex.replyRefs || []) {
        try { await ref.delete?.(); } catch { /* already gone */ }
      }
      swept++;
      log('sweep dropped exchange whose user message is gone', ex.id);
      let dropInfo = null;
      if (onTurnDeleted && (ex.meta?.beforeEntryId !== undefined || ex.meta?.userEntryId !== undefined)) {
        try { dropInfo = await onTurnDeleted(ex); } catch (error) { log('sweep turn drop failed:', String(error?.message || error).split('\n')[0]); }
      }
      if (dropInfo?.reverted && dropInfo.redoEntryId) {
        ex.meta = { ...ex.meta, redoEntryId: dropInfo.redoEntryId };
        ex.reverted = true;
        ex.replyRefs = [];
      } else {
        exchanges.delete(ex.id);
      }
    }
    saveExchanges();
    return { swept };
  }

  async function handleMessageDelete(message) {
    const id = String(message?.id || '');
    // Ramo's own reply deleted by hand: just forget that ref (never a reset).
    for (const exchange of exchanges.values()) {
      const at = (exchange.replyRefs || []).findIndex((ref) => ref.id && ref.id === id);
      if (at !== -1) {
        exchange.replyRefs.splice(at, 1);
        saveExchanges();
        return { handled: true, reason: 'reply-deleted' };
      }
    }
    const exchange = exchanges.get(id);
    log('messageDelete', id, exchange ? 'exchange found' : 'no exchange');
    if (!exchange) {
      // Lost tracking (e.g. predates persistence): find Ramo's replies by
      // their reference to the deleted message and remove them anyway.
      const replies = await findBotReplies(message.channelId || message.channel?.id, id);
      if (!replies.length) return { handled: false, reason: 'unknown-exchange' };
      for (const reply of replies) {
        try { await reply.delete(); } catch { /* already gone */ }
      }
      log('messageDelete fallback cleaned', replies.length, 'replie(s) for deleted message', id);
      if (onTurnDeleted) {
        const channelId = message.channelId || message.channel?.id || '';
        const sibling = [...exchanges.values()].find((e) => e.requestBase?.channelId === channelId);
        const channelKey = sibling?.requestBase?.channelKey || (message.guildId ? `guild:${message.guildId}:${channelId}` : null);
        if (channelKey) {
          try {
            const info = await onTurnDeleted({ id, requestBase: { channelKey, channelId, text: '' }, meta: { replyText: String(replies[0]?.content || '') } });
            if (info?.reverted && info.redoEntryId) {
              exchanges.set(id, { id, kind: 'message', sourceMessageId: String(id), requestBase: { channelKey, channelId, text: '' }, sourceMessage: null, sourceChannel: null, replyRefs: [], replyTexts: replies.map((r) => String(r.content || '')), reverted: true, meta: { redoEntryId: info.redoEntryId } });
              saveExchanges();
            }
          } catch (error) { log('fallback turn drop failed:', String(error?.message || error).split('\n')[0]); }
        }
      }
      return { handled: true, reason: 'fallback-cleaned' };
    }
    // Tombstone first (synchronously): an in-flight or queued answer checks
    // this before every chunk and will not resurrect the reply. Snapshot
    // the refs and clear the live array so a concurrent reply-delete event
    // cannot shift the array mid-iteration and skip a chunk.
    exchange.deleted = true;
    const refsToDelete = [...new Map(
      [...(exchange.replyRefs || []), ...(exchange.externalRefs || [])]
        .filter((ref) => ref?.id).map((ref) => [ref.id, ref]),
    ).values()];
    exchange.replyRefs = [];
    const deleteWork = async () => {
      // Merge untracked replies found by reference (receipts sent outside
      // deliver(), refs lost across a restart) so deleting the prompt
      // leaves no Ramo message behind.
      try {
        const found = await findBotReplies(exchange.requestBase?.channelId, id);
        for (const m of found) {
          const ref = refOf(m);
          if (ref?.id && !refsToDelete.some((existing) => existing.id === ref.id)) refsToDelete.push(ref);
        }
      } catch { /* channel unreachable: tracked refs still deleted below */ }
      for (const ref of refsToDelete) {
        try { await ref.delete?.(); } catch (error) { log('reply delete failed:', String(error?.message || error).split('\n')[0]); }
      }
      let dropInfo = null;
      if (onTurnDeleted) {
        try { dropInfo = await onTurnDeleted(exchange); } catch (error) { log('discord turn drop failed:', String(error?.message || error).split('\n')[0]); }
      }
      if (dropInfo?.reverted && dropInfo.redoEntryId) {
        // OpenCode-style undo: turn is reverted (redoable via /redo), not erased.
        exchange.meta = { ...exchange.meta, redoEntryId: dropInfo.redoEntryId };
        exchange.reverted = true;
        exchange.replyRefs = [];
        exchange.externalRefs = [];
        saveExchanges();
        return { handled: true, reason: 'turn-reverted' };
      }
      exchanges.delete(id);
      saveExchanges();
      return { handled: true, reason: 'turn-deleted' };
    };
    // Serialise with chat work for this place: if the original turn is
    // still running, it finishes suppressed, then this removes its reply
    // remnants and drops the turn.
    const channelKey = exchange.requestBase?.channelKey;
    return channelKey ? enqueue(channelKey, deleteWork) : deleteWork();
  }

  async function handleMessageReaction(reaction, user) {
    if (reaction?.emoji?.name !== REGEN_EMOJI || !user || user.bot || !isAllowed(user)) return { handled: false };
    let message = reaction.message;
    if (message?.partial && message.fetch) {
      try { message = await message.fetch(); } catch { /* use partial */ }
    }
    const mid = String(message?.id || '');
    for (const exchange of exchanges.values()) {
      if ((exchange.replyRefs || []).some((ref) => ref.id === mid) || exchange.id === mid) {
        return regenerateExchange(exchange);
      }
    }
    return { handled: false, reason: 'unknown-exchange' };
  }

  function defaultClient() {
    const discord = require('discord.js');
    return new discord.Client({
      intents: [
        discord.GatewayIntentBits.Guilds,
        discord.GatewayIntentBits.GuildMessages,
        discord.GatewayIntentBits.MessageContent, // privileged: enable in the Developer Portal
        discord.GatewayIntentBits.DirectMessages,
      ],
      partials: [discord.Partials.Channel, discord.Partials.Message, discord.Partials.Reaction], // DMs + edit/delete care about partials
    });
  }

  // online = generating, idle = connected and waiting, idle+"No model loaded"
  // = nothing resident. (Discord has no separate "offline" while connected;
  // invisible would hide the bot even though it still answers.)
  async function setPresence(text, status = 'online') {
    const label = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 128);
    const normalized = ['online', 'idle', 'dnd', 'invisible'].includes(status) ? status : 'online';
    lastPresence = { status: normalized, text: label };
    if (!label || !client?.user?.setPresence) return;
    try { await client.user.setPresence({ activities: [{ name: label }], status: normalized }); } catch { /* presence is cosmetic */ }
  }
  const presenceLabel = () => String(options.presenceText || options.models?.[0]?.label || 'Ramo').replace(/\s+/g, ' ').trim().slice(0, 100);

  async function registerSlashCommands() {
    if (!config.appId) return;
    try {
      const discord = require('discord.js');
      const rest = new discord.REST({ version: '10' }).setToken(config.token);
      await rest.put(discord.Routes.applicationCommands(config.appId), { body: buildDiscordCommands(discord, options.models || []) });
    } catch (error) {
      log('discord slash registration failed:', String(error?.message || error).split('\n')[0]);
    }
  }

  async function start() {
    if (started) return true;
    if (startPromise) return startPromise;
    const pending = startInternal().finally(() => {
      if (pending === startPromise) startPromise = null;
    });
    startPromise = pending;
    return pending;
  }

  async function startInternal() {
    if (!config.configured || !config.token) return false;
    if (typeof chat !== 'function') { log('discord channel has no chat handler'); return false; }
    const connection = options.clientFactory ? options.clientFactory() : defaultClient();
    client = connection;
    // A Stop or credential change can arrive before login finishes.
    const listen = (event, handler) => connection.on?.(event, (...args) => {
      if (client === connection) handler(...args);
    });
    listen('ready', () => {
      botUserId = String(client.user?.id || '');
      log('discord connected as', client.user?.tag || botUserId);
      void setPresence(`Idle · ${presenceLabel()}`, 'online');
    });
    const guard = (label) => (error) => log(`discord ${label} failed:`, String(error?.message || error).split('\n')[0]);
    listen('messageCreate', (message) => { void handleMessage(message).catch(guard('message')); });
    listen('messageUpdate', (oldMessage, newMessage) => { void handleMessageUpdate(newMessage, oldMessage).catch(guard('edit')); });
    listen('messageDelete', (message) => { void handleMessageDelete(message).catch(guard('delete')); });
    listen('messageReactionAdd', (reaction, user) => { void handleMessageReaction(reaction, user).catch(guard('reaction')); });
    listen('interactionCreate', (interaction) => { void handleInteraction(interaction).catch(guard('interaction')); });
    try {
      await connection.login(config.token);
    } catch (error) {
      if (client !== connection) return false;
      await stop();
      throw error;
    }
    if (client !== connection) {
      try { await connection.destroy?.(); } catch { /* already down */ }
      return false;
    }
    started = true;
    void registerSlashCommands();
    sweepTimer = setTimeout(() => { void sweepOrphans().catch((error) => log('orphan sweep failed:', String(error?.message || error).split('\n')[0])); }, 3000);
    sweepTimer.unref?.();
    return true;
  }

  async function stop() {
    started = false;
    if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = null; }
    const connection = client;
    client = null;
    startPromise = null;
    botUserId = '';
    lastPresence = { status: 'invisible', text: '' };
    try { await connection?.destroy?.(); } catch { /* already down */ }
  }

  /**
   * Proactive send (reminders/automations): message a session's Discord
   * place without waiting for the user to write first. DMs need the user
   * to have opened the DM (or share a guild with the bot) — Discord
   * enforces that; failures are returned, never thrown silently.
   */
  async function resolveChannelForKey(sessionKey) {
    const target = parseDiscordSessionKey(sessionKey);
    if (!target || !client) return null;
    if (target.kind === 'dm') {
      const user = await client.users.fetch(target.userId);
      return user.createDM();
    }
    return client.channels.fetch(target.channelId);
  }

  async function sendToChannelObject(channel, text) {
    if (!channel?.send) return { sent: false, reason: 'no-channel' };
    const prepared = withLongFile(text, null);
    const chunks = splitDiscordText(prepared.text || '(empty message)');
    let sentCount = 0;
    const refs = [];
    for (let i = 0; i < chunks.length; i++) {
      const last = i === chunks.length - 1;
      let payload = chunks[i];
      if (last && prepared.file) {
        payload = {
          content: chunks[i],
          files: [{
            attachment: Buffer.isBuffer(prepared.file.attachment) ? prepared.file.attachment : Buffer.from(String(prepared.file.content ?? ''), 'utf8'),
            name: prepared.file.name || 'ramo-answer.md',
          }],
        };
      }
      const sent = await channel.send(payload);
      const ref = refOf(sent);
      if (ref) refs.push(ref);
      sentCount++;
    }
    return { sent: true, count: sentCount, refs };
  }

  async function sendProactive(sessionKey, text) {
    try {
      const target = parseDiscordSessionKey(sessionKey);
      if (!target) return { sent: false, reason: 'bad-session-key' };
      if (!client?.user) return { sent: false, reason: 'not-connected' };
      // The outbox file is the trust boundary for proactive sends, but a
      // DM target must still be an allowlisted user.
      if (target.kind === 'dm' && !isAllowed({ id: target.userId, username: '' })) {
        return { sent: false, reason: 'not-allowlisted' };
      }
      const channel = await resolveChannelForKey(sessionKey);
      return await sendToChannelObject(channel, text);
    } catch (error) {
      log('discord proactive send failed:', String(error?.message || error).split('\n')[0]);
      return { sent: false, reason: String(error?.message || error).split('\n')[0].slice(0, 200) };
    }
  }

  async function sendToChannel(channelId, text) {
    if (!client?.user) return { sent: false, reason: 'not-connected' };
    const channel = await resolveChannel(channelId);
    return sendToChannelObject(channel, text);
  }

  /**
   * Delete Ramo's own visible messages in a channel (last 500 examined):
   * bulk where Discord allows, individual otherwise (older than 14 days).
   * Tracking refs for the deleted messages are forgotten. Returns the
   * number deleted. the owner’s messages are never touched.
   */
  async function deleteBotMessagesInChannel(channelId) {
    const channel = await resolveChannel(channelId);
    const botId = client?.user?.id || botUserId;
    if (!channel?.messages?.fetch || !botId) return 0;
    const mine = [];
    let before;
    while (mine.length < 500) {
      const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
      if (!batch) break;
      const list = typeof batch.values === 'function' ? [...batch.values()] : Array.isArray(batch) ? [...batch] : [];
      if (!list.length) break;
      mine.push(...list.filter((m) => m.author?.id === botId));
      if (list.length < 100) break;
      before = list[list.length - 1].id;
    }
    if (!mine.length) return 0;
    const ids = new Set(mine.map((m) => String(m.id)));
    const done = new Set();
    if (typeof channel.bulkDelete === 'function') {
      try {
        const res = await channel.bulkDelete(mine, true);
        if (res) for (const id of (typeof res.keys === 'function' ? res.keys() : ids)) done.add(String(id));
      } catch { /* fall through to individual deletes */ }
    }
    let deleted = done.size;
    for (const m of mine) {
      if (done.has(String(m.id))) continue;
      try { await m.delete(); deleted++; } catch { /* already gone */ }
    }
    for (const ex of exchanges.values()) {
      ex.replyRefs = (ex.replyRefs || []).filter((ref) => !ids.has(ref.id));
      ex.externalRefs = (ex.externalRefs || []).filter((ref) => !ids.has(ref.id));
    }
    saveExchanges();
    return deleted;
  }

  async function deleteChannelMessage(channelId, messageId) {
    const channel = await resolveChannel(channelId);
    if (!channel?.messages?.fetch) return false;
    try {
      const message = await channel.messages.fetch(messageId);
      await message.delete();
      return true;
    } catch { return false; }
  }

  /**
   * Fetch a channel's visible history (up to `limit` messages, newest pages
   * walking backwards) and group it into the owner’s turns with Ramo's replies.
   */
  async function fetchHistoryFor(sessionKey, { limit = 500 } = {}) {
    const channel = await resolveChannelForKey(sessionKey);
    if (!channel?.messages?.fetch) return { turns: [], botMessages: [], botReplyTexts: [], channelName: channel?.name || null, guildName: channel?.guild?.name || null };
    const all = [];
    let before;
    while (all.length < limit) {
      const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      const list = typeof batch.values === 'function' ? [...batch.values()] : [...batch];
      if (!list.length) break;
      all.push(...list);
      if (list.length < 100) break;
      before = list[list.length - 1].id;
    }
    all.sort((a, b) => Number(a.createdTimestamp || 0) - Number(b.createdTimestamp || 0));
    const botId = client.user.id;
    const turns = [];
    const botMessages = [];
    let current = null;
    for (const m of all) {
      if (m.author?.id === botId) {
        const record = { id: String(m.id), text: String(m.content || ''), referenceId: m.reference?.messageId ? String(m.reference.messageId) : null };
        botMessages.push(record);
        const target = (record.referenceId && turns.find((t) => t.id === record.referenceId)) || current;
        if (target) {
          if (!target.replyText) target.replyText = record.text;
          target.replyIds.push(record.id);
        }
        continue;
      }
      if (!isAllowed(m.author)) continue;
      let text = String(m.content || '').trim();
      if (m.guild) {
        const addressed = guildAddressedText(text, botId);
        if (addressed === null) continue;
        text = addressed;
      }
      const attachments = allAttachmentsOf(m);
      current = {
        id: String(m.id),
        text,
        username: m.author?.username || '',
        createdAt: m.createdAt ? new Date(m.createdAt).toISOString() : (m.createdTimestamp ? new Date(m.createdTimestamp).toISOString() : ''),
        hasImage: attachments.some((a) => isImageAttachment(a)),
        hasAudio: attachments.some((a) => isAudioAttachment(a)),
        hasDoc: attachments.some((a) => !isImageAttachment(a) && !isAudioAttachment(a)),
        replyText: '',
        replyIds: [],
      };
      turns.push(current);
    }
    return {
      turns,
      botMessages,
      botReplyTexts: botMessages.map((b) => b.text),
      channelId: channel.id || null,
      channelName: channel.name || null,
      guildName: channel.guild?.name || null,
    };
  }

  /**
   * the owner’s 👍/👎 (and everyone else's) user ids on one of Ramo's report
   * messages, for feed feedback ingestion. Returns {up:[ids], down:[ids]}
   * or null when the message/channel cannot be read.
   */
  async function fetchMessageReactions(sessionKey, messageId) {
    if (!client?.user) return null;
    try {
      const channel = await resolveChannelForKey(sessionKey);
      if (!channel?.messages?.fetch) return null;
      const message = await channel.messages.fetch(String(messageId));
      if (!message) return null;
      const out = { up: [], down: [] };
      for (const [emoji, key] of [['👍', 'up'], ['👎', 'down']]) {
        const reaction = message.reactions?.cache?.get?.(emoji);
        if (!reaction?.users?.fetch) continue;
        const users = await reaction.users.fetch().catch(() => null);
        if (users) out[key] = [...users.keys()].map(String);
      }
      return out;
    } catch {
      return null;
    }
  }

  return {
    start,
    stop,
    sendProactive,
    sweepOrphans,
    fetchHistoryFor,
    fetchMessageReactions,
    sendToChannel,
    deleteChannelMessage,
    deleteBotMessagesInChannel,
    attachExternalSent,
    handleMessage,
    handleMessageUpdate,
    handleMessageDelete,
    handleMessageReaction,
    handleInteraction,
    setPresence,
    status: () => ({ configured: !!config.configured, connected: !!botUserId, appId: config.appId || '', allowlistCount: currentAllowlist().length, presence: lastPresence }),
    client: () => client,
    exchanges: () => exchanges,
  };
}

module.exports = {
  loadDiscordConfig, discordConfigFrom,
  splitDiscordText,
  suppressDiscordLinkEmbeds,
  guildAddressedText,
  sessionKeyFor,
  parseDiscordSessionKey,
  appendDiscordOutbox,
  createDiscordOutboxWatcher,
  imageAttachmentsOf,
  createBusyTracker,
  buildDiscordCommands,
  createDiscordChannel,
  DISCORD_LIMIT,
  REGEN_EMOJI,
};
