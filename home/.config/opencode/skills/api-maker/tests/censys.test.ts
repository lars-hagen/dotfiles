import { describe, expect, it } from "bun:test";
import {
  censysAdapter,
  hydrateCensysResponse,
  isCensysAuthenticated,
  isCensysChallenge,
  isTransientCensysBrowserError,
  normalizeCensysCredits,
  normalizeCensysHit,
  normalizeCensysSearch,
  selectCensysWorkPage,
  waitForCensysReady,
} from "../src/adapters/censys.ts";
import { validateAdapter } from "../src/adapters/registry.ts";

function flattenedSearch(hits: unknown[] = [], total = hits.length): unknown[] {
  return [
    { _1: 2 },
    "routes/api.search",
    { _3: 4 },
    "data",
    { _5: 6 },
    "results",
    { _7: 8, _9: 10, _11: 12, _13: 14 },
    "total_hits",
    total,
    "hits",
    hits,
    "errors",
    [],
    "query_datasets",
    [],
  ];
}

describe("censys browser transport errors", () => {
  it("recognizes only observed transient browser failures", () => {
    expect(isTransientCensysBrowserError(new Error("evaluate: TypeError: Failed to fetch"))).toBe(true);
    expect(isTransientCensysBrowserError(new Error("evaluate: Execution context was destroyed, most likely because of a navigation"))).toBe(true);
    expect(isTransientCensysBrowserError(new Error("Censys returned HTTP 403"))).toBe(false);
  });
});

describe("censys work page selection", () => {
  it("prefers an authenticated search tab over restored challenge tabs", async () => {
    const challenge = { url: () => "https://platform.censys.io/search", title: async () => "Just a moment..." };
    const healthy = { url: () => "https://platform.censys.io/search?_cb=123", title: async () => "Censys Search Results" };
    const blank = { url: () => "about:blank", title: async () => "" };
    expect(await selectCensysWorkPage([healthy, blank, challenge])).toBe(healthy);
  });

  it("falls back to a challenge tab when no healthy search tab exists", async () => {
    const challenge = { url: () => "https://platform.censys.io/search", title: async () => "Just a moment..." };
    expect(await selectCensysWorkPage([challenge])).toBe(challenge);
  });
});

describe("censys flattened response hydration", () => {
  it("hydrates strict Remix key and value references", () => {
    const hydrated = hydrateCensysResponse(flattenedSearch());
    expect((hydrated["routes/api.search"] as any).data.results.total_hits).toBe(0);
    expect(normalizeCensysSearch(flattenedSearch())).toMatchObject({ totalHits: 0, hits: [], errors: [] });
  });

  it("fails closed on bad keys, references, cycles, and search schemas", () => {
    expect(() => hydrateCensysResponse([{ bad: 1 }, "x"])).toThrow(/reference key/);
    expect(() => hydrateCensysResponse([{ _1: 99 }, "x"])).toThrow(/out-of-range/);
    expect(() => hydrateCensysResponse([{ _1: 0 }, "x"])).toThrow(/cyclic/);
    expect(() => normalizeCensysSearch([{}])).toThrow(/search route/);
  });
});

describe("censys normalization", () => {
  it("normalizes web, host, and certificate hits", () => {
    expect(normalizeCensysHit({ web: { web: { hostname: "example.com", port: 443, endpoints: [{ path: "/" }] } } })).toMatchObject({
      assetType: "web",
      hostname: "example.com",
      paths: ["/"],
    });
    expect(normalizeCensysHit({ host: { host: { ip: "203.0.113.1", dns: { names: ["a.example"] }, services: [] } } })).toMatchObject({
      assetType: "host",
      ip: "203.0.113.1",
      names: ["a.example"],
    });
    expect(normalizeCensysHit({ certificate: { certificate: { fingerprint_sha256: "abc", names: ["example.com"] } } })).toMatchObject({
      assetType: "certificate",
      fingerprint: "abc",
    });
    expect(() => normalizeCensysHit({ unknown: {} })).toThrow(/unsupported result asset type/);
  });

  it("accepts numeric and serialized-bigint credit balances and hides unrelated fields", () => {
    const output = normalizeCensysCredits({
      creditBalance: {
        balance: { value: 100 },
        initialBalance: { value: 200 },
        aggregations: { dailyAverage: 2, totalCount: 10 },
      },
      token: "secret",
    });
    expect(output).toEqual({ balance: 100, initialBalance: 200, nextExpiresAt: null, dailyAverage: 2, totalConsumed: 10 });
    expect(normalizeCensysCredits({
      creditBalance: { balance: { value: "100" }, initialBalance: { value: "200" } },
      aggregations: { dailyAverage: 2, totalCount: 10 },
    })).toEqual({ balance: 100, initialBalance: 200, nextExpiresAt: null, dailyAverage: 2, totalConsumed: 10 });
    for (const value of [null, "1.5", "9007199254740992", undefined, Number.NaN]) {
      expect(() => normalizeCensysCredits({ creditBalance: { balance: { value } } })).toThrow(/balance\.value/);
    }
    expect(JSON.stringify(output)).not.toContain("secret");
  });
});

describe("censys adapter definition", () => {
  it("declares complete read-only browser actions", () => {
    expect(validateAdapter(censysAdapter)).toEqual([]);
    expect(censysAdapter.auth?.domains).toEqual(["censys.io", "challenges.cloudflare.com"]);
    for (const name of ["search", "credits"]) {
      const action = censysAdapter.actions[name];
      expect(action?.risk).toBe("read");
      expect(action?.browser).toBe("required");
      expect(action?.allowServiceWorkers).toBe(true);
      expect(action?.maxRequests).toBe(500);
      expect(action?.examples?.length).toBeGreaterThan(0);
      expect(typeof action?.run).toBe("function");
    }
    expect(censysAdapter.actions.search?.args?.query?.required).toBe(true);
  });
});

describe("censys challenge and hydration readiness", () => {
  function mockPage(frames: Array<{ title: string; body: string }>): never {
    let index = 0;
    const current = (): { title: string; body: string } => frames[Math.min(index, frames.length - 1)]!;
    return {
      title: async () => current().title,
      locator: (_selector: string) => ({
        innerText: async () => {
          const body = current().body;
          if (index < frames.length - 1) index += 1;
          return body;
        },
      }),
      isClosed: () => false,
    } as never;
  }

  it("detects challenge titles and verification copy", () => {
    expect(isCensysChallenge("Just a moment...", "")).toBe(true);
    expect(isCensysChallenge("Censys", "Performing security verification")).toBe(true);
    expect(isCensysChallenge("Censys Search", "Global Search Bar")).toBe(false);
  });

  it("accepts a hydrated Free Plan page before the credits fetch settles", async () => {
    const page = {
      url: () => "https://platform.censys.io/search",
      title: async () => "Censys Search Results",
      locator: () => ({ innerText: async () => "Free Plan Search Results" }),
      evaluate: async () => { throw new Error("credits fetch should not run"); },
    } as never;
    expect(await isCensysAuthenticated(page)).toBe(true);
  });

  it("waits through verification until hydration and stabilization", async () => {
    const page = mockPage([
      { title: "Just a moment...", body: "Performing security verification" },
      { title: "Censys Search", body: "Free Plan Search Results" },
    ]);
    await waitForCensysReady(page, { challengeTimeoutMs: 1000, readinessTimeoutMs: 1000, stabilizationMs: 1 });
  });

  it("throws a descriptive auth error when verification does not clear", async () => {
    const page = mockPage([{ title: "Just a moment...", body: "Performing security verification" }]);
    await expect(
      waitForCensysReady(page, { challengeTimeoutMs: 50, readinessTimeoutMs: 50, stabilizationMs: 1 }),
    ).rejects.toThrow(/verification did not clear/);
  });

  it("throws when hydration never signals readiness", async () => {
    const page = mockPage([{ title: "Censys Search", body: "loading results" }]);
    await expect(
      waitForCensysReady(page, { challengeTimeoutMs: 50, readinessTimeoutMs: 50, stabilizationMs: 1 }),
    ).rejects.toThrow(/hydrat/);
  });
});
