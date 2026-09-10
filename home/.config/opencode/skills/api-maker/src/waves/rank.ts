import { createHash } from "node:crypto";
import type { Json } from "./shared.ts";

export interface RankInput {
  source: string;
  doc: Json;
}

export interface RankedCandidate {
  candidateId: string;
  host: string | null;
  ip: string | null;
  port: number | null;
  scheme: string;
  origin: string | null;
  title: string | null;
  scanTime: string | null;
  updateDate: string | null;
  paths: Json[];
  software: Json[];
  fingerprintId: string | null;
  fingerprintClusterSize: number;
  sourceProviders: string[];
  sourceQueries: string[];
  sourceFiles: string[];
  evidencePreview: string;
  score: number;
  signals: string[];
  confidence: "high" | "medium" | "low";
}

export interface RankPayload {
  generatedAt: string;
  inputCount: number;
  candidateCount: number;
  inputErrors: Array<{ source: string; provider: string; error: unknown }>;
  candidates: RankedCandidate[];
}

const API_MARKERS: Record<string, number> = {
  "/v1/models": 12,
  "/v1/chat/completions": 12,
  "/v1/messages": 10,
  "/api/tags": 12,
  "/openapi.json": 6,
  "/swagger": 4,
  "/docs": 2,
};

const MODEL_RUNTIME_SOFTWARE = new Set([
  "vllm",
  "llama.cpp",
  "ollama",
  "litellm",
  "new api",
  "one api",
]);
const GENERIC_API_SOFTWARE = new Set(["uvicorn", "fastapi"]);
const NOISE_WORDS = ["blog", "news", "tutorial", "review", "magazine", "digest"];
const HEADER_RUNTIME_MARKERS: Record<string, number> = {
  "server: llama.cpp": 6,
  "server: ollama": 6,
  "server: ollamaopenai": 6,
  "server: uvicorn": 2,
  "server: gunicorn": 2,
};

type Doc = Record<string, any>;

export function providerFromEvent(event: string): string {
  const parts = event.split(".");
  return parts.length > 2 ? (parts[1]?.replace(/_/g, "-") ?? "unknown") : "unknown";
}

export function normalizeEndpoint(
  host: unknown,
  ip: unknown,
  port: unknown,
  scheme: unknown,
  serviceUrl: unknown,
): { host: string | null; ip: string | null; port: number | null; scheme: string; origin: string | null } {
  let h: any = host;
  let p: any = port;
  let s: any = scheme;
  for (const value of [serviceUrl, host]) {
    if (typeof value === "string" && value.includes("://")) {
      try {
        const parsed = new URL(value);
        h = parsed.hostname || h;
        s = parsed.protocol.replace(/:$/, "") || s;
        p = parsed.port ? Number(parsed.port) : p;
        break;
      } catch {
        /* keep scanning */
      }
    }
  }
  try {
    p = p !== null && p !== undefined && p !== "" ? Number(p) : null;
    if (typeof p === "number" && !Number.isInteger(p)) p = null;
    if (typeof p === "number" && Number.isNaN(p)) p = null;
  } catch {
    p = null;
  }
  if (typeof h === "string") h = h.trim().toLowerCase().replace(/\.+$/, "") || null;
  else h = null;
  if (typeof ip === "string") ip = ip.trim() || null;
  else if (typeof ip !== "string") ip = null;
  if (!ip && h && /^\d+\.\d+\.\d+\.\d+$/.test(h)) ip = h;
  else if (!ip && h && h.includes(":")) ip = h;
  if (!s) s = p === 443 ? "https" : "http";
  const authority = h || ip;
  return {
    host: h ?? null,
    ip: (ip as string | null) ?? null,
    port: (p as number | null) ?? null,
    scheme: s,
    origin: authority && p ? `${s}://${authority}:${p}` : null,
  };
}

export function shodanQueryPort(query: unknown): number | null {
  if (typeof query !== "string") return null;
  const m = /\bport:(?:"(\d{1,5})"|(\d{1,5}))/.exec(query);
  if (!m) return null;
  const port = Number(m[1] ?? m[2]);
  return port >= 1 && port <= 65535 ? port : null;
}

export function scoreCandidate(candidate: Doc, blob: string): { score: number; signals: string[] } {
  const lower = blob.toLowerCase();
  let score = 0;
  const signals = new Set<string>();
  for (const [marker, points] of Object.entries(API_MARKERS)) {
    if (lower.includes(marker)) {
      score += points;
      signals.add(marker);
    }
  }
  if (lower.includes("owned_by")) {
    score += 4;
    signals.add("catalog:owned_by");
  }
  if (/"?object"?\s*:\s*"list"/.test(lower)) {
    score += 6;
    signals.add("catalog:object-list");
  }
  if (lower.includes("content-type: application/json")) {
    score += 3;
    signals.add("response:json");
  }
  for (const [marker, points] of Object.entries(HEADER_RUNTIME_MARKERS)) {
    if (lower.includes(marker)) {
      score += points;
      signals.add("header:" + marker.replace(/^server: /, ""));
    }
  }
  const names = new Set<string>();
  for (const item of candidate.software ?? []) {
    const value = typeof item === "object" && item !== null ? (item as Doc).product : item;
    if (value) names.add(String(value).trim().toLowerCase());
  }
  for (const sw of MODEL_RUNTIME_SOFTWARE) {
    if (names.has(sw)) {
      score += 5;
      signals.add(`software:${sw}`);
    }
  }
  for (const sw of GENERIC_API_SOFTWARE) {
    if (names.has(sw)) {
      score += 2;
      signals.add(`software:${sw}`);
    }
  }
  const title = String(candidate.title ?? "").toLowerCase();
  const noise = NOISE_WORDS.filter((w) => title.includes(w));
  if (noise.length) {
    score -= 8;
    signals.add("noise:" + noise.join(","));
  }
  if (lower.includes("next.js") && !Object.keys(API_MARKERS).some((m) => lower.includes(m))) {
    score -= 4;
    signals.add("noise:nextjs-without-api");
  }
  const scanTime = candidate.scanTime ?? candidate.updateDate;
  if (typeof scanTime === "string") {
    try {
      const seen = new Date(scanTime.replace(/Z$/, "+00:00")).getTime();
      if (!Number.isNaN(seen) && Date.now() - seen > 180 * 86400 * 1000) {
        score -= 4;
        signals.add("stale:180d");
      }
    } catch {
      /* ignore */
    }
  }
  return { score, signals: [...signals].sort() };
}

export function candidateFromResult(
  provider: string,
  query: string | null,
  source: string,
  result: Doc,
): Doc {
  const hostnames = result.hostnames ?? result.names ?? [];
  const host = result.hostname ?? result.host ?? (Array.isArray(hostnames) ? hostnames[0] : null);
  let port = result.port;
  if ((port === null || port === undefined) && provider === "shodan") {
    port = shodanQueryPort(query);
  }
  const endpoint = normalizeEndpoint(
    host,
    result.ip,
    port,
    result.transport ?? result.protocol,
    result.serviceUrl ?? result.searchUrl,
  );
  const candidate: Doc = {
    ...endpoint,
    title: result.title ?? null,
    scanTime: result.scanTime ?? null,
    updateDate: result.updateDate ?? null,
    paths: result.paths ?? [],
    software: result.software ?? [],
    fingerprintId: result.fid ?? null,
    sourceProviders: [provider],
    sourceQueries: query ? [query] : [],
    sourceFiles: [source],
  };
  const blob = JSON.stringify(result);
  candidate.evidencePreview = blob.slice(0, 500);
  const { score, signals } = scoreCandidate(candidate, blob);
  candidate.score = score;
  candidate.signals = signals;
  candidate.confidence = score >= 15 ? "high" : score >= 8 ? "medium" : "low";
  return candidate;
}

export function candidatesFromDocument(
  document: Json,
  source: string,
): { candidates: Doc[]; errors: Array<{ source: string; provider: string; error: unknown }> } {
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    return {
      candidates: [],
      errors: [{ source, provider: "unknown", error: { name: "UnreadableResults", message: "document is not an object" } }],
    };
  }
  const doc = document as Doc;
  const event = String(doc.event ?? "");
  const provider = providerFromEvent(event);
  if (doc.ok === false) {
    return { candidates: [], errors: [{ source, provider, error: doc.error }] };
  }
  const query = typeof doc.query === "string" ? doc.query : null;
  if (provider === "censys") {
    const output: Doc[] = [];
    let skipped = 0;
    for (const hit of doc.hits ?? []) {
      if (hit?.assetType === "web") output.push(candidateFromResult(provider, query, source, hit));
      else if (hit?.assetType === "host") {
        for (const service of hit.services ?? []) {
          output.push(
            candidateFromResult(provider, query, source, {
              ...service,
              ip: hit.ip,
              hostnames: hit.names ?? [],
              scanTime: hit.scanTime,
              highlights: hit.highlights ?? [],
            }),
          );
        }
      } else if (hit?.assetType === "certificate") skipped++;
    }
    const errors: Array<{ source: string; provider: string; error: unknown }> = [];
    if (skipped) {
      errors.push({
        source,
        provider,
        error: { name: "NonEndpointResults", message: `skipped ${skipped} certificate-only result(s)` },
      });
    }
    if (doc.hits && !output.length && !skipped) {
      errors.push({
        source,
        provider,
        error: { name: "UnreadableResults", message: "Censys document contained no supported endpoint results" },
      });
    }
    return { candidates: output, errors };
  }
  const rows = doc.results ?? doc.rows ?? null;
  if (rows === null || rows === undefined) {
    return {
      candidates: [],
      errors: [{ source, provider, error: { name: "UnreadableResults", message: "document has no results or rows array" } }],
    };
  }
  const output: Doc[] = [];
  for (const row of rows) {
    if (typeof row === "object" && row !== null) output.push(candidateFromResult(provider, query, source, row as Doc));
  }
  if ((rows as unknown[]).length && !output.length) {
    return {
      candidates: [],
      errors: [{ source, provider, error: { name: "UnreadableResults", message: "result rows were not objects" } }],
    };
  }
  return { candidates: output, errors: [] };
}

export function mergeCandidates(candidates: Doc[]): RankedCandidate[] {
  const knownPorts = new Map<string, Set<number>>();
  for (const c of candidates) {
    const host = c.host ?? c.ip;
    if (host && typeof c.port === "number") {
      const set = knownPorts.get(String(host)) ?? new Set<number>();
      set.add(c.port);
      knownPorts.set(String(host), set);
    }
  }
  const merged = new Map<string, Doc>();
  const ordered = [...candidates].sort((a, b) => (a.port === null || a.port === undefined ? -1 : 0) - (b.port === null || b.port === undefined ? -1 : 0));
  for (const candidate of ordered) {
    const host = String(candidate.host ?? candidate.ip ?? "unknown");
    let port = candidate.port;
    const known = knownPorts.get(host) ?? new Set();
    if ((port === null || port === undefined) && known.size === 1) {
      port = [...known][0];
      candidate.port = port;
      candidate.origin = candidate.host || candidate.ip ? `${candidate.scheme}://${candidate.host ?? candidate.ip}:${port}` : null;
    }
    const identity = `${host}:${port ?? 0}`;
    const item = merged.get(identity);
    if (!item) {
      candidate.candidateId = createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 16);
      merged.set(identity, candidate);
      continue;
    }
    for (const field of ["sourceProviders", "sourceQueries", "sourceFiles", "signals"]) {
      item[field] = [...new Set([...(item[field] ?? []), ...(candidate[field] ?? [])])].sort();
    }
    if (candidate.score > item.score) {
      for (const field of [
        "score",
        "confidence",
        "evidencePreview",
        "paths",
        "software",
        "title",
        "scanTime",
        "updateDate",
        "fingerprintId",
      ]) {
        item[field] = candidate[field];
      }
    }
  }
  const fpCounts = new Map<string, number>();
  for (const item of merged.values()) {
    if (item.fingerprintId) fpCounts.set(item.fingerprintId, (fpCounts.get(item.fingerprintId) ?? 0) + 1);
  }
  for (const item of merged.values()) {
    item.fingerprintClusterSize = item.fingerprintId ? (fpCounts.get(item.fingerprintId) ?? 1) : 1;
  }
  return [...merged.values()].sort(
    (a, b) => b.score - a.score || a.fingerprintClusterSize - b.fingerprintClusterSize || String(a.origin ?? "").localeCompare(String(b.origin ?? "")),
  ) as RankedCandidate[];
}

/** Rank in-memory adapter documents. Pure; never probes targets. */
export function rankDocuments(inputs: RankInput[], minScore = -100): RankPayload {
  const candidates: Doc[] = [];
  const errors: RankPayload["inputErrors"] = [];
  for (const { source, doc } of inputs) {
    const docs = Array.isArray(doc) ? doc : [doc];
    for (const single of docs) {
      const { candidates: found, errors: failed } = candidatesFromDocument(single, source);
      candidates.push(...found);
      errors.push(...failed);
    }
  }
  const ranked = mergeCandidates(candidates).filter((c) => c.score >= minScore) as RankedCandidate[];
  return {
    generatedAt: new Date().toISOString(),
    inputCount: inputs.length,
    candidateCount: ranked.length,
    inputErrors: errors,
    candidates: ranked,
  };
}
