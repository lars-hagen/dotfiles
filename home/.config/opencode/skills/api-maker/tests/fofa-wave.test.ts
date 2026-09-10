import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFofaPeel, runFofaPlan, peelBuildQuery, peelEscapeFid } from "../src/waves/fofa.ts";
import type { AdapterInvoker, Json } from "../src/waves/shared.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "fofa-wave-"));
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

function row(host: string, port: number, extra: Record<string, Json> = {}) {
  return { host, ip: host, port, ...extra };
}

function searchDoc(results: Json[], total?: number, extra: Record<string, Json> = {}) {
  return {
    event: "fofa-web.search.completed",
    ok: true,
    query: "q",
    size: 50,
    totalResults: total ?? results.length,
    resultsCount: results.length,
    results,
    ...extra,
  };
}

function rateLimitedDoc() {
  return {
    event: "fofa-web.search.completed",
    ok: false,
    error: { name: "FofaSearchError", message: "search failed (code 45012)" },
  };
}

function planLimitedDoc() {
  return {
    event: "fofa-web.search.completed",
    ok: false,
    error: { name: "FofaSearchError", message: "search failed (code 800004)" },
  };
}

function fakeInvoker(handler: (params: Record<string, Json>) => Json): { calls: any[]; invoke: AdapterInvoker } {
  const calls: any[] = [];
  const invoke: AdapterInvoker = async (_adapter, action, params) => {
    calls.push({ action, params });
    return handler(params);
  };
  return { calls, invoke };
}

function planOpts(outDir: string, ledger: string, inv: AdapterInvoker, clock: ReturnType<typeof fakeClock>, extra: Record<string, any> = {}) {
  return {
    outDir,
    plan: [
      { id: "q1", query: 'app="X"', size: 50 },
      { id: "q2", query: 'app="Y"', size: 20 },
    ],
    profile: "default",
    interval: 60,
    ledgerPath: ledger,
    invoke: inv,
    clock,
    ...extra,
  };
}

describe("plan validation", () => {
  it("rejects bad plans before any adapter call", async () => {
    const dir = tmp();
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker(() => searchDoc([]));
    const clock = fakeClock();
    const badPlans: unknown[] = [
      [],
      {},
      [{ id: "../evil", query: "x" }],
      [{ id: "a", query: "x" }, { id: "a", query: "y" }],
      [{ id: "a", query: "   " }],
      [{ id: "a", query: "x", size: 999 }],
      [{ id: "a", query: "x", size: true }],
      ["nope"],
    ];
    for (const plan of badPlans) {
      const res = await runFofaPlan({ ...planOpts(dir, ledger, invoke, clock), plan });
      expect(res.code).toBe(2);
    }
    expect(calls.length).toBe(0);
  });

  it("rejects bad options", async () => {
    const dir = tmp();
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker(() => searchDoc([]));
    const clock = fakeClock();
    for (const extra of [{ interval: 0 }, { maxQueries: 0 }, { zeroFreshStop: -1 }, { profile: "  " }]) {
      const res = await runFofaPlan({ ...planOpts(dir, ledger, invoke, clock), ...extra });
      expect(res.code).toBe(2);
    }
    expect(calls.length).toBe(0);
  });
});

describe("plan lifecycle", () => {
  it("runs a plan, persists raw + ranked, sets 0700/0600 perms", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker((p) => searchDoc([row("10.0.0.1", 8000, { paths: ["/v1/models"] })], 1));
    const clock = fakeClock();
    const res = await runFofaPlan(planOpts(out, ledger, invoke, clock));
    expect(res.code).toBe(0);
    expect(res.summary.counts).toEqual({ completed: 2 });
    expect(calls.length).toBe(2);
    expect(calls[0].params).toMatchObject({ query: 'app="X"', size: 50 });
    expect(calls[1].params).toMatchObject({ query: 'app="Y"', size: 20 });
    const rawMode = statSync(join(out, "raw", "q1.json")).mode & 0o777;
    const stateMode = statSync(join(out, "state.json")).mode & 0o777;
    const outMode = statSync(out).mode & 0o777;
    expect(rawMode).toBe(0o600);
    expect(stateMode).toBe(0o600);
    expect(outMode).toBe(0o700);
    const ranked = JSON.parse(readFileSync(join(out, "ranked-candidates.json"), "utf8"));
    expect(ranked.candidates.length).toBeGreaterThan(0);
  });

  it("paces shared requests with cooldown sleeps", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { invoke } = fakeInvoker(() => searchDoc([row("10.0.0.1", 1)], 1));
    const clock = fakeClock();
    await runFofaPlan(planOpts(out, ledger, invoke, clock));
    expect(clock.sleeps).toEqual([60]);
  });

  it("classifies rate limits, continues, and stops only that query", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker((p) =>
      p.query === 'app="X"' ? (rateLimitedDoc() as Json) : (searchDoc([row("10.0.0.2", 2)], 1) as Json),
    );
    const clock = fakeClock();
    const res = await runFofaPlan(planOpts(out, ledger, invoke, clock));
    expect(res.code).toBe(0);
    expect(res.summary.counts).toEqual({ rate_limited: 1, completed: 1 });
    expect(calls.length).toBe(2);
  });

  it("classifies plan limits and excludes failed raw from ranking", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const seen: string[][] = [];
    const rankFn = (inputs: { source: string }[]) => {
      seen.push(inputs.map((i) => i.source));
      return { candidates: [] };
    };
    const { invoke } = fakeInvoker((p) =>
      p.query === 'app="X"' ? (planLimitedDoc() as Json) : (searchDoc([row("10.0.0.3", 3)], 1) as Json),
    );
    const res = await runFofaPlan({ ...planOpts(out, ledger, invoke, fakeClock()), rankFn: rankFn as any });
    expect(res.code).toBe(0);
    expect(res.summary.counts).toEqual({ plan_limited: 1, completed: 1 });
    expect(seen.length).toBe(1);
    expect(seen[0]!.length).toBe(1);
    expect(seen[0]![0]).toContain("q2.json");
  });

  it("does not classify embedded code strings in success payloads", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { invoke } = fakeInvoker(() => searchDoc([row("10.0.0.4", 4)], 1, { notice: "code 800004 is unrelated; code 45012 also unrelated" }));
    const res = await runFofaPlan(planOpts(out, ledger, invoke, fakeClock()));
    expect(res.code).toBe(0);
    expect(res.summary.counts).toEqual({ completed: 2 });
  });
});

describe("plan resume", () => {
  it("caps with max-queries and resumes the rest", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker(() => searchDoc([row("10.0.0.1", 1)], 1));
    const clock = fakeClock();
    const base = planOpts(out, ledger, invoke, clock);
    const first = await runFofaPlan({ ...base, maxQueries: 1 });
    expect(first.code).toBe(0);
    expect(calls.length).toBe(1);
    const second = await runFofaPlan({ ...base });
    expect(second.code).toBe(0);
    expect(calls.length).toBe(2);
    expect(second.summary.counts).toEqual({ completed: 2 });
  });

  it("requeues stale running entries without raw evidence", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker(() => searchDoc([row("10.0.0.1", 1)], 1));
    const clock = fakeClock();
    await runFofaPlan({ ...planOpts(out, ledger, invoke, clock), maxQueries: 1 });
    const statePath = join(out, "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.queries.q2.status = "running";
    writeFileSync(statePath, JSON.stringify(state));
    const res = await runFofaPlan(planOpts(out, ledger, invoke, clock));
    expect(res.code).toBe(0);
    expect(calls.length).toBe(2);
  });

  it("never reruns completed queries and rejects changed plans", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker(() => searchDoc([row("10.0.0.1", 1)], 1));
    const clock = fakeClock();
    await runFofaPlan(planOpts(out, ledger, invoke, clock));
    expect(calls.length).toBe(2);
    const again = await runFofaPlan(planOpts(out, ledger, invoke, clock));
    expect(again.code).toBe(0);
    expect(calls.length).toBe(2);
    const changed = await runFofaPlan({
      ...planOpts(out, ledger, invoke, clock),
      plan: [
        { id: "q1", query: 'app="X-CHANGED"', size: 50 },
        { id: "q2", query: 'app="Y"', size: 20 },
      ],
    });
    expect(changed.code).toBe(2);
    expect(calls.length).toBe(2);
    const changedProfile = await runFofaPlan({ ...planOpts(out, ledger, invoke, clock), profile: "other" });
    expect(changedProfile.code).toBe(2);
    expect(calls.length).toBe(2);
  });

  it("halts on corrupt state fail-closed", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker(() => searchDoc([], 0));
    const clock = fakeClock();
    await runFofaPlan({ ...planOpts(out, ledger, invoke, clock), maxQueries: 1 });
    writeFileSync(join(out, "state.json"), "{not json");
    const res = await runFofaPlan(planOpts(out, ledger, invoke, clock));
    expect(res.code).toBe(2);
    expect(calls.length).toBe(1);
  });

  it("zero-fresh stop parks queued queries and resume reruns them", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const same = searchDoc([row("10.0.0.9", 9)], 1);
    const { calls, invoke } = fakeInvoker(() => same as Json);
    const clock = fakeClock();
    const base = {
      ...planOpts(out, ledger, invoke, clock),
      plan: [
        { id: "q1", query: "one", size: 10 },
        { id: "q2", query: "two", size: 10 },
        { id: "q3", query: "three", size: 10 },
        { id: "q4", query: "four", size: 10 },
      ],
      zeroFreshStop: 2,
    };
    const first = await runFofaPlan(base);
    expect(first.code).toBe(0);
    expect(first.summary.stop?.reason).toBe("zero-fresh");
    expect(first.summary.counts).toEqual({ completed: 3, stopped: 1 });
    expect(calls.length).toBe(3);
    const second = await runFofaPlan(base);
    expect(second.code).toBe(0);
    expect(second.summary.stop).toBeNull();
    expect(calls.length).toBe(4);
    expect(second.summary.counts).toEqual({ completed: 4 });
  });

  it("ranker failure halts and resume recovers", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    let fail = true;
    const rankFn = (inputs: any[]) => {
      if (fail) throw new Error("ranker exploded");
      return { candidates: [{ candidateId: "stable-id" }] };
    };
    const { calls, invoke } = fakeInvoker(() => searchDoc([row("10.0.0.1", 1)], 1));
    const clock = fakeClock();
    const first = await runFofaPlan({ ...planOpts(out, ledger, invoke, clock), rankFn: rankFn as any });
    expect(first.code).toBe(0);
    expect(first.summary.stop?.reason).toBe("ranker-failure");
    fail = false;
    const second = await runFofaPlan({ ...planOpts(out, ledger, invoke, clock), rankFn: rankFn as any });
    expect(second.code).toBe(0);
    expect(second.summary.stop).toBeNull();
    expect(second.summary.counts).toEqual({ completed: 2 });
    expect(calls.length).toBe(2);
  });
});

describe("ledger reuse", () => {
  it("reuses evidence across output dirs and isolates sizes", async () => {
    const dir = tmp();
    const outA = join(dir, "a");
    const outB = join(dir, "b");
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker(() => searchDoc([row("10.0.0.1", 1)], 1));
    await runFofaPlan(planOpts(outA, ledger, invoke, fakeClock()));
    expect(calls.length).toBe(2);
    const res = await runFofaPlan(planOpts(outB, ledger, invoke, fakeClock()));
    expect(res.code).toBe(0);
    expect(calls.length).toBe(2);
    expect(res.summary.counts).toEqual({ completed: 2 });
    const outC = join(dir, "c");
    const res2 = await runFofaPlan({
      ...planOpts(outC, ledger, invoke, fakeClock()),
      plan: [
        { id: "q1", query: 'app="X"', size: 10 },
        { id: "q2", query: 'app="Y"', size: 20 },
      ],
    });
    expect(res2.code).toBe(0);
    expect(calls.length).toBe(3);
    const outD = join(dir, "d");
    const res3 = await runFofaPlan({ ...planOpts(outD, ledger, invoke, fakeClock()), profile: "other" });
    expect(res3.code).toBe(0);
    expect(calls.length).toBe(5);
  });

  it("refresh repeats deliberately and missing evidence fails closed", async () => {
    const dir = tmp();
    const outA = join(dir, "a");
    const outB = join(dir, "b");
    const ledger = join(dir, "ledger.json");
    const { calls, invoke } = fakeInvoker(() => searchDoc([row("10.0.0.1", 1)], 1));
    await runFofaPlan(planOpts(outA, ledger, invoke, fakeClock()));
    expect(calls.length).toBe(2);
    const refreshed = await runFofaPlan({ ...planOpts(outB, ledger, invoke, fakeClock()), refresh: true });
    expect(refreshed.code).toBe(0);
    expect(calls.length).toBe(4);
    const { rmSync, readdirSync } = await import("node:fs");
    const evDir = join(dir, "evidence");
    for (const f of readdirSync(evDir)) rmSync(join(evDir, f));
    const outC = join(dir, "c");
    const res = await runFofaPlan(planOpts(outC, ledger, invoke, fakeClock()));
    expect(res.code).toBe(2);
    expect(calls.length).toBe(4);
  });

  it("malformed ledger halts fail-closed", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    writeFileSync(ledger, "{broken");
    const { calls, invoke } = fakeInvoker(() => searchDoc([], 0));
    const res = await runFofaPlan(planOpts(out, ledger, invoke, fakeClock()));
    expect(res.code).toBe(2);
    expect(calls.length).toBe(0);
  });
});

describe("peel mode", () => {
  function peelSetup(extra: Record<string, any> = {}) {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    const clock = fakeClock();
    return { dir, out, ledger, clock, extra };
  }

  it("peels fid clusters in deterministic count order", async () => {
    const { out, ledger, clock } = peelSetup();
    const seen: string[] = [];
    const { invoke } = fakeInvoker((p) => {
      seen.push(String(p.query));
      if (String(p.query) === 'app="X"') {
        return searchDoc(
          [
            ...Array(5).fill(0).map(() => row("10.0.0.1", 1, { fid: "fid-a" })),
            ...Array(3).fill(0).map(() => row("10.0.0.2", 2, { fid: "fid-b" })),
            row("10.0.0.3", 3, { fid: "fid-c" }),
          ],
          9,
        ) as Json;
      }
      return searchDoc([], 0) as Json;
    });
    const res = await runFofaPeel({
      outDir: out,
      peelQuery: 'app="X"',
      interval: 60,
      maxRounds: 5,
      maxExclusions: 20,
      maxQueryBytes: 3000,
      ledgerPath: ledger,
      invoke,
      clock,
    });
    expect(res.code).toBe(0);
    expect(seen[1]).toBe('(app="X") && fid!="fid-a" && fid!="fid-b" && fid!="fid-c"');
    expect(res.summary.stop?.reason).toBe("no-fids");
    expect(res.summary.mappedFidCount).toBe(3);
    expect(res.summary.coverage?.fidClustersExhausted).toBe(true);
  });

  it("escapes fids in exclusion queries", async () => {
    expect(peelEscapeFid('q"u\\x')).toBe('q\\"u\\\\x');
    expect(peelBuildQuery('app="X"', ['q"u\\x'])).toBe('(app="X") && fid!="q\\"u\\\\x"');
  });

  it("stops on max-rounds, no-new-fids, max-exclusions, query-bytes", async () => {
    async function runCase(extra: Record<string, any>, docs: (q: string) => Json) {
      const { out, ledger, clock } = peelSetup();
      const { invoke } = fakeInvoker((p) => docs(String(p.query)));
      return runFofaPeel({
        outDir: out,
        peelQuery: 'app="X"',
        interval: 60,
        maxRounds: 5,
        maxExclusions: 20,
        maxQueryBytes: 3000,
        ledgerPath: ledger,
        invoke,
        clock,
        ...extra,
      });
    }
    const fidDoc = (...fids: string[]) => searchDoc(fids.map((f, i) => row(`10.0.0.${i + 1}`, i + 1, { fid: f })), fids.length) as Json;
    const maxRounds = await runCase({ maxRounds: 1 }, () => fidDoc("a", "b"));
    expect(maxRounds.summary.stop?.reason).toBe("max-rounds");
    const noNew = await runCase({}, (q) => (q === 'app="X"' ? fidDoc("a") : fidDoc("a")));
    expect(noNew.summary.stop?.reason).toBe("no-new-fids");
    const maxEx = await runCase({ maxExclusions: 1 }, (q) => (q === 'app="X"' ? fidDoc("a", "b") : fidDoc("c")));
    expect(maxEx.summary.stop?.reason).toBe("max-exclusions");
    const qBytes = await runCase({ maxQueryBytes: 30 }, (q) => (q === 'app="X"' ? fidDoc("averylongfidvalue-1", "averylongfidvalue-2") : fidDoc("c")));
    expect(qBytes.summary.stop?.reason).toBe("query-bytes");
    const noFids = await runCase({}, () => searchDoc([], 0) as Json);
    expect(noFids.summary.stop?.reason).toBe("no-fids");
  });

  it("rejects invalid peel bounds", async () => {
    const { out, ledger, clock } = peelSetup();
    const { calls, invoke } = fakeInvoker(() => searchDoc([], 0));
    for (const extra of [{ maxRounds: 0 }, { maxRounds: 26 }, { maxExclusions: 0 }, { maxQueryBytes: 0 }, { peelQuery: "   " }]) {
      const res = await runFofaPeel({
        outDir: out,
        peelQuery: 'app="X"',
        interval: 60,
        ledgerPath: ledger,
        invoke,
        clock,
        ...extra,
      });
      expect(res.code).toBe(2);
    }
    expect(calls.length).toBe(0);
  });

  it("resume is byte-identical and refresh retries failed rounds", async () => {
    const dir = tmp();
    const out = join(dir, "out");
    const ledger = join(dir, "ledger.json");
    let attempts = 0;
    const { calls, invoke } = fakeInvoker((p) => {
      attempts += 1;
      if (attempts === 1) return { event: "fofa-web.search.completed", ok: false, error: { name: "Boom", message: "x" } } as Json;
      if (String(p.query) === 'app="X"') return searchDoc([row("10.0.0.1", 1, { fid: "fid-a" })], 1) as Json;
      return searchDoc([], 1) as Json;
    });
    const base = {
      outDir: out,
      peelQuery: 'app="X"',
      interval: 60,
      maxRounds: 5,
      maxExclusions: 20,
      maxQueryBytes: 3000,
      ledgerPath: ledger,
      invoke,
    };
    const first = await runFofaPeel({ ...base, clock: fakeClock() });
    expect(first.code).toBe(0);
    expect(first.summary.stop?.reason).toBe("failed");
    const second = await runFofaPeel({ ...base, refresh: true, clock: fakeClock() });
    expect(second.code).toBe(0);
    expect(second.summary.stop?.reason).toBe("no-fids");
    expect(second.summary.rounds).toBe(2);
    const before = calls.length;
    const third = await runFofaPeel({ ...base, clock: fakeClock() });
    expect(third.code).toBe(0);
    expect(calls.length).toBe(before);
    expect(JSON.stringify(third.summary)).toBe(JSON.stringify(second.summary));
    const changedProfile = await runFofaPeel({ ...base, profile: "other", clock: fakeClock() });
    expect(changedProfile.code).toBe(2);
    expect(calls.length).toBe(before);
  });

  it("rate limits stop the peel", async () => {
    const { out, ledger, clock } = peelSetup();
    const { invoke } = fakeInvoker(() => rateLimitedDoc() as Json);
    const res = await runFofaPeel({
      outDir: out,
      peelQuery: 'app="X"',
      interval: 60,
      ledgerPath: ledger,
      invoke,
      clock,
    });
    expect(res.code).toBe(0);
    expect(res.summary.stop?.reason).toBe("rate_limited");
  });
});
