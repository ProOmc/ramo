import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { transform } from 'esbuild';

const source = await readFile(new URL('../src/ui/lib/attachment-batch.ts', import.meta.url), 'utf8');
const { code } = await transform(source, { loader: 'ts', format: 'esm' });
const { attachmentBatch } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
const file = (name, type = '') => ({ name, type });

test('mixed or unsupported attachment batches are classified before any file is read', () => {
  assert.equal(attachmentBatch([file('notes.txt'), file('photo.png')]), 'mixed');
  assert.equal(attachmentBatch([file('capture.mp4'), file('notes.txt')]), 'mixed');
  assert.equal(attachmentBatch([file('notes.txt'), file('unknown.bin')]), 'unsupported');
  assert.equal(attachmentBatch([file('a.png'), file('b.jpg')]), 'images');
  assert.equal(attachmentBatch([file('a.mov'), file('b.webm')]), 'videos');
});
test('SVG is always a single text-document classification', () => {
  assert.equal(attachmentBatch([file('drawing.svg', 'image/svg+xml')]), 'text');
  assert.equal(attachmentBatch([file('drawing.SVG', 'application/octet-stream')]), 'text');
  assert.equal(attachmentBatch([file('drawing.svg', 'image/svg+xml'), file('photo.png')]), 'mixed');
  assert.equal(attachmentBatch([file('drawing.svg', 'image/svg+xml'), file('notes.txt')]), 'text');
});
