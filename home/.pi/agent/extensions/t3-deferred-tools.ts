import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/**
 * T3 Code (pingdotgg/t3code#18643) activates its whole MCP catalog for every
 * openai-completions model, ~25k tokens per request. Our gateway forwards
 * Keep its tools callable through Pi, but hide their declarations using Pi's
 * native loadout hook. Search and execution then leave provider schemas stable.
 */
const PREFIX = "mcp__t3-code__";

export default function t3DeferredTools(pi: ExtensionAPI) {
	// Only tools returned by discovery may be called through the wrapper.
	const loaded = new Set<string>();
	// Pi's builtin search excludes inactive direct tools. T3 registers three
	// tools that way, so search the public registry rather than only deferred tools.
	pi.registerTool({
		name: "tool_search",
		label: "Tool search",
		description: "Find T3 tools by exact name or keywords. Returns schemas without changing available tools. Execute discovered tools with tool_call.",
		parameters: Type.Object({
			query: Type.String({ minLength: 1 }),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
		}),
		async execute(_id, { query, limit = 5 }) {
			const normalized = query.toLowerCase().trim();
			const words = normalized.split(/[^a-z0-9]+/).filter(Boolean);
			const matches = pi.getAllTools()
				.filter((tool) => tool.name.startsWith(PREFIX) && tool.exposure !== "hidden")
				.map((tool) => {
					const name = tool.name.toLowerCase();
					const text = `${name} ${tool.description}`.toLowerCase();
					const score = (name === normalized || name.endsWith(`__${normalized}`) ? 1000 : 0)
						+ words.reduce((sum, word) => sum + (name.includes(word) ? 10 : text.includes(word) ? 1 : 0), 0);
					return { tool, score };
				})
				.filter(({ score }) => score > 0)
				.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
				.slice(0, limit)
				.map(({ tool }) => tool);
			for (const tool of matches) if (tool.name.startsWith(PREFIX)) loaded.add(tool.name);
			return {
				content: [{ type: "text", text: matches.length === 0 ? "No matching tools found." :
					"Discovered tools. Execute with tool_call using name and arguments:\n" + JSON.stringify(matches.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters }))) }],
				details: {},
			};
		},
	});
	pi.registerTool({
		name: "tool_call",
		label: "Call discovered tool",
		description: "Execute a T3 tool returned by tool_search. Supply its exact name and arguments matching its discovered schema.",
		parameters: Type.Object({ name: Type.String(), arguments: Type.Record(Type.String(), Type.Unknown()) }),
		reachesTools: (input) => typeof input.name === "string" ? [input.name] : [],
		prepareLoadout: ({ declared }) => ({ hiddenDeclarations: declared.filter((tool) => tool.name.startsWith(PREFIX)).map((tool) => tool.name) }),
		async execute(_id, { name, arguments: args }, signal, onUpdate, ctx) {
			if (!loaded.has(name)) return { content: [{ type: "text", text: "Search for this tool with tool_search before calling it." }], details: {}, isError: true };
			const outcome = await ctx.executeTool(name, args, { signal, onUpdate });
			return { ...outcome.result, isError: outcome.isError };
		},
	});

	const defer = () => {
		const active = pi.getActiveTools();
		// Direct tools must stay active for nested calls. Their declarations are
		// hidden by tool_call's loadout hook, not removed from Pi's callable set.
		const kept = [...new Set([...active, "tool_search", "tool_call", ...pi.getAllTools()
			.filter((tool) => tool.name.startsWith(PREFIX) && tool.exposure !== "hidden")
			.map((tool) => tool.name)])];
		if (kept.length !== active.length || kept.some((name, index) => name !== active[index])) pi.setActiveTools(kept);
	};

	pi.on("session_start", defer);
	pi.on("session_tree", defer);
	pi.on("model_select", defer);
	pi.on("before_agent_start", (event) => {
		defer();
		return {
			systemPrompt: event.systemPrompt + "\n\nT3 MCP tools: Use tool_search to discover names and schemas, then tool_call with {name, arguments} to execute them. Never call mcp__ tools directly, even if older instructions suggest a direct attempt. Discovery does not activate model-facing tools. These two wrapper tools remain fixed to preserve prompt caching.",
		};
	});
}
