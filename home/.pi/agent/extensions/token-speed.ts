import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatProfileFooterIdentity, getEffectiveProfileKey, loadState } from "./model-profile.ts";

const UPDATE_MS = 250;

/**
 * Only the interactive parent TUI session owns the footer. Subagents load
 * global extensions too but run in print mode with a no-op UI.
 */
const isPrimaryUiSession = (ctx: ExtensionContext) => ctx.hasUI && ctx.mode === "tui";

const formatTokens = (count: number) => {
	if (count < 1_000) return `${count}`;
	if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
	return `${(count / 1_000_000).toFixed(count < 10_000_000 ? 1 : 0)}M`;
};

const formatCwd = (cwd: string) => {
	const home = homedir();
	const fromHome = relative(resolve(home), resolve(cwd));
	return fromHome === "" ? "~" : fromHome !== ".." && !fromHome.startsWith(`..${sep}`) && !isAbsolute(fromHome) ? `~${sep}${fromHome}` : cwd;
};

export default function (pi: ExtensionAPI) {
	let requestStarted = 0;
	let firstToken = 0;
	let streamedCharacters = 0;
	let lastUpdate = 0;
	let finalTps: number | undefined;
	let estimatedTps: number | undefined;
	let ttft: number | undefined;
	let generationTime: number | undefined;
	let liveCps: number | undefined;
	let footerCtx: ExtensionContext;
	let requestRender = () => {};

	const speedText = () => {
		const value = (n: number | undefined) => (n === undefined ? "-" : n.toFixed(1));
		const seconds = (n: number | undefined) => (n === undefined ? "-" : `${n.toFixed(1)}s`);
		// Prefer exact usage-based TPS; fall back to the character estimate for
		// providers that report output: 0.
		const tps = finalTps ?? estimatedTps;
		return `CPS ${value(liveCps)} | TPS ${value(tps)} | TTFT ${seconds(ttft)} | GEN ${seconds(generationTime)}`;
	};

	const show = (ctx: ExtensionContext, live?: number) => {
		footerCtx = ctx;
		liveCps = live ?? liveCps;
		requestRender();
	};

	pi.registerCommand("reset-stats", {
		description: "Reset token speed statistics",
		handler: async (_args, ctx) => {
			finalTps = undefined;
			estimatedTps = undefined;
			liveCps = undefined;
			ttft = undefined;
			generationTime = undefined;
			show(ctx);
			ctx.ui.notify("Token speed stats reset", "info");
		},
	});

	const installFooter = (ctx: ExtensionContext) => {
		if (!isPrimaryUiSession(ctx)) return;
		footerCtx = ctx;
		ctx.ui.setFooter((tui, theme, footerData) => {
			requestRender = () => tui.requestRender();
			const unsubscribe = footerData.onBranchChange(requestRender);

			return {
				dispose: unsubscribe,
				invalidate() {},
				render(width: number): string[] {
					let input = 0;
					let output = 0;
					let cacheRead = 0;
					let cacheWrite = 0;
					let cost = 0;
					let latestCacheHit: number | undefined;

					for (const entry of footerCtx.sessionManager.getEntries()) {
						const usage = entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")
							? entry.message.usage
							: entry.type === "branch_summary" || entry.type === "compaction" ? entry.usage : undefined;
						if (!usage) continue;
						input += usage.input;
						output += usage.output;
						cacheRead += usage.cacheRead;
						cacheWrite += usage.cacheWrite;
						cost += usage.cost.total;
						if (entry.type === "message" && entry.message.role === "assistant") {
							const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
							if (prompt > 0) latestCacheHit = usage.cacheRead / prompt * 100;
						}
					}

					let cwd = formatCwd(footerCtx.sessionManager.getCwd());
					const branch = footerData.getGitBranch();
					if (branch) cwd += ` (${branch})`;
					const sessionName = footerCtx.sessionManager.getSessionName();
					if (sessionName) cwd += ` • ${sessionName}`;

					const parts: string[] = [];
					if (input) parts.push(`↑${formatTokens(input)}`);
					if (output) parts.push(`↓${formatTokens(output)}`);
					if (cacheRead) parts.push(`R${formatTokens(cacheRead)}`);
					if (cacheWrite) parts.push(`W${formatTokens(cacheWrite)}`);
					if ((cacheRead || cacheWrite) && latestCacheHit !== undefined) parts.push(`CH${latestCacheHit.toFixed(1)}%`);

					const model = footerCtx.model;
					const providerConfig = model ? footerCtx.modelRegistry.getRegisteredProviderConfig(model.provider) : undefined;
					const subscription = model && (model.provider === "kimi-coding" || (footerCtx.modelRegistry.isUsingOAuth(model) && providerConfig?.oauth?.isSubscription));
					if (cost || subscription) parts.push(`$${cost.toFixed(3)}${subscription ? " (sub)" : ""}`);

					const context = footerCtx.getContextUsage();
					const contextWindow = context?.contextWindow ?? model?.contextWindow ?? 0;
					parts.push(`${context?.percent == null ? "?" : context.percent.toFixed(1)}%/${formatTokens(contextWindow)} (auto)`);

					const left = parts.join(" ");

					// Render the model identity through model-profile's formatter so
					// provider/model label overrides still apply while we own the footer.
					let right = model?.id ?? "no-model";
					if (model) {
						const profile = loadState().profiles[getEffectiveProfileKey(model.provider, model.id)];
						right = formatProfileFooterIdentity(model, profile, footerData.getAvailableProviderCount(), footerCtx.thinkingLevel);
					}

					const speed = speedText();
					const cwdRoom = width - visibleWidth(speed) - 2;
					const shownCwd = cwdRoom > 0 ? truncateToWidth(cwd, cwdRoom, "...") : "";
					const header = shownCwd
						? shownCwd + " ".repeat(width - visibleWidth(shownCwd) - visibleWidth(speed)) + speed
						: truncateToWidth(speed, width, "...");

					const room = width - visibleWidth(left) - 2;
					const stats = room > 0
						? left + " ".repeat(width - visibleWidth(left) - Math.min(visibleWidth(right), room)) + truncateToWidth(right, room, "")
						: truncateToWidth(left, width, "...");

					const lines = [theme.fg("dim", header), theme.fg("dim", stats)];

					// Preserve other extensions' statuses (e.g. tps.ts "Elapsed ...").
					const statuses = [...footerData.getExtensionStatuses().entries()]
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([, text]) => text.replace(/[\r\n\t]+/g, " ").replace(/ +/g, " ").trim())
						.filter(Boolean);
					if (statuses.length) lines.push(truncateToWidth(statuses.join(" "), width, "..."));

					return lines;
				},
			};
		});
	};

	pi.on("session_start", (_event, ctx) => {
		installFooter(ctx);
	});

	// model-profile reinstalls its own footer on model_select, which would evict
	// ours. Reclaim the slot afterwards so the speed readout is never lost.
	pi.on("model_select", (_event, ctx) => {
		installFooter(ctx);
	});

	pi.on("turn_start", (event) => {
		requestStarted = event.timestamp;
		firstToken = 0;
		streamedCharacters = 0;
		lastUpdate = 0;
		generationTime = undefined;
		estimatedTps = undefined;
	});

	pi.on("message_update", (event, ctx) => {
		const update = event.assistantMessageEvent;
		if (update.type !== "text_delta" && update.type !== "thinking_delta" && update.type !== "toolcall_delta") return;

		const now = Date.now();
		if (!firstToken) {
			firstToken = now;
			ttft = requestStarted ? (now - requestStarted) / 1000 : undefined;
		}
		streamedCharacters += [...update.delta].length;
		generationTime = (now - firstToken) / 1000;

		if (now - lastUpdate >= UPDATE_MS) {
			lastUpdate = now;
			// ~4 chars per token approximation until usage.output arrives.
			estimatedTps = generationTime > 0 ? streamedCharacters / 4 / generationTime : undefined;
			show(ctx, generationTime > 0 ? streamedCharacters / generationTime : undefined);
		}
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;

		if (firstToken) {
			const seconds = (Date.now() - firstToken) / 1000;
			generationTime = seconds;
			const outputTokens = (event.message as AssistantMessage).usage?.output ?? 0;
			finalTps = seconds > 0 && outputTokens > 0 ? outputTokens / seconds : undefined;
			if (seconds > 0) {
				liveCps = streamedCharacters / seconds;
				if (finalTps === undefined && streamedCharacters > 0) estimatedTps = streamedCharacters / 4 / seconds;
			}
		}
		show(ctx);
	});
}
