import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PageCapture } from "../src/browser/capture.ts";
import { ApiMakerError } from "../src/core/error.ts";
import { RunState } from "../src/core/run-state.ts";
import { runCli, type RunCliOptions } from "../src/cli.ts";
import type { AdapterDefinition, Json } from "../src/types.ts";

function fixture(risk: "read" | "write" = "read", browser: "none" | "required" = "none"): AdapterDefinition {
  return {
    id: "demo",
    version: 1,
    description: "Demo adapter",
    hosts: ["example.com"],
    capabilities: ["search"],
    auth: { loginUrl: "https://example.com/login", domains: ["example.com"] },
    actions: {
      search: {
        description: "Search demo",
        risk,
        browser,
        args: { query: { type: "string", description: "Query", required: true } },
        run: async (args, context) => ({ query: String(args.query), profile: context.profile } as Json),
      },
    },
  };
}

async function invoke(args: string[], options: RunCliOptions = {}): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    adapters: [fixture()],
    handleSignals: false,
    ...options,
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
  });
  return { code, out, err };
}

describe("CLI contracts", () => {
  it("renders leaf help with the preserved run and capture arguments", async () => {
    const reserve = await invoke(["run", "reserve", "--help"]);
    expect(reserve.code).toBe(0);
    expect(reserve.err).toBe("");
    expect(reserve.out).toContain("Reserve request budget");
    for (const option of ["--run", "--actor", "--origin", "--requests", "--command", "--timeout-seconds", "--candidate-id"]) {
      expect(reserve.out).toContain(option);
    }

    const capture = await invoke(["capture", "--help"]);
    expect(capture.code).toBe(0);
    expect(capture.out).toContain("URL to capture");
    expect(capture.out).toContain('--browser="chrome"');
    expect(capture.out).toContain('--max-requests="100"');

    const adapter = await invoke(["adapter", "demo", "search", "--help"], { adapters: [fixture("read", "required")] });
    expect(adapter.code).toBe(0);
    expect(adapter.out).toContain("--trace");
    expect(adapter.out).toContain('--browser="chrome"');
  });

  it("lists and describes adapters deterministically", async () => {
    const listed = await invoke(["adapters", "list", "--json"]);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.out).adapters.map((item: { id: string }) => item.id)).toEqual(["demo"]);
    expect(listed.out.trim().split("\n")).toHaveLength(1);

    const described = await invoke(["adapters", "describe", "demo", "--json"]);
    const contract = JSON.parse(described.out);
    expect(contract.actions.search).toMatchObject({ risk: "read", browser: "none" });
    expect(described.out).not.toContain("=>");
  });

  it("dispatches actions and enforces explicit risk approval", async () => {
    const read = await invoke(["adapter", "demo", "search", "--query", "needle", "--profile", "p"]);
    expect(JSON.parse(read.out)).toEqual({ profile: "p", query: "needle" });

    const blocked = await invoke(["adapter", "demo", "search", "--query", "needle"], { adapters: [fixture("write")] });
    expect(blocked.code).toBe(64);
    expect(JSON.parse(blocked.err).error.name).toBe("ApprovalRequiredError");
    expect(blocked.out).toBe("");

    const approved = await invoke(["adapter", "demo", "search", "--query", "needle", "--approve"], { adapters: [fixture("write")] });
    expect(approved.code).toBe(0);
  });

  it("installs the unrestricted adapter guard before browser provider code", async () => {
    const order: string[] = [];
    const browserOptions: unknown[] = [];
    let actionContext: Record<string, unknown> | null = null;
    const adapter = fixture("read", "required");
    adapter.actions.search!.allowWebSocket = true;
    adapter.actions.search!.allowEventStream = true;
    adapter.actions.search!.maxRequests = 450;
    adapter.actions.search!.run = async (_input, context) => { actionContext = context as unknown as Record<string, unknown>; order.push("action"); return { ok: true }; };
    const result = await invoke(["adapter", "demo", "search", "--query", "x", "--browser", "brave", "--headed"], {
      adapters: [adapter],
      withBrowser: (async (options, fn) => {
        browserOptions.push(options);
        order.push("browser");
        return fn({ context: {} as never, page: {} as never, stateFile: "/state" });
      }) as typeof import("../src/browser/runtime.ts").withBrowser,
      installGuard: (async (_target, options) => {
        order.push(`guard:mode=${options.mode}:ws=${options.allowWebSocket}:sse=${options.allowEventStream}:max=${options.maxRequests}`);
        return { stats: { allowed: 0, blocked: 0 }, evidence: [], cleanup: async () => { order.push("cleanup"); } };
      }) as typeof import("../src/browser/guard.ts").installGuard,
    });
    expect(result.code).toBe(0);
    expect(browserOptions[0]).toMatchObject({ browser: "brave", headless: false });
    expect(actionContext).toMatchObject({ headless: false });
    expect(order).toEqual(["browser", "guard:mode=adapter:ws=true:sse=true:max=450", "action", "cleanup"]);
  });

  it("forwards the service-worker policy while keeping the blocked default", async () => {
    const browserOptions: unknown[] = [];
    const withBrowserMock = (async (options, fn) => {
      browserOptions.push(options);
      return fn({ context: {} as never, page: {} as never, stateFile: "/state" });
    }) as typeof import("../src/browser/runtime.ts").withBrowser;
    const guardMock = (async () => ({
      stats: { allowed: 0, blocked: 0 }, evidence: [], cleanup: async () => undefined,
    })) as typeof import("../src/browser/guard.ts").installGuard;

    const allowed = fixture("read", "required");
    allowed.actions.search!.allowServiceWorkers = true;
    allowed.actions.search!.run = async () => ({ ok: true });
    const on = await invoke(["adapter", "demo", "search", "--query", "x"], {
      adapters: [allowed],
      withBrowser: withBrowserMock,
      installGuard: guardMock,
    });
    expect(on.code).toBe(0);
    expect(browserOptions[0]).toMatchObject({ allowServiceWorkers: true });

    browserOptions.length = 0;
    const blocked = fixture("read", "required");
    blocked.actions.search!.run = async () => ({ ok: true });
    const off = await invoke(["adapter", "demo", "search", "--query", "x"], {
      adapters: [blocked],
      withBrowser: withBrowserMock,
      installGuard: guardMock,
    });
    expect(off.code).toBe(0);
    expect(browserOptions[0]).toMatchObject({ allowServiceWorkers: false });
  });

  it("recovers a headless authentication challenge in headed mode and retries headlessly", async () => {
    const adapter = fixture("read", "required");
    adapter.auth!.isAuthenticated = async () => true;
    adapter.actions.search!.run = async () => ({ ok: true });
    const browserCalls: unknown[] = [];
    const loginCalls: unknown[] = [];
    let launches = 0;
    const result = await invoke(["adapter", "demo", "search", "--query", "x", "--profile", "fresh", "--browser", "chrome"], {
      adapters: [adapter],
      withBrowser: (async (options, fn) => {
        browserCalls.push(options);
        launches += 1;
        if (launches === 1) {
          const error = new Error("Cloudflare security verification did not clear; run headed login again");
          error.name = "DemoAuthError";
          throw error;
        }
        return fn({ context: {} as never, page: {} as never, stateFile: "/state" });
      }) as typeof import("../src/browser/runtime.ts").withBrowser,
      headedLogin: async (options) => { loginCalls.push(options); return "/profile"; },
      installGuard: (async () => ({
        stats: { allowed: 0, blocked: 0 }, evidence: [], cleanup: async () => undefined,
      })) as typeof import("../src/browser/guard.ts").installGuard,
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ ok: true });
    expect(browserCalls).toHaveLength(2);
    expect(browserCalls[0]).toMatchObject({ profile: "fresh", browser: "chrome", headless: true });
    expect(browserCalls[1]).toMatchObject({ profile: "fresh", browser: "chrome", headless: true });
    expect(loginCalls).toHaveLength(1);
    expect(loginCalls[0]).toMatchObject({ adapter: "demo", profile: "fresh", browser: "chrome", loginUrl: "https://example.com/login" });
  });

  it("rejects unsupported adapter browser choices", async () => {
    const result = await invoke(["adapter", "demo", "search", "--query", "x", "--browser", "firefox"], {
      adapters: [fixture("read", "required")],
    });
    expect(result.code).toBe(64);
    expect(JSON.parse(result.err).error.message).toContain("--browser must be chrome, brave, or msedge");
  });

  it("maps headed and native auth options", async () => {
    const adapter = fixture();
    adapter.auth!.validateNativeCookies = (cookieNames) => cookieNames.includes("session") ? [] : ["session"];
    const headedCalls: unknown[] = [];
    const headed = await invoke(["auth", "login", "demo", "--profile", "work", "--browser", "brave"], {
      adapters: [adapter],
      headedLogin: async (options) => { headedCalls.push(options); return "/profile"; },
    });
    expect(JSON.parse(headed.out)).toMatchObject({ method: "headed", profile: "work" });
    expect(headedCalls[0]).toMatchObject({
      adapter: "demo", profile: "work", loginUrl: "https://example.com/login", allowedDomains: ["example.com"], browser: "brave",
    });

    const nativeCalls: unknown[] = [];
    const native = await invoke(["auth", "login", "demo", "--from", "brave", "--source-profile", "Profile 2"], {
      adapters: [adapter],
      importNativeAuth: async (options) => { nativeCalls.push(options); return { cookies: 2, origins: 0, warnings: [] }; },
    });
    expect(JSON.parse(native.out)).toMatchObject({ method: "native", source: "brave", cookies: 2 });
    expect(nativeCalls[0]).toMatchObject({ source: "brave", sourceProfile: "Profile 2", allowedDomains: ["example.com"] });
    expect(typeof (nativeCalls[0] as { validateNativeCookies?: unknown }).validateNativeCookies).toBe("function");
  });

  it("imports auth cookies for every explicit adapter host", async () => {
    const adapter = fixture();
    adapter.hosts = ["example.com", "account.example.com", "app.example.com"];
    const nativeCalls: unknown[] = [];
    const result = await invoke(["auth", "login", "demo", "--from", "brave"], {
      adapters: [adapter],
      importNativeAuth: async (options) => {
        nativeCalls.push(options);
        return { cookies: 3, origins: 0, warnings: [] };
      },
    });
    expect(result.code).toBe(0);
    expect(nativeCalls[0]).toMatchObject({
      allowedDomains: ["example.com", "account.example.com", "app.example.com"],
    });
  });

  it("maps run commands through one injected state factory", async () => {
    const calls: unknown[][] = [];
    const fake = {
      state: () => ({ marker: "state" }),
      addOrigin: (...args: unknown[]) => { calls.push(args); return { marker: "origin" }; },
    };
    const state = await invoke(["run", "state", "--run", "/tmp/r", "--run", "/tmp/r"], {
      createRunState: (run) => { calls.push(["factory", run]); return fake as never; },
    });
    expect(JSON.parse(state.out)).toEqual({ marker: "state" });
    expect(calls).toEqual([["factory", "/tmp/r"]]);
  });

  it("emits print-run as a JSON string for documented jq extraction", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cli-print-run-"));
    const run = path.join(root, "run");
    try {
      const result = await invoke(["run", "init", "--target", "https://example.com", "--run", run, "--print-run"]);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toBe(run);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("maps wave commands, defaults, summaries, and exit codes", async () => {
    const calls: Array<{ kind: string; options: Record<string, unknown> }> = [];
    const options: RunCliOptions = {
      readText: async () => JSON.stringify({ queries: [{ id: "q1", query: "x", size: 10 }] }),
      runFofaPlan: async (value) => {
        calls.push({ kind: "fofa", options: value as unknown as Record<string, unknown> });
        return { code: 7, summary: { kind: "fofa" } };
      },
      runFofaPeel: async (value) => {
        calls.push({ kind: "peel", options: value as unknown as Record<string, unknown> });
        return { code: 8, summary: { kind: "peel" } };
      },
      runShodanWave: async (value) => {
        calls.push({ kind: "shodan", options: value as unknown as Record<string, unknown> });
        return { code: 9, summary: { kind: "shodan" } };
      },
    };

    const fofa = await invoke(["wave", "fofa", "--plan", "plan.json", "--out", "out", "--profile", "p"], options);
    const peel = await invoke(["wave", "fofa-peel", "--peel-query", "base", "--out", "peel"], options);
    const shodan = await invoke(["wave", "shodan", "--query", "product:x", "--out", "shodan"], options);

    expect([fofa.code, peel.code, shodan.code]).toEqual([7, 8, 9]);
    expect([JSON.parse(fofa.out), JSON.parse(peel.out), JSON.parse(shodan.out)]).toEqual([
      { kind: "fofa" }, { kind: "peel" }, { kind: "shodan" },
    ]);
    expect(calls[0]!.options).toMatchObject({ outDir: "out", profile: "p", interval: 60, zeroFreshStop: 2 });
    expect(calls[1]!.options).toMatchObject({ outDir: "peel", profile: "default", maxRounds: 3, maxExclusions: 20, maxQueryBytes: 3000 });
    expect(calls[2]!.options).toMatchObject({ outDir: "shodan", profile: "default", pages: 2, maxQueries: 40, maxDepth: 4, interval: 10, minScore: -100 });
  });

  it("uses the guarded adapter executor for wave invocations without approval bypass", async () => {
    const order: string[] = [];
    const adapter = fixture("read", "required");
    adapter.actions.search!.run = async (_args, context) => {
      order.push(`action:${context.profile}`);
      return { ok: true };
    };
    const result = await invoke(["wave", "fofa", "--plan", "plan.json", "--out", "out", "--profile", "wave-profile"], {
      adapters: [adapter],
      readText: async () => "[]",
      runFofaPlan: async (options) => ({
        code: 13,
        summary: { invoked: await options.invoke("demo", "search", { profile: options.profile ?? "default", query: "wave" }) },
      }),
      withBrowser: (async (options, fn) => {
        order.push(`browser:${options.profile}`);
        return fn({ context: {} as never, page: {} as never, stateFile: "/state" });
      }) as typeof import("../src/browser/runtime.ts").withBrowser,
      installGuard: (async () => {
        order.push("guard");
        return { stats: { allowed: 0, blocked: 0 }, evidence: [], cleanup: async () => { order.push("cleanup"); } };
      }) as typeof import("../src/browser/guard.ts").installGuard,
    });
    expect(result.code).toBe(13);
    expect(order).toEqual(["browser:wave-profile", "guard", "action:wave-profile", "cleanup"]);
    expect(JSON.parse(result.out).invoked).toMatchObject({ ok: true, event: "blackbox_adapter.demo.search" });

    const blocked = await invoke(["wave", "fofa", "--plan", "plan.json", "--out", "out"], {
      adapters: [fixture("write")],
      readText: async () => "[]",
      runFofaPlan: async (options) => ({
        code: 0,
        summary: { invoked: await options.invoke("demo", "search", { profile: "default", query: "wave" }) },
      }),
    });
    expect(blocked.code).toBe(0);
    expect(JSON.parse(blocked.out).invoked).toMatchObject({ ok: false, error: { name: "ApprovalRequiredError" } });
    expect(blocked.err).toBe("");
  });

  it("maps wave validation failures to one bad-input error document", async () => {
    const result = await invoke(["wave", "fofa", "--plan", "plan.json", "--out", "out"], {
      readText: async () => "[]",
      runFofaPlan: async () => ({ code: 2, summary: {}, error: "plan must not be empty" }),
    });
    expect(result.code).toBe(64);
    expect(result.out).toBe("");
    expect(JSON.parse(result.err)).toEqual({ ok: false, error: { name: "InputError", message: "plan must not be empty" } });
  });

  it("wraps raw FOFA and Shodan payloads only for real wave execution", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cli-wave-builtins-"));
    const rawAdapter = (id: string, action: string, payload: Json): AdapterDefinition => ({
      id,
      version: 1,
      description: `${id} fixture`,
      hosts: ["example.com"],
      capabilities: ["search"],
      actions: {
        [action]: { description: action, risk: "read", browser: "none", args: {}, examples: [action], run: async () => payload },
      },
    });
    try {
      const fofa = await invoke(["wave", "fofa", "--plan", "plan.json", "--out", path.join(root, "fofa"), "--ledger", path.join(root, "fofa-ledger.json")], {
        adapters: [rawAdapter("fofa-web", "search", { query: "q", size: 10, totalResults: 0, resultsCount: 0, results: [] })],
        readText: async () => JSON.stringify([{ id: "q1", query: "q", size: 10 }]),
      });
      expect(fofa.code).toBe(0);
      expect(JSON.parse(fofa.out).counts).toEqual({ completed: 1 });

      const shodan = await invoke(["wave", "shodan", "--query", "product:x", "--out", path.join(root, "shodan"), "--ledger", path.join(root, "shodan-ledger.json")], {
        adapters: [rawAdapter("shodan-web", "search-pages", { query: "product:x", totalResults: 0, results: [] })],
      });
      expect(shodan.code).toBe(0);
      expect(JSON.parse(shodan.out).coverage).toBe("complete");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves wave abort errors instead of converting them to adapter payloads", async () => {
    const adapter = fixture();
    adapter.actions.search!.run = async () => { throw new ApiMakerError("AbortError", "stopped", 130); };
    const result = await invoke(["wave", "fofa", "--plan", "plan.json", "--out", "out"], {
      adapters: [adapter],
      readText: async () => "[]",
      runFofaPlan: async (options) => ({ code: 0, summary: { value: await options.invoke("demo", "search", { query: "x" }) } }),
    });
    expect(result.code).toBe(130);
    expect(JSON.parse(result.err).error.name).toBe("AbortError");
  });

  it("loads legacy JSON and JSONL rank inputs with source paths and writes one payload", async () => {
    const seen: unknown[] = [];
    const writes: unknown[] = [];
    const result = await invoke(["rank", "one.json", "two.jsonl", "--min-score", "4", "--output", "ranked.json"], {
      readText: async (path) => path === "one.json"
        ? JSON.stringify({ event: "adapter.fofa.search", results: [] })
        : `${JSON.stringify({ event: "adapter.shodan.search", results: [] })}\n${JSON.stringify(7)}\n`,
      rankDocuments: (inputs, minScore) => {
        seen.push(inputs, minScore);
        return { generatedAt: "fixed", inputCount: inputs.length, candidateCount: 0, inputErrors: [], candidates: [] };
      },
      writeText: async (path, value) => { writes.push(path, value); },
    });
    expect(result.code).toBe(0);
    expect(seen[1]).toBe(4);
    expect(seen[0]).toEqual([
      { source: "one.json", doc: { event: "adapter.fofa.search", results: [] } },
      { source: "two.jsonl", doc: { event: "adapter.shodan.search", results: [] } },
    ]);
    expect(writes[0]).toBe("ranked.json");
    expect(JSON.parse(String(writes[1]))).toEqual(JSON.parse(result.out));
    expect(result.out.trim().split("\n")).toHaveLength(1);
  });

  it("emits one stable error document and honors ApiMakerError exit codes", async () => {
    const adapter = fixture();
    adapter.actions.search!.run = async () => { throw new ApiMakerError("FixtureError", "failed", 23); };
    const result = await invoke(["adapter", "demo", "search", "--query", "x"], { adapters: [adapter] });
    expect(result.code).toBe(23);
    expect(result.out).toBe("");
    expect(result.err.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.err)).toEqual({ error: { message: "failed", name: "FixtureError" }, ok: false });
  });
});

async function tempRun(target = "https://example.com/app"): Promise<{ run: string; cleanup: () => Promise<void> }> {
  const run = await mkdtemp(path.join(os.tmpdir(), "cli-target-"));
  new RunState(run).initialize(target);
  return { run, cleanup: () => rm(run, { recursive: true, force: true }) };
}

function fakeCapture(overrides: Partial<PageCapture> = {}): PageCapture {
  return {
    event: "browser.page.capture",
    stage: "complete",
    ok: true,
    targetUrl: "https://example.com/app",
    url: "https://example.com/app",
    title: "Example",
    status: 200,
    headers: {},
    redirectChain: [],
    requests: [],
    blocked: [],
    allowedRequestCount: 3,
    blockedRequestCount: 0,
    html: "<html></html>",
    htmlTruncated: false,
    inlineScripts: [],
    scripts: [],
    links: [],
    forms: [],
    hydrationKeys: [],
    sourceMapDeclarations: [],
    serviceWorkers: [],
    serviceWorkerPolicy: "block",
    durationMs: 5,
    ...overrides,
  };
}

describe("direct target capture", () => {
  it("captures through one bounded browser operation and settles the reservation", async () => {
    const t = await tempRun();
    try {
      const browserCalls: unknown[] = [];
      const captureCalls: unknown[] = [];
      const result = await invoke(["capture", "https://example.com/app", "--run", t.run], {
        withBrowser: (async (options, fn) => {
          browserCalls.push(options);
          return fn({ context: {}, page: {} } as never);
        }) as typeof import("../src/browser/runtime.ts").withBrowser,
        capturePage: (async (_page, options) => {
          captureCalls.push(options);
          return fakeCapture({
            headers: { "content-type": "text/html", "set-cookie": "session=secret", authorization: "Bearer secret" },
            html: "<html>secret</html>", inlineScripts: ["secret-script"], forms: [{ action: "/secret", method: "post" }],
          });
        }) as typeof import("../src/browser/capture.ts").capturePage,
      });
      expect(result.code).toBe(0);
      const payload = JSON.parse(result.out);
      expect(payload).toMatchObject({
        run: t.run,
        origin: "https://example.com:443",
        url: "https://example.com/app",
        profile: "default",
        browser: "chrome",
        actor: "primary",
      });
      expect(payload.reservation).toEqual(expect.any(String));
      expect(payload.session).toBe(`capture-${payload.reservation}`);
      expect(payload.capture).toMatchObject({ ok: true, allowedRequestCount: 3 });
      expect(payload.capture.headers).toEqual({ "content-type": "text/html" });
      expect(payload.capture.html).toBeUndefined();
      expect(payload.capture.inlineScripts).toBeUndefined();
      expect(payload.capture.forms).toBeUndefined();
      expect(result.out).not.toContain("session=secret");
      expect(result.out).not.toContain("secret-script");
      expect(browserCalls[0]).toMatchObject({
        adapter: "target-https-example.com-443",
        profile: "default",
        browser: "chrome",
        allowedDomains: ["example.com"],
      });
      expect(captureCalls[0]).toMatchObject({
        url: "https://example.com/app",
        origins: ["https://example.com:443"],
        maxRequests: 100,
      });
      expect(JSON.parse(await readFile(payload.output, "utf8"))).toMatchObject({ ok: true, html: "<html>secret</html>" });
      expect(String(payload.output).startsWith(`${t.run}${path.sep}`)).toBe(true);
      expect(JSON.parse(await readFile(payload.shutdownEvidence, "utf8"))).toEqual({
        session: payload.session,
        contextClosed: true,
        remainingPages: 0,
      });
      const reservations = Object.values(new RunState(t.run).state().manifest.reservations as Record<string, Record<string, unknown>>);
      expect(reservations).toHaveLength(1);
      expect(reservations[0]).toMatchObject({ status: "settled", exitStatus: 0, actual: 3 });
      const browsers = Object.values(new RunState(t.run).state().manifest.browserSessions as Record<string, Record<string, unknown>>);
      expect(browsers).toHaveLength(1);
      expect(browsers[0]).toMatchObject({ status: "closed", reason: "completed" });
    } finally {
      await t.cleanup();
    }
  });

  it("returns a nonzero exit when the capture itself reports failure", async () => {
    const t = await tempRun();
    try {
      const result = await invoke(["capture", "https://example.com/app", "--run", t.run], {
        withBrowser: (async (_options, fn) => fn({ context: {}, page: {} } as never)) as typeof import("../src/browser/runtime.ts").withBrowser,
        capturePage: (async () => fakeCapture({ ok: false, stage: "page.navigate", allowedRequestCount: 3, error: { name: "NavError", message: "nope" } })) as typeof import("../src/browser/capture.ts").capturePage,
      });
      expect(result.code).toBe(1);
      const payload = JSON.parse(result.out);
      expect(payload.capture).toMatchObject({ ok: false });
      const reservations = Object.values(new RunState(t.run).state().manifest.reservations as Record<string, Record<string, unknown>>);
      expect(reservations[0]).toMatchObject({ status: "settled", exitStatus: 1, actual: 100 });
    } finally {
      await t.cleanup();
    }
  });

  it("settles and closes safely when the browser fails, retaining the primary error", async () => {
    const t = await tempRun();
    try {
      const result = await invoke(["capture", "https://example.com/app", "--run", t.run], {
        withBrowser: (async () => { throw new Error("boom"); }) as typeof import("../src/browser/runtime.ts").withBrowser,
      });
      expect(result.code).toBe(1);
      expect(result.out).toBe("");
      expect(JSON.parse(result.err)).toMatchObject({ ok: false, error: { message: "boom" } });
      const state = new RunState(t.run).state();
      const reservations = Object.values(state.manifest.reservations as Record<string, Record<string, unknown>>);
      expect(reservations).toHaveLength(1);
      expect(reservations[0]).toMatchObject({ status: "settled", exitStatus: 1, actual: 100 });
      const browsers = Object.values(state.manifest.browserSessions as Record<string, Record<string, unknown>>);
      expect(browsers).toHaveLength(1);
      expect(browsers[0]).toMatchObject({ status: "closed", reason: "failed" });
    } finally {
      await t.cleanup();
    }
  });

  it("rejects captures outside the allowed run origins", async () => {
    const t = await tempRun();
    try {
      const result = await invoke(["capture", "https://other.example/app", "--run", t.run], {
        withBrowser: (async (_options, fn) => fn({ context: {}, page: {} } as never)) as typeof import("../src/browser/runtime.ts").withBrowser,
      });
      expect(result.code).not.toBe(0);
      expect(result.out).toBe("");
      expect(JSON.parse(result.err).error.message).toContain("not allowed");
    } finally {
      await t.cleanup();
    }
  });

  it("confines explicit output inside the run directory", async () => {
    const t = await tempRun();
    try {
      const escaped = await invoke(["capture", "https://example.com/app", "--run", t.run, "--output", "../evil.json"], {
        withBrowser: (async (_options, fn) => fn({ context: {}, page: {} } as never)) as typeof import("../src/browser/runtime.ts").withBrowser,
      });
      expect(escaped.code).toBe(64);
      expect(JSON.parse(escaped.err).error.message).toContain("inside the run directory");

      const explicit = await invoke(["capture", "https://example.com/app", "--run", t.run, "--output", "cap.json"], {
        withBrowser: (async (_options, fn) => fn({ context: {}, page: {} } as never)) as typeof import("../src/browser/runtime.ts").withBrowser,
        capturePage: (async () => fakeCapture()) as typeof import("../src/browser/capture.ts").capturePage,
      });
      expect(explicit.code).toBe(0);
      expect(JSON.parse(explicit.out).output).toBe(path.join(t.run, "cap.json"));
    } finally {
      await t.cleanup();
    }
  });

  it("validates capture bounds and browser choice", async () => {
    const t = await tempRun();
    try {
      for (const args of [
        ["--max-requests", "0"],
        ["--max-requests", "101"],
        ["--timeout-seconds", "0"],
        ["--timeout-seconds", "61"],
        ["--browser", "firefox"],
        ["--actor", "bot"],
      ]) {
        const result = await invoke(["capture", "https://example.com/app", "--run", t.run, ...args]);
        expect(result.code).toBe(64);
        expect(result.out).toBe("");
      }
    } finally {
      await t.cleanup();
    }
  });
});

describe("target authentication", () => {
  it("imports native cookies through the deterministic namespace", async () => {
    const t = await tempRun();
    try {
      new RunState(t.run).addOrigin("https://api.example.com", "allowed", "test");
      const nativeCalls: unknown[] = [];
      const result = await invoke(["auth", "target", "login", "--run", t.run, "--from", "chrome"], {
        importNativeAuth: async (options) => { nativeCalls.push(options); return { cookies: 2, origins: 1, warnings: [] }; },
      });
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({ run: t.run, origin: "https://example.com:443", method: "native", source: "chrome", cookies: 2 });
      expect(nativeCalls[0]).toMatchObject({
        adapter: "target-https-example.com-443",
        profile: "default",
        allowedDomains: ["example.com"],
        source: "chrome",
      });
    } finally {
      await t.cleanup();
    }
  });

  it("opens headed login on the run target origin", async () => {
    const t = await tempRun();
    try {
      const headedCalls: unknown[] = [];
      const result = await invoke(["auth", "target", "login", "--run", t.run], {
        headedLogin: async (options) => { headedCalls.push(options); return "/profile"; },
      });
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({ method: "headed", path: "/profile" });
      expect(headedCalls[0]).toMatchObject({
        adapter: "target-https-example.com-443",
        profile: "default",
        loginUrl: "https://example.com/app",
        allowedDomains: ["example.com"],
      });
    } finally {
      await t.cleanup();
    }
  });

  it("reports and clears target state through the same namespace", async () => {
    const t = await tempRun();
    try {
      const status = await invoke(["auth", "target", "status", "--run", t.run], {
        listProfiles: (async () => [{ profile: "default", path: "/p", hasState: true, stateUpdatedAt: null }]) as unknown as typeof import("../src/browser/runtime.ts").listProfiles,
      });
      expect(status.code).toBe(0);
      expect(JSON.parse(status.out)).toMatchObject({ origin: "https://example.com:443", profile: "default" });
      expect(JSON.parse(status.out).state).toMatchObject({ profile: "default", hasState: true });

      const cleared = await invoke(["auth", "target", "clear", "--run", t.run], {
        clearAuthState: async () => true,
      });
      expect(cleared.code).toBe(0);
      expect(JSON.parse(cleared.out)).toMatchObject({ origin: "https://example.com:443", cleared: true });
    } finally {
      await t.cleanup();
    }
  });

  it("rejects traversal before adapter or target clear can remove state", async () => {
    const adapter = await invoke(["auth", "clear", "demo", "--profile", "../victim"]);
    expect(adapter.code).toBe(64);
    expect(JSON.parse(adapter.err).error.message).toContain("profile");
    const t = await tempRun();
    try {
      const target = await invoke(["auth", "target", "clear", "--run", t.run, "--profile", "../victim"]);
      expect(target.code).toBe(64);
      expect(JSON.parse(target.err).error.message).toContain("profile");
    } finally {
      await t.cleanup();
    }
  });
});

describe("deleted subprocess browser path", () => {
  it("rejects the removed browser-script run command", async () => {
    const t = await tempRun();
    try {
      const result = await invoke(["run", "browser-script", "--run", t.run]);
      expect(result.code).not.toBe(0);
    } finally {
      await t.cleanup();
    }
  });

  it("rejects the old adapter-bound capture form", async () => {
    const t = await tempRun();
    try {
      const result = await invoke(["capture", "demo", "https://example.com/app"]);
      expect(result.code).not.toBe(0);
      expect(result.out).toBe("");
    } finally {
      await t.cleanup();
    }
  });
});
