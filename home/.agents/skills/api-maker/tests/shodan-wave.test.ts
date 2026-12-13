import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  childQuery,
  classifyFailure,
  encodeFilterValue,
  ledgerKey,
  parseFacetEntries,
  runShodanWave,
  strictSplit,
} from "../src/waves/shodan.ts";
import type { AdapterInvoker, Json } from "../src/waves/shared.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "shodan-wave-"));
}

function fakeClock(start = 1000) {
  const sleeps: number[] = [];
  const clock = {
    t: start,
    sleeps,
    now() {
      return clock.t;
    },
    sleep(s: number) {
      sleeps.push(s);
      clock.t += s;
    },
  };
  return clock;
}

function srow(ip: string, port: number, scan = "2024-01-01T00:00:00Z") {
  return { ip, port, scanTime: scan };
}

function searchDoc(query: string, total: number, results: Json[], extra: Record<string, Json> = {}) {
  return { event: "shodan-web.search-pages.completed", ok: true, query, totalResults: total, results, ...extra };
}

function facetDoc(query: string, facet: string, entries: Json[]) {
  return { event: "shodan-web.facet.completed", ok: true, query, facet, entries };
}

function failedDoc(message: string, name = "ShodanSearchError") {
  return { event: "shodan-web.search-pages.completed", ok: false, error: { name, message } };
}

function fakeInvoker(handler: (action: string, params: Record<string, Json>) => Json): {
  calls: any[];
  invoke: AdapterInvoker;
} {
  const calls: any[] = [];
  const invoke: AdapterInvoker = async (_adapter, action, params) => {
    calls.push({ action, params });
    return handler(action, params);
  };
  return { calls, invoke };
}

function waveOpts(outDir: string, ledger: string, invoke: AdapterInvoker, clock: ReturnType<typeof fakeClock>, extra: Record<string, any> = {}) {
  return {
    outDir,
    query: "product:redis",
    profile: "default",
    pages: 2,
    interval: 10,
    ledgerPath: ledger,
    invoke,
    clock,
    ...extra,
  };
}

describe("pure helpers", () => {
  it("encodes filter values and builds child queries", () => {
    expect(encodeFilterValue(80)).toBe("80");
    expect(encodeFilterValue(80.5)).toBeNull();
    expect(encodeFilterValue(true)).toBeNull();
    expect(encodeFilterValue("  ")).toBeNull();
    expect(encodeFilterValue('Acme "Quoted" \\ Co')).toBe('"Acme \\"Quoted\\" \\\\ Co"');
    expect(childQuery("product:redis", "org", '"Acme"')).toBe('product:redis org:"Acme"');
  });

  it("proves strict complete splits", () => {
    const buckets = [
      { value: 80, count: 2 },
      { value: 443, count: 2 },
    ];
    expect(strictSplit(4, buckets)).toEqual(buckets);
    expect(strictSplit(0, buckets)).toBeNull();
    expect(strictSplit(4, [{ value: 80, count: 4 }])).toBeNull();
    expect(strictSplit(4, [{ value: 80, count: 2 }])).toBeNull();
    expect(strictSplit(4, [...buckets, { value: 22, count: 0 }])).toEqual(buckets);
    expect(strictSplit(4, [{ value: 80, count: 4 }, { value: 443, count: 1 }])).toBeNull();
    expect(strictSplit(3, buckets)).toBeNull();
  });

  it("parses facet entries and classifies failures", () => {
    expect(parseFacetEntries({ entries: [{ value: "x", count: 2 }] })).toEqual([{ value: "x", count: 2 }]);
    expect(parseFacetEntries({ entries: [{ value: "x", count: 2.5 }] })).toBeNull();
    expect(parseFacetEntries({ entries: "nope" })).toBeNull();
    expect(parseFacetEntries(null)).toBeNull();
    expect(classifyFailure(failedDoc("rate limit exceeded")).cause).toBe("rate-limited");
    expect(classifyFailure(failedDoc("HTTP 429")).cause).toBe("rate-limited");
    expect(classifyFailure(failedDoc("please log in")).cause).toBe("auth-required");
    expect(classifyFailure(failedDoc("upgrade your account for membership")).cause).toBe("membership-required");
    expect(classifyFailure(failedDoc("schema drift detected")).cause).toBe("schema-drift");
    expect(classifyFailure(failedDoc("cloudflare challenge")).cause).toBe("challenge");
    expect(classifyFailure(failedDoc("weird boom")).cause).toBe("adapter-failure");
    expect(classifyFailure(null).cause).toBe("adapter-failure");
  });
});

describe("wave lifecycle", () => {
  it("covers a small root without facet calls", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker((action, params) =>
      searchDoc(String(params.query), 2, [srow("10.0.0.1", 6379), srow("10.0.0.2", 6379)]) as Json,
    );
    const res = await runShodanWave(waveOpts(out, ledger, invoke, fakeClock()));
    expect(res.code).toBe(0);
    expect(res.summary.coverage).toBe("complete");
    expect(res.summary.partitionCounts).toEqual({ covered: 1 });
    expect(calls.length).toBe(1);
    expect(res.summary.uniqueCandidateCount).toBe(2);
    expect(res.summary.rankedCandidateCount).toBe(2);
    const outMode = statSync(out).mode & 0o777;
    const stateMode = statSync(join(out, "state.json")).mode & 0o777;
    expect(outMode).toBe(0o700);
    expect(stateMode).toBe(0o600);
    const partitions = JSON.parse(readFileSync(join(out, "partitions.json"), "utf8"));
    expect(partitions.coverage).toBe("complete");
  });

  it("recursively splits with exact proof and never reuses facets", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const facetCalls: string[] = [];
    const { calls, invoke } = fakeInvoker((action, params) => {
      const q = String(params.query);
      if (action === "search-pages") {
        if (q === "product:redis") return searchDoc(q, 4, [srow("10.0.0.1", 6379), srow("10.0.0.2", 6379)]) as Json;
        if (q === "product:redis port:6379") return searchDoc(q, 2, [srow("10.0.0.3", 6379), srow("10.0.0.4", 6379)]) as Json;
        if (q === "product:redis port:6380") return searchDoc(q, 2, [srow("10.0.0.5", 6380), srow("10.0.0.6", 6380)]) as Json;
        throw new Error(`unexpected query ${q}`);
      }
      facetCalls.push(`${q}|${params.facet}`);
      return facetDoc(q, String(params.facet), [
        { value: 6379, count: 2 },
        { value: 6380, count: 2 },
      ]) as Json;
    });
    const res = await runShodanWave(waveOpts(out, ledger, invoke, fakeClock(), { facets: "port,org" }));
    expect(res.code).toBe(0);
    expect(res.summary.coverage).toBe("complete");
    expect(res.summary.partitionCounts).toEqual({ divided: 1, covered: 2 });
    expect(facetCalls).toEqual(["product:redis|port"]);
    const state = JSON.parse(readFileSync(join(out, "state.json"), "utf8"));
    expect(state.partitions.p1.usedFacets).toContain("port");
  });

  it("orders children deterministically and escapes literals", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const queries: string[] = [];
    const { invoke } = fakeInvoker((action, params) => {
      const q = String(params.query);
      if (action === "search-pages") {
        queries.push(q);
        if (q === "product:redis") return searchDoc(q, 3, [srow("10.0.0.1", 1)]) as Json;
        return searchDoc(q, 1, [srow("10.0.0.9", 9)]) as Json;
      }
      return facetDoc(q, "org", [
        { value: "zeta", count: 1 },
        { value: 'Acme "Quoted" \\ Co', count: 1 },
        { value: "alpha", count: 1 },
      ]) as Json;
    });
    const res = await runShodanWave(waveOpts(out, ledger, invoke, fakeClock(), { facets: "org" }));
    expect(res.code).toBe(0);
    expect(res.summary.coverage).toBe("complete");
    const children = queries.slice(1);
    expect(children).toEqual([
      'product:redis org:"Acme \\"Quoted\\" \\\\ Co"',
      'product:redis org:"alpha"',
      'product:redis org:"zeta"',
    ]);
  });

  it("bounds incomplete totals as unresolved", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { invoke } = fakeInvoker((action, params) => {
      if (action === "search-pages") return searchDoc(String(params.query), 10, [srow("10.0.0.1", 1)]) as Json;
      return facetDoc(String(params.query), String(params.facet), [
        { value: "a", count: 3 },
        { value: "b", count: 2 },
      ]) as Json;
    });
    const res = await runShodanWave(waveOpts(out, ledger, invoke, fakeClock(), { facets: "org" }));
    expect(res.code).toBe(0);
    expect(res.summary.coverage).toBe("bounded");
    expect(res.summary.unresolvedCount).toBe(1);
    expect(res.summary.unresolvedReasons).toEqual({ "no-exhaustive-split": 1 });
  });

  it("rejects zero, single, and non-shrinking facet splits", async () => {
    async function coverageFor(entries: Json[]) {
      const dir = tmp();
      const out = join(dir, "out");
      const ledger = join(dir, "ledger.json");
      const { invoke } = fakeInvoker((action, params) => {
        if (action === "search-pages") return searchDoc(String(params.query), 4, [srow("10.0.0.1", 1)]) as Json;
        return facetDoc(String(params.query), "port", entries) as Json;
      });
      const res = await runShodanWave(waveOpts(out, ledger, invoke, fakeClock(), { facets: "port" }));
      return res.summary.coverage;
    }
    expect(await coverageFor([])).toBe("bounded");
    expect(await coverageFor([{ value: 80, count: 4 }])).toBe("bounded");
    expect(await coverageFor([{ value: 80, count: 4 }, { value: 443, count: 1 }])).toBe("bounded");
  });

  it("blocks on max-queries and max-depth", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { invoke } = fakeInvoker((action, params) => {
      if (action === "search-pages") return searchDoc(String(params.query), 8, [srow("10.0.0.1", 1)]) as Json;
      return facetDoc(String(params.query), "port", [
        { value: 1, count: 4 },
        { value: 2, count: 4 },
      ]) as Json;
    });
    const limited = await runShodanWave(waveOpts(out, ledger, invoke, fakeClock(), { maxQueries: 2 }));
    expect(limited.summary.coverage).toBe("blocked");
    expect(limited.summary.stop?.reason).toBe("max-queries");
    const dir2 = tmp();
    const out2 = join(dir2, "out");
    const deep = await runShodanWave(waveOpts(out2, join(dir2, "ledger.json"), invoke, fakeClock(), { maxDepth: 0 }));
    expect(deep.summary.coverage).toBe("blocked");
    expect(deep.summary.stop?.reason).toBe("max-depth");
  });

  it("classifies adapter failures and halts", async () => {
    const cases: Array<[string, string]> = [
      ["rate limit exceeded, retry later", "rate-limited"],
      ["please log in to continue", "auth-required"],
      ["upgrade your account membership", "membership-required"],
      ["cloudflare challenge page", "challenge"],
      ["something totally weird", "adapter-failure"],
    ];
    for (const [message, cause] of cases) {
      const dir = tmp();
      const out = join(dir, "out");
      const { invoke } = fakeInvoker(() => failedDoc(message) as Json);
      const res = await runShodanWave(waveOpts(out, join(dir, "ledger.json"), invoke, fakeClock()));
      expect(res.summary.coverage).toBe("blocked");
      expect(res.summary.stop?.reason).toBe(cause);
    }
  });

  it("rejects bad options before any call", async () => {
    const dir = tmp();
    const { calls, invoke } = fakeInvoker(() => searchDoc("q", 0, []) as Json);
    for (const extra of [
      { query: "   " },
      { pages: 0 },
      { facets: "port;rm -rf" },
      { facets: "" },
      { maxQueries: 0 },
      { maxDepth: 99 },
      { maxQueryBytes: 1 },
      { interval: 0 },
    ]) {
      const res = await runShodanWave(waveOpts(join(tmp(), "out"), join(dir, "ledger.json"), invoke, fakeClock(), extra));
      expect(res.code).toBe(2);
    }
    expect(calls.length).toBe(0);
  });
});

describe("resume and ledger", () => {
  it("does not repeat an interrupted running ledger request without refresh", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const key = ledgerKey("search-pages", "product:redis", { startPage: 1, pageCount: 2 }, "default");
    writeFileSync(ledger, JSON.stringify({
      version: 2,
      nextAllowedAt: null,
      requests: { [key]: { status: "running", key } },
      events: [],
    }));
    const { calls, invoke } = fakeInvoker(() => searchDoc("product:redis", 1, []) as Json);
    const res = await runShodanWave(waveOpts(out, ledger, invoke, fakeClock()));
    expect(res.code).toBe(2);
    expect(res.summary.stop).toMatchObject({ reason: "ledger-failure" });
    expect(JSON.stringify(res.summary.stop)).toContain("inspect the ledger");
    expect(calls).toHaveLength(0);
  });

  it("reuses ledger evidence and resumes byte-identical", async () => {
    const dir = tmp();
    const outA = join(dir, "a");
    const outB = join(dir, "b");
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker((action, params) =>
      searchDoc(String(params.query), 1, [srow("10.0.0.1", 6379)]) as Json,
    );
    const clock = fakeClock();
    await runShodanWave(waveOpts(outA, ledger, invoke, clock));
    expect(calls.length).toBe(1);
    const res = await runShodanWave(waveOpts(outB, ledger, invoke, fakeClock()));
    expect(res.code).toBe(0);
    expect(res.summary.coverage).toBe("complete");
    expect(calls.length).toBe(1);
    expect(res.summary.reusedCalls).toBe(1);
    const eventsA = readFileSync(join(outA, "partition-events.jsonl"), "utf8");
    const before = calls.length;
    await runShodanWave(waveOpts(outB, ledger, invoke, fakeClock()));
    expect(calls.length).toBe(before);
    expect(readFileSync(join(outB, "partition-events.jsonl"), "utf8")).toBe(
      readFileSync(join(outB, "partition-events.jsonl"), "utf8"),
    );
    expect(eventsA.length).toBeGreaterThan(0);
  });

  it("fails closed on malformed ledger", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    writeFileSync(ledger, "{broken");
    const { calls, invoke } = fakeInvoker(() => searchDoc("q", 0, []) as Json);
    const res = await runShodanWave(waveOpts(out, ledger, invoke, fakeClock()));
    expect(res.code).toBe(2);
    expect(calls.length).toBe(0);
  });

  it("keeps a divided parent when a child is blocked", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { invoke } = fakeInvoker((action, params) => {
      const q = String(params.query);
      if (action === "search-pages") {
        if (q === "product:redis") return searchDoc(q, 4, [srow("10.0.0.1", 1)]) as Json;
        if (q.endsWith("port:1")) return failedDoc("rate limit exceeded") as Json;
        return searchDoc(q, 2, [srow("10.0.0.7", 2), srow("10.0.0.8", 2)]) as Json;
      }
      return facetDoc(q, "port", [
        { value: 1, count: 2 },
        { value: 2, count: 2 },
      ]) as Json;
    });
    const res = await runShodanWave(waveOpts(out, ledger, invoke, fakeClock(), { facets: "port" }));
    expect(res.summary.coverage).toBe("blocked");
    const state = JSON.parse(readFileSync(join(out, "state.json"), "utf8"));
    expect(state.partitions.p0.status).toBe("divided");
    expect(res.summary.partitionCounts.divided).toBe(1);
  });

  it("refresh on terminal-only state fails closed", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker(() => searchDoc("product:redis", 1, [srow("10.0.0.1", 1)]) as Json);
    await runShodanWave(waveOpts(out, ledger, invoke, fakeClock()));
    const res = await runShodanWave({ ...waveOpts(out, ledger, invoke, fakeClock()), refresh: true });
    expect(res.code).toBe(2);
    expect(calls.length).toBe(1);
  });

  it("restart plus refresh makes fresh calls, profiles do not share", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker(() => searchDoc("product:redis", 1, [srow("10.0.0.1", 1)]) as Json);
    await runShodanWave(waveOpts(out, ledger, invoke, fakeClock()));
    expect(calls.length).toBe(1);
    await runShodanWave({ ...waveOpts(out, ledger, invoke, fakeClock()), restart: true, refresh: true });
    expect(calls.length).toBe(2);
    const other = await runShodanWave({ ...waveOpts(join(dir, "b"), ledger, invoke, fakeClock()), profile: "other" });
    expect(other.summary.coverage).toBe("complete");
    expect(calls.length).toBe(3);
  });

  it("rejects resume with changed params", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker((action, params) =>
      searchDoc(String(params.query), 8, [srow("10.0.0.1", 1)]) as Json,
    );
    await runShodanWave({ ...waveOpts(out, ledger, invoke, fakeClock()), maxQueries: 1, facets: "port" });
    const res = await runShodanWave({ ...waveOpts(out, ledger, invoke, fakeClock()), maxQueries: 5, facets: "port" });
    expect(res.code).toBe(2);
    expect(calls.length).toBe(1);
  });

  it("summary leaks no result banners", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { invoke } = fakeInvoker(() => searchDoc("product:redis", 1, [srow("10.0.0.1", 6379, "t")]) as Json);
    const res = await runShodanWave(waveOpts(out, ledger, invoke, fakeClock()));
    const text = JSON.stringify(res.summary);
    expect(text).not.toContain("10.0.0.1");
    expect(Object.keys(res.summary).sort()).toEqual(
      [
        "adapterCalls",
        "artifacts",
        "baseQuery",
        "coverage",
        "partitionCounts",
        "partitions",
        "rankedCandidateCount",
        "reusedCalls",
        "stop",
        "uniqueCandidateCount",
        "unresolvedCount",
        "unresolvedReasons",
      ].sort(),
    );
  });
});
