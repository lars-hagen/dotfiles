import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface RawModel {
  id?: string;
  slug?: string;
  display_name?: string;
  description?: string;
  context_window?: number;
  max_context_window?: number;
  max_tokens?: number;
  max_output_tokens?: number;
  input_modalities?: string[];
  supported_reasoning_levels?: Array<string | { effort: string; description?: string }>;
  capabilities?: {
    reasoning?: boolean;
    input_modalities?: string[];
    context_window?: number;
    max_tokens?: number;
    thinking_levels?: string[];
    supported_reasoning_efforts?: string[];
  };
}

interface PiModelConfig {
  id: string;
  name: string;
  reasoning: boolean;
  input: Array<"text" | "image">;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  thinkingLevelMap?: Record<string, string>;
}

const PROVIDER_ID = "cliproxy";
const PROVIDER_NAME = "CLIProxyAPI (via Sleev)";
const SLEEV_GATEWAY_URL = process.env.SLEEV_GATEWAY_URL || "http://127.0.0.1:17321/v1";
const UPSTREAM_URL = process.env.SLEEV_UPSTREAM_URL || "http://127.0.0.1:8317/v1";
const API_KEY = process.env.SLEEV_API_KEY || process.env.CLIPROXYAPI_API_KEY || "7e16079ff60bbc110206eaf05be7ec8c0082c5ee449d66f8";

function normalizeModels(rawList: RawModel[]): PiModelConfig[] {
  return rawList
    .filter((m) => Boolean(m.slug || m.id))
    .map((m) => {
      const id = (m.slug || m.id)!;
      const name = m.display_name || m.description || id;
      const caps = m.capabilities || {};
      const reasoningLevels = (m.supported_reasoning_levels || caps.supported_reasoning_efforts || caps.thinking_levels || [])
        .map((r) => (typeof r === "string" ? r : r.effort));

      const thinkingLevelMap: Record<string, string> = {};
      for (const lvl of reasoningLevels) {
        thinkingLevelMap[lvl] = lvl;
      }

      const rawInputs = m.input_modalities || caps.input_modalities || ["text"];
      const input = rawInputs
        .map((s) => s.toLowerCase())
        .filter((s): s is "text" | "image" => s === "text" || s === "image");

      // CLIProxyAPI omits output limits for these CodeBuddy models.
      const defaultMaxTokens = id === "cb/deepseek-v4.1-flash" || id === "cb/deepseek-v4.1-flash-sg"
        ? 131072
        : 8192;

      return {
        id,
        name,
        reasoning: reasoningLevels.length > 0 || Boolean(caps.reasoning),
        input: input.length > 0 ? input : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: m.context_window || m.max_context_window || caps.context_window || 128000,
        maxTokens: m.max_tokens || m.max_output_tokens || caps.max_tokens || defaultMaxTokens,
        ...(reasoningLevels.length > 0 ? { thinkingLevelMap } : {}),
      };
    });
}

async function fetchModelsFromCatalog(url: string, apiKey: string): Promise<PiModelConfig[]> {
  const reqUrl = `${url.replace(/\/+$/, "")}/models?client_version=pi`;
  const res = await fetch(reqUrl, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
      "sleev-base-url": UPSTREAM_URL,
      "sleev-harness": "pi",
    },
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch models from ${reqUrl}: HTTP ${res.status} ${res.statusText}`);
  }
  const data = (await res.json()) as { models?: RawModel[]; data?: RawModel[] };
  const rawList = Array.isArray(data.models) ? data.models : Array.isArray(data.data) ? data.data : [];
  return normalizeModels(rawList);
}

function loadCache(cachePath: string): PiModelConfig[] {
  if (!existsSync(cachePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf-8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveCache(cachePath: string, models: PiModelConfig[]): void {
  try {
    writeFileSync(cachePath, JSON.stringify(models, null, 2), "utf-8");
  } catch {
    // Non-fatal if cache write fails
  }
}

export default async function sleevExtension(pi: ExtensionAPI): Promise<void> {
  const agentDir = join(homedir(), ".pi", "agent");
  const cachePath = join(agentDir, "sleev-models.json");

  // Inject required Sleev headers on requests
  pi.on("before_provider_headers", (event) => {
    const url = event.url ?? "";
    if (url.includes("17321") || url.includes("8317")) {
      event.headers["sleev-base-url"] ??= UPSTREAM_URL;
      event.headers["sleev-harness"] ??= "pi";
    }
  });

  const registerWithModels = (models: PiModelConfig[]) => {
    pi.registerProvider(PROVIDER_ID, {
      name: PROVIDER_NAME,
      baseUrl: SLEEV_GATEWAY_URL,
      apiKey: API_KEY,
      api: "openai-completions",
      headers: {
        "sleev-base-url": UPSTREAM_URL,
        "sleev-harness": "pi",
      },
      models,
    });
  };

  // Try fetching models on startup; fall back to cache if offline
  let models: PiModelConfig[] = [];
  try {
    models = await fetchModelsFromCatalog(UPSTREAM_URL, API_KEY);
    saveCache(cachePath, models);
  } catch (err) {
    // Fall back to cache or direct gateway proxy
    models = loadCache(cachePath);
    if (models.length === 0) {
      try {
        models = await fetchModelsFromCatalog(SLEEV_GATEWAY_URL, API_KEY);
        saveCache(cachePath, models);
      } catch {
        // Fallback minimal list if both fail
        models = [
          {
            id: "gemini-3.8-flash-high",
            name: "Gemini 3.8 Flash",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 1048576,
            maxTokens: 65536,
            thinkingLevelMap: { low: "low", medium: "medium", high: "high" },
          },
        ];
      }
    }
  }

  registerWithModels(models);

  // Command to refresh models dynamically
  pi.registerCommand("sleev-refresh", {
    description: "Refresh Sleev and CLIProxyAPI models catalog from upstream.",
    handler: async (_args, ctx) => {
      try {
        const fresh = await fetchModelsFromCatalog(UPSTREAM_URL, API_KEY);
        saveCache(cachePath, fresh);
        registerWithModels(fresh);
        ctx.ui.notify(`Refreshed ${fresh.length} models for ${PROVIDER_NAME}`, "info");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(`Failed to refresh Sleev models: ${message}`, "error");
      }
    },
  });
}
