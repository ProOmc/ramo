'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');
const { WorkService } = require('../runtime/service.cjs');
const { localChat } = require('../runtime/main.cjs');
const { ollamaChat } = require('../runtime/ollama.cjs');
const { validateImages, validateVideos, VIDEO_MAX_BYTES, VIDEO_MAX_COUNT, hasImages } = require('../runtime/vision.cjs');
// Personal bench profiles (private model pins) ship only in the personal
// build; the gateway must also run where they are absent (public builds),
// so the Fast row falls back to a generic local-Ollama row there.
let MODELS = null;
let PRIVATE_TIERS = null;
try { ({ MODELS, PRIVATE_TIERS } = require('../runtime/self-eval-pc-models.cjs')); } catch { /* public build: no private bench profiles */ }
const { GATEWAY_VERSION } = require('../runtime/agent-controller.cjs');
const { createPhoneSessions, phoneCode, equal, samePhoneOrigin } = require('../runtime/phone-session.cjs');
const { configuredModels, readModelSettings } = require('../runtime/model-catalogue.cjs');
const { createInventoryCache, localOllamaChatName } = require('../runtime/ollama-inventory.cjs');
const sampling = require('../runtime/sampling.cjs');
const { createModelLock } = require('../runtime/model-lock.cjs');
const { readFeed } = require('../runtime/feed-read.cjs');
const { readPreferences, savePreferences, preferenceBrief, preferenceQueries } = require('../feed/preferences.cjs');
const { ingestFeedFeedback, reportMetaForEntry, appendDiscordMessageMappings, rateReportItem, readFeedbackRecords, summarizeFeedback } = require('../feed/feedback.cjs');
const { storePaths } = require('../feed/store.cjs');
const { createFeedRunner, pendingFeedCount } = require('../runtime/feed-run.cjs');
const { createCollector, createBrowserDriver } = require('../feed/collector.cjs');
const { runFeedNight, FEED_NIGHT_AUTOMATION, gpuBusyNow, collectPublications, runDailyReport } = require('../feed/night.cjs');
const { createModelJudge, planFeedSearch } = require('../runtime/feed-judge.cjs');
const { createUnboundLauncher } = require('./unbound-launcher.cjs');
const { createWebTools } = require('./web-tools.cjs');
const { createSessionTools } = require('./session-tools.cjs');
const { createAttachmentService, promptWithAttachment, attachmentFromText, readMemory, memoryCommand, flattenTree } = require('./features.cjs');
const { createWebBrowserHost } = require('./browser-host.cjs');
const { createEmailHost } = require('../runtime/email-host.cjs');
const integrations = require('../runtime/integrations.cjs');
const { createPolystrataLifecycle } = require('../runtime/polystrata-lifecycle.cjs');
const { createBasaltLifecycle, matchesBasaltRow } = require('../runtime/basalt-lifecycle.cjs');
const { readRegistry, upsertEntries, tombstoneEntry, deletedSets, projectSessions } = require('../runtime/shared-chats.cjs');
const { createVramIdleClearer } = require('../runtime/vram-idle.cjs');
const { createAutomationScheduler, ensureAutomation } = require('../runtime/automations.cjs');
const {createDiscordFeature} = require('../discord/discord-feature.cjs');
const { loadDiscordConfig, createDiscordChannel, createBusyTracker, appendDiscordOutbox, createDiscordOutboxWatcher, suppressDiscordLinkEmbeds } = require('../discord/discord-channel.cjs');
const { createDiscordAttachmentPreparer, createDiscordVoiceTranscriber, sniffImageMime, sniffVideoMime, extractAttachDirectives, absolutePathsInText, resolveDiscordAttachments, planReconciliation } = require('../discord/discord-media.cjs');

/** Longest accepted video (probed with ffprobe when available). */
const VIDEO_MAX_SECONDS = 180;

/** Duration of an in-memory video via ffprobe on stdin; null when unknown/unavailable. */
function probeVideoSeconds(buffer) {
  const basaltDir = path.join(os.homedir(), 'Basalt');
  const candidates = [
    process.env.RAMO_FFPROBE || 'ffprobe',
    path.join(basaltDir, 'basalt-v0.7.3-windows-x64', 'bin', 'ffprobe.exe'),
    path.join(basaltDir, 'basalt-v0.7.0-windows-x64', 'bin', 'ffprobe.exe'),
  ].filter(Boolean);
  const tryCandidate = (index) => new Promise((resolve) => {
    if (index >= candidates.length) return resolve(null);
    let child;
    try {
      child = execFile(candidates[index], ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', 'pipe:0'], { timeout: 30000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) {
          if (error.code === 'ENOENT') return resolve(tryCandidate(index + 1));
          return resolve(null);
        }
        const seconds = Number(String(stdout || '').trim());
        resolve(Number.isFinite(seconds) ? seconds : null);
      });
    } catch { return resolve(tryCandidate(index + 1)); }
    child.stdin?.on('error', () => {});
    child.stdin?.end(buffer);
  });
  return tryCandidate(0);
}
const { annotate: annotateInjection } = require('../runtime/injection-guard.cjs');
const UPDATE_SCREENSHOTS = new Set([
  'ramo-update-2026-12-03-web-welcome.png',
  'ramo-update-2026-12-03-web-workspace.png',
  'ramo-update-2026-12-03-desktop-welcome.png',
  'ramo-update-2026-12-03-desktop-welcome-v2.png',
  'ramo-update-2026-12-03-desktop-welcome-v3.png',
  'ramo-update-2026-12-03-desktop-welcome-v4.png',
  'ramo-update-2026-12-03-desktop-welcome-v5.png',
  'ramo-update-2026-12-03-desktop-welcome-v6.png',
  'ramo-update-2026-12-03-desktop-welcome-v7.png',
  'ramo-update-2026-12-03-desktop-welcome-v8.png',
  'ramo-update-2026-12-03-desktop-welcome-v9.png',
  'ramo-update-2026-12-03-desktop-welcome-v10.png',
  'ramo-update-2026-12-03-desktop-welcome-v11.png',
  'ramo-update-2026-12-03-desktop-welcome-v12.png',
  'ramo-update-2026-12-03-desktop-welcome-v13.png',
  'ramo-update-2026-12-03-desktop-welcome-v14.png',
  'ramo-update-2026-12-03-desktop-welcome-v15.png',
  'ramo-update-2026-12-03-desktop-welcome-v16.png',
  'ramo-update-2026-12-03-desktop-welcome-v17.png',
  'ramo-update-2026-12-03-desktop-welcome-v18.png',
  'ramo-update-2026-12-03-desktop-welcome-v19.png',
  'ramo-update-2026-12-03-desktop-welcome-v20.png',
  'ramo-update-2026-12-03-desktop-welcome-v21.png',
  'ramo-update-2026-12-03-desktop-welcome-v22.png',
  'ramo-update-2026-12-03-desktop-welcome-v23.png',
  'ramo-update-2026-12-03-desktop-welcome-v24.png',
  'ramo-update-2026-12-03-desktop-welcome-v24-arc-zoom.png',
  'ramo-update-2026-12-03-desktop-hub-v1.png',
  'ramo-update-2026-12-03-desktop-hub-v2.png',
  'ramo-update-2026-12-03-desktop-hub-v3.png',
  'ramo-update-2026-12-04-desktop-welcome-v4.png',
  'ramo-update-2026-12-05-desktop-welcome-v5.png',
  'ramo-update-2026-12-05-desktop-welcome-v6.png',
  'ramo-update-2026-12-05-web-welcome-v6.png',
  'ramo-update-2026-12-05-web-mobile-welcome-v6.png',
  'audit-01.png', 'audit-02.png', 'audit-03.png', 'audit-04.png', 'audit-05.png', 'audit-06.png', 'audit-07.png',
  'audit-08.png', 'audit-09.png', 'audit-10.png', 'audit-11.png', 'audit-12.png', 'audit-13.png',
  'ramo-update-2026-12-05-desktop-welcome-v7.png',
  'ramo-update-2026-12-05-desktop-sidebar-v7.png',
  'ramo-update-2026-12-05-web-mobile-needs-v7.png',
  'ramo-update-2026-12-05-desktop-welcome-v8.png',
  'ramo-update-2026-12-05-web-mobile-v8.png',
  'ramo-update-2026-12-05-web-core-frame-a.png',
  'ramo-update-2026-12-05-web-core-frame-b.png',
  'ramo-update-2026-12-05-web-browser-e2e-mobile.png',
  'ramo-update-2026-12-05-gmail-desktop-challenge.png',
  'ramo-update-2026-12-05-gmail-web-rejected.png',
  'ramo-update-2026-12-06-gmail-desktop-inbox.png',
  'ramo-update-2026-12-06-qwen4-picker.png',
  'ramo-update-2026-12-06-desktop-qwen4-switch.png',
  'ramo-update-2026-12-06-unify-desktop.png',
  'ramo-update-2026-12-06-chips-desktop.png',
  'ramo-update-2026-12-06-chips-desktop-composer.png',
  'ramo-update-2026-12-06-chips-web-mobile.png',
  'ramo-update-2026-12-06-chips-web-jump.png',
  'ramo-update-2026-12-06-unload-web.png',
  'ramo-update-2026-12-06-unload-desktop.png',
  'ramo-update-2026-12-06-grounded-desktop-home.png',
  'ramo-update-2026-12-06-grounded-desktop-generating.png',
  'ramo-update-2026-12-06-grounded-desktop-composer.png',
  'ramo-update-2026-12-06-grounded-web-mobile.png',
  'ramo-update-2026-12-06-reasoning-before-web.png',
  'ramo-update-2026-12-06-reasoning-after-web.png',
  'ramo-update-2026-12-06-reasoning-after-open-web.png',
  'ramo-update-2026-12-06-plain-desktop-composer.png',
  'ramo-update-2026-12-06-plain-desktop-home.png',
  'ramo-update-2026-12-06-plain-web-mobile.png',
  'ramo-update-2026-12-06-reasoning-indent-web.png',
  'ramo-update-2026-12-06-reasoning-samesize-web.png',
  'ramo-update-2026-12-06-chats-visible-desktop.png',
  'ramo-update-2026-12-06-model-menu-fixed.png',
  'ramo-update-2026-12-06-qwen4-desktop-fixed.png',
  'ramo-update-2026-12-06-autoscroll-desktop.png',
  'ramo-update-2026-12-06-clean-names-desktop.png',
  'ramo-update-2026-12-06-nav-generating-desktop.png',
  'ramo-update-2026-12-06-nav-newchat-desktop.png',
  'ramo-update-2026-12-03-desktop-workspace.png',
  'ramo-update-2026-12-03-web-delete-before.png',
]);

const ROOT = path.resolve(__dirname, '../..');
const STATIC_DIR = path.join(process.env.RAMO_APP_DIR || path.join(ROOT,'app'), 'web');
const DATA_DIR = process.env.RAMO_DATA_DIR || path.join(os.homedir(), 'AppData', 'Roaming', 'Ramo', 'work');
const PID_FILE = path.join(DATA_DIR, 'server.pid');
const DEFAULT_PORT = 8787;
const MODEL_IDS = ['inkling-unbound-v3-polystrata', 'qwen4-35b-a3b', 'qwen4-basalt', 'qwen35-9b', 'fast', 'qwen36-35b', 'lfm3', 'bonsai-2-2b', 'bonsai-2-4b'];
const LABELS = {
  'inkling-unbound-v3-polystrata': 'Inkling 2 Mini Unbound',
  'qwen4-35b-a3b': 'Qwen 4 35B',
  'qwen4-basalt': 'Qwen 4 35B (Basalt)',
  fast: 'Qwen3.5 Heretic 4B',
  'qwen35-9b': 'Qwen3.5 Heretic 9B',
  'qwen36-35b': 'Qwen 3.6 35B',
  'lfm3': 'LFM3 1.7B (test)',
  'bonsai-2-2b': 'Bonsai-2 2B (test)',
  'bonsai-2-4b': 'Bonsai-2 4B (test)',
};

function gpuStatus(run = execFileSync) {
  try {
    const output = run('nvidia-smi', ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const line = String(output).split(/\r?\n/).find((row) => row.trim());
    if (!line) return { available: false, reason: 'No NVIDIA GPU reported.' };
    const fields = line.split(',').map((field) => field.trim());
    const name = fields.slice(0, -4).join(', ');
    if (!name || fields.length < 5) return { available: false, reason: 'GPU counters are unavailable.' };
    const [load, used, total, temperature] = fields.slice(-4).map(field => {
      if (!field) return undefined; // Number('') is 0, not a measured idle GPU.
      const value = Number(field);
      return Number.isFinite(value) ? value : undefined;
    });
    const utilization = load >= 0 && load <= 100 ? load : undefined;
    const memoryUsed = used >= 0 ? used : undefined;
    const memoryTotal = total > 0 ? total : undefined;
    if (utilization == null && memoryUsed == null && memoryTotal == null && temperature == null) {
      return { available: false, reason: 'GPU counters are unavailable.' };
    }
    return { available: true, name, utilization, memoryUsed, memoryTotal, temperature, checkedAt: Date.now() };
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function modelRows() {
  return MODEL_IDS.map((id) => {
    const p = id === 'fast'
      ? (PRIVATE_TIERS?.fast
          ? { kind: PRIVATE_TIERS.fast.kind, port: PRIVATE_TIERS.fast.port, modelName: PRIVATE_TIERS.fast.model, ctx: 131072, sampling: {} }
          : { kind: 'ollama', port: 11434, modelName: '', ctx: 131072, sampling: {} })
      : MODELS?.[id] || { kind: 'ollama', port: 11434, modelName: '', ctx: 32768, sampling: {} };
    return {
      id, label: LABELS[id], model: p.modelName, kind: p.kind, port: p.port,
      context: p.ctx, vision: true, memoryTier: id === 'qwen36-35b' ? 'deep' : id === 'fast' ? 'fast' : 'standard',
      // Displayed defaults are the vendor profile for chat; the worker
      // picks chat vs agentic sampling per call (tools available = agentic).
      outputTokens: -1, temperature: sampling.samplingFor(id).temperature,
      topP: sampling.samplingFor(id).topP, headerTimeoutMs: p.headerTimeoutMs,
      endpoint: `http://127.0.0.1:${p.port}${p.kind === 'ollama' ? '/api/chat' : '/v1/chat/completions'}`,
      detail: id === 'inkling-unbound-v3-polystrata' ? 'PolyStrata · default agent' : id === 'qwen4-35b-a3b' ? 'PolyStrata · deep research' : id === 'qwen4-basalt' ? 'Basalt · fast engine' : id === 'fast' ? 'Fast · local Ollama' : id === 'qwen36-35b' ? 'Deep mode · local llama.cpp' : 'Local Ollama',
    };
  });
}

function probe(model) {
  if (model.kind === 'api') return Promise.resolve({ online: true, ready: true, context: model.context });
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: model.port, path: model.kind === 'ollama' ? '/api/tags' : '/v1/models', timeout: 1800, agent: false }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; if (raw.length > 1048576) req.destroy(); });
      res.on('end', () => {
        try {
          const body = JSON.parse(raw);
          const online = res.statusCode === 200 && (model.kind === 'ollama' ? Array.isArray(body.models) : Array.isArray(body.data));
          const row = model.kind === 'ollama'
            ? body.models?.find((entry) => [entry.name, entry.model].some((name) => name === model.model || name === model.model + ':latest'))
            : body.data?.find((entry) => model.id === 'qwen4-basalt' ? matchesBasaltRow(model.model, entry) : entry.id === model.model || entry.aliases?.includes(model.model) || (entry.id && model.model.startsWith(entry.id)));
          const state = typeof row?.status === 'string' ? row.status : row?.status?.value;
          const ready = online && !!row && !['starting', 'loading', 'failed', 'error', 'unloaded', 'sleeping', 'stopped'].includes(String(state).toLowerCase());
          resolve({ online, ready, context: Number(row?.meta?.n_ctx || row?.context_length) || model.context });
        } catch { resolve({ online: false, ready: false, context: model.context }); }
      });
    });
    req.on('error', () => resolve({ online: false, ready: false, context: model.context }));
    req.on('timeout', () => req.destroy());
  });
}

/** Read only the first line (the session header) without loading whole files. */
function readFirstLine(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(65536);
    const n = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, n).toString('utf8');
    const nl = text.indexOf('\n');
    return (nl >= 0 ? text.slice(0, nl) : text).replace(/\r$/, '');
  } finally {
    fs.closeSync(fd);
  }
}
function sessionHeaderOf(file) {
  try { return JSON.parse(readFirstLine(file)); } catch { return null; }
}

function readSessionMetadata(sessionId, DATA_DIR) {
  try {
    const sessionsDir = path.join(DATA_DIR, 'sessions');
    const files = fs.readdirSync(sessionsDir).filter((name) => name.endsWith('.jsonl'));
    for (const name of files) {
      const file = path.join(sessionsDir, name);
      const header = sessionHeaderOf(file);
      if (!header) continue;
      if (header.id === sessionId) {
        const raw = fs.readFileSync(file, 'utf-8');
        const lines = raw.split(/\r?\n/).filter((line) => line.trim());
        let title = 'New conversation';
        let firstUser = '';
        let model = MODEL_IDS[0];
        let thinking = 'on';
        let mode = 'assistant';
        let created = new Date(header.timestamp).getTime();
        let updated = created;
        for (const line of lines.slice(1)) {
          try {
            const entry = JSON.parse(line);
            if (entry.type === 'session_info') { if (entry.name) title = entry.name; if (entry.mode) mode = entry.mode; }
            else if (entry.type === 'model_change' && entry.modelId) model = entry.modelId;
            else if (entry.type === 'thinking_level_change' && entry.level) thinking = entry.level;
            else if (entry.type === 'message' && entry.message?.role === 'user' && !firstUser) firstUser = textContent(entry.message).replace(/\s+/g, ' ').trim().slice(0, 72);
            if (entry.timestamp) updated = new Date(entry.timestamp).getTime();
          } catch {}
        }
        return { id: sessionId, title: title && !['New conversation', 'Saved conversation', 'New chat', 'Main'].includes(title) ? title : (firstUser || title), model, thinking, permission: 'full', sessionId, created, updated, cwd: header.cwd, mode };
      }
    }
  } catch {}
  return null;
}

function sessionHistory(dataDir, sessionId) {
  if (!sessionId) return [];
  try {
    const sessionsDir = path.join(dataDir, 'sessions');
    const name = fs.readdirSync(sessionsDir).find((file) => file.endsWith('.jsonl') && sessionHeaderOf(path.join(sessionsDir, file))?.id === sessionId);
    if (!name) return [];
    const entries = fs.readFileSync(path.join(sessionsDir, name), 'utf-8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    return entries.filter((entry) => entry.type === 'message' && ['user', 'assistant'].includes(entry.message?.role)).map((entry) => ({
      role: entry.message.role,
      content: typeof entry.message.content === 'string' ? entry.message.content : (entry.message.content || []).filter((block) => block.type === 'text').map((block) => block.text || '').join('\n'),
    }));
  } catch { return []; }
}

function deleteSessionFile(dataDir, sessionId) {
  if (!sessionId) return false;
  const sessionsDir = path.join(dataDir, 'sessions');
  for (const name of fs.readdirSync(sessionsDir).filter((entry) => entry.endsWith('.jsonl'))) {
    const file = path.join(sessionsDir, name);
    const header = sessionHeaderOf(file);
    if (!header) continue;
    if (header.type === 'session' && header.id === sessionId) {
      try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      return true;
    }
  }
  return false;
}

function writeSessionMetadata(sessionId, meta, DATA_DIR) {
  try {
    const sessionsDir = path.join(DATA_DIR, 'sessions');
    const files = fs.readdirSync(sessionsDir).filter((name) => name.endsWith('.jsonl'));
    for (const name of files) {
      const file = path.join(sessionsDir, name);
      const header = sessionHeaderOf(file);
      if (!header || header.id !== sessionId) continue;
      const raw = fs.readFileSync(file, 'utf-8');
      const lines = raw.split(/\r?\n/).filter((line) => line.trim());
      const entries = [];
      for (const line of lines.slice(1)) { try { entries.push(JSON.parse(line)); } catch { /* skip torn line */ } }
      // Current values (last-wins, exactly how the kernel and the shared
      // projection read them). Metadata is APPEND-ONLY: appending a fresh
      // entry chained to the last one supersedes the old value for every
      // reader, and can never clobber lines the desktop kernel appended
      // after we read the file — unlike the old whole-file rewrite, which
      // lost concurrent turns and shared one fixed `.tmp` name.
      let currentTitle;
      let currentModel;
      let currentThinking;
      for (const entry of entries) {
        if (entry.type === 'session_info' && entry.name) currentTitle = entry.name;
        else if (entry.type === 'model_change' && entry.modelId) currentModel = entry.modelId;
        else if (entry.type === 'thinking_level_change') currentThinking = entry.level || entry.thinkingLevel || currentThinking;
      }
      const additions = [];
      let parentId = entries.length ? entries[entries.length - 1].id : null;
      const stamp = Date.now();
      const rand = Math.random().toString(36).slice(2, 8);
      const push = (entry) => {
        entry.id = `meta-${stamp}-${rand}-${additions.length}`;
        entry.parentId = parentId;
        entry.timestamp = new Date().toISOString();
        additions.push(entry);
        parentId = entry.id;
      };
      if (meta.title !== undefined && meta.title !== currentTitle) push({ type: 'session_info', name: meta.title, mode: meta.mode });
      if (meta.model && meta.model !== currentModel) push({ type: 'model_change', provider: 'local', modelId: meta.model });
      if (meta.thinking && meta.thinking !== currentThinking) push({ type: 'thinking_level_change', level: meta.thinking });
      if (additions.length) {
        fs.appendFileSync(file, additions.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
      }
      return true;
    }
  } catch (error) {
    console.error('writeSessionMetadata error:', error);
  }
  return false;
}
function tailscaleAddress() {
  if (process.env.RAMO_WEB_HOST) return process.env.RAMO_WEB_HOST;
  const output = execFileSync('tailscale', ['ip', '-4'], { encoding: 'utf8', timeout: 5000 }).trim();
  const address = output.split(/\r?\n/).map((line) => line.trim()).find((line) => /^100\.\d+\.\d+\.\d+$/.test(line));
  if (!address) throw new Error('No Tailscale IPv4 address found. The web app will not listen on LAN or public interfaces.');
  return address;
}
function textContent(message) {
  if (typeof message?.content === 'string') return message.content;
  return (message?.content || []).filter((block) => block.type === 'text').map((block) => block.text || '').join('\n');
}
function visibleMessages(state) {
  return (state?.messages || []).flatMap((message, index) => {
    if (!['user', 'assistant', 'toolResult'].includes(message.role)) return [];
    const rawText = textContent(message);
    const parsed = message.role === 'user' ? attachmentFromText(rawText) : { text: rawText, attachments: [] };
    return [{
      entryId: state.messageEntryIds?.[index],
      role: message.role === 'toolResult' ? 'tool' : message.role,
      text: parsed.text, at: message.timestamp || Date.now(),
      status: message.stopReason, error: message.errorMessage,
      thinking: message.role === 'assistant' ? (message.content || []).filter((block) => block.type === 'thinking').map((block) => block.thinking || '').join('\n') : '',
      toolCalls: message.role === 'assistant' ? (message.content || []).filter((block) => block.type === 'toolCall').map((block) => ({ id: block.id, name: block.name, arguments: block.arguments })) : [],
      parts: Array.isArray(message.content) ? message.content.flatMap((block) => {
        if (block.type === 'thinking' && block.thinking) return [{ type: 'thinking', text: block.thinking }];
        if (block.type === 'text' && block.text) return [{ type: 'text', text: block.text }];
        if (block.type === 'toolCall') return [{ type: 'toolCall', call: { id: block.id, name: block.name, arguments: block.arguments } }];
        return [];
      }) : [],
      toolName: message.toolName, toolCallId: message.toolCallId, isError: message.isError === true,
      images: Array.isArray(message.content) ? message.content.filter((block) => block.type === 'image').map((block) => ({ data: block.data, mimeType: block.mimeType })) : [],
      attachments: parsed.attachments, usage: message.usage || null, durationMs: message.durationMs || null, model: message.model || null,
    }];
  });
}
async function readJson(req, limit = 12 * 1024 * 1024) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > limit) throw new Error('Request is too large.'); }
  return raw ? JSON.parse(raw) : {};
}
function json(res, status, value) {
  if (!res || res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(value??null);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

function createRamoWeb(options = {}) {
  const clients = new Set();
  const dataDir = options.dataDir || DATA_DIR;
  const {createTasks}=require('../runtime/task-manager.cjs');
  const tasks=createTasks(options.dataDir||DATA_DIR,event=>{for(const res of clients)res.write('data: '+JSON.stringify(event)+'\n\n')});
  const hostTools=()=>[...webTools.declarations,...sessionTools.declarations.filter(t=>!webTools.declarations.some(w=>w.name===t.name))];
  const aliases={qwen4basalt:'qwen4-basalt',qwen4:'qwen4-35b-a3b',unbound:'inkling-unbound-v3-polystrata',qwen36:'qwen36-35b'};
  function resolveId(id){
    if (models.some(row => row.id === id)) return id;
    const alias = aliases[id];
    if (models.some(row => row.id === alias)) return alias;
    return models.find(row => row.model.replace(/:latest$/, '') === String(id).replace(/^ollama:/, '').replace(/:latest$/, ''))?.id || id;
  }
  function assertIdle(){if(tasks.active||opening||generating)throw Error('Wait for the current operation to finish.')}
  let sample=null;
  function cachedGpu(){
   if(!sample||Date.now()-sample.at>5000)sample={at:Date.now(),value:new Promise(resolve=>execFile('nvidia-smi',['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu','--format=csv,noheader,nounits'],{timeout:3000,windowsHide:true},(e,out)=>resolve(e?{available:false}:gpuStatus(()=>out))))};
   return sample.value;
  }
  const browserSessions = new Map();
  const models = [];
  const configPath = path.join(path.dirname(dataDir), 'api-providers.json');
  const privateTiers = {fast:'fast','inkling-unbound-v3-polystrata':'smart','qwen4-35b-a3b':'superSmart'};
  const presets = options.modelPresets || (MODELS ? modelRows().filter(m=>m.port!==11439).map(m=>({...m,tier:privateTiers[m.id]})) : []);
  const inventory = createInventoryCache();
  const refreshCatalogue = (settings = readModelSettings(configPath)) => {
    const rows = configuredModels({...settings, presets, inventory:inventory.current(settings.ollamaPort)});
    const existing = new Map(models.map(row => [row.id + ':' + row.port, row]));
    models.splice(0, models.length, ...rows.map(row => {
      const current = existing.get(row.id + ':' + row.port);
      return current ? Object.assign(current, row) : row;
    }));
    return models;
  };
  const refreshCatalogueOnline = async (force=false) => {
    const settings = readModelSettings(configPath);
    // The untouched personal preset build should not wait on an unused port.
    if (!presets.length || Object.keys(settings.tierModels).length) await inventory.load(settings.ollamaPort, force);
    return refreshCatalogue();
  };
  const defaultModelId = () => {
    const available = refreshCatalogue();
    return available.find(row => row.tiers.includes('fast'))?.id || available.find(row => row.kind !== 'api')?.id || '';
  };
  refreshCatalogue();
  const pendingApprovals = new Map();
  let opening = null;
  let unboundStartup = { status: 'idle', message: '' };
  let activeSessionId = null;
  let thinkingDefault = 'on';
  fs.mkdirSync(path.join(dataDir, 'assistant'), { recursive: true });
  const unboundLauncher = createUnboundLauncher({
    logFile: path.join(dataDir, 'unbound-startup.log'),
    onStatus: (status, message) => {
      unboundStartup = { status, message };
      const model = models.find((item) => item.id === 'inkling-unbound-v3-polystrata');
      if (model) model.starting = ['starting', 'loading'].includes(status);
      broadcast({ type: 'web_model_status', model: 'inkling-unbound-v3-polystrata', status, message });
    },
  });
  const webTools = createWebTools(fetch, dataDir);
  const sessionTools = createSessionTools(dataDir);
  const privateWork = process.env.APPDATA && path.resolve(process.env.APPDATA,'Ramo','work');
  const useBrave = process.platform === 'win32' && !!privateWork && path.resolve(dataDir).toLowerCase() === privateWork.toLowerCase();
  const webBrowserHost = createWebBrowserHost({profileDir:path.join(dataDir,'agent-browser'),useBrave});
  const polyLifecycle = options.polyLifecycle || createPolystrataLifecycle({ logFileFor: (profile) => path.join(dataDir, `polystrata-${profile.id}.log`) });
  const basaltLifecycle = options.basaltLifecycle || createBasaltLifecycle({ logFileFor: () => path.join(dataDir, 'basalt-qwen4.log') });
  // A model name, port, or recent Ramo request is not proof this host owns it.
  const unloadOwnedPoly = async id => {
    const child = unboundLauncher.child;
    if (id === 'unbound' && child?.pid && child.exitCode == null && child.signalCode == null) {
      unboundLauncher.close();
      return {unloaded:true};
    }
    return polyLifecycle.unload(id);
  };
  const vramIdle = createVramIdleClearer({ dataDir,
    unloadOwned:async item => item.kind==='basalt' ? (await basaltLifecycle.stop()).stopped :
      item.kind==='polystrata' ? (await unloadOwnedPoly(item.id)).unloaded : false,
    ollamaPort: () => readModelSettings(configPath).ollamaPort });
  vramIdle.start();
  const purgeIdleEmpties = () => {
    try {
      const now = Date.now();
      for (const entry of readRegistry(dataDir)) {
        if (!entry.deleted && !entry.sessionId && !tasks.list().some(t=>t.chatId===entry.id&&['queued','running','preparing','interrupted'].includes(t.status)) && entry.id !== 'main' && now - Number(entry.updated || entry.created || 0) >= 5 * 60_000) tombstoneEntry(dataDir, entry.id, null);
      }
    } catch {}
  };
  const emptyPurgeTimer = setInterval(purgeIdleEmpties, 60000);
  emptyPurgeTimer.unref?.();
  purgeIdleEmpties();
  const emailHost = createEmailHost({ configPath: path.join(path.dirname(dataDir), 'api-providers.json') });
  const attachments = createAttachmentService(dataDir);
  // Ollama-backed picker models load on demand once the Ollama server is
  // up; if it is down (no tray instance), start it the same way the desktop
  // model manager does, so the phone/web path never needs a manual load.
  let ollamaStartPending = null;
  const ollamaUp = (port) => new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/tags', timeout: 1500, agent: false }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode === 200)); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
  async function ensureOllamaServer(port, signal) {
    if (await ollamaUp(port)) return;
    if (!ollamaStartPending) {
      ollamaStartPending = (async () => {
        const exe = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Ollama', 'ollama.exe');
        if (!fs.existsSync(exe)) throw Error('Ollama is not installed at ' + exe + '.');
        const env = { ...process.env };
        if (port !== 11434) env.OLLAMA_HOST = '127.0.0.1:' + port;
        const child = spawn(exe, ['serve'], { windowsHide: true, stdio: 'ignore', env, detached: true });
        child.unref();
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline) {
          signal?.throwIfAborted();
          if (await ollamaUp(port)) return;
          await new Promise((r) => setTimeout(r, 500));
        }
        throw Error('Ollama service startup timed out on port ' + port + '.');
      })().finally(() => { ollamaStartPending = null; });
    }
    return ollamaStartPending;
  }
  const hostChat = async (model, body, options) => {
      if(runningSignal)options={...options,signal:AbortSignal.any([runningSignal.signal,...(options.signal?[options.signal]:[])])};
      if(model.kind==='api'){
        const {RamoApiProviders}=require('../native/ramo-api-providers.js');
        const provider=new RamoApiProviders({filePath:path.join(path.dirname(dataDir),'api-providers.json')});
        return provider.chat(model.profileId,body,options);
      }
      vramIdle.noteActivity(true);
      if (options.signal.aborted) throw new Error('Task stopped');
      // One local model read at a time across frontends (this gateway + the
      // desktop app share one server): concurrent reads thrash the expert cache.
      const modelLock = createModelLock({ file: path.join(dataDir, 'model-call.lock') });
      await modelLock.acquire(options.signal);
      try {
      if (model.id === 'inkling-unbound-v3-polystrata') {
        options.onPhase?.('loading');
        await basaltLifecycle.stop().catch(() => {});
        await polyLifecycle.unload('qwen4').catch(() => {});
        await unboundLauncher.ensure();
      } else if (model.id === 'qwen4-35b-a3b') {
        options.onPhase?.('loading');
        await basaltLifecycle.stop().catch(() => {});
        // The assigned model loads itself: no manual start in the picker or UI.
        if(unboundLauncher.child)await unloadOwnedPoly('unbound').catch(() => {});
        await polyLifecycle.switchTo('qwen4');
      } else if (model.id === 'qwen4-basalt') {
        options.onPhase?.('loading');
        await unloadOwnedPoly('unbound').catch(() => {});
        await polyLifecycle.unload('qwen4').catch(() => {});
        await basaltLifecycle.ensure({ signal: options.signal });
      } else if (model.id === 'qwen36-35b') {
        if(!(await probe(model)).ready)throw Error('Start Qwen3.6 35B manually before using it.');
        await basaltLifecycle.stop().catch(() => {});
        await unloadOwnedPoly('unbound').catch(() => {});
        await polyLifecycle.unload('qwen4').catch(() => {});
      } else if (model.kind === 'ollama') {
        options.onPhase?.('loading');
        await ensureOllamaServer(model.port, options.signal);
      }
      options.onPhase?.('processing');
      if (model.kind === 'ollama') {
        const localName = await localOllamaChatName(model.port, model.model);
        return await ollamaChat({ ...model, model: localName }, body, { ...options, headersTimeoutMs: model.headerTimeoutMs });
      }
      if (hasImages(body)) {
        const props = await fetch(`http://127.0.0.1:${model.port}/props`, { signal: options.signal }).then((r) => r.json());
        if (!props.modalities?.vision && !props.multimodal?.vision) throw new Error('The running local model does not have vision enabled.');
      }
      const payload = { ...body, model: model.model, stream: true, stream_options: { include_usage: true } };
      delete payload.ramo_work_mode;
      return await localChat(`http://127.0.0.1:${model.port}/v1/chat/completions`, payload, options);
      } finally { modelLock.release(); }
    };
  const service = options.service || new WorkService({
    appDir: process.env.RAMO_APP_DIR || path.join(ROOT, 'app'), dataDir, models: async () => refreshCatalogue(),
    hostTool: (name, args) => {
      if (sessionTools.declarations.some(d => d.name === name)) return sessionTools.execute(name, args, activeSessionId);
      return webTools.execute(name, args,tasks.active);
    },
    search: (args) => webTools.execute('web_search', args,tasks.active),
    browserTool: (tool,args)=>{webBrowserHost.select(tasks.active?.chatId||'main');return webBrowserHost.runTool(tool,args)},
    readerTool: (mode, args) => webBrowserHost.internal.extract(String(mode || 'content'), args || {}),
    readerGuard: { annotate: annotateInjection },
    emailTool: (tool, args) => emailHost.runTool(tool, args),
    chat: hostChat,
  });
  // One generation at a time, mirrored here so a browser that connects (or
  // reconnects) mid-answer can resume showing it: `generating` names the
  // chat, `liveSegments` is the ordered thinking/text/tool stream so far.
  let generating = null;
  let liveSegments = [];
  // One worker session at a time: every open+prompt sequence (web chat,
  // Discord turn, automation) runs under this lock so a second tab or
  // frontend can never switch the worker's active session between another
  // caller's open and its prompt. Abort routes deliberately bypass it.
  let runningSignal;
  const withTurnLock = (fn,spec) => tasks.submit(spec,async task=>{
    runningSignal=new AbortController();
    try{return await fn(task)}finally{runningSignal=null;generating=null;liveSegments=[]}
  });
  // The desktop service keeps its own bearer token. On the phone endpoint,
  // authenticate explicit sign-in via a short-lived, revocable browser
  // cookie. Never accept credentials in URLs (they can leak into history).
  // Env wins for the phone token; otherwise the saved Connections token.
  const integrationsPath = () => configPath;
  const phoneSessions = createPhoneSessions({
    readCode: () => phoneCode(() => integrations.readConfig(integrationsPath())),
  });
  const isAuthorized = req => {
    if (req.phone) return phoneSessions.authorized(req);
    const expected = options.token || phoneSessions.refresh();
    return !expected || equal(req.headers?.authorization, `Bearer ${expected}`);
  };
  const phoneSessionRequest = async (req, res) => {
    if (!req.phone) return json(res, 200, { authorized: isAuthorized(req), required: false });
    if (req.method === 'GET') return json(res, 200, { authorized: isAuthorized(req), required: !!phoneSessions.refresh() });
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
    if (!samePhoneOrigin(req)) return json(res, 403, { error: 'Open Ramo directly to sign in.' });
    const body = await readJson(req, 8192);
    const expected = phoneSessions.refresh();
    const secure = !!req.socket.encrypted || (req.socket.remoteAddress === '127.0.0.1' && String(req.headers.origin || '').startsWith('https://'));
    if (body.signOut === true) {
      res.setHeader('Set-Cookie', phoneSessions.clear(secure, req.headers?.cookie));
      return json(res, 200, { authorized: false, required: !!expected });
    }
    if (!expected) return json(res, 200, { authorized: true, required: false });
    if (phoneSessions.rateLimited()) return json(res, 429, { error: 'Too many attempts. Wait a minute and try again.' });
    if (!phoneSessions.accepts(expected, String(body.code || '').trim())) return json(res, 401, { error: 'That code doesn’t match. Check Settings → Connections on your PC.' });
    res.setHeader('Set-Cookie', phoneSessions.cookie(expected, secure));
    return json(res, 200, { authorized: true, required: true });
  };
  const liveStringify = (value) => { try { return typeof value === 'string' ? value : JSON.stringify(value || '').slice(0, 2000); } catch { return ''; } };
  const liveAppendText = (kind, text) => {
    if (!text) return;
    const last = liveSegments[liveSegments.length - 1];
    if (last && last.kind === kind) last.text += text;
    else liveSegments.push({ kind, text });
  };
  const observeLiveEvent = (event) => {
    try {
      if (event.type === 'agent_start') {
        generating = { sessionId: event.sessionId || generating?.sessionId, chatId: generating?.chatId || undefined };
        liveSegments = [];
        presenceSources.add('gateway');
        refreshDiscordPresence();
      } else if (event.type === 'message_update') {
        const delta = event.assistantMessageEvent;
        if (delta?.type === 'text_delta') liveAppendText('text', delta.delta);
        else if (delta?.type === 'thinking_delta') liveAppendText('thinking', delta.delta);
      } else if (event.type === 'tool_execution_start') {
        liveSegments.push({ kind: 'tool', tool: { id: event.toolCallId, name: event.toolName, status: 'Running', result: liveStringify(event.args) } });
      } else if (event.type === 'tool_execution_update') {
        const segment = liveSegments.find((item) => item.kind === 'tool' && item.tool.id === event.toolCallId);
        if (segment) segment.tool.result = liveStringify(event.partialResult);
      } else if (event.type === 'tool_execution_end') {
        const segment = liveSegments.find((item) => item.kind === 'tool' && item.tool.id === event.toolCallId);
        if (segment) { segment.tool.status = event.isError ? 'Failed' : 'Done'; segment.tool.result = liveStringify(event.result); }
      } else if (event.type === 'agent_settled' || event.type === 'agent_end') {
        if (!generating || !event.sessionId || event.sessionId === generating.sessionId) { generating = null; liveSegments = []; }
        presenceSources.delete('gateway');
        refreshDiscordPresence();
      }
    } catch {}
  };
  const livePayloadFor = (chat) => (generating && chat && generating.chatId === chat.id
    ? { taskId:tasks.active?.id, chatId: generating.chatId, sessionId: generating.sessionId, generating: true, segments: liveSegments }
    : null);
  const projectedMessages = (chat) => {
    if (!chat?.sessionId) return [];
    const proj = projectSessions(dataDir).find((session) => session.sessionId === chat.sessionId);
    if (!proj) return [];
    return proj.messages.map((message) => {
      if(message.role==='toolResult')return {...message,role:'tool'};
      if(message.role==='user')return {...message,...attachmentFromText(message.text)};
      const base = { entryId: message.entryId, role: message.role, text: message.text || '', at: message.at || Date.now(), thinking: message.thinking || '', toolCalls: message.toolCalls || [], images: message.images || [], parts: [] };
      if(message.parts){base.text=message.parts.filter(part=>part.type==='text').map(part=>part.text).join('\n');base.parts=message.parts;base.model=message.model;base.usage=message.usage;base.durationMs=message.durationMs;base.status=message.stopReason;base.error=message.errorMessage;return base}
      if (message.role === 'assistant') {
        if (message.thinking) base.parts.push({ type: 'thinking', text: message.thinking });
        if (message.text) base.parts.push({ type: 'text', text: message.text });
        for (const call of message.toolCalls || []) base.parts.push({ type: 'toolCall', call });
        base.model = message.model || null;
        base.status = message.stopReason;
      }
      return base;
    });
  };
  let busyHeartbeat = null;
  const broadcast = (event) => {
    // Heartbeat the VRAM activity stamp while a turn runs anywhere, so the
    // idle clearer (either host) cannot unload a model mid-generation.
    if (event.type === 'agent_start') {
      vramIdle.noteActivity(true);
      if (!busyHeartbeat) {
        busyHeartbeat = setInterval(() => vramIdle.noteActivity(true), 60_000);
        busyHeartbeat.unref?.();
      }
    } else if (event.type === 'agent_settled' || event.type === 'worker_exit') {
      if (busyHeartbeat) { clearInterval(busyHeartbeat); busyHeartbeat = null; }
      vramIdle.noteActivity();
    }
    if(event.type==='ui_request'&&event.method!=='permission')pendingApprovals.set(String(event.id),event);
    if (event.source!=='desktop' && event.type === 'ui_request' && event.method === 'permission') {
      // This frontend has no owner approval UI for local actions. Honor an
      // existing desktop Ask policy by declining, never by accepting for them.
      void service.request('uiResponse', { id: event.id, value: false }).catch(() => {});
      return;
    }
    if (event.type === 'ui_done' && event.id !== undefined) pendingApprovals.delete(String(event.id));
    observeLiveEvent(event);
    if (event.sessionId && generating && event.sessionId === generating.sessionId && generating.chatId) event = { ...event, chatId: generating.chatId };
    const packet = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of clients) res.write(packet);
  };
  service.on('event', event=>{tasks.observe(event);const t=tasks.active;broadcast(t?{...event,taskId:t.id,chatId:generating?.chatId||t.chatId,source:t.source}:event)});

  const deliverPrompt=async ({ automation, text, sessionId, parent, requestId }) => withTurnLock(async () => {
      const home = path.join(dataDir, 'assistant');
      fs.mkdirSync(home, { recursive: true });
      const model = modelFor({model:automation.model||defaultModelId()});
      const promptText = automation.discord ? `${text}\n\n(Note: your reply will be delivered to the owner on Discord by the harness — do not try to post it yourself.)` : text;
      const opened = await service.request('open', { key: `automation-${automation.id}`, cwd: home, mode: 'assistant', trusted: true, model: model.id, sessionId: sessionId || undefined, permission: 'full', memoryIsolation: false,hostTools:hostTools() });
      activeSessionId=opened.sessionId;
      tasks.save(tasks.active,{sessionId:opened.sessionId,model:model.id,cwd:home});
      upsertChatRegistry({id:'automation-'+automation.id,title:automation.name||'Scheduled work',sessionId:opened.sessionId,model:model.id,cwd:home,thinking:'on'});
      if(tasks.active.status==='cancelling')throw Error('Cancelled');
      generating = { sessionId: opened.sessionId, chatId: `automation-${automation.id}` };
      let state;
      let timedOut = false;
      try {
        state = await Promise.race([
          service.request('prompt', { text: promptText, model: model.id, thinking: 'on' }),
          new Promise((_, reject) => { const t = setTimeout(() => { timedOut = true; reject(new Error('automation prompt timed out after 20 minutes')); }, 20 * 60_000); t.unref?.(); }),
        ]);
      } catch (error) {
        if (timedOut) await service.request('abort').catch(() => {});
        if (generating?.chatId === `automation-${automation.id}`) generating = null;
        throw error;
      }
      if (automation.discord&&tasks.active.status!=='cancelling') {
        const answer = [...(state?.messages || [])].reverse().find((m) => m.role === 'assistant');
        const answerText = answer ? textContent(answer) : '';
        const target = typeof automation.discord === 'string' ? automation.discord : (discordConfig.allowlist?.[0] ? `dm:${discordConfig.allowlist[0]}` : null);
        if (target && answerText) {
          const t=tasks.active;
          try { appendDiscordOutbox(dataDir,{sessionKey:target,text:answerText,automation:automation.id,taskId:t.id});tasks.save(t,{delivery:'queued'}) } catch { tasks.save(t,{delivery:'failed'}) }
        }else{tasks.save(tasks.active,{delivery:'missing recipient or answer'})
        }
      }
      if (generating?.chatId === `automation-${automation.id}`) generating = null;
      return { state,sessionId: state?.sessionId || opened.sessionId };
    },{source:'automation',parent,requestId,chatId:'automation-'+automation.id,text,model:automation.model||defaultModelId(),payload:{text,automation,sessionId}});
  const feedRoot = path.join(dataDir, 'feed');
  const readFeedMemory = () => {
    const folder = path.join(dataDir, 'memory');
    const read = file => { try { return fs.readFileSync(file,'utf8'); } catch { return ''; } };
    const daily = path.join(folder,'notes','daily');
    let recent = [];
    try { recent = fs.readdirSync(daily).filter(name => /^\d{4}-\d{2}-\d{2}\.md$/.test(name)).sort().slice(-5).reverse(); } catch {}
    const eligible = new Set(readRegistry(dataDir).filter(row => !row.deleted && row.memoryIsolation === false).map(row => row.sessionId));
    const directions = projectSessions(dataDir).filter(row=>eligible.has(row.sessionId)).flatMap(row=>row.messages)
      .filter(row=>row.role==='user' && /\b(keep me (?:posted|updated)|i(?:'m| am) interested in|i (?:care about|like|prefer|want to follow)|watch for|for (?:my|the) (?:feed|daily report))\b/i.test(attachmentFromText(row.text).text))
      .sort((a,b)=>b.at-a.at).slice(0,8).map(row=>attachmentFromText(row.text).text.slice(0,450));
    return [preferenceBrief(readPreferences(feedRoot)),read(path.join(folder,'MEMORY.md')).slice(0,9000),
      recent.map(file=>read(path.join(daily,file)).slice(-800)).join('\n').slice(0,3000),
      directions.length ? 'Recent interests the owner stated in shared chats:\n'+directions.join('\n') : '',
    ].filter(Boolean).join('\n\n');
  };
  async function runFullFeed({scheduled}) {
    await ingestDiscordFeedback();
    let memory = '', queries = [];
    const signal = runningSignal?.signal;
    const heartbeat=setInterval(()=>vramIdle.noteActivity(true),60000);
    heartbeat.unref();
    try { return await runFeedNight({
      gpuBusy: scheduled ? gpuBusyNow : null,
      requireCollection: true,
      collectNight: async () => {
        const task = tasks.active;
        const phase = value => tasks.save(task,{phase:value});
        phase('loading-model');
        const modelLock = createModelLock({file:path.join(dataDir,'model-call.lock')});
        await modelLock.acquire(signal);
        try {
          vramIdle.noteActivity(true);
          await basaltLifecycle.ensure({signal,beforeStart:async()=>{
            if (gpuBusyNow()) throw Error('The GPU is busy. Try the report again when your game or GPU workload is done.');
            await vramIdle.unloadForBasalt(signal);
          }});
        } finally { modelLock.release(); }
        signal?.throwIfAborted();
        phase('collecting');
        memory = readFeedMemory();
        const model = await resolveFeedModel('qwen4-basalt');
        const watchlistFile = path.join(feedRoot,'watchlist.md');
        let watchlist = '';
        try { watchlist = fs.readFileSync(watchlistFile,'utf8').slice(0,6000); } catch {}
        try {
          queries = await planFeedSearch(hostChat, model, {memory,watchlist,feedback:summarizeFeedback(readFeedbackRecords(feedRoot))});
        } catch (error) { console.warn('[feed] personalized query planning unavailable:', error.message); }
        signal?.throwIfAborted();
        queries = [...new Set([...preferenceQueries(readPreferences(feedRoot)),...queries])];
        webBrowserHost.select('feed');
        const collector = createCollector({
          root:feedRoot,
          tool:(name,args)=>{signal?.throwIfAborted();return webBrowserHost.runTool(name,args)},
          captureShot:async()=>{const result=await webBrowserHost.runTool('screenshot',{});if(!result?.data)throw Error(result?.error || 'Empty screenshot');return result.data},
          judge:createModelJudge({chat:hostChat,resolveModel:async()=>model,memory}),
          scrollTimes:10,
        });
        return collector.collect({targetQueries:queries,allowLikes:false,requireLogin:true});
      },
      analyzeRun: () => {
        tasks.save(tasks.active,{phase:'analyzing'});
        return generateDailyReport(queries);
      },
    }); } finally { clearInterval(heartbeat);vramIdle.noteActivity(); }
  }
  const deliverFeedNight=({parent,requestId}={}) => withTurnLock(() => runFullFeed({scheduled:true}),
    {source:'feed',parent,requestId,text:'Nightly Feed',model:'qwen4-basalt'});
  const automations=createAutomationScheduler({dataDir,deliverPrompt,deliverFeedNight});
  // The daily-report generator (web parity with desktop): the owner-triggered,
  // one run at a time, through the same hostChat path as chat. The report
  // goes to Discord exactly like an automation reply.
  const resolveFeedModel=async name=>{
    const model=models.find(m=>m.id==='qwen4-basalt');
    if(!model||name&&![model.id,model.model,model.label].includes(name))throw Error('Feed requires Qwen4 35B (Basalt).');
    return model;
  };
  const feedRunner = createFeedRunner({ root: path.join(dataDir, 'feed'), chat: hostChat,
    resolveModel: resolveFeedModel,
    webSearch: async (query) => webTools.execute('web_search', { query }),
    readMemory: readFeedMemory,
    readThread: url => webBrowserHost.internal.readXThread(url),
    requireReadEvidence: true,
    onReport: async (messages, summary) => {
      const target = discordConfig.allowlist?.[0] ? `dm:${discordConfig.allowlist[0]}` : null;
      if(!target){if(tasks.active)tasks.save(tasks.active,{delivery:'missing recipient'});return false}
      if(tasks.active)tasks.save(tasks.active,{delivery:'queued',expectedDeliveries:messages.length});
      try { messages.forEach((text, index) => {
        const meta = reportMetaForEntry(summary, index, text);
        appendDiscordOutbox(dataDir, { sessionKey: target, text,taskId:tasks.active?.id, automation: 'feed-daily', ...(meta ? { reportMeta: meta } : {}) });
      }); } catch (error) {
        if (tasks.active) tasks.save(tasks.active, {delivery: 'failed'});
        throw error;
      }
      return 'queued';
    } });
  const generateDailyReport = (queries) => {
    const root = path.join(dataDir, 'feed');
    const signal = runningSignal?.signal;
    return runDailyReport({
      signal,
      analyze: async () => {
        if (pendingFeedCount(root)) {
          try { await basaltLifecycle.ensure({ signal }); }
          catch (error) { throw Error('Basalt could not start for analysis: ' + String(error?.message || error)); }
        }
        signal?.throwIfAborted();
        return feedRunner.run({ model: 'qwen4-basalt' });
      },
      collect: () => collectPublications(root, query => webTools.execute('web_search', { query, fresh: true }), signal, queries),
    });
  };
  const submitDailyReport = ({parent,requestId}={}) => withTurnLock(async () => {
    const run = await runFullFeed({scheduled:false});
    return {...run.analyzed, coverageLost:run.coverageLost, xStatus:run.collected?.loginStatus, collected:run.collected?.saved};
  }, {source:'feed',text:'Feed report',model:'qwen4-basalt',parent,requestId});
  // Feed feedback: read the owner’s 👍/👎 on past report messages at the start of
  // a run (gateway is the Discord process; desktop runs use the same files).
  const ingestDiscordFeedback = async () => {
    if (!discordFeature.status().running) return;
    const ownerId = discordConfig.allowlist?.[0] ? String(discordConfig.allowlist[0]) : '';
    if (!ownerId) return;
    try {
      await ingestFeedFeedback({
        root: path.join(dataDir, 'feed'),
        ownerUserId: ownerId,
        fetchReactions: (sessionKey, messageId) => discordChannel.fetchMessageReactions(sessionKey, messageId),
        log: (...args) => console.error('[feed-feedback]', ...args),
      });
    } catch (error) { console.error('[feed-feedback] ingest failed:', String(error?.message || error).split('\n')[0]); }
  };

  try { ensureAutomation(dataDir, FEED_NIGHT_AUTOMATION); } catch { /* registration retries on next start */ }
  automations.start();

  // Discord channel: another frontend to this same service — the bot
  // account the owner created himself ("Ramo"); token + allowlist live in the
  // local config (api-providers.json `discord` section) and the channel
  // stays off until explicitly started. One Ramo session per place (DMkey
  // = user id, guild = guild+channel), shared markdown memory across all
  // Discord sessions, same models/contexts/compaction as web/desktop.
  const discordBusy = createBusyTracker(service);
  const discordConfig = loadDiscordConfig({configPath});
  const discordMapFile = path.join(dataDir, 'discord-channels.json');
  let discordMap = {};
  try { discordMap = JSON.parse(fs.readFileSync(discordMapFile, 'utf8')) || {}; } catch {}
  const saveDiscordMap = () => {
    try {
      const tmp = `${discordMapFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify(discordMap, null, 2));
        fs.renameSync(tmp, discordMapFile);
      } finally {
        try { fs.unlinkSync(tmp); } catch { /* renamed away */ }
      }
    } catch {}
  };
  const discordTextOf = (content) => typeof content === 'string' ? content : Array.isArray(content) ? content.filter((block) => block?.type === 'text').map((block) => block.text || '').join('\n') : '';
  const discordFindParent = (nodes, promptText) => {
    let found = null;
    const walk = (list) => {
      for (const node of list || []) {
        const entry = node.entry || {};
        if (entry.type === 'message' && entry.message?.role === 'user' && discordTextOf(entry.message.content) === promptText) found = { parentId: entry.parentId ?? null, userEntryId: entry.id };
        walk(node.children);
      }
    };
    walk(nodes);
    return found;
  };
  // Discord-only default (the owner, Dec 6): Basalt Qwen4 — fastest on this
  // card, and Discord is used away from home. Desktop/web default stays
  // Unbound; /model can still switch any Discord session.
  const DISCORD_DEFAULT_MODEL_ID = 'qwen4-basalt';
  const discordDefaultModel = () => {
    const fallbackId = defaultModelId();
    return models.find(model => model.id === DISCORD_DEFAULT_MODEL_ID) || models.find(model => model.id === fallbackId);
  };
  async function discordFindOrCreateChat(request) {
    const chats = await getChatList();
    let chat = chats.find((item) => item.id === discordMap[request.channelKey]);
    if (!chat) {
      const now = Date.now();
      chat = { id: 'pending', title: `Discord · ${request.isDM ? request.username : (request.channelName || 'channel')}`, model: discordDefaultModel()?.id || '', thinking: 'on', permission: 'full', sessionId: null, created: now, updated: now };
      const opened = await openActive(chat, { sharedMemory: true });
      chat.id = opened.sessionId;
      chat.sessionId = opened.sessionId;
      discordMap[request.channelKey] = chat.id;
      saveDiscordMap();
      upsertChatRegistry(chat);
    }
    if (!chat.sessionId || chat.sessionId !== activeSessionId) await openActive(chat, { sharedMemory: true });
    return chat;
  }
  // Attachments reuse the SAME pipeline as web/desktop (MarkItDown + OCR
  // fallback) via `attachments`; voice messages transcribe locally with
  // the pet's Nemotron STT install under %APPDATA%\Ramo\speech.
  const discordVoice = createDiscordVoiceTranscriber({
    speechRoot: process.env.RAMO_SPEECH_ROOT || path.join(path.dirname(dataDir), 'speech'),
  });
  const discordAttachments = createDiscordAttachmentPreparer({ attachmentService: attachments, transcriber: discordVoice });
  const discordChannel = createDiscordChannel({
    config: discordConfig,
    exchangesFile: path.join(dataDir, 'discord-exchanges.json'),
    get models() { return refreshCatalogue().map(({id,label}) => ({id,label})); },
    get presenceText() { return discordDefaultModel()?.label || ''; },
    logger: (...args) => console.error('[discord]', ...args),
    chat: async (request) => withTurnLock(async () => {
      const { channelKey, username, text, isDM, guildName, channelName, timestamp } = request;
      await discordBusy.waitIdle();
      const chat = await discordFindOrCreateChat(request);
      tasks.save(tasks.active,{chatId:chat.id,sessionId:chat.sessionId,model:chat.model,cwd:chat.cwd});
      console.error('[discord] turn start', channelKey, 'model', chat.model);
      // Hold the worker session for the whole turn (incl. the swap below):
      // web bootstrap must not re-open its own chat mid-turn, which would
      // dispose this session before the prompt ever runs.
      generating = { sessionId: chat.sessionId, chatId: chat.id };
      const clearGenerating = () => { if (generating?.chatId === chat.id) { generating = null; liveSegments = []; } };
      const prepared = await discordAttachments.prepare(request.attachments || request.images || []).catch((error) => ({ documents: [], images: [], videos: [], voiceText: '', notes: [String(error?.message || error)] }));
      console.error('[discord] prepared docs', prepared.documents.length, 'images', prepared.images.length, 'notes', prepared.notes.length);
      const effectiveText = [text, prepared.voiceText ? `(Voice message, transcribed locally): ${prepared.voiceText}` : ''].filter(Boolean).join('\n');
      if (!effectiveText && !prepared.documents.length && !prepared.images.length && !prepared.videos?.length) {
        clearGenerating();
        return { text: prepared.notes.join('\n') || 'I could not read that attachment.' };
      }
      const where = isDM ? 'a Discord direct message' : `the Discord channel #${channelName || channelKey} in the guild ${guildName || ''}`.trim();
      let promptText = `Message from the owner via ${where} (Discord username: ${username}${timestamp ? `, sent ${timestamp}` : ''}).\n\n${effectiveText || (prepared.documents.length ? 'Read the attached file.' : prepared.videos?.length ? 'Describe the attached video.' : 'Describe the attached image.')}\n\nIf you created file(s) for the owner this turn, end your reply with one line per file: ATTACH: <full path> — those files will be attached to your Discord message.`;
      for (const document of prepared.documents) promptText = promptWithAttachment(promptText, document);
      let promptImages;
      if (prepared.images?.length) {
        const downloaded = [];
        for (const image of prepared.images.slice(0, 4)) {
          try {
            if (Number(image.size || 0) > 8 * 1024 * 1024) continue;
            const response = await fetch(image.url, { signal: AbortSignal.timeout(60_000) });
            if (!response.ok) continue;
            if (Number(response.headers?.get?.('content-length') || 0) > 8 * 1024 * 1024) continue;
            let buffer;
            if (response.body?.getReader) {
              const reader = response.body.getReader();
              const chunks = [];
              let total = 0;
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                total += value.length;
                if (total > 8 * 1024 * 1024) { try { await reader.cancel(); } catch { /* closing */ } break; }
                chunks.push(Buffer.from(value));
              }
              if (total > 8 * 1024 * 1024) continue;
              buffer = Buffer.concat(chunks, total);
            } else {
              buffer = Buffer.from(await response.arrayBuffer());
              if (buffer.length > 8 * 1024 * 1024) continue;
            }
            // Trust the bytes, not Discord's declared content type.
            const mimeType = sniffImageMime(buffer);
            if (!mimeType) { prepared.notes.push(`"${image.name}" is not a PNG/JPEG/WebP image I can read, so I skipped it.`); continue; }
            downloaded.push({ data: buffer.toString('base64'), mimeType });
          } catch { /* skip an unfetchable attachment */ }
        }
        if (downloaded.length) promptImages = validateImages(downloaded);
      }
      // Video: forwarded to the model as a video part, but only on Basalt
      // Qwen4 — never switch models automatically to make it work.
      let promptVideos;
      if (prepared.videos?.length) {
        if (chat.model !== DISCORD_DEFAULT_MODEL_ID) {
          clearGenerating();
          return { text: `I can see you attached a video, but I can't watch videos on ${modelFor(chat).label || chat.model} — video needs Qwen 4 35B (Basalt). Use /model qwen4-basalt in this Discord chat, then resend the video.` };
        }
        const downloadedVideos = [];
        for (const video of prepared.videos.slice(0, VIDEO_MAX_COUNT)) {
          try {
            if (Number(video.size || 0) > VIDEO_MAX_BYTES) { prepared.notes.push(`"${video.name}" is larger than the 25 MB video limit, so I skipped it. Please send a shorter or smaller clip (25 MB max).`); continue; }
            const response = await fetch(video.url, { signal: AbortSignal.timeout(120_000) });
            if (!response.ok) { prepared.notes.push(`I couldn't fetch ${video.name} to watch it, so I skipped it.`); continue; }
            if (Number(response.headers?.get?.('content-length') || 0) > VIDEO_MAX_BYTES) { prepared.notes.push(`"${video.name}" is larger than the 25 MB video limit, so I skipped it. Please send a shorter or smaller clip (25 MB max).`); continue; }
            let buffer;
            if (response.body?.getReader) {
              const reader = response.body.getReader();
              const chunks = [];
              let total = 0;
              let overLimit = false;
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                total += value.length;
                if (total > VIDEO_MAX_BYTES) { try { await reader.cancel(); } catch { /* closing */ } overLimit = true; break; }
                chunks.push(Buffer.from(value));
              }
              if (overLimit) { prepared.notes.push(`"${video.name}" is larger than the 25 MB video limit, so I skipped it. Please send a shorter or smaller clip (25 MB max).`); continue; }
              buffer = Buffer.concat(chunks, total);
            } else {
              buffer = Buffer.from(await response.arrayBuffer());
              if (buffer.length > VIDEO_MAX_BYTES) { prepared.notes.push(`"${video.name}" is larger than the 25 MB video limit, so I skipped it. Please send a shorter or smaller clip (25 MB max).`); continue; }
            }
            const mimeType = sniffVideoMime(buffer);
            if (!mimeType) { prepared.notes.push(`"${video.name}" is not an MP4/MOV/WebM video I can watch, so I skipped it.`); continue; }
            const seconds = await probeVideoSeconds(buffer);
            if (seconds !== null && seconds > VIDEO_MAX_SECONDS) { prepared.notes.push(`"${video.name}" is ${Math.round(seconds)}s long — over the 3-minute video limit, so I skipped it. Please send a shorter clip.`); continue; }
            downloadedVideos.push({ data: buffer.toString('base64'), mimeType, name: video.name });
          } catch { prepared.notes.push(`I couldn't fetch ${video.name} to watch it, so I skipped it.`); }
        }
        if (downloadedVideos.length) promptVideos = validateVideos(downloadedVideos);
        else {
          clearGenerating();
          return { text: prepared.notes.join('\n') || 'I could not read that video.' };
        }
      }
      if (promptImages?.length && modelFor(chat).vision === false) {
        clearGenerating();
        return { text: `I can see you attached an image, but I can't actually look at images on ${modelFor(chat).label} — vision is off in that build. Use /model to switch this Discord session to Inkling 2 Mini Unbound (which has vision), then resend the image.` };
      }
      if(chat.model===DISCORD_DEFAULT_MODEL_ID){
        try{await basaltLifecycle.ensure({})}
        catch(e){clearGenerating();return {status:'error',text:e.message+' Use /model to choose another profile.'}}
      }
      if(tasks.active.status==='cancelling')throw Error('Cancelled');
      const turnStartedAt = Date.now();
      const titleBefore = chat.title;
      // "Respond, work, respond": forward the turn-start receipt (or the
      // opening text of a tool-calling reply) and any mid-turn steer ack to
      // Discord the moment they complete, while the turn keeps working.
      let receiptForwarded = false;
      const forwardReceipt = (text) => {
        const clean = String(text || '').trim();
        if (!clean || receiptForwarded) return;
        receiptForwarded = true;
        // Attach the receipt message to the running exchange so deleting
        // the owner’s prompt later deletes this opening message too.
        void discordChannel.sendToChannel(request.channelId, clean)
          .then((res) => { if (res?.refs?.length) discordChannel.attachExternalSent?.(request.channelKey, res.refs); })
          .catch(() => {});
      };
      const onServiceEvent = (event) => {
        try {
          if (event.type === 'receipt' && event.message) { forwardReceipt(textContent(event.message)); return; }
          if (event.type === 'message_end' && event.message?.role === 'assistant' && !receiptForwarded) {
            const hasTools = (event.message.content || []).some((b) => b.type === 'toolCall');
            if (hasTools) forwardReceipt(textContent(event.message));
          }
        } catch { /* forwarding is best-effort */ }
      };
      service.on('event', onServiceEvent);
      let state;
      let timedOut = false;
      try {
        require('../runtime/task-manager.cjs').atomic(path.join(dataDir,'tasks',tasks.active.id,'request.json'),{text:promptText,images:promptImages,videos:promptVideos});
        // Deadline like the automation path: a wedged turn must abort the
        // worker session instead of holding this Discord place forever.
        state = await Promise.race([
          service.request('prompt', { text: promptText, images: promptImages, videos: promptVideos, model: chat.model, thinking: chat.thinking || 'on' }),
          new Promise((_, reject) => { const t = setTimeout(() => { timedOut = true; reject(new Error('Discord turn timed out after 20 minutes')); }, 20 * 60_000); t.unref?.(); }),
        ]);
      } catch (error) {
        if (timedOut) await service.request('abort').catch(() => {});
        service.off?.('event', onServiceEvent);
        clearGenerating();
        return { status:'error',text: `That reply failed on ${models.find((m) => m.id === chat.model)?.label || 'the selected model'}: ${String(error?.message || error).split('\n')[0].slice(0, 300)}` };
      }
      service.off?.('event', onServiceEvent);
      if ((!titleBefore || ['New conversation', 'Saved conversation', 'New chat', 'Main'].includes(titleBefore) || titleBefore.startsWith('Discord · ')) && effectiveText) {
        chat.title = effectiveText.replace(/\s+/g, ' ').slice(0, 72);
      }
      chat.updated = Date.now();
      if (chat.sessionId) writeSessionMetadata(chat.sessionId, { title: chat.title, model: chat.model, thinking: chat.thinking, mode: chat.mode || 'assistant' }, dataDir);
      upsertChatRegistry(chat);
      console.error('[discord] prompt done');
      const rows = visibleMessages(state);
      let answer = '';
      let thinking = '';
      const lastAssistant = [...rows].reverse().find((row) => row.role === 'assistant');
      if (lastAssistant?.status === 'error') {
        const detail = String(lastAssistant.error || 'the model reported an error').split('\n')[0].slice(0, 300);
        const label = models.find((m) => m.id === chat.model)?.label || 'the selected model';
        clearGenerating();
        return { status:'error',text: `That reply failed on ${label}: ${detail}${lastAssistant.text ? `\n\nPartial answer: ${lastAssistant.text}` : ''}` };
      }
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].role === 'assistant' && rows[i].text) { answer = rows[i].text; break; }
      }
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].role !== 'assistant') continue;
        const part = (rows[i].parts || []).find((item) => item.type === 'thinking' && item.text);
        thinking = part?.text || rows[i].thinking || '';
        if (thinking) break;
      }
      let beforeEntryId;
      let userEntryId;
      try {
        const found = discordFindParent(await service.request('tree'), promptText);
        beforeEntryId = found?.parentId;
        userEntryId = found?.userEntryId;
      } catch { beforeEntryId = undefined; userEntryId = undefined; }
      // File delivery: explicit ATTACH: lines (stripped from the text) plus
      // fallback — absolute paths mentioned in the reply that were created
      // under this conversation's folder during this turn.
      const extracted = extractAttachDirectives(answer);
      const attachRoots = [chat.cwd, path.join(dataDir, 'assistant')].filter(Boolean);
      const explicit = resolveDiscordAttachments(extracted.paths, attachRoots);
      const mentioned = resolveDiscordAttachments(absolutePathsInText(extracted.text), attachRoots, { modifiedAfterMs: turnStartedAt - 5000 });
      const replyAttachments = [];
      const seenNames = new Set();
      for (const item of [...explicit.attachments, ...mentioned.attachments]) {
        if (seenNames.has(item.name) || replyAttachments.length >= 3) continue;
        seenNames.add(item.name);
        replyAttachments.push(item);
      }
      const notes = [...prepared.notes, ...explicit.notes].slice(0, 4);
      const notedAnswer = [extracted.text, notes.length ? `Note: ${notes.join(' ')}` : ''].filter(Boolean).join('\n\n');
      clearGenerating();
      return { text: notedAnswer, attachments: replyAttachments, meta: { chatId:chat.id,beforeEntryId, userEntryId, thinking } };
    },{source:'discord',channelKey:request.channelKey,chatId:discordMap[request.channelKey],text:request.text,payload:{text:request.text}}),
    control: async ({ name, args, channelKey, username, isDM, channelName }) => {
      // /stop and /unload act immediately — never wait for idle first.
      if (name === 'stop') {
        if(!tasks.active||tasks.active.channelKey!==channelKey)return {text:'No task is running in this Discord conversation.'};
        const wasBusy = !!generating || discordBusy.busy();
        if (!wasBusy) return { text: 'Nothing is running right now.' };
        await stopTask(tasks.active.id);
        return { text: 'Stop requested.' };
      }
      if (name === 'unload') {
        if(tasks.active)return {text:'Finish or stop the active task first.'};
        const cleared = await vramIdle.unloadAll().catch(() => []);
        return { text: cleared.length ? `Unloaded: ${cleared.map((i) => i.id).join(', ')}. GPU memory freed — the next message will reload the model it needs.` : 'No models were loaded, so nothing to unload.' };
      }
      if(name==='tasks'||name==='status')return {text:tasks.list().filter(t=>t.source!=='control'&&(name==='tasks'||t.chatId===discordMap[channelKey])).slice(0,8).map(t=>t.id+' · '+t.status+' · '+String(t.text||'').slice(0,90)).join('\n')||'No tasks.'};
      if(name==='resume'){await resumeTask(args.id);return {text:'Continuation queued.'}}
      if(['chats','switch','current'].includes(name)){
        const list=await getChatList();
        if(name==='chats')return {text:list.filter(c=>!c.archived).sort((a,b)=>b.updated-a.updated).slice(0,12).map(c=>c.id+' · '+c.title.slice(0,80)).join('\n')+'\nUse /switch with the chat ID.'};
        const selected=list.find(c=>c.id===(name==='switch'?args.id:discordMap[channelKey]));
        if(!selected)return {text:'Choose a conversation with /chats.'};
        discordMap[channelKey]=selected.id;saveDiscordMap();
        return {text:selected.title+' · '+selected.model+' · '+(selected.cwd||'Assistant')};
      }
      await discordBusy.waitIdle();
      assertIdle();
      return withTurnLock(async()=>{
      if (name === 'new') {
        const now = Date.now();
        const chat = { id: 'pending', title: `Discord · ${isDM ? username : (channelName || 'channel')}`, model: discordDefaultModel()?.id || '', thinking: 'on', permission: 'full', sessionId: null, created: now, updated: now };
        const opened = await openActive(chat, { sharedMemory: true });
        chat.id = opened.sessionId;
        chat.sessionId = opened.sessionId;
        discordMap[channelKey] = chat.id;
        saveDiscordMap();
        upsertChatRegistry(chat);
        return { text: 'Started a fresh Ramo session for this Discord chat. The old one stays in your chat list.' };
      }
      const chat = await discordFindOrCreateChat({ channelKey, username, isDM, channelName });
      if (name === 'redo') {
        if (!args.redoEntryId) return { text: 'Nothing to redo in this Discord session.' };
        await service.request('navigateTree', { entryId: args.redoEntryId });
        return { text: 'Restored the reverted turn.' };
      }
      if (name === 'model') {
        const model = refreshCatalogue().find((item) => item.id === args.profile);
        if (!model) return { text: 'That model profile is not available.' };
        chat.model = model.id;chat.revision=(chat.revision||0)+1;
        chat.updated = Date.now();
        if (chat.sessionId) writeSessionMetadata(chat.sessionId, { title: chat.title, model: chat.model, thinking: chat.thinking, mode: chat.mode || 'assistant' }, dataDir);
        upsertChatRegistry(chat);
        return { text: `This Discord session now uses ${model.label}.`, presence: model.label };
      }
      if (name === 'thinking') {
        if (args.mode === 'show') {
          if (!chat.sessionId || chat.sessionId !== activeSessionId) await openActive(chat, { sharedMemory: true });
          const state = await service.request('state');
          const rows = visibleMessages(state);
          for (let i = rows.length - 1; i >= 0; i--) {
            if (rows[i].role !== 'assistant') continue;
            const part = (rows[i].parts || []).find((item) => item.type === 'thinking' && item.text);
            const thinkingText = part?.text || rows[i].thinking || '';
            if (thinkingText) return { text: `Reasoning behind the last answer:\n\n${thinkingText}` };
            return { text: 'The last answer has no recorded thinking.' };
          }
          return { text: 'No answers in this Discord session yet.' };
        }
        chat.thinking = args.mode === 'on' ? 'on' : 'off';chat.revision=(chat.revision||0)+1;
        chat.updated = Date.now();
        if (chat.sessionId) {
          writeSessionMetadata(chat.sessionId, { title: chat.title, model: chat.model, thinking: chat.thinking, mode: chat.mode || 'assistant' }, dataDir);
          if (chat.sessionId === activeSessionId) await service.request('settings', { thinking: chat.thinking }).catch(() => {});
        }
        upsertChatRegistry(chat);
        return { text: `Thinking is ${chat.thinking} for this Discord session. Reasoning stays out of chat either way — use /thinking show after an answer to read it.` };
      }
      return { text: 'Unknown Discord command.' };
      },{source:'control',text:name,chatId:discordMap[channelKey]});
    },
    onTurnDeleted: async (exchange) => withTurnLock(async()=>{
      const mappedId = exchange.meta?.chatId||(options.token?null:discordMap[exchange.requestBase?.channelKey]);
      if (!mappedId) return;
      await discordBusy.waitIdle();
      const chats = await getChatList();
      const chat = chats.find((item) => item.id === mappedId);
      if (!chat) return;
      if (!chat.sessionId || chat.sessionId !== activeSessionId) await openActive(chat, { sharedMemory: true });
      let userEntryId = exchange.meta?.userEntryId;
      let beforeEntryId = exchange.meta?.beforeEntryId;
      if (userEntryId === undefined) {
        // No captured turn entry (e.g. exchange rebuilt after a restart):
        // find it by the deleted message's text, else by the reply's text.
        const needle = String(exchange.requestBase?.text || '').trim();
        const replyNeedle = String(exchange.meta?.replyText || '').trim();
        try {
          const tree = await service.request('tree');
          const flat = [];
          const visit = (nodes) => { for (const node of nodes || []) { flat.push(node.entry || {}); visit(node.children); } };
          visit(tree);
          // Tree children order is append order per parent; walk the current
          // branch by following parent links from the last entry instead.
          let cursor = flat[flat.length - 1];
          const branch = [];
          const byId = new Map(flat.map((e) => [e.id, e]));
          while (cursor) { branch.unshift(cursor); cursor = cursor.parentId ? byId.get(cursor.parentId) : null; }
          for (let i = branch.length - 1; i >= 0; i--) {
            const entry = branch[i];
            if (entry.type !== 'message') continue;
            if (needle && entry.message?.role === 'user' && discordTextOf(entry.message.content).includes(needle)) { userEntryId = entry.id; beforeEntryId = entry.parentId ?? null; break; }
            if (replyNeedle && entry.message?.role === 'assistant' && discordTextOf(entry.message.content).includes(replyNeedle.slice(0, 80))) {
              for (let j = i - 1; j >= 0; j--) {
                if (branch[j].type === 'message' && branch[j].message?.role === 'user') { userEntryId = branch[j].id; beforeEntryId = branch[j].parentId ?? null; break; }
              }
              break;
            }
          }
        } catch { /* fall through to navigate fallback */ }
      }
      if (userEntryId) {
        // OpenCode-style hybrid: deleting the LATEST turn is a reversible
        // revert (leaf moves before it, entries kept, /redo restores);
        // deleting a MID-history turn splices out only that turn so later
        // turns stay in Ramo's history and the views match Discord.
        try {
          const tree = await service.request('tree');
          const flat = [];
          const visitAll = (nodes) => { for (const node of nodes || []) { flat.push(node.entry || {}); visitAll(node.children); } };
          visitAll(tree);
          const byId = new Map(flat.map((e) => [e.id, e]));
          const children = new Map();
          for (const e of flat) {
            if (!e.parentId) continue;
            if (!children.has(e.parentId)) children.set(e.parentId, []);
            children.get(e.parentId).push(e);
          }
          let tip = byId.get(userEntryId);
          if (tip) {
            let kids;
            while ((kids = children.get(tip.id) || []).length) {
              kids.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
              tip = kids[0];
            }
            const chain = [];
            let cursor = tip;
            while (cursor) { chain.unshift(cursor); cursor = cursor.parentId ? byId.get(cursor.parentId) : null; }
            const at = chain.findIndex((e) => e.id === userEntryId);
            const hasLaterUser = at >= 0 && chain.slice(at + 1).some((e) => e.type === 'message' && e.message?.role === 'user');
            if (!hasLaterUser) {
              const parent = byId.get(userEntryId)?.parentId ?? null;
              await service.request('navigateTree', { entryId: parent || '' });
              return { redoEntryId: tip.id, reverted: true };
            }
          }
        } catch { /* fall through to splice */ }
        await service.request('deleteTurn', { entryId: userEntryId });
        return { reverted: false };
      }
      if (beforeEntryId === undefined) return;
      await service.request('navigateTree', { entryId: beforeEntryId || '' });
      return { reverted: false };
    },{source:'control',chatId:exchange.meta?.chatId,text:'Discord deletion'}),
  });
  // Proactive sends (automation reminders): either host appends results to
  // discord-outbox.jsonl; this gateway (the Discord process) delivers them.
  // Start and stop the watcher with the actual bot, not its saved token.
  const discordMessagesFile = storePaths(path.join(dataDir, 'feed')).discordMessages;
  const discordOutboxWatcher = createDiscordOutboxWatcher({
    file: path.join(dataDir, 'discord-outbox.jsonl'),
    offsetFile: path.join(dataDir, 'discord-outbox.offset'),
    send: async (entry) => {
      let result;
      try{result=await discordChannel.sendProactive(entry.sessionKey, entry.automation === 'feed-daily' ? suppressDiscordLinkEmbeds(entry.text) : entry.text)}
      catch(e){if(entry.taskId)tasks.save(tasks.get(entry.taskId),{delivery:'failed',deliveryError:e.message});throw e}
      if(entry.taskId){
        const task=tasks.get(entry.taskId),sent=(task.sent||0)+(result?.refs?.length?1:0);
        tasks.save(task,{sent,delivery:sent===(task.expectedDeliveries||1)?'sent':task.delivery==='failed'?'failed':result?.refs?.length?'partially sent':'unconfirmed'});
      }
      if (entry.automation === 'feed-daily' && entry.reportMeta?.post_id && result?.refs?.length) {
        try { appendDiscordMessageMappings(discordMessagesFile, entry.sessionKey, entry.reportMeta, result.refs); } catch { /* mapping is best-effort */ }
      }
    },
    log: (...args) => console.error('[discord]', ...args),
  });
  // The nightly Feed is installed automatically and doesn't by itself
  // opt fresh desktop users into a process that survives closing Ramo.
  const keepsBackground=()=>Boolean(options.phoneStatus?.().running || discordFeature.active()
    || automations.list().some(job=>job.id!==FEED_NIGHT_AUTOMATION.id&&job.enabled&&job.runtime?.status!=='done'));
  const presenceSources = new Set();
  const discordFeature = createDiscordFeature({
    config: discordConfig, configPath, channel: discordChannel, outbox: discordOutboxWatcher,
    onStop: () => presenceSources.clear(),
  });
  async function refreshConnections() {
    // Read the effective phone code on every save, including desktop
    // saves. A broken credential closes phone streams, not desktop work.
    try { phoneSessions.refresh(); } catch { /* phone requests stay closed */ }
    await discordFeature.refresh();
  }
  const discordPresenceLabel = () => discordDefaultModel()?.label || 'Ramo';
  const refreshDiscordPresence = () => {
    if (!discordFeature.status().running) return;
    const working = presenceSources.size > 0;
    void discordChannel.setPresence?.(working ? `Working · ${discordPresenceLabel()}` : `Idle · ${discordPresenceLabel()}`, working ? 'dnd' : 'online');
  };
  const discordFeatureStatus = discordFeature.status;
  void discordFeature.restore().catch(() => console.error('[discord] Could not reconnect. Check Settings → Connections.'));

  // Periodic reconciliation (the owner): Ramo's kernel history is made to match
  // what is actually visible in each Discord place — turns deleted in
  // Discord are spliced out, edited turns are re-asked, messages sent
  // while the bot was down get answered, orphan Ramo replies are removed.
  let reconciling = false;
  let reconcileTimers = [];
  async function reconcileOneSession(sessionKey, mappedId) {
    const chats = await getChatList();
    const chat = chats.find((c) => c.id === mappedId);
    if (!chat?.sessionId) return;
    const history = await discordChannel.fetchHistoryFor(sessionKey);
    if (!history.channelId) return;
    if (chat.sessionId !== activeSessionId) await openActive(chat, { sharedMemory: true });
    const state = await service.request('state');
    const visible = visibleMessages(state);
    const tree = await service.request('tree');
    const flat = [];
    const visitTree = (nodes) => { for (const n of nodes || []) { flat.push(n.entry || {}); visitTree(n.children); } };
    visitTree(tree);
    const byId = new Map(flat.map((e) => [e.id, e]));
    let leafEntry = null;
    for (let i = flat.length - 1; i >= 0; i--) { if (flat[i].customType === 'ramo_leaf') { leafEntry = flat[i]; break; } }
    if (!leafEntry) leafEntry = flat[flat.length - 1];
    const branch = [];
    let cursor = leafEntry;
    while (cursor) { branch.unshift(cursor); cursor = cursor.parentId ? byId.get(cursor.parentId) : null; }
    const branchUsers = branch.filter((e) => e.type === 'message' && e.message?.role === 'user');
    const cleanActual = (raw) => {
      let t = String(raw || '');
      const markerAt = t.indexOf('\n\nUser-attached reference data');
      if (markerAt > 0) t = t.slice(0, markerAt);
      const attachAt = t.indexOf('\n\nIf you created file(s) for the owner this turn');
      if (attachAt > 0) t = t.slice(0, attachAt);
      if (t.startsWith('Message from the owner via')) {
        const cut = t.indexOf(').\n\n');
        if (cut > 0) t = t.slice(cut + 3);
      }
      return t.trim();
    };
    const kernelTurns = [];
    let current = null;
    for (const m of visible) {
      if (m.role === 'user') { if (current) kernelTurns.push(current); current = { text: cleanActual(m.text), replyText: '', discordOrigin: String(m.text || '').startsWith('Message from the owner via') }; }
      else if (m.role === 'assistant' && current && !current.replyText && m.text) current.replyText = m.text;
    }
    if (current) kernelTurns.push(current);
    if (branchUsers.length !== kernelTurns.length) {
      console.error('[discord] reconcile skip (branch/state mismatch)', sessionKey, branchUsers.length, kernelTurns.length);
      return;
    }
    kernelTurns.forEach((t, idx) => { t.entryId = branchUsers[idx].id; });
    const ops = planReconciliation(kernelTurns, history.turns, history.botReplyTexts);
    const identityPrefix = (d) => {
      const where = sessionKey.startsWith('dm:') ? 'a Discord direct message' : `the Discord channel #${history.channelName || sessionKey} in the guild ${history.guildName || ''}`.trim();
      return `Message from the owner via ${where} (Discord username: ${d.username || 'the owner'}${d.createdAt ? `, sent ${d.createdAt}` : ''}).`;
    };
    const promptFor = async (d) => {
      const bodyText = d.text || (d.hasAudio ? 'Describe the attached voice message.' : d.hasImage ? 'Describe the attached image.' : 'Read the attached file.');
      const promptText = `${identityPrefix(d)}\n\n${bodyText}`;
      const st = await service.request('prompt', { text: promptText, model: chat.model, thinking: chat.thinking || 'on' });
      const rows = visibleMessages(st);
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i].role === 'assistant' && rows[i].text) return rows[i].text;
      return '';
    };
    for (const op of ops) {
      if (generating || discordBusy.busy()) break;
      if (op.type === 'delete-kernel') {
        const t = kernelTurns[op.kernelIndex];
        if (t?.entryId) { await service.request('deleteTurn', { entryId: t.entryId }); console.error('[discord] reconcile spliced deleted turn', sessionKey); }
      } else if (op.type === 'edit-kernel') {
        const t = kernelTurns[op.kernelIndex];
        const d = history.turns[op.discordIndex];
        if (t?.entryId) await service.request('deleteTurn', { entryId: t.entryId });
        for (const rid of d.replyIds || []) await discordChannel.deleteChannelMessage(history.channelId, rid);
        const answer = await promptFor(d);
        if (answer) await discordChannel.sendToChannel(history.channelId, answer);
        console.error('[discord] reconcile re-asked edited turn', sessionKey);
      } else if (op.type === 'prompt-discord') {
        const d = history.turns[op.discordIndex];
        const answer = await promptFor(d);
        if (answer) await discordChannel.sendToChannel(history.channelId, answer);
        console.error('[discord] reconcile answered missed message', sessionKey);
      }
    }
    const discordIds = new Set(history.turns.map((t) => t.id));
    for (const b of history.botMessages) {
      if (b.referenceId && !discordIds.has(b.referenceId)) await discordChannel.deleteChannelMessage(history.channelId, b.id);
    }
    const counts = {};
    for (const op of ops) counts[op.type] = (counts[op.type] || 0) + 1;
    console.error('[discord] reconcile', sessionKey, 'kernelTurns', kernelTurns.length, 'discordTurns', history.turns.length, 'ops', JSON.stringify(counts));
  }
  async function reconcileDiscordSessions() {
    if (!discordFeature.status().running) return;
    console.error('[discord] reconcile tick', 'generating', !!generating, 'busy', discordBusy.busy(), 'sessions', Object.keys(discordMap).length);
    if (reconciling || generating || tasks.active || discordBusy.busy()) return;
    reconciling = true;
    try {
      for (const [sessionKey, mappedId] of Object.entries(discordMap)) {
        if (generating || discordBusy.busy()) break;
        try { await withTurnLock(()=>reconcileOneSession(sessionKey, mappedId),{source:'control',chatId:mappedId,text:'Discord history'}); }
        catch (error) { console.error('[discord] reconcile failed', sessionKey, String(error?.message || error).split('\n')[0]); }
      }
    } finally { reconciling = false; }
  }
  if (!options.token) {
    const first = setTimeout(() => { void reconcileDiscordSessions(); }, 20000);
    first.unref?.();
    const every = setInterval(() => { void reconcileDiscordSessions(); }, 5 * 60_000);
    every.unref?.();
    reconcileTimers.push(first, every);
  }

  // The same agent from the desktop window: watch the shared files the
  // desktop host writes (kernel sessions, the chat registry, the memory
  // projection) and push an event so every browser client refreshes its
  // chat list and memory immediately, no reload needed.
  const sharedWatchers = [];
  let sharedTimer = null;
  let sharedMemoryTimer = null;
  const watchShared = (dir, accept, fire) => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const watcher = fs.watch(dir, (_event, name) => { if (!name || accept(String(name))) fire(); });
      watcher.on('error', () => { try { watcher.close(); } catch {} });
      watcher.unref?.();
      sharedWatchers.push(watcher);
    } catch {}
  };
  const notifyChatsChanged = () => {
    clearTimeout(sharedTimer);
    sharedTimer = setTimeout(() => broadcast({ type: 'chats_changed', at: Date.now() }), 300);
  };
  // Also cover local settings edits and a desktop that closes before
  // sending its refresh notification. Watch the directory (atomic rename).
  watchShared(path.dirname(configPath), name => name === path.basename(configPath), () => {
    void refreshConnections().catch(() => console.warn('Could not refresh Connections.'));
  });
  watchShared(path.join(dataDir, 'sessions'), (name) => name.endsWith('.jsonl'), notifyChatsChanged);
  watchShared(dataDir, (name) => name === 'chats.json', notifyChatsChanged);
  watchShared(path.join(dataDir, 'memory'), (name) => name === 'ui.json', () => {
    clearTimeout(sharedMemoryTimer);
    sharedMemoryTimer = setTimeout(() => broadcast({ type: 'memory_changed', at: Date.now() }), 300);
  });


  async function getBrowserSession(ws){
    const session={ws};
    let alive=true;
    ws.once('close',()=>{alive=false;browserSessions.delete(ws)});
    browserSessions.set(ws,session);
    async function frame(){
      if(!alive||ws.readyState!==1)return;
      try{
        // Peek, never launch: streaming alone must not open headed Chrome
        // (it relaunched within a second of the window being closed).
        const page=webBrowserHost.peekPage?webBrowserHost.peekPage():null;
        if(page){
          if(alive&&ws.bufferedAmount<500000){
            ws.send(JSON.stringify({...webBrowserHost.state(),title:await page.title()}));
            ws.send(await page.screenshot({type:'jpeg',quality:65,timeout:3000}));
          }
        }else if(alive){
          ws.send(JSON.stringify({...webBrowserHost.state(),closed:true}));
        }
      }catch(e){if(alive)ws.send(JSON.stringify({error:e.message}))}
      if(alive)setTimeout(frame,350);
    }
    void frame();
    return session;
  }

  async function handleBrowserCommand(session, cmd) {
    let page = webBrowserHost.peekPage();
    try {
      if(cmd.type==='take'||cmd.type==='resume'){webBrowserHost.control(cmd.type==='take');return}
      // An explicit navigate is a launch request; streaming alone is not.
      if(webBrowserHost.state().controlMode!=='user') throw Error('Take control of the current tab first.');
      if(cmd.type==='navigate'&&!page){page=await webBrowserHost.ensurePage()}
      if(!page||page!==webBrowserHost.peekPage())throw Error('Take control of the current tab first.');
      switch (cmd.type) {
        case 'text': await page.keyboard.insertText(String(cmd.text));break;
        case 'navigate': {
          const rawUrl = String(cmd.url || '').trim();
          const targetUrl = !rawUrl || rawUrl === 'about:blank' || /:\/\//.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
          await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
          break;
        }
        case 'click':
          if (![cmd.x,cmd.y].every(n=>Number.isFinite(n)&&n>=0&&n<=1)) throw Error('Click outside the browser frame.');
          await page.mouse.click(cmd.x * (page.viewportSize().width-1), cmd.y * (page.viewportSize().height-1));
          break;
        case 'scroll':
          await page.mouse.wheel(cmd.deltaX || 0, cmd.deltaY || 0);
          break;
        case 'key':
          await page.keyboard.press([cmd.ctrl&&'Control',cmd.shift&&'Shift',cmd.alt&&'Alt',cmd.meta&&'Meta',cmd.key].filter(Boolean).join('+'));
          break;
        case 'back':
          await page.goBack();
          break;
        case 'forward':
          await page.goForward();
          break;
        case 'reload':
          await page.reload();
          break;
      }
    } catch (error) {
      if(session.ws.readyState===1)session.ws.send(JSON.stringify({commandError:error.message}));
    }
  }

  const modelFor = chat => {
    const id = chat.model ? resolveIdAfterRefresh(chat.model) : defaultModelId();
    const selected = models.find(model => model.id === id);
    if (!selected) throw Error(chat.model ? 'This model is unavailable. Choose another in Chat settings.' : 'Set up a model in Ramo on your PC first.');
    return selected;
  };
  function resolveIdAfterRefresh(id) { refreshCatalogue(); return resolveId(id); }

  // The browser window and the desktop window are the same agent: the chat
  // list unions the kernel sessions on disk with the shared registry the
  // desktop mirrors into `chats.json`. A registry chat with no kernel
  // session yet (created on desktop, never prompted) still lists here;
  // opening it creates its session. Tombstoned chats and sessions are
  // hidden on both sides.
  function upsertChatRegistry(chat) {
    if (!chat || typeof chat.id !== 'string' || chat.id === 'pending') return;
    try {
      upsertEntries(dataDir, [{
        id: chat.id,
        sessionId: chat.sessionId || undefined,
        title: chat.title,
        model: chat.model,
        thinking: chat.thinking,
        permission: chat.permission || 'full',
        pinned: !!chat.pinned,
        archived: !!chat.archived,
        mode: chat.mode || 'assistant',
        cwd: chat.cwd || undefined,
        created: chat.created,
        updated: chat.updated || Date.now(),
        draft:!!chat.draft&&!chat.sessionId,contextWindow:chat.contextWindow,temperature:chat.temperature,memoryIsolation:!!chat.memoryIsolation,revision:chat.revision||0,scopeReview:chat.scopeReview,source: 'web',
      }]);
    } catch(error){throw Error('Could not save chat: '+error.message)}
  }

  async function getChatList() {
    await refreshCatalogueOnline();
    const fallbackModel = defaultModelId();
    const rawSessions = await service.request('sessions', { all: true });
    // Sessions crossing the worker JSON boundary arrive with ISO-string
    // dates; revive them so downstream .getTime() calls cannot throw
    // ("session.created.getTime is not a function" blanked the chat list
    // whenever a metadata-less session hit the fallback below).
    const sessions = (Array.isArray(rawSessions) ? rawSessions : []).map((s) => ({
      ...s,
      created: s.created instanceof Date ? s.created : new Date(s.created),
      modified: s.modified instanceof Date ? s.modified : new Date(s.modified),
    }));
    const registry = readRegistry(dataDir);
    const deleted = deletedSets(registry);
    const bySessionId = new Map();
    for (const entry of registry) {
      if (!entry.deleted && entry.sessionId) bySessionId.set(entry.sessionId, entry);
    }
    const chats = [];
    for (const session of sessions) {
      if (deleted.sessionIds.has(session.id) || deleted.ids.has(session.id)) continue;
      const entry = bySessionId.get(session.id);
      if (entry && deleted.ids.has(entry.id)) continue;
      // An empty kernel session is not a chat yet: hide it until its first
      // message (new chats are drafts until sent). This stops sidebar rows
      // spawning on New Chat and vanishing at purge/switch time.
      const messageCount = Number(session.messageCount ?? session.messages?.length ?? (session.firstMessage ? 1 : 0));
      const meaningfulEntry = entry && (entry.id === 'main' || entry.pinned || (entry.title && !['New conversation', 'Saved conversation', 'New chat', 'Main'].includes(entry.title)));
      if (!messageCount && !meaningfulEntry && session.id !== activeSessionId) continue;
      const meta = readSessionMetadata(session.id,dataDir);
      const base = meta || {
        id: session.id,
        title: session.firstMessage ? session.firstMessage.slice(0, 72) : 'New conversation',
        model: fallbackModel,
        thinking: 'on',
        permission: 'full',
        sessionId: session.id,
        created: new Date(session.created).getTime(),
        updated: new Date(session.modified).getTime(),
        cwd: session.cwd,
      };
      if (entry) {
        chats.push({
          ...base,
          id: entry.id,
          title: entry.title || base.title,
          model: resolveId(entry.model || base.model),
          contextWindow:entry.contextWindow,temperature:entry.temperature,memoryIsolation:entry.memoryIsolation??false,scopeReview:entry.scopeReview,revision:entry.revision||0,
          thinking: entry.thinking || base.thinking,
          permission: entry.permission || base.permission || 'full',
          pinned: !!entry.pinned,
          archived: !!entry.archived,
          created: entry.created || base.created,
          updated: Math.max(entry.updated || 0, base.updated || 0),
          cwd: entry.cwd || base.cwd,
          mode: entry.mode || base.mode,
        });
      } else {
        chats.push(base);
      }
    }
    for (const entry of registry) {
      if (entry.deleted || entry.sessionId || deleted.ids.has(entry.id)) continue;
      if (chats.some((chat) => chat.id === entry.id)) continue;
      const genericTitle = !entry.title || ['New conversation', 'Saved conversation', 'New chat'].includes(entry.title);
      if (entry.id !== 'main' && genericTitle && !entry.pinned && !entry.draft) continue;
      chats.push({
        id: entry.id,
        title: entry.title || 'New conversation',
        model:resolveId(entry.model||fallbackModel),memoryIsolation:!!entry.memoryIsolation,temperature:entry.temperature,contextWindow:entry.contextWindow,revision:entry.revision||0,draft:entry.draft,
        thinking: entry.thinking || 'on',
        permission: entry.permission || 'full',
        pinned: !!entry.pinned,
        archived: !!entry.archived,
        sessionId: null,
        created: entry.created || Date.now(),
        updated: entry.updated || Date.now(),
        cwd: entry.cwd,
        mode: entry.mode || 'assistant',
      });
    }
    // The oldest session is the main conversation and shares personal memory.
    // Keep every chat's real session id internally: replacing it with "main"
    // makes select, new-chat and delete resolve to the wrong session. The
    // desktop `main` chat (id included) is the same main conversation.
    if (chats.length === 0) {
      const now = Date.now();
      chats.push({ id: 'main', title: 'Saved conversation', model: fallbackModel, thinking: 'on', permission: 'full', sessionId: null, created: now, updated: now, isMain: true });
    } else {
      const oldest = chats.reduce((a, b) => a.created < b.created ? a : b);
      for (const chat of chats) chat.isMain = chat.id === 'main' || (chat.sessionId != null && chat.sessionId === oldest.sessionId);
    }
    return chats;
  }

  function getActiveChat(chats) {
    if (activeSessionId) {
      const found = chats.find((chat) => chat.sessionId === activeSessionId);
      if (found) return found;
    }
    return chats[0];
  }

  async function openActive(chat = null, options = {}) {
    // Serialise opens: two tabs opening chats at once must not race two
    // worker opens (the second would overwrite the single-flight marker).
    if (opening) { try { await opening; } catch { /* prior open failed; proceed */ } }
    const chats = await getChatList();
    const activeChat = chat || getActiveChat(chats);
    const model = modelFor(activeChat);
    const operation = (async () => {
      const state = await service.request('open', {
        key: activeChat.id, cwd: activeChat.cwd || path.join(dataDir, 'assistant'), mode: activeChat.mode === 'project' ? 'project' : 'assistant', trusted: true, model: model.id,
        sessionId: activeChat.sessionId || undefined, permission: ['read','ask','full'].includes(activeChat.permission) ? activeChat.permission : 'ask', thinking: activeChat.thinking || 'on',
        memoryIsolation: !!activeChat.memoryIsolation, contextWindow: Math.max(4096, Math.min(model.context, Number(activeChat.contextWindow) || model.context)),
        history: activeChat.sessionId ? [] : sessionHistory(dataDir, activeChat.previousSessionId),
        rebindCwd: true,
        hostTools: [...webTools.declarations, ...sessionTools.declarations.filter((tool) => !webTools.declarations.some((existing) => existing.name === tool.name))],
        // Only an explicit per-chat temperature is an override; otherwise
        // the worker applies the vendor profile for chat vs agentic work.
        generation: { outputTokens: -1, ...(Number.isFinite(activeChat.temperature) ? { temperature: activeChat.temperature } : {}) },
        context: 'You are Ramo, the owner\'s personal assistant. Inference runs locally on his PC. Use web_search for current facts and web_read for returned or user-supplied pages; cite actual source URLs. Respect this conversation’s local tool permissions. If a tool requires approval that is unavailable here, explain that the owner can continue from the desktop. Answer plainly and use available tools whenever the request needs them.',
      });
      activeSessionId = state.sessionId;
      activeChat.sessionId = state.sessionId;
      activeChat.updated ||= Date.now();
      writeSessionMetadata(state.sessionId, { title: activeChat.title, model: activeChat.model, thinking: activeChat.thinking, mode: activeChat.mode || 'assistant' }, dataDir);
      upsertChatRegistry(activeChat);
      return state;
    })();
    opening = operation;
    try { return await operation; } finally { if (opening === operation) opening = null; }
  }
  async function refreshModelStatus() {
    const snapshot = [...await refreshCatalogueOnline()];
    const status = await Promise.all(snapshot.map(row => row.id.startsWith('ollama:') ? {online:row.online,ready:row.ready} : probe(row)));
    snapshot.forEach((model, index) => {
      Object.assign(model, status[index]);
      if (model.id === 'inkling-unbound-v3-polystrata') {
        model.starting = ['starting', 'loading'].includes(unboundStartup.status);
        model.startupMessage = model.starting ? unboundStartup.message : '';
      }
    });
  }
  let coreModelSample;
  async function coreStatus() {
    if (!coreModelSample || Date.now() - coreModelSample.at > 12000) {
      coreModelSample = { at: Date.now(), pending: refreshModelStatus() };
    }
    const [gpu] = await Promise.all([cachedGpu(), coreModelSample.pending]);
    const active = tasks.active?.source === 'control' ? null : tasks.active;
    const task = active ? {
      title: String(active.text || 'Assignment').split('\n')[0].slice(0, 180),
      model: active.model, status: active.status, tool: active.inFlight,
    } : null;
    return {
      gpu, task,
      queued: tasks.list().filter(item => item.status === 'queued').length,
      models: models.map(({id, label, ready, starting}) => ({id, label, ready, starting})),
    };
  }
  async function bootstrap(includeState = true, selected='') {
    await refreshModelStatus();
    let state = null;
    const chats = await getChatList();
    const activeChat = chats.find(c=>c.id===selected)||getActiveChat(chats);
    if (includeState && !options.token && !tasks.active && activeChat.sessionId && !generating) { try { state = await openActive(activeChat); } catch { state = null; } }
    const messages = state ? visibleMessages(state) : (includeState ? projectedMessages(activeChat) : []);
    return {
      models, chats: chats.map(({ sessionId, ...chat }) => chat), activeId: activeChat.id,
      state, messages, live: livePayloadFor(activeChat), approvals: [...pendingApprovals.values()],
      context: state?.context || { tokens: null, contextWindow: models.find(m=>m.id===activeChat.model)?.context||0, percent: null },
      compaction: state?.compaction || null, generation: state?.generation || null,
      localOnly: true, runtime: 'Ramo local worker', discord: discordChannel.status(),
    };
  }
  function target(chats,body){
    const chat=body.chatId?chats.find(c=>c.id===body.chatId):options.token?null:getActiveChat(chats);
    if(!chat)throw Error('Choose an existing conversation.');
    if(body.expectedRevision!==undefined&&body.expectedRevision!==(chat.revision||0))throw Error('Settings changed. Refresh the conversation.');
    return chat;
  }
  function submitChat(original,body,source='web'){
    return withTurnLock(async task=>{
      const chat=target(await getChatList(),{chatId:original.id,expectedRevision:original.revision||0});
      if(chat.model!==original.model||chat.cwd!==original.cwd)throw Error('Conversation settings changed before execution.');
      if(task.status==='cancelling')throw Error('Cancelled');
      const opened=await openActive(chat);
      tasks.save(task,{sessionId:opened.sessionId,cwd:opened.cwd});
      generating={sessionId:opened.sessionId,chatId:chat.id};
      const model = modelFor(chat);
      const text = String(body.text || '').trim();
      const images = body.images?.length ? validateImages(body.images) : undefined;
      const videos = body.videos?.length ? validateVideos(body.videos) : undefined;
      // Video gate: only Basalt Qwen4 reads video; never auto-switch models.
      if (videos?.length && model.id !== 'qwen4-basalt') {
        if (generating && generating.chatId === chat.id) { generating = null; liveSegments = []; }
        throw Error(`Video needs Qwen 4 35B (Basalt) — this chat is on ${model.label || model.id}. Switch models in the picker, then resend the video.`);
      }
      const document = body.document ? await attachments.prepare(body.document) : null;
      if (chat.sessionId !== activeSessionId||task.status==='cancelling')throw Error('Assignment stopped or session changed');
      if (!text && !images?.length && !videos?.length && !document) {
        if (generating && generating.chatId === chat.id) { generating = null; liveSegments = []; }
        throw new Error('Write a message or attach a file.');
      }
      chat.title = (!chat.title || ['New conversation', 'Saved conversation', 'New chat', 'Main'].includes(chat.title)) && text ? text.replace(/\s+/g, ' ').slice(0, 72) : chat.title;
      chat.updated = Date.now();
      if (chat.sessionId) writeSessionMetadata(chat.sessionId, { title: chat.title, model: chat.model, thinking: chat.thinking, mode: chat.mode || 'assistant' }, dataDir);
      upsertChatRegistry(chat);
      const prompt = promptWithAttachment(text || (document ? `Read the attached ${document.name} and answer using its contents.` : videos?.length ? 'Describe the attached video.' : 'Describe the attached image.'), document);
      generating = { sessionId: chat.sessionId, chatId: chat.id };
      liveSegments = [];
      try {
        const state = await service.request('prompt', { text: prompt, images, videos, model: model.id, thinking: chat.thinking || 'on', queue: body.queue === 'steer' ? 'steer' : body.queue === 'follow' ? 'follow' : undefined, ...(body.research === true ? { instruction: 'Deep research requested. Investigate the actual topic with web_search and web_read, resolve contradictions, cite real returned URLs, then save the report with research_publish (status partial if sources are incomplete).' } : {}) });
        return {taskId:task.id,state,messages:visibleMessages(state),context:state.context,compaction:state.compaction,chat};
      } finally {
        if (generating && generating.chatId === chat.id) { generating = null; liveSegments = []; }
      }

    },{source,requestId:body.requestId,chatId:original.id,model:original.model,text:body.text,cwd:original.cwd,payload:body,parent:body.parent});
  }
  async function stopTask(id){
    const t=tasks.control(id,'stop');
    if(tasks.active===t){runningSignal?.abort();if(webBrowserHost.control)webBrowserHost.control(false);await service.request('abort')}
    return t;
  }
  async function resumeTask(id){
    const t=tasks.get(id);
    if(t.status!=='interrupted'||t.continuation)throw Error('This job cannot be resumed twice.');
    const original=tasks.payload(id);
    const requestId=require('node:crypto').randomUUID();
    if(t.source==='automation'&&original.automation){
      if(t.delivery==='sent'||t.delivery==='queued')throw Error('Delivery was already attempted. Check Discord before submitting another job.');
      const result=deliverPrompt({...original,automation:{...original.automation,model:t.model},sessionId:t.sessionId||original.sessionId,parent:id,requestId,text:'Continue interrupted work. Review completed steps before acting: '+JSON.stringify(t.steps)+' '+original.text});
      tasks.save(t,{continuation:requestId});result.catch(()=>tasks.save(t,{continuation:null}));return {requestId};
    }
    if(t.source==='feed'){
      const result=t.text==='Nightly Feed'?deliverFeedNight({parent:id,requestId}):submitDailyReport({parent:id,requestId});
      tasks.save(t,{continuation:requestId});result.catch(()=>tasks.save(t,{continuation:null}));return {requestId};
    }
    if(t.source==='discord'&&!t.chatId){
      const chat=await withTurnLock(()=>discordFindOrCreateChat({channelKey:t.channelKey}),{source:'control',text:'Recover Discord chat'});
      tasks.save(t,{chatId:chat.id,model:chat.model});
    }
    if(t.source==='desktop'&&original.owner){
      const {owner,...params}=original;
      const result=desktop({method:'prompt',owner:{...owner,sessionId:t.sessionId||owner.sessionId},params:{...params,requestId,parent:id,text:'Review prior tool effects before continuing. '+JSON.stringify(t.steps)+' '+params.text}});
      tasks.save(t,{continuation:requestId});result.catch(()=>tasks.save(t,{continuation:null}));return {requestId};
    }
    const chat=target(await getChatList(),{chatId:t.chatId});
    if(t.cwd&&t.cwd!==(chat.cwd||path.join(dataDir,'assistant'))||t.model&&resolveId(t.model)!==chat.model)throw Error('Restore the original model and folder first.');
    if(t.continuation)throw Error('Continuation already requested');
    const result=submitChat(chat,{...original,parent:id,requestId,queue:undefined,text:'Continue interrupted work. Check existing effects before repeating anything. Steps: '+JSON.stringify(t.steps)+' Last unconfirmed tool: '+(t.inFlight||'none')+' Original assignment: '+(original.text||t.text)});
    tasks.save(t,{continuation:requestId});
    result.then(answer=>{
      if(t.source==='discord'&&t.channelKey){
        const text=answer.messages?.filter(m=>m.role==='assistant').at(-1)?.text;
        if(text){appendDiscordOutbox(dataDir,{text,sessionKey:t.channelKey,taskId:answer.taskId});tasks.save(tasks.get(answer.taskId),{delivery:'queued'})}
      }
    }).catch(()=>tasks.save(t,{continuation:null}));
    return {requestId};
  }
  async function desktop({method,params={},owner}){
    if(method==='mirror'){
      const rows=new Map(readRegistry(dataDir).map(row=>[row.id,row]));
      for(const row of params.removed||[]){
        const old=rows.get(row.id);
        if(old&&!old.deleted&&(!row.sessionId||old.sessionId===row.sessionId)&&!tasks.list().some(t=>t.chatId===row.id&&['queued','preparing','running'].includes(t.status)))tombstoneEntry(dataDir,row.id,old.sessionId);
      }
      const entries=(params.entries||[]).filter(e=>!rows.get(e.id)?.deleted).map(e=>{
        const old=rows.get(e.id);
        if(old&&((old.revision||0)>(e.revision||0)||old.memoryIsolation!==undefined&&!e.revision&&old.scopeReview))return old;
        if(e.model)e.model=resolveId(e.model);
        if(old&&((e.model&&e.model!==old.model)||(e.thinking&&e.thinking!==old.thinking)))e.revision=(old.revision||0)+1;
        return e;
      });
      if(entries.length)upsertEntries(dataDir,entries);return {ok:true};
    }
    if(method==='followUp'){
      const chat=target(await getChatList(),params);
      const promise=submitChat(chat,params,'desktop');
      promise.catch(()=>{});return {requestId:params.requestId};
    }
    if(method==='search')return webTools.execute('web_search',params);
    if(method==='start')return service.start();
    if(method==='pane'){if(['take-control','resume'].includes(params.action))webBrowserHost.control(params.action==='take-control');return webBrowserHost.state()}
    if(method==='browser'){
      if(tasks.active)throw Error('Use Take control while an assignment owns the browser.');
      return webBrowserHost.runTool(params.tool,params.args);
    }
    if(method==='reports'){
      const file=path.join(dataDir,'research.json');
      const rows=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):[];
      for(const report of params.rows||[])if(report.id&&!rows.some(r=>r.id===report.id))rows.push(report);
      if(params.rows?.length)require('../runtime/task-manager.cjs').atomic(file,rows);
      return rows;
    }
    if(method==='models')return refreshCatalogueOnline(params.refresh===true);
    if(method==='selectModel'){
      await refreshCatalogueOnline();
      const id=typeof params.chatId==='string' ? params.chatId : '';
      if(!id)throw Error('Choose a conversation before changing its model.');
      const existing=readRegistry(dataDir).find(row=>row.id===id);
      if(existing?.deleted)throw Error('That conversation was deleted.');
      const revision=existing?.revision||0;
      if(revision!==params.expectedRevision)throw Error('This chat changed on another device. Reopen it and choose the model again.');
      const resolved=resolveId(params.model);
      const model=models.find(row=>row.id===resolved);
      if(!model)throw Error('That model is not available. Choose a model from the current list.');
      if(existing?.model===resolved)return {model:resolved,name:model.model,revision,updated:existing.updated||0};
      if(tasks.list().some(task=>task.chatId===id&&['queued','preparing','running','cancelling'].includes(task.status))){
        throw Error('Wait for this conversation to finish before changing its model.');
      }
      const updated=Math.max(Date.now(),Number(existing?.updated||0)+1);
      upsertEntries(dataDir,[{id,model:resolved,revision:revision+1,updated,source:'desktop'}]);
      return {model:resolved,name:model.model,revision:revision+1,updated};
    }
    if(method==='state'&&(!owner||owner.key!==params.chatId||owner.sessionId!==activeSessionId))return null;
    if(method==='changes'&&(!owner||owner.sessionId!==activeSessionId))return [];
    if(method==='abort'||(method==='prompt'&&params.queue==='steer')){
      const task=tasks.list().find(t=>t.requestId===params.requestId&&t.source==='desktop');
      if(!task||task.chatId!==params.chatId)throw Error('Task changed');
      if(method==='abort')return stopTask(task.id);
      if(task!==tasks.active||task.status!=='running')throw Error('Task changed');
      return service.request('prompt',{text:params.text,model:task.model,queue:'steer'});
    }
    if(method==='uiResponse')return service.request(method,params);
    if(method==='open'||method==='prompt'){
      if(!owner?.key)throw Error('Choose a chat before sending');
      await refreshCatalogueOnline();
      const model=resolveId(owner.model);
      const open=async()=>{
        const row=readRegistry(dataDir).find(r=>r.id===owner.key);
        if(row?.deleted)throw Error('Conversation was deleted');
        if(row&&owner.revision!==undefined&&(row.revision||0)!==owner.revision)throw Error('This chat changed. Reload and review its settings.');
        if(!refreshCatalogue().some(m=>m.id===model))throw Error('Model unavailable: '+model);
        if(row?.sessionId&&owner.sessionId&&owner.sessionId!==row.sessionId)throw Error('Chat session changed. Reload before sending.');
        const state=await service.request('open',{...owner,sessionId:owner.sessionId||row?.sessionId,contextWindow:owner.research?owner.contextWindow:row?.contextWindow||owner.contextWindow,generation:{...owner.generation,...(Number.isFinite(row?.temperature)?{temperature:row.temperature}:{})},model,hostTools:hostTools(),memoryIsolation:row?.memoryIsolation??owner.memoryIsolation??false});
        activeSessionId=state.sessionId;
        upsertEntries(dataDir,[{id:owner.key,sessionId:state.sessionId,title:row?.title||owner.title||'New conversation',model:owner.research&&row?.model?row.model:model,mode:owner.mode,cwd:state.cwd||owner.cwd,thinking:owner.thinking,memoryIsolation:row?.memoryIsolation??owner.memoryIsolation??false,updated:Date.now(),source:'desktop'}]);
        return state;
      };
      if(method==='open'){
        return withTurnLock(open,{source:'control',chatId:owner.key,text:'Open session'});
      }
      return withTurnLock(async task=>{
        const state=await open();
        tasks.save(task,{sessionId:state.sessionId});
        if(task.status==='cancelling')throw Error('Cancelled');
        generating={chatId:owner.key,sessionId:state.sessionId};
        const prior=await service.request('changes').catch(()=>[]);
        if(task.status==='cancelling')throw Error('Cancelled');
        const answer=await service.request('prompt',{...params,model});
        const changed=await service.request('changes').catch(()=>[]);
        answer.turnChanges=changed.filter(c=>!prior.some(p=>p.path===c.path&&p.at===c.at));
        return {state:answer};
      },{source:'desktop',requestId:params.requestId,chatId:owner.key,text:params.text,cwd:owner.cwd,model,parent:params.parent,payload:{...params,owner}}).then(r=>r.state);
    }
    if(['settings','compact','undo','navigateTree','fork','deleteTurn','export','tree','undo_status','import','reload'].includes(method)){
      assertIdle();
      if(method!=='import'&&(!owner?.sessionId||owner.key!==params.chatId||owner.sessionId!==activeSessionId))throw Error('Select the target conversation again.');
      return withTurnLock(()=>service.request(method,params),{source:'control',chatId:params.chatId,text:method});
    }
    return service.request(method,params);
  }
  async function api(req, res, url) {
    const route=url.pathname;
    if(!req.phone&&options.token){
      if(route==='/api/health')return json(res,200,{pid:process.pid,version:GATEWAY_VERSION,owner:options.owner||null,local:server.address(),phone:options.phoneStatus?.()||{running:false}});
      if(route==='/api/service/web'&&req.method==='POST'){
        const {enabled}=await readJson(req);
        if(enabled===false)phoneSessions.revoke();
        return json(res,200,await options.web(enabled));
      }
      if(route==='/api/integrations/refresh'&&req.method==='POST'){
        await refreshConnections();
        return json(res,200,discordFeatureStatus());
      }
      if(route==='/api/service/quit'&&req.method==='POST'){
        const request=await readJson(req,4096);
        if(request?.desktopClose===true&&keepsBackground())return json(res,200,{ok:true,kept:true});
        res.once('finish',()=>{
          Promise.resolve().then(()=>options.shutdown?.()).catch(error=>console.warn('[Ramo shutdown]',error.message));
        });
        return json(res,200,{ok:true,kept:false});
      }
      if(route==='/api/desktop')return json(res,200,await desktop(await readJson(req,128*1024*1024)));
    }
    if(route==='/api/core')return json(res,200,await coreStatus());
    if(route==='/api/tasks')return json(res,200,tasks.list().filter(t=>t.source!=='control'));
    if(route==='/api/models')return json(res,200,await refreshCatalogueOnline());
    if(route==='/api/chats')return json(res,200,await getChatList());
    const action=route.match(/^\/api\/tasks\/([^/]+)\/(stop|dismiss|resume|prioritize)$/);
    if(action&&req.method==='POST')return json(res,200,action[2]==='stop'?await stopTask(action[1]):action[2]==='resume'?await resumeTask(action[1]):tasks.control(action[1],action[2]));
    if(options.token&&['/api/compact','/api/undo','/api/tree','/api/tree/navigate','/api/fork','/api/context/clear','/api/export','/api/export/markdown','/api/tools','/api/changes','/api/resources','/api/resources/reload','/api/palette'].includes(route)&&!req.bound){
      const chat=target(await getChatList(),{chatId:url.searchParams.get('chatId')});
      req.bound=true;
      return withTurnLock(async()=>{
        const confirmed=target(await getChatList(),{chatId:chat.id,expectedRevision:chat.revision||0});
        if(chat.sessionId&&confirmed.sessionId!==chat.sessionId)throw Error('Session changed. Select the chat again.');
        await openActive(confirmed);return api(req,res,url)
      },{source:'control',chatId:chat.id,text:route});
    }

    if (req.method === 'GET' && url.pathname === '/api/bootstrap') return json(res, 200, await bootstrap(true,url.searchParams.get('chatId')));
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(': Ramo local events\n\n'); clients.add(res);
      const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 20000);
      const release = phoneSessions.track(req, () => { clients.delete(res); res.end(); });
      res.once('close', () => { release(); clearInterval(heartbeat); clients.delete(res); });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/browser/ws') {
      return json(res, 400, { error: 'Use WebSocket connection' });
    }
    if (req.method === 'GET' && url.pathname === '/api/system') return json(res, 200, { platform: os.platform(), release: os.release(), arch: os.arch(), totalMemory: os.totalmem(), freeMemory: os.freemem(), cpu: os.cpus()[0]?.model || '', uptimeSeconds: os.uptime(), tailscale: tailscaleAddress() });
    if (req.method === 'GET' && url.pathname === '/api/gpu') return json(res, 200, await cachedGpu());
    if (req.method === 'GET' && url.pathname === '/api/discord') {
      await discordFeature.refresh();
      return json(res, 200, discordFeatureStatus());
    }
    if (req.method === 'POST' && url.pathname === '/api/discord/start') {
      try { const started = await discordFeature.start(); return json(res, 200, { ...discordFeatureStatus(), started }); }
      catch { return json(res, 500, { error: 'Could not start Discord. Check your saved token, allowed users and connection.' }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/discord/stop') { await discordFeature.stop(); return json(res, 200, discordFeatureStatus()); }
    if (req.method === 'POST' && url.pathname === '/api/discord/presence') {
      const body = await readJson(req, 4096).catch(() => ({}));
      const source = String(body.source || 'desktop').slice(0, 32);
      if (body.working === true) presenceSources.add(source); else presenceSources.delete(source);
      refreshDiscordPresence();
      return json(res, 200, { ...discordFeatureStatus(), presenceAccepted: discordFeatureStatus().running });
    }
    // Settings → Connections (web parity with the desktop page): masked
    // status, validated saves (empty secret = keep), and connection tests.
    // Secrets are never returned — only masked hints.
    if (req.method === 'GET' && url.pathname === '/api/integrations') {
      try { const status = integrations.loadIntegrationsStatus(integrationsPath()); return json(res, 200, { ...status, discord: { ...status.discord, ...discordFeatureStatus() } }); }
      catch (error) { return json(res, 500, { error: String(error?.message || error).split('\n')[0] }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/integrations/tailscale') {
      return json(res, 200, await integrations.tailscaleStatus());
    }
    if (req.method === 'POST' && url.pathname === '/api/integrations/save') {
      const body = await readJson(req, 65536).catch(() => null);
      if (!body || typeof body !== 'object') return json(res, 400, { error: 'Invalid settings payload.' });
      try {
        const status = integrations.saveIntegrations(integrationsPath(), body);
        await refreshConnections();
        return json(res, 200, { ...status, discord: { ...status.discord, ...discordFeatureStatus() } });
      } catch (error) { return json(res, 400, { error: String(error?.message || error).split('\n')[0] }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/integrations/test') {
      const body = await readJson(req, 4096).catch(() => ({}));
      try {
        if (body.kind === 'discord') return json(res, 200, await integrations.testDiscordConnection({ configPath: integrationsPath() }));
        if (body.kind === 'email') return json(res, 200, await integrations.testEmailConnection({ configPath: integrationsPath() }));
        return json(res, 400, { error: 'Unknown test kind. Use discord or email.' });
      } catch (error) { return json(res, 400, { error: String(error?.message || error).split('\n')[0] }); }
    }
    // Read-only Feed store snapshot for the activity view (web parity with desktop).
    if (req.method === 'GET' && url.pathname === '/api/feed') {
      const feed = readFeed(feedRoot,url.searchParams.get('date'));
      const job = tasks.list().find(row => row.source === 'feed' && ['queued','preparing','running','cancelling'].includes(row.status));
      return json(res, 200, { ...feed, job: job ? { status: job.status, phase: job.phase } : null });
    }
    if (req.method === 'POST' && url.pathname === '/api/feed/preferences') {
      return json(res,200,savePreferences(feedRoot,await readJson(req,8192)));
    }
    if (req.method === 'POST' && url.pathname === '/api/feed/rate') {
      const body = await readJson(req, 8192);
      return json(res, 200, rateReportItem(path.join(dataDir,'feed'),String(body.postId||''),body.reaction,body.note));
    }
    if (req.method === 'POST' && url.pathname === '/api/feed/run') {
      const body = await readJson(req, 65536);
      await resolveFeedModel(body.model);
      try {
        const result = await submitDailyReport({requestId: body.requestId});
        return json(res,200,result);
      }
      catch (error) { return json(res, 500, { error: String(error?.message || error) }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/research') {
      try { return json(res, 200, JSON.parse(fs.readFileSync(path.join(dataDir, 'research.json'), 'utf8'))); }
      catch(e){if(e.code!=='ENOENT')throw e;return json(res,200,[])}
    }
    if (req.method === 'GET' && url.pathname === '/api/memory') {
      await service.start();
      return json(res, 200, readMemory(dataDir));
    }
    if (req.method === 'POST' && url.pathname === '/api/memory') {
      const body = await readJson(req, 2 * 1024 * 1024);
      await service.start();
      return json(res, 200, await memoryCommand(dataDir, body));
    }
    if (req.method === 'GET' && url.pathname === '/api/tree') return json(res, 200, flattenTree(await service.request('tree')));
    if (req.method === 'POST' && url.pathname === '/api/tree/navigate') {
      const body = await readJson(req, 65536);
      const state = await service.request('navigateTree', { entryId: body.entryId });
      return json(res, 200, { state, messages: visibleMessages(state) });
    }
    if (req.method === 'POST' && url.pathname === '/api/fork') {
      const body = await readJson(req, 65536);
      const state = await service.request('fork', { entryId: body.entryId });
      const chats = await getChatList();
      const activeChat = getActiveChat(chats);
      activeChat.sessionId = state.sessionId;
      activeChat.updated ||= Date.now();
      writeSessionMetadata(state.sessionId, { title: activeChat.title, model: activeChat.model, thinking: activeChat.thinking, mode: activeChat.mode || 'assistant' }, dataDir);
      upsertChatRegistry(activeChat);
      return json(res, 200, { state, messages: visibleMessages(state), chat: { ...activeChat, sessionId: undefined } });
    }
    if (req.method === 'GET' && url.pathname === '/api/undo') return json(res, 200, { undoPoints: await service.request('undo_status') });
    if (req.method === 'POST' && url.pathname === '/api/undo') {
      const body = await readJson(req, 65536);
      const result = await service.request('undo', { entryId: body.entryId ? String(body.entryId) : undefined });
      return json(res, 200, { result, state: result, messages: visibleMessages(result) });
    }
    if (req.method === 'POST' && url.pathname === '/api/compact') {
      const state = await service.request('compact', {});
      return json(res, 200, { state, messages: visibleMessages(state), context: state.context, compaction: state.compaction });
    }
    if (req.method === 'POST' && url.pathname === '/api/context/clear') {
      const chats = await getChatList();
      const activeChat = getActiveChat(chats);
      activeChat.sessionId = null;
      writeSessionMetadata(activeChat.sessionId || 'main', { title: activeChat.title, model: activeChat.model, thinking: activeChat.thinking, mode: activeChat.mode || 'assistant' }, dataDir);
      const state = await openActive(activeChat);
      return json(res, 200, { state, messages: [], context: state.context, compaction: state.compaction });
    }
    if (req.method === 'GET' && url.pathname === '/api/automations') return json(res, 200, { automations: automations.list() });
    if (req.method === 'POST' && url.pathname === '/api/automations/run') {
      const body = await readJson(req, 65536);
      try {
        const runtime = await automations.runNow(String(body.id || ''));
        return json(res, 200, { id: String(body.id || ''), runtime });
      } catch (error) {
        return json(res, 404, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/vram/unload-all') {
      assertIdle();const cleared = await vramIdle.unloadAll();
      if (cleared.length) void discordChannel?.setPresence?.(`Idle · ${discordPresenceLabel()}`, 'online');
      return json(res, 200, { cleared });
    }
    if (req.method === 'GET' && url.pathname === '/api/resources') return json(res, 200, await service.request('resources'));
    if (req.method === 'POST' && url.pathname === '/api/resources/reload') return json(res, 200, await service.request('reload'));
    if (req.method === 'POST' && url.pathname === '/api/tools') {
      const body = await readJson(req, 65536);
      if (!Array.isArray(body.tools)) throw new Error('A tool list is required.');
      return json(res, 200, await service.request('settings', { tools: body.tools }));
    }
    if (req.method === 'GET' && url.pathname === '/api/palette') return json(res, 200, await service.request('palette'));
    if (req.method === 'GET' && url.pathname === '/api/changes') return json(res, 200, await service.request('changes'));
    if (req.method === 'POST' && url.pathname === '/api/import') {
      const body = await readJson(req, 34 * 1024 * 1024);
      assertIdle();const imported = await service.request('import', { text: String(body.text || '') });
      const now = Date.now(), id = 'chat-' + now.toString(36) + '-' + Math.random().toString(36).slice(2, 7);
      const chats = await getChatList();
      const activeChat = getActiveChat(chats);
      const chat = { id, title: String(body.title || 'Imported conversation').slice(0, 72), model: activeChat.model, thinking: 'on', permission: 'full', sessionId: imported.sessionId, created: now, updated: now };
      writeSessionMetadata(imported.sessionId, { title: chat.title, model: chat.model, thinking: chat.thinking, mode: chat.mode || 'assistant' }, dataDir);
      upsertChatRegistry(chat);
      activeSessionId = imported.sessionId;
      const state = await openActive(chat);
      return json(res, 200, { chat: { ...chat, sessionId: undefined }, state, messages: visibleMessages(state) });
    }
    if (req.method === 'GET' && url.pathname === '/api/chat/search') {
      const query = String(url.searchParams.get('q') || '').trim().toLowerCase();
      if (!query) return json(res, 200, { ids: [] });
      const chats = await getChatList();
      const bySession = new Map(chats.map((chat) => [chat.sessionId, chat.id]));
      const ids = new Set();
      for (const chat of chats) if (String(chat.title || '').toLowerCase().includes(query)) ids.add(chat.id);
      for (const session of projectSessions(dataDir)) {
        const text = (session.messages || []).map((row) => String(row.text || '')).join('\n').toLowerCase();
        if (text.includes(query)) ids.add(bySession.get(session.sessionId) || session.sessionId);
      }
      return json(res, 200, { ids: [...ids] });
    }
    if (req.method === 'POST' && url.pathname === '/api/chat/new') {
      const body = await readJson(req, 65536);
      // Default grace period (never 0): a fresh empty chat just opened on
      // the desktop window must not be purged from under it.
        try {
        const purgeNow = Date.now();
        for (const entry of readRegistry(dataDir)) {
          if (!entry.deleted && !entry.sessionId && !tasks.list().some(t=>t.chatId===entry.id&&['queued','running','preparing','interrupted'].includes(t.status)) && entry.id !== 'main' && purgeNow - Number(entry.updated || entry.created || 0) >= 5 * 60_000) tombstoneEntry(dataDir, entry.id, null);
        }
      } catch {}
      const chats = await getChatList();
      const previous = getActiveChat(chats);
      refreshCatalogue();
      const selectedModel = models.find(m=>m.id===body.model || (!body.model && m.id===previous.model))?.id || (!body.model ? defaultModelId() : '');
      if(!selectedModel) throw Error(body.model ? 'Choose an available model in Chat settings.' : 'Set up a model in Ramo on your PC first.');
      const now = Date.now();
      const chat = { id: 'pending', title: 'New conversation', model: selectedModel, thinking: 'on', permission: 'full', sessionId: null, created: now, updated: now, isMain: !chats.some((item) => item.sessionId) };
      // Open and persist a fresh session immediately. A transient id with no
      // session makes the next prompt fall back to the newest existing chat.
      if(body.model&&!models.some(m=>m.id===body.model))throw Error('Unknown model');
      chat.title=String(body.title||chat.title).slice(0,72);chat.temperature=body.temperature;chat.contextWindow=body.contextWindow;
      chat.memoryIsolation=!!body.memoryIsolation;chat.thinking=body.thinking==='off'?'off':'on';
      if(body.mode==='project'){if(!body.cwd||!fs.statSync(body.cwd).isDirectory())throw Error('Select a project folder');chat.mode='project';chat.cwd=fs.realpathSync(body.cwd)}
      if(options.token){chat.id=require('node:crypto').randomUUID();chat.draft=true;upsertChatRegistry(chat);return json(res,200,{activeId:chat.id,chat,messages:[]})}
      const state = await openActive(chat);
      chat.id = state.sessionId;
      chat.sessionId = state.sessionId;
      upsertChatRegistry(chat);
      return json(res, 200, { activeId: chat.id, chat: { ...chat, sessionId: undefined }, state, messages: [] });
    }
    if (req.method === 'POST' && url.pathname === '/api/chat/select') {
      const body = await readJson(req, 65536);
      const chats = await getChatList();
      const chat = chats.find((item) => item.id === body.id);
      if (!chat) throw new Error('Conversation not found.');
      if(options.token||tasks.active)return json(res,200,{activeId:chat.id,chat,messages:projectedMessages(chat),live:livePayloadFor(chat),context:{tokens:null,contextWindow:chat.contextWindow||models.find(m=>m.id===chat.model)?.context||0,percent:null}});
      activeSessionId = chat.sessionId;
      // Never delete the previous chat on switch: empty sessions are hidden
      // by getChatList and reaped by the grace purge, so rows cannot flap.
      if (generating) {
        // Navigation stays available mid-answer: the generating chat is not
        // reopened in the worker (it is busy), and no other chat is opened
        // either. Messages come straight from the shared session file and
        // the in-flight answer rides along in `live`.
        return json(res, 200, { activeId: chat.id, state: null, messages: projectedMessages(chat), live: livePayloadFor(chat), generating: true });
      }
      const state = await openActive(chat);
      return json(res, 200, { activeId: chat.id, state, messages: visibleMessages(state), live: livePayloadFor(chat) });
    }
    if (req.method === 'POST' && url.pathname === '/api/chat/meta') {
      const body = await readJson(req, 65536);
      const chats = await getChatList();
      const chat = chats.find((item) => item.id === body.id);
      if (!chat) throw new Error('Conversation not found.');
      if (body.title !== undefined) chat.title = String(body.title).trim().slice(0, 72) || 'New conversation';
      if (chat.sessionId) writeSessionMetadata(chat.sessionId, { title: chat.title, model: chat.model, thinking: chat.thinking, mode: chat.mode || 'assistant' }, dataDir);
      if (body.pinned !== undefined) chat.pinned = !!body.pinned;
      if (body.archived !== undefined) chat.archived = !!body.archived;
      upsertChatRegistry(chat);
      return json(res, 200, { chats: chats.map(({ sessionId, ...row }) => row), activeId: getActiveChat(chats).id });
    }
    if (req.method === 'POST' && url.pathname === '/api/chat/message') {
      const body = await readJson(req, 256 * 1024);
      if (typeof body.chatId !== 'string' || !body.chatId || typeof body.entryId !== 'string' ||
          !['edit', 'delete'].includes(body.action) || typeof body.expectedText !== 'string') {
        return json(res, 400, { error: 'Choose a message before changing it.' });
      }
      const revised = body.action === 'edit' && typeof body.text === 'string' ? body.text.trim() : '';
      if (body.action === 'edit' && (!revised || revised.length > 16000)) {
        return json(res, 400, { error: 'Enter between 1 and 16,000 characters.' });
      }
      const change = async () => {
        const chat = target(await getChatList(), body);
        if (!chat.sessionId) throw Error('This chat has no saved messages.');
        const candidate = projectSessions(dataDir).find(row => row.sessionId === chat.sessionId)?.messages.find(row => row.entryId === body.entryId);
        const visible = candidate?.role === 'user' ? attachmentFromText(candidate.text).text
          : candidate?.parts?.filter(part => part.type === 'text').map(part => part.text).join('\n');
        if (!candidate || visible !== body.expectedText) throw Error('This message changed. Refresh the conversation.');
        await openActive(chat);
        const suffix = candidate.role === 'user' ? candidate.text.slice(visible.length) : '';
        const state = await service.request('reviseMessage', {
          entryId: body.entryId, ...(body.action === 'edit' ? {text: revised + suffix} : {}),
        });
        notifyChatsChanged();
        return {messages: visibleMessages(state), context: state.context, compaction: state.compaction};
      };
      if (tasks.list().some(task => task.chatId === body.chatId && ['queued','preparing','running','cancelling'].includes(task.status))) {
        return json(res, 409, {error:'Wait for this conversation to finish.'});
      }
      return json(res, 200, await withTurnLock(change, {source:'control',chatId:body.chatId,text:'Change message'}));
    }
    if (req.method === 'POST' && url.pathname === '/api/chat/delete') {
      const body = await readJson(req, 65536);
      const chats = await getChatList();
      const target = chats.find((item) => item.id === body.id);
      if (!target) return json(res, 404, { error: 'Conversation not found.' });
      assertIdle();
      const remaining = chats.filter((item) => item.id !== body.id);
      const wasActive = activeSessionId ? activeSessionId === target.sessionId : getActiveChat(chats).id === target.id;
      if (target.sessionId&&!deleteSessionFile(dataDir, target.sessionId)) return json(res, 404, { error: 'Conversation session file not found.' });
      try { tombstoneEntry(dataDir, target.id, target.sessionId); } catch {}
      if(options.token){
        const list=await getChatList(),chat=list.find(c=>c.id===body.selectedId)||list[0];
        return json(res,200,{activeId:chat.id,chats:list,chat,messages:projectedMessages(chat),live:livePayloadFor(chat)});
      }
      let state = null;
      if (wasActive) {
        if (remaining.length) {
          const oldest = remaining.reduce((a, b) => a.created < b.created ? a : b);
          for (const chat of remaining) chat.isMain = chat.sessionId === oldest.sessionId;
        }
        const next = remaining[0] || { id: 'main', title: 'Saved conversation', model: target.model, thinking: 'on', permission: 'full', sessionId: null, created: Date.now(), updated: Date.now(), isMain: true };
        activeSessionId = next.sessionId;
        state = await openActive(next);
      } else {
        state = await service.request('state');
      }
      const updated = await getChatList();
      const active = getActiveChat(updated);
      return json(res, 200, { activeId: active.id, chats: updated.map(({ sessionId, ...row }) => row), chat: { ...active, sessionId: undefined }, state, messages: visibleMessages(state) });
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = await readJson(req, 65536);
      const chats = await getChatList();
      const chat = target(chats,body);
      if(tasks.list().some(t=>t.chatId===chat.id&&['running','preparing','queued'].includes(t.status)))throw Error('Finish this chat’s tasks before changing settings.');
      chat.revision=(chat.revision||0)+1;
      if(body.memoryIsolation!==undefined){chat.memoryIsolation=!!body.memoryIsolation;chat.scopeReview=false}
      if (body.model !== undefined) { if (!refreshCatalogue().some((model) => model.id === body.model)) throw new Error('Choose a model configured in Ramo on your PC.'); chat.model = body.model; }
      if (body.thinking !== undefined) { if (!['off', 'on'].includes(body.thinking)) throw new Error('Invalid thinking setting.'); chat.thinking = body.thinking; }
      if (body.permission !== undefined && body.permission !== 'full') throw new Error('Manage local tool permissions for an existing conversation from Ramo on your PC.');
      if (body.title !== undefined) chat.title = String(body.title).trim().slice(0, 72) || 'New conversation';
      if (body.contextWindow !== undefined) { const value = Number(body.contextWindow); if (!Number.isInteger(value) || value < 4096 || value > modelFor(chat).context) throw new Error("Context window is outside this model's limit."); chat.contextWindow = value; }
      if (body.temperature !== undefined) { const value = Number(body.temperature); if (!Number.isFinite(value) || value < 0 || value > 2) throw new Error('Temperature must be between 0 and 2.'); chat.temperature = value; }
      if (body.cwd !== undefined || body.mode !== undefined) {
        if (body.mode !== undefined && !['assistant', 'project'].includes(body.mode)) throw new Error('Invalid conversation mode.');
        const cwd = body.cwd === undefined ? chat.cwd : String(body.cwd || '').trim();
        if (body.mode === 'project' || (body.mode === undefined && chat.mode === 'project')) {
          if (!cwd || !fs.statSync(cwd).isDirectory()) throw new Error('Choose an existing PC project directory.');
        }
        chat.cwd = cwd || undefined; chat.mode = body.mode || chat.mode || 'assistant';
      }
      chat.updated = Date.now();
      if (chat.sessionId) writeSessionMetadata(chat.sessionId, { title: chat.title, model: chat.model, thinking: chat.thinking, mode: chat.mode || 'assistant' }, dataDir);
      upsertChatRegistry(chat);
      if(options.token)return json(res,200,{chat});
      if (chat.sessionId && (body.permission || body.thinking)) await service.request('settings', { permission: chat.permission, thinking: chat.thinking, mode: chat.mode || 'assistant' });
      const state = (body.cwd !== undefined || body.mode !== undefined || body.contextWindow !== undefined || body.temperature !== undefined) ? await openActive(chat) : null;
      return json(res, 200, { chat: { ...chat, sessionId: undefined }, state, messages: state ? visibleMessages(state) : undefined });
    }
    if (req.method === 'GET' && route === '/api/chat/delivery') {
      const id = url.searchParams.get('requestId');
      const chatId = url.searchParams.get('chatId');
      if (!id || !chatId) return json(res, 400, { error: 'A chat and message ID are required.' });
      const task = tasks.findWebSend(chatId,id);
      return json(res, 200, { task: task ? { id: task.id, status: task.status, reason: task.reason } : null });
    }
    if (req.method === 'POST' && route === '/api/chat/discard-unreceived') {
      const {chatId,requestId}=await readJson(req,8192);
      if(typeof chatId!=='string'||!chatId||chatId.length>512||typeof requestId!=='string'||!/^[A-Za-z0-9_-]{1,180}$/.test(requestId))
        return json(res,400,{error:'A valid conversation and message ID are required.'});
      const {task,discarded}=tasks.discardUnreceivedWebSend(chatId,requestId);
      return json(res,200,task?{task:{id:task.id,status:task.status,reason:task.reason}}:{discarded});
    }
    if (req.method === 'POST' && url.pathname === '/api/chat') {
      // Raised limit: attached videos travel as base64 (~34 MB chars per 25 MB file).
      const body = await readJson(req, 96 * 1024 * 1024);
      const chats = await getChatList();
      const chat = target(chats,body);
      if(body.queue==='steer'){
        const t=tasks.active;
        if(!t||t.chatId!==chat.id||t.status!=='running'||body.taskId!==t.id)throw Error('That assignment is no longer running');
        await service.request('prompt',{queue:'steer',model:t.model,text:body.text});
        return json(res,200,{chat,taskId:t.id});
      }
      return json(res,200,await submitChat(chat,body));
    }
    if(req.method==='POST'&&route==='/api/abort')return json(res,200,await stopTask((await readJson(req)).taskId));
    if (req.method === 'POST' && url.pathname === '/api/ui-response') {
      const body = await readJson(req, 65536); pendingApprovals.delete(String(body.id));
      return json(res, 200, await service.request('uiResponse', { id: body.id, value: body.value }));
    }
    if (req.method === 'GET' && url.pathname === '/api/file') {
      const root = path.resolve(dataDir, 'assistant');
      const file = path.resolve(root, String(url.searchParams.get('path') || ''));
      if (file !== root && !file.startsWith(root + path.sep)) throw new Error('File is outside the web workspace.');
      // Realpath containment (symlink/junction escape) + size cap.
      let realRoot;
      let realFile;
      try {
        realRoot = fs.realpathSync(root);
        realFile = fs.realpathSync(file);
      } catch { throw new Error('File not found.'); }
      const foldPath = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
      if (foldPath(realFile) !== foldPath(realRoot) && !foldPath(realFile).startsWith(foldPath(realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep))) {
        throw new Error('File is outside the web workspace.');
      }
      const stat = fs.statSync(realFile);
      if (!stat.isFile()) throw new Error('File not found.');
      if (stat.size > 32 * 1024 * 1024) throw new Error('File is too large to download here.');
      const content = fs.readFileSync(realFile);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': content.length, 'Content-Disposition': `attachment; filename="${path.basename(file).replace(/["\r\n]/g, '')}"` });
      return res.end(content);
    }
    if (req.method === 'GET' && url.pathname === '/api/export/markdown') {
      const state = await service.request('state');
      const chats = await getChatList();
      const chat = getActiveChat(chats);
      const rows = visibleMessages(state).filter((row) => row.role !== 'tool').map((row) => `## ${row.role === 'user' ? 'You' : 'Ramo'}\n\n${row.text}`).join('\n\n');
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="${String(chat.title || 'ramo-chat').replace(/[^A-Za-z0-9._-]+/g, '-')}.md"` });
      return res.end(`# ${chat.title}\n\n${rows}\n`);
    }
    if (req.method === 'GET' && url.pathname === '/api/export') {
      const result = await service.request('export');
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Content-Disposition': `attachment; filename="${result.name.replace(/["\r\n]/g, '')}"` });
      return res.end(result.text);
    }
    json(res, 404, { error: 'Not found' });
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://ramo.local');
    try {
      if (url.pathname === '/api/phone/session') return await phoneSessionRequest(req, res);
      if (req.phone && !['GET', 'HEAD'].includes(req.method) && !samePhoneOrigin(req)) return json(res, 403, { error: 'Open Ramo directly to make changes.' });
      if (url.pathname.startsWith('/api/') && !isAuthorized(req)) return json(res, 401, { error: 'Unauthorized' });
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed' });
      if (url.pathname === '/update-screenshots' || url.pathname === '/update-screenshots/') {
        const items = [...UPDATE_SCREENSHOTS]
          .filter((name) => { try { return fs.existsSync(path.join(STATIC_DIR, 'update-screenshots', name)); } catch { return false; } })
          .sort()
          .map((name) => `<li><a href="/update-screenshots/${encodeURIComponent(name)}">${name}</a></li>`)
          .join('');
        const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ramo update screenshots</title><style>body{background:#1f2123;color:#eef0ef;font-family:Segoe UI,system-ui,sans-serif;margin:24px;line-height:1.6}a{color:#a0c4b0}li{margin:4px 0;word-break:break-all}</style></head><body><h1>Ramo update screenshots</h1><ul>${items}</ul></body></html>`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(req.method === 'HEAD' ? undefined : html);
      }
      if (url.pathname.startsWith('/update-screenshots/')) {
        const name = decodeURIComponent(url.pathname.slice('/update-screenshots/'.length));
        if (!UPDATE_SCREENSHOTS.has(name)) return json(res, 404, { error: 'Not found' });
        const content = fs.readFileSync(path.join(STATIC_DIR, 'update-screenshots', name));
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': content.length, 'Cache-Control': 'no-cache' });
        return res.end(req.method === 'HEAD' ? undefined : content);
      }
      const files = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css', '/manifest.webmanifest': 'manifest.webmanifest', '/ramo-icon.png': 'ramo-icon.png', '/ramo-icon-192.png': 'ramo-icon-192.png', '/sw.js': 'sw.js', '/offline.html': 'offline.html' };
      const name = files[url.pathname];
      if (!name) return json(res, 404, { error: 'Not found' });
      const content = fs.readFileSync(path.join(STATIC_DIR, name));
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.png': 'image/png' };
      res.writeHead(200, { 'Content-Type': types[path.extname(name)], 'Content-Length': content.length, 'Cache-Control': 'no-cache', 'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
      res.end(req.method === 'HEAD' ? undefined : content);
    } catch (error) {
      if (!res.headersSent) json(res, 500, { error: error instanceof Error ? error.message : String(error) });
      else res.end();
    }
  });
  server.keepAliveTimeout = 65000;
  server.on('close', () => {
    void discordFeature.close().catch(() => {});
    phoneSessions.revoke();
    for (const t of reconcileTimers) { clearTimeout(t); clearInterval(t); }
    try { basaltLifecycle.close(); } catch { /* already down */ }
    automations.stop();
    vramIdle.stop();
    clearInterval(emptyPurgeTimer);
    clearTimeout(sharedTimer);
    clearTimeout(sharedMemoryTimer);
    for (const watcher of sharedWatchers) { try { watcher.close(); } catch {} }
  });

  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', async (ws, req) => {
    const url = new URL(req.url || '/', 'http://ramo.local');
    if (url.pathname === '/api/browser/ws') {
      ws.once('close', phoneSessions.track(req, () => ws.terminate()));
      if (ws.readyState !== 1) return;
      const session = await getBrowserSession(ws);
      let commands = Promise.resolve();
      ws.on('message', (data) => {
        try {
          const cmd = JSON.parse(data.toString());
          if(cmd.type==='scroll' && ws.readyState!==1)return;
          commands=commands.then(()=>ws.readyState===1 ? handleBrowserCommand(session,cmd) : undefined).catch(error=>console.error('Browser command failed:',error.message));
        } catch (error) {
          console.error('Browser WS message error:', error);
        }
      });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://ramo.local');
    let authorized = false;
    try { authorized = (!req.phone || samePhoneOrigin(req)) && isAuthorized(req); } catch { /* invalid config: fail closed */ }
    if (!authorized) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (url.pathname === '/api/browser/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } else {
      socket.destroy();
    }
  });

  return { server, service, keepsBackground, tasks, models, unboundLauncher, polyLifecycle, basaltLifecycle, attachments, wss, browserHost: webBrowserHost, sharedWatchers, upsertChatRegistry, automations, discordChannel };
}

async function main() {
 const controller=require('../runtime/agent-controller.cjs');
 const info=await controller.ensure(DATA_DIR,path.join(ROOT,'app'));
 console.log('Phone gateway',await controller.connect(info,'/api/service/web',{enabled:true}));
}

if (require.main === module) main().catch((error) => { console.error(error.message || error); process.exitCode = 1; });
module.exports = { createRamoWeb, modelRows, probe, visibleMessages, tailscaleAddress, gpuStatus, MODEL_IDS, DATA_DIR };

