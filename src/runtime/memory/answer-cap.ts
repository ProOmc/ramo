/**
 * Answer-only output cap for the dreamer's model-calling layer.
 *
 * The bug: llama.cpp `max_tokens` counts EVERYTHING generated — thinking +
 * answer — against one budget. A long-thinking dreamer then runs out of output
 * before it finishes the answer, the transport reports truncation, and the
 * dream fails (Unbound-v3 Dec 3, Qwen4 tonight: the ~2392-token merge cap).
 *
 * The fix (the owner-approved): cap only the ANSWER (non-thinking) tokens. Thinking
 * runs FREE; a single very high safety cap only stops a model that would think
 * forever. The server cannot do this, so it is implemented here, in the model
 * layer: stream the response, count only non-thinking tokens toward the cap,
 * abort the stream the moment the answer exceeds it. If the answer still
 * overflows, the caller keeps its safe fallback (previous memory kept, no
 * corruption); this module never weakens that.
 *
 * Token counting has no in-process tokenizer, consistent with the rest of the
 * memory subsystem: answer-only tokens are estimated `ceil(chars / 4)`
 * (`estimateTokens`), and `answerTokens`/`thinkingTokens` are reported.
 * `usage.output` still carries the server's true total (thinking + answer);
 * it is NOT what the answer cap is measured against.
 *
 * Markdown only. No structured fact store. No config change.
 */

import { estimateTokens } from "./file.js";
import type { DreamAnswer } from "./dream.js";

/** Re-exported shape of a model `DreamAnswer`. */
export type { DreamAnswer } from "./dream.js";

/**
 * Very high safety cap on TOTAL generated tokens (thinking + answer), sent as
 * the server `max_tokens`. It does not cap thinking in practice; it only stops
 * a model that would otherwise generate forever. The answer-only cap
 * (`maxTokens`, e.g. mergeCap) is enforced client-side while streaming.
 */
export const ANSWER_SAFETY_CAP = 1_000_000;

/** Fields a streaming transport may put thinking in (llama.cpp + Ollama + family). */
export const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"] as const;

/** One streamed delta: answer (non-thinking) text, or thinking text. */
export interface AnswerDelta {
	answer?: string;
	thinking?: string;
}

/** Server-reported token totals. `output` is total completion (thinking + answer). */
export interface AnswerUsage {
	input: number;
	output: number;
}

/** Result of a streamed, answer-capped call. */
export interface AnswerCapResult extends DreamAnswer {
	/** Non-thinking tokens in the answer (estimated ceil(chars/4)). */
	answerTokens: number;
	/** Thinking tokens streamed (estimated ceil(chars/4)). NOT counted toward the cap. */
	thinkingTokens: number;
	/** True when the answer-only cap fired and the stream was aborted. */
	answerCapAborted: boolean;
}

/** Count only non-thinking tokens. `estimateTokens`, never thinking. */
export function countAnswerTokens(text: string): number {
	return estimateTokens(text);
}

/** Opens the underlying transport. Receives a controller to abort + the combined signal. */
export type AnswerStreamOpener = (
	controller: AbortController,
	signal: AbortSignal,
) => AsyncIterable<AnswerDelta>;

/**
 * Consume a streamed response, counting ONLY non-thinking tokens toward
 * `maxTokens`. Aborts the stream the moment the answer exceeds `maxTokens`.
 * Thinking is accumulated separately and never counted. `maxTokens` undefined /
 * <= 0 means no answer cap (only whatever safety cap the transport applied).
 */
export async function streamAnswerCap(opts: {
	maxTokens?: number;
	signal?: AbortSignal;
	/** total generated-token safety cap the transport should apply; default ANSWER_SAFETY_CAP. */
	safetyCap?: number;
	open: AnswerStreamOpener;
	/** server totals, read after the stream ends. */
	readUsage?: () => AnswerUsage;
	/** server reported finish=length (hit safety cap / context). */
	readServerTruncated?: () => boolean;
}): Promise<AnswerCapResult> {
	const safetyCap = opts.safetyCap ?? ANSWER_SAFETY_CAP;
	void safetyCap; // applied by concrete transports; kept for API symmetry
	const controller = new AbortController();
	const combined = new AbortController();
	const linkOuter = (): void => combined.abort(opts.signal?.reason);
	if (opts.signal?.aborted) linkOuter();
	else opts.signal?.addEventListener("abort", linkOuter, { once: true });
	const linkInner = (): void => combined.abort(controller.signal.reason);
	controller.signal.addEventListener("abort", linkInner, { once: true });

	let answer = "";
	let thinking = "";
	let answerCapAborted = false;
	const maxTokens = typeof opts.maxTokens === "number" && opts.maxTokens > 0 ? opts.maxTokens : undefined;

	try {
		for await (const delta of opts.open(controller, combined.signal)) {
			if (delta.thinking) thinking += delta.thinking;
			if (delta.answer) {
				answer += delta.answer;
				if (maxTokens !== undefined && countAnswerTokens(answer) >= maxTokens) {
					// Abort the moment the ANSWER exceeds the cap. Thinking never triggers this.
					answerCapAborted = true;
					controller.abort(new DOMException("answer token cap reached", "AnswerCapReached"));
					break;
				}
			}
		}
	} finally {
		opts.signal?.removeEventListener("abort", linkOuter);
		controller.signal.removeEventListener("abort", linkInner);
	}

	const usage = opts.readUsage?.() ?? { input: 0, output: 0 };
	const answerTokens = countAnswerTokens(answer);
	const serverTruncated = opts.readServerTruncated?.() ?? false;
	const truncated = answerCapAborted || serverTruncated || (maxTokens !== undefined && answerTokens >= maxTokens);

	return {
		text: answer,
		usage,
		truncated,
		answerTokens,
		thinkingTokens: countAnswerTokens(thinking),
		answerCapAborted,
	};
}
// ---------------------------------------------------------------- concrete transports

const JSON_HEADERS = { "Content-Type": "application/json" };

async function readReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Uint8Array | null> {
	try {
		const { done, value } = await reader.read();
		return done ? null : (value ?? null);
	} catch {
		return null;
	}
}

/** Apply a header timeout + link an outer signal to an internal fetch controller. */
function linkedFetchController(outer: AbortSignal | undefined, timeoutMs: number): { controller: AbortController; cancel: () => void; onAbort: () => void } {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), timeoutMs);
	const onAbort = (): void => controller.abort(outer?.reason);
	if (outer?.aborted) onAbort();
	else outer?.addEventListener("abort", onAbort, { once: true });
	const cancel = (): void => {
		clearTimeout(timer);
		outer?.removeEventListener("abort", onAbort);
	};
	return { controller, cancel, onAbort };
}

// ------------------------------------------------------------ OpenAI SSE (llama.cpp + Ollama-compatible)

/**
 * llama.cpp / Ollama-compatible OpenAI `/v1/chat/completions` SSE streaming
 * with answer-only cap. Does NOT forward `maxTokens` as a hard server cap;
 * sends a very high `max_tokens` safety cap instead.
 */
export async function streamAnswerCapSSE(opts: {
	url: string;
	headers?: Record<string, string>;
	body: Record<string, unknown>;
	maxTokens?: number;
	safetyCap?: number;
	signal?: AbortSignal;
	timeoutMs?: number;
}): Promise<AnswerCapResult> {
	let usage: AnswerUsage = { input: 0, output: 0 };
	let serverTruncated = false;
	let finishReason: string | null = null;
	const safetyCap = opts.safetyCap ?? ANSWER_SAFETY_CAP;

	return streamAnswerCap({
		maxTokens: opts.maxTokens,
		signal: opts.signal,
		safetyCap,
		open: async function* (controller, combined): AsyncIterable<AnswerDelta> {
			const body: Record<string, unknown> = {
				...opts.body,
				stream: true,
				stream_options: { include_usage: true },
				max_tokens: safetyCap, // NOT opts.maxTokens — very high total safety cap only
			};
			delete body.maxTokens;

			const { controller: fetchController, cancel, onAbort: onOuter } = linkedFetchController(combined, opts.timeoutMs ?? 45 * 60 * 1000);
			let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
			const onAbort = (): void => {
				void reader?.cancel().catch(() => {});
				fetchController.abort(combined.reason);
			};
			combined.addEventListener("abort", onAbort, { once: true });
			void onOuter;

			let response: Response;
			try {
				response = await fetch(opts.url, {
					method: "POST",
					headers: { ...JSON_HEADERS, ...(opts.headers ?? {}) },
					body: JSON.stringify(body),
					signal: fetchController.signal,
				});
			} catch (error) {
				cancel();
				combined.removeEventListener("abort", onAbort);
				throw error;
			}
			cancel(); // header bound no longer applies; stream may run as long as it needs
			if (!response.ok) {
				const detail = await response.text().catch(() => "");
				combined.removeEventListener("abort", onAbort);
				throw new Error(`HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
			}
			if (!response.body) {
				combined.removeEventListener("abort", onAbort);
				throw new Error("empty response stream");
			}

			reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			try {
				for (;;) {
					const value = await readReader(reader);
					if (value === null) break;
					buffer += decoder.decode(value, { stream: true });
					let newline = buffer.indexOf("\n");
					while (newline !== -1) {
						const line = buffer.slice(0, newline).trim();
						buffer = buffer.slice(newline + 1);
						newline = buffer.indexOf("\n");
						const delta = parseSSELine(line, (u) => (usage = u), (t) => (serverTruncated = serverTruncated || t), (f) => (finishReason = f));
						if (delta) yield delta;
					}
				}
				if (buffer.trim()) {
					const delta = parseSSELine(buffer.trim(), (u) => (usage = u), (t) => (serverTruncated = serverTruncated || t), (f) => (finishReason = f));
					if (delta) yield delta;
				}
			} finally {
				combined.removeEventListener("abort", onAbort);
				void reader.cancel().catch(() => {});
			}
		},
		readUsage: () => usage,
		readServerTruncated: () => serverTruncated || finishReason === "length",
	});
}

function parseSSELine(
	line: string,
	setUsage: (u: AnswerUsage) => void,
	setServerTruncated: (t: boolean) => void,
	setFinishReason: (f: string | null) => void,
): AnswerDelta | null {
	if (!line.startsWith("data:")) return null;
	const data = line.slice(5).trim();
	if (!data || data === "[DONE]") return null;
	let chunk: {
		choices?: { delta?: Record<string, unknown>; finish_reason?: string | null }[];
		usage?: { prompt_tokens?: number; completion_tokens?: number };
	};
	try {
		chunk = JSON.parse(data);
	} catch {
		return null;
	}
	if (chunk.usage) setUsage({ input: Number(chunk.usage.prompt_tokens ?? 0), output: Number(chunk.usage.completion_tokens ?? 0) });
	const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
	if (!choice) return null;
	if (choice.finish_reason) {
		setFinishReason(choice.finish_reason);
		setServerTruncated(choice.finish_reason === "length");
	}
	const delta = choice.delta;
	if (!delta) return null;
	const out: AnswerDelta = {};
	for (const field of REASONING_FIELDS) {
		const v = delta[field];
		if (typeof v === "string" && v.length > 0) {
			out.thinking = v;
			break;
		}
	}
	if (typeof delta.content === "string" && delta.content.length > 0) out.answer = delta.content;
	return out.answer || out.thinking ? out : null;
}

// ------------------------------------------------------------ Ollama NDJSON (/api/chat)

/**
 * Ollama `/api/chat` streaming (NDJSON) with answer-only cap. Thinking models
 * emit `message.thinking`; answer is `message.content`. Thinking not counted.
 */
export async function streamAnswerCapNDJSON(opts: {
	url: string;
	headers?: Record<string, string>;
	body: Record<string, unknown>;
	maxTokens?: number;
	safetyCap?: number;
	signal?: AbortSignal;
	timeoutMs?: number;
}): Promise<AnswerCapResult> {
	let usage: AnswerUsage = { input: 0, output: 0 };
	let serverTruncated = false;
	const safetyCap = opts.safetyCap ?? ANSWER_SAFETY_CAP;

	return streamAnswerCap({
		maxTokens: opts.maxTokens,
		signal: opts.signal,
		safetyCap,
		open: async function* (controller, combined): AsyncIterable<AnswerDelta> {
			const inBody: Record<string, unknown> = { ...opts.body };
			const options = { ...((inBody.options as Record<string, unknown>) ?? {}) };
			options.num_predict = safetyCap; // not opts.maxTokens
			inBody.options = options;
			inBody.stream = true;
			delete inBody.maxTokens;
			delete inBody.max_tokens;

			const { controller: fetchController, cancel, onAbort: onOuter } = linkedFetchController(combined, opts.timeoutMs ?? 45 * 60 * 1000);
			let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
			const onAbort = (): void => {
				void reader?.cancel().catch(() => {});
				fetchController.abort(combined.reason);
			};
			combined.addEventListener("abort", onAbort, { once: true });
			void onOuter;

			let response: Response;
			try {
				response = await fetch(opts.url, {
					method: "POST",
					headers: { ...JSON_HEADERS, ...(opts.headers ?? {}) },
					body: JSON.stringify(inBody),
					signal: fetchController.signal,
				});
			} catch (error) {
				cancel();
				combined.removeEventListener("abort", onAbort);
				throw error;
			}
			cancel();
			if (!response.ok) {
				const detail = await response.text().catch(() => "");
				combined.removeEventListener("abort", onAbort);
				throw new Error(`HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
			}
			if (!response.body) {
				combined.removeEventListener("abort", onAbort);
				throw new Error("empty response stream");
			}

			reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			try {
				for (;;) {
					const value = await readReader(reader);
					if (value === null) break;
					buffer += decoder.decode(value, { stream: true });
					let newline = buffer.indexOf("\n");
					while (newline !== -1) {
						const line = buffer.slice(0, newline).trim();
						buffer = buffer.slice(newline + 1);
						newline = buffer.indexOf("\n");
						const delta = parseNDJSONLine(line, (u) => (usage = u), (t) => (serverTruncated = serverTruncated || t));
						if (delta) yield delta;
					}
				}
			} finally {
				combined.removeEventListener("abort", onAbort);
				void reader.cancel().catch(() => {});
			}
		},
		readUsage: () => usage,
		readServerTruncated: () => serverTruncated,
	});
}

function parseNDJSONLine(line: string, setUsage: (u: AnswerUsage) => void, setServerTruncated: (t: boolean) => void): AnswerDelta | null {
	if (!line) return null;
	let chunk: {
		message?: { content?: string; thinking?: string };
		done?: boolean;
		done_reason?: string;
		eval_count?: number;
		prompt_eval_count?: number;
	};
	try {
		chunk = JSON.parse(line);
	} catch {
		return null;
	}
	if (typeof chunk.prompt_eval_count === "number" || typeof chunk.eval_count === "number") {
		setUsage({ input: Number(chunk.prompt_eval_count ?? 0), output: Number(chunk.eval_count ?? 0) });
	}
	if (chunk.done_reason === "length") setServerTruncated(true);
	const msg = chunk.message;
	if (!msg) return null;
	const out: AnswerDelta = {};
	if (typeof msg.thinking === "string" && msg.thinking.length > 0) out.thinking = msg.thinking;
	if (typeof msg.content === "string" && msg.content.length > 0) out.answer = msg.content;
	return out.answer || out.thinking ? out : null;
}

