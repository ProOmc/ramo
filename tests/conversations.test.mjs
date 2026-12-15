import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attemptPartialText, chatExportFilename, chatMessageCount, chatStamp, chatTitle, filterAndSortChats,
  hasChatContent, markdownForChat, relativeChatDate, sameText, transcriptMatches,
  messageStamp, messageTimestamp,
} from '../build/conversations.js';

const chat = (id, extra = {}) => ({ id, title: 'New chat', created: 100, messages: [], ...extra });

test('chat content includes notes, attempts and titled work, not just a cwd', () => {
  assert.equal(hasChatContent(chat('empty')), false);
  assert.equal(hasChatContent(chat('named', { title: 'A useful title' })), true);
  assert.equal(hasChatContent(chat('messages', { messages: [{ user: 'hello' }] })), true);
  assert.equal(hasChatContent(chat('attempt', { attempt: { id: 'a' } })), true);
  // A working directory alone is not a conversation: counting it made empty
  // session rows flip the sidebar count as the purge ran.
  assert.equal(hasChatContent(chat('project', { pi: { cwd: 'C:/project' } })), false);
  assert.equal(hasChatContent(chat('main', { pi: { cwd: 'C:/project' } })), true, 'the library chat is always kept');
});

test('an explicit renamed title wins over the first user message', () => {
  const record = chat('one', { title: 'Release checklist', messages: [{ user: 'the original first question' }] });
  assert.equal(chatTitle(record), 'Release checklist');
  assert.equal(chatTitle(chat('two', { messages: [{ user: 'the original first question' }] })), 'the original first question');
  assert.equal(chatTitle(chat('main')), 'Saved conversation');
});

test('archived visibility, search and pinned recency ordering are deterministic', () => {
  const records = [
    chat('old', { created: 100, messages: [{ user: 'older topic' }] }),
    chat('pinned', { created: 50, pinned: true, messages: [{ user: 'keep me' }] }),
    chat('archived', { created: 300, archived: true, messages: [{ user: 'hidden' }] }),
    chat('active-archived', { created: 400, archived: true, messages: [{ user: 'currently open' }] }),
    chat('new', { created: 200, messages: [{ assistant: 'a very specific answer' }] }),
  ];
  const active = filterAndSortChats(records, { activeId: 'active-archived' });
  assert.deepEqual(active.map((c) => c.id), ['pinned', 'active-archived', 'new', 'old']);
  assert.deepEqual(filterAndSortChats(records, { visibility: 'archived' }).map((c) => c.id), ['active-archived', 'archived']);
  assert.deepEqual(filterAndSortChats(records, { query: 'specific answer' }).map((c) => c.id), ['new']);
  assert.equal(chatStamp(records[2]), 300);
});

test('relative dates use a supplied clock', () => {
  const now = Date.UTC(2026, 10, 23, 12);
  assert.equal(relativeChatDate(now - 3600000, now), 'Today');
  assert.equal(relativeChatDate(now - 86400000, now), 'Yesterday');
  assert.equal(relativeChatDate(now - 3 * 86400000, now), '3 days ago');
  assert.equal(relativeChatDate(0, now), '');
});

test('transcript search returns original message indexes in order', () => {
  const messages = [{ user: 'Hello' }, { assistant: 'Nothing here' }, { user: 'hello again', assistant: 'Hello twice' }];
  assert.deepEqual(transcriptMatches(messages, 'hello'), [0, 2]);
  assert.deepEqual(transcriptMatches(messages, 'twice'), [2]);
  assert.deepEqual(transcriptMatches(messages, ''), []);
  assert.deepEqual(transcriptMatches(messages, 'missing'), []);
});

test('Markdown export keeps both speakers and produces a safe filename', () => {
  const record = chat('export', {
    title: 'A title: with / punctuation',
    messages: [{ user: 'Question?', assistant: 'Answer.' }, { user: 'Follow up', assistant: '' }],
  });
  const text = markdownForChat(record, 0);
  assert.match(text, /^# A title: with \/ punctuation/m);
  assert.match(text, /## You\n\nQuestion\?/);
  assert.match(text, /## Ramo\n\nAnswer\./);
  assert.match(text, /## You\n\nFollow up/);
  assert.equal(text.endsWith('---\n'), false);
  assert.equal(chatExportFilename(record), 'a-title-with-punctuation.md');
});

test('chats order by their newest message, not a clobbered updated stamp', () => {
  const same = 5000;
  const records = [
    chat('older', { updated: same, messages: [{ user: 'a', at: 1000 }] }),
    chat('newest', { updated: same, messages: [{ user: 'b', at: 3000 }, { assistant: 'c', at: 4000 }] }),
    chat('middle', { updated: same, messages: [{ user: 'd', at: 2000 }] }),
  ];
  assert.deepEqual(filterAndSortChats(records).map((c) => c.id), ['newest', 'middle', 'older']);
  assert.equal(chatStamp(records[1]), 4000);
  assert.equal(messageStamp({ at: '2026-12-08T20:00:00.000Z' }), Date.parse('2026-12-08T20:00:00.000Z'));
  assert.equal(messageStamp({}), 0);
});

test('message timestamps are short for today and dated otherwise', () => {
  const now = new Date(2026, 11, 8, 21, 0).getTime();
  const today = new Date(2026, 11, 8, 14, 5).getTime();
  const older = new Date(2026, 11, 1, 9, 30).getTime();
  assert.match(messageTimestamp(today, now), /2:05/);
  assert.doesNotMatch(messageTimestamp(today, now), /12\/1/);
  assert.match(messageTimestamp(older, now), /12\/1/);
  assert.equal(messageTimestamp(0, now), '');
});

test('an untitled empty chat is never listed, even while it is the active one', () => {
  const empty = chat('fresh', { title: 'New conversation', created: 10 });
  assert.equal(hasChatContent(empty), false);
  assert.deepEqual(filterAndSortChats([empty]).map((c) => c.id), []);
  // The count must not change when the empty chat becomes active: that flip
  // is the 22/23 fluctuation.
  assert.deepEqual(filterAndSortChats([empty], { activeId: 'fresh' }).map((c) => c.id), []);
  assert.deepEqual(filterAndSortChats([empty, chat('typed', { messages: [{ user: 'hi' }] })]).map((c) => c.id), ['typed']);
});

test('a saved answer on the same row as its user message counts as answered', () => {
  // The bug: rows are user+assistant pairs, so the answer sits on the last
  // user row - checking only the rows AFTER it always said "not answered".
  const answered = [{ user: 'question', assistant: 'the saved answer', at: 200 }];
  assert.equal(attemptPartialText(answered, { status: 'interrupted', partial: 'the saved answer', at: 100 }), '');
  // No answer yet on the row: the partial is the only copy and stays.
  assert.equal(attemptPartialText([{ user: 'question', assistant: '', at: 200 }], { status: 'interrupted', partial: 'half an ans', at: 100 }), 'half an ans');
  // A running turn has nothing to retain yet.
  assert.equal(attemptPartialText([{ user: 'question', at: 200 }], { status: 'running', partial: 'streaming', at: 100 }), '');
  // No attempt text: nothing to show.
  assert.equal(attemptPartialText(answered, { status: 'interrupted', partial: '', at: 100 }), '');
});

test('a saved answer from before the attempt does not hide a retry partial', () => {
  const old = [{ user: 'question', assistant: 'the previous answer', at: 100 }];
  assert.equal(attemptPartialText(old, { status: 'interrupted', partial: 'a new attempt', at: 200 }), 'a new attempt');
  // An unstamped row is treated as the current answer, never as a retry.
  assert.equal(attemptPartialText([{ user: 'question', assistant: 'saved' }], { status: 'failed', partial: 'live', at: 200 }), '');
});

test('the partial matches saved text even when separators differ', () => {
  // The partial concatenates text segments with no separator; the row joins
  // them with blank lines. An older stamp forces the text-match path.
  const messages = [{ user: 'question', at: 1 }, { assistant: 'first.\n\nSecond paragraph.', at: 2 }];
  assert.equal(attemptPartialText(messages, { status: 'interrupted', partial: 'first.Second paragraph.', at: 3 }), '');
  assert.equal(sameText('first.\n\nSecond paragraph.', 'first.Second paragraph.'), true);
  assert.equal(sameText('', 'anything'), false);
  assert.equal(sameText('unrelated', 'text'), false);
});

test('sidebar message count counts visible sides of each completed or partial turn', () => {
  const first = { user: 'Hello', assistant: 'Hi!' };
  assert.equal(chatMessageCount([first]), 2);
  assert.equal(chatMessageCount([first, { user: 'Again', assistant: 'Sure' }]), 4);
  assert.equal(chatMessageCount([first, { user: 'Another question' }]), 3);
  assert.equal(chatMessageCount([{ attachments: [{kind:'images'}] }, { assistant: 'A note' }, {}]), 2);
  assert.equal(chatMessageCount([]), 0);
});
