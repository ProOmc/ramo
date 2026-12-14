/**
 * Pure conversation-list helpers shared by the sidebar and transcript search.
 * No window, DOM or model access: the model-free suite checks the ordering,
 * filtering and export format directly.
 */
import type { ChatAttempt, ChatMessage, ChatRecord } from './chat';

export type ChatVisibility = 'active' | 'archived';

/**
 * A chat is a conversation only when it holds something: messages, an
 * attempt, notes/tasks/branches, or a title the user gave it. A working
 * directory alone is not content - counting it made empty session rows
 * appear and disappear from the sidebar as the purge ran, so the chat count
 * fluctuated. `main` is the library chat and is always kept.
 */
export function hasChatContent(chat: ChatRecord): boolean {
  if (chat.id === 'main') return true;
  const title = String(chat.title ?? '').trim();
  return !!(chat.messages?.length
    || chat.attempt
    || chat.tasks?.length
    || chat.branches?.length
    || chat.savedNotes?.length
    || chat.queuedFollowups?.length
    || chat.working?.turns?.length
    || chat.researchState?.active
    || !['', 'Main', 'New chat', 'New conversation', 'Saved conversation'].includes(title));
}

export function chatTitle(chat: ChatRecord): string {
  // An explicit user-chosen title always wins over the first-message fallback.
  const explicit = String(chat.title ?? '').trim();
  if (explicit && explicit !== 'Main' && explicit !== 'New chat') return explicit.slice(0, 72);
  const first = chat.messages?.find((message) => String(message.user || '').trim())?.user;
  if (first) return String(first).replace(/\s+/g, ' ').trim().slice(0, 72) || 'New conversation';
  return chat.id === 'main' ? 'Saved conversation' : 'New conversation';
}

/**
 * Chat records store a question and reply together as one turn.
 * Count each visible side instead of displaying the raw turn count.
 */
export function chatMessageCount(messages: readonly ChatMessage[] = []): number {
  return messages.reduce((count, message) => count
    + Number(Boolean(String(message.user ?? '').trim() || message.attachments?.length))
    + Number(Boolean(String(message.assistant ?? '').trim() || message.activity || message.files?.length)), 0);
}

/** The timestamp of one message (`at` is a number, or an ISO string in older stores). */
export function messageStamp(message: ChatMessage): number {
  const at = message.at;
  if (typeof at === 'number' && Number.isFinite(at)) return at;
  const parsed = Date.parse(String(at ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Recency of a chat: its newest message, falling back to the record's own
 * updated/created stamp. The chat record's `updated` can be clobbered to one
 * value for every chat by a registry merge, so the transcript is the better
 * source and keeps the list honestly most-recent-first.
 */
export function chatStamp(chat: ChatRecord): number {
  const last = (chat.messages ?? []).reduce((max, message) => Math.max(max, messageStamp(message)), 0);
  if (last) return last;
  return Number(chat.updated ?? chat.created ?? 0) || 0;
}

/** Short local time for a message, with the date when it is not today. */
export function messageTimestamp(value: number, now = Date.now()): string {
  if (!value || !Number.isFinite(value)) return '';
  const date = new Date(value);
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.toLocaleDateString()} ${time}`;
}

/** Full timestamp for the hover title. */
export function messageTimestampTitle(value: number): string {
  return value && Number.isFinite(value) ? new Date(value).toLocaleString() : '';
}

function searchableText(chat: ChatRecord): string {
  return `${chatTitle(chat)} ${(chat.messages ?? []).map((message) => `${message.user ?? ''} ${message.assistant ?? ''}`).join(' ')}`.toLowerCase();
}

/** Archived chats are hidden unless requested; the open chat is never lost. */
export function filterAndSortChats(
  chats: readonly ChatRecord[],
  options: { query?: string; visibility?: ChatVisibility; activeId?: string } = {},
): ChatRecord[] {
  const query = String(options.query ?? '').trim().toLowerCase();
  const archived = options.visibility === 'archived';
  return chats
    // An empty chat is not a conversation and is never listed, active or not:
    // listing the active one made the sidebar count flip as empties were
    // created and purged. The open chat stays on screen in the main pane.
    // Archived chats are only shown when asked for, except the open one.
    // Archived chats are only shown when asked for, except the open one.
    .filter((chat) => archived ? !!chat.archived : (hasChatContent(chat) && (!chat.archived || chat.id === options.activeId)))
    .filter((chat) => !query || searchableText(chat).includes(query))
    .slice()
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || chatStamp(b) - chatStamp(a));
}

export function relativeChatDate(timestamp: number, now: number): string {
  const stamp = Number(timestamp) || 0;
  if (!stamp || !Number.isFinite(stamp)) return '';
  const days = Math.max(0, Math.floor((now - stamp) / 86400000));
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  return new Date(stamp).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: new Date(stamp).getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' });
}

export function transcriptMatches(messages: readonly ChatMessage[], query: string): number[] {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return [];
  const matches: number[] = [];
  messages.forEach((message, index) => {
    const text = `${message.user ?? ''}\n${message.assistant ?? ''}`.toLowerCase();
    if (text.includes(needle)) matches.push(index);
  });
  return matches;
}

function cleanFilenamePart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

export function chatExportFilename(chat: ChatRecord): string {
  return `${cleanFilenamePart(chatTitle(chat)) || 'ramo-chat'}.md`;
}

/** Human-readable, dependency-free Markdown export of one visible transcript. */
export function markdownForChat(chat: ChatRecord, exportedAt = 0): string {
  const lines = [`# ${chatTitle(chat)}`, '', 'Exported from Ramo.'];
  if (exportedAt > 0) lines[2] = `Exported from Ramo on ${new Date(exportedAt).toISOString()}.`;
  for (const message of chat.messages ?? []) {
    const user = String(message.user ?? '').trim();
    const assistant = String(message.assistant ?? '').trim();
    if (user) lines.push('', '## You', '', user);
    if (assistant) lines.push('', '## Ramo', '', assistant);
    if (user || assistant) lines.push('', '---');
  }
  if (lines.at(-1) === '---') lines.pop();
  return lines.join('\n').trimEnd() + '\n';
}

/**
 * Whitespace-insensitive text match. A live partial is the turn's text
 * segments concatenated with no separator while the saved row joins them with
 * blank lines, so comparing exact bytes would never match.
 */
export function sameText(saved: unknown, live: string): boolean {
  const a = String(saved ?? '').replace(/\s+/g, '');
  const b = String(live ?? '').replace(/\s+/g, '');
  return a.length > 0 && b.length > 0 && (a === b || a.includes(b) || b.includes(a));
}

/**
 * The partial text an interrupted or failed attempt may still show, or ''.
 *
 * Transcript rows are user+assistant pairs: the saved answer of a turn lives
 * on the SAME row as its user message, so "answered" must include that row and
 * not only the rows after it. A row saved before the attempt started is an
 * older answer (a retry) and does not count. Once the transcript holds the
 * answer, the attempt is stale and rendering it would repeat the response.
 */
export function attemptPartialText(messages: readonly ChatMessage[], attempt?: ChatAttempt): string {
  const state = String(attempt?.status || '');
  if (!['interrupted', 'failed', 'partial'].includes(state)) return '';
  const partial = String(attempt?.partial || '').trim();
  if (!partial) return '';
  const started = Number(attempt?.at) || 0;
  const savedSince = (message: ChatMessage): boolean => {
    if (!String(message.assistant || '').trim()) return false;
    const stamp = messageStamp(message);
    return !started || !stamp || stamp >= started;
  };
  const lastUserAt = messages.reduce((at, message, index) => (String(message.user || '').trim() ? index : at), -1);
  const answered = lastUserAt >= 0 && messages.slice(lastUserAt).some(savedSince);
  if (answered) return '';
  if (messages.some((message) => sameText(message.assistant, partial))) return '';
  return partial;
}
