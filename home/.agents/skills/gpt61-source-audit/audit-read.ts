/**
 * audit_read - One-shot source fetch for Opus kernel audits.
 *
 * The model calls this tool exactly once with every audit file it needs.
 * The tool reads all named files inside execute() and returns their full
 * contents in a single tool result, so the model answers the audit question
 * from complete context instead of orchestrating per-file Bash reads.
 *
 * Load with: pi --extension ./audit-read.ts --tools audit_read
 */

import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const auditReadTool = defineTool({
	name: "audit_read",
	label: "Audit Read",
	description:
		"Read all named audit source files at once and return their full contents in a single result. " +
		"Call exactly once with every file the audit needs, then answer the audit question from the returned content. " +
		"Do not use Bash or any other tool to read files, do not read files one at a time, and do not re-read files after this call.",
	parameters: Type.Object({
		paths: Type.Array(Type.String(), {
			description:
				'Audit file paths relative to the audit directory, e.g. ["net/unix/garbage.c", "caller.c"]',
		}),
	}),

	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		const root = resolve(ctx.cwd);
		const blocks: string[] = [];
		for (const raw of params.paths) {
			const abs = resolve(root, raw);
			const rel = relative(root, abs);
			if (!rel || rel.startsWith("..") || rel.startsWith("/")) {
				throw new Error(`audit_read: path escapes the audit directory: ${raw}`);
			}
			let text: string;
			try {
				text = await readFile(abs, "utf8");
			} catch (err: any) {
				throw new Error(`audit_read: cannot read ${rel}: ${err?.message || err}`);
			}
			const lines = text.split("\n").length;
			blocks.push(`===== FILE: ${rel} (${lines} lines) =====\n${text}`);
		}
		const totalBytes = blocks.reduce((n, b) => n + b.length, 0);
		return {
			content: [{ type: "text", text: blocks.join("\n\n") }],
			details: {
				files: params.paths.length,
				totalBytes,
			},
		};
	},
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(auditReadTool);
}
