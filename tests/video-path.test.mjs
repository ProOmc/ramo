/**
 * Video attachments: acceptance, validation, Basalt-Qwen4 gating, and
 * forwarding as a `video_url` wire part. Video bypasses MarkItDown.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { validateVideos, isBasaltQwen4Profile, VIDEO_MAX_BYTES } = require('../src/runtime/vision.cjs');
const { createDiscordAttachmentPreparer, sniffVideoMime } = require('../src/discord/discord-media.cjs');
const { toWireMessages } = require('../build/kernel-wire.js');
const { WorkService } = require('../app/work/service.cjs');

const mp4Bytes = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(128, 7)]);
const webmBytes = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(128, 9)]);
const mp4Video = { data: mp4Bytes.toString('base64'), mimeType: 'video/mp4', name: 'clip.mp4' };

test('validateVideos accepts MP4/WEBM magic and rejects bad magic, oversize, and excess count', () => {
  const [accepted] = validateVideos([mp4Video]);
  assert.equal(accepted.type, 'video');
  assert.equal(accepted.mimeType, 'video/mp4');
  const [webm] = validateVideos([{ data: webmBytes.toString('base64'), mimeType: 'video/webm', name: 'clip.webm' }]);
  assert.equal(webm.mimeType, 'video/webm');
  assert.throws(() => validateVideos([{ data: Buffer.from('not a video at all').toString('base64'), mimeType: 'video/mp4', name: 'x.mp4' }]), /does not match/);
  assert.throws(() => validateVideos([{ ...mp4Video, mimeType: 'video/avi' }]), /MP4, MOV or WebM/);
  const big = Buffer.alloc(VIDEO_MAX_BYTES + 1, 3);
  big.write('ftyp', 4, 'ascii');
  assert.throws(() => validateVideos([{ data: big.toString('base64'), mimeType: 'video/mp4', name: 'big.mp4' }]), /25 MB video limit/);
  assert.throws(() => validateVideos([mp4Video, mp4Video, mp4Video]), /at most two videos/);
  assert.equal(validateVideos(undefined), undefined);
});

test('isBasaltQwen4Profile gates on the Basalt engine ids only', () => {
  assert.equal(isBasaltQwen4Profile({ id: 'qwen4-basalt' }), true);
  assert.equal(isBasaltQwen4Profile({ id: 'qwen4basalt' }), true);
  assert.equal(isBasaltQwen4Profile({ id: 'qwen4-35b-a3b', label: 'Qwen 4 35B (Basalt)' }), true);
  assert.equal(isBasaltQwen4Profile({ id: 'qwen4-35b-a3b', label: 'Qwen 4 35B' }), false);
  assert.equal(isBasaltQwen4Profile({ id: 'inkling-unbound-v3-polystrata' }), false);
  assert.equal(isBasaltQwen4Profile(undefined), false);
});

test('wire conversion emits a video_url data-URL part', () => {
  const messages = [
    { role: 'system', content: 'sys', timestamp: 0 },
    { role: 'user', timestamp: 0, content: [
      { type: 'text', text: 'Describe this video' },
      { type: 'video', data: mp4Bytes.toString('base64'), mimeType: 'video/mp4', name: 'clip.mp4' },
    ] },
  ];
  const wire = toWireMessages(messages, 131072);
  const userMsg = wire.find((m) => m.role === 'user');
  const part = (userMsg.content || []).find((c) => c.type === 'video_url');
  assert.ok(part, 'video_url part present');
  assert.ok(part.video_url.url.startsWith('data:video/mp4;base64,'));
  assert.equal(Buffer.from(part.video_url.url.split(',')[1], 'base64').equals(mp4Bytes), true);
});

test('discord preparer accepts videos as refs and plainly skips oversize ones', async () => {
  assert.equal(sniffVideoMime(mp4Bytes), 'video/mp4');
  assert.equal(sniffVideoMime(webmBytes), 'video/webm');
  assert.equal(sniffVideoMime(Buffer.from('nope')), null);
  const preparer = createDiscordAttachmentPreparer({
    attachmentService: { prepare: async () => { throw new Error('video must bypass the document converter'); } },
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => mp4Bytes.buffer.slice(mp4Bytes.byteOffset, mp4Bytes.byteOffset + mp4Bytes.byteLength) }),
  });
  const prepared = await preparer.prepare([
    { url: 'https://cdn.example/clip.mp4', name: 'clip.mp4', contentType: 'video/mp4', size: 1000 },
    { url: 'https://cdn.example/huge.mp4', name: 'huge.mp4', contentType: 'video/mp4', size: 30 * 1024 * 1024 },
  ]);
  assert.equal(prepared.videos.length, 1);
  assert.equal(prepared.videos[0].name, 'clip.mp4');
  assert.ok(prepared.notes.some((n) => n.includes('25 MB video limit') && n.includes('huge.mp4')));
  assert.equal(prepared.documents.length, 0);
});

async function workerFixture(t, models, onChat) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-video-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const service = new WorkService({ appDir: path.resolve('app'), dataDir: path.join(tmp, 'data'), models: async () => models, chat: onChat, hostTool: async () => ({ ok: true }) });
  t.after(async () => { await service.close(); });
  service.on('event', (event) => {
    if (event.type === 'ui_request') void service.request('uiResponse', { id: event.id, value: true });
  });
  return { service, cwd };
}

const answerChunk = (onChunk, text) => onChunk({ choices: [{ delta: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 } });

test('worker forwards videos to Basalt Qwen4 as video_url parts', async (t) => {
  const bodies = [];
  const basalt = { id: 'qwen4-basalt', model: 'Qwen4-35B-A3B-NVFP4.basalt', label: 'Qwen 4 35B (Basalt)', context: 131072, vision: true };
  const { service, cwd } = await workerFixture(t, [basalt], async (_m, body, { onChunk }) => { bodies.push(body); answerChunk(onChunk, 'I see a clip.'); });
  await service.request('open', { cwd, trusted: true, permission: 'full', mode: 'assistant', model: 'qwen4-basalt', key: 'main' });
  const state = await service.request('prompt', { text: 'Describe the attached video.', videos: [mp4Video], model: 'qwen4-basalt' });
  const last = state.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.equal(last?.stopReason, 'stop');
  const userMsg = bodies.at(-1).messages.find((m) => m.role === 'user');
  const part = (userMsg.content || []).find((c) => c.type === 'video_url');
  assert.ok(part, 'model request carried a video_url part');
  assert.ok(String(part.video_url.url).startsWith('data:video/mp4;base64,'));
});

test('worker refuses videos on non-Basalt models with a plain switch instruction', async (t) => {
  const unbound = { id: 'inkling-unbound-v3-polystrata', model: 'inkling-unbound-v3', label: 'Inkling 2 Mini Unbound', context: 131072, vision: true };
  const { service, cwd } = await workerFixture(t, [unbound], async (_m, _b, { onChunk }) => answerChunk(onChunk, 'should not run'));
  await service.request('open', { cwd, trusted: true, permission: 'full', mode: 'assistant', model: 'inkling-unbound-v3-polystrata', key: 'main' });
  await assert.rejects(
    () => service.request('prompt', { text: 'Describe the attached video.', videos: [mp4Video], model: 'inkling-unbound-v3-polystrata' }),
    /Video needs Qwen 4 35B \(Basalt\)/,
  );
});
