/**
 * Markdown authoring capabilities: `markdown_create` and `markdown_edit`.
 *
 * Ramo already RECEIVES markdown as context (MarkItDown conversion of
 * PDF/Office attachments on every frontend). These tools close the other
 * direction: the model can deliberately author structured .md documents —
 * reports, notes, docs — as real files in the workspace, on any frontend
 * (the capability set is the shared kernel's, so desktop, web and Discord
 * all get it).
 *
 * Implementation is composition, not duplication: creation delegates to
 * the existing `write` capability and edits to the existing `edit`
 * capability, so project-folder confinement, the per-file mutation queue,
 * permission checks and diffs behave exactly like the file tools. The
 * markdown layer only adds: the .md/.markdown extension contract, a
 * refuse-to-clobber default on create, and light structure stats in the
 * result details.
 */

import fs from "node:fs";
import type { Capability, CapabilityResult, JsonObject } from "../kernel/types.js";
import { createEditCapability, createWriteCapability } from "./files.js";
import { checkProjectPath } from "./host-guard.js";

/** The most markdown one create call may write (a deliberate document, not a dump). */
const MAX_MARKDOWN_CHARS = 1_000_000;

const MARKDOWN_EXT = /\.(md|markdown)$/i;

/** Gate a markdown path: must be .md/.markdown and inside the project folder. */
function markdownGate(cwd: string, rawPath: unknown): { resource: string } {
	const value = String(rawPath ?? "");
	if (!MARKDOWN_EXT.test(value)) {
		throw new Error(`Markdown tools only work on .md or .markdown files, not: ${value || "(empty path)"}. Use the write/edit tools for other files.`);
	}
	const gate = checkProjectPath(value, cwd);
	if (!gate.allowed) throw new Error(gate.reason ?? "Writes are limited to the project folder.");
	return { resource: gate.resource };
}

/** A result's details as a plain record to merge our markdown fields into. */
function detailsRecord(details: unknown): Record<string, unknown> {
	return details && typeof details === "object" && !Array.isArray(details)
		? { ...(details as Record<string, unknown>) }
		: {};
}

/** Light-touch structure readback for the result details (never a gate). */
function structureStats(content: string): JsonObject {
	const lines = content.split(/\r?\n/);
	const headings = lines.filter((line) => /^#{1,6}\s+\S/.test(line)).length;
	const hasTable = /\|[^\n]*\|\s*\n\s*\|?[\s:|-]+\|/.test(content);
	const listItems = lines.filter((line) => /^\s*([-*+]|\d+[.)])\s+\S/.test(line)).length;
	return { markdown: true, headings, hasTable, listItems, characters: content.length };
}

/** `markdown_create`: write a new .md file (or replace one only when asked). */
export function createMarkdownCreateCapability(cwd: string): Capability {
	const write = createWriteCapability(cwd);
	return {
		name: "markdown_create",
		label: "Create markdown file",
		description:
			"Create a structured Markdown (.md) file in the workspace — reports, notes and documents Ramo authors deliberately, with headings, lists and tables. Content is written verbatim as Markdown. Fails if the file already exists unless overwrite is true; use markdown_edit for targeted changes to an existing file, and the plain write tool for code or non-markdown files.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string", description: "Path of the .md file to create, e.g. 'notes/retro.md' (relative to the workspace, or absolute inside it)" },
				content: { type: "string", description: "The full Markdown content. Prefer a leading '# Title' heading and real Markdown structure (headings, lists, tables) over plain paragraphs." },
				overwrite: { type: "boolean", description: "Replace the file when it already exists. Default false: creation refuses to clobber an existing .md file." },
			},
			required: ["path", "content"],
			additionalProperties: false,
		},
		readOnly: false,
		async execute(id, params, signal): Promise<CapabilityResult> {
			const rawPath = String(params.path ?? "");
			const gate = markdownGate(cwd, rawPath);
			const content = String(params.content ?? "");
			if (!content.trim()) throw new Error("markdown_create needs non-empty Markdown content.");
			if (content.length > MAX_MARKDOWN_CHARS) {
				throw new Error(`Markdown content is ${content.length} characters; the limit for one markdown_create call is ${MAX_MARKDOWN_CHARS}. Split the document or write it in parts with markdown_edit.`);
			}
			if (params.overwrite !== true && fs.existsSync(gate.resource)) {
				throw new Error(`Markdown file already exists: ${rawPath}. Read it and use markdown_edit for targeted changes, or call markdown_create again with overwrite: true to replace it completely.`);
			}
			const result = await write.execute(id, { path: rawPath, content }, signal);
			return {
				...result,
				content: [{ type: "text", text: `${String(result.content[0]?.type === "text" ? result.content[0].text : "Markdown file written.")} (${structureStats(content).headings} heading(s)${structureStats(content).hasTable ? ", table(s)" : ""}, ${structureStats(content).listItems} list item(s))` }],
				details: { ...detailsRecord(result.details), ...structureStats(content), overwritten: params.overwrite === true } as unknown as JsonObject,
			};
		},
	};
}

/** `markdown_edit`: targeted replacements inside an existing .md file. */
export function createMarkdownEditCapability(cwd: string): Capability {
	const edit = createEditCapability(cwd);
	return {
		name: "markdown_edit",
		label: "Edit markdown file",
		description:
			"Edit an existing Markdown (.md) file with targeted exact-text replacements, keeping the document's structure. Every edits[].oldText must match a unique region of the original file; merge nearby changes into one edit instead of overlapping replacements. Use markdown_create to write a whole new document.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string", description: "Path of the .md file to edit (relative or absolute, inside the workspace)" },
				edits: {
					type: "array",
					description: "One or more targeted replacements, matched against the original file. Keep surrounding Markdown (heading markers, table pipes) intact in both oldText and newText.",
					items: {
						type: "object",
						properties: {
							oldText: { type: "string", description: "Exact existing Markdown text to replace. Must be unique in the file." },
							newText: { type: "string", description: "Replacement Markdown text." },
						},
						required: ["oldText", "newText"],
						additionalProperties: false,
					},
				},
			},
			required: ["path", "edits"],
			additionalProperties: false,
		},
		readOnly: false,
		async execute(id, params, signal): Promise<CapabilityResult> {
			markdownGate(cwd, params.path);
			const result = await edit.execute(id, params, signal);
			return {
				...result,
				details: { ...detailsRecord(result.details), markdown: true } as unknown as JsonObject,
			};
		},
	};
}

/** Both markdown authoring capabilities for the shared kernel surface. */
export function createMarkdownCapabilities(cwd: string): Capability[] {
	return [createMarkdownCreateCapability(cwd), createMarkdownEditCapability(cwd)];
}
