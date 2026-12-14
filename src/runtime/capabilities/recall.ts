/**
 * `recall_tool_output` — fetch a stored past tool output on demand.
 *
 * Completed-turn tool results are stubbed on the wire to save context
 * (see kernel/wire.ts). The full outputs stay lossless in the session
 * transcript; this read-only capability indexes them and returns one on
 * demand — by the stub's stable ID, or by keyword/topic search. It never
 * mutates the transcript or session.
 */

import type { Capability, CapabilityResult, JsonObject, TranscriptMessage } from "../kernel/types.js";
import { buildToolOutputIndex, findToolOutputs, type ToolOutputEntry } from "../kernel/wire.js";

/** How much stored output one recall returns (page further with `offset`). */
export const RECALL_CAP_CHARS = 4000;

export interface RecallCapabilityOptions {
	/** The current session's full (lossless) transcript messages. */
	getMessages: () => TranscriptMessage[];
}

function describeEntry(entry: ToolOutputEntry): string {
	const when = entry.timestamp ? ` · ${new Date(entry.timestamp).toISOString()}` : "";
	return `${entry.id} · ${entry.toolName} · ${entry.gist || "(empty)"} (${entry.chars.toLocaleString()} chars${when})`;
}

function renderEntry(entry: ToolOutputEntry, offset: number): CapabilityResult {
	const start = Math.max(0, Math.min(offset, entry.chars));
	const end = Math.min(entry.chars, start + RECALL_CAP_CHARS);
	const slice = entry.text.slice(start, end);
	const truncated = end < entry.chars;
	const note = truncated
		? `\n\n[Showing chars ${start}–${end} of ${entry.chars}. Call recall_tool_output again with id ${entry.id} and offset ${end} for more, or narrow the query.]`
		: start > 0
			? `\n\n[Showing chars ${start}–${end} of ${entry.chars}.]`
			: "";
	return {
		content: [{ type: "text", text: `${entry.text ? slice : "(empty output)"}${note}` }],
		details: {
			id: entry.id,
			toolName: entry.toolName,
			chars: entry.chars,
			offset: start,
			returnedChars: slice.length,
			truncated,
		} as unknown as JsonObject,
	};
}

export function createRecallToolOutputCapability(options: RecallCapabilityOptions): Capability {
	return {
		name: "recall_tool_output",
		label: "Recall tool output",
		description:
			"Fetch the exact stored output of an earlier tool call from this conversation. Older tool results are cleared from the prompt to save context (shown as stubs with an id); recall returns the real output (up to 4,000 chars per call, page with offset). RECALL when you need an exact fact from an earlier turn — a number, URL, quoted passage, or file listing you saw before. RE-RUN the original tool instead when you need fresh/current data or the underlying file or page may have changed. Search by keyword/topic, or pass the exact id from a stub.",
		parameters: {
			type: "object",
			properties: {
				id: { type: "string", description: "Exact output id from a stub, e.g. 'out_ab12cd34ef90'. Takes precedence over query." },
				query: { type: "string", description: "Keywords or topic to search stored outputs for, e.g. 'Pew Research AI attitudes' or a distinctive phrase from the output." },
				offset: { type: "number", description: "Character offset to start reading from (for paging a long output by id). Default 0." },
			},
			required: [],
			additionalProperties: false,
		},
		readOnly: true,
		async execute(_id, params): Promise<CapabilityResult> {
			const entries = buildToolOutputIndex(options.getMessages());
			const rawId = typeof params.id === "string" ? params.id.trim() : "";
			const query = typeof params.query === "string" ? params.query.trim() : "";
			const offset = Number.isFinite(Number(params.offset)) ? Math.max(0, Math.floor(Number(params.offset))) : 0;

			if (rawId) {
				const entry = entries.find((candidate) => candidate.id === rawId);
				if (!entry) {
					return {
						content: [{ type: "text", text: `No stored tool output with id ${rawId}. Call recall_tool_output without arguments to list recent outputs, or search with a query.` }],
						details: { ok: false, id: rawId } as unknown as JsonObject,
						isError: true,
					};
				}
				return renderEntry(entry, offset);
			}

			if (query) {
				const ranked = findToolOutputs(entries, query);
				if (!ranked.length) {
					return {
						content: [{ type: "text", text: `No stored tool output matches "${query}". Try different keywords, or call without arguments to list recent outputs. Re-run the original tool if the data may have changed.` }],
						details: { ok: false, query } as unknown as JsonObject,
						isError: true,
					};
				}
				const [top, ...rest] = ranked;
				const result = renderEntry(top, offset);
				if (rest.length) {
					const others = rest.slice(0, 5).map((entry) => `  ${describeEntry(entry)}`).join("\n");
					result.content = [{ type: "text" as const, text: `${result.content[0].type === "text" ? result.content[0].text : ""}\n\nOther matches (recall by id for the exact one):\n${others}` }];
					result.details = { ...(result.details as Record<string, unknown>), matches: ranked.length } as unknown as JsonObject;
				}
				return result;
			}

			if (!entries.length) {
				return {
					content: [{ type: "text", text: "No tool outputs are stored in this conversation yet." }],
					details: { ok: true, outputs: 0 } as unknown as JsonObject,
				};
			}
			const recent = [...entries].reverse().slice(0, 10);
			return {
				content: [{ type: "text", text: `Stored tool outputs, newest first (recall by id or search by query):\n${recent.map((entry) => `- ${describeEntry(entry)}`).join("\n")}` }],
				details: { ok: true, outputs: entries.length } as unknown as JsonObject,
			};
		},
	};
}
