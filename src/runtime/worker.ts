/**
 * The Ramo worker.
 *
 * The worker is the process that owns one conversation. The desktop service
 * sends it requests; it reports progress back. Everything it does goes through
 * the Ramo kernel: the turn loop, the capability registry, the permission
 * checks, the context policy and the session file.
 *
 * This file replaces the worker that hosted Pi's coding agent
 * (`third_party/pi/packages/coding-agent`, MIT licensed, Copyright (c) 2025
 * Mario Zechner). The worker-to-parent protocol is unchanged, because the
 * interface and the native host depend on its method names, event names and
 * payload shapes.
 *
 * What the old worker had and this one does not:
 * - no settings manager, no package manager, no extension system and no
 *   interactive terminal: the capabilities, the permissions, the skills, the
 *   prompt templates and the context are read by the kernel directly;
 * - no Pi session manager: the session is Ramo's own JSON Lines tree;
 * - no Pi model registry: the model is one local profile reached through
 *   Ramo's own transport.
 */

import fs from "node:fs";
import path from "node:path";
import generation from "./generation.cjs";
import vision from "./vision.cjs";
import automations from "./automations.cjs";
import sampling from "./sampling.cjs";
import { KernelHost, type HostEvent, type PermissionMode, type RepairConfig } from "./kernel/host.js";
import { SessionStore, importSession } from "./kernel/session.js";
import { expandPromptTemplate, loadPromptTemplates, type PromptTemplate } from "./kernel/prompts.js";
import { loadSkills, type Skill } from "./kernel/skills.js";
import type { ResourceDiagnostic } from "./kernel/resources.js";
import { streamResponse, type ModelProfile } from "./model/client.js";
import { lastProjectedInput, lastAdjustedProjectedInput, lastPrunedRemovedTokens } from "./kernel/wire.js";
import {
	createEditCapability,
	createListCapability,
	createReadCapability,
	createWriteCapability,
} from "./capabilities/files.js";
import { createFindCapability, createGrepCapability } from "./capabilities/search.js";
import { createPowerShellCapability, backgroundJobsSnapshot } from "./capabilities/shell.js";
import { createAgentSendCapability } from "./capabilities/agent-send.js";
import { createBrowserCapabilities, resetBrowserTurnBudget } from "./capabilities/browser.js";
import { createEmailCapabilities } from "./capabilities/email.js";
import { createMarkdownCapabilities } from "./capabilities/markdown.js";
import { createRecallToolOutputCapability } from "./capabilities/recall.js";
import { createContextTrimCapability } from "./capabilities/context-trim.js";
import { createSocialReadCapability } from "./capabilities/social.js";
import { createCodemodeCapability } from "./capabilities/codemode.js";
import { createToolInfoCapability } from "./capabilities/tool-discovery.js";
import { McpRegistry } from "./capabilities/mcp.js";
import { MemorySystem, memoryTier, retentionAllowed } from "./memory/index.js";
import type { DreamModel } from "./memory/dream.js";
import { createMemoirScheduler, generateAndAppendMemoir, type MemoirScheduler } from "./memory/memoir.js";
import { streamAnswerCapNDJSON, streamAnswerCapSSE, ANSWER_SAFETY_CAP } from "./memory/answer-cap.js";
import { upsertEntry, listGlossary, confirmEntry, editEntry, deleteEntry, loadGlossary, type GlossaryEntry } from "../core/word-notes.js";
import { setRuntimeRoot } from "./paths.js";
import type { RespondFn } from "./kernel/loop.js";
import { EventStream } from "./kernel/stream.js";
import type {
	AssistantMessage,
	Capability,
	CapabilityResult,
	JsonObject,
	ResponseEvent,
	ThinkingLevel,
	TranscriptMessage,
	UserBlock,
} from "./kernel/types.js";

/** The runtime lives next to the worker; the search binaries live in `node/`. */
setRuntimeRoot(path.dirname(process.argv[1] ?? process.cwd()));

/** A capability the interface owns and the worker calls back into. */
interface HostToolDeclaration {
	name: string;
	description?: string;
	parameters?: JsonObject;
}

/** The generation options the interface asked for (an explicit user override). */
interface GenerationOptions {
	outputTokens?: number;
	temperature?: number;
	topP?: number;
	topK?: number;
	minP?: number;
}

/** The connection details the service supplies at startup. */
interface WorkerConfig {
	dataDir: string;
	baseUrl: string;
	token: string;
	profiles: ModelProfile[];
}

/** The state the interface reads. */
interface Snapshot {
	sessionId?: string;
	cwd: string;
	mode: "assistant" | "project";
	permission: PermissionMode;
	trusted: boolean;
	busy: boolean;
	model?: string;
	thinking: string;
	messages: TranscriptMessage[];
	messageEntryIds?: string[];
	contextMessageCount: number;
	sessionName?: string;
	generation: { mode: string; outputTokens: number | null; contextWindow: number };
	context: { tokens: number | null; contextWindow: number; percent: number | null };
	compaction: ({ enabled: boolean; reserveTokens: number; keepRecentTokens: number; count: number }) | null;
	stats: { userMessages: number; assistantMessages: number; toolResults: number; totalMessages: number; toolCalls: number };
	changes: { path: string; before: string | null; after: string | null }[];
	/** Per-call context-masking telemetry for this session, in call order. */
	maskingStats: MaskingCallRecord[];
}

let config: WorkerConfig = { dataDir: "", baseUrl: "", token: "", profiles: [] };
let host: KernelHost | null = null;
let cwd = "";
let permission: PermissionMode = "ask";
let trusted = false;
let opening = false;
let capabilityTools: HostToolDeclaration[] = [];
let capabilityMode: "assistant" | "project" = "project";
let capabilityContext = "";
let capabilityConfig: Record<string, unknown> = {};
let generationOptions: GenerationOptions = {};
let selectedProfile: ModelProfile | null = null;
/**
 * The port of the local service, carried by the profile the desktop sent.
 *
 * Zero means the interface did not name one, and then no background inference
 * runs: a session opened without an endpoint is not asked to make calls it was
 * never given a destination for.
 */
let selectedPort = 0;
let activeToolNames: string[] | null = null;
let excludedToolNames = new Set<string>();
/**
 * Whether this session may not see the user's personal memory.
 *
 * A separate conversation in Chat is isolated: it does not get the memory
 * capabilities and the prompt carries no memory section. A project-bound
 * conversation and the main conversation both see the same global store,
 * because memory is an application-wide capability rather than a feature of
 * one view.
 */
let memoryIsolation = false;
let skills: Skill[] = [];
let prompts: PromptTemplate[] = [];
let resourceDiagnostics: string[] = [];
let seq = 0;

const pendingUI = new Map<string, (value: unknown) => void>();
const pendingHost = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
const mcp = new McpRegistry();

const send = (packet: Record<string, unknown>): void => {
	if (process.connected) process.send?.(packet);
};

/**
 * Per-call context-masking telemetry.
 *
 * One record per model request, in call order. `projectedInput` is the
 * delta-anchored projection, `adjustedProjectedInput` the projection after
 * prune-first removes `prunedRemovedTokens`, and `actualInput` the real server
 * count (usage.input) once the response arrives (null until then). Records are
 * emitted as `masking_stats` events, exposed in session snapshots, and appended
 * as JSON lines to `masking-stats.jsonl` in the data directory. The model runs
 * in THIS separate worker process, so nothing can read wire.ts exports from
 * the parent; the values must be emitted out, not shared.
 */
interface MaskingCallRecord {
	sessionId: string | null;
	call: number;
	at: string;
	projectedInput: number;
	adjustedProjectedInput: number;
	prunedRemovedTokens: number;
	actualInput: number | null;
	threshold: number;
	nCtx: number;
}
let maskingCalls: MaskingCallRecord[] = [];
let maskingCallSeq = 0;
let pendingMasking: MaskingCallRecord | null = null;
/** Masking threshold, kept in sync with wire.ts. */
const MASK_THRESHOLD = 0.7;

function maskingStatsPath(): string {
	return path.join(config.dataDir || ".", "masking-stats.jsonl");
}

function appendMaskingStats(record: MaskingCallRecord): void {
	try {
		fs.mkdirSync(path.dirname(maskingStatsPath()), { recursive: true });
		fs.appendFileSync(maskingStatsPath(), JSON.stringify(record) + "\n");
	} catch {
		// Telemetry must never break a model call.
	}
}

function resetMaskingStats(): void {
	maskingCalls = [];
	maskingCallSeq = 0;
	pendingMasking = null;
	try {
		fs.mkdirSync(config.dataDir, { recursive: true });
		fs.writeFileSync(maskingStatsPath(), "");
	} catch {
		// Telemetry must never break startup.
	}
}

/** Actual full prompt token count reported by the server (usage.input). */
function actualInputTokensOf(message: TranscriptMessage): number {
	if (message.role !== "assistant") return 0;
	const usage = (message as AssistantMessage).usage;
	return Number(usage?.input ?? 0) || 0;
}

const emit = (event: Record<string, unknown>): void => {
	send({ kind: "event", event: { sessionId: host?.store.id, ...event } });
};

const sessionDir = (): string => path.join(config.dataDir, "sessions");
const agentDir = (): string => path.join(config.dataDir, "agent");
/** Memory is global to the application, not to a project or a chat. */
const memoryDir = (): string => path.join(config.dataDir, "memory");
/** The Agent Hub bridge: a marker file in the data directory makes this
 * conversation the shared bridge thread. */
const agentBridge = (): boolean => {
	try { return fs.existsSync(path.join(config.dataDir, "agent-bridge.on")); } catch { return false; }
};

/**
 * The memory subsystem, created once per worker process.
 *
 * It is deliberately outside the session: a fact learned in Chat is available in
 * Work, and a project switch does not start a second store.
 */
let memory: MemorySystem | null = null;
/** Retention is serialised, so two turns cannot write facts out of order. */
let retainQueue: Promise<unknown> = Promise.resolve();
let dreaming = false;
/** The watcher on the interface's command inbox. */
let memoryWatcher: fs.FSWatcher | null = null;
/** Nightly memoir + existing consolidation scheduler, shared by all hosts. */
let memoirScheduler: MemoirScheduler | null = null;

function ensureMemory(): MemorySystem {
	if (memory) return memory;
	memory = new MemorySystem({
		dir: memoryDir(),
		endpoint: () => `http://127.0.0.1:${selectedPort}`,
		sessionId: () => host?.store.id ?? null,
		memoryTier: () => selectedProfile?.memoryTier ?? null,
		dreamModel: () => dreamModel(),
		dreamConsolidator: () => dreamConsolidatorModel(),
	});
	return memory;
}

/**
 * Load the memory store and watch the interface's command inbox.
 *
 * The renderer is sandboxed and the worker-to-parent protocol is a fixed
 * boundary, so the interface sends commands as files and reads the
 * projection this subsystem writes. The native host only moves a file into
 * the inbox; the worker is the only executor and the only writer.
 */
async function startMemory(): Promise<void> {
	const system = ensureMemory();
	try {
		await system.initialize();
	} catch {
		// A memory problem must never stop the worker from starting.
	}
	watchMemoryInbox(system);
	startMemoirScheduler(system);
	// At init the port is normally not known yet, so this is usually a no-op.
	// It exists so a worker that is started with a port already selected does
	// not wait for the first prompt to detect the semantic arm.
	// No embedding arm in the file-backed memory; nothing to sync.
}

/** Nightly MEMOIR.md + existing dream consolidation; local model only, no prompts. */
function startMemoirScheduler(system: MemorySystem): void {
	if (memoirScheduler) return;
	memoirScheduler = createMemoirScheduler({
		memoryDir: system.dir,
		scheduledHour: 2,
		model: () => dreamConsolidatorModel() ?? dreamModel(),
		run: async (day, model) => {
			if (dreaming) throw new Error("another memory consolidation is still running"); // scheduler retries; it does not mark tonight done
			dreaming = true;
			try {
				// Finish retention already queued before consuming today's daily notes.
				await retainQueue.catch(() => undefined);
				await system.dream("nightly", undefined, model);
				await generateAndAppendMemoir({ memoryDir: system.dir, day, model });
			} finally { dreaming = false; }
		},
		log: (message) => { /* Memory failures never break conversation. */ void message; },
	});
	memoirScheduler.start();
}

/** Apply the commands waiting in the inbox, whenever one arrives. */
function watchMemoryInbox(system: MemorySystem): void {
	if (memoryWatcher) return;
	const dir = path.join(memoryDir(), "inbox");
	try {
		fs.mkdirSync(dir, { recursive: true });
	} catch {
		return;
	}
	let draining = false;
	const drain = async (): Promise<void> => {
		if (draining) return;
		draining = true;
		try {
			// A command may arrive while another is being applied, so the drain
			// repeats until the inbox is empty.
			for (let round = 0; round < 32; round += 1) {
				const outcomes = await system.drainCommands();
				if (outcomes.length === 0) break;
			}
		} catch {
			// A failed command is reported in the projection. It never stops
			// the watcher.
		} finally {
			draining = false;
		}
	};
	try {
		memoryWatcher = fs.watch(dir, (_event, name) => {
			if (name && !String(name).endsWith(".json")) return;
			void drain();
		});
		memoryWatcher.on("error", () => {
			memoryWatcher?.close();
			memoryWatcher = null;
		});
	} catch {
		memoryWatcher = null;
	}
	void drain();
}

/**
 * The model a background pass may use.
 *
 * Background inference goes straight to the local service rather than through
 * the session's gateway. Two reasons. On a single local GPU a consolidation
 * pass must never queue in front of the user's next turn, and the gateway's
 * chat route is the session's own path: sharing it would make every background
 * pass look like an extra turn to anything watching that route. The embedding
 * arm already reaches the local service directly for the same kind of reason.
 *
 * The port is the one the interface put in the profile, so this needs no new
 * protocol field. With no port there is no endpoint and therefore no background
 * model; the dream still runs its deterministic stages.
 *
 * Two request fields matter, and both were found by measurement rather than by
 * assumption:
 *
 * - `think: false`. The local models are thinking models, and a thinking model
 *   spends the whole token budget in `message.thinking`. With a small budget
 *   the answer never arrives and `message.content` comes back empty, so the
 *   extractor parses nothing and the turn is silently not retained. The
 *   renderer's own model service already disables thinking for structured work
 *   for the same reason.
 * - `json: true` on the request. The extractor asks for one JSON object; the
 *   dream asks for a markdown file and must not be put in JSON mode. The call
 *   site decides. `maxTokens` and `think` override the adapter defaults per
 *   phase: the merge may think, compression runs thinking-off under a hard cap.
 */
/**
 * The dreamer's model: thinking ON, maximum budget, because judgement quality
 * is the whole point and it runs overnight. The retainer's model is the
 * cheap firing-and-forget adapter above; this one is not for chat-time work.
 * /api/chat with think default true is Ollama; llama-server defaults
 *    reasoning
 * ON for its template too, so no matter which transport answers, thinking is
 * on. Structured background jobs keep their own task-specific request shape.
 */
function dreamConsolidatorModel(): DreamModel | null {
	const profile = selectedProfile;
	if (!profile || !selectedPort) return null;
	const endpointOllama = `http://127.0.0.1:${selectedPort}/api/chat`;
	const endpointV1 = `http://127.0.0.1:${selectedPort}/v1/chat/completions`;
	return {
		id: profile.model,
		async complete({ system, prompt, examples, signal, maxTokens, think, json, temperature, topP }) {
			const messages = [
				{ role: "system", content: system },
				...(examples ?? []).map((turn) => ({ role: turn.role, content: turn.content })),
				{ role: "user", content: prompt },
			];
			// Answer-only output cap. `maxTokens` caps ANSWER (non-thinking) tokens; thinking
			// runs FREE. We stream the response, count only non-thinking tokens toward the cap,
			// and abort when the answer exceeds it. The server cannot do this (llama.cpp
			// `max_tokens` counts thinking + answer against one budget), so it is done here.
			// We send a very high safety cap (`ANSWER_SAFETY_CAP`) instead of `maxTokens`.
			// If the answer still overflows, the caller keeps its safe fallback (previous
			// memory kept, no corruption). `usage.output` remains the server total.
			const timeoutMs = 45 * 60 * 1000;
			try {
				// Ollama `/api/chat`, streamed NDJSON + answer-only cap.
				return await streamAnswerCapNDJSON({
					url: endpointOllama,
					body: {
						model: profile.model,
						think: think ?? true,
						...(json === true ? { format: "json" } : {}),
						options: { temperature: temperature ?? 0, ...(topP === undefined ? {} : { top_p: topP }) },
						messages,
					},
					maxTokens,
					signal,
					timeoutMs,
					safetyCap: ANSWER_SAFETY_CAP,
				});
			} catch (ollamaError) {
				// llama-server-style OpenAI `/v1/chat/completions`, streamed SSE + answer-only cap.
				// The 35B / Qwen3.6 template reads enable_thinking from chat_template_kwargs,
				// not reasoning_effort; the fallback bound is the wall-clock timeout. No hard
				// output cap is sent (only the very high safety cap).
				return await streamAnswerCapSSE({
					url: endpointV1,
					body: {
						model: profile.model,
						temperature: temperature ?? 0,
						...(topP === undefined ? {} : { top_p: topP }),
						...(json === true ? { response_format: { type: "json_object" } } : {}),
						chat_template_kwargs: { enable_thinking: think ?? true },
						messages,
					},
					maxTokens,
					signal,
					timeoutMs,
					safetyCap: ANSWER_SAFETY_CAP,
				});
			}
		},
	};
}

function dreamModel(): DreamModel | null {
	const profile = selectedProfile;
	if (!profile || !selectedPort) return null;
	// Two transports serve one family: plain Ollama answers on /api/chat with
	// think:false; llama.cpp routers answer on /v1/chat/completions with the
	// thinking switch their template reads (reasoning_effort:"none" for the
	// Bonsai/Qwen3.8 family, chat_template_kwargs.enable_thinking:false for
	// the Qwen3.6 family — both are sent). Try Ollama first (small models
	// that path serves cheaply), then fall back to the OpenAI-style endpoint.
	const endpointOllama = `http://127.0.0.1:${selectedPort}/api/chat`;
	const endpointV1 = `http://127.0.0.1:${selectedPort}/v1/chat/completions`;
	return {
		id: profile.model,
		async complete({ system, prompt, examples, signal, maxTokens, think, json }) {
			const messages = [
				{ role: "system", content: system },
				...(examples ?? []).map((turn) => ({ role: turn.role, content: turn.content })),
				{ role: "user", content: prompt },
			];
			try {
				const ollamaResponse = await fetch(endpointOllama, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						model: profile.model,
						stream: false,
						think: think ?? false,
						...(json === true ? { format: "json" } : {}),
						options: { temperature: 0, num_predict: maxTokens === undefined ? Math.min(1600, profile.outputTokens) : ANSWER_SAFETY_CAP },
						messages,
					}),
					signal: signal ?? AbortSignal.timeout(180_000),
				});
				if (!ollamaResponse.ok) throw new Error(`ollama answered HTTP ${ollamaResponse.status}`);
				const ollamaBody = (await ollamaResponse.json()) as {
					message?: { content?: string };
					prompt_eval_count?: number;
					eval_count?: number;
				};
				return {
					text: String(ollamaBody?.message?.content ?? ""),
					usage: {
						input: Number(ollamaBody?.prompt_eval_count ?? 0),
						output: Number(ollamaBody?.eval_count ?? 0),
					},
				};
			} catch (ollamaError) {
				// Fall through to the llama-server-style OpenAI endpoint. The 4B/9B
				// via Ollama serve this too, just slower; the 35B on Bonsami answers
				// here. Both speak the same JSON shape.
				const openAIResponse = await fetch(endpointV1, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						model: profile.model,
						stream: false,
						temperature: 0,
						max_tokens: maxTokens === undefined ? Math.min(4096, profile.outputTokens) : ANSWER_SAFETY_CAP,
						...(json === true ? { response_format: { type: "json_object" } } : {}),
						// The Bonsai/Qwen3.8 template reads reasoning_effort ("none"
						// = thinking off); the Qwen3.6 / 35B template reads
						// chat_template_kwargs.enable_thinking (boolean) and ignores
						// reasoning_effort entirely. Send both — each is inert where
						// its template does not know it — so retention stays
						// thinking-off whichever family answers.
						reasoning_effort: "none",
						chat_template_kwargs: { enable_thinking: think ?? false },
						messages,
					}),
					signal: signal ?? AbortSignal.timeout(180_000),
				});
				if (!openAIResponse.ok) {
					const detail = await openAIResponse.text().catch(() => "");
					throw new Error(`The local service answered HTTP ${openAIResponse.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
				}
				const openAIBody = (await openAIResponse.json()) as {
					choices?: Array<{ message?: { content?: string } }>;
					usage?: { prompt_tokens?: number; completion_tokens?: number };
				};
				const choice = openAIBody?.choices?.[0];
				return {
					text: String(choice?.message?.content ?? ""),
					usage: {
						input: Number(openAIBody?.usage?.prompt_tokens ?? 0),
						output: Number(openAIBody?.usage?.completion_tokens ?? 0),
					},
				};
			}
		},
	};
}

/**
 * Retain a completed turn, then consider a dream.
 *
 * Both are background work: the user already has the answer, so neither may
 * delay the next prompt. A failure is reported through `memory` state rather
 * than thrown, because a memory problem must never break a conversation.
 */
function scheduleRetention(text: string, options: { isolated: boolean; sessionId: string | null }): void {
	const system = memory;
	if (!system || !text.trim()) return;
	// An isolated conversation reads nothing and writes nothing. The decision is
	// taken when the turn is scheduled, not inside the queued callback: a surface
	// switch between the two must not turn an isolated turn into a write.
	if (!retentionAllowed(options.isolated)) return;
	// Capture the whole identity now. The queue is shared and serialised, so by
	// the time this runs the user may have switched model, surface or session,
	// or disposed the session. Nothing below may read a global: the model (and
	// its endpoint), the session and the message time belong to the turn that
	// scheduled this work, not to whatever is open when it drains.
	const identity = {
		sessionId: options.sessionId,
		model: dreamModel(),
		at: new Date(),
	};
	retainQueue = retainQueue
		.then(async () => {
			await system.retain(text, identity.sessionId, { model: identity.model, at: identity.at });
			// The backlog trigger: enough unconsolidated facts justify a pass.
			const backlog = system.unconsolidatedCount();
			if (dreaming || backlog < 20) return;
			dreaming = true;
			try {
				await system.dream("backlog", undefined, identity.model);
			} finally {
				dreaming = false;
			}
		})
		.catch(() => undefined);
}

/** Ask the interface a question and wait for the answer. */
function question(
	method: string,
	params: Record<string, unknown> = {},
	options: { signal?: AbortSignal; timeout?: number } = {},
): Promise<unknown> {
	return new Promise((resolve) => {
		// An already-aborted signal never fires its listener: settle at once
		// instead of leaving a stale approval card hanging the turn.
		if (options.signal?.aborted) {
			resolve(undefined);
			return;
		}
		const id = String(++seq);
		const onAbort = (): void => finish(undefined);
		const finish = (value: unknown): void => {
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			pendingUI.delete(id);
			resolve(value);
		};
		const timer = options.timeout ? setTimeout(() => finish(undefined), options.timeout) : undefined;
		pendingUI.set(id, finish);
		emit({ type: "ui_request", id, method, ...params });
		options.signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** The profile a request selected, normalised for the kernel. */
function normaliseProfile(profile: ModelProfile): ModelProfile {
	return {
		id: String(profile.id),
		model: String(profile.model ?? profile.id),
		label: profile.label,
		context: Math.max(4096, Math.floor(Number(profile.context) || 16384)),
		outputTokens: Math.max(
			128,
			Math.min(generation.OUTPUT_TOKENS, Math.floor(Number(profile.outputTokens) || generation.OUTPUT_TOKENS)),
		),
		vision: profile.vision === true,
		memoryTier: memoryTier(profile.memoryTier),
		...(Number.isFinite(profile.headerTimeoutMs) ? { headerTimeoutMs: Math.max(1000, Math.floor(profile.headerTimeoutMs!)) } : {}),
	};
}

/** The reasoning level of a request, in the kernel's vocabulary. */
function toKernelThinking(value: unknown, fallback: ThinkingLevel): ThinkingLevel {
	if (value === undefined || value === null || value === "") return fallback;
	const text = String(value);
	if (["off", "on"].includes(text)) return text as ThinkingLevel;
	return generation.piThinking(text) as ThinkingLevel;
}

/**
 * The model request.
 *
 * The kernel hands over the transcript and the capability set; the worker turns
 * them into one request to the local gateway.
 */
const respond: RespondFn = (messages, loopConfig, signal) => {
	if (!selectedProfile) {
		// The RespondFn contract reports failures through the stream, never
		// by throwing: a synchronous throw here would wedge the turn loop.
		const errorMessage: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Choose an Ramo model" }],
			provider: "ramo",
			model: "unknown",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "error",
			timestamp: Date.now(),
			errorMessage: "Choose an Ramo model",
		};
		const stream = new EventStream<ResponseEvent, AssistantMessage>(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type for final result");
			},
		);
		queueMicrotask(() => {
			stream.push({ type: "start", partial: errorMessage });
			stream.push({ type: "error", reason: "error", error: errorMessage });
		});
		return stream;
	}
	const declarations = loopConfig.capabilities?.() ?? [];
	const tools = declarations.map((declaration) => ({
		type: "function" as const,
		function: {
			name: declaration.name,
			description: declaration.description,
			parameters: declaration.parameters,
		},
	}));
	// Convert first so the wire.ts masking projection has run; read the
	// per-call values it computed in this process and record them.
	const wireMessages = loopConfig.convertToLlm(messages);
	const nCtx = selectedProfile.context || 65536;
	const maskingRecord: MaskingCallRecord = {
		sessionId: host?.store.id ?? null,
		call: ++maskingCallSeq,
		at: new Date().toISOString(),
		projectedInput: lastProjectedInput,
		adjustedProjectedInput: lastAdjustedProjectedInput,
		prunedRemovedTokens: lastPrunedRemovedTokens,
		actualInput: null,
		threshold: MASK_THRESHOLD * nCtx,
		nCtx,
	};
	maskingCalls.push(maskingRecord);
	// Retain only a window for snapshots; paired records are already on disk.
	if (maskingCalls.length > 300) maskingCalls.splice(0, maskingCalls.length - 300);
	pendingMasking = maskingRecord;
	// Sampling: an explicit user override wins; otherwise the vendor profile
	// for this model and mode (tools available = agentic work, no tools =
	// chat; summaries/repairs are utility calls).
	// Saved cloud profiles use the provider's model defaults instead of
	// llama.cpp sampling defaults and the local unlimited-token sentinel.
	const isCloudProfile = selectedProfile.id.startsWith("api:");
	const samplingValues = isCloudProfile ? {} : sampling.samplingFor(
		`${selectedProfile.id} ${selectedProfile.model}`,
		{ agentic: tools.length > 0, utility: loopConfig.purpose !== "turn" },
	);
	const clampTemp = (value: number): number => Math.max(0, Math.min(2, value));
	const temperature = Number.isFinite(generationOptions.temperature)
		? clampTemp(Number(generationOptions.temperature))
		: samplingValues.temperature;
	const topP = Number.isFinite(generationOptions.topP) ? Number(generationOptions.topP) : samplingValues.topP;
	const topK = Number.isFinite(generationOptions.topK) ? Number(generationOptions.topK) : samplingValues.topK;
	const minP = Number.isFinite(generationOptions.minP) ? Number(generationOptions.minP) : samplingValues.minP;
	const responseStream = streamResponse(
		{
			profile: selectedProfile,
			messages: wireMessages,
			...(tools.length > 0 ? { tools } : {}),
			maxTokens: isCloudProfile ? undefined : selectedProfile.outputTokens,
			temperature,
			topP,
			topK,
			minP,
			// Per-call loop config wins (receipts/acks force thinking off);
			// the session level is only the fallback. Basalt cannot take the
			// unlimited -1 cap, so it gets the measured room left.
			transformPayload: (payload) => {
				const mode = generation.thinkingMode(loopConfig.thinkingLevel ?? host?.thinking ?? "off");
				if (isCloudProfile) return { ...payload, ramo_work_mode: mode };
				const next = generation.requestPolicy(payload, mode);
				if (vision.isBasaltQwen4Profile(selectedProfile)) {
					const projected = Number(lastProjectedInput) > 0 ? Number(lastProjectedInput) : Math.ceil(JSON.stringify(wireMessages).length / 4);
					next.max_tokens = generation.answerRoom(nCtx, projected);
				}
				return next;
			},
		},
		{ baseUrl: config.baseUrl, token: config.token },
		{ signal },
	);
	// Pair idempotently here as well as on message_end: direct respond()
	// callers (compaction summaries) never emit message_end, and their
	// record must not stay orphaned or clobber the pending slot forever.
	responseStream.result().then((message) => {
		if (maskingRecord.actualInput === null) {
			maskingRecord.actualInput = actualInputTokensOf(message);
			if (pendingMasking === maskingRecord) pendingMasking = null;
			appendMaskingStats(maskingRecord);
			emit({ type: "masking_stats", ...maskingRecord });
		}
	}).catch(() => {});
	return responseStream;
};

/** A capability the interface owns. The worker asks the interface to run it. */
function hostToolCapability(tool: HostToolDeclaration): Capability {
	return {
		name: tool.name,
		label: tool.name,
		description: String(tool.description ?? `${tool.name}, an Ramo capability.`),
		parameters: tool.parameters ?? { type: "object", properties: {}, additionalProperties: true },
		// The interface decides what these capabilities may do; they are not
		// project commands, so they never need a second approval.
		readOnly: true,
		async execute(_id, args, signal) {
			if (signal?.aborted) throw new Error("Tool cancelled");
			const result = await new Promise<unknown>((resolve, reject) => {
				const id = `host-${++seq}`;
				const onAbort = (): void => {
					clearTimeout(timer);
					pendingHost.delete(id);
					reject(new Error("Tool cancelled"));
				};
				const timer = setTimeout(() => {
					signal?.removeEventListener("abort", onAbort);
					pendingHost.delete(id);
					reject(new Error("Ramo capability timed out"));
				}, 90_000);
				pendingHost.set(id, {
					resolve: (value) => {
						clearTimeout(timer);
						signal?.removeEventListener("abort", onAbort);
						resolve(value);
					},
					reject: (error) => {
						clearTimeout(timer);
						signal?.removeEventListener("abort", onAbort);
						reject(error);
					},
				});
				signal?.addEventListener("abort", onAbort, { once: true });
				send({ kind: "hostTool", id, name: tool.name, args });
			});
			const text = typeof result === "string" ? result : JSON.stringify(result);
			const details: JsonObject = { result: (typeof result === "object" && result !== null ? result : { text }) as never };
			return { content: [{ type: "text", text }], details };
		},
	};
}

/**
 * The capabilities of the working directory.
 *
 * Chat and the project-bound conversation share them. The unified surface
 * offers the same files, search and shell everywhere, and the model decides
 * when a turn needs them.
 */
function workCapabilities(): Capability[] {
	return [
		createReadCapability(cwd),
		createWriteCapability(cwd),
		createEditCapability(cwd),
		...createMarkdownCapabilities(cwd),
		createRecallToolOutputCapability({ getMessages: () => host?.messages ?? [] }),
		createContextTrimCapability({ getMessages: () => host?.messages ?? [] }),
		createSocialReadCapability({ dataDir: config.dataDir }),
		createListCapability(cwd),
		createFindCapability(cwd),
		createGrepCapability(cwd),
		createPowerShellCapability(cwd, { sessionId: host?.store.id, model: selectedProfile?.id, emit: (event) => emit(event) }),
		createAgentSendCapability(),
		...createBrowserCapabilities({ baseUrl: config.baseUrl, token: config.token, profiles: config.profiles as never, logDir: path.join(config.dataDir, "browser-actions") }),
		...createEmailCapabilities({ baseUrl: config.baseUrl, token: config.token }),
		createDefineCapability(),
		...createAutomationCapabilities(),
	];
}

/** Attach a one-line glossary note to a word (spec v0.1 §5). The agent calls
 * `define`; the owner’s entries always override agent entries, enforced in code. */
function createDefineCapability(): Capability {
	return {
		name: "define",
		label: "define",
		description: "Attach a one-line glossary note to a word.",
		parameters: {
			type: "object",
			properties: {
				word: { type: "string", description: "The word to annotate (2–40 characters)." },
				note: { type: "string", description: "The one-line note to attach (1–160 characters)." },
			},
			required: ["word", "note"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params) {
			const word = typeof params.word === "string" ? params.word.trim() : "";
			const note = typeof params.note === "string" ? params.note.trim() : "";
			const result = upsertEntry(config.dataDir, { word, note, author: "agent" });
			if (!result.ok) throw new Error(result.reason);
			emit({ type: "word_notes_changed" });
			return {
				content: [{ type: "text", text: `Defined "${result.entry.word}" — ${result.entry.note} (by agent, ${result.entry.confirmed ? "confirmed" : "guess (unconfirmed)"}).` }],
				details: { entry: result.entry } as unknown as JsonObject,
			};
		},
	};
}

/**
 * Scheduled automations/reminders the agent can set itself, in every
 * frontend (same worker): create/list/delete entries in the shared
 * automations.json the hosts' schedulers tick. Delivery defaults to the
 * owner's Discord DM (discord: true) unless set false or to a session key.
 */
function createAutomationCapabilities(): Capability[] {
	const textResult = (text: string, details: JsonObject): CapabilityResult => ({
		content: [{ type: "text", text }],
		details,
	});
	const triggerDescription = (trigger: { type?: string; at?: string; every?: string; cron?: string }): string =>
		trigger.type === "at" ? `once at ${trigger.at}`
			: trigger.type === "every" ? `every ${trigger.every}`
				: trigger.type === "cron" ? `cron ${trigger.cron}`
					: String(trigger.type || "scheduled");
	return [
		{
			name: "automation_create",
			label: "automation_create",
			description: "Create a scheduled automation or one-shot reminder. It runs later on its own (no one present) with the prompt you give, and its answer is delivered to the owner on Discord by default. Use for reminders ('remind me in 10 minutes to…', trigger {type:'at', at:'in 10 minutes'}), recurring checks (every/cron). Times: ISO date-time, 'in 10 minutes', or wall-clock 'YYYY-MM-DD HH:MM' local.",
			parameters: {
				type: "object",
				properties: {
					name: { type: "string", description: "Short label for this automation/reminder." },
					prompt: { type: "string", description: "What Ramo should do/say when it fires (for a reminder: the reminder text itself, e.g. 'Remind the owner to call Sam')." },
					trigger: {
						type: "object",
						description: "When it runs: {type:'at', at:'in 10 minutes'|ISO} once; {type:'every', every:'1 hour'} recurring; {type:'cron', cron:'0 9 * * *'} recurring schedule.",
						properties: {
							type: { type: "string", enum: ["at", "every", "cron"] },
							at: { type: "string" },
							every: { type: "string" },
							cron: { type: "string" },
							tz: { type: "string" },
						},
						required: ["type"],
					},
					discord: { description: "Delivery: true (default) pushes the result to the owner’s Discord DM; false keeps it in chat history only; a string sets an explicit Discord session key.", type: ["boolean", "string"] },
				},
				required: ["name", "prompt", "trigger"],
				additionalProperties: false,
			},
			async execute(_toolCallId, params) {
				const entry = automations.createAutomation(config.dataDir, {
					name: String(params.name ?? ""),
					prompt: String(params.prompt ?? ""),
					trigger: params.trigger as { type?: string },
					discord: params.discord as boolean | string | undefined,
				});
				const when = triggerDescription(entry.trigger);
				return textResult(
					`Automation "${entry.name}" (${entry.id}) set: runs ${when}. Its answer will be delivered to Discord by default. It is stored in the owner’s automations and can be removed with automation_delete.`,
					{ entry } as unknown as JsonObject,
				);
			},
		},
		{
			name: "automation_list",
			label: "automation_list",
			description: "List the owner’s scheduled automations and reminders (id, name, trigger, Discord delivery, next run state).",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			async execute() {
				const items = automations.listAutomations(config.dataDir);
				if (!items.length) return textResult("No automations or reminders are set.", { automations: [] } as unknown as JsonObject);
				const lines = items.map((item: { id: string; name?: string; trigger?: { type?: string; at?: string; every?: string; cron?: string }; discord?: unknown }) =>
					`- ${item.name || item.id} [${item.id}] ${triggerDescription(item.trigger || {})} (Discord delivery: ${JSON.stringify(item.discord ?? null)})`);
				return textResult(`Existing automations/reminders:\n${lines.join("\n")}`, { automations: items } as unknown as JsonObject);
			},
		},
		{
			name: "automation_delete",
			label: "automation_delete",
			description: "Delete a scheduled automation or reminder by its id (from automation_list) or exact name.",
			parameters: {
				type: "object",
				properties: { id: { type: "string", description: "Automation id or exact name to delete." } },
				required: ["id"],
				additionalProperties: false,
			},
			async execute(_toolCallId, params) {
				const result = automations.deleteAutomation(config.dataDir, String(params.id ?? ""));
				if (!result.deleted) throw new Error(`No automation found matching "${String(params.id ?? "")}". Use automation_list to see the ids.`);
				return textResult(`Deleted automation "${result.entry?.name || result.entry?.id}".`, { deleted: true } as unknown as JsonObject);
			},
		},
	];
}

/** The one-line tool-description capability, backed by the full active registry. */
const toolInfoCapability = createToolInfoCapability({
	declarations: () =>
		knownCapabilities()
			.filter((capability) => capability.name !== "tool_info")
			.map((capability) => ({
				name: capability.name,
				description: capability.description,
				parameters: capability.parameters,
			})),
});
function knownCapabilities(): Capability[] {
	const capabilities: Capability[] = [];
	// The work capabilities belong to the surface, not to one mode of it. The
	// working directory is the conversation's folder in Chat and the chosen
	// project in a project-bound conversation, and the same tools work in both.
	capabilities.push(...workCapabilities());
	// Memory is offered to every conversation: they all share one store.
	//
	// The Chat surface used to declare its own `memory_recall` and
	// `memory_save`, backed by the renderer's previous store. Those
	// declarations are gone, so the worker's versions are the only ones: one
	// tool name never has two implementations. While an interface does declare
	// a name, that declaration still wins.
	const declared = new Set(capabilityTools.map((tool) => tool.name));
	const memoryCapabilities = memoryIsolation ? [] : (memory?.capabilities() ?? []);
	capabilities.push(...memoryCapabilities.filter((capability) => !declared.has(capability.name)));
	for (const tool of capabilityTools) capabilities.push(hostToolCapability(tool));
	for (const definition of mcp.tools) {
		if (definition.exposure === "hidden") continue;
		capabilities.push(mcp.capability(definition));
	}
	// Lazy discovery: the one-line describe tool is always available.
	capabilities.push(toolInfoCapability);
	return capabilities.filter((capability) => !excludedToolNames.has(capability.name));
}

/** The `codemode` capability, which calls the other capabilities. */
const codemodeCapability = createCodemodeCapability({
	declarations: () => {
		const active = new Set(activeCapabilities().map((capability) => capability.name));
		return knownCapabilities()
			.filter((capability) => active.has(capability.name))
			.map((capability) => ({
				name: capability.name,
				description: capability.description,
				parameters: capability.parameters,
			}));
	},
	invoke: async (name, args, signal): Promise<CapabilityResult> => {
		if (!host) throw new Error("No session is open");
		return host.invokeCapability(name, args, signal);
	},
});

/** The capabilities the model may call right now. */
function activeCapabilities(): Capability[] {
	const all = [...knownCapabilities(), codemodeCapability];
	if (activeToolNames) return all.filter((capability) => activeToolNames?.includes(capability.name));
	// The unified surface offers the whole set in every mode. The interface
	// can still narrow it with `settings`, and an isolated conversation still
	// loses the memory capabilities, but the files, the search and the shell
	// are there whether the conversation is a chat or a project task.
	return all;
}

/** Hand the active capability set to the kernel. */
function publishCapabilities(): void {
	host?.setCapabilities(activeCapabilities());
}

/** The tools the interface lists. */
function declaredTools(): { name: string; label: string; description: string; parameters: JsonObject }[] {
	return [...knownCapabilities(), codemodeCapability].map((capability) => ({
		name: capability.name,
		label: capability.label,
		description: capability.description,
		parameters: capability.parameters,
	}));
}

/** Read the skills and prompt templates the session may use. */
function loadSessionResources(): void {
	if (capabilityMode === "assistant") {
		skills = [];
		prompts = [];
		resourceDiagnostics = [];
		host?.setSkills([]);
		return;
	}
	const foundSkills = loadSkills({ cwd, agentDir: agentDir(), trusted });
	const foundPrompts = loadPromptTemplates({ cwd, agentDir: agentDir(), trusted });
	skills = foundSkills.skills;
	prompts = foundPrompts.templates;
	resourceDiagnostics = [...foundSkills.diagnostics, ...foundPrompts.diagnostics].map(describeDiagnostic);
	host?.setSkills(skills);
}

function describeDiagnostic(diagnostic: ResourceDiagnostic): string {
	return `${diagnostic.path ? `${diagnostic.path}: ` : ""}${diagnostic.message}`;
}

/** What the interface reads about the session's resources. */
function resources(): Record<string, unknown> {
	return {
		skills: skills.map((skill) => ({
			name: skill.name,
			description: skill.description,
			path: skill.filePath,
			source: skill.source,
			disableModelInvocation: skill.disableModelInvocation,
		})),
		prompts: prompts.map((prompt) => ({
			name: prompt.name,
			description: prompt.description,
			argumentHint: prompt.argumentHint,
			path: prompt.filePath,
			source: prompt.source,
			content: prompt.content,
		})),
		extensions: [],
		diagnostics: [...mcp.diagnostics, ...resourceDiagnostics],
		tools: declaredTools(),
		activeTools: activeCapabilities().map((capability) => capability.name),
		// Memory is a resource of the session, so the interface reads it through
		// the existing method rather than a new protocol call.
		memory: memory
			? {
					...memory.status(),
					capabilities: (memory.capabilities() ?? []).map((capability) => capability.name),
					dreams: memory.dreams().length,
				}
			: null,
	};
}

/** The state the interface reads. */
function snapshot(): Snapshot {
	if (!host) {
		return {
			cwd,
			mode: capabilityMode,
			permission,
			trusted,
			busy: false,
			model: selectedProfile?.id,
			thinking: "off",
			messages: [],
			contextMessageCount: 0,
			generation: {
				mode: "off",
				outputTokens: null,
				contextWindow: selectedProfile?.context ?? 16384,
			},
			context: { tokens: null, contextWindow: selectedProfile?.context ?? 16384, percent: null },
			compaction: null,
			stats: { userMessages: 0, assistantMessages: 0, toolResults: 0, totalMessages: 0, toolCalls: 0 },
			changes: [],
			maskingStats: maskingCalls,
		};
	}
	const state = host.snapshot();
	const mode = generation.thinkingMode(state.thinking);
	return {
		...state,
		messageEntryIds: host.store.branchEntries().filter(entry => entry.type === "message").map(entry => entry.id),
		trusted,
		generation: {
			mode,
			outputTokens: null,
			contextWindow: state.generation.contextWindow,
		},
		maskingStats: maskingCalls,
	};
}

function requireSession(): KernelHost {
	if (!host) throw new Error("Open a project first");
	return host;
}

/** Stop the session and every server it started. */
async function disposeSession(): Promise<void> {
	const old = host;
	host = null;
	skills = [];
	prompts = [];
	resourceDiagnostics = [];
	if (old) await old.abort();
	await mcp.closeAll();
}

/** Select the model of the session. */
async function setProfile(profile: ModelProfile | undefined, thinking?: unknown): Promise<ModelProfile> {
	if (!profile) throw new Error("Choose an Ramo model");
	const selected = normaliseProfile(profile);
	// The local service port travels with the profile the desktop sent. It is not
	// part of the kernel's profile type, but the embedding arm needs it, so it is
	// captured here rather than guessed.
	const port = Number((profile as unknown as { port?: number }).port);
	if (Number.isFinite(port) && port > 0) selectedPort = port;
	selectedProfile = selected;
	config.profiles = (config.profiles ?? []).some((entry) => entry.id === selected.id)
		? config.profiles.map((entry) => (entry.id === selected.id ? selected : entry))
		: [...(config.profiles ?? []), selected];
	if (host) {
		host.setModel({ profile: selected, respond }, toKernelThinking(thinking, host.thinking));
	}
	send({
		kind: "modelOwner",
		model: selected.id,
		context: selected.context,
		outputTokens: selected.outputTokens,
	});
	return selected;
}

/** Normalise the optional run/edit repair loop configuration. */
function parseRepair(raw: unknown): RepairConfig | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const config = raw as Record<string, unknown>;
	const command = String(config.command ?? config.checkCommand ?? "");
	if (!command.trim()) return undefined;
	const maxRounds = Number(config.maxRounds ?? 2);
	return {
		command,
		maxRounds: Number.isFinite(maxRounds) ? Math.max(0, Math.min(3, maxRounds)) : 2,
		escalationModel: typeof config.escalationModel === "string" ? config.escalationModel : undefined,
		escalationThinking: typeof config.escalationThinking === "string" ? config.escalationThinking : undefined,
	};
}

/** The session file a request refers to. */
function resolveStore(params: Record<string, unknown>): SessionStore {
	if (params.sessionId) {
		const id = String(params.sessionId);
		const file = SessionStore.findById(sessionDir(), id);
		if (file) return SessionStore.open(file);
		if (params.allowNewSession) return SessionStore.create(sessionDir(), cwd, { id });
		if (Array.isArray(params.history)) return SessionStore.create(sessionDir(), cwd);
		throw new Error("Session was not found for this project");
	}
	return SessionStore.create(sessionDir(), cwd);
}

/** Write the history the interface carried over into a new session. */
function restoreHistory(store: SessionStore, history: unknown, profile: ModelProfile): void {
	if (!Array.isArray(history) || store.branchMessages().length > 0) return;
	for (const entry of history as { role?: string; content?: string; images?: unknown }[]) {
		if (!entry || !["user", "assistant"].includes(String(entry.role))) throw new Error("Invalid historical message role");
		const text = String(entry.content ?? "");
		if (entry.role === "user") {
			const content: UserBlock[] = [{ type: "text", text }];
			for (const image of vision.validateImages(entry.images as never) ?? []) {
				content.push({ type: "image", data: image.data, mimeType: image.mimeType });
			}
			store.appendMessage({ role: "user", content, timestamp: Date.now() });
			continue;
		}
		store.appendMessage({
			role: "assistant",
			content: [{ type: "text", text }],
			provider: "ramo",
			model: profile.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		});
	}
}

/** Open a session. */
async function open(raw: Record<string, unknown>): Promise<Snapshot> {
	let params = raw;
	if (params.cwd === cwd) params = { ...capabilityConfig, ...params };
	if (opening) throw new Error("Project is opening");
	if (host && host.isBusy) throw new Error("Stop the active task before switching project");
	const target = fs.realpathSync(String(params.cwd ?? ""));
	if (!fs.statSync(target).isDirectory()) throw new Error("Project directory does not exist");
	if (!params.trusted) throw new Error("Project trust is required before loading project instructions or executing tools");
	// Validate before disposing anything: a failed open must leave the
	// current session and the worker globals exactly as they were.
	if (!params.profile) throw new Error("Choose an Ramo model");
	if (params.sessionId && !params.allowNewSession && !Array.isArray(params.history)) {
		if (!SessionStore.findById(sessionDir(), String(params.sessionId))) {
			throw new Error("Session was not found for this project");
		}
	}
	opening = true;
	try {
		await disposeSession();
		capabilityTools = Array.isArray(params.hostTools) ? (params.hostTools as HostToolDeclaration[]) : [];
		capabilityMode = params.mode === "assistant" ? "assistant" : "project";
		capabilityContext = String(params.context ?? "");
		generationOptions = (params.generation ?? {}) as GenerationOptions;
		cwd = target;
		trusted = true;
		permission = (["read", "ask", "full"] as string[]).includes(String(params.permission))
			? (params.permission as PermissionMode)
			: "ask";
		activeToolNames = null;
		excludedToolNames = new Set(Array.isArray(params.excludeTools) ? params.excludeTools.map(String) : []);
		// Legacy scope is resolved by the profile migration before the first open.
		memoryIsolation = params.memoryIsolation === true;
		fs.mkdirSync(agentDir(), { recursive: true });
		fs.mkdirSync(sessionDir(), { recursive: true });
		loadSessionResources();

		const profile = await setProfile(params.profile as ModelProfile, params.thinking ?? "off");
		// Memory is loaded before the host so the first system prompt already
		// carries it. The legacy fact-store migration is a one-time tool
		// (tools/memory-migrate.mjs) run against the real directory, not a
		// startup step.
		const system = ensureMemory();
		try {
			await system.initialize();
		} catch {
			// A memory problem must never prevent a session from opening.
		}
		const store = resolveStore(params);
		if (params.rebindCwd === true) store.setCwd(target);
		host = new KernelHost({
			cwd,
			dataDir: config.dataDir,
			mode: capabilityMode,
			permission,
			model: { profile, respond },
			thinkingLevel: toKernelThinking(params.thinking, "off"),
			capabilities: activeCapabilities(),
			context: capabilityContext,
			// An isolated conversation carries no memory at all: neither the
			// capabilities nor the section of the prompt that carries the hot
			// file.
			memory: () => (memoryIsolation ? "" : system.promptSection()),
			skills,
			store,
			bridge: agentBridge(),
			policy: generation.compactionPolicy(profile.context),
			onEvent: (event: HostEvent) => {
				if (event.type === "agent_start") resetBrowserTurnBudget();
				if (event.type === "tool_execution_end" && ["write", "edit"].includes(event.toolName)) {
					emit({ type: "changes", changes: host?.changesSnapshot() ?? [] });
				}
				// Pair the per-call masking projection with the actual server count.
				if (event.type === "message_end" && event.message.role === "assistant") {
					const record = pendingMasking ?? maskingCalls[maskingCalls.length - 1];
					if (record && record.actualInput === null) {
						record.actualInput = actualInputTokensOf(event.message);
						pendingMasking = null;
						appendMaskingStats(record);
						emit({ type: "masking_stats", ...record });
					}
				}
				emit(event as unknown as Record<string, unknown>);
			},
			ask: (method, params, options) => question(method, params, options),
			repair: parseRepair(params.repair),
			onEscalate: async (modelId, thinking) => {
				const target = (config.profiles ?? []).find((entry) => entry.id === modelId || entry.model === modelId);
				if (!target) return false;
				await setProfile(target, thinking);
				return true;
			},
		});
		host.load();
		restoreHistory(store, params.history, profile);
		host.load();
		// Masking telemetry is per-session: do not carry the previous
		// session's call window (or its pending slot) into this one.
		maskingCalls = [];
		pendingMasking = null;
		await mcp.load(cwd, agentDir());
		publishCapabilities();
		capabilityConfig = {
			mode: capabilityMode,
			hostTools: capabilityTools,
			context: capabilityContext,
			generation: generationOptions,
		};
		emit({ type: "opened", state: snapshot() });
		return snapshot();
	} finally {
		opening = false;
	}
}

/** The request methods the service may call. */
async function handle(method: string, params: Record<string, unknown>): Promise<unknown> {
	switch (method) {
		case "init":
			config = params as unknown as WorkerConfig;
			// Memory is loaded before the first session, so the store and its
			// projection exist as soon as the worker does.
			await startMemory();
			resetMaskingStats();
			return { version: "3.0.0", node: process.version };
		case "open":
			return open(params);
		case "state":
			return snapshot();
		case "sessions":
			return SessionStore.list(sessionDir(), params.cwd ? String(params.cwd) : params.all === true ? undefined : cwd);
		case "prompt": {
			const session = requireSession();
			const images = vision.validateImages(params.images as never);
			const videos = vision.validateVideos(params.videos as never);
			const text = expandPromptTemplate(String(params.text ?? ""), prompts);
			if (session.isBusy) {
				if (images?.length || videos?.length) throw new Error("Stop the active task before sending images or videos.");
				if (params.queue === "steer") session.steer(text);
				else session.followUp(text);
				return snapshot();
			}
			if (params.profile) await setProfile(params.profile as ModelProfile, params.thinking ?? session.thinking);
			if (images?.length && !selectedProfile?.vision) throw new Error("This model is not configured for vision.");
			// Video gate: only Qwen4 on Basalt reads video; never auto-switch.
			if (videos?.length && !vision.isBasaltQwen4Profile(selectedProfile)) {
				throw new Error(`Video needs Qwen 4 35B (Basalt) — this chat is on ${selectedProfile?.label || selectedProfile?.id || "another model"}. Switch to Qwen 4 35B (Basalt) in the model picker, then resend the video.`);
			}
			await session.prompt(
				text || (videos?.length ? "Describe the attached video." : images?.length ? "Describe the attached image." : ""),
				images?.map((image) => ({ data: image.data, mimeType: image.mimeType })),
				videos?.map((video: { data: string; mimeType: string; name?: string }) => ({ data: video.data, mimeType: video.mimeType, name: video.name })),
				typeof params.instruction === "string" && params.instruction ? params.instruction : undefined,
			);
			// Retention runs after the answer, in the background. The user already
			// has the reply, so a slow extractor must not delay anything. The
			// isolation and the session are captured now, while this turn is the
			// one being retained.
			const result = snapshot();
			const last = result.messages.at(-1);
			if (last?.role === "assistant" && last.stopReason !== "error" && last.stopReason !== "aborted"
				&& last.content.some(block => block.type === "text" && block.text.trim())) {
				scheduleRetention(text, { isolated: memoryIsolation, sessionId: host?.store.id ?? null });
			}
			return result;
		}
		case "abort":
			for (const resolve of pendingUI.values()) resolve(undefined);
			await host?.abort();
			return snapshot();
		case "uiResponse":
			pendingUI.get(String(params.id))?.(params.value);
			return true;
		case "resources":
			requireSession();
			return resources();
		case "reload": {
			requireSession();
			loadSessionResources();
			await mcp.load(cwd, agentDir());
			publishCapabilities();
			return resources();
		}
		case "rename": {
			const session = requireSession();
			session.store.setName(String(params.name ?? ""));
			return snapshot();
		}
		case "compact": {
			const session = requireSession();
			await session.compact(params.instructions ? String(params.instructions) : undefined);
			return snapshot();
		}
		case "settings": {
			const session = requireSession();
			if (session.isBusy) throw new Error("Stop the active task before changing sessions or settings");
			if (["read", "ask", "full"].includes(String(params.permission))) {
				permission = params.permission as PermissionMode;
				session.setPermission(permission);
			}
			if (params.thinking) session.setThinkingLevel(toKernelThinking(params.thinking, session.thinking));
			if (params.repair !== undefined) session.setRepair(parseRepair(params.repair));
			if (Array.isArray(params.tools)) {
				activeToolNames = [...new Set((params.tools as unknown[]).map((name) => String(name)))];
				publishCapabilities();
			}
			return snapshot();
		}
		case "tree":
			return requireSession().store.tree();
		case "changes":
			return host?.changesSnapshot() ?? [];
		case "fork": {
			const session = requireSession();
			if (session.isBusy) throw new Error("Stop the active task before changing sessions or settings");
			const branched = session.store.createBranch(params.entryId ? String(params.entryId) : undefined);
			return open({
				cwd,
				trusted,
				permission,
				profile: selectedProfile,
				sessionId: branched.id,
				thinking: session.thinking,
				memoryIsolation,
			});
		}
		case "navigateTree": {
			const session = requireSession();
			session.navigateTo(String(params.entryId ?? ""));
			return snapshot();
		}
		case "reviseMessage": {
			const session = requireSession();
			if (session.isBusy) throw new Error("Wait for this conversation to finish.");
			session.store.reviseMessage(String(params.entryId), typeof params.text === "string" ? params.text : undefined);
			session.load();
			return snapshot();
		}
		case "deleteTurn": {
			const session = requireSession();
			session.deleteTurn(String(params.entryId ?? ""));
			return snapshot();
		}
		case "background_jobs":
			return backgroundJobsSnapshot();
		case "palette": {
			// User-level commands and skills are available in both Chat and
			// project sessions. Project resources stay project-only.
			const foundSkills = loadSkills({ cwd, agentDir: agentDir(), trusted: false });
			const foundPrompts = loadPromptTemplates({ cwd, agentDir: agentDir(), trusted: false });
			return {
				skills: foundSkills.skills.map((skill) => ({ name: skill.name, description: skill.description, source: skill.source })),
				prompts: foundPrompts.templates.map((prompt) => ({
					name: prompt.name,
					description: prompt.description,
					argumentHint: prompt.argumentHint,
					source: prompt.source,
				})),
			};
		}
		case "undo_status":
			return requireSession().undoStatus();
		case "undo": {
			const session = requireSession();
			const result = session.undo(params.entryId ? String(params.entryId) : undefined);
			emit({ type: "changes", changes: session.changesSnapshot() });
			return { ...result, ...snapshot() };
		}
		case "export": {
			const session = requireSession();
			if (session.isBusy) throw new Error("Stop the active task before changing sessions or settings");
			return { text: session.store.export(), name: path.basename(session.store.path) };
		}
		case "import": {
			requireSession();
			const text = String(params.text ?? "");
			if (Buffer.byteLength(text) > 32 * 1024 * 1024) throw new Error("Session exceeds 32 MiB");
			return { sessionId: importSession(sessionDir(), text, cwd) };
		}
		case "terminalStart":
		case "terminalInput":
		case "terminalResize":
		case "terminalStop":
			throw new Error("The terminal view was removed. Use the Ramo conversation.");
		case "installPackage":
		case "removePackage":
			throw new Error("Package installation was removed with the Pi harness.");
		case "shutdown":
			await disposeSession();
			setTimeout(() => process.exit(0), 20);
			return true;
		case "word_notes": {
			const op = String(params.op ?? "list");
			if (op === "list") return { entries: listGlossary(config.dataDir) };
			const key = String(params.key ?? "");
			if (!key) throw new Error("word_notes needs a key");
			if (op === "confirm") return confirmEntry(config.dataDir, key);
			if (op === "edit") return editEntry(config.dataDir, key, String(params.note ?? ""));
			if (op === "delete") return deleteEntry(config.dataDir, key);
			throw new Error("Unknown word_notes op: " + op);
		}
		default:
			throw new Error("Unknown worker request: " + method);
	}
}

/** One mutation at a time; the read-only methods may run beside them. */
let mutation: string | null = null;
const concurrent = new Set([
	"state",
	"sessions",
	"resources",
	"tree",
	"changes",
	"abort",
	"uiResponse",
	"terminalInput",
	"terminalResize",
	"shutdown",
]);

async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
	if (concurrent.has(method)) return handle(method, params);
	if (mutation) {
		if (method === "prompt" && mutation === "prompt" && host?.isBusy) {
			// Same normalisation as the handle("prompt") path: expand prompt
			// templates, reject images mid-turn, never queue empty text.
			if (vision.validateImages(params.images as never)?.length || vision.validateVideos(params.videos as never)?.length) {
				throw new Error("Stop the active task before sending images or videos.");
			}
			const text = expandPromptTemplate(String(params.text ?? ""), prompts);
			if (!text.trim()) throw new Error("Cannot queue an empty message");
			if (params.queue === "steer") host.steer(text);
			else host.followUp(text);
			return snapshot();
		}
		throw new Error("Stop the active task before changing sessions or settings");
	}
	mutation = method;
	try {
		return await handle(method, params);
	} finally {
		mutation = null;
	}
}

process.on("message", (packet: Record<string, unknown>) => {
	if (packet.kind === "hostToolResponse") {
		const pending = pendingHost.get(String(packet.id));
		if (pending) {
			pendingHost.delete(String(packet.id));
			if (packet.error) pending.reject(new Error(String(packet.error)));
			else pending.resolve(packet.result);
		}
		return;
	}
	if (packet.kind === "searchResponse") return;
	if (packet.kind !== "request") return;
	const id = packet.id as string;
	Promise.resolve()
		.then(() => dispatch(String(packet.method), (packet.params ?? {}) as Record<string, unknown>))
		.then(
			(result) => send({ kind: "response", id, result }),
			(error: unknown) => send({ kind: "response", id, error: error instanceof Error ? error.message : String(error) }),
		);
});

process.on("disconnect", () => {
	// The gateway may have crashed or been stopped while an MCP/browser tool
	// was waiting. A bounded exit frees this worker's executable even then.
	const deadline = setTimeout(() => process.exit(1), 3500);
	void disposeSession().then(
		() => { clearTimeout(deadline); process.exit(0); },
		() => { clearTimeout(deadline); process.exit(1); },
	);
});
