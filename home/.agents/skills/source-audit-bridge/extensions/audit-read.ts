/**
 * audit_read - Bounded source fetch for packed audits.
 *
 * A packed audit reads the same bundle twice, with part 1 and part 2.
 * Omitting part retains the original full-file behavior for other callers.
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
		"Read named audit files. For a packed bundle, call twice with the same path: part 1, then part 2. " +
		"The parts concatenate to the complete bundle; read both before answering. " +
		"Omit part only when a single full-file result is requested. Do not use Bash or other file-reading tools.",
	parameters: Type.Object({
		paths: Type.Array(Type.String(), {
			description:
				'Audit file paths relative to the audit directory, e.g. ["net/unix/garbage.c", "caller.c"]',
		}),
		part: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2)], {
			description: "Which half of the combined result to return; omit for the complete result",
		})),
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
		const full = blocks.join("\n\n");
		const midpoint = Math.floor(full.length / 2);
		const before = full.lastIndexOf("\n", midpoint);
		const after = full.indexOf("\n", midpoint);
		let cut = midpoint;
		if (before >= 0 && (after < 0 || midpoint - before <= after - midpoint)) cut = before + 1;
		else if (after >= 0) cut = after + 1;
		if (cut > 0 && cut < full.length && full.charCodeAt(cut - 1) >= 0xd800 && full.charCodeAt(cut - 1) <= 0xdbff && full.charCodeAt(cut) >= 0xdc00 && full.charCodeAt(cut) <= 0xdfff) cut++;
		const result = params.part === 1 ? full.slice(0, cut) : params.part === 2 ? full.slice(cut) : full;
		return {
			content: [{ type: "text", text: result }],
			details: {
				files: params.paths.length,
				part: params.part ?? null,
				parts: params.part ? 2 : 1,
				returnedBytes: Buffer.byteLength(result),
				totalBytes: Buffer.byteLength(full),
			},
		};
	},
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(auditReadTool);
}
