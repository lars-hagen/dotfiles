import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  atomicWriteBytes, atomicWriteJson, completeLedgerRequest, defaultRank, emitJsonlOnce, existingPath, isoNow,
  ledgerEvidencePath, ledgerEvent, ledgerPace, loadLedger, prepareWaveOutput, queryBytes, queuedQueryEntry,
  rankEvidence, readDoc, saveLedger, sha256Hex, startLedgerRequest, structuredErrorText, systemClock,
  validateWaveCommon, withLedgerLock, writeRankedEvidence,
  type AnyDoc, type Json, type RankFn as SharedRankFn, type WaveContextBase, type WaveOptionsBase,
} from "./shared.ts";

export const SHODAN_LEDGER_VERSION = 2;
export const SHODAN_STATE_VERSION = 1;
export const DEFAULT_FACETS = [
  "http.html_hash",
  "http.title_hash",
  "http.favicon.hash",
  "product",
  "port",
  "country",
  "org",
];
const FACET_RE = /^[a-zA-Z0-9_.-]+$/;
const FACET_MAX_CHARS = 128;

export type RankFn = SharedRankFn;

export interface ShodanWaveOptions extends WaveOptionsBase {
  query: string;
  pages?: number;
  facets?: string;
  maxQueries?: number;
  maxDepth?: number;
  maxQueryBytes?: number;
  interval?: number;
  minScore?: number;
}

export interface ShodanRunResult {
  code: number;
  summary: AnyDoc;
  error?: string;
}

export function parseFacets(raw: string): string[] | null {
  const facets: string[] = [];
  for (const token of (raw ?? "").split(",")) {
    const name = token.trim();
    if (!name) continue;
    if (!FACET_RE.test(name) || name.length > FACET_MAX_CHARS) return null;
    if (!facets.includes(name)) facets.push(name);
  }
  return facets.length ? facets : null;
}

export function encodeFilterValue(value: unknown): string | null {
  if (typeof value === "boolean") return null;
  if (typeof value === "number") {
    if (!Number.isInteger(value)) return null;
    return String(value);
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return null;
    return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return null;
}

export function childQuery(parentQuery: string, facet: string, literal: string): string {
  return `${parentQuery.trim()} ${facet}:${literal}`;
}

export function ledgerKey(action: string, query: string, params: unknown, profile: string): string {
  const canonical = JSON.stringify([action, query.trim(), params, (profile ?? "").trim()]);
  return sha256Hex(canonical);
}

export function retryAfterSeconds(doc: AnyDoc | null): number | null {
  if (!doc || typeof doc !== "object") return null;
  const err = doc.error;
  if (typeof err !== "object" || err === null) return null;
  for (const key of ["retryAfterMs", "retryAfterSec", "retryAfter"]) {
    const v = (err as AnyDoc)[key];
    if (typeof v === "boolean" || typeof v !== "number" || v < 0) continue;
    return key === "retryAfterMs" ? v / 1000 : v;
  }
  return null;
}

export function classifyFailure(doc: AnyDoc | null): { cause: string; detail: string } {
  if (!doc || typeof doc !== "object") return { cause: "adapter-failure", detail: "adapter produced no readable JSON" };
  const text = structuredErrorText(doc).toLowerCase();
  const has = (...tokens: string[]) => tokens.some((t) => text.includes(t));
  if (has("rate limit", "rate_limit", "ratelimit", "429", "too many requests", "retry-after", "retryafter")) {
    return { cause: "rate-limited", detail: "adapter reported rate limiting" };
  }
  if (has("login wall", "unauthenticated", "please log in", "login required", "sessionnotfounderror")) {
    return { cause: "auth-required", detail: "adapter reported missing authentication" };
  }
  if (has("membership", "purchase", "upgrade your account", "access more than")) {
    return { cause: "membership-required", detail: "adapter reported membership restriction" };
  }
  if (text.includes("schema drift") || text.includes("malformed")) {
    return { cause: "schema-drift", detail: "adapter reported schema drift" };
  }
  if (text.includes("cloudflare") || text.includes("challenge")) {
    return { cause: "challenge", detail: "adapter reported a browser challenge" };
  }
  const err = doc.error;
  const name = typeof err === "object" && err !== null ? (err as AnyDoc).name : null;
  const message = typeof err === "object" && err !== null ? (err as AnyDoc).message : null;
  return { cause: "adapter-failure", detail: name ? `${name}: ${String(message ?? "").slice(0, 160)}` : "adapter reported failure" };
}

export function candidateKey(result: AnyDoc): string | null {
  if (typeof result !== "object" || result === null) return null;
  const ip = result.ip;
  if (typeof ip !== "string" || !ip.trim()) return null;
  let port = 0;
  try {
    port = result.port === null || result.port === undefined ? 0 : Number(result.port);
    if (!Number.isInteger(port)) port = 0;
  } catch {
    port = 0;
  }
  const scan = typeof result.scanTime === "string" ? result.scanTime : "";
  return `${ip.trim()}\x00${port}\x00${scan}`;
}

export function dedupeResults(results: unknown): { rows: AnyDoc[]; keys: string[] } {
  if (!Array.isArray(results)) return { rows: [], keys: [] };
  const seen = new Map<string, AnyDoc>();
  const order: string[] = [];
  for (const row of results) {
    const key = typeof row === "object" && row !== null ? candidateKey(row as AnyDoc) : null;
    if (!key) continue;
    if (!seen.has(key)) {
      seen.set(key, row as AnyDoc);
      order.push(key);
    }
  }
  return { rows: order.map((k) => seen.get(k)!), keys: order };
}

export function parseFacetEntries(doc: AnyDoc | null): Array<{ value: unknown; count: number }> | null {
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.entries)) return null;
  const out: Array<{ value: unknown; count: number }> = [];
  for (const entry of doc.entries) {
    if (typeof entry !== "object" || entry === null) return null;
    const count = (entry as AnyDoc).count;
    if (typeof count === "boolean" || typeof count !== "number" || !Number.isInteger(count)) return null;
    const value = (entry as AnyDoc).value;
    if (value === null || value === undefined || (typeof value === "string" && !value.trim())) continue;
    if (count < 0) return null;
    out.push({ value, count });
  }
  return out;
}

/** Strict complete split: >=2 positive buckets, all smaller than parent, exact sum. */
export function strictSplit(
  parentTotal: number,
  buckets: Array<{ value: unknown; count: number }>,
): Array<{ value: unknown; count: number }> | null {
  if (!Number.isInteger(parentTotal) || parentTotal <= 0) return null;
  const positive = buckets.filter((b) => b.count > 0);
  if (positive.length < 2) return null;
  if (positive.some((b) => b.count >= parentTotal)) return null;
  if (positive.reduce((s, b) => s + b.count, 0) !== parentTotal) return null;
  return positive;
}

interface Ctx extends WaveContextBase {
  outDir: string;
  partitionsPath: string;
  eventsPath: string;
  pages: number;
  facets: string[];
  maxQueries: number;
  maxDepth: number;
  maxQueryBytes: number;
  minScore: number;
  known: Set<string>;
}

async function saveState(ctx: Ctx): Promise<void> {
  await atomicWriteJson(ctx.statePath, ctx.state);
}

function blankState(base: string, pages: number, facets: string[], o: Required<Pick<ShodanWaveOptions, "profile" | "maxQueries" | "maxDepth" | "maxQueryBytes" | "interval" | "minScore">> & { adapter: string; ranker: string }): AnyDoc {
  return {
    version: SHODAN_STATE_VERSION,
    baseQuery: base,
    profile: o.profile,
    pages,
    facets: [...facets],
    maxQueries: o.maxQueries,
    maxDepth: o.maxDepth,
    maxQueryBytes: o.maxQueryBytes,
    interval: o.interval,
    adapter: o.adapter,
    ranker: o.ranker,
    minScore: o.minScore,
    queue: ["p0"],
    partitions: {
      p0: queuedQueryEntry({ id: "p0", query: base, depth: 0 }, {
        usedFacets: [],
        children: [],
        uniqueCount: null,
        unresolvedReason: null,
        facetEvidence: [],
      }),
    },
    nextPartition: 1,
    adapterCalls: 0,
    reusedCalls: 0,
    knownKeys: [],
    stop: null,
    coverage: null,
  };
}

function validateResume(state: AnyDoc, base: string, pages: number, facets: string[], o: { maxQueries: number; maxDepth: number; maxQueryBytes: number; profile: string; interval: number; adapter: string; ranker: string; minScore: number }): string | null {
  const checks: Array<[unknown, unknown, string]> = [
    [state.version, SHODAN_STATE_VERSION, "existing state version mismatch; rerun with --restart"],
    [state.baseQuery, base, "existing state has a different query; rerun with --restart"],
    [state.pages, pages, "existing state has different pages; rerun with --restart"],
    [JSON.stringify(state.facets), JSON.stringify(facets), "existing state has different facets; rerun with --restart"],
    [state.maxQueries, o.maxQueries, "existing state has different max-queries; rerun with --restart"],
    [state.maxDepth, o.maxDepth, "existing state has different max-depth; rerun with --restart"],
    [state.maxQueryBytes, o.maxQueryBytes, "existing state has different max-query-bytes; rerun with --restart"],
    [state.profile, o.profile, "existing state has a different profile; rerun with --restart"],
    [state.interval, o.interval, "existing state has different interval; rerun with --restart"],
    [state.adapter, o.adapter, "existing state has a different adapter; rerun with --restart"],
    [state.ranker, o.ranker, "existing state has a different ranker; rerun with --restart"],
    [state.minScore, o.minScore, "existing state has different min-score; rerun with --restart"],
  ];
  for (const [a, b, msg] of checks) {
    if (a !== b) return msg;
  }
  if (typeof state.partitions !== "object" || state.partitions === null || !Array.isArray(state.queue)) {
    return "existing state has a bad schema; rerun with --restart";
  }
  return null;
}

async function emitOnce(ctx: Ctx, event: AnyDoc): Promise<void> {
  await emitJsonlOnce(ctx.eventsPath, ctx.clock, event, (prior, current) =>
    prior.type === current.type && (current.type === "stop" || (current.partition != null && prior.partition === current.partition)),
  );
}

function readDocBytes(raw: Uint8Array): AnyDoc | null {
  if (!raw.length || !Buffer.from(raw).toString("utf8").trim()) return null;
  try {
    const doc = JSON.parse(Buffer.from(raw).toString("utf8"));
    return typeof doc === "object" && doc !== null && !Array.isArray(doc) ? (doc as AnyDoc) : null;
  } catch {
    return null;
  }
}

async function gatedCall(
  ctx: Ctx,
  key: string,
  action: string,
  query: string,
  params: Record<string, Json>,
  run: () => Promise<Json>,
): Promise<{ kind: "fresh" | "reused"; raw: Uint8Array; doc: AnyDoc | null }> {
  return withLedgerLock(ctx.ledgerPath, async () => {
    const ledger = await loadLedger(ctx.ledgerPath, SHODAN_LEDGER_VERSION);
    const req = ledger.requests[key];
    if (req && req.status === "running" && !ctx.refresh) {
      throw new Error(
        "ledger shows an interrupted request for this exact operation; inspect the ledger and rerun with --refresh to repeat deliberately",
      );
    }
    if (req && req.status === "completed" && !ctx.refresh) {
      if (!req.rawPath) throw new Error("ledger entry has no raw evidence");
      let raw: Uint8Array;
      try {
        raw = await readFile(String(req.rawPath));
      } catch (err: any) {
        throw new Error(`ledger evidence is missing: ${err?.message ?? err}`);
      }
      const doc = readDocBytes(raw);
      if (!doc) throw new Error("ledger evidence is malformed");
      ledger.events.push(ledgerEvent(ctx.clock.now(), "reuse", { key, action, query: query.trim(), params, profile: ctx.profile }));
      await saveLedger(ctx.ledgerPath, ledger);
      return { kind: "reused" as const, raw, doc };
    }
    if (req && ["completed", "failed", "blocked"].includes(req.status) && !ctx.refresh) {
      throw new Error(
        `ledger holds a prior terminal request for this exact operation (status ${JSON.stringify(req.status)}); rerun with --refresh to repeat deliberately`,
      );
    }
    const now = await ledgerPace(ledger, ctx.clock, ctx.interval);
    ledger.nextAllowedAt = Math.max(Number(ledger.nextAllowedAt ?? 0), now + ctx.interval);
    const fields = { key, action, query: query.trim(), params, profile: ctx.profile };
    startLedgerRequest(ledger, key, fields, now, ctx.refresh ? "refresh-start" : "start");
    await saveLedger(ctx.ledgerPath, ledger);
    let value: Json;
    try {
      value = await run();
    } catch (err: any) {
      value = { ok: false, error: { name: "AdapterError", message: String(err?.message ?? err).slice(0, 200) } };
    }
    const raw = Buffer.from(JSON.stringify(value ?? null));
    const doc = readDocBytes(raw);
    const completedAt = ctx.clock.now();
    const wait = retryAfterSeconds(doc);
    const floor = completedAt + (wait ? Math.max(ctx.interval, wait) : ctx.interval);
    ledger.nextAllowedAt = Math.max(Number(ledger.nextAllowedAt ?? 0), floor);
    const status = doc && doc.ok ? "completed" : "failed";
    let rawRef: string | null = null;
    if (doc && doc.ok) {
      rawRef = ledgerEvidencePath(ctx.ledgerPath, key);
      await atomicWriteBytes(rawRef, raw);
    }
    completeLedgerRequest(ledger, key, fields, completedAt, status, { rawPath: rawRef });
    await saveLedger(ctx.ledgerPath, ledger);
    return { kind: "fresh" as const, raw, doc };
  });
}

function partitionSummaryRecord(part: AnyDoc): AnyDoc {
  return {
    id: part.id,
    query: part.query,
    depth: part.depth,
    status: part.status,
    totalResults: part.totalResults,
    uniqueCount: part.uniqueCount,
    children: [...(part.children ?? [])],
    usedFacets: [...(part.usedFacets ?? [])],
    unresolvedReason: part.unresolvedReason,
    error: part.error,
    raw: part.raw,
  };
}

export async function runShodanWave(opts: ShodanWaveOptions): Promise<ShodanRunResult> {
  const clock = opts.clock ?? systemClock;
  const profile = (opts.profile ?? "default").trim();
  const base = (opts.query ?? "").trim();
  const pages = opts.pages ?? 2;
  const facets = parseFacets(opts.facets ?? DEFAULT_FACETS.join(","));
  const maxQueries = opts.maxQueries ?? 40;
  const maxDepth = opts.maxDepth ?? 4;
  const maxQueryBytes = opts.maxQueryBytes ?? 2000;
  const interval = opts.interval ?? 10;
  const minScore = opts.minScore ?? -100;
  const adapterId = "shodan-web";
  const rankerId = "bundled-rank";
  const commonError = validateWaveCommon(profile, interval);
  if (commonError) return { code: 2, summary: {}, error: commonError };
  if (!base) return { code: 2, summary: {}, error: "query must be a non-empty query" };
  if (!(pages >= 1 && pages <= 10)) return { code: 2, summary: {}, error: "pages must be a bounded integer (1-10)" };
  if (!facets) return { code: 2, summary: {}, error: "facets must be 1-16 portable facet names (^ [A-Za-z0-9_.-]+$)" };
  if (facets.length > 16) return { code: 2, summary: {}, error: "facets must be 1-16 portable facet names (^ [A-Za-z0-9_.-]+$)" };
  if (!(maxQueries >= 1 && maxQueries <= 200)) return { code: 2, summary: {}, error: "max-queries must be a bounded integer (1-200)" };
  if (!(maxDepth >= 0 && maxDepth <= 10)) return { code: 2, summary: {}, error: "max-depth must be a bounded integer (0-10)" };
  if (!(maxQueryBytes >= 1 && maxQueryBytes <= 4000)) {
    return { code: 2, summary: {}, error: "max-query-bytes must be a bounded integer (1-4000)" };
  }
  if (queryBytes(base) > maxQueryBytes) return { code: 2, summary: {}, error: "query already exceeds max-query-bytes" };

  const outDir = opts.outDir;
  let rawDir: string, statePath: string, rankedPath: string;
  const partitionsPath = join(outDir, "partitions.json");
  const eventsPath = join(outDir, "partition-events.jsonl");
  try {
    ({ rawDir, statePath, rankedPath } = await prepareWaveOutput(outDir, opts.restart ? [join(outDir, "state.json"), eventsPath] : []));
  } catch (err: any) {
    return { code: 2, summary: {}, error: `cannot create output directory: ${err?.message ?? err}` };
  }
  const resumeParams = { maxQueries, maxDepth, maxQueryBytes, profile, interval, adapter: adapterId, ranker: rankerId, minScore };
  const ctx: Ctx = {
    outDir,
    rawDir,
    statePath,
    rankedPath,
    partitionsPath,
    eventsPath,
    ledgerPath: opts.ledgerPath,
    profile,
    pages,
    facets,
    maxQueries,
    maxDepth,
    maxQueryBytes,
    interval,
    minScore,
    refresh: opts.refresh ?? false,
    invoke: opts.invoke,
    rankFn: opts.rankFn ?? defaultRank,
    clock,
    state: blankState(base, pages, facets, {
      profile,
      maxQueries,
      maxDepth,
      maxQueryBytes,
      interval,
      minScore,
      adapter: adapterId,
      ranker: rankerId,
    }),
    known: new Set(),
  };

  let existing: AnyDoc | null = null;
  try {
    existing = await readDoc(statePath);
  } catch (err: any) {
    return { code: 2, summary: {}, error: `existing state is unreadable (${err?.message ?? err}); rerun with --restart` };
  }
  if (existing) {
    const problem = validateResume(existing, base, pages, facets, resumeParams);
    if (problem) return { code: 2, summary: {}, error: problem };
    ctx.state = existing;
    let recovered = 0;
    for (const part of Object.values(ctx.state.partitions) as AnyDoc[]) {
      if (part.status === "running") {
        part.status = "queued";
        recovered += 1;
      }
    }
    if (ctx.state.stop && (ctx.state.stop as AnyDoc).reason === "ranker-failure") {
      ctx.state.stop = null;
      recovered += 1;
    }
    await saveState(ctx);
    void recovered;
    if (ctx.refresh) {
      const terminal = Object.values(ctx.state.partitions as Record<string, AnyDoc>).filter((p) =>
        ["covered", "divided", "unresolved", "blocked"].includes(p.status),
      );
      const actionable = ((ctx.state.queue ?? []) as string[]).filter((pid) =>
        ["queued", "running"].includes(ctx.state.partitions[pid]?.status),
      );
      if (terminal.length && !actionable.length && !ctx.state.stop) {
        return {
          code: 2,
          summary: {},
          error:
            "--refresh only repeats operations the current state still needs; this wave has no queued work. Rerun with --restart --refresh for a full rerun",
        };
      }
    }
  } else {
    await saveState(ctx);
    await emitOnce(ctx, { type: "partition-prepared", partition: "p0", depth: 0 });
  }
  ctx.known = new Set((ctx.state.knownKeys ?? []) as string[]);

  async function finish(code = 0): Promise<ShodanRunResult> {
    const rawPaths: string[] = [];
    for (const [pid, part] of Object.entries(ctx.state.partitions as Record<string, AnyDoc>)) {
      if (!["covered", "divided", "unresolved"].includes(part.status)) continue;
      const p = join(rawDir, `${pid}.json`);
      try {
        if (!(await existingPath(p))) throw new Error("absent");
        rawPaths.push(p);
      } catch {
        /* absent */
      }
    }
    rawPaths.sort();
    let rankedCount: number | null = null;
    if (rawPaths.length) {
      try {
        const payload = await rankEvidence(rawPaths, ctx.rankFn, minScore);
        await writeRankedEvidence(rankedPath, payload.inputCount, payload.candidates);
        rankedCount = payload.candidates.length;
      } catch (err: any) {
        if (!ctx.state.stop) {
          ctx.state.stop = { reason: "ranker-failure", detail: String(err?.message ?? err).slice(0, 200), at: isoNow() };
          ctx.state.coverage = "blocked";
          await saveState(ctx);
          await emitOnce(ctx, { type: "stop", reason: "ranker-failure" });
        }
      }
    }
    if (ctx.state.coverage === null || ctx.state.coverage === undefined) {
      const parts = Object.entries(ctx.state.partitions as Record<string, AnyDoc>);
      const blocked = parts.filter(([, p]) => p.status === "blocked").map(([id]) => id);
      const unresolved = parts.filter(([, p]) => p.status === "unresolved").map(([id]) => id);
      const pending = parts.filter(([, p]) => ["queued", "running"].includes(p.status)).map(([id]) => id);
      if (blocked.length) ctx.state.coverage = "blocked";
      else if (unresolved.length) ctx.state.coverage = "bounded";
      else if (pending.length || (ctx.state.queue as string[]).length) {
        ctx.state.coverage = "blocked";
        ctx.state.stop = { reason: "interrupted", detail: "partitions remain queued", at: isoNow() };
      } else {
        const leaves = parts.map(([, p]) => p).filter((p) => p.status !== "divided");
        if (leaves.length && leaves.every((p) => p.status === "covered")) ctx.state.coverage = "complete";
        else if (!leaves.length) {
          ctx.state.coverage = "blocked";
          ctx.state.stop = { reason: "interrupted", detail: "no leaf partitions", at: isoNow() };
        } else {
          ctx.state.coverage = "blocked";
          ctx.state.stop = { reason: "interrupted", detail: "leaf partitions are not all covered", at: isoNow() };
        }
      }
      await saveState(ctx);
    }
    const counts: Record<string, number> = {};
    const reasons: Record<string, number> = {};
    const unresolvedIds: string[] = [];
    for (const [pid, part] of Object.entries(ctx.state.partitions as Record<string, AnyDoc>)) {
      counts[part.status ?? "unknown"] = (counts[part.status ?? "unknown"] ?? 0) + 1;
      if (part.status === "unresolved") {
        unresolvedIds.push(pid);
        const r = part.unresolvedReason ?? "unknown";
        reasons[r] = (reasons[r] ?? 0) + 1;
      }
    }
    const rankedExists = (await existingPath(rankedPath)) !== null;
    await atomicWriteJson(partitionsPath, {
      baseQuery: base,
      coverage: ctx.state.coverage,
      stop: ctx.state.stop,
      unresolvedReasons: reasons,
      partitions: Object.keys(ctx.state.partitions as Record<string, AnyDoc>)
        .sort()
        .map((pid) => partitionSummaryRecord((ctx.state.partitions as Record<string, AnyDoc>)[pid]!)),
      artifacts: { state: statePath, rankedCandidates: rankedExists ? rankedPath : null, rawDirectory: rawDir },
    });
    return {
      code,
      summary: {
        coverage: ctx.state.coverage,
        baseQuery: base,
        adapterCalls: ctx.state.adapterCalls ?? 0,
        reusedCalls: ctx.state.reusedCalls ?? 0,
        partitions: Object.keys(ctx.state.partitions as Record<string, AnyDoc>).length,
        partitionCounts: counts,
        unresolvedCount: unresolvedIds.length,
        unresolvedReasons: reasons,
        stop: ctx.state.stop,
        uniqueCandidateCount: ctx.known.size,
        rankedCandidateCount: rankedCount,
        artifacts: {
          state: statePath,
          partitions: partitionsPath,
          events: eventsPath,
          rankedCandidates: rankedExists ? rankedPath : null,
          rawDirectory: rawDir,
        },
      },
    };
  }

  async function halt(reason: string, detail: string, part: AnyDoc | null, code = 0): Promise<ShodanRunResult> {
    ctx.state.stop = { reason, detail, afterPartition: part?.id ?? null, at: isoNow() };
    ctx.state.coverage = "blocked";
    await saveState(ctx);
    await emitOnce(ctx, { type: "stop", reason, partition: part?.id ?? null });
    return finish(code);
  }

  function recordCall(kind: "fresh" | "reused"): void {
    const field = kind === "fresh" ? "adapterCalls" : "reusedCalls";
    ctx.state[field] = Number(ctx.state[field] ?? 0) + 1;
    opsUsed += 1;
  }

  async function blockPartition(
    part: AnyDoc,
    cause: string,
    detail: string,
    options: { code?: number; errorName?: string; errorMessage?: string; emitCompleted?: boolean } = {},
  ): Promise<ShodanRunResult> {
    part.status = "blocked";
    part.error = { name: options.errorName ?? cause, message: options.errorMessage ?? detail };
    await saveState(ctx);
    if (options.emitCompleted !== false) {
      await emitOnce(ctx, { type: "partition-completed", partition: part.id, status: "blocked", cause });
    }
    return halt(cause, detail, part, options.code ?? 0);
  }

  let opsUsed = Number(ctx.state.adapterCalls ?? 0) + Number(ctx.state.reusedCalls ?? 0);

  async function callAdapter(part: AnyDoc, action: string, params: Record<string, Json>) {
    const key = ledgerKey(action, part.query, params, profile);
    const result = await gatedCall(ctx, key, action, part.query, params, () =>
      ctx.invoke(adapterId, action, { profile, query: part.query, ...params }),
    );
    recordCall(result.kind);
    return result;
  }

  while ((ctx.state.queue as string[]).length) {
    if (ctx.state.stop) break;
    const pid = (ctx.state.queue as string[])[0]!;
    const part = (ctx.state.partitions as Record<string, AnyDoc>)[pid];
    if (!part) {
      (ctx.state.queue as string[]).shift();
      continue;
    }
    if (["covered", "divided", "unresolved", "blocked"].includes(part.status)) {
      (ctx.state.queue as string[]).shift();
      await saveState(ctx);
      continue;
    }
    if (opsUsed >= maxQueries) return halt("max-queries", `reached max-queries=${maxQueries}`, part);
    if (queryBytes(part.query) > maxQueryBytes) {
      return halt("max-query-bytes", `partition query exceeds ${maxQueryBytes} UTF-8 bytes`, part);
    }
    part.status = "running";
    await saveState(ctx);

    const searchParams = { startPage: 1, pageCount: pages };
    let raw: Uint8Array;
    let doc: AnyDoc | null;
    try {
      const res = await callAdapter(part, "search-pages", searchParams);
      raw = res.raw;
      doc = res.doc;
    } catch (err: any) {
      const detail = String(err?.message ?? err).slice(0, 200);
      return blockPartition(part, "ledger-failure", detail, { code: 2, errorName: "LedgerError", emitCompleted: false });
    }
    const rawPath = join(rawDir, `${pid}.json`);
    await atomicWriteBytes(rawPath, raw!);
    part.raw = rawPath;
    await saveState(ctx);

    if (!doc || !doc.ok) {
      const { cause, detail } = classifyFailure(doc);
      return blockPartition(part, cause, detail);
    }
    const total = doc.totalResults;
    if (typeof total === "boolean" || typeof total !== "number" || !Number.isInteger(total) || total < 0) {
      return blockPartition(part, "schema-drift", "search-pages totalResults is not an integer");
    }
    const { keys } = dedupeResults(doc.results);
    for (const k of keys) {
      if (!ctx.known.has(k)) ctx.known.add(k);
    }
    ctx.state.knownKeys = [...ctx.known].sort();
    part.totalResults = total;
    part.uniqueCount = keys.length;
    await saveState(ctx);

    if (total <= keys.length) {
      part.status = "covered";
      (ctx.state.queue as string[]).shift();
      await saveState(ctx);
      await emitOnce(ctx, {
        type: "partition-completed",
        partition: pid,
        status: "covered",
        totalResults: total,
        uniqueCount: keys.length,
      });
      continue;
    }
    if (part.depth >= maxDepth) {
      return blockPartition(part, "max-depth", `partition ${pid} needs a split beyond max-depth=${maxDepth}`, {
        errorMessage: `partition needs a split beyond max-depth=${maxDepth}`,
      });
    }
    let chosenFacet: string | null = null;
    let chosenBuckets: Array<{ value: unknown; count: number }> = [];
    let stopHalt: { reason: string; detail: string } | null = null;
    for (const facet of facets) {
      if ((part.usedFacets ?? []).includes(facet)) continue;
      if (opsUsed >= maxQueries) {
        stopHalt = { reason: "max-queries", detail: `reached max-queries=${maxQueries}` };
        break;
      }
      const facetParams = { facet };
      let fdoc: AnyDoc | null;
      let fraw: Uint8Array;
      try {
        const res = await callAdapter(part, "facet", facetParams);
        fraw = res.raw;
        fdoc = res.doc;
      } catch (err: any) {
        const detail = String(err?.message ?? err).slice(0, 200);
        return blockPartition(part, "ledger-failure", detail, { code: 2, errorName: "LedgerError", emitCompleted: false });
      }
      await atomicWriteBytes(join(rawDir, `${pid}.facet-${facet}.json`), fraw!);
      await saveState(ctx);
      if (!fdoc || !fdoc.ok) {
        const { cause, detail } = classifyFailure(fdoc);
        return blockPartition(part, cause, detail);
      }
      const entries = parseFacetEntries(fdoc);
      if (!entries) {
        return blockPartition(part, "schema-drift", `facet ${facet} entries are unreadable`);
      }
      const positive = entries.filter((e) => e.count > 0);
      if (positive.length && part.status === "running") {
        part.facetEvidence = part.facetEvidence ?? [];
        part.facetEvidence.push({
          facet,
          buckets: [...positive].sort((a, b) => String(a.value).localeCompare(String(b.value))).map((b) => ({ value: b.value, count: b.count })),
        });
        await saveState(ctx);
      }
      const candidate = strictSplit(total, entries);
      if (!candidate) continue;
      let fits = true;
      for (const bucket of candidate) {
        const literal = encodeFilterValue(bucket.value);
        if (literal === null || queryBytes(childQuery(part.query, facet, literal)) > maxQueryBytes) {
          fits = false;
          break;
        }
      }
      if (!fits) continue;
      chosenFacet = facet;
      chosenBuckets = candidate;
      break;
    }
    if (stopHalt) return halt(stopHalt.reason, stopHalt.detail, part);
    if (!chosenFacet) {
      part.status = "unresolved";
      if (!part.unresolvedReason) part.unresolvedReason = "no-exhaustive-split";
      (ctx.state.queue as string[]).shift();
      await saveState(ctx);
      await emitOnce(ctx, {
        type: "partition-completed",
        partition: pid,
        status: "unresolved",
        cause: part.unresolvedReason,
        totalResults: total,
        uniqueCount: keys.length,
      });
      continue;
    }
    const ordered = [...chosenBuckets].sort((a, b) => String(a.value).localeCompare(String(b.value)));
    const childIds: string[] = [];
    for (const bucket of ordered) {
      const literal = encodeFilterValue(bucket.value)!;
      const cid = `p${ctx.state.nextPartition}`;
      ctx.state.nextPartition = Number(ctx.state.nextPartition) + 1;
      (ctx.state.partitions as Record<string, AnyDoc>)[cid] = queuedQueryEntry({
        id: cid,
        query: childQuery(part.query, chosenFacet!, literal),
        depth: Number(part.depth) + 1,
      }, {
        usedFacets: [...(part.usedFacets ?? []), chosenFacet!],
        children: [],
        uniqueCount: null,
        unresolvedReason: null,
        facetEvidence: [],
        parent: pid,
        splitFacet: chosenFacet!,
        splitCount: bucket.count,
      });
      childIds.push(cid);
      (ctx.state.queue as string[]).push(cid);
      await emitOnce(ctx, { type: "partition-prepared", partition: cid, depth: Number(part.depth) + 1 });
    }
    part.children = childIds;
    part.status = "divided";
    (ctx.state.queue as string[]).shift();
    await saveState(ctx);
    await emitOnce(ctx, { type: "split", partition: pid, status: "divided", childCount: childIds.length });
    await emitOnce(ctx, { type: "partition-completed", partition: pid, status: "divided", totalResults: total, uniqueCount: keys.length });
  }
  return finish();
}
