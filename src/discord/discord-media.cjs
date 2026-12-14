'use strict';
/**
 * Discord attachments -> Ramo's EXISTING attach pipeline (no new converter):
 *  - PDF/Word/Excel/PowerPoint (and the other convertible types) download
 *    from the Discord CDN and go through `createAttachmentService` in
 *    src/web/features.cjs — MarkItDown to Markdown, with the converter's
 *    scanned-document OCR fallback (LiteParse OCRia-nano on CPU today; the
 *    code is canon for what desktop does, so Discord inherits it as-is).
 *  - Text/code files pass through the same service untouched.
 *  One difference applied on top, per the owner: document content is capped at
 *  24,000 chars, the same cap as desktop text attachments.
 *  - Images stay images (vision input, handled by the host wiring).
 *  - Audio (Discord voice messages are audio/ogg attachments) downloads,
 *    decodes to 16 kHz PCM WAV, and transcribes LOCALLY with the desktop
 *    pet's existing Nemotron Streaming EN 0.6B via sherpa-onnx
 *    (`ramo-nemotron-worker.py --decode`, the pet's own install under
 *    %APPDATA%\Ramo\speech). No cloud STT, no new model download: if the
 *    pet's STT files are not on disk this reports that and stops.
 *  - Anything else is named in the reply notes instead of being ignored.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DOCUMENT_CHAR_CAP = 24000; // desktop text-attachment cap
const MAX_ATTACHMENT_BYTES = 40 * 1024 * 1024; // converter limit
const AUDIO_EXT = /\.(ogg|opus|wav|mp3|m4a|webm|flac)$/i;
const VIDEO_MAX_BYTES = 25 * 1024 * 1024; // per-video harness limit (Discord's own upload cap)
const VIDEO_MAX_COUNT = 2;
const VIDEO_EXT = /\.(mp4|mov|webm|m4v)$/i;
const STT_MODEL_FILES = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'];
const STT_MODEL_DIR = 'sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25';

/** All attachments on a Discord message (discord.js Collection or array). */
function allAttachmentsOf(message) {
  const attachments = message?.attachments;
  let rows = [];
  if (Array.isArray(attachments)) rows = attachments;
  else if (attachments && typeof attachments.values === 'function') rows = [...attachments.values()];
  else if (attachments && typeof attachments === 'object') rows = Object.values(attachments);
  return rows
    .filter((item) => item?.url)
    .map((item) => ({
      url: String(item.url),
      contentType: String(item.contentType || ''),
      name: String(item.name || 'attachment'),
      size: Number(item.size || 0),
    }));
}

/** Detect the real image format from magic bytes (declared types lie). */
function sniffImageMime(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

function isImageAttachment(item) {
  return String(item.contentType || '').startsWith('image/')
    || /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif)$/i.test(String(item.name || ''));
}

function isAudioAttachment(item) {
  return String(item.contentType || '').startsWith('audio/') || AUDIO_EXT.test(String(item.name || ''));
}

function isVideoAttachment(item) {
  return String(item.contentType || '').startsWith('video/') || VIDEO_EXT.test(String(item.name || ''));
}

/** Detect the real video format from magic bytes (declared types lie). */
function sniffVideoMime(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (bytes.length > 8 && bytes.subarray(4, 8).toString() === 'ftyp') {
    return bytes.subarray(8, 12).toString() === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  if (bytes.length > 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video/webm';
  return null;
}

/**
 * Minimal Ogg demuxer: returns the Opus packets (OpusHead/OpusTags header
 * packets excluded). Handles packets spanning pages (255-byte segments).
 */
function demuxOggOpus(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const packets = [];
  let current = [];
  let offset = 0;
  while (offset < bytes.length) {
    const headerAt = bytes.indexOf('OggS', offset);
    if (headerAt === -1) break;
    if (headerAt + 27 > bytes.length) break;
    const segmentCount = bytes[headerAt + 26];
    const segmentTableAt = headerAt + 27;
    if (segmentTableAt + segmentCount > bytes.length) break;
    let cursor = segmentTableAt + segmentCount;
    for (let i = 0; i < segmentCount; i++) {
      const size = bytes[segmentTableAt + i];
      if (cursor + size > bytes.length) { cursor = bytes.length; break; }
      current.push(bytes.subarray(cursor, cursor + size));
      cursor += size;
      if (size < 255) {
        const packet = Buffer.concat(current);
        current = [];
        const text = packet.subarray(0, 8).toString('utf8');
        if (text !== 'OpusHead' && text !== 'OpusTags') packets.push(new Uint8Array(packet));
      }
    }
    offset = cursor;
  }
  return packets;
}

/** Encode mono Float32 samples as a 16-bit PCM WAV buffer. */
function encodeWavPcm16(samples, sampleRate = 16000) {
  const dataBytes = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    buffer.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buffer;
}

function resampleLinear(samples, fromRate, toRate) {
  if (fromRate === toRate) return samples;
  const ratio = fromRate / toRate;
  const out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const at = i * ratio;
    const lo = Math.floor(at);
    const hi = Math.min(samples.length - 1, lo + 1);
    out[i] = samples[lo] + (samples[hi] - samples[lo]) * (at - lo);
  }
  return out;
}

function sttFilesReady(speechRoot) {
  const dir = path.join(speechRoot, 'models', STT_MODEL_DIR);
  return STT_MODEL_FILES.every((name) => { try { return fs.statSync(path.join(dir, name)).size > 0; } catch { return false; } });
}

function speechPython(speechRoot) {
  return process.platform === 'win32'
    ? path.join(speechRoot, 'venv', 'Scripts', 'python.exe')
    : path.join(speechRoot, 'venv', 'bin', 'python');
}

function sttWorkerPath() {
  const candidates = [
    path.join(__dirname, '..', 'native', 'ramo-nemotron-worker.py'),
    path.join(__dirname, '..', '..', 'app', 'native', 'ramo-nemotron-worker.py'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

/** Run the pet worker's --decode mode on a WAV file; resolves the transcript. */
function transcribeWavFile({ wavPath, speechRoot, spawnProcess = spawn, timeoutMs = 300000 }) {
  return new Promise((resolve, reject) => {
    if (!sttFilesReady(speechRoot)) {
      reject(new Error('The pet\'s local speech model (Nemotron Streaming EN 0.6B) is not installed on this PC, so I can\'t transcribe voice messages here.'));
      return;
    }
    const python = speechPython(speechRoot);
    if (!fs.existsSync(python)) {
      reject(new Error('The pet\'s local speech runtime is not installed on this PC, so I can\'t transcribe voice messages here.'));
      return;
    }
    const child = spawnProcess(python, ['-u', sttWorkerPath(), '--decode', wavPath, '--root', speechRoot], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONUNBUFFERED: '1' },
    });
    let out = '';
    let err = '';
    let settled = false;
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(value); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } finish(new Error('Local transcription timed out.')); }, timeoutMs);
    child.stdout?.on('data', (chunk) => { out = (out + chunk.toString()).slice(-65536); });
    child.stderr?.on('data', (chunk) => { err = (err + chunk.toString()).slice(-4000); });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      let text = '';
      for (const line of out.split(/\r?\n/)) {
        try { const packet = JSON.parse(line); if (packet.type === 'final') text = String(packet.text || ''); } catch { /* status lines etc. */ }
      }
      if (code !== 0 && !text) finish(new Error(('Local transcription failed: ' + (err || `exit ${code}`)).slice(0, 400)));
      else finish(null, text.trim());
    });
  });
}

/**
 * Create the voice transcriber: Ogg/Opus bytes -> pet STT transcript.
 * `decodeOgg` is injectable for tests; the default uses the opus-decoder
 * WASM package (dynamic import: it is ESM-only, this host is CommonJS).
 */
function createDiscordVoiceTranscriber(options = {}) {
  const speechRoot = options.speechRoot || path.join(os.homedir(), '.ramo', 'speech');
  const spawnProcess = options.spawnProcess || spawn;
  const decodeOgg = options.decodeOgg || (async (buffer) => {
    const packets = demuxOggOpus(buffer);
    if (!packets.length) throw new Error('No audio frames found in that voice message.');
    const { OpusDecoder } = await import('opus-decoder');
    const decoder = new OpusDecoder({ sampleRate: 16000 });
    await decoder.ready;
    try {
      const decoded = decoder.decodeFrames(packets);
      const channel = decoded.channelData?.[0] || new Float32Array(0);
      const rate = decoded.sampleRate || 48000;
      return resampleLinear(channel, rate, 16000);
    } finally {
      try { decoder.free(); } catch { /* already freed */ }
    }
  });
  return {
    speechRoot,
    ready: () => sttFilesReady(speechRoot) && fs.existsSync(speechPython(speechRoot)),
    async transcribe(buffer) {
      if (!sttFilesReady(speechRoot) || !fs.existsSync(speechPython(speechRoot))) {
        throw new Error('The pet\'s local speech model is not installed on this PC, so I can\'t transcribe voice messages here.');
      }
      const bytes = Buffer.from(buffer);
      let wav;
      if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WAVE') {
        wav = bytes; // already WAV: hand it to the worker as-is
      } else {
        let samples;
        try {
          samples = await decodeOgg(bytes);
        } catch (error) {
          if (/no audio frames/i.test(String(error?.message || error))) {
            throw new Error('That audio file is not Ogg/Opus (Discord voice) or WAV, so I can\'t transcribe it here. Resend it as a Discord voice message or a WAV file.');
          }
          throw error;
        }
        if (!samples?.length) throw new Error('That voice message had no readable audio.');
        wav = encodeWavPcm16(samples, 16000);
      }
      const wavPath = path.join(os.tmpdir(), `ramo-discord-voice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`);
      fs.writeFileSync(wavPath, wav);
      try {
        return await transcribeWavFile({ wavPath, speechRoot, spawnProcess });
      } finally {
        try { fs.unlinkSync(wavPath); } catch { /* temp already gone */ }
      }
    },
  };
}

/**
 * Prepare every attachment on one Discord message through the existing
 * pipeline. Returns {documents, images, voiceText, notes}:
 *  - documents: attachmentService results, content capped at 24,000 chars
 *  - images: CDN references for the host's vision path
 *  - voiceText: transcript of the first voice message ('' when none/failed)
 *  - notes: human-readable lines for anything unsupported/failed, so the
 *    reply says so instead of silently ignoring the attachment.
 */
function createDiscordAttachmentPreparer(options = {}) {
  const attachmentService = options.attachmentService;
  const transcriber = options.transcriber || null;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const maxBytes = options.maxBytes || MAX_ATTACHMENT_BYTES;

  async function download(item) {
    const tooLarge = () => new Error(`${item.name} is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB attachment limit, so I skipped it.`);
    const declared = Number(item.size || 0);
    if (declared > maxBytes) throw tooLarge();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`${item.name} download timed out`)), 60_000);
    timer.unref?.();
    try {
      const response = await fetchImpl(item.url, { signal: controller.signal });
      if (!response.ok) throw new Error(`${item.name} could not be downloaded (HTTP ${response.status}).`);
      const headerLength = Number(response.headers?.get?.('content-length') || 0);
      if (headerLength > maxBytes) throw tooLarge();
      let buffer;
      if (response.body?.getReader) {
        // Stream with a hard cap: never buffer an unbounded body first.
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* stream already closing */ }
            throw tooLarge();
          }
          chunks.push(Buffer.from(value));
        }
        buffer = Buffer.concat(chunks, total);
      } else {
        buffer = Buffer.from(await response.arrayBuffer());
      }
      if (!buffer.length) throw new Error(`${item.name} is empty.`);
      if (buffer.length > maxBytes) throw tooLarge();
      return buffer;
    } finally {
      clearTimeout(timer);
    }
  }

  async function prepare(attachments = []) {
    const documents = [];
    const images = [];
    const videos = [];
    const notes = [];
    let voiceText = '';
    for (const item of attachments) {
      try {
        if (isImageAttachment(item)) {
          images.push(item);
          continue;
        }
        if (isVideoAttachment(item)) {
          // Videos bypass MarkItDown entirely: they are forwarded to the
          // model as video parts (Basalt gate applied by the host wiring).
          if (videos.length >= VIDEO_MAX_COUNT) { notes.push(`I can only take ${VIDEO_MAX_COUNT} videos at a time, so I skipped ${item.name}.`); continue; }
          const declared = Number(item.size || 0);
          if (declared > VIDEO_MAX_BYTES) { notes.push(`"${item.name}" is larger than the 25 MB video limit, so I skipped it. Please send a shorter or smaller clip (25 MB max).`); continue; }
          videos.push({ url: item.url, contentType: String(item.contentType || '').split(';')[0], name: item.name, size: declared });
          continue;
        }
        if (isAudioAttachment(item)) {
          if (!transcriber) { notes.push(`I can't transcribe voice messages on this host yet (${item.name}).`); continue; }
          const buffer = await download(item);
          const text = await transcriber.transcribe(buffer);
          if (text) {
            if (!voiceText) voiceText = text;
            else voiceText += `\n${text}`;
          } else {
            notes.push('I couldn\'t make out any words in that voice message — please resend it, or type your message.');
          }
          continue;
        }
        if (!attachmentService) { notes.push(`I can't read attachments on this host yet (${item.name}).`); continue; }
        const buffer = await download(item);
        const prepared = await attachmentService.prepare({
          name: item.name,
          mimeType: item.contentType || '',
          data: buffer.toString('base64'),
        });
        const originalCharacters = Number(prepared.originalCharacters || prepared.content?.length || 0);
        const content = String(prepared.content || '').slice(0, DOCUMENT_CHAR_CAP);
        documents.push({
          ...prepared,
          content,
          originalCharacters,
          truncated: originalCharacters > DOCUMENT_CHAR_CAP,
        });
      } catch (error) {
        notes.push(`${item.name}: ${String(error?.message || error).split('\n')[0].slice(0, 300)}`);
      }
    }
    return { documents, images, videos, voiceText: voiceText.slice(0, DOCUMENT_CHAR_CAP), notes };
  }

  return { prepare };
}

/**
 * Extract explicit ATTACH directives from a model reply: lines of the form
 * `ATTACH: C:\path\to\file` are removed from the delivered text and the
 * paths returned for attachment. Fallback: absolute Windows paths mentioned
 * in the reply that exist under an allowed root and were modified during
 * this turn are attached too (the model often just mentions the path).
 */
function extractAttachDirectives(text) {
  const paths = [];
  const cleaned = String(text || '').split(/\r?\n/).filter((line) => {
    const m = /^\s*ATTACH:\s*(.+?)\s*$/.exec(line);
    if (!m) return true;
    paths.push(m[1].replace(/^`|`$/g, ''));
    return false;
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text: cleaned, paths };
}

function absolutePathsInText(text) {
  const matches = String(text || '').match(/[A-Za-z]:\\[^\s`'")\]]+/g) || [];
  return [...new Set(matches.map((p) => p.replace(/[.,;:]+$/, '')))];
}

function isPathInside(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep);
}

/**
 * Resolve attachment paths under the allowed roots to Discord file payloads.
 * Returns {attachments:[{name,attachment}], notes:[]}; anything outside the
 * roots, missing, or over the size cap is reported in notes, never attached.
 */
function resolveDiscordAttachments(candidates, roots, { maxBytes = 25 * 1024 * 1024, modifiedAfterMs = 0 } = {}) {
  const attachments = [];
  const notes = [];
  const seen = new Set();
  const allowedRoots = (roots || []).filter(Boolean).map((r) => path.resolve(r));
  // Confinement is checked on REAL paths: a symlink/junction inside an
  // allowed root pointing outside must not pass (comparison is
  // case-insensitive on Windows, where paths are too).
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const realInsideRoots = (target) => {
    let realTarget;
    try { realTarget = fs.realpathSync(target); } catch { return null; }
    for (const root of allowedRoots) {
      let realRoot = root;
      try { realRoot = fs.realpathSync(root); } catch { /* lexical root still applies below */ }
      const foldedRoot = fold(realRoot);
      if (fold(realTarget) === foldedRoot || fold(realTarget).startsWith(foldedRoot + path.sep)) return realTarget;
    }
    return null;
  };
  for (const candidate of candidates || []) {
    const target = path.resolve(String(candidate || ''));
    if (seen.has(target)) continue;
    seen.add(target);
    const name = path.basename(target);
    if (!allowedRoots.some((root) => isPathInside(root, target))) {
      notes.push(`I didn't attach "${name}" because it is outside this conversation's folder.`);
      continue;
    }
    const realTarget = realInsideRoots(target);
    if (realTarget === null) {
      // Missing file, or a link escaping every root after resolution.
      let missing = true;
      try { fs.statSync(target); missing = false; } catch { /* not found */ }
      notes.push(missing
        ? `I couldn't attach "${name}" because the file was not found.`
        : `I didn't attach "${name}" because it is outside this conversation's folder.`);
      continue;
    }
    let fd;
    try { fd = fs.openSync(realTarget, 'r'); } catch { notes.push(`I couldn't attach "${name}" because the file was not found.`); continue; }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) continue;
      if (modifiedAfterMs && stat.mtimeMs < modifiedAfterMs) continue;
      if (stat.size > maxBytes) { notes.push(`"${name}" is larger than Discord's attachment limit, so I couldn't attach it.`); continue; }
      const buffer = Buffer.alloc(stat.size);
      let readTotal = 0;
      while (readTotal < stat.size) {
        const n = fs.readSync(fd, buffer, readTotal, stat.size - readTotal, readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      attachments.push({ name, attachment: buffer.subarray(0, readTotal) });
    } finally {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
    if (attachments.length >= 3) break;
  }
  return { attachments, notes };
}

const normalizeTurnText = (value) => String(value || '').replace(/\s+/g, ' ').trim();

/**
 * Plan how to sync Ramo's kernel history to the visible Discord history.
 * kernelTurns: [{entryId, text, replyText}] (actual user text, cleaned).
 * discordTurns: [{id, text, replyText, hasImage, hasAudio, hasDoc}].
 * Returns ops: keep / keep-virtual / delete-kernel / edit-kernel /
 * skip-discord / prompt-discord (trailing Discord-only turns).
 */
function planReconciliation(kernelTurns, discordTurns, botReplyTexts = []) {
  const ops = [];
  // Reply identity must be UNIQUE on both sides and non-generic: a shared
  // prefix like an error notice must never align two different turns.
  const replyPrefix = (value) => normalizeTurnText(value).slice(0, 80);
  const countPrefixes = (list) => {
    const counts = new Map();
    for (const turn of list || []) {
      const p = replyPrefix(turn?.replyText);
      if (p) counts.set(p, (counts.get(p) || 0) + 1);
    }
    return counts;
  };
  const kernelReplyCounts = countPrefixes(kernelTurns);
  const discordReplyCounts = countPrefixes(discordTurns);
  const GENERIC_REPLY_PREFIXES = [
    'ramo hit an error',
    'that reply failed',
    'full answer attached',
    '…(full answer attached',
    '(ramo replied with no text)',
    "i couldn't switch",
    'i could not switch',
  ];
  const replyAgree = (a, b) => {
    if (!a.replyText || !b.replyText) return false;
    const p = replyPrefix(a.replyText);
    if (!p || p !== replyPrefix(b.replyText)) return false;
    if (GENERIC_REPLY_PREFIXES.some((g) => p.toLowerCase().startsWith(g))) return false;
    return kernelReplyCounts.get(p) === 1 && discordReplyCounts.get(p) === 1;
  };
  const userTextMatch = (a, b) => {
    const at = normalizeTurnText(a.text);
    const bt = normalizeTurnText(b.text);
    if (at && at === bt) return true;
    // Attachment turns carry placeholder user text on the kernel side;
    // identity then rests on the (unique) reply agreement, or on both
    // sides having no reply recorded yet.
    if (b.hasAudio && at.startsWith('(Voice message')) return replyAgree(a, b) || (!a.replyText && !b.replyText);
    if (b.hasImage || b.hasDoc || b.hasAudio) {
      if (!at || at === 'Describe the attached image.' || at === 'Read the attached file.') {
        return replyAgree(a, b) || (!a.replyText && !b.replyText);
      }
    }
    return replyAgree(a, b);
  };
  const isAttachmentOnlyMatch = (a, b) => {
    const at = normalizeTurnText(a.text);
    return Boolean((b.hasImage || b.hasDoc || b.hasAudio) && (!at || at === 'Describe the attached image.' || at === 'Read the attached file.' || at.startsWith('(Voice message')));
  };
  const replyPresent = (a) => Boolean(a.replyText) && botReplyTexts.some((t) => String(t).slice(0, 80) === String(a.replyText).slice(0, 80));
  let i = 0;
  let j = 0;
  while (i < kernelTurns.length || j < discordTurns.length) {
    if (i >= kernelTurns.length) {
      // Trailing Discord-only turn: answer it only if Ramo never replied
      // in Discord (replyText empty); otherwise it was already handled.
      ops.push(discordTurns[j].replyText ? { type: 'skip-discord', discordIndex: j } : { type: 'prompt-discord', discordIndex: j });
      j++; continue;
    }
    if (j >= discordTurns.length) {
      // No Discord user messages left: a kernel turn whose reply is still
      // visible (e.g. a /ask interaction) is virtual, not deleted.
      if (replyPresent(kernelTurns[i])) { ops.push({ type: 'keep-virtual', kernelIndex: i }); i++; continue; }
      ops.push({ type: 'delete-kernel', kernelIndex: i }); i++; continue;
    }
    const a = kernelTurns[i];
    const b = discordTurns[j];
    // Turns that originated in another frontend (web/desktop) sharing this
    // session are never reconciled against Discord — leave them untouched.
    if (a.discordOrigin === false) { ops.push({ type: 'keep-virtual', kernelIndex: i }); i++; continue; }
    if (userTextMatch(a, b)) {
      const edited = normalizeTurnText(a.text) !== normalizeTurnText(b.text) && !isAttachmentOnlyMatch(a, b);
      ops.push(edited ? { type: 'edit-kernel', kernelIndex: i, discordIndex: j } : { type: 'keep', kernelIndex: i, discordIndex: j });
      i++; j++; continue;
    }
    if (i + 1 < kernelTurns.length && userTextMatch(kernelTurns[i + 1], b)) { ops.push({ type: 'delete-kernel', kernelIndex: i }); i++; continue; }
    if (j + 1 < discordTurns.length && userTextMatch(a, discordTurns[j + 1])) { ops.push({ type: 'skip-discord', discordIndex: j }); j++; continue; }
    if (replyPresent(a)) { ops.push({ type: 'keep-virtual', kernelIndex: i }); i++; continue; }
    // No positive evidence this pair is the same turn (strongest edit signal
    // is a matching reply above): stay conservative and leave both sides
    // alone this cycle rather than guessing an edit and re-sending replies.
    ops.push({ type: 'keep-virtual', kernelIndex: i }); i++;
  }
  return ops;
}

module.exports = {
  DOCUMENT_CHAR_CAP,
  MAX_ATTACHMENT_BYTES,
  allAttachmentsOf,
  sniffImageMime,
  sniffVideoMime,
  isImageAttachment,
  isVideoAttachment,
  isAudioAttachment,
  VIDEO_MAX_BYTES,
  VIDEO_MAX_COUNT,
  demuxOggOpus,
  encodeWavPcm16,
  resampleLinear,
  sttFilesReady,
  createDiscordVoiceTranscriber,
  transcribeWavFile,
  createDiscordAttachmentPreparer,
  extractAttachDirectives,
  absolutePathsInText,
  isPathInside,
  resolveDiscordAttachments,
  planReconciliation,
};
