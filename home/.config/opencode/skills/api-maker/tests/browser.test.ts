import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import {
  atomicWriteState,
  containStorageState,
  decodeState,
  domainAllowed,
  expiredLoginError,
  isExpiredLoginError,
  listProfiles,
  normalUserAgent,
  originAllowed,
  sanitizeState,
  validateProfile,
  validateStorageState,
  withBrowser,
} from "../src/browser/runtime.ts";
import { allowedExactOrigins, allowedOrigins, checkNavigation, classifyRequest, installGuard, isAllowedUrl, resolveAllowed, withDeadline } from "../src/browser/guard.ts";
import { awaitManualLoginConfirmation, cookieDomainMatchesHost, headedLogin, importNativeAuth, targetAuthNamespace, toStorageCookies } from "../src/browser/auth.ts";

async function tmpHome(): Promise<{ home: string; cleanup: () => Promise<void> }> {
  const home = await mkdtemp(path.join(os.tmpdir(), "api-maker-test-"));
  return { home, cleanup: () => rm(home, { recursive: true, force: true }) };
}

describe("profile validation and traversal", () => {
  it("rejects traversal and bad names", () => {
    expect(validateProfile("")).not.toBeNull();
    expect(validateProfile("../evil")).not.toBeNull();
    expect(validateProfile("-dash")).not.toBeNull();
    expect(validateProfile("a/b")).not.toBeNull();
    expect(validateProfile("alice_1-ok")).toBeNull();
  });

  it("lists only portable directories with state flags", async () => {
    const t = await tmpHome();
    const prev = process.env.HOME;
    process.env.HOME = t.home;
    try {
      const root = path.join(t.home, ".config", "api-maker", "profiles", "demo");
      await mkdir(path.join(root, "alice"), { recursive: true });
      await mkdir(path.join(root, "..evil"), { recursive: true });
      await writeFile(path.join(root, "alice", "auth-state.json"), '{"cookies":[],"origins":[]}');
      await writeFile(path.join(root, "stray.txt"), "x");
      const items = await listProfiles("demo");
      expect(items.map((i) => i.profile)).toEqual(["alice"]);
      expect(items[0]?.hasState).toBe(true);
      expect(typeof items[0]?.stateUpdatedAt).toBe("string");
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      await t.cleanup();
    }
  });

  it("atomic writes validate and set 0600 with 0700 dirs", async () => {
    const t = await tmpHome();
    try {
      const file = path.join(t.home, "prof", "alice", "auth-state.json");
      await atomicWriteState(file, { cookies: [], origins: [] });
      expect(stat(file).then((s) => s.mode & 0o777)).resolves.toBeDefined();
      const mode = (await stat(file)).mode & 0o777;
      expect(mode).toBe(0o600);
      expect(((await stat(path.dirname(file))).mode & 0o777)).toBe(0o700);
      expect(JSON.parse(await readFile(file, "utf-8"))).toEqual({ cookies: [], origins: [] });
    } finally {
      await t.cleanup();
    }
  });
});

describe("state filtering", () => {
  it("keeps exact and subdomain cookies, drops lookalikes", () => {
    const raw = JSON.stringify({
      cookies: [
        { name: "a", domain: "shodan.io" },
        { name: "b", domain: ".beta.shodan.io" },
        { name: "c", domain: "shodan.io.evil.com" },
        { name: "d", domain: "evilshodan.io" },
      ],
      origins: [
        { origin: "https://shodan.io", localStorage: [] },
        { origin: "https://beta.shodan.io", localStorage: [] },
        { origin: "https://shodan.io.evil.com", localStorage: [] },
      ],
    });
    const out = sanitizeState(raw, ["shodan.io"]);
    expect(out.cookies.map((c) => c.domain).sort()).toEqual([".beta.shodan.io", "shodan.io"]);
    expect(out.origins.map((o) => o.origin).sort()).toEqual([
      "https://beta.shodan.io",
      "https://shodan.io",
    ]);
    expect(domainAllowed("SHODAN.IO.", ["shodan.io"])).toBe(true);
    expect(originAllowed("https://evil.com", ["shodan.io"])).toBe(false);
  });

  it("rejects invalid state shapes", () => {
    expect(() => decodeState("not json{{{")).toThrow();
    expect(() => decodeState("[1,2]")).toThrow();
    expect(() => decodeState({ cookies: "x", origins: [] })).toThrow();
  });

  it("validates stored cookie and origin field shapes", () => {
    const ok = {
      cookies: [
        { name: "a", value: "b", domain: "example.com", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" as const },
      ],
      origins: [{ origin: "https://example.com", localStorage: [{ name: "k", value: "v" }] }],
    };
    expect(validateStorageState(ok)).toEqual(ok);
    expect(() => validateStorageState({ cookies: [{ name: "a" }], origins: [] })).toThrow(/saved session state/);
    expect(() => validateStorageState({
      cookies: [],
      origins: [{ origin: "https://example.com", localStorage: [{ name: "k" }] }],
    })).toThrow(/saved session state/);
    expect(() => validateStorageState({
      cookies: [],
      origins: [{ origin: "ftp://example.com", localStorage: [] }],
    })).toThrow(/saved session state/);
  });

  it("validates before containment and preserves parent-domain cookies", () => {
    const cookie = (name: string, domain: string) => ({
      name, value: "v", domain, path: "/", expires: -1,
      httpOnly: false, secure: true, sameSite: "Lax" as const,
    });
    const state = containStorageState({
      cookies: [cookie("parent", ".example.com"), cookie("exact", "app.example.com"), cookie("evil", "evil.com")],
      origins: [
        { origin: "https://app.example.com", localStorage: [{ name: "allowed", value: "yes" }] },
        { origin: "https://evil.com", localStorage: [{ name: "secret", value: "no" }] },
      ],
    }, ["app.example.com"]);
    expect(state.cookies.map((item) => item.name)).toEqual(["parent", "exact"]);
    expect(state.origins).toEqual([{ origin: "https://app.example.com", localStorage: [{ name: "allowed", value: "yes" }] }]);
    expect(() => containStorageState({ cookies: [{ name: "bad", domain: "evil.com" }], origins: [] }, ["app.example.com"])).toThrow(/saved session state/);
  });
});

describe("user agent normalization", () => {
  it("replaces HeadlessChrome with Chrome", () => {
    expect(normalUserAgent("Mozilla HeadlessChrome/120")).toBe("Mozilla Chrome/120");
    expect(normalUserAgent("Mozilla Chrome/120")).toBe("Mozilla Chrome/120");
  });
});

describe("cookie conversion", () => {
  it("converts complete metadata and fills defaults", () => {
    const rows = [
      { name: "s", value: "v", domain: "Example.COM", path: "/", expires: 1700000000, httpOnly: true, secure: true, sameSite: "Strict" },
      { name: "t", value: "w", host: "sub.example.com" },
      { name: "", value: "x", domain: "example.com" },
      { name: "u", value: "y" },
      "nope",
    ];
    const out = toStorageCookies(rows);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ name: "s", domain: "Example.COM", sameSite: "Strict", httpOnly: true });
    expect(out[1]).toMatchObject({ name: "t", domain: "sub.example.com", path: "/", expires: -1, sameSite: "Lax" });
  });

  it("native import filters to allowlist and writes state", async () => {
    const t = await tmpHome();
    const prev = process.env.HOME;
    process.env.HOME = t.home;
    try {
      const res = await importNativeAuth(
        { adapter: "demo", profile: "alice", allowedDomains: ["app.example.com"], source: "brave" },
        {
          getCookies: async (args) => {
            expect((args.browsers as string[])).toEqual(["chrome"]);
            expect(args.chromiumBrowser).toBe("brave");
            expect(String(args.url)).toBe("https://app.example.com/");
            return {
              cookies: [
                { name: "parent", value: "1", domain: ".example.com", path: "/" },
                { name: "exact", value: "2", domain: "app.example.com", path: "/" },
                { name: "child", value: "3", domain: "child.app.example.com", path: "/" },
                { name: "evil", value: "2", domain: "example.com.evil.com", path: "/" },
              ],
              warnings: ["w1"],
            };
          },
        },
      );
      expect(res.cookies).toBe(2);
      expect(res.warnings).toEqual(["w1"]);
      const saved = JSON.parse(
        await readFile(path.join(t.home, ".config", "api-maker", "profiles", "demo", "alice", "auth-state.json"), "utf-8"),
      );
      expect(saved.cookies.map((c: { name: string }) => c.name)).toEqual(["parent", "exact"]);
      expect(JSON.stringify(saved)).not.toContain("evil.com");
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      await t.cleanup();
    }
  });

  it("matches native cookie domains from the selected host toward parent domains only", () => {
    expect(cookieDomainMatchesHost("app.example.com", ".example.com")).toBe(true);
    expect(cookieDomainMatchesHost("app.example.com", "app.example.com")).toBe(true);
    expect(cookieDomainMatchesHost("app.example.com", "child.app.example.com")).toBe(false);
    expect(cookieDomainMatchesHost("app.example.com", "example.com.evil.com")).toBe(false);
  });

  it("native import maps edge source and explicit profile", async () => {
    const t = await tmpHome();
    const prev = process.env.HOME;
    process.env.HOME = t.home;
    try {
      await importNativeAuth(
        { adapter: "demo", profile: "bob", allowedDomains: ["example.com"], source: "edge", sourceProfile: "/tmp/EdgeProf" },
        {
          getCookies: async (args) => {
            expect(args.browsers).toEqual(["edge"]);
            expect(args.edgeProfile).toBe("/tmp/EdgeProf");
            return { cookies: [], warnings: [] };
          },
        },
      );
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      await t.cleanup();
    }
  });

  it("rejects unsupported native browser sources", async () => {
    await expect(
      importNativeAuth({ adapter: "demo", profile: "alice", allowedDomains: ["example.com"], source: "firefox" }),
    ).rejects.toThrow(/unsupported native browser/);
    await expect(
      importNativeAuth({ adapter: "demo", profile: "alice", allowedDomains: ["example.com"], source: "safari" }),
    ).rejects.toThrow(/unsupported native browser/);
  });
});

describe("exact-origin guard", () => {
  it("allows only exact origins", () => {
    const allowed = allowedOrigins(["example.com"]);
    expect(isAllowedUrl("https://example.com/a", allowed)).toBe(true);
    expect(isAllowedUrl("https://example.com.evil.com/a", allowed)).toBe(false);
    expect(isAllowedUrl("https://evil.com/", allowed)).toBe(false);
    expect(isAllowedUrl("file:///etc/passwd", allowed)).toBe(false);
    expect(() => checkNavigation("https://evil.com/", ["example.com"])).toThrow();
  });

  it("routes block outside origins, schemes, sockets, and caps", async () => {
    const seen: string[] = [];
    const target = {
      async route(_p: string, h: (r: never) => void | Promise<void>) {
        const mk = (url: string, rtype = "document") => ({
          request: () => ({
            url: () => url,
            method: () => "GET",
            resourceType: () => rtype,
            headerValue: async () => null,
          }),
          abort: async () => void seen.push(`abort:${url}`),
          continue: async () => void seen.push(`allow:${url}`),
        });
        await h(mk("https://example.com/ok") as never);
        await h(mk("https://evil.com/x") as never);
        await h(mk("ws://example.com/s") as never);
        await h(mk("https://example.com/stream", "eventsource") as never);
      },
    };
    const guard = await installGuard(target, { hosts: ["example.com"], maxRequests: 10 });
    expect(guard.stats).toEqual({ allowed: 1, blocked: 3 });
    expect(seen).toEqual([
      "allow:https://example.com/ok",
      "abort:https://evil.com/x",
      "abort:ws://example.com/s",
      "abort:https://example.com/stream",
    ]);
    expect(guard.evidence).toHaveLength(4);
    expect(guard.evidence.every((e) => e.url.length <= 500)).toBe(true);
    await guard.cleanup();
  });

  it("enforces request caps and counts only target requests", async () => {
    const continued: string[] = [];
    const target = {
      async route(_p: string, h: (r: never) => void | Promise<void>) {
        for (let i = 0; i < 5; i++) {
          const route = {
            request: {
              url: () => `https://example.com/${i}`,
              method: () => "GET",
              resourceType: () => "xhr",
              headerValue: async () => null,
            },
            abort: async () => undefined,
            continue: async () => void continued.push(String(i)),
          };
          await h(route as never);
        }
      },
    };
    const guard = await installGuard(target, { hosts: ["example.com"], maxRequests: 2 });
    expect(guard.stats).toEqual({ allowed: 2, blocked: 3 });
    expect(continued).toEqual(["0", "1"]);
    await guard.cleanup();
  });

  it("classifies unsupported schemes directly", async () => {
    const verdict = await classifyRequest(
      {
        url: () => "data:text/plain,hi",
        method: () => "GET",
        resourceType: () => "document",
        headerValue: async () => null,
      },
      { hosts: ["example.com"] },
      allowedOrigins(["example.com"]),
    );
    expect(verdict.decision).toBe("block");
  });

  it("websocket allowance still enforces exact origin", async () => {
    const allowed = allowedOrigins(["example.com"]);
    const mk = (url: string) => ({
      url: () => url,
      method: () => "GET",
      resourceType: () => "websocket",
      headerValue: async () => null,
    });
    const opts = { hosts: ["example.com"], allowWebSocket: true };
    expect((await classifyRequest(mk("wss://example.com/socket"), opts, allowed)).decision).toBe("allow");
    expect((await classifyRequest(mk("ws://example.com/socket"), opts, allowed)).decision).toBe("allow");
    expect((await classifyRequest(mk("wss://example.com.evil.com/x"), opts, allowed)).decision).toBe("block");
    expect((await classifyRequest(mk("wss://evil.com/y"), opts, allowed)).decision).toBe("block");
    expect(
      (await classifyRequest(mk("wss://example.com/socket"), { hosts: ["example.com"] }, allowed)).decision,
    ).toBe("block");
  });

  it("routeWebSocket blocks outside-origin sockets before connection", async () => {
    const connected: string[] = [];
    const closed: string[] = [];
    let wsHandler: ((ws: never) => Promise<void>) | null = null;
    const target = {
      async route() {},
      async routeWebSocket(_p: string, h: (ws: never) => void | Promise<void>) {
        wsHandler = async (ws) => { await h(ws); };
      },
    };
    const guard = await installGuard(target, { hosts: ["example.com"], allowWebSocket: true });
    expect(wsHandler).not.toBeNull();
    const mkWs = (url: string) => ({
      url: () => url,
      close: async () => void closed.push(url),
      connectToServer: async () => void connected.push(url),
    });
    await (wsHandler as unknown as (ws: never) => Promise<void>)(mkWs("wss://example.com/socket") as never);
    await (wsHandler as unknown as (ws: never) => Promise<void>)(mkWs("wss://example.com.evil.com/x") as never);
    await (wsHandler as unknown as (ws: never) => Promise<void>)(mkWs("ws://evil.com/y") as never);
    expect(connected).toEqual(["wss://example.com/socket"]);
    expect(closed).toEqual(["wss://example.com.evil.com/x", "ws://evil.com/y"]);
    expect(guard.stats).toEqual({ allowed: 1, blocked: 2 });
    expect(guard.evidence).toHaveLength(3);
    await guard.cleanup();
  });

  it("deadline rejects slow tasks", async () => {
    await expect(withDeadline(new Promise(() => undefined), 20, "slow")).rejects.toThrow(/deadline/);
  });
});

describe("browser lifecycle", () => {
  it("contains stored state on load and persistence", async () => {
    const t = await tmpHome();
    const prev = process.env.HOME;
    process.env.HOME = t.home;
    const cookie = (name: string, domain: string) => ({
      name, value: "v", domain, path: "/", expires: -1,
      httpOnly: false, secure: true, sameSite: "Lax" as const,
    });
    try {
      const file = path.join(t.home, ".config", "api-maker", "profiles", "demo", "alice", "auth-state.json");
      await atomicWriteState(file, {
        cookies: [cookie("parent", ".example.com"), cookie("evil", "evil.com")],
        origins: [{ origin: "https://app.example.com", localStorage: [] }, { origin: "https://evil.com", localStorage: [] }],
      });
      let loaded: unknown;
      await withBrowser(
        { adapter: "demo", profile: "alice", allowedDomains: ["app.example.com"], timeoutMs: 1000 },
        async () => "done",
        { launcher: async (options) => {
          loaded = options.storageState;
          return {
            context: { storageState: async () => ({
              cookies: [cookie("exact", "app.example.com"), cookie("other", "other.net")],
              origins: [{ origin: "https://app.example.com", localStorage: [{ name: "k", value: "v" }] }, { origin: "https://other.net", localStorage: [] }],
            }) } as never,
            page: {} as never,
            close: async () => undefined,
          };
        } },
      );
      expect(loaded).toMatchObject({ cookies: [{ name: "parent" }], origins: [{ origin: "https://app.example.com" }] });
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
        cookies: [cookie("exact", "app.example.com")],
        origins: [{ origin: "https://app.example.com", localStorage: [{ name: "k", value: "v" }] }],
      });
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      await t.cleanup();
    }
  });

  it("persists state after success and closes on abort", async () => {
    const t = await tmpHome();
    const prev = process.env.HOME;
    process.env.HOME = t.home;
    try {
      let closed = 0;
      const out = await withBrowser(
        { adapter: "demo", profile: "alice", timeoutMs: 1000 },
        async () => "done",
        {
          launcher: async () => ({
            context: {
              storageState: async () => ({ cookies: [], origins: [] }),
            } as never,
            page: {} as never,
            close: async () => void (closed += 1),
          }),
        },
      );
      expect(out).toBe("done");
      expect(closed).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      await t.cleanup();
    }
  });

  it("maps expired logins to a clear error", () => {
    expect(isExpiredLoginError(expiredLoginError("x"))).toBe(true);
    expect(isExpiredLoginError(new Error("session expired, login required"))).toBe(true);
    expect(isExpiredLoginError(new Error("random failure"))).toBe(false);
  });

  it("rejects invalid profile without launching", async () => {
    let launched = false;
    await expect(
      withBrowser({ adapter: "demo", profile: "../x" }, async () => 1, {
        launcher: async () => {
          launched = true;
          throw new Error("unreachable");
        },
      }),
    ).rejects.toThrow(/Invalid profile/);
    expect(launched).toBe(false);
  });

  it("aborted signal skips launch work", async () => {
    const t = await tmpHome();
    const prev = process.env.HOME;
    process.env.HOME = t.home;
    try {
      const ctl = new AbortController();
      ctl.abort(new Error("stop"));
      await expect(
        withBrowser({ adapter: "demo", profile: "alice", signal: ctl.signal }, async () => 1, {
          launcher: async () => {
            throw new Error("should not launch");
          },
        }),
      ).rejects.toThrow(/stop/);
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      await t.cleanup();
    }
  });

  it("live signal does not close early; abort closes the handle", async () => {
    const t = await tmpHome();
    const prev = process.env.HOME;
    process.env.HOME = t.home;
    try {
      const ctl = new AbortController();
      let closes = 0;
      let during = -1;
      const out = await withBrowser(
        { adapter: "demo", profile: "live", timeoutMs: 2000, signal: ctl.signal },
        async () => {
          during = closes;
          await new Promise((r) => setTimeout(r, 30));
          return "ok";
        },
        {
          launcher: async () => ({
            context: {
              storageState: async () => ({ cookies: [], origins: [] }),
            } as never,
            page: {} as never,
            close: async () => void (closes += 1),
          }),
        },
      );
      expect(out).toBe("ok");
      expect(during).toBe(0);
      expect(closes).toBe(1);

      const ctl2 = new AbortController();
      let closes2 = 0;
      await expect(
        withBrowser(
          { adapter: "demo", profile: "live", timeoutMs: 2000, signal: ctl2.signal },
          async () => {
            ctl2.abort(new Error("stop-now"));
            await new Promise((r) => setTimeout(r, 10));
            return 1;
          },
          {
            launcher: async () => ({
              context: {
                storageState: async () => ({ cookies: [], origins: [] }),
              } as never,
              page: {} as never,
              close: async () => void (closes2 += 1),
            }),
          },
        ),
      ).rejects.toThrow(/stop-now/);
      expect(closes2).toBeGreaterThanOrEqual(1);
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      await t.cleanup();
    }
  });

  it("rejects unsupported browser names without launching", async () => {
    let launched = false;
    await expect(
      withBrowser({ adapter: "demo", profile: "alice", browser: "firefox" as never }, async () => 1, {
        launcher: async () => {
          launched = true;
          throw new Error("unreachable");
        },
      }),
    ).rejects.toThrow(/unsupported browser/);
    expect(launched).toBe(false);
  });

  it("fails closed on malformed stored state", async () => {
    const t = await tmpHome();
    const prev = process.env.HOME;
    process.env.HOME = t.home;
    try {
      const dir = path.join(t.home, ".config", "api-maker", "profiles", "demo", "alice");
      await mkdir(dir, { recursive: true });
      await writeFile(dir + "/auth-state.json", JSON.stringify({ cookies: [{ name: "a" }], origins: [] }));
      let launched = false;
      await expect(
        withBrowser({ adapter: "demo", profile: "alice" }, async () => 1, {
          launcher: async () => {
            launched = true;
            throw new Error("unreachable");
          },
        }),
      ).rejects.toThrow(/saved session state/);
      expect(launched).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      await t.cleanup();
    }
  });
});

describe("target auth namespace", () => {
  it("derives a deterministic adapter namespace from the origin slug", () => {
    expect(targetAuthNamespace("https-example.com-443", "default")).toEqual({
      adapter: "target-https-example.com-443",
      profile: "default",
    });
    expect(targetAuthNamespace("http-example.com-8080", "work")).toEqual({
      adapter: "target-http-example.com-8080",
      profile: "work",
    });
  });

  it("rejects unsafe slugs and profiles", () => {
    for (const slug of ["", ".", "..", "a/b", "a\\b"]) {
      expect(() => targetAuthNamespace(slug, "default")).toThrow();
    }
    expect(() => targetAuthNamespace("https-example.com-443", "../evil")).toThrow();
    expect(() => targetAuthNamespace("https-example.com-443", "")).toThrow();
  });
});

describe("exact-origin allowlist", () => {
  it("pins scheme, host, and custom ports", () => {
    const allowed = resolveAllowed({ origins: ["http://example.com:8080"] });
    expect(isAllowedUrl("http://example.com:8080/app", allowed)).toBe(true);
    expect(isAllowedUrl("http://example.com:9090/app", allowed)).toBe(false);
    expect(isAllowedUrl("https://example.com:8080/app", allowed)).toBe(false);
    expect(isAllowedUrl("http://example.com:8080.evil.com/", allowed)).toBe(false);
    expect(isAllowedUrl("http://evil.com:8080/", allowed)).toBe(false);
  });

  it("accepts full origins inside hosts entries", () => {
    const allowed = allowedOrigins(["http://example.com:8080"]);
    expect(isAllowedUrl("http://example.com:8080/a", allowed)).toBe(true);
    expect(isAllowedUrl("http://example.com:9090/a", allowed)).toBe(false);
    expect(allowedExactOrigins(["ftp://example.com/x"]).size).toBe(0);
  });

  it("checkNavigation enforces the selected exact origin", () => {
    expect(() => checkNavigation("http://example.com:8080/a", ["http://example.com:8080"])).not.toThrow();
    expect(() => checkNavigation("http://example.com:8080/a", [], ["http://example.com:8080"])).not.toThrow();
    expect(() => checkNavigation("http://example.com:9090/a", ["http://example.com:8080"])).toThrow();
    expect(() => checkNavigation("https://example.com:8080/a", ["http://example.com:8080"])).toThrow();
    expect(() => checkNavigation("http://example.com:8080.evil.com/", ["http://example.com:8080"])).toThrow();
    expect(() => checkNavigation("http://example.com:8080/a", [], ["https://example.com:8080"])).toThrow();
  });

  it("combines adapter hosts with explicit origins", () => {
    const allowed = resolveAllowed({ hosts: ["example.com"], origins: ["http://example.com:8080"] });
    expect(isAllowedUrl("https://example.com/a", allowed)).toBe(true);
    expect(isAllowedUrl("http://example.com:8080/a", allowed)).toBe(true);
    expect(isAllowedUrl("http://example.com:9090/a", allowed)).toBe(false);
  });
});

describe("headed login confirmation", () => {
  it("fails fast in non-TTY mode with a native-import hint", async () => {
    await expect(awaitManualLoginConfirmation({}, { isTTY: false })).rejects.toThrow(/--from chrome\|brave\|edge/);
  });

  it("writes the prompt to stderr only and waits for Enter", async () => {
    const written: string[] = [];
    let waited = 0;
    await awaitManualLoginConfirmation({}, {
      isTTY: true,
      stderrWrite: (text: string) => void written.push(text),
      waitForEnter: async () => void (waited += 1),
    });
    expect(waited).toBe(1);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("press Enter");
  });

  it("headed login without a callback uses manual confirmation and returns the profile dir", async () => {
    const t = await tmpHome();
    const prev = process.env.HOME;
    process.env.HOME = t.home;
    const stderr: string[] = [];
    try {
      const launched: unknown[] = [];
      const dir = await headedLogin(
        { adapter: "target-https-example.com-443", profile: "default", loginUrl: "https://example.com/", allowedDomains: ["example.com"] },
        {
          launch: async (opts) => {
            launched.push(opts.loginUrl);
            await awaitManualLoginConfirmation({}, opts.manualConfirm);
          },
          manualConfirm: {
            isTTY: true,
            stderrWrite: (text: string) => void stderr.push(text),
            waitForEnter: async () => undefined,
          },
        },
      );
      expect(launched).toEqual(["https://example.com/"]);
      expect(stderr).toHaveLength(1);
      expect(dir).toBe(
        path.join(t.home, ".config", "api-maker", "profiles", "target-https-example.com-443", "default"),
      );
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      await t.cleanup();
    }
  });

  it("headed login without a callback fails in non-TTY mode", async () => {
    const t = await tmpHome();
    const prev = process.env.HOME;
    process.env.HOME = t.home;
    try {
      let launched = false;
      await expect(
        headedLogin(
          { adapter: "demo", profile: "alice", loginUrl: "https://example.com/login", allowedDomains: ["example.com"] },
          {
            launch: async (opts) => {
              launched = true;
              await awaitManualLoginConfirmation({}, opts.manualConfirm);
            },
            manualConfirm: { isTTY: false },
          },
        ),
      ).rejects.toThrow(/--from/);
      expect(launched).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      await t.cleanup();
    }
  });

  it("headed login forwards the authentication callback when one exists", async () => {
    const t = await tmpHome();
    const prev = process.env.HOME;
    process.env.HOME = t.home;
    try {
      const seen: unknown[] = [];
      await headedLogin(
        { adapter: "demo", profile: "alice", loginUrl: "https://example.com/login", allowedDomains: ["example.com"], browser: "brave", isAuthenticated: async () => true },
        {
          launch: async (opts) => {
            seen.push([typeof opts.isAuthenticated, opts.browser]);
          },
        },
      );
      expect(seen).toEqual([["function", "brave"]]);
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      await t.cleanup();
    }
  });

  it("sanitizes state returned by headed login before saving", async () => {
    const t = await tmpHome();
    const prev = process.env.HOME;
    process.env.HOME = t.home;
    try {
      const cookie = (name: string, domain: string) => ({
        name, value: "v", domain, path: "/", expires: -1,
        httpOnly: false, secure: true, sameSite: "Lax" as const,
      });
      await headedLogin(
        { adapter: "demo", profile: "alice", loginUrl: "https://app.example.com/login", allowedDomains: ["app.example.com"], isAuthenticated: async () => true },
        { launch: async () => ({
          cookies: [cookie("parent", ".example.com"), cookie("evil", "evil.com")],
          origins: [{ origin: "https://app.example.com", localStorage: [] }, { origin: "https://evil.com", localStorage: [] }],
        }) },
      );
      const saved = JSON.parse(await readFile(path.join(
        t.home, ".config", "api-maker", "profiles", "demo", "alice", "auth-state.json",
      ), "utf8"));
      expect(saved.cookies.map((item: { name: string }) => item.name)).toEqual(["parent"]);
      expect(saved.origins.map((item: { origin: string }) => item.origin)).toEqual(["https://app.example.com"]);
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      await t.cleanup();
    }
  });
});
