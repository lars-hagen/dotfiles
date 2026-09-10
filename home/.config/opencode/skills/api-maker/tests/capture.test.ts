import { describe, expect, it } from "bun:test";
import { capturePage, type CapturePageLike } from "../src/browser/capture.ts";

function fakeRoute(url: string, rtype = "document") {
  return {
    request: {
      url: () => url,
      method: () => "GET",
      resourceType: () => rtype,
      headerValue: async () => null,
    },
    abort: async () => undefined,
    continue: async () => undefined,
  };
}

function fakeChain(urls: string[]) {
  let node: { url(): string; redirectedFrom(): unknown } | null = null;
  for (const url of urls) {
    const prev = node;
    const current: { url(): string; redirectedFrom(): unknown } = {
      url: () => url,
      redirectedFrom: () => prev,
    };
    node = current;
  }
  return node;
}

function mockPage(opts: {
  snapshot: Record<string, unknown>;
  status?: number;
  headers?: Record<string, string>;
  chain?: string[];
  events?: string[];
  failGoto?: unknown;
}): CapturePageLike {
  const events = opts.events ?? [];
  const context = {
    route: async (_pattern: string, handler: (route: never) => Promise<void>) => {
      events.push("route");
      await handler(fakeRoute("https://example.com/ok", "xhr") as never);
      await handler(fakeRoute("https://evil.com/x") as never);
    },
  };
  return {
    context: () => context,
    goto: async (url: string) => {
      events.push(`goto:${url}`);
      if (opts.failGoto) throw opts.failGoto;
      const chain = fakeChain(opts.chain ?? ["https://example.com/start", "https://example.com/app"]);
      return {
        status: () => opts.status ?? 200,
        allHeaders: async () => opts.headers ?? { "content-type": "text/html" },
        request: () => chain as never,
      };
    },
    evaluate: async () => opts.snapshot as never,
    url: () => "https://example.com/app",
    waitForTimeout: async (ms: number) => void events.push(`settle:${ms}`),
  };
}

const SNAPSHOT = {
  url: "https://example.com/app",
  title: "Demo",
  html: "<html><body>hi</body></html>",
  inlineScripts: ["const a = 1; //# sourceMappingURL=app.js.map"],
  scripts: ["https://example.com/app.js"],
  links: [{ rel: "stylesheet", href: "https://example.com/app.css" }],
  forms: [{ action: "https://example.com/login", method: "post" }],
  hydrationKeys: ["__NEXT_DATA__", "other"],
  sourceMapDeclarations: ["app.js.map"],
};

describe("capturePage", () => {
  it("installs guard before navigation and captures bounded evidence", async () => {
    const events: string[] = [];
    const page = mockPage({ snapshot: SNAPSHOT, events });
    const result = await capturePage(page, {
      url: "https://example.com/app",
      hosts: ["example.com"],
      settleMs: 5,
    });
    expect(events[0]).toBe("route");
    expect(events[1]).toBe("goto:https://example.com/app");
    expect(events).toContain("settle:5");
    expect(result.ok).toBe(true);
    expect(result.stage).toBe("complete");
    expect(result.event).toBe("browser.page.capture");
    expect(result.status).toBe(200);
    expect(result.headers["content-type"]).toBe("text/html");
    expect(result.redirectChain).toEqual(["https://example.com/start", "https://example.com/app"]);
    expect(result.requests.map((r) => r.url)).toEqual(["https://example.com/ok"]);
    expect(result.blocked.map((b) => b.url)).toEqual(["https://evil.com/x"]);
    expect(result.allowedRequestCount).toBe(1);
    expect(result.blockedRequestCount).toBe(1);
    expect(result.html).toContain("hi");
    expect(result.inlineScripts).toHaveLength(1);
    expect(result.scripts).toEqual(["https://example.com/app.js"]);
    expect(result.links).toEqual([{ rel: "stylesheet", href: "https://example.com/app.css" }]);
    expect(result.forms).toEqual([{ action: "https://example.com/login", method: "post" }]);
    expect(result.hydrationKeys).toEqual(["__NEXT_DATA__", "other"]);
    expect(result.sourceMapDeclarations).toEqual(["app.js.map"]);
    expect(result.serviceWorkers).toEqual([]);
    expect(result.serviceWorkerPolicy).toBe("block");
    expect(result.url).toBe("https://example.com/app");
    expect(result.title).toBe("Demo");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("rejects outside-origin targets before navigation", async () => {
    const events: string[] = [];
    const page = mockPage({ snapshot: SNAPSHOT, events });
    const result = await capturePage(page, { url: "https://evil.com/x", hosts: ["example.com"] });
    expect(result.ok).toBe(false);
    expect(result.stage).toBe("guard.install");
    expect(result.error?.message).toMatch(/outside origin/i);
    expect(events).toEqual([]);
  });

  it("accepts only the selected exact origin, including its port", async () => {
    const allowed = await capturePage(mockPage({ snapshot: SNAPSHOT }), {
      url: "https://example.com:8443/app",
      origins: ["https://example.com:8443"],
    });
    expect(allowed.ok).toBe(true);

    const blocked = await capturePage(mockPage({ snapshot: SNAPSHOT }), {
      url: "https://example.com/app",
      origins: ["https://example.com:8443"],
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error?.message).toMatch(/outside origin/i);
  });

  it("reports navigation failures with deterministic stage", async () => {
    const page = mockPage({ snapshot: SNAPSHOT, failGoto: new Error("net down") });
    const result = await capturePage(page, { url: "https://example.com/app", hosts: ["example.com"] });
    expect(result.ok).toBe(false);
    expect(result.stage).toBe("page.navigate");
    expect(result.error).toMatchObject({ name: "Error", message: "net down" });
    expect(result.serviceWorkers).toEqual([]);
  });

  it("bounds html and snapshot lists", async () => {
    const page = mockPage({
      snapshot: {
        ...SNAPSHOT,
        html: "x".repeat(2_500_000),
        inlineScripts: Array.from({ length: 40 }, (_, i) => `var v${i}=${i};`),
        scripts: Array.from({ length: 600 }, (_, i) => `https://example.com/s${i}.js`),
        hydrationKeys: Array.from({ length: 80 }, (_, i) => `__NEXT_${i}__`),
        sourceMapDeclarations: Array.from({ length: 30 }, (_, i) => `s${i}.js.map`),
      },
    });
    const result = await capturePage(page, { url: "https://example.com/app", hosts: ["example.com"] });
    expect(result.ok).toBe(true);
    expect(result.html).toHaveLength(2_000_000);
    expect(result.htmlTruncated).toBe(true);
    expect(result.inlineScripts).toHaveLength(20);
    expect(result.scripts).toHaveLength(500);
    expect(result.hydrationKeys).toHaveLength(50);
    expect(result.sourceMapDeclarations).toHaveLength(20);
  });

  it("is deterministic across runs", async () => {
    const first = await capturePage(mockPage({ snapshot: SNAPSHOT }), {
      url: "https://example.com/app",
      hosts: ["example.com"],
    });
    const second = await capturePage(mockPage({ snapshot: SNAPSHOT }), {
      url: "https://example.com/app",
      hosts: ["example.com"],
    });
    const { durationMs: _a, ...a } = first;
    const { durationMs: _b, ...b } = second;
    expect(a).toEqual(b);
  });
});
