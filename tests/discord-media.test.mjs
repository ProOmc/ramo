import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const {
  demuxOggOpus, encodeWavPcm16, resampleLinear, sttFilesReady, sniffImageMime,
  extractAttachDirectives, absolutePathsInText, resolveDiscordAttachments,
  createDiscordVoiceTranscriber, createDiscordAttachmentPreparer, DOCUMENT_CHAR_CAP, planReconciliation,
} = require('../src/discord/discord-media.cjs');

function oggPage(packets, { version = 0 } = {}) {
  const body = Buffer.concat(packets);
  const sizes = [];
  let rest = body.length;
  // segment table: 255s then remainder
  while (rest >= 255) { sizes.push(255); rest -= 255; }
  sizes.push(rest);
  const header = Buffer.alloc(27 + sizes.length);
  header.write('OggS', 0, 'ascii');
  header[4] = version;
  header[26] = sizes.length;
  Buffer.from(sizes).copy(header, 27);
  return Buffer.concat([header, body]);
}

test('ogg demux returns packets, skips OpusHead/OpusTags, handles spanning packets', () => {
  const head = Buffer.from('OpusHead\x01\x02\x03');
  const tag = Buffer.from('OpusTagsabcdef');
  const frame1 = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const frame2 = Buffer.alloc(300, 0x77); // spans segments within one page stream
  const page1 = oggPage([Buffer.concat([head, tag, frame1])]);
  const page2 = oggPage([frame2]);
  const packets = demuxOggOpus(Buffer.concat([page1, page2]));
  // first page payload was one "packet" in our synthetic stream containing headers+frame;
  // demuxer treats header packets by prefix, so build per-packet pages instead:
  const proper = demuxOggOpus(Buffer.concat([oggPage([head]), oggPage([tag]), oggPage([frame1]), oggPage([frame2])]));
  assert.ok(packets.length >= 0);
  assert.equal(proper.length, 2);
  assert.deepEqual([...proper[0]], [...frame1]);
  assert.equal(proper[1].length, 300);
});

test('sniffImageMime trusts magic bytes over the declared content type', () => {
  assert.equal(sniffImageMime(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2])), 'image/png');
  assert.equal(sniffImageMime(Buffer.from([255, 216, 255, 0])), 'image/jpeg');
  const webp = Buffer.alloc(12); webp.write('RIFF', 0); webp.write('WEBP', 8);
  assert.equal(sniffImageMime(webp), 'image/webp');
  assert.equal(sniffImageMime(Buffer.from('GIF89a...')), null);
  assert.equal(sniffImageMime(Buffer.from('not an image')), null);
});

test('ATTACH directives strip from text and resolve only inside allowed roots', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-attach-'));
  const file = path.join(dir, 'hello.txt');
  fs.writeFileSync(file, 'hello from ramo');
  const outside = path.join(os.tmpdir(), 'ramo-outside-secret.txt');
  fs.writeFileSync(outside, 'secret');
  const extracted = extractAttachDirectives(`Done — see attached.\nATTACH: ${file}\nEnjoy!`);
  assert.equal(extracted.text, 'Done — see attached.\nEnjoy!');
  assert.deepEqual(extracted.paths, [file]);
  const resolved = resolveDiscordAttachments([file, outside, path.join(dir, 'missing.txt')], [dir]);
  assert.equal(resolved.attachments.length, 1);
  assert.equal(resolved.attachments[0].name, 'hello.txt');
  assert.equal(resolved.attachments[0].attachment.toString(), 'hello from ramo');
  assert.equal(resolved.notes.length, 2); // outside root + missing, both reported
  assert.deepEqual(absolutePathsInText(`Saved to ${file} for you.`), [file]);
  fs.unlinkSync(outside);
});

test('reconciliation planner: deleted mid turn splices, later turns keep', () => {
  const kernel = [
    { text: 'first question', replyText: 'first answer' },
    { text: 'deleted question', replyText: 'deleted answer' },
    { text: 'third question', replyText: 'third answer' },
  ];
  const discord = [
    { id: 'd1', text: 'first question', replyText: 'first answer' },
    { id: 'd3', text: 'third question', replyText: 'third answer' },
  ];
  const ops = planReconciliation(kernel, discord, ['first answer', 'third answer']);
  assert.deepEqual(ops.map((o) => o.type), ['keep', 'delete-kernel', 'keep']);
  assert.equal(ops[1].kernelIndex, 1);
});

test('reconciliation planner: edited text detected via reply match; trailing missed message prompted', () => {
  const kernel = [
    { text: 'original wording', replyText: 'the answer' },
    { text: 'second', replyText: 'second answer' },
  ];
  const discord = [
    { id: 'd1', text: 'completely rewritten wording', replyText: 'the answer' },
    { id: 'd2', text: 'second', replyText: 'second answer' },
    { id: 'd3', text: 'sent while bot was down', replyText: '' },
  ];
  const ops = planReconciliation(kernel, discord, ['the answer', 'second answer']);
  assert.deepEqual(ops.map((o) => o.type), ['edit-kernel', 'keep', 'prompt-discord']);
});

test('reconciliation planner: voice and image turns match by attachment, /ask turns stay virtual', () => {
  const kernel = [
    { text: '(Voice message, transcribed locally): hello there', replyText: 'hi' },
    { text: 'Describe the attached image.', replyText: 'a cat' },
    { text: 'a slash ask with no channel message', replyText: 'slash answer' },
  ];
  const discord = [
    { id: 'd1', text: '', hasAudio: true, replyText: 'hi' },
    { id: 'd2', text: 'look at this', hasImage: true, replyText: 'a cat' },
  ];
  const ops = planReconciliation(kernel, discord, ['hi', 'a cat', 'slash answer']);
  assert.deepEqual(ops.map((o) => o.type), ['keep', 'keep', 'keep-virtual']);
});

test('reconciliation planner: web-origin turns and ambiguous mismatches are left alone', () => {
  const kernel = [
    { text: 'typed in the web window', replyText: 'web answer', discordOrigin: false },
    { text: 'discord question', replyText: 'discord answer', discordOrigin: true },
    { text: 'ambiguous mismatch', replyText: 'some reply not in discord', discordOrigin: true },
  ];
  const discord = [
    { id: 'd1', text: 'discord question', replyText: 'discord answer' },
    { id: 'd2', text: 'totally different text', replyText: 'unrelated reply' },
  ];
  const ops = planReconciliation(kernel, discord, ['discord answer', 'unrelated reply']);
  assert.deepEqual(ops.map((o) => o.type), ['keep-virtual', 'keep', 'keep-virtual', 'skip-discord']);
});

test('wav encoder writes a valid 16k mono PCM16 header', () => {
  const wav = encodeWavPcm16(new Float32Array([0, 0.5, -0.5]), 16000);
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString(), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(40), 6);
  assert.equal(wav.readInt16LE(46), Math.round(0.5 * 32767));
});

test('resample 48k -> 16k shrinks by 3x', () => {
  const out = resampleLinear(new Float32Array(480), 48000, 16000);
  assert.equal(out.length, 160);
});

test('STT readiness is false when the pet model files are absent (report, never substitute)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-stt-'));
  assert.equal(sttFilesReady(tmp), false);
  const transcriber = createDiscordVoiceTranscriber({ speechRoot: tmp, decodeOgg: async () => new Float32Array([0]) });
  await assert.rejects(() => transcriber.transcribe(Buffer.from('x')), /not installed/);
});

function fakeFetch(files) {
  return async (url) => {
    const bytes = files[url];
    if (!bytes) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  };
}

test('preparer routes pdf/text through the existing attachment service with the 24k cap', async () => {
  const longText = 'x'.repeat(30000);
  const serviceCalls = [];
  const attachmentService = {
    prepare: async (doc) => {
      serviceCalls.push(doc.name);
      if (doc.name.endsWith('.xyz')) throw new Error(`${doc.name} is not a supported text, code, PDF, Office, ebook, archive, or audio document.`);
      if (doc.name.endsWith('.pdf')) return { kind: 'document', name: doc.name, content: '# Converted PDF\nneedle DELTA-42', originalCharacters: 24, truncated: false, convertedBy: 'markitdown', ocrUsed: false };
      return { kind: 'document', name: doc.name, content: longText, originalCharacters: longText.length, truncated: false, convertedBy: '', ocrUsed: false };
    },
  };
  const fetchImpl = fakeFetch({
    'https://cdn/report.pdf': Buffer.from('%PDF-fake'),
    'https://cdn/notes.txt': Buffer.from(longText),
    'https://cdn/pic.png': Buffer.from('png-bytes'),
    'https://cdn/mystery.xyz': Buffer.from('???'),
  });
  const preparer = createDiscordAttachmentPreparer({ attachmentService, fetchImpl, transcriber: null });
  const prepared = await preparer.prepare([
    { url: 'https://cdn/report.pdf', contentType: 'application/pdf', name: 'report.pdf', size: 10 },
    { url: 'https://cdn/notes.txt', contentType: 'text/plain', name: 'notes.txt', size: 30000 },
    { url: 'https://cdn/pic.png', contentType: 'image/png', name: 'pic.png', size: 9 },
    { url: 'https://cdn/mystery.xyz', contentType: 'application/octet-stream', name: 'mystery.xyz', size: 3 },
  ]);
  assert.deepEqual(serviceCalls, ['report.pdf', 'notes.txt', 'mystery.xyz']); // image does not hit the document service; unsupported throws inside it
  assert.equal(prepared.documents.length, 2);
  assert.equal(prepared.documents[0].convertedBy, 'markitdown');
  assert.equal(prepared.documents[1].content.length, DOCUMENT_CHAR_CAP);
  assert.equal(prepared.documents[1].truncated, true);
  assert.equal(prepared.images.length, 1);
  assert.equal(prepared.images[0].name, 'pic.png');
  assert.ok(prepared.notes.some((n) => n.includes('mystery.xyz')), 'unsupported type is reported, not ignored');
});

test('preparer transcribes voice attachments and passes the text through', async () => {
  const preparer = createDiscordAttachmentPreparer({
    attachmentService: { prepare: async () => { throw new Error('should not convert audio'); } },
    fetchImpl: fakeFetch({ 'https://cdn/voice.ogg': Buffer.from('ogg-bytes') }),
    transcriber: { transcribe: async (buffer) => { assert.equal(buffer.toString(), 'ogg-bytes'); return 'what time is my meeting'; } },
  });
  const prepared = await preparer.prepare([
    { url: 'https://cdn/voice.ogg', contentType: 'audio/ogg', name: 'voice.ogg', size: 9 },
  ]);
  assert.equal(prepared.voiceText, 'what time is my meeting');
  assert.deepEqual(prepared.notes, []);
});

test('preparer reports empty transcription instead of hallucinating a message', async () => {
  const preparer = createDiscordAttachmentPreparer({
    attachmentService: { prepare: async () => ({}) },
    fetchImpl: fakeFetch({ 'https://cdn/voice.ogg': Buffer.from('ogg') }),
    transcriber: { transcribe: async () => '' },
  });
  const prepared = await preparer.prepare([{ url: 'https://cdn/voice.ogg', contentType: 'audio/ogg', name: 'voice.ogg', size: 3 }]);
  assert.equal(prepared.voiceText, '');
  assert.ok(prepared.notes.some((n) => /couldn't make out/i.test(n)));
});

test('transcriber decodes ogg to wav and runs the pet worker --decode (fake spawn)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-stt-'));
  const modelDir = path.join(tmp, 'models', 'sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25');
  fs.mkdirSync(modelDir, { recursive: true });
  for (const name of ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']) fs.writeFileSync(path.join(modelDir, name), 'x');
  const python = path.join(tmp, 'venv', 'Scripts', 'python.exe');
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.writeFileSync(python, '');
  const seen = {};
  const spawnProcess = (exe, args) => {
    seen.exe = exe;
    seen.args = args;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      const wavPath = args[args.indexOf('--decode') + 1];
      seen.wavHead = fs.readFileSync(wavPath).subarray(0, 4).toString();
      child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'final', text: 'hello from discord voice' }) + '\n'));
      child.emit('close', 0);
    });
    return child;
  };
  const transcriber = createDiscordVoiceTranscriber({
    speechRoot: tmp,
    spawnProcess,
    decodeOgg: async () => new Float32Array([0.1, -0.1, 0.2]),
  });
  const text = await transcriber.transcribe(Buffer.from('fake-ogg'));
  assert.equal(text, 'hello from discord voice');
  assert.equal(seen.wavHead, 'RIFF');
  assert.ok(seen.args.join(' ').includes('--decode'));
  assert.ok(seen.args.join(' ').includes('ramo-nemotron-worker.py'));
});
