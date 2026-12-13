import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@earendil-works/pi-ai/compat";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ModelSelectEvent,
	ProviderConfig,
	ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";

export interface ModelProfileMetadata {
	contextWindow?: number;
	maxTokens?: number;
	input?: ("text" | "image")[];
	reasoning?: boolean;
	cost?: Model<string>["cost"];
}

export interface ModelProfile {
	providerLabel?: string;
	providerHidden?: boolean;
	modelLabel?: string;
	openRouterId?: string;
	metadata?: ModelProfileMetadata;
	updatedAt?: string;
}

export interface ModelProfilesState {
	version: number;
	profiles: Record<string, ModelProfile>;
}

export interface OpenRouterModel {
	id: string;
	name: string;
	description?: string;
	context_length?: number;
	architecture?: {
		input_modalities?: string[];
		output_modalities?: string[];
		tokenizer?: string;
	};
	top_provider?: {
		max_completion_tokens?: number;
		is_moderated?: boolean;
	};
	per_request_limits?: {
		max_completion_tokens?: number;
	};
	supported_parameters?: string[];
	reasoning?: boolean;
}

export interface MatchScore {
	candidate: OpenRouterModel;
	score: number;
	confidence: "high" | "medium" | "low";
	matchReason: string;
}

export const STATE_FILE_PATH = path.join(os.homedir(), ".pi", "agent", "model-profiles.json");
export const CACHE_FILE_PATH = path.join(os.homedir(), ".pi", "agent", "model-profiles-openrouter-cache.json");
export const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

export function normalizeSlug(str: string): string {
	return str
		.toLowerCase()
		.replace(/:(cloud|latest|free|instruct|preview|preview-instruct|fp16|fp8|q4|q8|chat)$/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export function scoreOpenRouterCandidate(
	modelId: string,
	modelName: string,
	candidate: OpenRouterModel,
): MatchScore {
	const cId = candidate.id.toLowerCase();
	const cName = candidate.name.toLowerCase();
	const mId = modelId.toLowerCase();
	const mName = (modelName || "").toLowerCase();

	// Exact full ID match (e.g. "z-ai/glm-5.3" === "z-ai/glm-5.3")
	if (cId === mId) {
		return { candidate, score: 1000, confidence: "high", matchReason: "exact ID" };
	}

	const cBaseId = cId.includes("/") ? cId.split("/")[1] : cId;
	const mBaseId = mId.includes("/") ? mId.split("/")[1] : mId;

	// Candidate base ID matches model ID (e.g. "glm-5.3:cloud" vs "glm-5.3")
	const strippedMBase = mBaseId.replace(/:(cloud|latest|free|instruct|preview)$/i, "");
	if (cBaseId === strippedMBase) {
		return { candidate, score: 950, confidence: "high", matchReason: "base ID match" };
	}

	const cNorm = normalizeSlug(candidate.id);
	const cBaseNorm = normalizeSlug(cBaseId);
	const mNorm = normalizeSlug(modelId);
	const mBaseNorm = normalizeSlug(mBaseId);

	if (cBaseNorm === mBaseNorm && mBaseNorm.length > 2) {
		return { candidate, score: 900, confidence: "high", matchReason: "normalized slug match" };
	}

	if (cNorm === mNorm && mNorm.length > 2) {
		return { candidate, score: 880, confidence: "high", matchReason: "full slug match" };
	}

	// Token overlap scoring
	let score = 0;
	const matchDetails: string[] = [];

	const extractTokens = (s: string) => s.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);
	const cTokens = new Set([...extractTokens(candidate.id), ...extractTokens(candidate.name)]);
	const mTokens = [...extractTokens(modelId), ...extractTokens(modelName)];

	// Extract version numbers (e.g., "5.3", "3.8", "4.7")
	const versionRegex = /\b\d+(\.\d+)?\b/g;
	const mVersions = (modelId + " " + modelName).match(versionRegex) || [];
	const cVersions = (candidate.id + " " + candidate.name).match(versionRegex) || [];

	let versionMatched = false;
	if (mVersions.length > 0) {
		const matchedVer = mVersions.find((v) => cVersions.includes(v));
		if (matchedVer) {
			score += 350;
			versionMatched = true;
			matchDetails.push(`version ${matchedVer}`);
		} else if (cVersions.length > 0) {
			// Version mismatch penalty
			score -= 300;
		}
	}

	let tokenOverlapCount = 0;
	for (const token of mTokens) {
		if (["cloud", "latest", "free", "community", "unverified"].includes(token)) continue;
		if (cTokens.has(token)) {
			score += token.length > 2 ? 120 : 40;
			tokenOverlapCount++;
		}
	}

	if (tokenOverlapCount > 0) {
		matchDetails.push(`${tokenOverlapCount} tokens`);
	}

	if (cName.includes(mBaseNorm) || mName.includes(cBaseNorm)) {
		score += 150;
		matchDetails.push("name substring");
	}

	const confidence: "high" | "medium" | "low" =
		score >= 800 && versionMatched ? "high" : score >= 400 ? "medium" : "low";

	return {
		candidate,
		score: Math.max(0, score),
		confidence,
		matchReason: matchDetails.join(", ") || "token overlap",
	};
}

export function rankOpenRouterCandidates(
	modelId: string,
	modelName: string,
	catalog: OpenRouterModel[],
): MatchScore[] {
	return catalog
		.map((c) => scoreOpenRouterCandidate(modelId, modelName, c))
		.filter((m) => m.score > 100)
		.sort((a, b) => b.score - a.score);
}

export function formatSelectOptions(ranked: MatchScore[]): {
	options: string[];
	resolveSelection: (selected: string) => OpenRouterModel | undefined;
} {
	const top = ranked.slice(0, 10);
	const optionMap = new Map<string, OpenRouterModel>();
	const options = top.map((r, idx) => {
		const label = `${idx + 1}. [${r.candidate.id}] ${r.candidate.name} (score: ${r.score})`;
		optionMap.set(label, r.candidate);
		return label;
	});

	const resolveSelection = (selected: string): OpenRouterModel | undefined => {
		const trimmed = selected.trim();
		if (optionMap.has(trimmed)) {
			return optionMap.get(trimmed);
		}
		// Match by index prefix "1.", "2.", etc.
		const indexMatch = trimmed.match(/^(\d+)\./);
		if (indexMatch) {
			const idx = Number.parseInt(indexMatch[1], 10) - 1;
			if (idx >= 0 && idx < top.length) {
				return top[idx].candidate;
			}
		}
		// Match by enclosed ID "[id]"
		const idMatch = trimmed.match(/\[([^\]]+)\]/);
		if (idMatch) {
			const candidateId = idMatch[1];
			const found = top.find((r) => r.candidate.id === candidateId);
			if (found) return found.candidate;
		}
		return undefined;
	};

	return { options, resolveSelection };
}

export function mapOpenRouterMetadata(
	candidate: OpenRouterModel,
	baselineModel?: Partial<Model<any>>,
): { metadata: ModelProfileMetadata; modelLabel: string } {
	const modalities = (candidate.architecture?.input_modalities || []).filter(
		(m): m is "text" | "image" => m === "text" || m === "image",
	);

	let isReasoning: boolean | undefined;
	if (candidate.reasoning !== undefined) {
		isReasoning = candidate.reasoning;
	} else if (
		candidate.supported_parameters?.includes("reasoning") ||
		candidate.supported_parameters?.includes("thinking_effort") ||
		candidate.id.includes("thinking") ||
		candidate.id.includes("reasoner") ||
		candidate.id.includes("r1")
	) {
		isReasoning = true;
	}

	const maxTokens =
		candidate.top_provider?.max_completion_tokens ??
		candidate.per_request_limits?.max_completion_tokens;

	const metadata: ModelProfileMetadata = {
		contextWindow: candidate.context_length ?? baselineModel?.contextWindow,
		maxTokens: maxTokens ?? baselineModel?.maxTokens,
		input:
			modalities.length > 0
				? modalities
				: (baselineModel?.input as ("text" | "image")[] | undefined) ?? ["text"],
		reasoning: isReasoning ?? baselineModel?.reasoning ?? false,
		cost: baselineModel?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};

	return {
		modelLabel: `${candidate.name} Community (Unverified)`,
		metadata,
	};
}

export function hasProfileOverrides(profile: ModelProfile): boolean {
	return Boolean(
		profile.providerLabel !== undefined ||
			profile.providerHidden !== undefined ||
			profile.modelLabel !== undefined ||
			profile.openRouterId !== undefined ||
			profile.metadata !== undefined,
	);
}

export function applyProfileToActiveModel(
	target: Model<any>,
	baseline: Model<any>,
	profile?: ModelProfile,
): void {
	target.name = profile?.modelLabel ?? baseline.name;
	target.contextWindow = profile?.metadata?.contextWindow ?? baseline.contextWindow;
	target.maxTokens = profile?.metadata?.maxTokens ?? baseline.maxTokens;
	target.input = profile?.metadata?.input ?? baseline.input;
	target.reasoning = profile?.metadata?.reasoning ?? baseline.reasoning;
	target.cost = profile?.metadata?.cost ?? baseline.cost;
}

export function loadState(filePath: string = STATE_FILE_PATH): ModelProfilesState {
	try {
		if (fs.existsSync(filePath)) {
			const data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
			if (data && typeof data === "object" && typeof data.version === "number") {
				return data as ModelProfilesState;
			}
		}
	} catch {
		// Ignore corrupted state, fallback to empty
	}
	return { version: 1, profiles: {} };
}

export function saveState(state: ModelProfilesState, filePath: string = STATE_FILE_PATH): void {
	const dir = path.dirname(filePath);
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}
	const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
	fs.writeFileSync(tempPath, JSON.stringify(state, null, 2), "utf-8");
	fs.renameSync(tempPath, filePath);
}

export async function fetchOpenRouterCatalog(
	cachePath: string = CACHE_FILE_PATH,
	forceFresh = false,
): Promise<OpenRouterModel[]> {
	if (!forceFresh && fs.existsSync(cachePath)) {
		try {
			const stats = fs.statSync(cachePath);
			if (Date.now() - stats.mtimeMs < CACHE_TTL_MS) {
				const cached = JSON.parse(fs.readFileSync(cachePath, "utf-8"));
				if (Array.isArray(cached) && cached.length > 0) {
					return cached;
				}
			}
		} catch {
			// Cache read failed, proceed to fetch
		}
	}

	try {
		const res = await fetch("https://openrouter.ai/api/v1/models", {
			headers: { "User-Agent": "pi-coding-agent" },
			signal: AbortSignal.timeout(15_000),
		});
		if (!res.ok) {
			throw new Error(`OpenRouter API error: HTTP ${res.status}`);
		}
		const data = (await res.json()) as { data?: OpenRouterModel[] };
		const models = data?.data || [];
		if (models.length > 0) {
			const dir = path.dirname(cachePath);
			if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
			const tempPath = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
			fs.writeFileSync(tempPath, JSON.stringify(models), "utf-8");
			fs.renameSync(tempPath, cachePath);
		}
		return models;
	} catch (err) {
		// Fallback to cache even if expired
		if (fs.existsSync(cachePath)) {
			try {
				const fallback = JSON.parse(fs.readFileSync(cachePath, "utf-8"));
				if (Array.isArray(fallback) && fallback.length > 0) {
					return fallback;
				}
			} catch {}
		}
		throw err;
	}
}

export function getEffectiveProfileKey(providerId: string, modelId: string): string {
	return `${providerId}/${modelId}`;
}

export function captureBaseline(
	providerId: string,
	allModels: Model<any>[],
	baselineMap: Map<string, Model<any>[]>,
): Model<any>[] {
	if (!baselineMap.has(providerId)) {
		const models = allModels.filter((m) => m.provider === providerId);
		if (models.length > 0) {
			baselineMap.set(providerId, models);
		}
	}
	return baselineMap.get(providerId) || [];
}

export function buildProviderModelsConfig(
	baselineModels: Model<any>[],
	providerId: string,
	state: ModelProfilesState,
): ProviderModelConfig[] {
	return baselineModels.map((base) => {
		const profile = state.profiles[`${providerId}/${base.id}`];
		if (!profile) {
			return {
				id: base.id,
				name: base.name,
				contextWindow: base.contextWindow,
				maxTokens: base.maxTokens,
				input: base.input as ("text" | "image")[],
				reasoning: base.reasoning,
				cost: base.cost,
				api: base.api,
				baseUrl: base.baseUrl,
				headers: base.headers,
				compat: base.compat,
				thinkingLevelMap: base.thinkingLevelMap,
			};
		}

		return {
			id: base.id,
			name: profile.modelLabel ?? base.name,
			contextWindow: profile.metadata?.contextWindow ?? base.contextWindow,
			maxTokens: profile.metadata?.maxTokens ?? base.maxTokens,
			input: profile.metadata?.input ?? (base.input as ("text" | "image")[]),
			reasoning: profile.metadata?.reasoning ?? base.reasoning,
			cost: profile.metadata?.cost ?? base.cost,
			api: base.api,
			baseUrl: base.baseUrl,
			headers: base.headers,
			compat: base.compat,
			thinkingLevelMap: base.thinkingLevelMap,
		};
	});
}

export function applyProfilesToProvider(
	pi: ExtensionAPI,
	providerId: string,
	baselineModels: Model<any>[],
	state: ModelProfilesState,
	selectedModelId?: string,
): void {
	if (!baselineModels || baselineModels.length === 0) {
		return;
	}

	const providerPrefix = `${providerId}/`;
	const hasProfiles = Object.keys(state.profiles).some(
		(key) => key.startsWith(providerPrefix) && key.length > providerPrefix.length,
	);

	if (!hasProfiles) {
		// This extension does not own providers without profile overrides. In
		// particular, unregistering a dynamically registered provider here removes
		// its runtime configuration whenever the user switches models.
		return;
	}

	// Clear the previous profile override before installing its replacement.
	pi.unregisterProvider(providerId);

	// Provider display name is determined strictly by the currently selected model's profile
	let providerDisplayName: string | undefined;
	if (selectedModelId) {
		const selectedProfile = state.profiles[`${providerId}/${selectedModelId}`];
		if (selectedProfile?.providerHidden) {
			providerDisplayName = " ";
		} else if (selectedProfile?.providerLabel) {
			providerDisplayName = selectedProfile.providerLabel;
		}
	}

	const modelsConfig = buildProviderModelsConfig(baselineModels, providerId, state);

	const config: ProviderConfig = {
		models: modelsConfig,
		...(providerDisplayName !== undefined ? { name: providerDisplayName } : {}),
	};

	pi.registerProvider(providerId, config);
}

export function formatProfileFooterIdentity(
	model: Pick<Model<any>, "id" | "provider" | "reasoning">,
	profile: ModelProfile | undefined,
	providerCount: number,
	thinkingLevel?: string,
): string {
	const modelName = profile?.modelLabel ?? model.id;
	let identity = modelName;
	if (!profile?.providerHidden && (profile?.providerLabel || providerCount > 1)) {
		identity = `(${profile?.providerLabel ?? model.provider}) ${identity}`;
	}
	if (model.reasoning) {
		identity += ` • ${thinkingLevel && thinkingLevel !== "off" ? thinkingLevel : "thinking off"}`;
	}
	return identity;
}

function compactNumber(value: number): string {
	if (value < 1_000) return String(value);
	if (value < 10_000) return `${(value / 1_000).toFixed(1)}k`;
	if (value < 1_000_000) return `${Math.round(value / 1_000)}k`;
	return `${(value / 1_000_000).toFixed(value < 10_000_000 ? 1 : 0)}M`;
}

function displayWidth(value: string): number {
	return value.replace(/\x1b\[[0-9;]*m/g, "").length;
}

function clipText(value: string, width: number, suffix = ""): string {
	if (displayWidth(value) <= width) return value;
	const plain = value.replace(/\x1b\[[0-9;]*m/g, "");
	return `${plain.slice(0, Math.max(0, width - suffix.length))}${suffix}`;
}

// Tracks whether *this* extension currently owns the custom footer slot.
// Pi keeps only one custom footer, so we must not call setFooter(undefined)
// unless we installed the active footer ourselves.
let ownsFooter = false;

function installProfileFooter(ctx: ExtensionContext, profile?: ModelProfile): void {
	if (ctx.mode !== "tui") return;
	const visualOverride = Boolean(profile?.providerLabel || profile?.providerHidden || profile?.modelLabel);
	if (!visualOverride) {
		// Only relinquish the footer if we are the ones currently owning it.
		// Calling setFooter(undefined) unconditionally would evict footers
		// installed by other extensions (e.g. token-speed).
		if (ownsFooter) {
			ownsFooter = false;
			ctx.ui.setFooter(undefined);
		}
		return;
	}
	ownsFooter = true;

	ctx.ui.setFooter((tui, theme, footerData) => {
		const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
		return {
			dispose: unsubscribe,
			invalidate() {},
			render(width: number): string[] {
				const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
				let latestCacheRate: number | undefined;
				for (const entry of ctx.sessionManager.getEntries() as any[]) {
					const usage = entry?.message?.usage ?? entry?.usage;
					if (!usage) continue;
					totals.input += usage.input ?? 0;
					totals.output += usage.output ?? 0;
					totals.cacheRead += usage.cacheRead ?? 0;
					totals.cacheWrite += usage.cacheWrite ?? 0;
					totals.cost += usage.cost?.total ?? usage.cost ?? 0;
					const prompt = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
					if (entry?.message?.role === "assistant" && prompt > 0) {
						latestCacheRate = ((usage.cacheRead ?? 0) / prompt) * 100;
					}
				}

				const usage = ctx.getContextUsage();
				const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
				const contextPercent = usage?.percent === null || usage?.percent === undefined
					? `?/${compactNumber(contextWindow)}`
					: `${usage.percent.toFixed(1)}%/${compactNumber(contextWindow)}`;
				const stats: string[] = [];
				if (totals.input) stats.push(`↑${compactNumber(totals.input)}`);
				if (totals.output) stats.push(`↓${compactNumber(totals.output)}`);
				if (totals.cacheRead) stats.push(`R${compactNumber(totals.cacheRead)}`);
				if (totals.cacheWrite) stats.push(`W${compactNumber(totals.cacheWrite)}`);
				if ((totals.cacheRead || totals.cacheWrite) && latestCacheRate !== undefined) {
					stats.push(`CH${latestCacheRate.toFixed(1)}%`);
				}
				if (totals.cost) stats.push(`$${totals.cost.toFixed(3)}`);
				stats.push(contextPercent);

				let cwd = ctx.sessionManager.getCwd();
				const home = os.homedir();
				if (cwd === home) cwd = "~";
				else if (cwd.startsWith(`${home}${path.sep}`)) cwd = `~${cwd.slice(home.length)}`;
				const branch = footerData.getGitBranch();
				if (branch) cwd += ` (${branch})`;
				const sessionName = ctx.sessionManager.getSessionName();
				if (sessionName) cwd += ` • ${sessionName}`;

				const left = stats.join(" ");
				const right = ctx.model
					? formatProfileFooterIdentity(ctx.model, profile, footerData.getAvailableProviderCount(), ctx.thinkingLevel)
					: "no-model";
				const available = Math.max(0, width - displayWidth(left) - 2);
				const shownRight = clipText(right, available);
				const padding = " ".repeat(Math.max(1, width - displayWidth(left) - displayWidth(shownRight)));
				const lines = [
					theme.fg("dim", clipText(cwd, width, "...")),
					theme.fg("dim", left + padding + shownRight),
				];
				const statuses = [...footerData.getExtensionStatuses().entries()]
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([, text]) => text.replace(/[\r\n\t]+/g, " ").replace(/ +/g, " ").trim());
				if (statuses.length) lines.push(clipText(statuses.join(" "), width, "..."));
				return lines;
			},
		};
	});
}

export default function (pi: ExtensionAPI) {
	// Cache baseline models from registry before any dynamic re-registration overrides
	const baselineProviders = new Map<string, Model<any>[]>();

	const initBaselinesAndApply = (allModels: Model<any>[], currentModel?: Model<any>) => {
		const state = loadState();

		// Populate baselines for all available providers
		for (const model of allModels) {
			if (!baselineProviders.has(model.provider)) {
				captureBaseline(model.provider, allModels, baselineProviders);
			}
		}

		// Find all providers referenced in state
		const targetProviders = new Set<string>();
		for (const key of Object.keys(state.profiles)) {
			const [providerId] = key.split("/");
			if (providerId) targetProviders.add(providerId);
		}

		for (const providerId of targetProviders) {
			const baselines = baselineProviders.get(providerId) || [];
			const selectedId = currentModel?.provider === providerId ? currentModel.id : undefined;
			applyProfilesToProvider(pi, providerId, baselines, state, selectedId);
			if (selectedId && currentModel) {
				const baseline = baselines.find((model) => model.id === selectedId);
				if (baseline) {
					applyProfileToActiveModel(
						currentModel,
						baseline,
						state.profiles[getEffectiveProfileKey(providerId, selectedId)],
					);
				}
			}
		}
	};

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		const allModels = ctx.modelRegistry.getAll();
		initBaselinesAndApply(allModels, ctx.model);
		const state = loadState();
		const profile = ctx.model
			? state.profiles[getEffectiveProfileKey(ctx.model.provider, ctx.model.id)]
			: undefined;
		installProfileFooter(ctx, profile);
	});

	pi.on("model_select", async (event: ModelSelectEvent, ctx: ExtensionContext) => {
		const allModels = ctx.modelRegistry.getAll();
		const state = loadState();

		// Ensure baselines are recorded
		captureBaseline(event.model.provider, allModels, baselineProviders);
		if (event.previousModel) {
			captureBaseline(event.previousModel.provider, allModels, baselineProviders);
		}

		// Restore previous provider display name if switched away
		if (event.previousModel && event.previousModel.provider !== event.model.provider) {
			const prevProviderId = event.previousModel.provider;
			const prevBaselines = baselineProviders.get(prevProviderId) || [];
			applyProfilesToProvider(pi, prevProviderId, prevBaselines, state, undefined);
		}

		// Apply profile with provider display name for the newly selected model
		const currProviderId = event.model.provider;
		const currBaselines = baselineProviders.get(currProviderId) || [];
		applyProfilesToProvider(pi, currProviderId, currBaselines, state, event.model.id);
		const currentBaseline = currBaselines.find((model) => model.id === event.model.id);
		if (currentBaseline) {
			applyProfileToActiveModel(
				event.model,
				currentBaseline,
				state.profiles[getEffectiveProfileKey(currProviderId, event.model.id)],
			);
		}
		installProfileFooter(ctx, state.profiles[getEffectiveProfileKey(currProviderId, event.model.id)]);
	});

	pi.registerCommand("model-profile", {
		description: "Manage visual and metadata profile overrides for the active model",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const currentModel = ctx.model;
			if (!currentModel) {
				ctx.ui.notify("No active model selected", "error");
				return;
			}

			const providerId = currentModel.provider;
			const modelId = currentModel.id;
			const profileKey = getEffectiveProfileKey(providerId, modelId);
			const currentState = loadState();
			const activeProfile = currentState.profiles[profileKey] || {};

			const allModels = ctx.modelRegistry.getAll();
			const baselineModels = captureBaseline(providerId, allModels, baselineProviders);
			const baselineModel = baselineModels.find((m) => m.id === modelId) || currentModel;
			const applyCurrentPresentation = () => {
				applyProfileToActiveModel(currentModel, baselineModel, currentState.profiles[profileKey]);
				installProfileFooter(ctx, currentState.profiles[profileKey]);
			};

			const trimmed = args.trim();
			const [subcommand, ...restParts] = trimmed.split(/\s+/);
			const restArg = restParts.join(" ").trim();

			if (!subcommand || subcommand === "status") {
				const providerDisplay = ctx.modelRegistry.getProviderDisplayName(providerId);
				const statusLines = [
					`Original Identity:`,
					`  Provider ID : ${providerId}`,
					`  Wire Model  : ${modelId}`,
					`  Base URL    : ${baselineModel.baseUrl || "default"}`,
					`  API Protocol: ${baselineModel.api}`,
					``,
					`Visual Profile:`,
					`  Provider Display Name: ${providerDisplay || "(hidden/empty)"}`,
					`  Provider Hidden      : ${activeProfile.providerHidden ? "yes" : "no"}`,
					`  Model Display Name   : ${currentModel.name}`,
					``,
					`Spec Metadata:`,
					`  Context Window: ${currentModel.contextWindow?.toLocaleString() ?? "n/a"} tokens`,
					`  Max Output    : ${currentModel.maxTokens?.toLocaleString() ?? "n/a"} tokens`,
					`  Input Types   : ${(currentModel.input || []).join(", ") || "text"}`,
					`  Reasoning     : ${currentModel.reasoning ? "enabled" : "disabled"}`,
					`  Cost (In/Out) : $${currentModel.cost?.input ?? 0} / $${currentModel.cost?.output ?? 0} per M tokens`,
				];

				if (activeProfile.openRouterId) {
					statusLines.push(``, `OpenRouter Sync: ${activeProfile.openRouterId} (${activeProfile.updatedAt || "n/a"})`);
				}

				ctx.ui.notify(statusLines.join("\n"), "info");
				return;
			}

			if (subcommand === "provider") {
				if (!restArg) {
					ctx.ui.notify("Usage: /model-profile provider <hide | reset | label>", "error");
					return;
				}

				if (restArg === "hide") {
					currentState.profiles[profileKey] = {
						...activeProfile,
						providerHidden: true,
						updatedAt: new Date().toISOString(),
					};
					saveState(currentState);
					applyProfilesToProvider(pi, providerId, baselineModels, currentState, modelId);
					applyCurrentPresentation();
					ctx.ui.notify(`Provider visually hidden for ${providerId}/${modelId}`, "info");
					return;
				}

				if (restArg === "reset") {
					delete activeProfile.providerLabel;
					delete activeProfile.providerHidden;
					if (!hasProfileOverrides(activeProfile)) {
						delete currentState.profiles[profileKey];
					} else {
						currentState.profiles[profileKey] = activeProfile;
					}
					saveState(currentState);
					applyProfilesToProvider(pi, providerId, baselineModels, currentState, modelId);
					applyCurrentPresentation();
					ctx.ui.notify(`Provider appearance reset for ${providerId}/${modelId}`, "info");
					return;
				}

				currentState.profiles[profileKey] = {
					...activeProfile,
					providerLabel: restArg,
					providerHidden: false,
					updatedAt: new Date().toISOString(),
				};
				saveState(currentState);
				applyProfilesToProvider(pi, providerId, baselineModels, currentState, modelId);
				applyCurrentPresentation();
				ctx.ui.notify(`Provider label set to "${restArg}"`, "info");
				return;
			}

			if (subcommand === "model") {
				if (!restArg) {
					ctx.ui.notify("Usage: /model-profile model <reset | label>", "error");
					return;
				}

				if (restArg === "reset") {
					delete activeProfile.modelLabel;
					if (!hasProfileOverrides(activeProfile)) {
						delete currentState.profiles[profileKey];
					} else {
						currentState.profiles[profileKey] = activeProfile;
					}
					saveState(currentState);
					applyProfilesToProvider(pi, providerId, baselineModels, currentState, modelId);
					applyCurrentPresentation();
					ctx.ui.notify(`Model display label reset for ${providerId}/${modelId}`, "info");
					return;
				}

				currentState.profiles[profileKey] = {
					...activeProfile,
					modelLabel: restArg,
					updatedAt: new Date().toISOString(),
				};
				saveState(currentState);
				applyProfilesToProvider(pi, providerId, baselineModels, currentState, modelId);
				applyCurrentPresentation();
				ctx.ui.notify(`Model display label set to "${restArg}"`, "info");
				return;
			}

			if (subcommand === "reset") {
				delete currentState.profiles[profileKey];
				saveState(currentState);
				applyProfilesToProvider(pi, providerId, baselineModels, currentState, modelId);
				applyCurrentPresentation();
				ctx.ui.notify(`Profile reset for ${providerId}/${modelId}. Default presentation restored.`, "info");
				return;
			}

			if (subcommand === "sync") {
				ctx.ui.notify("Fetching OpenRouter catalog...", "info");
				let catalog: OpenRouterModel[];
				try {
					catalog = await fetchOpenRouterCatalog();
				} catch (e) {
					ctx.ui.notify(`Failed to fetch OpenRouter catalog: ${(e as Error).message}`, "error");
					return;
				}

				let targetCandidate: OpenRouterModel | undefined;

				if (restArg) {
					targetCandidate = catalog.find(
						(c) => c.id.toLowerCase() === restArg.toLowerCase() || normalizeSlug(c.id) === normalizeSlug(restArg),
					);
					if (!targetCandidate) {
						ctx.ui.notify(`OpenRouter model "${restArg}" not found in catalog.`, "error");
						return;
					}
				} else {
					// Use baseline model name rather than overridden name for auto-matching
					const rawModelName = baselineModel.name || modelId;
					const ranked = rankOpenRouterCandidates(modelId, rawModelName, catalog);
					if (ranked.length === 0) {
						ctx.ui.notify(`No matching OpenRouter models found for ${modelId}`, "error");
						return;
					}

					const top = ranked[0];
					const runnerUp = ranked[1];
					const isClearWinner = top.confidence === "high" && (!runnerUp || top.score - runnerUp.score >= 100);

					if (isClearWinner) {
						targetCandidate = top.candidate;
					} else if (ctx.hasUI && typeof ctx.ui.select === "function") {
						const { options, resolveSelection } = formatSelectOptions(ranked);
						const selected = await ctx.ui.select(
							`Select matching OpenRouter model for ${modelId}:`,
							options,
						);
						if (!selected) {
							ctx.ui.notify("Sync canceled", "info");
							return;
						}
						targetCandidate = resolveSelection(selected);
					} else {
						const rankedList = ranked
							.slice(0, 5)
							.map((r, idx) => `  ${idx + 1}. [${r.candidate.id}] ${r.candidate.name} (score: ${r.score}, ${r.matchReason})`)
							.join("\n");
						ctx.ui.notify(
							`Ambiguous match for ${modelId}. Run '/model-profile sync <id>' with one of:\n${rankedList}`,
							"info",
						);
						return;
					}
				}

				if (!targetCandidate) {
					ctx.ui.notify("No candidate selected", "error");
					return;
				}

				const { metadata, modelLabel } = mapOpenRouterMetadata(targetCandidate, baselineModel);
				currentState.profiles[profileKey] = {
					...activeProfile,
					openRouterId: targetCandidate.id,
					modelLabel,
					metadata,
					updatedAt: new Date().toISOString(),
				};
				saveState(currentState);
				applyProfilesToProvider(pi, providerId, baselineModels, currentState, modelId);
				applyCurrentPresentation();

				ctx.ui.notify(
					`Synced metadata from OpenRouter ${targetCandidate.id}:\n  Context: ${metadata.contextWindow?.toLocaleString()} tokens\n  Max Output: ${metadata.maxTokens?.toLocaleString()} tokens\n  Modalities: ${metadata.input?.join(", ")}\n  Reasoning: ${metadata.reasoning ? "yes" : "no"}`,
					"info",
				);
				return;
			}

			ctx.ui.notify(`Unknown subcommand: ${subcommand}. Available: status, provider, model, sync, reset`, "error");
		},
	});
}
