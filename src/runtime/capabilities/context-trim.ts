/**
 * `trim_context` - semi-compaction the model drives itself.
 *
 * When a long tool-heavy turn fills the context, the model decides which tool
 * results it no longer needs (`drop`) and which ones it still needs in full
 * (`keep`). The decision is just a tool call in the transcript; the wire
 * projection (kernel/wire.ts) reads it on every request and stubs the dropped
 * results with their descriptive stubs. Nothing is deleted: the full output
 * stays in the lossless session and `recall_tool_output` brings it back.
 */

import type { Capability, CapabilityResult, JsonObject } from "../kernel/types.js";
import { buildToolOutputIndex } from "../kernel/wire.js";

export const TRIM_CONTEXT_NAME = "trim_context";

export interface ContextTrimOptions {
	/** The session transcript, for matching the ids the model names. */
	getMessages: () => unknown[];
}

export function createContextTrimCapability(options: ContextTrimOptions): Capability {
	return {
		name: TRIM_CONTEXT_NAME,
		label: "Trim context",
		description:
			"Free context space in a long tool-heavy turn by dropping tool results you no longer need, or protect ones you still need in full. Ids are the tool call ids (call_…) or the output ids shown in stubs (out_…). Dropped results are replaced by a short stub on the next request; the full output stays on disk and recall_tool_output <id> brings it back. Nothing in the conversation is deleted.",
		parameters: {
			type: "object",
			properties: {
				drop: { type: "array", items: { type: "string" }, description: "Tool result ids to drop from the context." },
				keep: { type: "array", items: { type: "string" }, description: "Tool result ids to keep in full even when context is tight." },
			},
			additionalProperties: false,
		},
		readOnly: true,
		async execute(_id, params): Promise<CapabilityResult> {
			const messages = options.getMessages() as never[];
			const entries = buildToolOutputIndex(messages);
			const known = new Set(entries.flatMap((entry) => [entry.toolCallId, entry.id]).filter(Boolean));
			const wanted = (value: unknown): string[] => (Array.isArray(value) ? value.map(String).filter(Boolean) : []);
			const drop = wanted(params.drop);
			const keep = wanted(params.keep);
			if (!drop.length && !keep.length) {
				return {
					content: [{ type: "text", text: "Pass drop:[ids] to free space or keep:[ids] to protect tool results." }],
					details: { ok: false } as unknown as JsonObject,
					isError: true,
				};
			}
			const matched = (ids: string[]): number => ids.filter((id) => known.has(id)).length;
			const missing = [...drop, ...keep].filter((id) => !known.has(id));
			const lines: string[] = [];
			if (drop.length) lines.push(`Dropping ${matched(drop)} of ${drop.length} tool result(s) from the next request. Full outputs stay on disk: recall_tool_output <id> brings one back.`);
			if (keep.length) lines.push(`Protecting ${matched(keep)} of ${keep.length} tool result(s) from automatic trimming.`);
			if (missing.length) lines.push(`Not found: ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? "…" : ""}.`);
			return {
				content: [{ type: "text", text: lines.join(" ") }],
				details: { ok: true, drop, keep } as unknown as JsonObject,
			};
		},
	};
}
