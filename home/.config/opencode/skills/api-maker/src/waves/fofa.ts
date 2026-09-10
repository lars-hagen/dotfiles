import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  atomicWriteBytes, atomicWriteJson, completeLedgerRequest, defaultRank, emitJsonlOnce, existingPath, isoNow,
  ledgerEvidencePath, ledgerEvent, ledgerPace, loadLedger, prepareWaveOutput, queuedQueryEntry, rankEvidence,
  readDoc, saveLedger, sha256Hex, startLedgerRequest, structuredErrorText, systemClock, validateWaveCommon,
  withLedgerLock, writeRankedEvidence,
  type AnyDoc, type Clock, type Json, type RankFn as SharedRankFn, type WaveContextBase, type WaveOptionsBase,
} from "./shared.ts";

export const FOFA_SIZES = [10, 20, 30, 40, 50] as const;
export const FOFA_TERMINAL = ["completed", "rate_limited", "plan_limited", "failed"] as const;
export const FOFA_LEDGER_VERSION = 2;
export const FOFA_STATE_VERSION = 2;
export const FOFA_PEEL_SIZE = 50;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PEEL_TERMINAL = new Set([
  "no-fids",
  "no-new-fids",
  "max-rounds",
  "max-exclusions",
  "query-bytes",
  "rate_limited",
  "plan_limited",
  "failed",
]);
const PEEL_RECOVERABLE = new Set(["zero-fresh", "ranker-failure"]);

export interface FofaPlanItem {
  id: string;
  query: string;
  size: number;
  parentId: string | null;
  reason: string;
}

export type RankFn = SharedRankFn;

export interface FofaPlanOptions extends WaveOptionsBase {
  plan: unknown;
  interval: number;
  maxQueries?: number | null;
  zeroFreshStop?: number;
}

export interface FofaPeelOptions extends WaveOptionsBase {
  peelQuery: string;
  interval: number;
  maxRounds?: number;
  maxExclusions?: number;
  maxQueryBytes?: number;
  zeroFreshStop?: number;
}

export interface FofaRunResult {
  code: number;
  summary: AnyDoc;
  error?: string;
}

export function validatePlanItems(raw: unknown): { records: FofaPlanItem[] } | { error: string } {
  const items = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as AnyDoc).queries : raw;
  if (!Array.isArray(items) || !items.length) {
    return { error: "plan must be a non-empty list of query records" };
  }
  const seen = new Set<string>();
  const records: FofaPlanItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as AnyDoc;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { error: `plan item ${i} must be an object` };
    }
    const id = item.id;
    const query = item.query;
    const size = item.size ?? 50;
    const parent = item.parentId ?? item.parent_id ?? null;
    const reason = item.reason ?? "";
    if (typeof id !== "string" || !ID_RE.test(id) || seen.has(id)) {
      return { error: `plan item ${i} has unsafe/non-unique id: ${JSON.stringify(id)}` };
    }
    seen.add(id);
    if (typeof query !== "string" || !query.trim()) {
      return { error: `plan item ${JSON.stringify(id)} has an empty query` };
    }
    if (typeof size === "boolean" || !(FOFA_SIZES as readonly number[]).includes(size)) {
      return { error: `plan item ${JSON.stringify(id)} has invalid size ${JSON.stringify(size)}` };
    }
    if (parent !== null && parent !== undefined && typeof parent !== "string") {
      return { error: `plan item ${JSON.stringify(id)} has a non-string parentId` };
    }
    if (typeof reason !== "string") {
      return { error: `plan item ${JSON.stringify(id)} has a non-string reason` };
    }
    records.push({ id, query, size, parentId: parent ?? null, reason: reason ?? "" });
  }
  return { records };
}

export function ledgerKey(query: string, size: number, profile: string): string {
  return sha256Hex(`${query.trim()}\x00${size}\x00${profile.trim()}`);
}

export function hasCode(doc: AnyDoc | null | undefined, code: string): boolean {
  if (!doc || typeof doc !== "object" || doc.ok) return false;
  return structuredErrorText(doc).includes(code);
}

function errorDict(doc: AnyDoc | null): AnyDoc {
  return doc && typeof doc.error === "object" && doc.error !== null ? doc.error : {};
}

export function ledgerErrorCategory(doc: AnyDoc | null): string | null {
  if (typeof doc !== "object" || doc === null) return "unreadable";
  if (doc.ok) return null;
  if (hasCode(doc, "45012")) return "rate_limited";
  if (hasCode(doc, "800004")) return "plan_limited";
  const err = doc.error;
  if (typeof err === "object" && err !== null && err.name) return String(err.name).slice(0, 80);
  return "adapter_error";
}

export function peelEscapeFid(fid: string): string {
  return fid.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function peelBuildQuery(base: string, excluded: string[]): string {
  if (!excluded.length) return base;
  return `(${base})${excluded.map((f) => ` && fid!="${peelEscapeFid(f)}"`).join("")}`;
}

export function peelHistogram(doc: AnyDoc | null): Record<string, number> {
  const counts: Record<string, number> = {};
  const results = doc?.results;
  if (!Array.isArray(results)) return counts;
  for (const row of results) {
    if (typeof row === "object" && row !== null && typeof (row as AnyDoc).fid === "string" && (row as AnyDoc).fid) {
      const fid = (row as AnyDoc).fid as string;
      counts[fid] = (counts[fid] ?? 0) + 1;
    }
  }
  return counts;
}

export function peelOrderNew(hist: Record<string, number>, excluded: Set<string>): string[] {
  return Object.keys(hist)
    .filter((f) => !excluded.has(f))
    .sort((a, b) => hist[b]! - hist[a]! || (a < b ? -1 : a > b ? 1 : 0));
}

export function peelRoundId(n: number): string {
  return `r${n}`;
}

interface Ctx extends WaveContextBase {
  zeroFreshStop: number;
}

async function saveState(ctx: Ctx): Promise<void> {
  await atomicWriteJson(ctx.statePath, ctx.state);
}

function blankPlanState(records: FofaPlanItem[], interval: number, profile: string): AnyDoc {
  const queries: Record<string, AnyDoc> = {};
  for (const item of records) {
    queries[item.id] = {
      ...queuedQueryEntry(
        { id: item.id, query: item.query, size: item.size, parentId: item.parentId, reason: item.reason },
        {
      attempts: 0,
      resultsCount: null,
      freshCandidates: null,
      startedAt: null,
      updatedAt: null,
      reused: false,
      ledgerKey: null,
        },
      ),
    };
  }
  return {
    version: FOFA_STATE_VERSION,
    mode: "plan",
    profile,
    planIds: records.map((r) => r.id),
    interval,
    lastStart: null,
    consecutiveZeroFresh: 0,
    knownCandidateIds: [],
    stop: null,
    queries,
  };
}

function blankPeelState(base: string, interval: number, maxRounds: number, maxExclusions: number, maxQueryBytes: number, profile: string): AnyDoc {
  return {
    version: FOFA_STATE_VERSION,
    mode: "peel",
    profile,
    baseQuery: base,
    size: FOFA_PEEL_SIZE,
    interval,
    maxRounds,
    maxExclusions,
    maxQueryBytes,
    planIds: [],
    queries: {},
    excluded: [],
    lastStart: null,
    consecutiveZeroFresh: 0,
    knownCandidateIds: [],
    stop: null,
  };
}

function peelRoundEntry(round: number, query: string, excludedBefore: string[]): AnyDoc {
  return queuedQueryEntry(
    {
      id: peelRoundId(round),
      query,
      size: FOFA_PEEL_SIZE,
      parentId: round === 1 ? null : peelRoundId(round - 1),
      reason: `peel-round-${round}`,
    },
    {
    attempts: 0,
    resultsCount: null,
    freshCandidates: null,
    startedAt: null,
    updatedAt: null,
    reused: false,
    ledgerKey: null,
    round,
    parentRound: round === 1 ? null : round - 1,
    excludedBefore: [...excludedBefore],
    fidHistogram: {},
    },
  );
}

async function readRawDoc(ref: unknown): Promise<AnyDoc | null> {
  if (typeof ref !== "string" || !ref) return null;
  try {
    const doc = await readDoc(ref);
    return doc;
  } catch {
    return null;
  }
}

async function doRanking(ctx: Ctx, entry: AnyDoc): Promise<string> {
  const rawPaths = (ctx.state.planIds as string[])
    .filter((qid) => ctx.state.queries[qid]?.status === "completed" && ctx.state.queries[qid]?.raw)
    .map((qid) => ctx.state.queries[qid].raw as string)
    .sort();
  const before = new Set((ctx.state.knownCandidateIds ?? []) as string[]);
  let ids: string[];
  let rankedCandidates: Array<{ candidateId: string; [key: string]: any }>;
  try {
    const ranked = await rankEvidence(rawPaths, ctx.rankFn, -100, true);
    rankedCandidates = ranked.candidates;
    ids = rankedCandidates.map((c) => c.candidateId).filter((id): id is string => typeof id === "string");
  } catch (err: any) {
    entry.freshCandidates = null;
    entry.error = { name: "RankerError", message: String(err?.message ?? err).slice(0, 200) };
    entry.updatedAt = isoNow();
    ctx.state.stop = { reason: "ranker-failure", afterQueryId: entry.id, at: isoNow() };
    await saveState(ctx);
    return "ranker-failed";
  }
  const after = new Set(ids);
  entry.freshCandidates = [...after].filter((id) => !before.has(id)).length;
  ctx.state.knownCandidateIds = [...after].sort();
  entry.error = null;
  await writeRankedEvidence(ctx.rankedPath, rawPaths.length, rankedCandidates!);
  ctx.state.consecutiveZeroFresh =
    entry.freshCandidates > 0 ? 0 : (ctx.state.consecutiveZeroFresh ?? 0) + 1;
  entry.updatedAt = isoNow();
  await saveState(ctx);
  if (ctx.zeroFreshStop > 0 && ctx.state.consecutiveZeroFresh >= ctx.zeroFreshStop) {
    ctx.state.stop = {
      reason: "zero-fresh",
      afterQueryId: entry.id,
      consecutiveZeroFresh: ctx.state.consecutiveZeroFresh,
      at: isoNow(),
    };
    for (const qid of ctx.state.planIds as string[]) {
      const q = ctx.state.queries[qid];
      if (q.status === "queued") {
        q.status = "stopped";
        q.updatedAt = ctx.state.stop.at;
      }
    }
    await saveState(ctx);
    return "stopped";
  }
  return "";
}

async function finalizeQuery(ctx: Ctx, entry: AnyDoc, doc: AnyDoc): Promise<string> {
  if (hasCode(doc, "800004")) {
    const err = errorDict(doc);
    entry.status = "plan_limited";
    entry.error = { name: err.name ?? "FofaPlanLimitError", message: String(err.message ?? "").slice(0, 200) };
  } else if (hasCode(doc, "45012")) {
    const err = errorDict(doc);
    entry.status = "rate_limited";
    entry.error = { name: err.name ?? "FofaRateLimitError", message: String(err.message ?? "").slice(0, 200) };
  } else if (!doc.ok) {
    const err = errorDict(doc);
    entry.status = "failed";
    entry.error = { name: err.name ?? "AdapterError", message: String(err.message ?? "").slice(0, 200) };
  } else {
    entry.status = "completed";
    entry.error = null;
    entry.totalResults = doc.totalResults ?? null;
    entry.resultsCount = doc.resultsCount ?? null;
    entry.updatedAt = isoNow();
    await saveState(ctx);
    return doRanking(ctx, entry);
  }
  entry.updatedAt = isoNow();
  await saveState(ctx);
  return "";
}

const fatalPrefix = "inspect the ledger and rerun with --refresh to repeat deliberately";

async function tryLedgerReuse(ctx: Ctx, entry: AnyDoc): Promise<{ action: "execute" } | { action: "reused"; flag: string } | { action: "fatal"; message: string }> {
  const key = ledgerKey(entry.query, entry.size, ctx.profile);
  if (ctx.refresh) return { action: "execute" };
  let rawBytes: Uint8Array;
  try {
    const reuse = await withLedgerLock(ctx.ledgerPath, async () => {
      const ledger = await loadLedger(ctx.ledgerPath, FOFA_LEDGER_VERSION);
      const req = ledger.requests[key];
      if (!req || ctx.refresh) return { kind: "execute" as const };
      if (req.status !== "completed") {
        return {
          kind: "fatal" as const,
          message: `ledger shows a prior request for ${JSON.stringify(entry.id)} (status ${JSON.stringify(req.status)}); ${fatalPrefix}`,
        };
      }
      if (!req.rawPath) {
        return { kind: "fatal" as const, message: `ledger entry for ${JSON.stringify(entry.id)} has no raw evidence; ${fatalPrefix}` };
      }
      let bytes: Uint8Array;
      try {
        bytes = await readFile(String(req.rawPath));
      } catch {
        return { kind: "fatal" as const, message: `ledger evidence for ${JSON.stringify(entry.id)} is missing or malformed; ${fatalPrefix}` };
      }
      let doc: unknown;
      try {
        doc = bytes.length && Buffer.from(bytes).toString("utf8").trim() ? JSON.parse(Buffer.from(bytes).toString("utf8")) : null;
      } catch {
        return { kind: "fatal" as const, message: `ledger evidence for ${JSON.stringify(entry.id)} is missing or malformed; ${fatalPrefix}` };
      }
      if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
        return { kind: "fatal" as const, message: `ledger evidence for ${JSON.stringify(entry.id)} is missing or malformed; ${fatalPrefix}` };
      }
      return { kind: "stage" as const, bytes };
    });
    if (reuse.kind === "execute") return { action: "execute" };
    if (reuse.kind === "fatal") return { action: "fatal", message: reuse.message };
    rawBytes = reuse.bytes;
  } catch (err: any) {
    return { action: "fatal", message: `ledger is malformed: ${err?.message ?? err}` };
  }
  let doc: AnyDoc;
  try {
    doc = JSON.parse(Buffer.from(rawBytes!).toString("utf8")) as AnyDoc;
  } catch {
    return { action: "fatal", message: `ledger evidence for ${JSON.stringify(entry.id)} is missing or malformed; ${fatalPrefix}` };
  }
  const rawPath = join(ctx.rawDir, `${entry.id}.json`);
  await atomicWriteBytes(rawPath, rawBytes!);
  try {
    await withLedgerLock(ctx.ledgerPath, async () => {
      const ledger = await loadLedger(ctx.ledgerPath, FOFA_LEDGER_VERSION);
      const req = ledger.requests[key];
      if (!req || req.status !== "completed") {
        throw new Error(
          `ledger shows a prior request for ${JSON.stringify(entry.id)} (status ${JSON.stringify(req?.status)}); ${fatalPrefix}`,
        );
      }
      let current: Uint8Array;
      try {
        current = await readFile(String(req.rawPath));
      } catch {
        throw new Error(`ledger evidence for ${JSON.stringify(entry.id)} is missing or malformed; ${fatalPrefix}`);
      }
      if (!Buffer.from(current).equals(Buffer.from(rawBytes!))) {
        throw new Error(`ledger evidence for ${JSON.stringify(entry.id)} changed during import; ${fatalPrefix}`);
      }
      ledger.events.push(ledgerEvent(ctx.clock.now(), "reuse", { key, query: entry.query.trim(), size: entry.size }));
      await saveLedger(ctx.ledgerPath, ledger);
    });
  } catch (err: any) {
    return { action: "fatal", message: String(err?.message ?? err) };
  }
  entry.raw = rawPath;
  entry.ledgerKey = key;
  entry.reused = true;
  entry.startedAt = isoNow();
  entry.updatedAt = entry.startedAt;
  await saveState(ctx);
  return { action: "reused", flag: await finalizeQuery(ctx, entry, doc!) };
}

async function invokeSearch(ctx: Ctx, query: string, size: number): Promise<{ doc: AnyDoc | null; rawText: string }> {
  let value: Json;
  try {
    value = await ctx.invoke("fofa-web", "search", {
      profile: ctx.profile,
      query,
      size,
    });
  } catch (err: any) {
    const doc = { ok: false, error: { name: "AdapterError", message: String(err?.message ?? err).slice(0, 200) } };
    return { doc: doc as AnyDoc, rawText: JSON.stringify(doc) };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { doc: null, rawText: typeof value === "string" ? value : JSON.stringify(value ?? null) };
  }
  return { doc: value as AnyDoc, rawText: JSON.stringify(value) };
}

async function attempt(ctx: Ctx, entry: AnyDoc): Promise<string> {
  entry.status = "running";
  entry.attempts += 1;
  entry.startedAt = isoNow();
  entry.updatedAt = entry.startedAt;
  entry.reused = false;
  entry.ledgerKey = ledgerKey(entry.query, entry.size, ctx.profile);
  await saveState(ctx);
  const key = entry.ledgerKey as string;
  type GateOut = { doc: AnyDoc | null; rawText: string } | { ledgerFatal: true };
  let outcome: GateOut;
  try {
    outcome = await withLedgerLock(ctx.ledgerPath, async () => {
      let ledger: AnyDoc;
      try {
        ledger = (await loadLedger(ctx.ledgerPath, FOFA_LEDGER_VERSION)) as unknown as AnyDoc;
      } catch (err: any) {
        entry.status = "failed";
        entry.error = { name: "LedgerError", message: String(err?.message ?? err).slice(0, 200) };
        entry.updatedAt = isoNow();
        await saveState(ctx);
        return { ledgerFatal: true as const };
      }
      const now = await ledgerPace(ledger as any, ctx.clock, ctx.interval);
      ledger.nextAllowedAt = Math.max(Number(ledger.nextAllowedAt ?? 0), now + ctx.interval);
      const fields = { key, query: entry.query.trim(), size: entry.size };
      const req = startLedgerRequest(ledger as any, key, fields, now, ctx.refresh ? "refresh-start" : "start");
      await saveLedger(ctx.ledgerPath, ledger as any);
      ctx.state.lastStart = now;
      await saveState(ctx);
      const result = await invokeSearch(ctx, entry.query, entry.size);
      const completedAt = ctx.clock.now();
      ledger.nextAllowedAt = Math.max(Number(ledger.nextAllowedAt ?? 0), completedAt + ctx.interval);
      const category = ledgerErrorCategory(result.doc);
      if (result.doc && typeof result.doc === "object") {
        const evPath = ledgerEvidencePath(ctx.ledgerPath, key);
        await atomicWriteBytes(evPath, result.rawText);
        const status =
          result.doc.ok ? "completed" : category === "rate_limited" ? "rate_limited" : category === "plan_limited" ? "plan_limited" : "failed";
        completeLedgerRequest(ledger as any, key, fields, completedAt, status, {
          resultsCount: result.doc.resultsCount ?? null,
          totalResults: result.doc.totalResults ?? null,
          errorCategory: category,
          rawPath: evPath,
        });
      } else {
        completeLedgerRequest(ledger as any, key, fields, completedAt, "failed", {
          resultsCount: null,
          totalResults: null,
          errorCategory: "unreadable",
          rawPath: null,
        });
      }
      await saveLedger(ctx.ledgerPath, ledger as any);
      return result;
    });
  } catch (err: any) {
    entry.status = "failed";
    entry.error = { name: "LedgerError", message: String(err?.message ?? err).slice(0, 200) };
    entry.updatedAt = isoNow();
    await saveState(ctx);
    return "ledger-fatal";
  }
  if ((outcome as AnyDoc).ledgerFatal) return "ledger-fatal";
  const { doc, rawText } = outcome as { doc: AnyDoc | null; rawText: string };
  if (doc && typeof doc === "object") {
    const rawPath = join(ctx.rawDir, `${entry.id}.json`);
    await atomicWriteBytes(rawPath, rawText);
    entry.raw = rawPath;
    await saveState(ctx);
    return finalizeQuery(ctx, entry, doc);
  }
  entry.updatedAt = isoNow();
  entry.status = "failed";
  entry.error = { name: "UnreadableAdapterResponse", message: rawText.slice(0, 200) || "adapter produced no JSON" };
  await saveState(ctx);
  return "";
}

async function recoverInterrupted(ctx: Ctx, qids: string[]): Promise<string> {
  let halt = "";
  for (const qid of qids) {
    const ent = ctx.state.queries[qid];
    if (ent.status !== "running" && ent.status !== "stopped") continue;
    let doc: AnyDoc | null = null;
    let found: string | null = null;
    const candidates = [ent.raw, join(ctx.rawDir, `${qid}.json`)].filter(Boolean) as string[];
    for (const cand of candidates) {
      const parsed = await readRawDoc(cand);
      if (parsed) {
        doc = parsed;
        found = cand;
        break;
      }
    }
    if (doc && found) {
      ent.raw = found;
      await saveState(ctx);
      halt = await finalizeQuery(ctx, ent, doc);
      if (halt) break;
    } else {
      ent.status = "queued";
      ent.updatedAt = isoNow();
    }
  }
  if (!halt) {
    for (const qid of qids) {
      const ent = ctx.state.queries[qid];
      const needsRerank =
        ent.status === "completed" &&
        (ent.freshCandidates === null || ent.freshCandidates === undefined || ent.error?.name === "RankerError");
      if (!needsRerank || !ent.raw) continue;
      if (!(await readRawDoc(ent.raw))) continue;
      halt = await doRanking(ctx, ent);
      if (halt) break;
    }
  }
  return halt;
}

export async function runFofaPlan(opts: FofaPlanOptions): Promise<FofaRunResult> {
  const clock = opts.clock ?? systemClock;
  const profile = (opts.profile ?? "default").trim();
  const interval = opts.interval;
  const zeroFreshStop = opts.zeroFreshStop ?? 2;
  const maxQueries = opts.maxQueries ?? null;
  const commonError = validateWaveCommon(profile, interval, zeroFreshStop);
  if (commonError) return { code: 2, summary: {}, error: commonError };
  if (maxQueries !== null && maxQueries !== undefined && maxQueries < 1) {
    return { code: 2, summary: {}, error: "max-queries must be a positive bounded integer" };
  }
  const plan = validatePlanItems(opts.plan);
  if ("error" in plan) return { code: 2, summary: {}, error: plan.error };
  const records = plan.records;
  const limit = maxQueries ?? records.length;

  const outDir = opts.outDir;
  let rawDir: string, statePath: string, rankedPath: string;
  try {
    ({ rawDir, statePath, rankedPath } = await prepareWaveOutput(outDir, opts.restart ? [join(outDir, "state.json")] : [], [
      join(opts.ledgerPath.replace(/\/[^/]+$/, "") || ".", ""),
    ]));
  } catch (err: any) {
    return { code: 2, summary: {}, error: `cannot create output directory: ${err?.message ?? err}` };
  }
  const ctx: Ctx = {
    rawDir,
    statePath,
    rankedPath,
    ledgerPath: opts.ledgerPath,
    profile,
    interval,
    zeroFreshStop,
    refresh: opts.refresh ?? false,
    invoke: opts.invoke,
    rankFn: opts.rankFn ?? defaultRank,
    clock,
    state: blankPlanState(records, interval, profile),
  };

  let resumeHalt = "";
  let existing: AnyDoc | null = null;
  try {
    existing = await readDoc(statePath);
  } catch {
    return { code: 2, summary: {}, error: "existing state does not match this plan; rerun with --restart or the original plan" };
  }
  if (existing) {
    try {
      if ((existing.mode ?? "plan") !== "plan") throw new Error("mode");
      if (existing.version !== FOFA_STATE_VERSION || existing.profile !== profile) throw new Error("profile");
      const ids = new Set(Object.keys(existing.queries ?? {}));
      if (ids.size !== records.length || !records.every((r) => ids.has(r.id))) throw new Error("ids");
      if (JSON.stringify(existing.planIds) !== JSON.stringify(records.map((r) => r.id))) throw new Error("order");
      for (const item of records) {
        const s = existing.queries[item.id];
        if (s.query !== item.query || s.size !== item.size || (s.parentId ?? null) !== item.parentId || (s.reason ?? "") !== item.reason) {
          throw new Error("content");
        }
      }
    } catch {
      return { code: 2, summary: {}, error: "existing state does not match this plan; rerun with --restart or the original plan" };
    }
    ctx.state = existing;
    let recovered = 0;
    if (typeof ctx.state.stop === "object" && ctx.state.stop !== null && ctx.state.stop.reason === "zero-fresh") {
      ctx.state.consecutiveZeroFresh = 0;
    }
    if (ctx.state.stop) {
      ctx.state.stop = null;
      recovered += 1;
    }
    await saveState(ctx);
    resumeHalt = await recoverInterrupted(ctx, [...ctx.state.planIds]);
    if (resumeHalt) {
      for (const qid of ctx.state.planIds as string[]) {
        const ent = ctx.state.queries[qid];
        if (ent.status === "running" || ent.status === "stopped") {
          ent.status = "queued";
          ent.updatedAt = isoNow();
        }
      }
    }
    await saveState(ctx);
    void recovered;
  } else {
    await saveState(ctx);
  }

  let ran = 0;
  if (!resumeHalt) {
    for (const qid of ctx.state.planIds as string[]) {
      if (ran >= limit) break;
      const entry = ctx.state.queries[qid];
      if ((FOFA_TERMINAL as readonly string[]).includes(entry.status)) continue;
      const reuse = await tryLedgerReuse(ctx, entry);
      if (reuse.action === "fatal") return { code: 2, summary: {}, error: reuse.message };
      if (reuse.action === "reused") {
        ran += 1;
        if (reuse.flag) break;
        continue;
      }
      const flag = await attempt(ctx, entry);
      if (flag === "ledger-fatal") {
        await saveState(ctx);
        return { code: 2, summary: {}, error: "ledger is malformed; inspect the ledger file and rerun with a valid ledger" };
      }
      if (flag) break;
      ran += 1;
    }
  }
  await saveState(ctx);
  const counts: Record<string, number> = {};
  for (const qid of ctx.state.planIds as string[]) {
    const s = ctx.state.queries[qid].status as string;
    counts[s] = (counts[s] ?? 0) + 1;
  }
  const ranked = await existingPath(rankedPath);
  return { code: 0, summary: { out: outDir, counts, stop: ctx.state.stop, ranked } };
}

// ---------------------------------------------------------------- peel ---

async function peelEmitOnce(eventsPath: string, clock: Clock, event: AnyDoc): Promise<void> {
  await emitJsonlOnce(eventsPath, clock, event, (p, current) => {
    if (p.type !== current.type) return false;
    if (current.type === "round-prepared" || current.type === "round-completed") {
      return p.queryId === current.queryId && (current.type !== "round-completed" || p.status === current.status);
    }
    return current.type === "stop" && p.reason === current.reason && p.afterRound === current.afterRound;
  }, true);
}

function peelCompleteEvent(entry: AnyDoc, hist: Record<string, number>, added: string[]): AnyDoc {
  return {
    type: "round-completed",
    round: entry.round,
    queryId: entry.id,
    status: entry.status,
    resultsCount: entry.resultsCount,
    freshCandidates: entry.freshCandidates,
    observedFids: Object.keys(hist).length,
    newFids: added,
  };
}

function peelStopEvent(reason: string, entry: AnyDoc | null): AnyDoc {
  return {
    type: "stop",
    reason,
    afterRound: entry?.round ?? null,
    afterQueryId: entry?.id ?? null,
  };
}

async function peelPrepare(
  ctx: Ctx,
  eventsPath: string,
  base: string,
  round: number,
  excluded: string[],
): Promise<AnyDoc> {
  const query = round === 1 ? base : peelBuildQuery(base, excluded);
  const entry = peelRoundEntry(round, query, excluded);
  (ctx.state.planIds as string[]).push(entry.id);
  ctx.state.queries[entry.id] = entry;
  await saveState(ctx);
  await peelEmitOnce(eventsPath, ctx.clock, {
    type: "round-prepared",
    round,
    queryId: entry.id,
    query,
    parentRound: entry.parentRound,
    excludedBefore: [...excluded],
  });
  return entry;
}

function peelDecideAfter(state: AnyDoc, entry: AnyDoc, hist?: Record<string, number>): string | null {
  const h = hist ?? entry.fidHistogram ?? {};
  if (!Object.keys(h).length) return "no-fids";
  if (Number(entry.round ?? 0) >= Number(state.maxRounds ?? 0)) return "max-rounds";
  const ordered = peelOrderNew(h, new Set(state.excluded ?? []));
  if (!ordered.length) return "no-new-fids";
  const base = state.baseQuery as string;
  const maxEx = Number(state.maxExclusions ?? 0);
  const maxBytes = Number(state.maxQueryBytes ?? 0);
  const accum: string[] = [];
  for (const fid of ordered) {
    if ((state.excluded as string[]).length + accum.length + 1 > maxEx) break;
    const candidate = peelBuildQuery(base, [...(state.excluded as string[]), ...accum, fid]);
    if (Buffer.byteLength(candidate, "utf8") > maxBytes) break;
    accum.push(fid);
  }
  if (accum.length) return null;
  if ((state.excluded as string[]).length >= maxEx) return "max-exclusions";
  return "query-bytes";
}

async function peelPrepareNext(ctx: Ctx, eventsPath: string, base: string, entry: AnyDoc): Promise<AnyDoc> {
  const hist = entry.fidHistogram ?? {};
  const ordered = peelOrderNew(hist, new Set(ctx.state.excluded ?? []));
  const accum: string[] = [];
  for (const fid of ordered) {
    if ((ctx.state.excluded as string[]).length + accum.length + 1 > Number(ctx.state.maxExclusions)) break;
    const candidate = peelBuildQuery(base, [...(ctx.state.excluded as string[]), ...accum, fid]);
    if (Buffer.byteLength(candidate, "utf8") > Number(ctx.state.maxQueryBytes)) break;
    accum.push(fid);
  }
  (ctx.state.excluded as string[]).push(...accum);
  return peelPrepare(ctx, eventsPath, base, Number(entry.round ?? 0) + 1, [...ctx.state.excluded]);
}

async function peelSummary(ctx: Ctx, outDir: string): Promise<AnyDoc> {
  await saveState(ctx);
  const counts: Record<string, number> = {};
  for (const qid of (ctx.state.planIds ?? []) as string[]) {
    const s = ctx.state.queries[qid].status as string;
    counts[s] = (counts[s] ?? 0) + 1;
  }
  const planIds = (ctx.state.planIds ?? []) as string[];
  const last = planIds.length ? ctx.state.queries[planIds[planIds.length - 1]!] : null;
  const stopReason = ctx.state.stop?.reason ?? null;
  const lastTotal = last?.totalResults ?? null;
  const lastCount = last?.resultsCount ?? null;
  const exhausted =
    stopReason === "no-fids" && typeof lastTotal === "number" && typeof lastCount === "number" && lastTotal <= lastCount;
  const ranked = await existingPath(ctx.rankedPath);
  return {
    out: outDir,
    mode: "peel",
    baseQuery: ctx.state.baseQuery,
    rounds: planIds.length,
    mappedFidCount: (ctx.state.excluded as string[]).length,
    uniqueCandidateCount: (ctx.state.knownCandidateIds as string[]).length,
    counts,
    stop: ctx.state.stop,
    coverage: {
      fidClustersExhausted: exhausted,
      residualResultCount: exhausted ? lastTotal : null,
      residualKind: exhausted ? (lastTotal === 0 ? "none" : "fidless-only") : null,
    },
    lastRound: last
      ? {
          id: last.id,
          totalResults: lastTotal,
          resultsCount: lastCount,
          freshCandidates: last.freshCandidates,
          fidCount: Object.keys(last.fidHistogram ?? {}).length,
        }
      : null,
    artifacts: {
      state: join(outDir, "state.json"),
      rankedCandidates: ranked,
      rawDirectory: join(outDir, "raw"),
    },
  };
}

export async function runFofaPeel(opts: FofaPeelOptions): Promise<FofaRunResult> {
  const clock = opts.clock ?? systemClock;
  const profile = (opts.profile ?? "default").trim();
  const interval = opts.interval;
  const maxRounds = opts.maxRounds ?? 3;
  const maxExclusions = opts.maxExclusions ?? 20;
  const maxQueryBytes = opts.maxQueryBytes ?? 3000;
  const zeroFreshStop = opts.zeroFreshStop ?? 2;
  const base = (opts.peelQuery ?? "").trim();
  const commonError = validateWaveCommon(profile, interval, zeroFreshStop);
  if (commonError) return { code: 2, summary: {}, error: commonError };
  if (!(maxRounds >= 1 && maxRounds <= 25)) return { code: 2, summary: {}, error: "max-rounds must be a positive bounded integer (1-25)" };
  if (!(maxExclusions >= 1 && maxExclusions <= 200)) {
    return { code: 2, summary: {}, error: "max-exclusions must be a positive bounded integer (1-200)" };
  }
  if (!(maxQueryBytes >= 1 && maxQueryBytes <= 10000)) {
    return { code: 2, summary: {}, error: "max-query-bytes must be a positive bounded integer (1-10000)" };
  }
  if (!base) return { code: 2, summary: {}, error: "peel-query must be a non-empty query" };
  if (Buffer.byteLength(base, "utf8") > maxQueryBytes) {
    return { code: 2, summary: {}, error: "peel-query already exceeds max-query-bytes" };
  }

  const outDir = opts.outDir;
  let rawDir: string, statePath: string, rankedPath: string;
  const eventsPath = join(outDir, "peel-events.jsonl");
  try {
    ({ rawDir, statePath, rankedPath } = await prepareWaveOutput(outDir, opts.restart ? [join(outDir, "state.json"), eventsPath] : []));
  } catch (err: any) {
    return { code: 2, summary: {}, error: `cannot create output directory: ${err?.message ?? err}` };
  }
  const ctx: Ctx = {
    rawDir,
    statePath,
    rankedPath,
    ledgerPath: opts.ledgerPath,
    profile,
    interval,
    zeroFreshStop,
    refresh: opts.refresh ?? false,
    invoke: opts.invoke,
    rankFn: opts.rankFn ?? defaultRank,
    clock,
    state: blankPeelState(base, interval, maxRounds, maxExclusions, maxQueryBytes, profile),
  };

  let existing: AnyDoc | null = null;
  try {
    existing = await readDoc(statePath);
  } catch {
    return { code: 2, summary: {}, error: "existing state does not match this peel; rerun with --restart or the original query and bounds" };
  }
  if (existing) {
    try {
      if (existing.mode !== "peel") throw new Error("mode");
      if (existing.version !== FOFA_STATE_VERSION || existing.profile !== profile) throw new Error("profile");
      if (existing.baseQuery !== base) throw new Error("base");
      if ((existing.size ?? FOFA_PEEL_SIZE) !== FOFA_PEEL_SIZE) throw new Error("size");
      if (existing.maxRounds !== maxRounds || existing.maxExclusions !== maxExclusions || existing.maxQueryBytes !== maxQueryBytes) {
        throw new Error("bounds");
      }
      if (!Array.isArray(existing.planIds) || typeof existing.queries !== "object") throw new Error("shape");
      if (!Array.isArray(existing.excluded)) throw new Error("shape");
      (existing.planIds as string[]).forEach((qid, i) => {
        const ent = existing!.queries[qid];
        if (ent.id !== qid || ent.round !== i + 1 || ent.size !== FOFA_PEEL_SIZE) throw new Error("round");
        if (ent.query !== peelBuildQuery(base, ent.excludedBefore ?? [])) throw new Error("query");
      });
      if (existing.planIds.length) {
        const lastQ = existing.queries[existing.planIds[existing.planIds.length - 1]!];
        if (JSON.stringify(existing.excluded) !== JSON.stringify(lastQ.excludedBefore ?? [])) throw new Error("excluded");
      }
    } catch {
      return { code: 2, summary: {}, error: "existing state does not match this peel; rerun with --restart or the original query and bounds" };
    }
    ctx.state = existing;
    let recovered = 0;
    const stop = ctx.state.stop;
    if (stop && typeof stop === "object") {
      const reason = stop.reason as string;
      if (reason === "zero-fresh") {
        ctx.state.consecutiveZeroFresh = 0;
      }
      if (reason === "failed" && ctx.refresh) {
        const failedEntry = ctx.state.queries[stop.afterQueryId];
        if (typeof failedEntry !== "object" || failedEntry === null || failedEntry.status !== "failed") {
          return { code: 2, summary: {}, error: "failed peel state does not identify a failed round; rerun with --restart" };
        }
        Object.assign(failedEntry, {
          status: "queued",
          totalResults: null,
          resultsCount: null,
          raw: null,
          freshCandidates: null,
          error: null,
          reused: false,
          ledgerKey: null,
          fidHistogram: {},
        });
        failedEntry.updatedAt = isoNow();
        ctx.state.stop = null;
        recovered += 1;
      } else if (PEEL_RECOVERABLE.has(reason)) {
        ctx.state.stop = null;
        recovered += 1;
      } else if (PEEL_TERMINAL.has(reason)) {
        await saveState(ctx);
        return { code: 0, summary: await peelSummary(ctx, outDir) };
      } else {
        return { code: 2, summary: {}, error: "existing state has an unknown stop reason; rerun with --restart" };
      }
    }
    await saveState(ctx);
    let resumeHalt = "";
    for (const qid of [...(ctx.state.planIds as string[])]) {
      const ent = ctx.state.queries[qid];
      if (ent.status !== "running" && ent.status !== "stopped") continue;
      const doc = await readRawDoc(ent.raw ?? join(rawDir, `${qid}.json`));
      const withFile = ent.raw ?? join(rawDir, `${qid}.json`);
      if (doc) {
        ent.raw = withFile;
        await saveState(ctx);
        const flag = await finalizeQuery(ctx, ent, doc);
        const hist = ent.status === "completed" ? peelHistogram(doc) : {};
        ent.fidHistogram = hist;
        await saveState(ctx);
        await peelEmitOnce(eventsPath, clock, peelCompleteEvent(ent, hist, peelOrderNew(hist, new Set(ent.excludedBefore ?? []))));
        recovered += 1;
        if (flag) {
          resumeHalt = flag;
          break;
        }
      } else {
        ent.status = "queued";
        ent.updatedAt = isoNow();
        recovered += 1;
      }
    }
    if (!resumeHalt) {
      for (const qid of [...(ctx.state.planIds as string[])]) {
        const ent = ctx.state.queries[qid];
        const needsRerank =
          ent.status === "completed" && (ent.freshCandidates === null || ent.freshCandidates === undefined || ent.error?.name === "RankerError");
        if (!needsRerank || !ent.raw) continue;
        if (!(await readRawDoc(ent.raw))) continue;
        const flag = await doRanking(ctx, ent);
        ent.fidHistogram = peelHistogram((await readRawDoc(ent.raw)) ?? null);
        await saveState(ctx);
        recovered += 1;
        if (flag) {
          resumeHalt = flag;
          break;
        }
      }
    }
    if (resumeHalt) {
      for (const qid of ctx.state.planIds as string[]) {
        const ent = ctx.state.queries[qid];
        if (ent.status === "running" || ent.status === "stopped") {
          ent.status = "queued";
          ent.updatedAt = isoNow();
        }
      }
      await saveState(ctx);
      if (resumeHalt === "ranker-failed" || resumeHalt === "stopped") {
        const planIds = ctx.state.planIds as string[];
        const last = planIds.length ? ctx.state.queries[planIds[planIds.length - 1]!] : null;
        const reason = resumeHalt === "ranker-failed" ? "ranker-failure" : (ctx.state.stop?.reason ?? "zero-fresh");
        if (!ctx.state.stop) {
          ctx.state.stop = { reason, afterQueryId: last?.id ?? null, afterRound: last?.round ?? null, at: isoNow() };
          await saveState(ctx);
        }
        await peelEmitOnce(eventsPath, clock, peelStopEvent(reason, last));
      }
      return { code: 0, summary: await peelSummary(ctx, outDir) };
    }
    await saveState(ctx);
    void recovered;
    if (typeof ctx.state.stop === "object" && ctx.state.stop !== null && PEEL_TERMINAL.has(ctx.state.stop.reason)) {
      return { code: 0, summary: await peelSummary(ctx, outDir) };
    }
  } else {
    await saveState(ctx);
    await peelPrepare(ctx, eventsPath, base, 1, []);
  }

  for (;;) {
    const queued = (ctx.state.planIds as string[]).filter((qid) => ctx.state.queries[qid].status === "queued");
    if (!queued.length) {
      const planIds = ctx.state.planIds as string[];
      const last = planIds.length ? ctx.state.queries[planIds[planIds.length - 1]!] : null;
      if (!last) {
        await peelPrepare(ctx, eventsPath, base, 1, []);
        continue;
      }
      if (ctx.state.stop && typeof ctx.state.stop === "object") break;
      const reason = peelDecideAfter(ctx.state, last);
      if (reason === null) {
        await peelPrepareNext(ctx, eventsPath, base, last);
        continue;
      }
      ctx.state.stop = { reason, afterQueryId: last.id, afterRound: last.round, at: isoNow() };
      await saveState(ctx);
      await peelEmitOnce(eventsPath, clock, peelStopEvent(reason, last));
      break;
    }
    const entry = ctx.state.queries[queued[0]!];
    const reuse = await tryLedgerReuse(ctx, entry);
    if (reuse.action === "fatal") return { code: 2, summary: {}, error: reuse.message };
    let flag = reuse.action === "reused" ? reuse.flag : await attempt(ctx, entry);
    if (flag === "ledger-fatal") {
      await saveState(ctx);
      return { code: 2, summary: {}, error: "ledger is malformed; inspect the ledger file and rerun with a valid ledger" };
    }
    const doc = await readRawDoc(entry.raw);
    const hist = doc ? peelHistogram(doc) : {};
    if (entry.status === "completed") {
      entry.fidHistogram = hist;
      await saveState(ctx);
    }
    const added = peelOrderNew(hist, new Set(entry.excludedBefore ?? []));
    await peelEmitOnce(eventsPath, clock, peelCompleteEvent(entry, hist, added));
    if (entry.status !== "completed") {
      const reason = entry.status === "rate_limited" ? "rate_limited" : entry.status === "plan_limited" ? "plan_limited" : "failed";
      ctx.state.stop = { reason, afterQueryId: entry.id, afterRound: entry.round, at: isoNow() };
      await saveState(ctx);
      await peelEmitOnce(eventsPath, clock, peelStopEvent(reason, entry));
      break;
    }
    if (flag === "ranker-failed" || flag === "stopped") {
      const stop = ctx.state.stop ?? {};
      stop.afterRound = entry.round;
      ctx.state.stop = stop;
      await saveState(ctx);
      await peelEmitOnce(eventsPath, clock, peelStopEvent(stop.reason ?? (flag === "ranker-failed" ? "ranker-failure" : "zero-fresh"), entry));
      break;
    }
    const reason = peelDecideAfter(ctx.state, entry, hist);
    if (reason !== null) {
      ctx.state.stop = { reason, afterQueryId: entry.id, afterRound: entry.round, at: isoNow() };
      await saveState(ctx);
      await peelEmitOnce(eventsPath, clock, peelStopEvent(reason, entry));
      break;
    }
    await peelPrepareNext(ctx, eventsPath, base, entry);
  }
  return { code: 0, summary: await peelSummary(ctx, outDir) };
}
