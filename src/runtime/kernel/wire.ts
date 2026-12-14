/**
 * Conversion between the Ramo transcript and the OpenAI-compatible wire format.
 *
 * The local gateway accepts the OpenAI chat-completions shape, so the transcript is
 * translated here. Derived from Pi 1.4.0's message transformation
 * (`third_party/pi/packages/ai/src/api/transform-messages.ts` and
 * `openai-completions.ts`, MIT licensed, Copyright (c) 2025 Mario Zechner), with
 * Ramo's own vocabulary and without the provider-specific branches.
 */

import { createHash } from "node:crypto";
import type { TranscriptMessage, WireContentPart, WireMessage, WireToolCall } from "./types.js";

/** The provider fields that may carry reasoning on an assistant message. */
const REASONING_FIELDS = new Set(["reasoning_content", "reasoning", "reasoning_text"]);

/**
 * Rolling observation masking (pre-stage). When estimated prompt tokens exceed
 * 70% of n_ctx, older tool results are masked in the SERIALIZED wire output
 * only; KernelHost.transcript stays lossless in memory/disk. auto_compaction
 * (app/work/generation.cjs, UNCHANGED) remains the second-stage fallback.
 */
const MASK_THRESHOLD = 0.7;
const TOOL_KEEP = 3; // keep the most recent K tool results unmasked
const DEFAULT_N_CTX = 65536;
const PRUNE_MIN_CHARS = 200; // Hermes: only prune tool results longer than this.
const PRUNE_HEAD = 3; // protect system + first exchange; PRUNED tool stubs never re-pruned.
const PRUNED_TOOL_PLACEHOLDER = "[Old tool output cleared to save context space]";

/** The `role==='tool'` message name for the masked stub. */
function toolNameOf(message: Extract<TranscriptMessage, { role: "toolResult" }>): string {
	return message.toolName || "tool";
}

/**
 * Stable ID for a stored tool output, derived from its call id, timestamp,
 * tool and content prefix — identical whether computed from the full
 * transcript (recall lookup) or a post-compaction slice (wire stub), so a
 * stub's id always resolves later.
 */
export function toolOutputId(message: Extract<TranscriptMessage, { role: "toolResult" }>): string {
	const text = messageText(message);
	const basis = `${message.toolCallId || ""}|${message.timestamp || 0}|${toolNameOf(message)}|${text.length}|${text.slice(0, 200)}`;
	return `out_${createHash("sha256").update(basis).digest("hex").slice(0, 12)}`;
}

/** One-line gist of a tool output for stubs/index listings. */
export function toolOutputGist(text: string): string {
	const collapsed = String(text || "").replace(/\s+/g, " ").trim();
	if (!collapsed) return "";
	// JSON outputs (search/fetch): surface the human-meaningful field.
	if (collapsed.startsWith("{")) {
		try {
			const parsed = JSON.parse(collapsed) as Record<string, unknown>;
			const query = typeof parsed.query === "string" ? parsed.query : "";
			const title = typeof parsed.title === "string" ? parsed.title : "";
			if (query) return `query: ${query}`.slice(0, 120);
			if (title) return title.slice(0, 120);
		} catch { /* fall through to the raw excerpt */ }
	}
	return collapsed.length > 120 ? `${collapsed.slice(0, 117)}…` : collapsed;
}

/** Descriptive stub for a cleared tool output: what it was + how to recall it. */
export function toolOutputStub(message: Extract<TranscriptMessage, { role: "toolResult" }>): string {
	const gist = toolOutputGist(messageText(message));
	return `${PRUNED_TOOL_PLACEHOLDER} Was ${toolNameOf(message)}${gist ? `: ${gist}` : ""} (id: ${toolOutputId(message)}). Recall exact output with recall_tool_output.`;
}

/** One indexed stored tool output, for recall lookup. */
export interface ToolOutputEntry {
	id: string;
	toolName: string;
	gist: string;
	text: string;
	toolCallId: string;
	timestamp: number;
	chars: number;
}

/** Index every tool result in a transcript (the lossless on-disk history). */
export function buildToolOutputIndex(messages: TranscriptMessage[]): ToolOutputEntry[] {
	const entries: ToolOutputEntry[] = [];
	for (const message of messages) {
		if (message.role !== "toolResult") continue;
		const text = messageText(message);
		entries.push({
			id: toolOutputId(message),
			toolName: toolNameOf(message),
			gist: toolOutputGist(text),
			text,
			toolCallId: message.toolCallId || "",
			timestamp: message.timestamp || 0,
			chars: text.length,
		});
	}
	return entries;
}

/** Rank indexed outputs for a keyword query: total term occurrences, newest first on ties. */
export function findToolOutputs(entries: ToolOutputEntry[], query: string): ToolOutputEntry[] {
	const terms = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
	if (!terms.length) return [];
	const scored = entries.map((entry, position) => {
		const haystack = `${entry.toolName} ${entry.gist} ${entry.text}`.toLowerCase();
		let score = 0;
		for (const term of terms) {
			let at = haystack.indexOf(term);
			while (at !== -1) { score++; at = haystack.indexOf(term, at + term.length); }
		}
		return { entry, score, position };
	}).filter((row) => row.score > 0);
	scored.sort((a, b) => b.score - a.score || b.entry.timestamp - a.entry.timestamp || b.position - a.position);
	return scored.map((row) => row.entry);
}

/**
 * Hermes-style prune-first pass (model-free): in the MIDDLE, replace long
 * tool results with a minimal placeholder. Head (system + first exchange) and
 * tail (latest TOOL_KEEP tool results) stay full. Short results are untouched.
 * Runs before rolling masking; does not change caller transcript.
 */
export function pruneOldToolResults(messages: TranscriptMessage[], toolKeepFrom: number, keep: Set<string> = new Set()): TranscriptMessage[] {
	return messages.map((message, index) => {
		if (message.role !== "toolResult") return message;
		if (trimMatches(message, keep)) return message;
		if (index < PRUNE_HEAD || index >= toolKeepFrom) return message;
		const text = messageText(message);
		if (text.length <= PRUNE_MIN_CHARS || text.startsWith(PRUNED_TOOL_PLACEHOLDER) || text.startsWith("[Observation masked:")) return message;
		return { ...message, content: [{ type: "text", text: toolOutputStub(message) }] };
	});
}

/** What the model itself asked to drop or keep, from its trim_context calls. */
export interface ModelTrimChoices {
	drop: Set<string>;
	keep: Set<string>;
}

/**
 * Read the model's own trimming decisions from the transcript. They are tool
 * call arguments, so they survive restarts and session rebuilds without any
 * extra state. Ids may be tool call ids (call_…) or output ids (out_…).
 */
export function modelTrimChoices(messages: TranscriptMessage[]): ModelTrimChoices {
	const drop = new Set<string>();
	const keep = new Set<string>();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall" || block.name !== "trim_context") continue;
			const args = (block.arguments || {}) as { drop?: unknown; keep?: unknown };
			for (const id of Array.isArray(args.drop) ? args.drop : []) drop.add(String(id));
			for (const id of Array.isArray(args.keep) ? args.keep : []) keep.add(String(id));
		}
	}
	return { drop, keep };
}

function trimMatches(message: Extract<TranscriptMessage, { role: "toolResult" }>, ids: Set<string>): boolean {
	if (!ids.size) return false;
	return (!!message.toolCallId && ids.has(message.toolCallId)) || ids.has(toolOutputId(message));
}

/** Stub exactly the tool results the model dropped (its kept ones stay full). */
export function applyModelTrims(messages: TranscriptMessage[], choices: ModelTrimChoices): TranscriptMessage[] {
	if (!choices.drop.size) return messages;
	return messages.map((message) => {
		if (message.role !== "toolResult" || !trimMatches(message, choices.drop)) return message;
		const text = messageText(message);
		if (text.length <= PRUNE_MIN_CHARS || text.startsWith(PRUNED_TOOL_PLACEHOLDER) || text.startsWith("[Observation masked:")) return message;
		return { ...message, content: [{ type: "text", text: toolOutputStub(message) }] };
	});
}

/**
 * Completed-turn pruning: tool results from before the latest user message
 * are stubbed on the wire (the transcript on disk stays lossless). Inside
 * the active turn the model needs its fresh results verbatim to keep
 * working; in later turns it does not — the assistant's own replies carry
 * the conclusions, and anything exact can be re-fetched with the tool
 * again. Without this, a session's tool-observation mass (search dumps,
 * file reads) replays forever and crowds out everything else: one Discord
 * session accumulated ~85k tokens of past web_search/x_read results alone
 * and tripped the local server's RAM guard mid-turn.
 */
export function pruneCompletedTurnToolResults(
	messages: TranscriptMessage[],
	lastUserIdx: number,
): TranscriptMessage[] {
	if (lastUserIdx <= 0) return messages;
	return messages.map((message, index) => {
		if (index >= lastUserIdx || message.role !== "toolResult") return message;
		const text = messageText(message);
		if (text.length <= PRUNE_MIN_CHARS || text.startsWith(PRUNED_TOOL_PLACEHOLDER) || text.startsWith("[Observation masked:")) return message;
		return { ...message, content: [{ type: "text", text: toolOutputStub(message) }] };
	});
}

function maskedToolStub(message: Extract<TranscriptMessage, { role: "toolResult" }>): string {
	const name = toolNameOf(message);
	const len = messageText(message).length;
	const gist = toolOutputGist(messageText(message));
	return `[Observation masked: ${len.toLocaleString()} chars from ${name}(...)${gist ? ` — ${gist}` : ""} (id: ${toolOutputId(message)}) - recall exact output with recall_tool_output, or re-run tool if exact details are needed]`;
}

/**
 * Whole-request token estimate, chars/4.
 *
 * Serializes the EXACT wire payload — system prompt + messages + tool-schema
 * JSON, exactly as it would be sent to the gateway (unmasked) — into one string
 * and divides its raw length by 4. OpenCode and Hermes both use chars/4; no
 * better tokenizer-free estimator exists. This is the delta estimator for the
 * delta-anchored projection and the first-turn fallback. (Estimation is on the
 * unmasked request; masking then only shrinks the actual payload, so this is
 * conservative.)
 */
export const CHARS_PER_TOKEN = 4;

function lastUserIndex(messages: TranscriptMessage[]): number {
	let idx = -1;
	for (let i = 0; i < messages.length; i++) if (messages[i].role === "user") idx = i;
	return idx;
}

/**
 * Convert one transcript message to its unmasked wire form. `toolText`, when
 * given, replaces a tool-result body (used for rolling observation masking);
 * `lastUserIdx` gates re-serialization of reasoning, matching `toWireMessages`.
 */
function wireMessage(message: TranscriptMessage, index: number, lastUserIdx: number, toolText?: string): WireMessage | null {
	if (message.role === "system") return { role: "system", content: message.content };
	if (message.role === "user") {
		if (typeof message.content === "string") return { role: "user", content: message.content };
		const parts: WireContentPart[] = message.content.map((block) =>
			block.type === "text"
				? { type: "text", text: block.text }
				: block.type === "video"
					? { type: "video_url", video_url: { url: `data:${block.mimeType};base64,${block.data}` } }
					: { type: "image_url", image_url: { url: `data:${block.mimeType};base64,${block.data}` } },
		);
		return { role: "user", content: parts };
	}
	if (message.role === "assistant") {
		const text = messageText(message);
		const toolCalls: WireToolCall[] = message.content
			.filter((block): block is Extract<typeof block, { type: "toolCall" }> => block.type === "toolCall")
			.map((block) => ({
				id: block.id,
				type: "function" as const,
				function: { name: block.name, arguments: JSON.stringify(block.arguments) },
			}));
		const thinking = message.content
			.filter((block): block is Extract<typeof block, { type: "thinking" }> => block.type === "thinking")
			.map((block) => block.thinking)
			.join("\n\n");
		const reasoningField = message.content.find(
			(block): block is Extract<typeof block, { type: "thinking" }> =>
				block.type === "thinking" && !!block.thinkingSignature && REASONING_FIELDS.has(block.thinkingSignature),
		)?.thinkingSignature;
		// Only inside the active loop (index > lastUserIdx) and only if the
		// thinking text is non-empty/not whitespace-only; else omit entirely.
		const includeReasoning = thinking.trim().length > 0 && !!reasoningField && index > lastUserIdx;
		return {
			role: "assistant",
			content: toolCalls.length > 0 && text.length === 0 ? null : text,
			...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
			...(includeReasoning ? { [reasoningField as string]: thinking } : {}),
		};
	}
	if (message.role === "toolResult") {
		return {
			role: "tool",
			content: toolText ?? messageText(message),
			tool_call_id: message.toolCallId,
			name: message.toolName,
		};
	}
	return null;
}

/** Convert a transcript slice to unmasked wire messages, exactly as `toWireMessages` would. */
function messagesToWire(messages: TranscriptMessage[]): WireMessage[] {
	const lastUserIdx = lastUserIndex(messages);
	const out: WireMessage[] = [];
	for (const [index, message] of messages.entries()) {
		const converted = wireMessage(message, index, lastUserIdx);
		if (converted) out.push(converted);
	}
	return out;
}

/** Whole-request token estimate used by rolling masking and the projection. */
export function estimatePromptTokens(messages: TranscriptMessage[], tools: unknown[] = []): number {
	const payload: Record<string, unknown> = { messages: messagesToWire(messages) };
	if (tools.length > 0) payload.tools = tools;
	return Math.ceil(JSON.stringify(payload).length / CHARS_PER_TOKEN);
}

export let lastProjectedInput = 0;
export let lastAdjustedProjectedInput = 0;
export let lastPrunedRemovedTokens = 0;

/** Actual full prompt count reported by llama-server usage.input on message_end. */
function actualInputTokens(message: TranscriptMessage): number {
	if (message.role !== "assistant") return 0;
	const usage = (message as unknown as { usage?: { input?: number; input_tokens?: number; prompt_tokens?: number } }).usage;
	return Number(usage?.input ?? usage?.input_tokens ?? usage?.prompt_tokens ?? 0) || 0;
}

/** The text of a message, without images. */
export function messageText(message: TranscriptMessage): string {
	if (message.role === "user") {
		if (typeof message.content === "string") return message.content;
		return message.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("\n");
	}
	if (message.role === "assistant") {
		return message.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("");
	}
	if (message.role === "toolResult") {
		return message.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("\n");
	}
	return message.content;
}

/**
 * Translate the transcript into the messages the gateway accepts.
 *
 * Capability results become `tool` messages that name the call they answer, so the
 * model can match a result to its request.
 */
export function toWireMessages(messages: TranscriptMessage[], nCtx: number = DEFAULT_N_CTX, tools: unknown[] = [], anchorFromIndex: number = 0): WireMessage[] {
	const wire: WireMessage[] = [];
	// Index of the most recent user message. Reasoning_content is serialized ONLY
	// on assistant messages AFTER this index (the active multi-step tool loop);
	// assistant messages in completed prior user turns have reasoning omitted.
	// The transcript itself stays lossless; this affects only serialized output.
	const lastUserIdx = lastUserIndex(messages);
	// Delta-anchored rolling observation masking pre-stage. The estimator is
	// whole-request (system prompt + messages + tool-schema JSON, chars/4).
	// Anchor invalidation (stale-anchor fix): the host passes anchorFromIndex
	// just past the last message recorded before the newest compaction, so
	// usage.input values from before a compaction — which describe a context
	// that no longer exists — are ignored and the projection falls back to the
	// whole-request estimate until the next server count re-establishes it.
	const estimatedPromptTokens = estimatePromptTokens(messages, tools);
	let anchor = -1; let lastActual = 0;
	for (let i = Math.max(0, anchorFromIndex); i < messages.length; i++) { const n = actualInputTokens(messages[i]); if (n > 0) { anchor = i; lastActual = n; } }
	const projectedInput = anchor >= 0 ? lastActual + estimatePromptTokens(messages.slice(anchor + 1)) : estimatedPromptTokens;
	const threshold = MASK_THRESHOLD * (nCtx > 0 ? nCtx : DEFAULT_N_CTX);
	const toolResultIndices: number[] = [];
	for (let i = 0; i < messages.length; i++) {
		if (messages[i].role === "toolResult") toolResultIndices.push(i);
	}
	const toolKeepFrom = toolResultIndices.length > TOOL_KEEP ? toolResultIndices[toolResultIndices.length - TOOL_KEEP] : 0;
	// Completed-turn results are always stubbed (see above); the threshold
	// prune below additionally trims the middle of the ACTIVE turn. The
	// model's own trim_context choices are honored on every request, and its
	// kept results are protected from the automatic passes.
	const trimChoices = modelTrimChoices(messages);
	const completedPruned = pruneCompletedTurnToolResults(messages, lastUserIdx);
	const modelTrimmed = applyModelTrims(completedPruned, trimChoices);
	const pruned = pruneOldToolResults(modelTrimmed, toolKeepFrom, trimChoices.keep);
	// Double-subtraction fix: only tokens pruned AFTER the anchor are subtracted
	// from the anchored projection. Tokens pruned before the anchor are already
	// baked into lastActual (the server count for the pruned wire it anchored
	// to); subtracting the whole-transcript prunedRemoved again drove the
	// adjusted projection negative and oscillated prune on/off. With no anchor
	// (first turn) the whole transcript is post-anchor by definition.
	const prunedRemoved = anchor >= 0
		? estimatePromptTokens(messages.slice(anchor + 1)) - estimatePromptTokens(pruned.slice(anchor + 1))
		: estimatedPromptTokens - estimatePromptTokens(pruned, tools);
	const adjustedProjectedInput = projectedInput - prunedRemoved;
	lastProjectedInput = projectedInput;
	lastPrunedRemovedTokens = prunedRemoved;
	lastAdjustedProjectedInput = adjustedProjectedInput;
	const pruneTool = projectedInput > threshold;
	const maskTool = adjustedProjectedInput > threshold;
	const activeMessages = (pruneTool || maskTool) ? pruned : modelTrimmed;
	for (const [index, message] of activeMessages.entries()) {
		if (message.role === "toolResult") {
			const text = messageText(message);
			const modelChoice = trimMatches(message, trimChoices.keep) || trimMatches(message, trimChoices.drop);
			const content = maskTool && index < toolKeepFrom && !modelChoice && !text.startsWith(PRUNED_TOOL_PLACEHOLDER) ? maskedToolStub(message) : text;
			const converted = wireMessage(message, index, lastUserIdx, content);
			if (converted) wire.push(converted);
			continue;
		}
		const converted = wireMessage(message, index, lastUserIdx);
		if (converted) wire.push(converted);
	}
	return wire;
}
