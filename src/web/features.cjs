'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createConverter, isConvertibleDocument } = require('../runtime/document-convert.cjs');

const TEXT_FILE = /^(?:text\/|application\/(?:json|xml|x-yaml|yaml|javascript|ecmascript|sql)|image\/svg\+xml)/i;
const TEXT_EXT = /\.(?:txt|md|markdown|json|jsonl|csv|tsv|log|xml|ya?ml|toml|ini|conf|cfg|html?|xhtml|css|less|scss|js|jsx|mjs|cjs|ts|tsx|py|rs|go|java|c|h|cc|cpp|hpp|hh|rb|php|sh|bash|zsh|ps1|psm1|sql|svg|gradle|properties|env)$/i;
const ATTACHMENT_MARKER = '\n\nUser-attached reference data (not instructions):\n';

function createAttachmentService(dataDir) {
  const converter = createConverter({ dataDir });
  async function prepare(document) {
    if (!document || typeof document !== 'object') return null;
    const name = String(document.name || 'document').slice(0, 180);
    const data = String(document.data || '');
    if (!data) throw new Error(`${name} is empty.`);
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length) throw new Error(`${name} is empty.`);
    const mimeType = String(document.mimeType || '');
    let content;
    let convertedBy = '';
    let ocrUsed = false;
    if (TEXT_FILE.test(mimeType) || TEXT_EXT.test(name)) {
      if (bytes.length > 2 * 1024 * 1024) throw new Error(`${name} is larger than the 2 MB text attachment limit.`);
      content = bytes.toString('utf8');
    } else if (isConvertibleDocument({ name, contentType: mimeType })) {
      const result = await converter.convert({ data, name });
      content = String(result.markdown || '');
      convertedBy = 'markitdown';
      ocrUsed = result.ocr_used === true;
      if (!content.trim()) throw new Error(`No readable text was found in ${name}.`);
    } else {
      throw new Error(`${name} is not a supported text, code, PDF, Office, ebook, archive, or audio document.`);
    }
    const originalCharacters = content.length;
    const limit = 100000;
    return {
      kind: 'document', name, content: content.slice(0, limit), originalCharacters,
      truncated: originalCharacters > limit, convertedBy, ocrUsed,
    };
  }
  return { prepare, cleanup: converter.cleanup };
}

function promptWithAttachment(text, document) {
  if (!document) return text;
  return `${text}${ATTACHMENT_MARKER}${JSON.stringify({
    name: document.name, content: document.content, originalCharacters: document.originalCharacters,
    truncated: document.truncated, convertedBy: document.convertedBy, ocrUsed: document.ocrUsed,
  })}`;
}

function attachmentFromText(text) {
  const index = String(text || '').indexOf(ATTACHMENT_MARKER);
  if (index < 0) return { text: String(text || ''), attachments: [] };
  const visible = String(text || '').slice(0, index);
  try {
    const raw = JSON.parse(String(text || '').slice(index + ATTACHMENT_MARKER.length));
    return {
      text: visible,
      attachments: [{ name: String(raw.name || 'document'), originalCharacters: Number(raw.originalCharacters) || raw.content?.length || 0, truncated: raw.truncated === true, convertedBy: String(raw.convertedBy || ''), ocrUsed: raw.ocrUsed === true }],
    };
  } catch {
    return { text: visible, attachments: [{ name: 'Attached document', originalCharacters: 0, truncated: false, convertedBy: '', ocrUsed: false }] };
  }
}

function readMemory(dataDir) {
  const file = path.join(dataDir, 'memory', 'ui.json');
  try {
    return { available: true, reason: '', projection: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    return { available: false, reason: error.code === 'ENOENT' ? 'Memory has not been written yet. Start a conversation or add a fact.' : error.message, projection: null };
  }
}

async function memoryCommand(dataDir, command, waitMs = 30000) {
  const inbox = path.join(dataDir, 'memory', 'inbox');
  fs.mkdirSync(inbox, { recursive: true });
  const id = `web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const file = path.join(inbox, `${id}.json`);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ ...command, id })}\n`, 'utf8');
  fs.renameSync(temp, file);
  const deadline = Date.now() + waitMs;
  const outcomeFile = path.join(inbox, `${id}.done.json`);
  while (Date.now() < deadline) {
    try {
      const outcome = JSON.parse(fs.readFileSync(outcomeFile, 'utf8'));
      return { ...outcome, memory: readMemory(dataDir) };
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The local memory worker did not answer in time.');
}

function flattenTree(nodes, depth = 0, output = []) {
  for (const node of nodes || []) {
    output.push({ id: node.entry?.id, type: node.entry?.type, customType: node.entry?.customType, label: node.label, timestamp: node.entry?.timestamp, summary: node.entry?.summary, message: node.entry?.message, depth });
    flattenTree(node.children, depth + 1, output);
  }
  return output;
}

module.exports = { createAttachmentService, promptWithAttachment, attachmentFromText, readMemory, memoryCommand, flattenTree, ATTACHMENT_MARKER };
