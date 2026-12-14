// Ramo Word-Note System — model-free tests (spec v0.1 §9).
//
// Covers the shared matcher/annotation rule, the worker-owned glossary store,
// and the `define` tool contract. No model, no network, no desktop session.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
	annotate,
	renderMark,
	validateEntry,
	MAX_NOTE_CHARS,
	MAX_WORD_CHARS,
	MIN_WORD_CHARS,
	MAX_DISTINCT_WORDS,
	MAX_TOTAL_OCCURRENCES,
	MAX_PER_WORD,
	upsertEntry,
	loadGlossary,
	listGlossary,
	confirmEntry,
	editEntry,
	deleteEntry,
	glossaryPaths,
} from '../build/core/word-notes.js';

const E = (author = "agent", confirmed = author === "owner") => ({
	word: "W",
	key: "w",
	note: "a note",
	author,
	confirmed,
	createdAt: 1,
	updatedAt: 1,
});

function glossary(...entries) {
	return entries;
}

function block(text, excluded = false) {
	return { type: "text", text, excluded };
}

// ---------------------------------------------------------------------------
// Matcher / annotation rule (spec §3.3, §3.4, §3.6, §4)
// ---------------------------------------------------------------------------

test("matcher: whole-word only — ram does not match program", () => {
	const g = glossary({ ...E(), word: "ram", key: "ram", note: "the animal" });
	const out = annotate([block("program ramram")], g);
	assert.equal(out.marks.length, 0);
	assert.equal(out.blocks[0].text, "program ramram");
});

test("matcher: case-insensitive, occurrence casing kept, AIM not matched by AI", () => {
	const g = glossary({ ...E(), word: "AI", key: "ai", note: "artificial intelligence" });
	const out = annotate([block("AI and ai but not AIM")], g);
	const marks = out.marks.map((m) => m.surface);
	assert.deepEqual(marks, ["AI", "ai"]);
	assert.match(out.blocks[0].text, /AI \(artificial intelligence\) and ai \(artificial intelligence\) but not AIM/);
});

test("matcher: first occurrence in context and last in latest message", () => {
	const g = glossary({ ...E(), word: "ram", key: "ram", note: "the animal" });
	const out = annotate([block("ram appears"), block("ram again")], g, 1);
	assert.equal(out.marks.length, 2);
	assert.equal(out.marks[0].block, 0);
	assert.equal(out.marks[1].block, 1);
});

test("matcher: no double annotation of the same position", () => {
	const g = glossary({ ...E(), word: "ram", key: "ram", note: "x" });
	const out = annotate([block("ram")], g, 0);
	assert.equal(out.marks.length, 1);
});

test("matcher: caps — 2 per word max", () => {
	const g = glossary({ ...E(), word: "ram", key: "ram", note: "x" });
	const out = annotate([block("ram ram ram ram ram")], g, 0);
	assert.equal(out.marks.length, 2);
	assert.equal(out.totalOccurrences, 2);
});

test("matcher: caps — 20 distinct words max", () => {
	const words = Array.from({ length: 25 }, (_, i) => `w${i}`);
	const g = glossary(...words.map((w) => ({ ...E(), word: w, key: w, note: `n${w}` })));
	const text = words.join(" ");
	const out = annotate([block(text)], g, 0);
	assert.equal(out.distinctWords, 20);
	assert.equal(out.totalOccurrences, 20);
});

test("matcher: caps — 40 total occurrences across words", () => {
	const words = Array.from({ length: 21 }, (_, i) => `w${i}`);
	const g = glossary(...words.map((w) => ({ ...E(), word: w, key: w, note: `n${w}` })));
	// Each word appears twice → 42 occurrences; cap at 40 total.
	const text = words.flatMap((w) => [w, w]).join(" ");
	const out = annotate([block(text)], g, 0);
	assert.equal(out.totalOccurrences, 40);
});

test("matcher: fenced code blocks and inline code are not annotated", () => {
	const g = glossary({ ...E(), word: "ram", key: "ram", note: "x" });
	const out = annotate([block("ram \`ram\` \n\`\`\nram\n\`\`\n ram")], g, 0);
	const marks = out.marks.map((m) => m.surface);
	assert.deepEqual(marks, ["ram", "ram"]);
});

test("matcher: excluded tool-result blocks stay verbatim", () => {
	const g = glossary({ ...E(), word: "ram", key: "ram", note: "x" });
	const out = annotate([block("ram", true)], g, 0);
	assert.equal(out.marks.length, 0);
	assert.equal(out.blocks[0].text, "ram");
});

test("matcher: note text is rendered as Word (note)", () => {
	const g = glossary({ ...E(), word: "ram", key: "ram", note: "the animal" });
	const out = annotate([block("ram")], g, 0);
	assert.equal(out.blocks[0].text, "ram (the animal)");
});

test("renderMark produces Word (note)", () => {
	assert.equal(renderMark({ ...E(), surface: "RAM", note: "the animal" }), "RAM (the animal)");
});

// ---------------------------------------------------------------------------
// Store (spec §3.2)
// ---------------------------------------------------------------------------

function temporaryDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "ramo-word-notes-"));
}

test("store: missing file yields an empty glossary", () => {
	const dir = temporaryDir();
	assert.deepEqual(loadGlossary(dir), []);
	fs.rmSync(dir, { recursive: true });
});

test("store: corrupt file yields an empty glossary", () => {
	const dir = temporaryDir();
	const { file } = glossaryPaths(dir);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "{ not valid json", "utf-8");
	assert.deepEqual(loadGlossary(dir), []);
	fs.rmSync(dir, { recursive: true });
});

test("store: one entry per lowercased key", () => {
	const dir = temporaryDir();
	const { file } = glossaryPaths(dir);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const r1 = upsertEntry(dir, { word: "Ram", note: "one", author: "agent" });
	assert.ok(r1.ok);
	const r2 = upsertEntry(dir, { word: "RAM", note: "two", author: "agent" });
	assert.ok(r2.ok);
	const entries = loadGlossary(dir);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].note, "two"); // re-defining agent word updates note
	fs.rmSync(dir, { recursive: true });
});

test("store: the owner entry confirmed by definition; agent entry starts unconfirmed", () => {
	const dir = temporaryDir();
	const owner = upsertEntry(dir, { word: "Ram", note: "the owner’s", author: "owner" });
	assert.ok(owner.ok);
	assert.equal(owner.entry.confirmed, true);
	const agent = upsertEntry(dir, { word: "Fox", note: "agent's", author: "agent" });
	assert.ok(agent.ok);
	assert.equal(agent.entry.confirmed, false);
	fs.rmSync(dir, { recursive: true });
});

test("store: agent re-defining an the owner word is refused and entry unchanged", () => {
	const dir = temporaryDir();
	upsertEntry(dir, { word: "Ram", note: "the owner’s", author: "owner" });
	const r = upsertEntry(dir, { word: "RAM", note: "agent's", author: "agent" });
	assert.ok(!r.ok);
	assert.equal(r.reason, "That word is defined by the owner; his note is kept.");
	const entries = loadGlossary(dir);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].note, "the owner’s");
	assert.equal(entries[0].author, "owner");
	fs.rmSync(dir, { recursive: true });
});

test("store: secret-looking note is refused", () => {
	const dir = temporaryDir();
	const r = upsertEntry(dir, { word: "Key", note: "sk-abcdefghijklmnopqrst", author: "agent" });
	assert.ok(!r.ok);
	assert.match(r.reason, /credential|secret/i);
	fs.rmSync(dir, { recursive: true });
});

test("store: overlong note (>160 chars) and short word (<2 chars) refused", () => {
	const dir = temporaryDir();
	const longNote = "x".repeat(161);
	assert.ok(!upsertEntry(dir, { word: "Ram", note: longNote, author: "agent" }).ok);
	assert.ok(!upsertEntry(dir, { word: "a", note: "ok", author: "agent" }).ok);
	fs.rmSync(dir, { recursive: true });
});

test("store: confirmEntry and editEntry are the owner actions", () => {
	const dir = temporaryDir();
	upsertEntry(dir, { word: "Ram", note: "guess", author: "agent" });
	const c = confirmEntry(dir, "ram");
	assert.ok(c.ok);
	assert.equal(c.entry.confirmed, true);
	const e = editEntry(dir, "ram", "updated note");
	assert.ok(e.ok);
	assert.equal(e.entry.note, "updated note");
	assert.equal(e.entry.confirmed, true); // editing does not flip confirmation
	fs.rmSync(dir, { recursive: true });
});

test("store: deleteEntry removes an entry", () => {
	const dir = temporaryDir();
	upsertEntry(dir, { word: "Ram", note: "x", author: "agent" });
	assert.ok(deleteEntry(dir, "ram").ok);
	assert.deepEqual(loadGlossary(dir), []);
	assert.ok(!deleteEntry(dir, "ram").ok); // already gone
	fs.rmSync(dir, { recursive: true });
});

// ---------------------------------------------------------------------------
// Tool contract — define (spec §5)
// ---------------------------------------------------------------------------

test("tool: define creates an unconfirmed agent entry and returns it", () => {
	const dir = temporaryDir();
	const r = upsertEntry(dir, { word: "Ram", note: "the animal", author: "agent" });
	assert.ok(r.ok);
	assert.equal(r.entry.word, "Ram");
	assert.equal(r.entry.note, "the animal");
	assert.equal(r.entry.author, "agent");
	assert.equal(r.entry.confirmed, false);
	fs.rmSync(dir, { recursive: true });
});

test("tool: re-defining an agent word keeps it unconfirmed", () => {
	const dir = temporaryDir();
	upsertEntry(dir, { word: "Ram", note: "one", author: "agent" });
	const r2 = upsertEntry(dir, { word: "RAM", note: "two", author: "agent" });
	assert.ok(r2.ok);
	assert.equal(r2.entry.confirmed, false);
	assert.equal(r2.entry.note, "two");
	fs.rmSync(dir, { recursive: true });
});

test("tool: define on an the owner entry refuses", () => {
	const dir = temporaryDir();
	upsertEntry(dir, { word: "Ram", note: "the owner’s", author: "owner" });
	const r = upsertEntry(dir, { word: "ram", note: "agent's", author: "agent" });
	assert.ok(!r.ok);
	fs.rmSync(dir, { recursive: true });
});
