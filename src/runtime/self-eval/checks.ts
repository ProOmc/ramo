import fs from "node:fs";
import { createCodemodeCapability } from "../capabilities/codemode.js";
import type { CapabilityResult, JsonObject } from "../kernel/types.js";

/** Serializable structural-check data. A negated check passes when absent. */
export interface StructuralCheck {
	name: string;
	pattern: string;
	flags?: string;
	negate?: boolean;
}

export interface StructuralCheckResult {
	name: string;
	pass: boolean;
}

/** Build the actual codemode program; task definitions remain data, not runner branches. */
export function structuralCheckScript(file: string, checks: StructuralCheck[]): string {
	return `const html = await tools.read({ path: ${JSON.stringify(file)} });\n` +
		`const checks = ${JSON.stringify(checks)};\n` +
		"const results = checks.map((check) => { const expression = new RegExp(check.pattern, check.flags || ''); return { name: check.name, pass: check.negate ? !expression.test(html) : expression.test(html) }; });\n" +
		"const projectOK = /<!DOCTYPE html>/i.test(html) && /<\\/html>/i.test(html) && html.trim().length > 200;\n" +
		"return JSON.stringify({ projectOK, results });";
}

/** Run the script through Ramo's codemode capability with one raw-read capability. */
export async function runStructuralChecks(file: string, checks: StructuralCheck[]): Promise<{
	projectOK: boolean;
	htmlBytes: number;
	results: StructuralCheckResult[];
}> {
	const codemode = createCodemodeCapability({
		declarations: () => [{
			name: "read",
			description: "Harness-side raw UTF-8 file read for structural checks",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		}],
		invoke: async (name, args): Promise<CapabilityResult> => {
			if (name !== "read") throw new Error("Unsupported self-eval capability");
			return { content: [{ type: "text", text: fs.readFileSync(String((args as JsonObject).path), "utf8") }], details: {} };
		},
	});
	const result = await codemode.execute("self-eval-checks", { script: structuralCheckScript(file, checks) });
	if (result.isError) throw new Error(result.content.map((block) => block.type === "text" ? block.text : "").join("\n"));
	const text = result.content.map((block) => block.type === "text" ? block.text : "").join("\n");
	const start = text.indexOf('{"projectOK"');
	if (start < 0) throw new Error("Codemode returned no structural-check result");
	const parsed = JSON.parse(text.slice(start));
	return { ...parsed, htmlBytes: Buffer.byteLength(fs.readFileSync(file, "utf8"), "utf8") };
}
