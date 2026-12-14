/**
 * Ramo Word-Note System — shared rule (spec v0.1 §3–§4).
 *
 * Pure, model-free annotation rule imported by both the runtime (agent
 * context) and the renderer (chat view), so the two surfaces cannot drift.
 *
 * It takes an ordered list of text blocks and a glossary snapshot and returns
 * annotated text plus the mark positions. The glossary itself is never part of
 * the rule's input beyond the snapshot, so the glossary never enters the model
 * context unless a word actually appears.
 */

import { findSecret, writeAtomic } from "../runtime/memory/file.js";
import fs from "node:fs";
import path from "node:path";

/** One glossary entry, keyed in memory by its lowercased word. */
export interface GlossaryEntry {
	/** The spelling its author supplied; used in the glossary UI. */
	word: string;
	/** word.toLowerCase(), trimmed. One entry per key. */
	key: string;
	/** One line: no \r, \n, < or >; ≤160 chars after trim. */
	note: string;
	/** "owner" or "agent". */
	author: "owner" | "agent";
	/** true for every owner entry; agent entries start false. */
	confirmed: boolean;
	createdAt: number;
	updatedAt: number;
}

/** Per-turn caps (spec §3.6). All deterministic constants. */
export const MAX_NOTE_CHARS = 160;
export const MIN_WORD_CHARS = 2;
export const MAX_WORD_CHARS = 40;
export const MAX_DISTINCT_WORDS = 20;
export const MAX_TOTAL_OCCURRENCES = 40;
export const MAX_PER_WORD = 2;

/** Word characters: letters, digits, _ and -. A match is rejected when the
 * adjacent character is also a word character (spec §3.3). */
const WORD_CHAR = /[A-Za-z0-9_-]/;
function isWordChar(ch: string | undefined): boolean {
	return ch !== undefined && WORD_CHAR.test(ch);
}

/** Capability results that return verbatim content stay unannotated
 * (spec §3.4), so callers mark those blocks as excluded. */
export interface TextBlock {
	type: "text";
	text: string;
	/** When true (verbatim tool result), the block is never annotated. */
	excluded?: boolean;
}

interface WordOccurrence {
	/** Index into the blocks array. */
	block: number;
	/** Start index within blocks[block].text. */
	start: number;
	/** End index (exclusive) within blocks[block].text. */
	end: number;
	/** The occurrence's own casing, preserved in the mark. */
	surface: string;
	/** The glossary key it matches (lowercased). */
	key: string;
}

/** A mark applied to one occurrence of a glossary word. */
export interface WordNoteMark {
	block: number;
	start: number;
	end: number;
	surface: string;
	note: string;
	author: "owner" | "agent";
	confirmed: boolean;
	key: string;
}

/** Annotated output: the same blocks with text rewritten on annotated blocks,
 * plus the list of marks (for the renderer tooltip). */
export interface AnnotationResult {
	blocks: TextBlock[];
	marks: WordNoteMark[];
	/** How many distinct words were annotated this turn (capped). */
	distinctWords: number;
	/** How many total occurrences were annotated this turn (capped). */
	totalOccurrences: number;
}

/** Validate the shape of an entry before it is persisted (spec §3.2). */
export function validateEntry(entry: Partial<GlossaryEntry> & { word?: unknown; note?: unknown; author?: unknown }): { ok: true; entry: GlossaryEntry } | { ok: false; reason: string } {
	const word = typeof entry.word === "string" ? entry.word.trim() : "";
	if (word.length < MIN_WORD_CHARS || word.length > MAX_WORD_CHARS) {
		return { ok: false, reason: `Word must be ${MIN_WORD_CHARS}–${MAX_WORD_CHARS} characters.` };
	}
	const note = typeof entry.note === "string" ? entry.note.trim() : "";
	if (note.length === 0 || note.length > MAX_NOTE_CHARS) {
		return { ok: false, reason: `Note must be 1–${MAX_NOTE_CHARS} characters.` };
	}
	if (/[\r\n<>]/.test(note)) {
		return { ok: false, reason: "Note must be one line and cannot contain newlines or angle brackets." };
	}
	if (findSecret(note)) {
		return { ok: false, reason: "Note must not contain credentials or secret-looking strings." };
	}
	const author = entry.author === "owner" || entry.author === "agent" ? entry.author : "agent";
	const now = Date.now();
	return {
		ok: true,
		entry: {
			word,
			key: word.toLowerCase(),
			note,
			author,
			confirmed: author === "owner",
			createdAt: entry.createdAt ?? now,
			updatedAt: now,
		},
	};
}

/** Find every whole-word glossary match inside `text`, skipping fenced code
 * blocks (```…```) and inline code spans (`…`). Returns occurrences in order. */
function* iterWords(text: string): Generator<WordOccurrence, void, undefined> {
	let i = 0;
	const n = text.length;
	while (i < n) {
		const ch = text[i];
		// Fenced code block.
		if (text.startsWith("```", i)) {
			const close = text.indexOf("```", i + 3);
			if (close === -1) return; // unterminated fence: skip rest
			i = close + 3;
			continue;
		}
		// Inline code span.
		if (ch === "`") {
			const close = text.indexOf("`", i + 1);
			if (close === -1) { i += 1; continue; }
			i = close + 1;
			continue;
		}
		if (isWordChar(ch)) {
			let start = i;
			while (i < n && isWordChar(text[i])) i += 1;
			const end = i;
			// Whole-word boundary: rejected when an adjacent char is a word char.
			if (!isWordChar(text[start - 1]) && !isWordChar(text[end])) {
				yield { block: 0, start, end, surface: text.slice(start, end), key: text.slice(start, end).toLowerCase() };
			}
			continue;
		}
		i += 1;
	}
}

/** Build the annotation for an ordered list of text blocks. */
export function annotate(blocks: TextBlock[], glossary: GlossaryEntry[], latestMessageIndex: number = blocks.length - 1): AnnotationResult {
	// Valid entries keyed by lowercased word.
	const entries = new Map<string, GlossaryEntry>();
	for (const entry of glossary) {
		entries.set(entry.key, entry);
	}

	const marks: WordNoteMark[] = [];
	const totalByWord = new Map<string, number>(); // key -> count this turn
	const distinctWords = new Set<string>(); // keys annotated this turn
	const annotatedPositions = new Set<string>(); // `${block}:${start}:${end}` idempotence

	// Word occurrences considered in text order (system, then transcript, then
	// latest message). We collect them once, then apply caps deterministically.
	const occurrences: WordOccurrence[] = [];
	for (let b = 0; b < blocks.length; b += 1) {
		const block = blocks[b];
		if (block.excluded) continue;
		for (const occ of iterWords(block.text)) {
			occurrences.push({ ...occ, block: b });
		}
	}

	// First pass: mark the first matching occurrence anywhere in context for
	// each glossary word that appears.
	const firstSeen = new Map<string, WordOccurrence>();
	for (const occ of occurrences) {
		const entry = entries.get(occ.key);
		if (!entry) continue;
		if (firstSeen.has(occ.key)) continue;
		firstSeen.set(occ.key, occ);
	}

	// Second pass: last matching occurrence in the latest message, if different.
	const lastInLatest = new Map<string, WordOccurrence>();
	for (let i = occurrences.length - 1; i >= 0; i -= 1) {
		const occ = occurrences[i];
		if (occ.block !== latestMessageIndex) continue;
		const entry = entries.get(occ.key);
		if (!entry) continue;
		if (lastInLatest.has(occ.key)) continue;
		lastInLatest.set(occ.key, occ);
	}

	// Decide which occurrences to mark, respecting caps in text order.
	const markSet = new Set<string>();
	const consider = [...firstSeen.values()].sort((a, b) => a.block - b.block || a.start - b.start);
	for (const occ of consider) {
		if (markSet.size >= MAX_TOTAL_OCCURRENCES) break;
		const entry = entries.get(occ.key);
		if (!entry) continue;
		if (distinctWords.size >= MAX_DISTINCT_WORDS && !distinctWords.has(occ.key)) break;
		if ((totalByWord.get(occ.key) ?? 0) >= MAX_PER_WORD) continue;
		const id = `${occ.block}:${occ.start}:${occ.end}`;
		if (annotatedPositions.has(id)) continue;
		markSet.add(id);
		annotatedPositions.add(id);
		distinctWords.add(occ.key);
		totalByWord.set(occ.key, (totalByWord.get(occ.key) ?? 0) + 1);
	}

	// Also mark last-in-latest-message occurrences (second per word).
	// Only words already marked first in context may get a second mark; the
	// cap on distinct words must not be bypassed here.
	for (const [key, occ] of lastInLatest) {
		if (markSet.size >= MAX_TOTAL_OCCURRENCES) break;
		if (!distinctWords.has(key)) continue;
		const entry = entries.get(key);
		if (!entry) continue;
		if ((totalByWord.get(key) ?? 0) >= MAX_PER_WORD) continue;
		const id = `${occ.block}:${occ.start}:${occ.end}`;
		if (annotatedPositions.has(id)) continue; // same position as first
		markSet.add(id);
		annotatedPositions.add(id);
		distinctWords.add(key);
		totalByWord.set(key, (totalByWord.get(key) ?? 0) + 1);
	}

	// Apply marks to block texts, right-to-left within each block so indices stay valid.
	const byBlock = new Map<number, Array<{ start: number; end: number; mark: WordNoteMark }>>();
	for (const id of markSet) {
		const [blockS, startS, endS] = id.split(":").map(Number);
		const entry = entries.get(
			occurrences.find((o) => o.block === blockS && o.start === startS && o.end === endS)?.key ?? ""
		);
		if (!entry) continue;
		const mark: WordNoteMark = {
			block: blockS,
			start: startS,
			end: endS,
			surface: occurrences.find((o) => o.block === blockS && o.start === startS && o.end === endS)?.surface ?? entry.word,
			note: entry.note,
			author: entry.author,
			confirmed: entry.confirmed,
			key: entry.key,
		};
		let arr = byBlock.get(blockS);
		if (!arr) { arr = []; byBlock.set(blockS, arr); }
		arr.push({ start: startS, end: endS, mark });
	}

	const annotated = blocks.map((block, index) => {
		const arr = byBlock.get(index);
		if (!arr || arr.length === 0) return block;
		const sorted = arr.slice().sort((a, b) => b.start - a.start); // right to left
		let text = block.text;
		for (const m of sorted) {
			const before = text.slice(0, m.start);
			const after = text.slice(m.end);
			text = `${before}${m.mark.surface} (${m.mark.note})${after}`;
		}
		return { ...block, text };
	});

	return {
		blocks: annotated,
		marks: [...markSet].map((id) => {
			const [blockS, startS, endS] = id.split(":").map(Number);
			const entry = entries.get(
				occurrences.find((o) => o.block === blockS && o.start === startS && o.end === endS)?.key ?? ""
			)!;
			const occ = occurrences.find((o) => o.block === blockS && o.start === startS && o.end === endS)!;
			return { block: blockS, start: startS, end: endS, surface: occ.surface, note: entry.note, author: entry.author, confirmed: entry.confirmed, key: entry.key };
		}),
		distinctWords: distinctWords.size,
		totalOccurrences: markSet.size,
	};
}

/** Render one mark as `Word (note)` for the model (spec §4 step 5). */
export function renderMark(mark: WordNoteMark): string {
	return `${mark.surface} (${mark.note})`;
}

// ------------------------------------------------------------------
// Worker-owned glossary store (spec v0.1 §3.2).
//
// <dataDir>/word-notes/glossary.json, mirroring the memory subsystem's
// atomic-write discipline. A corrupt or missing file yields an empty
// glossary; writes are atomic (temp file + rename); no credentials are
// ever recorded.
// ------------------------------------------------------------------

export function glossaryPaths(dataDir: string): { dir: string; file: string } {
	const dir = path.join(dataDir, "word-notes");
	return { dir, file: path.join(dir, "glossary.json") };
}

export function ensureGlossaryDir(dataDir: string): void {
	fs.mkdirSync(glossaryPaths(dataDir).dir, { recursive: true });
}

/** Read the glossary. Missing or corrupt → empty glossary, never a failed session. */
export function loadGlossary(dataDir: string): GlossaryEntry[] {
	const { file } = glossaryPaths(dataDir);
	let raw: string | null = null;
	try {
		raw = fs.readFileSync(file, "utf-8");
	} catch {
		return [];
	}
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as any).entries)) return [];
		const entries = (parsed as any).entries.filter((e: any) => e && typeof e === "object" && typeof e.word === "string" && typeof e.note === "string");
		return entries.map((e: any) => ({
			word: String(e.word),
			key: String(e.word).toLowerCase(),
			note: String(e.note),
			author: e.author === "owner" ? "owner" : "agent",
			confirmed: e.author === "owner" ? true : Boolean(e.confirmed),
			createdAt: Number(e.createdAt) || Date.now(),
			updatedAt: Number(e.updatedAt) || Date.now(),
		}));
	} catch {
		return [];
	}
}

/** Persist the glossary atomically (temp file + rename), preserving all entries. */
export function saveGlossary(dataDir: string, entries: GlossaryEntry[]): void {
	ensureGlossaryDir(dataDir);
	writeAtomic(glossaryPaths(dataDir).file, JSON.stringify({ version: 1, entries }, null, 2));
}

/** Validate and add/update one entry. the owner’s entries always override agent
 * entries (spec §5); enforced in code, not by prompt. */
export function upsertEntry(dataDir: string, input: { word: string; note: string; author: "owner" | "agent" }): { ok: true; entry: GlossaryEntry } | { ok: false; reason: string } {
	const validated = validateEntry({ ...input });
	if (!validated.ok) return { ok: false, reason: validated.reason };
	const entry = validated.entry;

	const current = loadGlossary(dataDir);
	const existing = current.find((e) => e.key === entry.key);
	if (existing) {
		if (existing.author === "owner" && input.author === "agent") {
			return { ok: false, reason: "That word is defined by the owner; his note is kept." };
		}
		const merged: GlossaryEntry = { ...existing, word: entry.word, note: entry.note, author: entry.author, confirmed: false, updatedAt: Date.now() };
		const next = current.map((e) => (e.key === entry.key ? merged : e));
		saveGlossary(dataDir, next);
		return { ok: true, entry: merged };
	}
	const next = [...current, entry];
	saveGlossary(dataDir, next);
	return { ok: true, entry };
}

/** List all entries (Settings · Glossary UI). */
export function listGlossary(dataDir: string): GlossaryEntry[] {
	return loadGlossary(dataDir);
}

/** Confirm an agent guess (the owner-only action). */
export function confirmEntry(dataDir: string, key: string): { ok: true; entry: GlossaryEntry } | { ok: false; reason: string } {
	const current = loadGlossary(dataDir);
	const index = current.findIndex((e) => e.key === key);
	if (index === -1) return { ok: false, reason: "No such word in the glossary." };
	const entry = { ...current[index], confirmed: true, updatedAt: Date.now() };
	current[index] = entry;
	saveGlossary(dataDir, current);
	return { ok: true, entry };
}

/** Edit the note of any entry (the owner action). */
export function editEntry(dataDir: string, key: string, note: string): { ok: true; entry: GlossaryEntry } | { ok: false; reason: string } {
	const validated = validateEntry({ word: key, note, author: "owner" });
	if (!validated.ok) return { ok: false, reason: validated.reason };
	const current = loadGlossary(dataDir);
	const index = current.findIndex((e) => e.key === key);
	if (index === -1) return { ok: false, reason: "No such word in the glossary." };
	const entry: GlossaryEntry = { ...current[index], word: validated.entry.word, note: validated.entry.note, updatedAt: Date.now() };
	current[index] = entry;
	saveGlossary(dataDir, current);
	return { ok: true, entry };
}

/** Delete an entry (the owner action). */
export function deleteEntry(dataDir: string, key: string): { ok: true } | { ok: false; reason: string } {
	const current = loadGlossary(dataDir);
	const index = current.findIndex((e) => e.key === key);
	if (index === -1) return { ok: false, reason: "No such word in the glossary." };
	current.splice(index, 1);
	saveGlossary(dataDir, current);
	return { ok: true };
}

