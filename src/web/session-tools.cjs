'use strict';

const fs = require('node:fs');
const path = require('node:path');

function clean(value, limit = 26000) {
  return String(value ?? '').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').trim().slice(0, limit);
}

/** Read a session JSONL file and return the parsed entries. */
function readSessionEntries(dataDir, sessionId) {
  const file = path.join(dataDir, 'sessions', `${sessionId}.jsonl`);
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf-8');
  const lines = raw.split(/\r?\n/).filter(l => l.trim());
  return lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/** Extract visible messages (user/assistant pairs) from session entries. */
function sessionMessages(entries) {
  const messages = [];
  let current = null;
  for (const entry of entries) {
    if (entry.type === 'message' && entry.message) {
      const msg = entry.message;
      if (msg.role === 'user') {
        const text = typeof msg.content === 'string' ? msg.content : (msg.content || []).filter(c => c.type === 'text').map(c => c.text || '').join('\n');
        current = { user: text, assistant: '', attachments: msg.content?.filter?.(c => c.type === 'image') || [], toolResults: [] };
        messages.push(current);
      } else if (msg.role === 'assistant' && current) {
        const text = typeof msg.content === 'string' ? msg.content : (msg.content || []).filter(c => c.type === 'text').map(c => c.text || '').join('\n');
        current.assistant += (current.assistant ? '\n\n' : '') + text;
      } else if (msg.role === 'toolResult' && current) {
        const text = typeof msg.content === 'string' ? msg.content : (msg.content || []).filter(c => c.type === 'text').map(c => c.text || '').join('\n');
        current.toolResults.push({ name: msg.toolName, result: text });
      }
    }
  }
  return messages;
}

function createSessionTools(dataDir) {
  return {
    declarations: [
      {
        name: 'session_read',
        description: 'Recover a full attachment or recorded tool result from THIS conversation by turn number and index. Use offset for additional text.',
        parameters: { type: 'object', properties: { turn: { type: 'integer' }, kind: { type: 'string', enum: ['attachment', 'tool'] }, index: { type: 'integer' }, offset: { type: 'integer' } }, required: ['turn', 'kind', 'index'], additionalProperties: false },
      },
      {
        name: 'chat_note_save',
        description: 'Save a note in THIS conversation only (not long-term memory). Use it when the user asks to keep something for this chat; for facts that should persist across chats use memory_save instead.',
        parameters: { type: 'object', properties: { content: { type: 'string' }, quote: { type: 'string' } }, required: ['content', 'quote'], additionalProperties: false },
      },
      {
        name: 'session_search',
        description: 'Search older messages in THIS chat only. Use when the relevant detail is not in recent conversation context.',
        parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
      },
      {
        name: 'todo_list',
        description: 'Read this chat task list, or replace it with a validated plan for multi-step work.',
        parameters: { type: 'object', properties: { todos: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, content: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'cancelled'] } }, required: ['id', 'content', 'status'] } }, revision: { type: 'integer' } }, additionalProperties: false },
      },
      {
        name: 'skill_read',
        description: 'Load a user-created reusable procedure by name from the available skills catalog.',
        parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
      },
      {
        name: 'document_search',
        description: 'Search the saved local document library. Returns actual passages.',
        parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
      },
    ],

    async execute(name, args, sessionId) {
      if (name === 'session_read') {
        if (!sessionId) return { status: 'error', error: 'No active session.' };
        const entries = readSessionEntries(dataDir, sessionId);
        const messages = sessionMessages(entries);
        const row = messages[Number(args.turn) - 1];
        if (!row) return { status: 'error', error: 'Unknown turn in this conversation.' };
        if (args.kind === 'attachment') {
          const item = row.attachments?.[Number(args.index)];
          if (!item) return { status: 'error', error: 'Unknown attachment reference.' };
          return { status: 'read', turn: args.turn, kind: 'attachment', index: args.index, content: 'Image attachment.', original_characters: 0 };
        }
        const item = row.toolResults?.[Number(args.index)];
        if (!item) return { status: 'error', error: 'Unknown tool result reference.' };
        const content = typeof item.result === 'string' ? item.result : JSON.stringify(item.result);
        const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
        const end = Math.min(content.length, offset + 9000);
        return { status: 'read', turn: args.turn, kind: 'tool', index: args.index, content: content.slice(offset, end), excerpt_start: offset, excerpt_end: end, next_offset: end < content.length ? end : null, original_characters: content.length };
      }

      if (name === 'chat_note_save') {
        const content = clean(args.content, 2000);
        const quote = clean(args.quote, 2000);
        if (!content || !quote) return { status: 'error', error: 'Supply a concise note and an exact quote from the current user request.' };
        const file = path.join(dataDir, 'chat-notes.json');
        let notes = [];
        try { notes = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
        const note = { id: 'note_' + Date.now().toString(36), sessionId, content, quote, at: Date.now() };
        notes.push(note);
        if (notes.length > 200) notes = notes.slice(-200);
        fs.writeFileSync(file, JSON.stringify(notes, null, 2));
        return { status: 'saved', id: note.id, scope: 'chat' };
      }

      if (name === 'session_search') {
        if (!sessionId) return { status: 'empty', results: [] };
        const entries = readSessionEntries(dataDir, sessionId);
        const messages = sessionMessages(entries);
        const query = clean(args.query, 300).toLowerCase();
        if (!query) return { status: 'empty', results: [] };
        const terms = query.split(/\s+/).filter(t => t.length > 2).slice(0, 12);
        const results = [];
        for (let i = 0; i < messages.length; i++) {
          const row = messages[i];
          const text = (row.user + '\n' + row.assistant).toLowerCase();
          if (terms.some(t => text.includes(t))) {
            results.push({ turn: i + 1, excerpt: clean(row.user + '\n' + row.assistant, 500) });
          }
        }
        return { status: results.length ? 'ok' : 'empty', results: results.slice(-10) };
      }

      if (name === 'todo_list') {
        const file = path.join(dataDir, 'chat-todos.json');
        let store = {};
        try { store = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
        const key = sessionId || 'default';
        if (Array.isArray(args.todos)) {
          const valid = args.todos.every(t => t.id && t.content && ['pending', 'in_progress', 'completed', 'cancelled'].includes(t.status));
          if (!valid) return { status: 'error', error: 'Each todo needs id, content, and a valid status.' };
          store[key] = { todos: args.todos, revision: Number(args.revision) || 0 };
          fs.writeFileSync(file, JSON.stringify(store, null, 2));
          return { status: 'ok', todos: store[key].todos, revision: store[key].revision };
        }
        const current = store[key] || { todos: [], revision: 0 };
        return { status: 'ok', todos: current.todos, revision: current.revision };
      }

      if (name === 'skill_read') {
        const skillName = clean(args.name, 200);
        if (!skillName) return { status: 'error', error: 'A skill name is required.' };
        const agentDir = path.join(dataDir, 'agent');
        const skillsDir = path.join(agentDir, 'skills');
        if (!fs.existsSync(skillsDir)) return { status: 'error', error: 'No skills directory found.' };
        const files = fs.readdirSync(skillsDir).filter(f => f.endsWith('.md') || f.endsWith('.txt'));
        const match = files.find(f => f.toLowerCase().includes(skillName.toLowerCase()));
        if (!match) return { status: 'error', error: `Skill not found: ${skillName}` };
        const content = fs.readFileSync(path.join(skillsDir, match), 'utf8');
        return { status: 'ok', name: match.replace(/\.(md|txt)$/, ''), content: clean(content, 50000) };
      }

      if (name === 'document_search') {
        const query = clean(args.query, 300);
        if (!query) return { status: 'error', error: 'A search query is required.' };
        const docsDir = path.join(dataDir, 'documents');
        if (!fs.existsSync(docsDir)) return { status: 'empty', results: [] };
        const files = fs.readdirSync(docsDir).filter(f => f.endsWith('.txt') || f.endsWith('.md'));
        const terms = query.toLowerCase().split(/\s+/).filter(t => t.length > 2);
        const results = [];
        for (const file of files.slice(0, 50)) {
          try {
            const content = fs.readFileSync(path.join(docsDir, file), 'utf8');
            const lower = content.toLowerCase();
            if (terms.some(t => lower.includes(t))) {
              const idx = lower.indexOf(terms[0]);
              const start = Math.max(0, idx - 100);
              const end = Math.min(content.length, idx + 400);
              results.push({ name: file, excerpt: clean(content.slice(start, end), 500) });
            }
          } catch {}
        }
        return { status: results.length ? 'ok' : 'empty', results: results.slice(0, 8) };
      }

      throw new Error(`Unknown session tool: ${name}`);
    },
  };
}

module.exports = { createSessionTools, readSessionEntries, sessionMessages };
