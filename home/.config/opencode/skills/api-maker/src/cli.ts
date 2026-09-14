#!/usr/bin/env bun

import { defineCommand, renderUsage, runCommand, type ArgDef, type ArgsDef, type CommandContext, type CommandDef, type StringArgDef } from "citty";
import { createConsola } from "consola";
import { chmod, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { adapters as defaultAdapters } from "./adapters/index.ts";
import { describe, stableStringify } from "./adapters/registry.ts";
import { importNativeAuth, headedLogin, targetAuthNamespace, type HeadedBrowser } from "./browser/auth.ts";
import { capturePage } from "./browser/capture.ts";
import { installGuard } from "./browser/guard.ts";
import { ensureDirMode, isExpiredLoginError, listProfiles, profileDir, stateFile, validateProfile, withBrowser, type BrowserName } from "./browser/runtime.ts";
import { ApiMakerError } from "./core/error.ts";
import { atomicWriteJson } from "./core/json.ts";
import { chooseRunPath, RunState, type SelectedOrigin } from "./core/run-state.ts";
import { analyzeJavaScriptFile } from "./tools/analyze.ts";
import { runFofaPeel, runFofaPlan, type FofaRunResult } from "./waves/fofa.ts";
import { rankDocuments, type RankInput, type RankPayload } from "./waves/rank.ts";
import { DEFAULT_FACETS, runShodanWave, type ShodanRunResult } from "./waves/shodan.ts";
import type { AdapterInvoker } from "./waves/shared.ts";
import type { AdapterDefinition, CliArg, Json } from "./types.ts";

type Output = (text: string) => void;
type LeafRun = (context: CommandContext) => unknown | Promise<unknown>;

export interface CliDependencies {
  adapters?: readonly AdapterDefinition[]; withBrowser?: typeof withBrowser; installGuard?: typeof installGuard;
  importNativeAuth?: typeof importNativeAuth; headedLogin?: typeof headedLogin; listProfiles?: typeof listProfiles;
  clearAuthState?: (adapter: string, profile: string) => Promise<boolean>; capturePage?: typeof capturePage;
  analyzeJavaScriptFile?: typeof analyzeJavaScriptFile; chooseRunPath?: typeof chooseRunPath;
  createRunState?: (run: string) => RunState; runFofaPlan?: typeof runFofaPlan; runFofaPeel?: typeof runFofaPeel;
  runShodanWave?: typeof runShodanWave; rankDocuments?: typeof rankDocuments; readText?: (path: string) => Promise<string>;
  writeText?: (path: string, value: string) => Promise<void>; progress?: (event: string, fields?: Record<string, Json>) => void;
  signal?: AbortSignal;
}

export interface RunCliOptions extends CliDependencies {
  stdout?: Output; stderr?: Output; handleSignals?: boolean;
}

interface ResultSink {
  value: unknown; exitCode: number; adapter?: string; profile?: string;
}

const profileArg = { profile: { type: "string", description: "Stored authentication profile", default: "default" } } satisfies ArgsDef;
const runArg = { run: { type: "string", description: "Run-state directory", required: true, valueHint: "PATH" } } satisfies ArgsDef;
const jsonArg = { json: { type: "boolean", description: "Emit the stable JSON contract", default: false } } satisfies ArgsDef;

const stringArg = (description: string, required = false, fallback?: string): StringArgDef => ({
  type: "string", description, required, ...(fallback === undefined ? {} : { default: fallback }),
});
const boolArg = (description: string): ArgDef => ({ type: "boolean", description, default: false });

function inputError(message: string): never {
  throw new ApiMakerError("InputError", message, 64);
}

interface ParsedArg { text: string; optional: string | undefined; numeric: number | undefined; integer: number | undefined; strings: string[]; bool: boolean }

function arg<K extends keyof ParsedArg>(args: Record<string, unknown>, name: string, kind: K, required = false): ParsedArg[K] {
  const raw = args[name];
  if (kind === "strings") return (raw === undefined ? [] : (Array.isArray(raw) ? raw : [raw]).map(String)) as ParsedArg[K];
  if (kind === "bool") return (raw === true) as ParsedArg[K];
  const values = Array.isArray(raw) ? raw.map(String) : raw === undefined ? [] : [String(raw)];
  const unique = [...new Set(values)];
  if (unique.length > 1) inputError(`--${name} may not have conflicting values`);
  const value = unique[0];
  const mustExist = required || kind === "text";
  if (mustExist && (!value || value.trim() === "")) inputError(`--${name} is required`);
  if (kind === "text") return value as ParsedArg[K];
  if (kind === "optional") return (value === "" ? undefined : value) as ParsedArg[K];
  if (value === undefined) return undefined as ParsedArg[K];
  const number = Number(value);
  if (!Number.isFinite(number)) inputError(`--${name} must be a finite number`);
  if (kind === "integer" && !Number.isInteger(number)) inputError(`--${name} must be an integer`);
  return number as ParsedArg[K];
}

function argRecord(context: CommandContext): Record<string, unknown> {
  return context.args as Record<string, unknown>;
}

function leaf(sink: ResultSink, meta: { name: string; description: string }, args: ArgsDef, run: LeafRun): CommandDef {
  return defineCommand({ meta, args, run: async (context) => {
    sink.value = await run(context);
    return sink.value;
  } });
}

async function usageTarget(root: CommandDef, rawArgs: string[]): Promise<[CommandDef, CommandDef | undefined]> {
  let command = root;
  let parent: CommandDef | undefined;
  for (const token of rawArgs) {
    if (token.startsWith("-")) continue;
    const source = command.subCommands;
    const subcommands = await (typeof source === "function" ? source() : source);
    const candidate = subcommands?.[token];
    if (!candidate) break;
    parent = command;
    command = await (typeof candidate === "function" ? candidate() : candidate);
  }
  return [command, parent];
}

function requireAdapter(all: readonly AdapterDefinition[], id: string): AdapterDefinition {
  const adapter = all.find((item) => item.id === id);
  if (!adapter) inputError(`unknown adapter: ${id}`);
  return adapter;
}

function requireAuth(adapter: AdapterDefinition): NonNullable<AdapterDefinition["auth"]> {
  if (!adapter.auth) inputError(`adapter does not support browser authentication: ${adapter.id}`);
  return adapter.auth;
}

function actionArgs(definition: AdapterDefinition, actionName: string, args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(definition.actions[actionName]?.args ?? {})) {
    if (args[name] !== undefined) out[name] = args[name];
  }
  return out;
}

function cittyArgs(args: Record<string, CliArg> | undefined): ArgsDef {
  const out: ArgsDef = {};
  for (const [name, spec] of Object.entries(args ?? {})) {
    out[name] = { ...spec } as ArgDef;
  }
  return out;
}

async function defaultClearAuthState(adapter: string, profile: string): Promise<boolean> {
  const problem = validateProfile(profile);
  if (problem) inputError(problem);
  const file = stateFile(adapter, profile);
  let existed = false;
  try {
    existed = (await stat(file)).isFile();
  } catch {
    existed = false;
  }
  await rm(file, { force: true });
  return existed;
}

function selectRunTarget(state: RunState, args: Record<string, unknown>): SelectedOrigin {
  const target = state.state().manifest["target"] as { url?: unknown } | undefined;
  const fallback = typeof target?.["url"] === "string" ? (target["url"] as string) : "";
  const origin = arg(args, "origin", "optional") ?? fallback;
  if (!origin) inputError("--origin is required when the run has no target origin");
  return state.selectOrigin(origin);
}

function resolveRunOutput(runDir: string, output: string | undefined): string {
  const base = resolve(runDir);
  if (!output) {
    return join(base, "browser", `capture-${Date.now().toString(36)}-${process.pid.toString(36)}.json`);
  }
  const resolved = resolve(base, output);
  if (resolved !== base && !resolved.startsWith(`${base}${sep}`)) {
    inputError("--output must stay inside the run directory");
  }
  return resolved;
}

interface AdapterExecutionDependencies {
  withBrowser: typeof withBrowser; installGuard: typeof installGuard; headedLogin: typeof headedLogin;
  progress?: CliDependencies["progress"];
}

export function isInteractiveBrowserAuthError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /(?:AuthError|ExpiredLoginError|CloudflareError)$/i.test(name)
    || /(?:cloudflare|security verification|challenge|unauthenticated|login required|run headed login again)/i.test(message);
}

async function captureBrowserTrace(
  dir: string,
  browserContext: Parameters<typeof installGuard>[0] & {
    pages: () => Array<{
      url: () => string;
      title: () => Promise<string>;
      evaluate: (expression: string) => Promise<unknown>;
      screenshot: (options: { path: string; fullPage: boolean }) => Promise<unknown>;
      frames: () => Array<{ name: () => string; url: () => string }>;
    }>;
    tracing: { stop: (options: { path: string }) => Promise<void> };
  },
  guard: { stats: { allowed: number; blocked: number }; evidence: unknown[] },
  actionError: unknown,
): Promise<void> {
  const artifactErrors: string[] = [];
  const pages = browserContext.pages();
  const page = [...pages].reverse().find((candidate) => candidate.url() !== "about:blank") ?? pages.at(-1);
  const screenshotPath = join(dir, "page.png");
  const tracePath = join(dir, "trace.zip");
  let pageState: unknown = null;
  if (page) {
    try {
      await page.screenshot({ path: screenshotPath, fullPage: false });
      await chmod(screenshotPath, 0o600);
    } catch (error) {
      artifactErrors.push(`screenshot: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      pageState = await page.evaluate(`(() => ({
        readyState: document.readyState,
        contentType: document.contentType,
        userAgent: navigator.userAgent,
        bodyText: (document.body?.innerText || "").slice(0, 50000),
        html: (document.documentElement?.outerHTML || "").slice(0, 200000)
      }))()`);
    } catch (error) {
      artifactErrors.push(`page-state: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  try {
    await browserContext.tracing.stop({ path: tracePath });
    await chmod(tracePath, 0o600);
  } catch (error) {
    artifactErrors.push(`trace: ${error instanceof Error ? error.message : String(error)}`);
  }
  const metadata = {
    capturedAt: new Date().toISOString(),
    error: actionError instanceof Error ? { name: actionError.name, message: actionError.message } : actionError ?? null,
    page: page ? {
      url: page.url(),
      title: await page.title().catch(() => ""),
      frames: page.frames().map((frame) => ({ name: frame.name(), url: frame.url() })),
      state: pageState,
    } : null,
    requests: { stats: guard.stats, evidence: guard.evidence },
    artifactErrors,
  };
  const metadataPath = join(dir, "page.json");
  await writeFile(metadataPath, `${stableStringify(metadata)}\n`, { mode: 0o600 });
  await chmod(metadataPath, 0o600);
}

async function executeAdapterAction(
  all: readonly AdapterDefinition[],
  deps: AdapterExecutionDependencies,
  signal: AbortSignal,
  sink: ResultSink,
  adapterId: string,
  actionName: string,
  params: Record<string, unknown>,
  approved: boolean,
): Promise<Json> {
  const adapter = requireAdapter(all, adapterId);
  const action = adapter.actions[actionName];
  if (!action) inputError(`unknown action for ${adapter.id}: ${actionName}`);
  const profile = arg({ profile: params.profile ?? "default" }, "profile", "text");
  sink.adapter = adapter.id;
  sink.profile = profile;
  if ((action.risk ?? "read") !== "read" && !approved) throw new ApiMakerError(
    "ApprovalRequiredError", `${adapter.id} ${actionName} has ${action.risk} risk; rerun with --approve`, 64,
  );
  const input = actionArgs(adapter, actionName, params);
  const browserRaw = arg(params, "browser", "optional");
  if (browserRaw !== undefined && browserRaw !== "chrome" && browserRaw !== "brave" && browserRaw !== "msedge") {
    inputError("--browser must be chrome, brave, or msedge");
  }
  const browser = browserRaw as BrowserName | undefined;
  const trace = arg(params, "trace", "bool");
  const headed = arg(params, "headed", "bool");
  const timelineStartedAt = Date.now();
  const emit = (event: string, fields?: Record<string, Json>): void => deps.progress?.(event, {
    elapsedMs: Date.now() - timelineStartedAt,
    ...fields,
  });
  const baseContext = { profile, signal, emit };
  let browserLaunched = false;
  try {
    if ((action.browser ?? "none") !== "required") return await action.run(input, baseContext);
    const auth = requireAuth(adapter);
    const runBrowserAction = async (headless: boolean): Promise<Json> => {
      emit("browser_launch_started", { adapter: adapter.id, action: actionName, browser: browser ?? "chrome", headed: !headless });
      return deps.withBrowser(
      { adapter: adapter.id, profile, signal, allowedDomains: auth.domains, browser, headless, allowServiceWorkers: action.allowServiceWorkers ?? false },
      async ({ context: browserContext, page }) => {
        browserLaunched = true;
        emit("browser_launch_completed");
        const traceDir = trace
          ? join(profileDir(adapter.id, profile), "diagnostics", `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`)
          : null;
        if (traceDir) {
          await ensureDirMode(traceDir);
          await browserContext.tracing.start({ screenshots: true, snapshots: true, sources: false });
          emit("browser_trace_started", { path: traceDir });
        }
        const guard = await deps.installGuard(
          browserContext as unknown as Parameters<typeof installGuard>[0],
          {
            mode: "adapter",
            allowWebSocket: action.allowWebSocket ?? false,
            allowEventStream: action.allowEventStream ?? false,
            maxRequests: action.maxRequests,
          },
        );
        emit("browser_guard_installed", { maxRequests: action.maxRequests ?? 200 });
        let actionError: unknown = null;
        try {
          emit("adapter_action_started", { adapter: adapter.id, action: actionName });
          const result = await action.run(input, { ...baseContext, headless, page, browserContext });
          emit("adapter_action_completed", { adapter: adapter.id, action: actionName, outcome: "success" });
          return result;
        } catch (error) {
          actionError = error;
          emit("adapter_action_completed", {
            adapter: adapter.id,
            action: actionName,
            outcome: "error",
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        } finally {
          if (traceDir) {
            try {
              emit("browser_trace_capture_started", { path: traceDir });
              await captureBrowserTrace(traceDir, browserContext as never, guard, actionError);
              emit("browser_trace", { path: traceDir });
              if (actionError instanceof Error) actionError.message += `; browser diagnostics: ${traceDir}`;
            } catch (error) {
              if (actionError instanceof Error) {
                actionError.message += `; browser diagnostics failed: ${error instanceof Error ? error.message : String(error)}`;
              } else {
                throw error;
              }
            }
          }
          await guard.cleanup();
          emit("browser_guard_cleaned");
        }
      },
      );
    };
    if (headed) return await runBrowserAction(false);
    try {
      return await runBrowserAction(true);
    } catch (error) {
      if (!auth.isAuthenticated || !isInteractiveBrowserAuthError(error)) throw error;
      emit("browser_headed_recovery_started", { adapter: adapter.id, action: actionName, browser: browser ?? "chrome" });
      await deps.headedLogin({
        adapter: adapter.id,
        profile,
        loginUrl: auth.loginUrl,
        allowedDomains: [...new Set([...auth.domains, ...adapter.hosts])],
        browser: browser as HeadedBrowser | undefined,
        timeoutMs: 300_000,
        signal,
        isAuthenticated: auth.isAuthenticated,
      });
      emit("browser_headed_recovery_completed", { adapter: adapter.id, action: actionName, browser: browser ?? "chrome" });
      emit("browser_headless_retry_started", { adapter: adapter.id, action: actionName, browser: browser ?? "chrome" });
      return await runBrowserAction(true);
    }
  } catch (error) {
    if ((action.browser ?? "none") === "required" && !browserLaunched) {
      emit("browser_launch_failed", { error: error instanceof Error ? error.message : String(error) });
    }
    if (isExpiredLoginError(error)) throw new ApiMakerError(
      "ExpiredLoginError", `authentication for ${adapter.id}/${profile} has expired; run: api-maker auth login ${adapter.id} --profile ${profile}`, 4,
    );
    throw error;
  }
}

function adapterCommands(
  all: readonly AdapterDefinition[],
  sink: ResultSink,
  deps: AdapterExecutionDependencies,
  signal: AbortSignal,
): Record<string, CommandDef> {
  return Object.fromEntries(all.map((adapter) => [adapter.id, defineCommand({
    meta: { name: adapter.id, description: adapter.description },
    subCommands: Object.fromEntries(Object.keys(adapter.actions).sort().map((actionName) => {
      const action = adapter.actions[actionName]!;
      const args: ArgsDef = {
        ...cittyArgs(action.args),
        ...profileArg,
        ...((action.browser ?? "none") === "required" ? {
          browser: { type: "string", description: "Browser channel: chrome, brave, or msedge", default: "chrome" } as ArgDef,
          headed: { type: "boolean", description: "Run the browser visibly", default: false } as ArgDef,
          trace: { type: "boolean", description: "Save a Playwright trace, page dump, and screenshot", default: false } as ArgDef,
        } : {}),
        approve: { type: "boolean", description: "Explicitly approve write or destructive risk", default: false },
      };
      return [actionName, leaf(sink, { name: actionName, description: action.description }, args, async (context) => {
        const parsed = argRecord(context);
        return executeAdapterAction(all, deps, signal, sink, adapter.id, actionName, parsed, arg(parsed, "approve", "bool"));
      })];
    })),
  })]));
}

async function defaultReadText(path: string): Promise<string> {
  if (path !== "-") return readFile(path, "utf8");
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function parseRankDocument(source: string, raw: string): RankInput {
  let values: unknown[];
  try {
    const value: unknown = JSON.parse(raw);
    values = Array.isArray(value) ? value : [value];
  } catch {
    values = raw.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
  }
  const documents = values.filter((value): value is Record<string, Json> =>
    typeof value === "object" && value !== null && !Array.isArray(value));
  return { source, doc: documents.length === 1 ? documents[0]! : documents };
}

function waveCommands(
  sink: ResultSink,
  invoke: AdapterInvoker,
  dependencies: Required<Pick<CliDependencies, "runFofaPlan" | "runFofaPeel" | "runShodanWave" | "readText">>,
): Record<string, CommandDef> {
  const complete = async (result: FofaRunResult | ShodanRunResult): Promise<Record<string, unknown>> => {
    if (result.error) throw new ApiMakerError("InputError", result.error, 64);
    sink.exitCode = result.code;
    return result.summary;
  };
  const shared: ArgsDef = {
    ...profileArg,
    out: stringArg("Output directory", true),
    restart: boolArg("Discard existing wave state"),
    refresh: boolArg("Repeat exact completed requests deliberately"),
  };
  const fofaLedger = join(homedir(), ".local", "state", "api-maker", "fofa-web", "query-ledger.json");
  const shodanLedger = join(homedir(), ".local", "state", "api-maker", "shodan-web", "query-ledger.json");
  const providerArgs = (ledger: string): ArgsDef => ({
    ...shared,
    interval: stringArg("Seconds between adapter starts", false, "10"),
    ledger: stringArg("Shared request ledger", false, ledger),
  });
  const baseOptions = (args: Record<string, unknown>) => ({
    outDir: arg(args, "out", "text"), profile: arg(args, "profile", "text"),
    interval: arg(args, "interval", "numeric", true)!, ledgerPath: arg(args, "ledger", "text"),
    refresh: arg(args, "refresh", "bool"), restart: arg(args, "restart", "bool"), invoke,
  });
  const fofaArgs: ArgsDef = {
    ...providerArgs(fofaLedger),
    interval: stringArg("Seconds between searches", false, "60"),
    "zero-fresh-stop": stringArg("Consecutive zero-fresh stop", false, "2"),
  };
  return {
    fofa: leaf(sink, { name: "fofa", description: "Run a resumable FOFA query plan" }, {
      ...fofaArgs,
      plan: stringArg("JSON plan file", true),
      "max-queries": stringArg("Maximum plan queries this run"),
    }, async (context) => {
      const args = argRecord(context);
      const planPath = arg(args, "plan", "text");
      let plan: unknown;
      try {
        plan = JSON.parse(await dependencies.readText(planPath));
      } catch (error) {
        throw new ApiMakerError("InputError", `invalid plan JSON: ${error instanceof Error ? error.message : String(error)}`, 64);
      }
      return complete(await dependencies.runFofaPlan({
        ...baseOptions(args), plan, maxQueries: arg(args, "max-queries", "integer"),
        zeroFreshStop: arg(args, "zero-fresh-stop", "integer", true),
      }));
    }),
    "fofa-peel": leaf(sink, { name: "fofa-peel", description: "Run resumable FOFA FID peeling" }, {
      ...fofaArgs,
      "peel-query": stringArg("Base query for FID peeling", true),
      "max-rounds": stringArg("Maximum peel rounds", false, "3"),
      "max-exclusions": stringArg("Maximum FID exclusions", false, "20"),
      "max-query-bytes": stringArg("Maximum query bytes", false, "3000"),
    }, async (context) => {
      const args = argRecord(context);
      return complete(await dependencies.runFofaPeel({
        ...baseOptions(args), peelQuery: arg(args, "peel-query", "text"),
        maxRounds: arg(args, "max-rounds", "integer", true), maxExclusions: arg(args, "max-exclusions", "integer", true),
        maxQueryBytes: arg(args, "max-query-bytes", "integer", true), zeroFreshStop: arg(args, "zero-fresh-stop", "integer", true),
      }));
    }),
    shodan: leaf(sink, { name: "shodan", description: "Run resumable Shodan facet partitioning" }, {
      ...providerArgs(shodanLedger),
      query: stringArg("Base Shodan query", true),
      pages: stringArg("Pages per partition", false, "2"),
      facets: stringArg("Ordered comma-separated facets", false, DEFAULT_FACETS.join(",")),
      "max-queries": stringArg("Maximum adapter operations", false, "40"),
      "max-depth": stringArg("Maximum partition depth", false, "4"),
      "max-query-bytes": stringArg("Maximum query bytes", false, "2000"),
      "min-score": stringArg("Ranker score floor", false, "-100"),
    }, async (context) => {
      const args = argRecord(context);
      return complete(await dependencies.runShodanWave({
        ...baseOptions(args), query: arg(args, "query", "text"), pages: arg(args, "pages", "integer", true),
        facets: arg(args, "facets", "text"), maxQueries: arg(args, "max-queries", "integer", true),
        maxDepth: arg(args, "max-depth", "integer", true), maxQueryBytes: arg(args, "max-query-bytes", "integer", true),
        minScore: arg(args, "min-score", "integer", true),
      }));
    }),
  };
}

function runCommands(
  sink: ResultSink,
  createRunState: (run: string) => RunState,
  choosePath: typeof chooseRunPath,
): Record<string, CommandDef> {
  type RunSpec = { description: string; args: ArgsDef; run: LeafRun };
  const stateSpec = (description: string, args: ArgsDef,
    invoke: (state: RunState, args: Record<string, unknown>, context: CommandContext) => unknown | Promise<unknown>): RunSpec => ({
    description, args: { ...runArg, ...args },
    run: (context) => {
      const parsed = argRecord(context);
      return invoke(createRunState(arg(parsed, "run", "text")), parsed, context);
    },
  });
  const specs = {
    state: stateSpec("Read complete run state", {}, (state) => state.state()),
    "add-origin": stateSpec("Add or update an origin", {
      origin: stringArg("Origin", true), scope: { ...stringArg("allowed or candidate"), default: "candidate" },
      source: stringArg("Discovery source", true), "auth-mode": { ...stringArg("Authentication mode"), default: "unknown" },
      relation: stringArg("Origin relation"), evidence: stringArg("Evidence path"),
    }, (state, args) => state.addOrigin(arg(args, "origin", "text"), arg(args, "scope", "text"), arg(args, "source", "text"), {
      authMode: arg(args, "auth-mode", "text"), relation: arg(args, "relation", "optional"), evidence: arg(args, "evidence", "optional"),
    })),
    "select-origin": stateSpec("Select an allowed origin", { origin: stringArg("Origin", true) },
      (state, args) => state.selectOrigin(arg(args, "origin", "text"))),
    available: stateSpec("Read remaining request budget", {
      actor: stringArg("primary or worker", true), origin: stringArg("Origin", true),
    }, (state, args) => state.available(arg(args, "actor", "text"), arg(args, "origin", "text"))),
    reserve: stateSpec("Reserve request budget", {
      actor: stringArg("primary or worker", true), origin: stringArg("Origin", true), requests: stringArg("Request count", true),
      command: stringArg("Command description", true), artifact: stringArg("Artifact path"),
      "timeout-seconds": stringArg("Timeout seconds"), "candidate-id": stringArg("Candidate ID"),
    }, (state, args) => state.reserve(arg(args, "actor", "text"), arg(args, "origin", "text"), arg(args, "requests", "integer", true)!, arg(args, "command", "text"), {
      artifacts: arg(args, "artifact", "strings"), timeoutSeconds: arg(args, "timeout-seconds", "numeric"), candidateId: arg(args, "candidate-id", "optional"),
    })),
    settle: stateSpec("Settle a request reservation", {
      reservation: stringArg("Reservation ID", true), "exit-status": stringArg("Exit status", true), actual: stringArg("Actual requests"),
      "checkpoint-stage": stringArg("Checkpoint stage"), "checkpoint-status": { ...stringArg("Checkpoint status"), default: "completed" },
    }, (state, args) => state.settle(arg(args, "reservation", "text"), arg(args, "exit-status", "integer", true)!, {
      actual: arg(args, "actual", "integer"), checkpointStage: arg(args, "checkpoint-stage", "optional"),
      checkpointStatus: arg(args, "checkpoint-status", "text"),
    })),
    checkpoint: stateSpec("Append a run checkpoint", {
      stage: stringArg("Stage", true), status: stringArg("Status", true), note: stringArg("Optional note"),
    }, (state, args) => state.checkpoint(arg(args, "stage", "text"), arg(args, "status", "text"), arg(args, "note", "optional"))),
    finalize: stateSpec("Finalize a run", {
      status: stringArg("completed, stopped, or failed", true), reason: stringArg("Reason"),
    }, (state, args) => state.finalize(arg(args, "status", "text"), arg(args, "reason", "optional"))),
    "check-list": {
      description: "Validate a bounded line list",
      args: { path: stringArg("List path", true), max: stringArg("Maximum entries", true), kind: { ...stringArg("generic or nuclei-id"), default: "generic" } },
      run: (context: CommandContext) => { const args = argRecord(context); return RunState.checkList(
        arg(args, "path", "text"), arg(args, "max", "integer", true)!, arg(args, "kind", "text")); },
    },
    "validate-urls": stateSpec("Validate an exact-origin URL list", {
      origin: stringArg("Origin", true), input: stringArg("Input path", true), output: stringArg("Output path", true), max: stringArg("Maximum URLs", true),
    }, (state, args) => state.validateUrls(arg(args, "origin", "text"), arg(args, "input", "text"), arg(args, "output", "text"), arg(args, "max", "integer", true)!)),
    handoff: stateSpec("Create a bounded candidate handoff", {
      "candidate-id": stringArg("Candidate ID", true), origin: stringArg("Origin", true), requested: { ...stringArg("Requested budget"), default: "200" },
      "scope-basis": stringArg("Scope basis", true), "auth-mode": stringArg("Authentication mode", true), baseline: stringArg("Baseline path"),
      "request-contract": stringArg("Request contract"), "discovery-evidence": stringArg("Discovery evidence"),
      "allowed-method": stringArg("Allowed method"), "expected-evidence": stringArg("Expected evidence"), "stop-condition": stringArg("Stop condition"),
    }, (state, args) => state.createHandoff(
      arg(args, "candidate-id", "text"), arg(args, "origin", "text"), arg(args, "requested", "integer", true)!, arg(args, "scope-basis", "text"),
      arg(args, "auth-mode", "text"), arg(args, "baseline", "optional") ?? null, arg(args, "request-contract", "optional") ?? null,
      arg(args, "discovery-evidence", "optional") ?? null, arg(args, "allowed-method", "strings"),
      arg(args, "expected-evidence", "strings"), arg(args, "stop-condition", "strings"),
    )),
    "finish-candidate": stateSpec("Finish a candidate lease", { "candidate-id": stringArg("Candidate ID", true) },
      (state, args) => state.finishCandidate(arg(args, "candidate-id", "text"))),
    "finish-external": stateSpec("Finish an external command", {
      "command-id": stringArg("Command ID", true), "exit-status": stringArg("Exit status", true),
    }, (state, args) => state.finishExternal(arg(args, "command-id", "text"), arg(args, "exit-status", "integer", true)!)),
    "finish-browser": stateSpec("Finish a browser session", {
      session: stringArg("Session", true), reason: stringArg("Reason", true), evidence: stringArg("Shutdown evidence", true),
    }, (state, args) => state.finishBrowser(arg(args, "session", "text"), arg(args, "reason", "text"), arg(args, "evidence", "text"))),
    versions: stateSpec("Capture managed tool versions", {
      "require-all": boolArg("Require every tool"), tools: { type: "positional", description: "Tool names", required: true },
    }, (state, args) => state.saveVersions(
      [...new Set([arg(args, "tools", "text"), ...arg(args, "_", "strings")])], arg(args, "require-all", "bool"),
    )),
  } satisfies Record<string, RunSpec>;
  const commands = Object.fromEntries(Object.entries(specs).map(([name, spec]) => [
    name, leaf(sink, { name, description: spec.description }, spec.args, spec.run),
  ]));
  return {
    init: leaf(sink, { name: "init", description: "Initialize or resume run state" }, {
      target: stringArg("Target URL", true), run: stringArg("Explicit run directory"), root: stringArg("Root directory for generated runs"),
      minutes: { type: "string", description: "Run duration in minutes", default: "15" },
      "scope-root-domain": stringArg("Explicit root-domain scope"), "print-run": boolArg("Return only the selected run path"),
    }, (context) => {
      const args = argRecord(context);
      const target = arg(args, "target", "text");
      const path = arg(args, "run", "optional") ?? choosePath(target, arg(args, "root", "optional"));
      const result = createRunState(path).initialize(target, {
        minutes: arg(args, "minutes", "integer", true), scopeRootDomain: arg(args, "scope-root-domain", "optional"),
      });
      return arg(args, "print-run", "bool") ? result.run : result;
    }),
    ...commands,
    execute: leaf(sink, { name: "execute", description: "Execute one bounded managed command" }, { ...runArg,
      name: stringArg("Command record name", true), "timeout-seconds": stringArg("Timeout seconds", true), actor: stringArg("primary or worker"),
      origin: stringArg("Origin"), requests: stringArg("Reserved requests"), external: boolArg("Run as passive external discovery"),
      artifact: stringArg("Artifact path"), stdout: stringArg("Stdout artifact"), stderr: stringArg("Stderr artifact"), stdin: stringArg("Stdin artifact"),
      "unset-env": stringArg("Environment variable to remove"), "candidate-id": stringArg("Candidate ID"),
      argv: { type: "positional", description: "Managed command" },
    }, async (context) => {
      const args = argRecord(context);
      const state = createRunState(arg(args, "run", "text"));
      const separator = context.rawArgs.indexOf("--");
      const argv = separator >= 0
        ? context.rawArgs.slice(separator + 1)
        : [arg(args, "argv", "optional"), ...arg(args, "_", "strings")].filter((value): value is string => Boolean(value));
      if (argv.length === 0) inputError("execute requires a command after --");
      const status = await state.execute(argv, {
        name: arg(args, "name", "text"), timeoutSeconds: arg(args, "timeout-seconds", "numeric", true)!, actor: arg(args, "actor", "optional"),
        origin: arg(args, "origin", "optional"), requests: arg(args, "requests", "integer"), external: arg(args, "external", "bool"),
        artifacts: arg(args, "artifact", "strings"), stdoutPath: arg(args, "stdout", "optional"), stderrPath: arg(args, "stderr", "optional"),
        stdinPath: arg(args, "stdin", "optional"), unsetEnvironment: arg(args, "unset-env", "strings"), candidateId: arg(args, "candidate-id", "optional"),
      });
      sink.exitCode = status;
      return { exitStatus: status };
    }),
  };
}

interface AuthSelection {
  adapter: string; profile: string; allowedDomains: string[]; loginUrl: string; result: Record<string, Json>;
  validateNativeCookies?: NonNullable<AdapterDefinition["auth"]>["validateNativeCookies"];
  isAuthenticated?: NonNullable<AdapterDefinition["auth"]>["isAuthenticated"];
}
type AuthDependencies = {
  importAuth: typeof importNativeAuth; login: typeof headedLogin; profiles: typeof listProfiles;
  clear: NonNullable<CliDependencies["clearAuthState"]>; signal: AbortSignal;
};

function authCommands(
  sink: ResultSink,
  args: ArgsDef,
  descriptions: { login: string; status: string; clear: string },
  select: (args: Record<string, unknown>) => AuthSelection,
  dependencies: AuthDependencies,
): Record<string, CommandDef> {
  return {
    login: leaf(sink, { name: "login", description: descriptions.login }, {
      ...args,
      from: { type: "string", description: "Native browser source: chrome, brave, or edge" },
      "source-profile": { type: "string", description: "Native browser profile name" },
      browser: { type: "string", description: "Browser for interactive login: chrome, brave, or msedge" },
    }, async (context) => {
      const parsed = argRecord(context);
      const selected = select(parsed);
      sink.adapter = selected.adapter;
      sink.profile = selected.profile;
      const source = arg(parsed, "from", "optional");
      if (source) {
        const result = await dependencies.importAuth({
          adapter: selected.adapter, profile: selected.profile, allowedDomains: selected.allowedDomains,
          validateNativeCookies: selected.validateNativeCookies,
          source, sourceProfile: arg(parsed, "source-profile", "optional"),
        });
        return { ...selected.result, method: "native", source, ...result };
      }
      const browser = arg(parsed, "browser", "optional");
      if (browser && browser !== "chrome" && browser !== "brave" && browser !== "msedge") {
        inputError("--browser must be chrome, brave, or msedge");
      }
      const headedBrowser = browser as HeadedBrowser | undefined;
      const path = await dependencies.login({
        adapter: selected.adapter, profile: selected.profile, loginUrl: selected.loginUrl,
        allowedDomains: selected.allowedDomains, signal: dependencies.signal,
        ...(headedBrowser ? { browser: headedBrowser } : {}),
        ...(selected.isAuthenticated ? { isAuthenticated: selected.isAuthenticated } : {}),
      });
      return { ...selected.result, method: "headed", path };
    }),
    status: leaf(sink, { name: "status", description: descriptions.status }, args, async (context) => {
      const selected = select(argRecord(context));
      const entries = await dependencies.profiles(selected.adapter);
      return { ...selected.result, state: entries.find((entry) => entry.profile === selected.profile) ?? null };
    }),
    clear: leaf(sink, { name: "clear", description: descriptions.clear }, args, async (context) => {
      const selected = select(argRecord(context));
      return { ...selected.result, cleared: await dependencies.clear(selected.adapter, selected.profile) };
    }),
  };
}

interface CaptureInput {
  run: string; url: string; state: RunState; selected: SelectedOrigin; profile: string; browser: "chrome" | "msedge";
  actor: string; maxRequests: number; timeoutSeconds: number; candidateId?: string; output: string;
}

async function executeCapture(
  input: CaptureInput,
  dependencies: { sink: ResultSink; signal: AbortSignal; withBrowser: typeof withBrowser; capture: typeof capturePage },
): Promise<Record<string, unknown>> {
  const { run, url, state, selected, profile, browser, actor, maxRequests, timeoutSeconds, candidateId, output } = input;
  const namespace = targetAuthNamespace(selected.profileSlug, profile);
  dependencies.sink.adapter = namespace.adapter;
  dependencies.sink.profile = namespace.profile;
  const reservation = state.reserve(actor, selected.origin, maxRequests, `capture ${url}`, {
    artifacts: [output], timeoutSeconds, candidateId,
  });
  const reservationId = String(reservation["id"]);
  const session = `capture-${reservationId}`;
  const shutdownPath = join(resolve(run), "browser", `shutdown-${reservationId}.json`);
  let browserActive = false;
  try {
    state.beginBrowser(session, actor, selected.origin, reservationId);
    browserActive = true;
    const result = await dependencies.withBrowser({
      adapter: namespace.adapter, profile: namespace.profile, browser,
      timeoutMs: timeoutSeconds * 1000, signal: dependencies.signal, allowedDomains: [selected.host],
    }, ({ page }) => dependencies.capture(page as unknown as Parameters<typeof capturePage>[0], {
      url, origins: [selected.origin], maxRequests,
      navigationTimeoutMs: timeoutSeconds * 1000, deadlineMs: timeoutSeconds * 1000,
    }));
    const countIsKnown = result.ok === true && Number.isInteger(result.allowedRequestCount) &&
      result.allowedRequestCount >= 0 && result.allowedRequestCount <= maxRequests;
    const status = result.ok ? 0 : 1;
    atomicWriteJson(output, result);
    atomicWriteJson(shutdownPath, { session, contextClosed: true, remainingPages: 0 });
    state.finishBrowser(session, "completed", shutdownPath);
    browserActive = false;
    state.settle(reservationId, status, countIsKnown ? { actual: result.allowedRequestCount } : undefined);
    dependencies.sink.exitCode = status;
    const headers = Object.fromEntries(Object.entries(result.headers)
      .filter(([name]) => ["content-length", "content-type", "server"].includes(name.toLowerCase()))
      .map(([name, value]) => [name.toLowerCase(), value.slice(0, 500)]));
    return {
      run, origin: selected.origin, url, profile: namespace.profile, browser, actor,
      reservation: reservationId, session, output, shutdownEvidence: shutdownPath,
      capture: {
        event: result.event, stage: result.stage, outcome: result.ok ? "success" : "failure", ok: result.ok,
        status: result.status, finalUrl: result.url, headers, allowedRequestCount: result.allowedRequestCount,
        blockedRequestCount: result.blockedRequestCount, htmlTruncated: result.htmlTruncated, durationMs: result.durationMs,
        ...(result.error ? { error: { name: result.error.name } } : {}),
      },
    };
  } catch (error) {
    const failure = isExpiredLoginError(error) ? new ApiMakerError(
      "ExpiredLoginError", `authentication for target ${selected.origin}/${namespace.profile} has expired; ` +
      `run: api-maker auth target login --run ${run} --profile ${namespace.profile}`, 4,
    ) : error;
    if (browserActive) {
      try { atomicWriteJson(shutdownPath, { session, contextClosed: true, remainingPages: 0 }); } catch { /* retain primary failure */ }
      try { state.finishBrowser(session, "failed", shutdownPath); } catch { /* retain primary failure */ }
    }
    try { state.settle(reservationId, 1); } catch { /* retain primary failure */ }
    throw failure;
  }
}

function buildCli(dependencies: CliDependencies, sink: ResultSink, signal: AbortSignal): CommandDef {
  const all = [...(dependencies.adapters ?? defaultAdapters)].sort((left, right) => left.id.localeCompare(right.id));
  const browserDeps = {
    withBrowser: dependencies.withBrowser ?? withBrowser,
    installGuard: dependencies.installGuard ?? installGuard,
    headedLogin: dependencies.headedLogin ?? headedLogin,
    progress: dependencies.progress,
  };
  const importAuth = dependencies.importNativeAuth ?? importNativeAuth;
  const login = dependencies.headedLogin ?? headedLogin;
  const profiles = dependencies.listProfiles ?? listProfiles;
  const clear = dependencies.clearAuthState ?? defaultClearAuthState;
  const capture = dependencies.capturePage ?? capturePage;
  const analyze = dependencies.analyzeJavaScriptFile ?? analyzeJavaScriptFile;
  const choosePath = dependencies.chooseRunPath ?? chooseRunPath;
  const createState = dependencies.createRunState ?? ((run: string) => new RunState(run));
  const readTextValue = dependencies.readText ?? defaultReadText;
  const writeTextValue = dependencies.writeText ?? ((path: string, value: string) => writeFile(path, value, "utf8"));
  const rank = dependencies.rankDocuments ?? rankDocuments;
  const invoke: AdapterInvoker = async (adapterId, action, params) => {
    const provider = adapterId.replace(/-web$/, "").replace(/-/g, "_");
    const event = `blackbox_adapter.${provider}.${action.replace(/-/g, "_")}`;
    try {
      const payload = await executeAdapterAction(all, browserDeps, signal, sink, adapterId, action, params, false);
      if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
        return { ...payload, ok: true, event } as Json;
      }
      return { value: payload, ok: true, event } as Json;
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      return {
        ok: false,
        event,
        error: {
          name: error instanceof Error && error.name ? error.name : "Error",
          message: error instanceof Error ? error.message : String(error),
        },
      } as Json;
    }
  };
  const adapterIdArg = { adapter: { type: "positional", description: "Adapter ID", required: true } } satisfies ArgsDef;
  const authDeps = { importAuth, login, profiles, clear, signal };
  const adapterAuth = authCommands(sink, { ...adapterIdArg, ...profileArg }, {
    login: "Import or establish browser authentication",
    status: "Inspect persisted authentication profiles",
    clear: "Remove persisted authentication state",
  }, (args) => {
    const adapter = requireAdapter(all, arg(args, "adapter", "text"));
    const auth = requireAuth(adapter);
    const profile = arg(args, "profile", "text");
    const allowedDomains = [...new Set([...auth.domains, ...adapter.hosts])];
    return {
      adapter: adapter.id, profile, allowedDomains, loginUrl: auth.loginUrl,
      validateNativeCookies: auth.validateNativeCookies,
      isAuthenticated: auth.isAuthenticated, result: { adapter: adapter.id, profile },
    };
  }, authDeps);
  const targetAuthArgs = {
    ...runArg, ...profileArg,
    origin: { type: "string", description: "Run origin (defaults to the run target origin)" },
  } satisfies ArgsDef;
  const targetAuth = authCommands(sink, targetAuthArgs, {
    login: "Import or establish run target authentication",
    status: "Inspect run target authentication state",
    clear: "Remove run target authentication state",
  }, (args) => {
    const run = arg(args, "run", "text");
    const selected = selectRunTarget(createState(run), args);
    const namespace = targetAuthNamespace(selected.profileSlug, arg(args, "profile", "text"));
    return {
      ...namespace, allowedDomains: [selected.host], loginUrl: selected.targetUrl,
      result: { run, origin: selected.origin, profile: namespace.profile },
    };
  }, authDeps);

  return defineCommand({
    meta: { name: "api-maker", version: "4.0.0", description: "Guarded API adapter toolkit" },
    subCommands: {
      adapters: defineCommand({
        meta: { name: "adapters", description: "Inspect adapter contracts" },
        subCommands: {
          list: leaf(sink, { name: "list", description: "List installed adapters" }, jsonArg, () => ({
            adapters: all.map((adapter) => ({
              id: adapter.id,
              version: adapter.version,
              description: adapter.description,
              capabilities: [...adapter.capabilities],
              authenticated: Boolean(adapter.auth),
              actions: Object.keys(adapter.actions).sort(),
            })),
          })),
          describe: leaf(sink, { name: "describe", description: "Describe one adapter contract" }, { ...adapterIdArg, ...jsonArg }, (context) => {
            const adapter = requireAdapter(all, arg(argRecord(context), "adapter", "text"));
            return describe(adapter);
          }),
        },
      }),
      auth: defineCommand({
        meta: { name: "auth", description: "Manage persisted browser authentication" },
        subCommands: {
          ...adapterAuth,
          target: defineCommand({
            meta: { name: "target", description: "Manage run target authentication" },
            subCommands: targetAuth,
          }),
        },
      }),
      adapter: defineCommand({
        meta: { name: "adapter", description: "Run a registered adapter action" },
        subCommands: adapterCommands(all, sink, browserDeps, signal),
      }),
      run: defineCommand({
        meta: { name: "run", description: "Manage bounded run state" },
        subCommands: runCommands(sink, createState, choosePath),
      }),
      wave: defineCommand({
        meta: { name: "wave", description: "Run resumable provider discovery waves" },
        subCommands: waveCommands(sink, invoke, {
          runFofaPlan: dependencies.runFofaPlan ?? runFofaPlan,
          runFofaPeel: dependencies.runFofaPeel ?? runFofaPeel,
          runShodanWave: dependencies.runShodanWave ?? runShodanWave,
          readText: readTextValue,
        }),
      }),
      rank: leaf(sink, { name: "rank", description: "Rank saved adapter JSON or JSONL results" }, {
        inputs: { type: "positional", description: "Input JSON or JSONL files", required: true },
        "min-score": { type: "string", description: "Candidate score floor", default: "-100" },
        output: { type: "string", description: "Optional output JSON file" },
      }, async (context) => {
        const args = argRecord(context);
        const positional = arg(args, "_", "strings");
        const paths = positional.length > 0 ? positional : [arg(args, "inputs", "text")];
        const inputs = await Promise.all(paths.map(async (path) => parseRankDocument(path, await readTextValue(path))));
        const payload: RankPayload = rank(inputs, arg(args, "min-score", "integer", true)!);
        const output = arg(args, "output", "optional");
        if (output) await writeTextValue(output, `${JSON.stringify(payload, null, 2)}\n`);
        return payload;
      }),
      capture: leaf(sink, { name: "capture", description: "Capture a run target page directly" }, {
        url: { type: "positional", description: "URL to capture", required: true },
        ...runArg, ...profileArg,
        browser: { type: "string", description: "Browser channel: chrome or msedge", default: "chrome" },
        actor: { type: "string", description: "primary or worker", default: "primary" },
        "candidate-id": { type: "string", description: "Candidate ID for worker captures" },
        "max-requests": { type: "string", description: "Request budget from 1 through 100", default: "100" },
        "timeout-seconds": { type: "string", description: "Timeout from 1 through 60 seconds", default: "60" },
        output: { type: "string", description: "Evidence output path inside the run directory" },
      }, async (context) => {
        const args = argRecord(context);
        const run = arg(args, "run", "text");
        const url = arg(args, "url", "text");
        const state = createState(run);
        const selected = state.selectOrigin(url);
        const profile = arg(args, "profile", "text");
        const browser = arg(args, "browser", "optional") ?? "chrome";
        if (browser !== "chrome" && browser !== "msedge") inputError("--browser must be chrome or msedge");
        const actor = arg(args, "actor", "optional") ?? "primary";
        if (actor !== "primary" && actor !== "worker") inputError("--actor must be primary or worker");
        const maxRequests = arg(args, "max-requests", "integer", true)!;
        if (maxRequests < 1 || maxRequests > 100) inputError("--max-requests must be an integer from 1 through 100");
        const timeoutSeconds = arg(args, "timeout-seconds", "integer", true)!;
        if (timeoutSeconds < 1 || timeoutSeconds > 60) inputError("--timeout-seconds must be an integer from 1 through 60");
        return executeCapture({
          run, url, state, selected, profile, browser, actor, maxRequests, timeoutSeconds,
          candidateId: arg(args, "candidate-id", "optional"), output: resolveRunOutput(run, arg(args, "output", "optional")),
        }, { sink, signal, withBrowser: browserDeps.withBrowser, capture });
      }),
      "analyze-js": leaf(sink, { name: "analyze-js", description: "Analyze one JavaScript bundle" }, {
        file: { type: "positional", description: "JavaScript file", required: true },
      }, (context) => analyze(arg(argRecord(context), "file", "text"))),
    },
  });
}

function errorDocument(error: unknown): { ok: false; error: { name: string; message: string } } {
  return {
    ok: false,
    error: {
      name: error instanceof Error && error.name ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

export async function runCli(rawArgs: string[], options: RunCliOptions = {}): Promise<number> {
  const stdout = options.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = options.stderr ?? ((text: string) => process.stderr.write(text));
  const controller = options.signal ? null : new AbortController();
  const signal = options.signal ?? controller!.signal;
  const logger = createConsola({ stdout: process.stderr, stderr: process.stderr });
  const progress = options.progress ?? ((event: string, fields?: Record<string, Json>) => {
    logger.info(fields ? `${event} ${stableStringify(fields)}` : event);
  });
  const sink: ResultSink = { value: undefined, exitCode: 0 };
  const command = buildCli({ ...options, progress }, sink, signal);
  const signals: Array<[NodeJS.Signals, () => void]> = [];
  if (controller && options.handleSignals !== false) {
    for (const [name, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
      const handler = (): void => controller.abort(new ApiMakerError("AbortError", `aborted by ${name}`, code));
      process.once(name, handler);
      signals.push([name, handler]);
    }
  }
  try {
    if (rawArgs.length === 0 || rawArgs.includes("--help") || rawArgs.includes("-h")) {
      const [target, parent] = await usageTarget(command, rawArgs);
      stdout(`${await renderUsage(target, parent)}\n`);
      return 0;
    }
    if (rawArgs.length === 1 && rawArgs[0] === "--version") {
      stdout("4.0.0\n");
      return 0;
    }
    await runCommand(command, { rawArgs, showUsage: false });
    stdout(`${stableStringify(sink.value)}\n`);
    return sink.exitCode;
  } catch (error) {
    stderr(`${stableStringify(errorDocument(error))}\n`);
    if (error instanceof ApiMakerError) return error.exitCode;
    if (signal.aborted && signal.reason instanceof ApiMakerError) return signal.reason.exitCode;
    return 1;
  } finally {
    for (const [name, handler] of signals) process.removeListener(name, handler);
  }
}

if (import.meta.main) {
  process.umask(0o077);
  process.exitCode = await runCli(process.argv.slice(2));
}
