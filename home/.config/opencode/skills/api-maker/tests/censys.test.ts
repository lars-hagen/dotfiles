import { describe, expect, it } from "bun:test";
import {
  censysAdapter,
  hydrateCensysResponse,
  normalizeCensysCredits,
  normalizeCensysHit,
  normalizeCensysSearch,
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

  it("requires a finite numeric credit balance and hides unrelated fields", () => {
    const output = normalizeCensysCredits({
      creditBalance: {
        balance: { value: 100 },
        initialBalance: { value: 200 },
        aggregations: { dailyAverage: 2, totalCount: 10 },
      },
      token: "secret",
    });
    expect(output).toEqual({ balance: 100, initialBalance: 200, nextExpiresAt: null, dailyAverage: 2, totalConsumed: 10 });
    for (const value of [null, "100", undefined, Number.NaN]) {
      expect(() => normalizeCensysCredits({ creditBalance: { balance: { value } } })).toThrow(/balance\.value/);
    }
    expect(JSON.stringify(output)).not.toContain("secret");
  });
});

describe("censys adapter definition", () => {
  it("declares complete read-only browser actions", () => {
    expect(validateAdapter(censysAdapter)).toEqual([]);
    expect(censysAdapter.auth?.browserOrigins).toEqual(["https://platform.censys.io"]);
    for (const name of ["search", "credits"]) {
      const action = censysAdapter.actions[name];
      expect(action?.risk).toBe("read");
      expect(action?.browser).toBe("required");
      expect(action?.examples?.length).toBeGreaterThan(0);
      expect(typeof action?.run).toBe("function");
    }
    expect(censysAdapter.actions.search?.args?.query?.required).toBe(true);
  });
});
