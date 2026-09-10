import { createHash, randomBytes } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { rankDocuments, type RankInput } from "./rank.ts";

export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

export type AnyDoc = Record<string, any>;

/** Adapter id + action + args -> JSON-like result. Waves never touch CLI or processes. */
export type AdapterInvoker = (
  adapterId: string,
  action: string,
  params: Record<string, Json>,
) => Promise<Json>;

export interface Clock {
  now(): number;
  sleep(seconds: number): Promise<void> | void;
}

export const systemClock: Clock = {
  now: () => Date.now() / 1000,
  sleep: (s: number) => new Promise((r) => setTimeout(r, s * 1000)),
};

export type RankFn = (inputs: RankInput[], minScore: number) => {
  candidates: Array<{ candidateId: string; [key: string]: any }>;
};

export const defaultRank: RankFn = (inputs, minScore) => ({
  candidates: rankDocuments(inputs, minScore).candidates,
});

export interface WaveOptionsBase {
  outDir: string; profile?: string; ledgerPath: string;
  refresh?: boolean; restart?: boolean;
  invoke: AdapterInvoker; rankFn?: RankFn; clock?: Clock;
}

export interface WaveContextBase {
  rawDir: string; statePath: string; rankedPath: string; ledgerPath: string;
  profile: string; interval: number; refresh: boolean;
  invoke: AdapterInvoker; rankFn: RankFn; clock: Clock; state: AnyDoc;
}

export function isoNow(): string {
  return new Date().toISOString();
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function queryBytes(query: string): number {
  return Buffer.byteLength(query, "utf8");
}

export function structuredErrorText(doc: AnyDoc | null): string {
  if (!doc || typeof doc !== "object") return "";
  const parts: string[] = [];
  const err = doc.error;
  if (typeof err === "object" && err !== null) {
    parts.push(String(err.name ?? ""), String(err.message ?? ""));
  } else if (typeof err === "string") parts.push(err);
  for (const key of ["notice", "stopReason", "message"]) {
    if (typeof doc[key] === "string") parts.push(doc[key]);
  }
  return parts.join(" ");
}

export function validateWaveCommon(profile: string, interval: number, zeroFreshStop?: number): string | null {
  if (!profile) return "profile must be a non-empty profile name";
  if (!interval || interval <= 0) return "interval must be positive";
  if (zeroFreshStop !== undefined && zeroFreshStop < 0) return "zero-fresh-stop must be 0 or greater";
  return null;
}

export function queuedQueryEntry(identity: AnyDoc, details: AnyDoc = {}): AnyDoc {
  return { ...identity, status: "queued", ...details, totalResults: null, raw: null, error: null };
}

export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await chmod(path, 0o700);
}

export interface WavePaths {
  outDir: string;
  rawDir: string;
  statePath: string;
  rankedPath: string;
}

export async function prepareWaveOutput(outDir: string, restartPaths: string[] = [], extraDirs: string[] = []): Promise<WavePaths> {
  const paths = {
    outDir,
    rawDir: join(outDir, "raw"),
    statePath: join(outDir, "state.json"),
    rankedPath: join(outDir, "ranked-candidates.json"),
  };
  await ensureDir(outDir);
  await ensureDir(paths.rawDir);
  for (const path of extraDirs) await ensureDir(path);
  for (const path of restartPaths) {
    try {
      await unlink(path);
    } catch {
      /* absent */
    }
  }
  return paths;
}

export async function existingPath(path: string): Promise<string | null> {
  try {
    await stat(path);
    return path;
  } catch {
    return null;
  }
}

function tmpPath(path: string): string {
  return `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
}

export async function atomicWriteBytes(path: string, data: Uint8Array | string): Promise<void> {
  const tmp = tmpPath(path);
  await writeFile(tmp, data);
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

export async function atomicWriteJson(path: string, payload: unknown): Promise<void> {
  await atomicWriteBytes(path, JSON.stringify(payload, null, 2) + "\n");
}

export async function appendJsonl(path: string, event: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, JSON.stringify(event) + "\n");
  try {
    await chmod(path, 0o600);
  } catch {
    /* best effort */
  }
}

export function eventWithTimestamp(clock: Clock, event: AnyDoc): AnyDoc {
  return { at: clock.now(), atIso: isoNow(), ...event };
}

export async function emitJsonlOnce(
  path: string, clock: Clock, event: AnyDoc, duplicate: (prior: AnyDoc, event: AnyDoc) => boolean, suppressOnReadError = false,
): Promise<void> {
  const timestamped = eventWithTimestamp(clock, event);
  try {
    const prior = await readFile(path, "utf8");
    for (const line of prior.split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && duplicate(parsed as AnyDoc, timestamped)) return;
    }
  } catch (err: any) {
    if (suppressOnReadError && err?.code !== "ENOENT") return;
  }
  await appendJsonl(path, timestamped);
}

/** Null when missing. Throws Error("...malformed...") on bad JSON or non-object. */
export async function readDoc(path: string): Promise<AnyDoc | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  let doc: unknown;
  try {
    doc = text.trim() ? JSON.parse(text) : null;
  } catch (err: any) {
    throw new Error(`state is malformed: ${err?.message ?? err}`);
  }
  if (doc === null) return null;
  if (typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("state is malformed: not an object");
  }
  return doc as AnyDoc;
}

export async function rankEvidence(
  rawPaths: string[], rankFn: RankFn, minScore: number, requireEveryInput = false,
): Promise<{ candidates: Array<{ candidateId: string; [key: string]: any }>; inputCount: number }> {
  const inputs: RankInput[] = [];
  for (const path of rawPaths) {
    let doc: AnyDoc | null;
    if (requireEveryInput) {
      try {
        doc = await readDoc(path);
      } catch {
        doc = null;
      }
      if (!doc) throw new Error(`raw evidence is missing or malformed: ${path}`);
    } else {
      doc = await readDoc(path);
    }
    if (doc) inputs.push({ source: path, doc: doc as Json });
  }
  const payload = rankFn(inputs, minScore);
  return { candidates: payload.candidates, inputCount: inputs.length };
}

export async function writeRankedEvidence(
  path: string, inputCount: number, candidates: Array<{ candidateId: string; [key: string]: any }>,
): Promise<void> {
  await atomicWriteJson(path, { generatedAt: isoNow(), inputCount, candidateCount: candidates.length, inputErrors: [], candidates });
}

export function ledgerLockKey(ledgerPath: string): string {
  return ledgerPath;
}

const chains = new Map<string, Promise<void>>();

/** In-process exclusive chain per ledger path. Callers hold it across gated adapter calls. */
export async function withLedgerLock<T>(ledgerPath: string, fn: () => Promise<T>): Promise<T> {
  const key = ledgerLockKey(ledgerPath);
  const prev = chains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const cur = new Promise<void>((r) => {
    release = r;
  });
  chains.set(key, prev.then(() => cur));
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export interface LedgerDoc {
  version: number;
  nextAllowedAt: number | null;
  requests: Record<string, AnyDoc>;
  events: AnyDoc[];
}

export function blankLedger(version: number): LedgerDoc {
  return { version, nextAllowedAt: null, requests: {}, events: [] };
}

export function ledgerEvent(at: number, type: string, fields: AnyDoc): AnyDoc {
  return { at, atIso: isoNow(), type, ...fields };
}

export function startLedgerRequest(ledger: LedgerDoc, key: string, fields: AnyDoc, at: number, eventType: string): AnyDoc {
  const request = ledger.requests[key] ?? {};
  Object.assign(request, fields, {
    status: "running",
    attempts: Number(request.attempts ?? 0) + 1,
    startedAt: at,
    startedAtIso: isoNow(),
    completedAt: null,
  });
  ledger.requests[key] = request;
  ledger.events.push(ledgerEvent(at, eventType, fields));
  return request;
}

export function completeLedgerRequest(ledger: LedgerDoc, key: string, fields: AnyDoc, at: number, status: string, result: AnyDoc): void {
  Object.assign(ledger.requests[key] ?? {}, fields, result, {
    status,
    completedAt: at,
    completedAtIso: isoNow(),
  });
  ledger.events.push(ledgerEvent(at, "complete", { ...fields, status }));
}

/** Missing file -> blank. Throws Error("ledger is malformed...") fail-closed otherwise. */
export async function loadLedger(ledgerPath: string, version: number): Promise<LedgerDoc> {
  let text: string;
  try {
    text = await readFile(ledgerPath, "utf8");
  } catch (err: any) {
    if (err?.code === "ENOENT") return blankLedger(version);
    throw err;
  }
  let data: unknown;
  try {
    data = text.trim() ? JSON.parse(text) : blankLedger(version);
  } catch (err: any) {
    throw new Error(`ledger is malformed: ${err?.message ?? err}`);
  }
  const doc = data as AnyDoc;
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw new Error("ledger is malformed: not an object");
  }
  if (doc.version !== version) throw new Error("ledger version mismatch");
  if (doc.nextAllowedAt === undefined) doc.nextAllowedAt = null;
  if (doc.requests === undefined) doc.requests = {};
  if (doc.events === undefined) doc.events = [];
  if (typeof doc.requests !== "object" || doc.requests === null || !Array.isArray(doc.events)) {
    throw new Error("ledger is malformed: bad schema");
  }
  return doc as LedgerDoc;
}

export async function saveLedger(ledgerPath: string, ledger: LedgerDoc): Promise<void> {
  await ensureDir(dirname(ledgerPath));
  await ensureDir(join(dirname(ledgerPath), "evidence"));
  await atomicWriteBytes(ledgerPath, JSON.stringify(ledger, null, 2) + "\n");
}

export function ledgerEvidencePath(ledgerPath: string, key: string): string {
  return join(dirname(ledgerPath), "evidence", `${key}.json`);
}

/** Enforce shared cooldown. Returns the post-wait timestamp. */
export async function ledgerPace(
  ledger: LedgerDoc,
  clock: Clock,
  interval: number,
): Promise<number> {
  const t = clock.now();
  const nxt = typeof ledger.nextAllowedAt === "number" ? ledger.nextAllowedAt : null;
  if (nxt !== null && t < nxt) await clock.sleep(nxt - t);
  return clock.now();
}
