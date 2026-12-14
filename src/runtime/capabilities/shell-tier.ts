/**
 * Tiered-shell policy for the no-sandbox harness (docs/tiered-shell-spec.md §1).
 *
 * This is the "alternative to a sandbox": the model sees the normal `powershell`
 * tool with its unchanged description and no allowlist in its context. The
 * harness scans each attempted command per program AND subcommand and refuses
 * reads outside the read-only set at attempt time. The model then routes to
 * the user in chat; the harness never switches models and never offers an approval
 * card for a refused command.
 *
 * Harness-side only — nothing in this module is injected into a prompt. The
 * hard denylist (host-guard.ts, enforced again inside shell.ts) binds every
 * tier; the read-only check below only ADDS a restriction for tier R.
 *
 * Ramo-owned code. The scanner it builds on is also Ramo-owned
 * (command-scan.ts, modeled on OpenCode's shell scanner).
 */

import { scanPowerShellInvocations, unscannedPowerShellSegments } from "./command-scan.js";

/** R = read-only restricted; B = broad shell (MoE profiles). */
export type ShellTier = "R" | "B";

/** The one-line refusal. Short on purpose: it must not spend context. */
export const SHELL_REFUSAL = "Blocked: read-only tier. Ask the user in chat to switch models.";

/**
 * Profile ids with broad shell access. Qwen4 and Unbound/Inkling are deep
 * local models with broad shell access; everything else — weak 4B/9B models,
 * unknown ids, extra Ollama models and every `api:` profile — defaults to R.
 * The hard denylist still binds every tier; there is no auto-routing.
 */
const BROAD_PROFILE_IDS: ReadonlySet<string> = new Set<string>([
	"qwen36", // Super Smart — the local 35B-A3B CPU-MoE llama.cpp profile.
	"qwen4", // Qwen4 deep model.
	"qwen4-35b-a3b", // Qwen4-35B-A3B UD-IQ2_M deep MoE profile.
	"qwen4-basalt", // Qwen4-35B-A3B on the Basalt engine (web profile id).
	"qwen4basalt", // Qwen4-35B-A3B on the Basalt engine (desktop manager id).
	"inkling-unbound-v3", // Unbound v3 / Inkling-2-Mini local agent.
	"inkling-unbound-v3-polystrata", // Unbound v3 PolyStrata profile.
	"inkling-2-mini", // Inkling-2-Mini local agent.
]);

/** Resolve the shell tier from the harness-side profile-id map. */
export function shellTierForProfile(profileId: string): ShellTier {
	const id = String(profileId || "");
	// the owner’s rule (Dec 6): Qwen4 gets full permissions — every Qwen4
	// profile id (any engine: PolyStrata, Basalt, future) is tier B.
	if (id.toLowerCase().includes("qwen4")) return "B";
	return BROAD_PROFILE_IDS.has(id) ? "B" : "R";
}

/**
 * The harness-side read-only allowlist (spec §1.4). `null` means every argument
 * is allowed for that program; otherwise each inner array is one allowed
 * leading-argument prefix (e.g. `["run", "check"]` for `npm.cmd run check`).
 * Adding a new read-only command is an explicit edit here with a comment naming
 * the Ramo workflow that needs it — it is never injected into the model prompt.
 */
const READ_ONLY_PROGRAMS: Readonly<Record<string, readonly (readonly string[])[] | null>> = {
	// Navigation/read (spec §1.4)
	"get-childitem": null,
	"get-content": null,
	"get-item": null,
	"test-path": null,
	"get-location": null,
	"get-command": null,
	where: null,
	ls: null,
	dir: null,
	cat: null,
	type: null,
	pwd: null,
	// Search/derive (spec §1.4)
	"select-string": null,
	findstr: null,
	"get-process": null,
	"get-ciminstance": null,
	"get-nettcpconnection": null,
	"measure-object": null,
	"sort-object": null,
	"select-object": null,
	"format-table": null,
	echo: null,
	// Version/test (spec §1.4) — read-only checks only; no build/install/publish.
	node: [["--version"], ["--test"]],
	python: [["--version"]],
	npm: [["test"], ["run", "check"]],
	"npm.cmd": [["test"], ["run", "check"]],
	// Git (spec §1.4) — only these read-only subcommands.
	git: [["status"], ["log"], ["diff"], ["branch"], ["show"]],
};

function matchesPrefix(args: string[], prefix: readonly string[]): boolean {
	return prefix.every((token, index) => String(args[index] ?? "").toLowerCase() === token.toLowerCase());
}

export interface ShellAccessDecision {
	allowed: boolean;
	reason?: string;
}

/**
 * Attempt-time read-only check for the shell tool.
 *
 * Tier B is unrestricted here (the hard denylist still binds at execution).
 * Tier R allows only the allowlisted programs/subcommands. A command that
 * cannot be scanned is refused rather than allowed by default.
 */
export function checkShellAccess(command: string, profileId: string): ShellAccessDecision {
	if (shellTierForProfile(profileId) === "B") return { allowed: true };
	const invocations = scanPowerShellInvocations(command);
	// Segments the scanner cannot attribute (`&$x`, `$(…)`, scriptblocks)
	// may run anything — tier R must not wave them through beside a scanned
	// read-only program.
	if (unscannedPowerShellSegments(command).length > 0) {
		return { allowed: false, reason: SHELL_REFUSAL };
	}
	if (invocations.length === 0 && String(command || "").trim()) {
		return { allowed: false, reason: SHELL_REFUSAL };
	}
	for (const invocation of invocations) {
		const rule = READ_ONLY_PROGRAMS[invocation.program.toLowerCase()];
		if (rule === undefined) return { allowed: false, reason: SHELL_REFUSAL };
		if (rule !== null && !rule.some((prefix) => matchesPrefix(invocation.args, prefix))) {
			return { allowed: false, reason: SHELL_REFUSAL };
		}
	}
	return { allowed: true };
}
