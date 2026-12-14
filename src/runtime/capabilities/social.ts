/**
 * `social_read` — Reddit / TikTok / YouTube / X reading via Monid's free tier.
 *
 * One tool, per-platform operations, modeled on `x_read`. Calls go through
 * Monid's documented REST shape — `POST https://api.monid.ai/v1/run` with
 * `Authorization: Bearer <key>` and `{provider, endpoint, input}` — using
 * only the free endpoints (`/free/...`). Respects the free limits in code
 * (50 calls/hour, 200/day across the social endpoints; empty results don't
 * count) with usage persisted beside the session store, and trims results
 * hard so transcripts/comment threads never dump wholesale into context.
 * The endpoint table below is the single place to correct if Monid's
 * catalog renames a provider slug (verify with a key via inspect, which is
 * free — see docs.monid.ai/api/inspect).
 */

import fs from "node:fs";
import path from "node:path";
import type { Capability, CapabilityResult, JsonObject } from "../kernel/types.js";

const MONID_RUN_URL = "https://api.monid.ai/v1/run";
const MONID_RUN_POLL_BASE = "https://api.monid.ai/v1/runs";

/** Free-tier provider slug for the social endpoints (see header note). */
const SOCIAL_PROVIDER = "sft";

/**
 * Free endpoints only — paths verified against freeapi.so's published list,
 * input schemas verified via POST /v1/inspect (provider "sft", Dec 2026):
 * most endpoints are strict (`additionalProperties: false`) with one
 * canonical required field (`post` / `video` / `channel` / `handle` /
 * `query` / `subreddit`) and an optional capped `limit`. Search endpoints
 * accept NO sort/timeframe — sending either is a 400 upstream.
 */
interface SocialEndpointSpec {
	endpoint: string;
	/** Canonical required input field for this operation. */
	required: string;
	/** Server-side limit maximum when the schema allows `limit`. */
	limitMax?: number;
}

const ENDPOINT_SPECS: Readonly<Record<string, SocialEndpointSpec>> = {
	"reddit.search": { endpoint: "/free/reddit/search", required: "query", limitMax: 10 },
	"reddit.subreddit-posts": { endpoint: "/free/reddit/subreddit-posts", required: "subreddit", limitMax: 25 },
	"reddit.post": { endpoint: "/free/reddit/post", required: "post" },
	"reddit.comments": { endpoint: "/free/reddit/comments", required: "post", limitMax: 50 },
	"reddit.user": { endpoint: "/free/reddit/user", required: "handle" },
	"tiktok.search": { endpoint: "/free/tiktok/search", required: "query", limitMax: 20 },
	"tiktok.profile": { endpoint: "/free/tiktok/profile", required: "handle" },
	"tiktok.videos": { endpoint: "/free/tiktok/videos", required: "handle", limitMax: 10 },
	"tiktok.video": { endpoint: "/free/tiktok/video", required: "video" },
	"tiktok.comments": { endpoint: "/free/tiktok/comments", required: "video", limitMax: 50 },
	"tiktok.transcript": { endpoint: "/free/tiktok/transcript", required: "video" },
	"youtube.search": { endpoint: "/free/youtube/search", required: "query", limitMax: 10 },
	"youtube.video": { endpoint: "/free/youtube/video", required: "video" },
	"youtube.transcript": { endpoint: "/free/youtube/transcript", required: "video" },
	"youtube.comments": { endpoint: "/free/youtube/comments", required: "video", limitMax: 20 },
	"youtube.channel": { endpoint: "/free/youtube/channel", required: "channel" },
	"youtube.channel-videos": { endpoint: "/free/youtube/channel-videos", required: "channel", limitMax: 10 },
	"x.search": { endpoint: "/free/x/search", required: "query", limitMax: 20 },
	"x.profile": { endpoint: "/free/x/profile", required: "handle" },
};

/**
 * Build the exact upstream input for an operation from model-friendly
 * aliases (url/id/post_id/video_id/handle/username/channel_id all map onto
 * the canonical field). Only canonical fields are ever sent — the free
 * endpoints reject unknown fields.
 */
export function buildSocialInput(key: string, params: Record<string, unknown>): Record<string, unknown> {
	const spec = ENDPOINT_SPECS[key];
	if (!spec) return {};
	const pick = (...names: string[]): unknown => {
		for (const name of names) {
			const value = params[name];
			if (value !== undefined && value !== "") return value;
		}
		return undefined;
	};
	const limitProvided = params.limit !== undefined && params.limit !== "";
	const withLimit = (): number | undefined => {
		if (!limitProvided || !spec.limitMax) return undefined;
		const value = Math.floor(Number(params.limit));
		return Number.isFinite(value) ? Math.min(spec.limitMax, Math.max(1, value)) : spec.limitMax;
	};
	const out: Record<string, unknown> = {};
	const put = (field: string, value: unknown): void => { if (value !== undefined) out[field] = value; };
	const finish = (): Record<string, unknown> => {
		const limit = withLimit();
		if (limit !== undefined) out.limit = limit;
		return out;
	};
	switch (key) {
		case "reddit.search":
		case "tiktok.search":
		case "youtube.search":
			put("query", pick("query"));
			return finish();
		case "reddit.subreddit-posts": {
			put("subreddit", pick("subreddit", "id", "query"));
			const sort = pick("sort");
			if (sort && ["hot", "new", "top"].includes(String(sort))) out.sort = sort;
			return finish();
		}
		case "reddit.post":
			put("post", pick("post", "url", "post_id", "id"));
			return out;
		case "reddit.comments":
			put("post", pick("post", "url", "post_id", "id"));
			return finish();
		case "reddit.user":
			put("handle", pick("handle", "username", "id"));
			return out;
		case "tiktok.profile":
			put("handle", pick("handle", "username", "id"));
			return out;
		case "tiktok.videos":
			put("handle", pick("handle", "username", "id"));
			return finish();
		case "tiktok.video":
		case "tiktok.transcript":
			put("video", pick("video", "url", "id", "video_id"));
			return out;
		case "tiktok.comments":
			put("video", pick("video", "url", "id", "video_id"));
			return finish();
		case "youtube.video":
			put("video", pick("video", "url", "id", "video_id"));
			return out;
		case "youtube.transcript":
			put("video", pick("video", "url", "id", "video_id"));
			put("language", pick("language"));
			return out;
		case "youtube.comments":
			put("video", pick("video", "url", "id", "video_id"));
			return finish();
		case "youtube.channel":
			put("channel", pick("channel", "channel_id", "handle", "id", "url"));
			return out;
		case "youtube.channel-videos":
			put("channel", pick("channel", "channel_id", "handle", "id", "url"));
			return finish();
		case "x.search":
			put("query", pick("query"));
			return finish();
		case "x.profile":
			put("handle", pick("handle", "username", "id"));
			return out;
		default:
			return out;
	}
}

/** Free-tier caps enforced here (Monid resets at 00:00 UTC). */
export const MONID_HOUR_LIMIT = 50;
export const MONID_DAY_LIMIT = 200;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
const STRING_CAP = 2000;
const TOTAL_CAP = 12000;

export interface SocialReadOptions {
	/** Data dir for the usage ledger (`monid-usage.json`). */
	dataDir: string;
	/** Injectable fetch (tests). */
	fetchImpl?: typeof fetch;
	/** Injectable key resolver (tests); defaults to env/config resolution. */
	getKey?: () => string;
	/** Injectable clock (tests). */
	nowFn?: () => Date;
}

/**
 * Resolve the Monid key: env first, then the local config
 * (`search.monidApiKey` in api-providers.json, same pattern as AnySearch),
 * then the "Monid API Key" variable in the app defaults store.
 */
export function resolveMonidKey(
	env: Record<string, string | undefined>,
	apiProviders: unknown,
	defaults: unknown,
): string {
	const fromEnv = String(env.RAMO_MONID_API_KEY || env.MONID_API_KEY || "").trim();
	if (fromEnv) return fromEnv;
	const fromConfig = apiProviders && typeof apiProviders === "object"
		? String(((apiProviders as Record<string, unknown>).search as Record<string, unknown> | undefined)?.monidApiKey || "").trim()
		: "";
	if (fromConfig) return fromConfig;
	if (defaults && typeof defaults === "object") {
		for (const value of Object.values(defaults as Record<string, unknown>)) {
			if (value && typeof value === "object" && (value as Record<string, unknown>).name === "Monid API Key") {
				return String((value as Record<string, unknown>).value || "").trim();
			}
		}
	}
	return "";
}

function defaultGetKey(dataDir: string): string {
	try {
		const apiProviders = JSON.parse(fs.readFileSync(path.join(path.dirname(dataDir), "api-providers.json"), "utf8"));
		if (apiProviders) {
			const key = resolveMonidKey(process.env, apiProviders, null);
			if (key) return key;
		}
	} catch { /* fall through */ }
	if (String(process.env.RAMO_MONID_API_KEY || process.env.MONID_API_KEY || "").trim()) {
		return resolveMonidKey(process.env, null, null);
	}
	const candidates = [
		path.join(path.dirname(process.argv[1] || ""), "..", "config", "defaults.json"),
		path.join(process.cwd(), "src", "config", "defaults.json"),
		path.join(process.cwd(), "config", "defaults.json"),
	];
	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
			const key = resolveMonidKey({}, null, parsed);
			if (key) return key;
		} catch { /* try next */ }
	}
	return "";
}

interface MonidUsage {
	day: string;
	hour: string;
	dayCount: number;
	hourCount: number;
}

function usageKeys(now: Date): { day: string; hour: string } {
	const iso = now.toISOString();
	return { day: iso.slice(0, 10), hour: iso.slice(0, 13) };
}

function loadUsage(file: string, now: Date): MonidUsage {
	const { day, hour } = usageKeys(now);
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<MonidUsage>;
		if (parsed && parsed.day === day) {
			return {
				day,
				hour: parsed.hour === hour ? hour : hour,
				dayCount: Number(parsed.dayCount) || 0,
				hourCount: parsed.hour === hour ? Number(parsed.hourCount) || 0 : 0,
			};
		}
	} catch { /* first run */ }
	return { day, hour, dayCount: 0, hourCount: 0 };
}

function saveUsage(file: string, usage: MonidUsage): void {
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(usage)}\n`, "utf8");
		fs.renameSync(tmp, file);
	} catch { /* ledger is best-effort; the service still enforces its own cap */ }
}

function quotaMessage(usage: MonidUsage): string | null {
	if (usage.hourCount >= MONID_HOUR_LIMIT) {
		return `Monid free limit reached: ${usage.hourCount}/${MONID_HOUR_LIMIT} social calls this hour. The hourly allowance resets at the next hour (UTC).`;
	}
	if (usage.dayCount >= MONID_DAY_LIMIT) {
		return `Monid free limit reached: ${usage.dayCount}/${MONID_DAY_LIMIT} social calls today. The daily allowance resets at 00:00 UTC.`;
	}
	return null;
}

/** Trim a provider payload for context: cap arrays, long strings, and total size. */
export function trimSocialOutput(value: unknown, limit: number): unknown {
	const walk = (node: unknown, depth: number): unknown => {
		if (depth > 6) return "…";
		if (typeof node === "string") return node.length > STRING_CAP ? `${node.slice(0, STRING_CAP)}…` : node;
		if (Array.isArray(node)) return node.slice(0, limit).map((entry) => walk(entry, depth + 1));
		if (node && typeof node === "object") {
			const out: Record<string, unknown> = {};
			for (const [key, entry] of Object.entries(node as Record<string, unknown>)) out[key] = walk(entry, depth + 1);
			return out;
		}
		return node;
	};
	return walk(value, 0);
}

function hasResults(output: unknown): boolean {
	if (output === null || output === undefined) return false;
	if (Array.isArray(output)) return output.length > 0;
	if (typeof output === "object") {
		const values = Object.values(output as Record<string, unknown>);
		if (!values.length) return false;
		return values.some((value) => Array.isArray(value) ? value.length > 0 : value !== null && value !== "" && value !== undefined);
	}
	return String(output).trim().length > 0;
}

/** How to supply each canonical required field, for plain missing-field errors. */
const REQUIRED_HINTS: Readonly<Record<string, string>> = {
	query: "pass keywords in the query argument",
	subreddit: "pass the subreddit name in subreddit",
	post: "pass the post URL or id (post, url, post_id or id)",
	video: "pass the video URL or id (video, url, id or video_id)",
	handle: "pass the handle/username (handle, username or id)",
	channel: "pass the channel id or @handle (channel, channel_id, handle, id or url)",
};

export function createSocialReadCapability(options: SocialReadOptions): Capability {
	const fetchImpl = options.fetchImpl || fetch;
	const getKey = options.getKey || (() => defaultGetKey(options.dataDir));
	const nowFn = options.nowFn || (() => new Date());
	const usageFile = path.join(options.dataDir, "monid-usage.json");

	return {
		name: "social_read",
		label: "Read social media (Monid free)",
		description:
			"Read public Reddit, TikTok, YouTube and X content through Monid's free tier: reddit search/subreddit posts/post/comments/user, tiktok search/profile/videos/video/comments/transcript, youtube search/video/transcript/comments/channel/channel videos, x.search (keyword search — use x_read instead to read one post you already have the URL for) and x.profile. Pass identifiers however you have them (url/id/post/video/channel/handle) — they map onto each endpoint's required field. Search endpoints accept query+limit only (no sort/timeframe). Results are trimmed (top items, capped text) — transcripts and comment threads are never dumped whole. This is live public data, not stored tool output. Free limits apply (50 calls/hour, 200/day, resets 00:00 UTC) and are tracked locally.",
		parameters: {
			type: "object",
			properties: {
				platform: { type: "string", enum: ["reddit", "tiktok", "youtube", "x"], description: "Which platform to read." },
				operation: { type: "string", description: "Operation: reddit.search | reddit.subreddit-posts | reddit.post | reddit.comments | reddit.user · tiktok.search | tiktok.profile | tiktok.videos | tiktok.video | tiktok.comments | tiktok.transcript · youtube.search | youtube.video | youtube.transcript | youtube.comments | youtube.channel | youtube.channel-videos · x.search | x.profile." },
				query: { type: "string", description: "Search keywords (search operations), or a subreddit name for reddit.subreddit-posts." },
				url: { type: "string", description: "Post/video/channel URL when the operation takes one." },
				id: { type: "string", description: "Post, video or channel id when known." },
				post: { type: "string", description: "Reddit post URL or id (reddit.post / reddit.comments)." },
				post_id: { type: "string", description: "Reddit post id." },
				video: { type: "string", description: "TikTok/YouTube video URL or id." },
				video_id: { type: "string", description: "YouTube/TikTok video id." },
				channel: { type: "string", description: "YouTube channel id, @handle or URL." },
				channel_id: { type: "string", description: "YouTube channel id or @handle." },
				handle: { type: "string", description: "Username/handle (TikTok, X, Reddit user; without @/u/ also works). For youtube.channel, a @handle." },
				username: { type: "string", description: "Reddit/X/TikTok username (without @ or u/)." },
				subreddit: { type: "string", description: "Subreddit name (without r/) for reddit.subreddit-posts." },
				sort: { type: "string", description: "reddit.subreddit-posts only: hot | new | top. Search operations do not accept sort." },
				language: { type: "string", description: "youtube.transcript only: transcript language code, when needed." },
				limit: { type: "number", description: `Max items to return (default ${DEFAULT_LIMIT}; per-endpoint caps apply, max ${MAX_LIMIT} in context).` },
			},
			required: ["platform", "operation"],
			additionalProperties: false,
		},
		readOnly: true,
		async execute(_id, params): Promise<CapabilityResult> {
			const platform = String(params.platform || "").trim().toLowerCase();
			const operation = String(params.operation || "").trim().toLowerCase();
			const key = `${platform}.${operation}`;
			const spec = ENDPOINT_SPECS[key];
			if (!spec) {
				return {
					content: [{ type: "text", text: `Unknown social operation "${platform}.${operation}". Valid: ${Object.keys(ENDPOINT_SPECS).join(", ")}.` }],
					details: { ok: false } as unknown as JsonObject,
					isError: true,
				};
			}
			const endpoint = spec.endpoint;
			const limitRaw = Number(params.limit);
			const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(MAX_LIMIT, Math.floor(limitRaw)) : DEFAULT_LIMIT;
			// Only the endpoint's canonical fields go upstream — the free
			// endpoints are strict (additionalProperties: false).
			const input = buildSocialInput(key, params);
			const requiredValue = input[spec.required];
			if (requiredValue === undefined || requiredValue === "" || (typeof requiredValue === "string" && !requiredValue.trim())) {
				return {
					content: [{ type: "text", text: `${key} needs ${spec.required}: ${REQUIRED_HINTS[spec.required] || "pass it as an argument"}.` }],
					details: { ok: false } as unknown as JsonObject,
					isError: true,
				};
			}

			const apiKey = getKey();
			if (!apiKey) {
				return {
					content: [{ type: "text", text: "Monid isn't configured yet — a free Monid API key is needed (freeapi.so → Get your free key; no card required). Add it as RAMO_MONID_API_KEY, as search.monidApiKey in the local config, or in the 'Monid API Key' setting, then try again." }],
					details: { ok: false, missingKey: true } as unknown as JsonObject,
					isError: true,
				};
			}

			const now = nowFn();
			const usage = loadUsage(usageFile, now);
			const capMessage = quotaMessage(usage);
			if (capMessage) {
				return {
					content: [{ type: "text", text: capMessage }],
					details: { ok: false, capped: true, usage } as unknown as JsonObject,
					isError: true,
				};
			}

			const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
			let runBody: Record<string, unknown>;
			try {
				const response = await fetchImpl(MONID_RUN_URL, {
					method: "POST",
					headers,
					body: JSON.stringify({ provider: SOCIAL_PROVIDER, endpoint, input }),
					signal: AbortSignal.timeout(90_000),
				});
				runBody = await response.json().catch(() => ({})) as Record<string, unknown>;
				if (response.status === 202 && typeof runBody.runId === "string") {
					for (let poll = 0; poll < 12; poll++) {
						await new Promise((resolve) => setTimeout(resolve, 5000));
						const polled = await fetchImpl(`${MONID_RUN_POLL_BASE}/${runBody.runId}`, { headers, signal: AbortSignal.timeout(30_000) });
						runBody = await polled.json().catch(() => ({})) as Record<string, unknown>;
						if (runBody.status === "COMPLETED" || runBody.status === "FAILED") break;
					}
				}
				if (!response.ok && response.status !== 202 && response.status !== 200) {
					return {
						content: [{ type: "text", text: `Monid returned HTTP ${response.status} for ${key}. ${String((runBody.error as Record<string, unknown> | undefined)?.message || runBody.message || "").slice(0, 300)}` }],
						details: { ok: false, status: response.status } as unknown as JsonObject,
						isError: true,
					};
				}
			} catch (error) {
				return {
					content: [{ type: "text", text: `Monid request for ${key} failed: ${String(error instanceof Error ? error.message : error).slice(0, 300)}` }],
					details: { ok: false } as unknown as JsonObject,
					isError: true,
				};
			}

			if (runBody.status === "FAILED") {
				return {
					content: [{ type: "text", text: `Monid run for ${key} failed (infrastructure error). Try again shortly.` }],
					details: { ok: false } as unknown as JsonObject,
					isError: true,
				};
			}
			const providerStatus = (runBody.providerResponse as Record<string, unknown> | undefined)?.httpStatus;
			if (typeof providerStatus === "number" && providerStatus >= 400) {
				const providerError = (runBody.providerResponse as Record<string, unknown> | undefined)?.error as Record<string, unknown> | undefined;
				return {
					content: [{ type: "text", text: `Monid ${key} returned HTTP ${providerStatus}: ${String(providerError?.message || "provider error").slice(0, 300)}` }],
					details: { ok: false, providerStatus } as unknown as JsonObject,
					isError: true,
				};
			}

			const output = runBody.output ?? runBody;
			const counted = hasResults(output);
			let nextUsage = usage;
			if (counted) {
				nextUsage = { ...usage, dayCount: usage.dayCount + 1, hourCount: usage.hourCount + 1 };
				saveUsage(usageFile, nextUsage);
			}
			const trimmed = trimSocialOutput(output, limit);
			let text = JSON.stringify(trimmed, null, 2);
			let truncated = false;
			if (text.length > TOTAL_CAP) { text = `${text.slice(0, TOTAL_CAP)}…`; truncated = true; }
			const usageLine = `Monid free tier: ${nextUsage.hourCount}/${MONID_HOUR_LIMIT} this hour, ${nextUsage.dayCount}/${MONID_DAY_LIMIT} today (resets 00:00 UTC).`;
			return {
				content: [{ type: "text", text: `${usageLine}\n${text}${truncated ? `\n[Trimmed for context at ${TOTAL_CAP} chars — narrow the query or lower limit for a tighter slice.]` : ""}` }],
				details: {
					ok: true, platform, operation, endpoint, counted,
					resultCount: typeof runBody.resultCount === "number" ? runBody.resultCount : null,
					usage: nextUsage, truncated,
				} as unknown as JsonObject,
			};
		},
	};
}
