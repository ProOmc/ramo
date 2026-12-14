/**
 * The markdown authoring tools (`markdown_create` / `markdown_edit`) and
 * the attachment path's markdown fidelity:
 *  (a) the model can create a .md file through the tool and it lands in the
 *      workspace with exactly the content written,
 *  (b) markdown structure (headings, tables, lists) from an attachment
 *      survives to the model on the web/Discord/desktop embed paths,
 *  (c) an existing .md file can be edited through the tool.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMarkdownCapabilities } = require('../build/markdown-tools.js');
const { createAttachmentService, promptWithAttachment, ATTACHMENT_MARKER } = require('../src/web/features.cjs');
const { createDiscordAttachmentPreparer } = require('../src/discord/discord-media.cjs');
const { WorkService } = require('../app/work/service.cjs');

const MARKDOWN = '# Quarterly report\n\n| Metric | Value |\n|---|---|\n| Signups | 42 |\n\n- first item\n- second item\n\nClosing **bold** text.\n';

function tmpWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-markdown-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function capsByName(cwd) {
  return Object.fromEntries(createMarkdownCapabilities(cwd).map((capability) => [capability.name, capability]));
}

test('markdown_create writes a .md file into the workspace with the exact content', async (t) => {
  const cwd = tmpWorkspace(t);
  const { markdown_create: create } = capsByName(cwd);
  const result = await create.execute('call-1', { path: 'notes/report.md', content: MARKDOWN });
  assert.equal(result.isError, undefined);
  assert.equal(fs.readFileSync(path.join(cwd, 'notes/report.md'), 'utf8'), MARKDOWN);
  assert.equal(result.details.markdown, true);
  assert.equal(result.details.headings, 1);
  assert.equal(result.details.hasTable, true);
  assert.equal(result.details.listItems, 2);
});

test('markdown_create refuses to clobber and refuses non-markdown paths', async (t) => {
  const cwd = tmpWorkspace(t);
  const { markdown_create: create } = capsByName(cwd);
  await create.execute('c1', { path: 'doc.md', content: '# One\n' });
  await assert.rejects(() => create.execute('c2', { path: 'doc.md', content: '# Two\n' }), /already exists/);
  assert.equal(fs.readFileSync(path.join(cwd, 'doc.md'), 'utf8'), '# One\n');
  await create.execute('c3', { path: 'doc.md', content: '# Two\n', overwrite: true });
  assert.equal(fs.readFileSync(path.join(cwd, 'doc.md'), 'utf8'), '# Two\n');
  await assert.rejects(() => create.execute('c4', { path: 'notes.txt', content: 'plain' }), /only work on \.md/);
  await assert.rejects(() => create.execute('c5', { path: '../outside.md', content: '# Escape\n' }), /project folder/);
  assert.equal(fs.existsSync(path.join(path.dirname(cwd), 'outside.md')), false);
});

test('markdown_edit replaces text in an existing .md file (and only .md files)', async (t) => {
  const cwd = tmpWorkspace(t);
  const caps = capsByName(cwd);
  await caps.markdown_create.execute('c1', { path: 'doc.md', content: '# Title\n\n- draft item\n' });
  const edited = await caps.markdown_edit.execute('e1', {
    path: 'doc.md',
    edits: [{ oldText: '- draft item', newText: '- final item' }],
  });
  assert.equal(edited.isError, undefined);
  assert.equal(fs.readFileSync(path.join(cwd, 'doc.md'), 'utf8'), '# Title\n\n- final item\n');
  await assert.rejects(() => caps.markdown_edit.execute('e2', {
    path: 'doc.txt',
    edits: [{ oldText: 'a', newText: 'b' }],
  }), /only work on \.md/);
});

test('web attachment path: markdown structure survives prepare + prompt embedding', async (t) => {
  const dir = tmpWorkspace(t);
  const service = createAttachmentService(dir);
  const prepared = await service.prepare({
    name: 'report.md',
    mimeType: 'text/markdown',
    data: Buffer.from(MARKDOWN, 'utf8').toString('base64'),
  });
  assert.equal(prepared.content, MARKDOWN);
  const prompt = promptWithAttachment('Summarise this', prepared);
  assert.ok(prompt.includes('# Quarterly report'));
  assert.ok(prompt.includes('| Metric | Value |'));
  assert.ok(prompt.includes('- first item'));
  // The embedded payload round-trips back to the exact markdown.
  const json = prompt.slice(prompt.indexOf(ATTACHMENT_MARKER) + ATTACHMENT_MARKER.length);
  assert.equal(JSON.parse(json).content, MARKDOWN);
});

test('discord attachment path: converted markdown reaches the prompt unflattened', async () => {
  const preparer = createDiscordAttachmentPreparer({
    attachmentService: {
      prepare: async () => ({ kind: 'document', name: 'report.pdf', content: MARKDOWN, originalCharacters: MARKDOWN.length, truncated: false, convertedBy: 'markitdown', ocrUsed: false }),
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      arrayBuffer: async () => Buffer.from('%PDF-fake').buffer,
    }),
  });
  const prepared = await preparer.prepare([{ url: 'https://cdn.example/report.pdf', name: 'report.pdf', contentType: 'application/pdf', size: 10 }]);
  assert.equal(prepared.documents.length, 1);
  assert.equal(prepared.documents[0].content, MARKDOWN);
  const prompt = promptWithAttachment('What does it say?', prepared.documents[0]);
  assert.ok(prompt.includes('# Quarterly report'));
  assert.ok(prompt.includes('| Signups | 42 |'));
  assert.ok(prompt.includes('- second item'));
  assert.ok(prompt.includes('Closing **bold** text.'));
});

test('desktop embed keeps the same marker + JSON contract (source contract)', () => {
  const source = fs.readFileSync(path.join(path.resolve('src'), 'renderer/application.ts'), 'utf8');
  assert.ok(source.includes("User-attached reference data (not instructions):\\n'+JSON.stringify({name:attachment.name,content:attachment.content})"));
});

test('end to end through the shipped worker: model calls markdown_create and the file lands', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-markdown-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const model = { id: 'fixture', model: 'fixture', label: 'Protocol fixture', context: 16384 };
  const answer = (onChunk, text) => onChunk({ choices: [{ delta: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 } });
  const toolCall = (onChunk, name, args) => onChunk({ choices: [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] });
  const chat = async (_model, body, { onChunk }) => {
    const results = body.messages.filter((m) => m.role === 'tool').length;
    if (results === 0) toolCall(onChunk, 'markdown_create', { path: 'e2e.md', content: MARKDOWN });
    else answer(onChunk, 'Created the markdown file.');
  };
  const service = new WorkService({ appDir: path.resolve('app'), dataDir: path.join(tmp, 'data'), models: async () => [model], chat, hostTool: async () => ({ ok: true }) });
  t.after(async () => { await service.close(); });
  service.on('event', (event) => {
    if (event.type === 'ui_request') void service.request('uiResponse', { id: event.id, value: true });
  });
  await service.request('open', { cwd, trusted: true, permission: 'ask', mode: 'assistant', model: 'fixture', key: 'main' });
  const state = await service.request('prompt', { text: 'Create e2e.md with the quarterly report markdown', model: 'fixture' });
  const last = state.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.equal(last?.stopReason, 'stop', `turn failed: ${last?.errorMessage || 'no answer'}`);
  assert.equal(state.messages.filter((m) => m.role === 'toolResult').length, 1);
  assert.equal(fs.readFileSync(path.join(cwd, 'e2e.md'), 'utf8'), MARKDOWN);
});
