/** Nightly, append-only MEMOIR.md, generated from today's notes + curated memory. */

import fs from "node:fs";
import path from "node:path";

import type { DreamModel, DreamRequest } from "./dream.js";
import { dailyPath, dayOf, estimateTokens, readFileSafe, writeAtomic } from "./file.js";
import { Bm25Index } from "./tokenise.js";

export const MEMOIR_FILENAME = "MEMOIR.md";
export const MEMOIR_EVALUATION_FILENAME = "MEMOIR_EVALUATION.jsonl";

export const MEMOIR_TEMPLATE = `## YYYY-MM-DD — [one-line title, ≤10 words, from today's notes]

**In one line:** [1-2 sentences: what today was, in plain words.]

### What happened
- [Fact from today's notes, with date/number/name copied exactly.]
- [Fact.]
- [Fact.]

### What I learned
- [Lesson or insight stated or directly implied in the notes. If none, write: None.]
- [Or: None.]

### Milestones
- [Completed, shipped, decided, or first-time event from the notes. If none, write: None.]

### Open threads
- [Unfinished item, with what is next and by when — only if a next step/date is in the notes or memory file.]
- [Carried over from an earlier entry? Say so: 'Still open from YYYY-MM-DD: …']

### Reflection
[2-4 sentences only. What today adds up to, in first person. Start interpretive sentences with 'Seems', 'Possibly', or 'I notice'. Do not introduce a new fact here.]`;

export const MEMOIR_SYSTEM_PROMPT = `You are the owner’s nightly memoir writer. You write one short, honest entry per day, in first person, from the notes below. You never invent, guess, or flatter.`;

export const MEMOIR_RULES = [
	"1. Use ONLY facts in <today_notes> or <memory>. If a fact is not there, do not write it.",
	"2. Copy names, dates and numbers exactly. Do not round, convert or 'improve' them.",
	"3. Do not quote anyone unless the quote is verbatim in the notes.",
	"4. Write the entry using exactly the headings in <template>. A section with nothing to say reads 'None.' — never invent content to fill it.",
	"5. Keep it to 200-300 words. No preamble, no sign-off, no emojis.",
	"6. Put interpretation only in Reflection, and mark it: 'Seems', 'Possibly', 'I notice'.",
	"7. Do NOT: praise the user, call the day 'amazing/productive/incredible', summarise the notes back verbatim, or add advice, gratitude lists, or next-day plans not in the notes.",
] as const;

const FULL_EXAMPLE_NOTES = `<memory>
- the owner prefers append-only memory records.
- MEMOIR.md is the local nightly journal.
</memory>
<today_notes>
# Daily note — 2026-12-01

- 2026-12-01 09:14Z the owner finished 3 template tests.
- 2026-12-01 10:02Z the owner decided append-only MEMOIR.md.
- 2026-12-01 11:30Z The retainer output had 2 invented dates in a test.
- 2026-12-01 14:20Z the owner corrected the retainer; 2 checks still fail.
- 2026-12-01 16:00Z the owner set the nightly run for 02:00.
</today_notes>`;

const FULL_EXAMPLE = `## 2026-12-01 — Retainer checks and memoir decision

**In one line:** the owner worked on retainer checks, corrected invented dates, and chose append-only MEMOIR.md.

### What happened
- the owner finished 3 template tests.
- The retainer output had 2 invented dates in a test.
- the owner corrected the retainer; 2 checks still fail.
- the owner set the nightly run for 02:00.

### What I learned
- Invented dates need a deterministic validator.

### Milestones
- the owner decided append-only MEMOIR.md.

### Open threads
- 2 checks still fail.

### Reflection
Seems the day was spent checking concrete memory behavior. I notice the remaining checks are narrower than the earlier failures. Possibly the next revision can address only those checks.`;

const SPARSE_EXAMPLE_NOTES = `<memory>
- the owner keeps memory local.
</memory>
<today_notes>
# Daily note — 2026-12-02

- 2026-12-02 08:03Z the owner checked the memory directory.
</today_notes>`;

const SPARSE_EXAMPLE = `## 2026-12-02 — Quiet memory check

**In one line:** the owner checked the memory directory; no other details were recorded.

### What happened
- the owner checked the memory directory.

### What I learned
None.

### Milestones
None.

### Open threads
None.

### Reflection
Seems no other events were recorded. I notice no additional details are in the notes.`;

export const MEMOIR_EXAMPLES = [
	{ labelledNotes: FULL_EXAMPLE_NOTES, output: FULL_EXAMPLE },
	{ labelledNotes: SPARSE_EXAMPLE_NOTES, output: SPARSE_EXAMPLE },
] as const;

export interface MemoirValidation {
	ok: boolean;
	failures: string[];
	checks: Record<string, boolean>;
	wordCount: number;
}

const FIXED_HEADINGS = ["### What happened", "### What I learned", "### Milestones", "### Open threads", "### Reflection"] as const;
const BANNED_FILLER = [
	"amazing", "incredible", "productive day", "great job", "well done", "in conclusion", "overall", "amazing day", "incredible day",
	"great progress", "proud of you", "proud of", "excellent work", "nice work", "keep it up", "gratitude list", "grateful for everything",
	"inspiring day", "rewarding day", "meaningful day", "fruitful day", "successfully", "accomplished a lot",
] as const;

const COMMON_CAPITALIZED = new Set([
	"A", "An", "And", "As", "At", "But", "By", "For", "From", "I", "If", "In", "Into", "It", "Its", "No", "None", "Not", "On", "Or", "Our",
	"Possibly", "Seems", "She", "He", "They", "Them", "The", "Their", "Then", "There", "These", "This", "Those", "To", "Today", "We", "What",
	"When", "Where", "Which", "Who", "With", "You", "Your",
]);

function trimBlankEdges(lines: string[]): string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && !(lines[start] ?? "").trim()) start += 1;
	while (end > start && !(lines[end - 1] ?? "").trim()) end -= 1;
	return lines.slice(start, end);
}

function words(text: string): string[] { return String(text ?? "").trim().match(/\S+/g) ?? []; }
export function countMemoirWords(text: string): number { return words(text).length; }

function sentences(text: string): string[] {
	const compact = String(text ?? "").replace(/\s+/g, " ").trim();
	if (!compact) return [];
	if (compact === "None.") return ["None."];
	return (compact.match(/[^.!?]+(?:[.!?]+(?=\s|$)|$)/g) ?? []).map((value) => value.trim()).filter(Boolean);
}

function properNounRegex(): RegExp { return /\b(?:[A-Z][a-zA-Z0-9'’_-]*|[A-Z]{2,})\b/g; }
function properNouns(text: string): string[] { return [...String(text ?? "").matchAll(properNounRegex())].map((match) => match[0]); }
function dateTokens(text: string): string[] { return [...String(text ?? "").matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map((match) => match[0]); }
function numberTokens(text: string): string[] { return [...String(text ?? "").matchAll(/\b\d+(?:[.,]\d+)*\b/g)].map((match) => match[0]); }
function dateRegex(): RegExp { return /\b\d{4}-\d{2}-\d{2}\b/g; }
function sourceContains(source: string, token: string): boolean { return source.includes(token); }

function quotedSegments(text: string): string[] {
	const out: string[] = [];
	for (const match of String(text ?? "").matchAll(/"([^"\n]+)"|“([^”\n]+)”|'([^'\n]+)'/g)) out.push(match[1] ?? match[2] ?? match[3] ?? "");
	return out.filter(Boolean);
}

function exampleSource(): string { return MEMOIR_EXAMPLES.map((example) => `${example.labelledNotes}\n${example.output}`).join("\n"); }

function renderedScanText(rendered: string): string {
	const lines = String(rendered ?? "").split(/\r?\n/);
	const out: string[] = [];
	for (let index = 0; index < lines.length; index += 1) {
		const raw = lines[index] ?? "";
		if (index === 0) { out.push(raw.replace(/^##\s+/, "")); continue; }
		if (/^#{2,6}\s/.test(raw)) continue;
		if (raw.startsWith("**In one line:**")) { out.push(raw.slice("**In one line:**".length)); continue; }
		if (raw.trim().startsWith("- ")) { out.push(raw.trim().slice(2)); continue; }
		if (raw.trim() === "None.") { out.push(raw); continue; }
		if (!raw.trim()) continue;
		out.push(raw);
	}
	return out.join("\n");
}

function sectionBody(rendered: string, heading: string, nextHeading: string | null): string[] {
	const lines = rendered.split(/\r?\n/);
	const start = lines.findIndex((line) => line === heading);
	if (start === -1) return [];
	let end = lines.length;
	if (nextHeading) {
		const found = lines.findIndex((line, index) => index > start && line === nextHeading);
		if (found !== -1) end = found;
	}
	return trimBlankEdges(lines.slice(start + 1, end));
}

function parseBulletsOrNone(body: string[]): { kind: "none" | "bullets" | "invalid"; bullets: string[] } {
	if (body.length === 1 && body[0]?.trim() === "None.") return { kind: "none", bullets: [] };
	if (body.length === 0) return { kind: "invalid", bullets: [] };
	if (body.every((line) => line.trim().startsWith("- ") && line.trim().slice(2).trim().length > 0)) {
		return { kind: "bullets", bullets: body.map((line) => line.trim().slice(2).trim()) };
	}
	return { kind: "invalid", bullets: [] };
}

function checkBullets(body: string[], max: number, requiredMinimumWhenNotNone = 0): boolean {
	const parsed = parseBulletsOrNone(body);
	if (parsed.kind === "none") return true;
	if (parsed.kind === "invalid") return false;
	return parsed.bullets.length >= requiredMinimumWhenNotNone && parsed.bullets.length <= max;
}

function checkHappened(body: string[]): boolean {
	if (body.length === 1 && body[0]?.trim() === "None.") return true;
	return checkBullets(body, 6, 3);
}

function reflectionNewProperNouns(rendered: string): string[] {
	const reflection = sectionBody(rendered, "### Reflection", null);
	if (reflection.length === 1 && reflection[0]?.trim() === "None.") return [];
	const before = sectionBody(rendered, "### What happened", "### What I learned")
		.concat(sectionBody(rendered, "### What I learned", "### Milestones"))
		.concat(sectionBody(rendered, "### Milestones", "### Open threads"))
		.concat(sectionBody(rendered, "### Open threads", "### Reflection"));
	const above = new Set(before.join("\n").match(properNounRegex()) ?? []);
	return properNouns(reflection.join("\n")).filter((name) => !above.has(name) && !COMMON_CAPITALIZED.has(name));
}

export interface ValidateMemoirOptions {
	source?: string;
	todayNotes?: string;
	memory?: string;
	day?: string;
	examples?: string;
}

export function validateMemoir(rendered: string, options: ValidateMemoirOptions = {}): MemoirValidation {
	const text = String(rendered ?? "").trim();
	const lines = text.split(/\r?\n/);
	const checks: Record<string, boolean> = {};
	const failures: string[] = [];
	const wordCount = countMemoirWords(text);
	const source = [options.source ?? "", options.todayNotes ?? "", options.memory ?? ""].join("\n");
	const allowedSource = `${source}\n${options.examples ?? exampleSource()}`;

	const titleMatch = /^##\s+(\d{4}-\d{2}-\d{2})\s+—\s+(.+)$/.exec(lines[0] ?? "");
	const title = titleMatch?.[2]?.trim() ?? "";
	checks.title = !!titleMatch && title.length > 0 && words(title).length <= 10;
	if (!checks.title) failures.push("Title must be '## YYYY-MM-DD — one-line title' with non-empty title of at most 10 words.");
	if (checks.title && options.day && titleMatch?.[1] !== options.day) { checks.title = false; failures.push(`Title date must be ${options.day}.`); }

	const headingLines = lines.filter((line) => /^#{1,6}\s/.test(line));
	checks.headingsExact = lines[0]?.startsWith("## ") === true
		&& headingLines.length === FIXED_HEADINGS.length + 1
		&& FIXED_HEADINGS.every((heading, index) => headingLines[index + 1] === heading);
	if (!checks.headingsExact) failures.push("Headings must be exactly the templated headings, in order, with no extras.");

	const whatHappenedAt = lines.findIndex((line) => line === "### What happened");
	const inOneLineAt = lines.findIndex((line) => line.startsWith("**In one line:**"));
	const inOneLineBody = inOneLineAt === -1 ? "" : (lines[inOneLineAt] ?? "").replace(/^\*\*In one line:\*\*\s*/, "").trim();
	const inOneLineCount = sentences(inOneLineBody).length;
	checks.oneLineSentences = inOneLineAt === whatHappenedAt - 2
		&& inOneLineBody.length > 0
		&& inOneLineBody !== "None."
		&& inOneLineCount >= 1
		&& inOneLineCount <= 2
		&& lines[inOneLineAt - 1]?.trim() === ""
		&& lines[whatHappenedAt - 1]?.trim() === "";
	if (!checks.oneLineSentences) failures.push("In one line must contain 1-2 plain sentences immediately after title.");

	const happened = sectionBody(text, "### What happened", "### What I learned");
	const learned = sectionBody(text, "### What I learned", "### Milestones");
	const milestones = sectionBody(text, "### Milestones", "### Open threads");
	const openThreads = sectionBody(text, "### Open threads", "### Reflection");
	checks.sectionCaps = checkHappened(happened) && checkBullets(learned, 3) && checkBullets(milestones, 3) && checkBullets(openThreads, 4);
	if (!checks.sectionCaps) failures.push("Section shapes/caps failed: What happened 3-6 or None.; learned 0-3; milestones 0-3; open threads 0-4; bullets/None.");
	checks.sectionShapes = checks.sectionCaps;

	const reflection = sectionBody(text, "### Reflection", null);
	const reflectionText = reflection.join("\n").trim();
	const reflectionSentences = reflectionText === "None." ? [] : sentences(reflectionText);
	checks.reflectionLength = reflectionText === "None." || (reflectionSentences.length >= 1 && reflectionSentences.length <= 4);
	if (!checks.reflectionLength) failures.push("Reflection must contain at most 4 sentences (2-4 normally; None. if empty).");
	const newProperNouns = reflectionNewProperNouns(text);
	checks.reflectionNoNewProperNouns = newProperNouns.length === 0;
	if (!checks.reflectionNoNewProperNouns) failures.push(`Reflection proper noun(s) not in bullets above: ${newProperNouns.join(", ")}.`);

	const lastReflectionSentence = reflectionSentences.at(-1) ?? "";
	const signoff = /(?:^|\s)(?:a signoff|signoff|sign-off|done|regards|sincerely|thanks|thank you|best regards|hope this helps|let me know)\.?$/i.test(lastReflectionSentence.trim());
	checks.noSignoff = !signoff;
	if (!checks.noSignoff) failures.push("No preamble before title and no sign-off after Reflection.");

	checks.wordCount = wordCount >= 120 && wordCount <= 320;
	if (!checks.wordCount) failures.push(`Word count ${wordCount}; required 120-320, sparse days allowed below 200.`);

	const scanText = renderedScanText(text);
	const sourcePlusDay = `${allowedSource}\n${options.day ?? titleMatch?.[1] ?? ""}`;
	const outputDates = dateTokens(scanText);
	const outputNumbers = numberTokens(scanText.replace(dateRegex(), " "));
	const outputNames = properNouns(scanText);
	checks.provenance = outputDates.every((token) => sourceContains(sourcePlusDay, token))
		&& outputNumbers.every((token) => sourceContains(sourcePlusDay, token))
		&& outputNames.every((name) => COMMON_CAPITALIZED.has(name) || sourceContains(sourcePlusDay, name));
	if (!checks.provenance) failures.push("Provenance failed: every number/date/name must appear in <today_notes> or <memory>; entry date + example words are allowed.");
	checks.quotesVerbatim = quotedSegments(scanText).every((quote) => sourceContains(sourcePlusDay, quote));
	if (!checks.quotesVerbatim) failures.push("Quotes must be verbatim in <today_notes> or <memory> (or permitted example words).");

	const lower = text.toLowerCase();
	const banned = BANNED_FILLER.filter((phrase) => lower.includes(phrase));
	checks.bannedFiller = banned.length === 0;
	if (!checks.bannedFiller) failures.push(`Banned filler: ${banned.join(", ")}.`);

	return { ok: failures.length === 0, failures, checks, wordCount };
}

export function buildMemoirPrompt(options: { day: string; memory: string; todayNotes: string; recentEntries?: string[]; template?: string }): string {
	const data: string[] = [`<memory>\n${options.memory}\n</memory>`, `<today_notes>\n${options.todayNotes}\n</today_notes>`];
	const recent = (options.recentEntries ?? []).slice(-2);
	if (recent.length > 0) data.push(`<recent_entries>\n${recent.join("\n\n")}\n</recent_entries>`);
	const template = (options.template ?? MEMOIR_TEMPLATE).replace("## YYYY-MM-DD", `## ${options.day}`);
	return [
		...data,
		"",
		MEMOIR_RULES.join("\n"),
		"",
		`<template>\n${template}\n</template>`,
		"",
		`Write only one complete entry for ${options.day}. Replace title placeholder with one-line title, ≤10 words, from today's notes. Output nothing before ## title and nothing after Reflection.`,
	].join("\n");
}

export function selectMemoirMemory(memory: string, todayNotes: string, capTokens = 800): string {
	const verbatim = String(memory ?? "");
	if (estimateTokens(verbatim) <= capTokens) return verbatim;
	if (!todayNotes.trim()) return "";

	const lines = verbatim.split(/\r?\n/);
	const bullets: { id: string; originalIndex: number; line: string; heading: string }[] = [];
	let heading = "";
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		if (/^#{1,6}\s/.test(line)) heading = line;
		if (!/^\s*-\s+/.test(line)) continue;
		bullets.push({ id: `m${bullets.length}`, originalIndex: index, line, heading });
	}
	if (bullets.length === 0) return "";
	const index = new Bm25Index(bullets.map((entry) => ({ id: entry.id, text: entry.line })));
	const ranked = index.search(todayNotes, bullets.length).map((hit) => hit.id);
	const chosen = new Set<string>();
	let rendered = "";
	for (const id of ranked) {
		const trial = renderSelectedMemory(lines, bullets, new Set([...chosen, id]));
		if (estimateTokens(trial) > capTokens && chosen.size > 0) break;
		chosen.add(id);
		rendered = trial;
		if (estimateTokens(rendered) >= capTokens) break;
	}
	return chosen.size > 0 ? rendered : "";
}

function renderSelectedMemory(lines: string[], bullets: { id: string; originalIndex: number; heading: string }[], chosen: Set<string>): string {
	const idAtLine = new Map<number, string>();
	for (const bullet of bullets) idAtLine.set(bullet.originalIndex, bullet.id);
	const byId = new Map(bullets.map((bullet) => [bullet.id, bullet]));
	const out: string[] = [];
	let lastHeading = "";
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		if (/^#{1,6}\s/.test(line)) { lastHeading = line; continue; }
		const id = idAtLine.get(index);
		if (!id || !chosen.has(id)) continue;
		const bullet = byId.get(id);
		if (bullet?.heading && bullet.heading !== lastHeading) out.push("", bullet.heading);
		out.push(line);
	}
	return trimBlankEdges(out).join("\n");
}

export function readMemoirEntries(memoirPath: string, limit = 2): string[] {
	const raw = readFileSafe(memoirPath);
	if (!raw) return [];
	const entries: string[] = [];
	let current: string[] | null = null;
	for (const line of raw.split(/\r?\n/)) {
		if (line.startsWith("## ")) { if (current) entries.push(trimBlankEdges(current).join("\n")); current = [line]; continue; }
		if (current) current.push(line);
	}
	if (current) entries.push(trimBlankEdges(current).join("\n"));
	return entries.slice(-Math.max(0, limit));
}

export function appendMemoirEntry(memoirPath: string, rendered: string, needsReview = false): void {
	const body = rendered.trim();
	if (!body && !needsReview) throw new Error("Cannot append an empty memoir entry.");
	const marked = body ? (needsReview ? `${body}\n\n<!-- needs review -->` : body) : "<!-- needs review -->";
	const existed = fs.existsSync(memoirPath) && (readFileSafe(memoirPath) ?? "").length > 0;
	if (!existed) { fs.mkdirSync(path.dirname(memoirPath), { recursive: true }); fs.writeFileSync(memoirPath, `# Memoir\n\n${marked}\n`, "utf-8"); return; }
	const current = readFileSafe(memoirPath) ?? "";
	const separator = current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
	fs.appendFileSync(memoirPath, `${separator}${marked}\n`, "utf-8");
}

async function modelComplete(model: DreamModel, request: DreamRequest): Promise<string> { return (await model.complete(request)).text; }

export async function generateAndAppendMemoir(options: { memoryDir: string; day?: string; model: DreamModel; signal?: AbortSignal; append?: boolean }): Promise<{
	text: string; needsReview: boolean; attempts: number; firstTryPassed: boolean; failedChecks: string[]; wordCount: number; day: string; appended: boolean; evaluationPath: string;
}> {
	const day = options.day ?? dayOf();
	const memoryDir = options.memoryDir;
	const memorySource = readFileSafe(path.join(memoryDir, "MEMORY.md")) ?? "";
	const todayNotes = readFileSafe(dailyPath(memoryDir, day)) ?? "";
	const memory = selectMemoirMemory(memorySource, todayNotes, 800);
	const memoirPath = path.join(memoryDir, MEMOIR_FILENAME);
	const originalPrompt = buildMemoirPrompt({ day, memory, todayNotes, recentEntries: readMemoirEntries(memoirPath, 2) });
	const examples = [
		{ role: "user" as const, content: MEMOIR_EXAMPLES[0].labelledNotes }, { role: "assistant" as const, content: MEMOIR_EXAMPLES[0].output },
		{ role: "user" as const, content: MEMOIR_EXAMPLES[1].labelledNotes }, { role: "assistant" as const, content: MEMOIR_EXAMPLES[1].output },
	];
	const validationSource = { source: memorySource, todayNotes, memory, day };
	const request: DreamRequest = { system: MEMOIR_SYSTEM_PROMPT, prompt: originalPrompt, examples, maxTokens: 600, think: false, signal: options.signal, temperature: 0.4, topP: 0.9 };

	const firstDraft = (await modelComplete(options.model, request)).trim();
	const firstCheck = validateMemoir(firstDraft, validationSource);
	let finalDraft = firstDraft;
	let finalCheck = firstCheck;
	let attempts = 1;

	if (!firstCheck.ok) {
		const retryPrompt = `${originalPrompt}\n\nPrevious draft failed: ${firstCheck.failures.join("; ")}. Rewrite, keeping only facts from the notes.`;
		const secondDraft = (await modelComplete(options.model, { ...request, prompt: retryPrompt })).trim();
		const secondCheck = validateMemoir(secondDraft, validationSource);
		attempts = 2;
		if (secondCheck.ok) { finalDraft = secondDraft; finalCheck = secondCheck; }
		else { const useFirst = firstCheck.failures.length <= secondCheck.failures.length; finalDraft = useFirst ? firstDraft : secondDraft; finalCheck = useFirst ? firstCheck : secondCheck; }
	}

	const output = finalDraft;
	const needsReview = !finalCheck.ok;
	if (options.append !== false) appendMemoirEntry(memoirPath, output, needsReview); // empty output appends review marker after two failed attempts

	const evaluationPath = path.join(memoryDir, MEMOIR_EVALUATION_FILENAME);
	if (options.append !== false) {
		const evaluation = { day, validatorPassedFirstTry: firstCheck.ok, attempts, validatorPassed: finalCheck.ok, needsReview, failedChecks: finalCheck.failures, wordCount: countMemoirWords(output), humanVerdict: null };
		fs.mkdirSync(memoryDir, { recursive: true });
		fs.appendFileSync(evaluationPath, `${JSON.stringify(evaluation)}\n`, "utf-8");
	}
	return { text: output, needsReview, attempts, firstTryPassed: firstCheck.ok, failedChecks: finalCheck.failures, wordCount: countMemoirWords(output), day, appended: options.append !== false, evaluationPath };
}

// ---------------------------------------------------------------- scheduler

export interface MemoirState { lastRunDay?: string | null; lastRunAt?: string | null }
export interface MemoirScheduler { tick(now?: Date): Promise<boolean>; start(): void; stop(): void; runOnce(day: string): Promise<boolean> }

export function localDay(when: Date): string { const pad = (n: number) => String(n).padStart(2, "0"); return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`; }
export function latestMemoirSchedule(now: Date, scheduledHour = 2): Date { const slot = new Date(now); slot.setHours(scheduledHour, 0, 0, 0); if (slot.getTime() > now.getTime()) slot.setDate(slot.getDate() - 1); return slot; }
export function memoirDue(now: Date, state: MemoirState, scheduledHour = 2): string | null {
	const scheduledDay = localDay(latestMemoirSchedule(now, scheduledHour));
	const lastRunDay = state.lastRunDay ?? null;
	if (lastRunDay === scheduledDay) return null;
	if (lastRunDay && lastRunDay > scheduledDay) return null;
	return scheduledDay;
}

function readMemoirState(stateFile: string): MemoirState { try { return JSON.parse(fs.readFileSync(stateFile, "utf-8")) as MemoirState; } catch { return {}; } }
function writeMemoirState(stateFile: string, patch: MemoirState): void { const old = readMemoirState(stateFile); fs.mkdirSync(path.dirname(stateFile), { recursive: true }); writeAtomic(stateFile, `${JSON.stringify({ ...old, ...patch }, null, 2)}\n`); }

function acquireMemoirLock(lockFile: string): (() => void) | null {
	fs.mkdirSync(path.dirname(lockFile), { recursive: true });
	let fd: number | null = null;
	try { fd = fs.openSync(lockFile, "wx"); } catch {
		try { if (Date.now() - fs.statSync(lockFile).mtimeMs > 10 * 60_000) { fs.unlinkSync(lockFile); fd = fs.openSync(lockFile, "wx"); } } catch { /* owned elsewhere */ }
	}
	if (fd === null) return null;
	try { fs.writeSync(fd, `${process.pid}\n${new Date().toISOString()}\n`); } catch { /* lock still owns */ }
	let released = false;
	return () => { if (released) return; released = true; try { fs.closeSync(fd); } catch { /* closed */ } try { fs.unlinkSync(lockFile); } catch { /* removed */ } };
}

export function createMemoirScheduler(options: { memoryDir: string; model: () => DreamModel | null; run: (day: string, model: DreamModel) => Promise<void>; scheduledHour?: number; intervalMs?: number; stateFile?: string; lockFile?: string; log?: (message: string) => void; now?: () => Date }): MemoirScheduler {
	const scheduledHour = options.scheduledHour ?? 2;
	const intervalMs = options.intervalMs ?? 5 * 60_000;
	const stateFile = options.stateFile ?? path.join(options.memoryDir, "memoir-state.json");
	const lockFile = options.lockFile ?? path.join(options.memoryDir, "memoir.lock");
	const log = options.log ?? (() => undefined);
	const nowFn = options.now ?? (() => new Date());
	let timer: ReturnType<typeof setInterval> | null = null;
	let running = false;
	let stopped = false;

	async function runOnce(day: string): Promise<boolean> {
		if (running || stopped) return false;
		const state = readMemoirState(stateFile);
		if (state.lastRunDay === day || (state.lastRunDay && state.lastRunDay > day)) return false;
		const model = options.model();
		if (!model) { log("memoir skipped: no existing local dream model is selected"); return false; }
		running = true;
		let release: (() => void) | null = null;
		try {
			release = acquireMemoirLock(lockFile);
			if (!release) return false;
			const rechecked = readMemoirState(stateFile);
			if (rechecked.lastRunDay === day || (rechecked.lastRunDay && rechecked.lastRunDay > day)) return false;
			await options.run(day, model);
			writeMemoirState(stateFile, { lastRunDay: day, lastRunAt: nowFn().toISOString() });
			return true;
		} catch (error) { log(`memoir failed for ${day}: ${error instanceof Error ? error.message : String(error)}`); return false; }
		finally { release?.(); running = false; }
	}

	async function tick(now = nowFn()): Promise<boolean> { if (running || stopped) return false; const dueDay = memoirDue(now, readMemoirState(stateFile), scheduledHour); return dueDay ? runOnce(dueDay) : false; }
	return {
		tick, runOnce,
		start() { if (timer || stopped) return; void tick(); timer = setInterval(() => { void tick(); }, intervalMs); timer.unref?.(); },
		stop() { stopped = true; if (timer) clearInterval(timer); timer = null; },
	};
}
