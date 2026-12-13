import type { Page } from "playwright-core";
import type { AdapterContext, AdapterDefinition, Json } from "../types.ts";
import { asJson, choiceArg, intArg, pageFor, sleep, textArg } from "./helpers.ts";

export const LEAKIX_ORIGIN = "https://leakix.net";
const LANDING_PATH = "/";
const FETCH_TIMEOUT_MS = 30_000;
const RETRY_WAIT_CAP_MS = 60_000;
const SCOPES = ["service", "leak"] as const;
export type LeakixScope = (typeof SCOPES)[number];

export type LeakixErrorName =
  | "LeakixRateLimitError"
  | "LeakixAuthError"
  | "LeakixUpstreamError"
  | "LeakixContractError";

export interface LeakixSoftware {
  name: string | null;
  version: string | null;
  os: string | null;
  modules: string[];
  fingerprint: string | null;
}

export interface LeakixResult {
  provider: "leakix";
  host: string | null;
  ip: string | null;
  port: number | null;
  scheme: string | null;
  origin: string | null;
  reverseDns: string | null;
  transport: string | null;
  protocol: string | null;
  eventFingerprint: string | null;
  eventSource: string | null;
  eventPipeline: string | null;
  eventType: string | null;
  timestamp: Json;
  summary: string | null;
  software: LeakixSoftware | null;
  tags: string[];
  network: Record<string, string | number | boolean> | null;
  geo: Record<string, string | number | boolean> | null;
  leakMeta?: Record<string, string> | null;
  leakOmitted?: boolean;
  sourceQuery: string;
  sourcePage: number;
}

function truncateText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return null;
  return value.length > max ? value.slice(0, max) : value;
}

function contractError(message: string): Error {
  const error = new Error(message);
  error.name = "LeakixContractError";
  return error;
}

export function leakixErrorForStatus(status: number): LeakixErrorName {
  if (status === 429) return "LeakixRateLimitError";
  if (status === 401 || status === 403) return "LeakixAuthError";
  if (status >= 500) return "LeakixUpstreamError";
  return "LeakixContractError";
}

export function sanitizeLeakixMetadata(value: unknown): Record<string, string | number | boolean> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const output: Record<string, string | number | boolean> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      const text = entry.length > 200 ? entry.slice(0, 200) : entry;
      output[key] = text;
    } else if (typeof entry === "number" || typeof entry === "boolean") {
      output[key] = entry;
    }
  }
  return Object.keys(output).length > 0 ? output : null;
}

function recordOf(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

/** Never emit leak content, service credentials, cookies, or authorization material. */
export function normalizeLeakixEvent(record: unknown, scope: LeakixScope, sourceQuery: string, sourcePage: number): LeakixResult {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw contractError("LeakIX search contract changed: expected l9event objects");
  }
  const event = record as Record<string, unknown>;
  const service = recordOf(event.service);
  const softwareRaw = recordOf(service.software && typeof service.software === "object" ? service.software : null);
  const hasSoftware = service.software !== null && typeof service.software === "object" && !Array.isArray(service.software);
  const modulesRaw = softwareRaw.modules;
  const software: LeakixSoftware | null = hasSoftware
    ? {
        name: truncateText(softwareRaw.name ?? null, 200),
        version: truncateText(softwareRaw.version ?? null, 200),
        os: truncateText(softwareRaw.os ?? null, 200),
        modules: Array.isArray(modulesRaw)
          ? modulesRaw.filter((item): item is string => typeof item === "string").slice(0, 20).map((item) => (item.length > 128 ? item.slice(0, 128) : item))
          : [],
        fingerprint: truncateText(softwareRaw.fingerprint ?? null, 500),
      }
    : null;

  const protocolRaw = typeof event.protocol === "string" ? event.protocol : null;
  const schemeRaw = typeof event.scheme === "string" ? event.scheme.toLowerCase() : null;
  const scheme = schemeRaw ?? (protocolRaw && /^(https?|ftps?|wss?)$/i.test(protocolRaw) ? protocolRaw.toLowerCase() : null);

  const host = typeof event.host === "string" && event.host ? truncateText(event.host, 253) : null;
  const ip = typeof event.ip === "string" && event.ip ? truncateText(event.ip, 64) : null;
  const port = typeof event.port === "number" && Number.isFinite(event.port) ? event.port : null;
  const authority = host ?? ip;
  const origin = authority && scheme && port !== null
    ? `${scheme}://${authority}:${port}`
    : authority && scheme
      ? `${scheme}://${authority}`
      : authority && port !== null
        ? `${authority}:${port}`
        : (authority ?? ip);

  const tagsRaw = event.tags;
  const tags = Array.isArray(tagsRaw)
    ? tagsRaw.filter((tag): tag is string => typeof tag === "string").slice(0, 50).map((tag) => (tag.length > 128 ? tag.slice(0, 128) : tag))
    : [];

  const normalized: LeakixResult = {
    provider: "leakix",
    host,
    ip,
    port,
    scheme,
    origin,
    reverseDns: typeof event.reverse === "string" ? truncateText(event.reverse, 253) : null,
    transport: typeof event.transport === "string" ? truncateText(event.transport, 32) : null,
    protocol: protocolRaw ? truncateText(protocolRaw, 64) : null,
    eventFingerprint: typeof event.event_fingerprint === "string" ? event.event_fingerprint : null,
    eventSource: typeof event.event_source === "string" ? event.event_source : null,
    eventPipeline: typeof event.event_pipeline === "string" ? event.event_pipeline : null,
    eventType: typeof event.event_type === "string" ? event.event_type : null,
    timestamp: (event.time ?? null) as Json,
    summary: typeof event.summary === "string" ? truncateText(event.summary, 500) : null,
    software,
    tags,
    network: sanitizeLeakixMetadata(event.network),
    geo: sanitizeLeakixMetadata(event.geoip),
    sourceQuery,
    sourcePage,
  };
  if (scope === "leak") {
    const leakRaw = recordOf(event.leak && typeof event.leak === "object" ? event.leak : null);
    const hasLeak = event.leak !== null && typeof event.leak === "object" && !Array.isArray(event.leak);
    const leakMeta: Record<string, string> = {};
    if (hasLeak) {
      for (const key of ["dataset", "name", "type", "stage", "severity", "category", "title"]) {
        const value = leakRaw[key];
        if (typeof value === "string") leakMeta[key] = value.length > 200 ? value.slice(0, 200) : value;
      }
    }
    normalized.leakMeta = hasLeak ? leakMeta : null;
    normalized.leakOmitted = true;
  }
  return normalized;
}

export function leakixDedupeKey(record: Pick<LeakixResult, "eventFingerprint" | "ip" | "port" | "eventType" | "timestamp" | "host">): string {
  if (record.eventFingerprint) return record.eventFingerprint;
  const timestamp = typeof record.timestamp === "string" ? record.timestamp : JSON.stringify(record.timestamp) ?? "";
  return `${record.ip ?? ""}|${record.port ?? ""}|${record.eventType ?? ""}|${timestamp}|${record.host ?? ""}`;
}

export function leakixSearchPath(scope: LeakixScope, query: string, pageNum: number): string {
  return `/search?scope=${scope}&q=${encodeURIComponent(query)}&page=${pageNum}`;
}

export async function isLeakixAuthenticated(page: Page): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(page.url());
  } catch {
    return false;
  }
  if (url.origin.toLowerCase() !== LEAKIX_ORIGIN) return false;
  if (/^\/auth\/(?:login|register)(?:\/|$)/i.test(url.pathname)) return false;
  const body = await page.locator("body").innerText().catch(() => "");
  if (/Login\s*\/\s*Register/i.test(body)) return false;
  return /\b(?:Log\s*out|Logout|My\s+account|Account|Profile)\b/i.test(body);
}

export function extractLeakixEvents(parsed: unknown): unknown[] {
  if (parsed === null) return [];
  if (!Array.isArray(parsed)) throw contractError("LeakIX search contract changed: expected a JSON array of l9event records");
  return parsed;
}

export function parseLimitedForMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const match = String(value).trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/i);
  if (!match?.[1]) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return null;
  const unit = (match[2] ?? "s").toLowerCase();
  const ms = unit === "ms" ? amount : unit === "m" ? amount * 60_000 : amount * 1000;
  return Math.max(0, Math.round(ms));
}

interface WireResponse {
  status: number;
  contentType: string;
  body: string;
  limitedFor: string | null;
}

interface FetchedPage {
  events: unknown[];
  attempts: number;
}

async function fetchWire(page: Page, path: string): Promise<WireResponse> {
  const raw = await page.evaluate(async ({ reqPath, timeoutMs }: { reqPath: string; timeoutMs: number }) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`LeakIX request timed out after ${timeoutMs}ms`)), timeoutMs);
    try {
      const response = await fetch(reqPath, {
        headers: { accept: "application/json" },
        credentials: "include",
        signal: controller.signal,
      });
      return {
        status: response.status,
        contentType: response.headers.get("content-type") ?? "",
        body: await response.text(),
        limitedFor: response.headers.get("x-limited-for") ?? response.headers.get("retry-after"),
      };
    } finally {
      clearTimeout(timer);
    }
  }, { reqPath: path, timeoutMs: FETCH_TIMEOUT_MS });
  const res = raw as WireResponse;
  return {
    status: res.status,
    contentType: res.contentType ?? "",
    body: res.body ?? "",
    limitedFor: res.limitedFor ?? null,
  };
}

export function throwLeakixContract(result: WireResponse & { attempts: number }, label: string): never {
  const name = leakixErrorForStatus(result.status);
  const message = name === "LeakixRateLimitError"
    ? `LeakIX ${label} was rate limited`
    : name === "LeakixAuthError"
      ? `LeakIX ${label} authentication was rejected`
      : name === "LeakixUpstreamError"
        ? `LeakIX ${label} upstream service was unavailable`
        : `LeakIX ${label} returned an invalid response contract`;
  const error = new Error(message);
  error.name = name;
  (error as Error & { details: unknown }).details = {
    httpStatus: result.status,
    retryable: result.status === 429 || result.status >= 500,
    limitedFor: result.limitedFor ?? null,
    attempts: result.attempts ?? 1,
  };
  throw error;
}

async function fetchLeakixPage(
  page: Page,
  scope: LeakixScope,
  query: string,
  pageNum: number,
  signal?: AbortSignal,
): Promise<FetchedPage> {
  const path = leakixSearchPath(scope, query, pageNum);
  const first = await fetchWire(page, path);
  let result = first;
  let attempts = 1;
  if (first.status === 429) {
    await sleep(Math.min(parseLimitedForMs(first.limitedFor) ?? 1000, RETRY_WAIT_CAP_MS), signal);
    result = await fetchWire(page, path);
    attempts = 2;
  }
  const withAttempts = { ...result, attempts };
  if (result.status === 200 && result.contentType.toLowerCase().includes("application/json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.body);
    } catch {
      throwLeakixContract(withAttempts, "LeakIX search contract changed: response is not JSON");
    }
    return { events: extractLeakixEvents(parsed), attempts };
  }
  throwLeakixContract(withAttempts, "LeakIX search contract changed");
}

async function ensureLeakixOrigin(page: Page): Promise<void> {
  let current = "";
  try {
    current = new URL(page.url()).origin.toLowerCase();
  } catch {
    current = "";
  }
  if (current !== LEAKIX_ORIGIN.toLowerCase()) {
    await page.goto(`${LEAKIX_ORIGIN}${LANDING_PATH}`, { waitUntil: "domcontentloaded", timeout: FETCH_TIMEOUT_MS });
  }
}

async function runSearch(args: Record<string, unknown>, context: AdapterContext): Promise<Json> {
  const scope = choiceArg(args, "scope", SCOPES);
  const query = textArg(args, "query");
  const pageNum = intArg(args, "page", 0, 100, 0);
  const page = pageFor(context);
  await ensureLeakixOrigin(page);
  const fetched = await fetchLeakixPage(page, scope, query, pageNum, context.signal);
  const results = fetched.events.map((record) => normalizeLeakixEvent(record, scope, query, pageNum));
  return asJson({ scope, query, page: pageNum, resultCount: results.length, results, attempts: fetched.attempts });
}

async function runSearchPages(args: Record<string, unknown>, context: AdapterContext): Promise<Json> {
  const scope = choiceArg(args, "scope", SCOPES);
  const query = textArg(args, "query");
  const pageCount = intArg(args, "pageCount", 1, 10, 1);
  const page = pageFor(context);
  await ensureLeakixOrigin(page);
  const results: LeakixResult[] = [];
  const seen = new Set<string>();
  const fetchedPages: number[] = [];
  let firstPageSize: number | null = null;
  let stopReason = "max_pages";
  let rateLimit: { limitedFor: string | null; attempts: number | null } | null = null;
  let attemptsTotal = 0;
  for (let current = 0; current < pageCount; current++) {
    let pageEvents: unknown[];
    try {
      const fetched = await fetchLeakixPage(page, scope, query, current, context.signal);
      pageEvents = fetched.events;
      attemptsTotal += fetched.attempts;
    } catch (error) {
      if (error instanceof Error && error.name === "LeakixRateLimitError" && fetchedPages.length > 0) {
        stopReason = "rate_limited";
        const details = (error as Error & { details?: { limitedFor?: unknown; attempts?: unknown } }).details;
        rateLimit = {
          limitedFor: typeof details?.limitedFor === "string" ? details.limitedFor : null,
          attempts: typeof details?.attempts === "number" ? details.attempts : null,
        };
        break;
      }
      throw error;
    }
    if (pageEvents.length === 0) {
      stopReason = "empty_page";
      break;
    }
    if (firstPageSize === null) firstPageSize = pageEvents.length;
    fetchedPages.push(current);
    for (const record of pageEvents) {
      const normalized = normalizeLeakixEvent(record, scope, query, current);
      const key = leakixDedupeKey(normalized);
      if (!seen.has(key)) {
        seen.add(key);
        results.push(normalized);
      }
    }
    if (pageEvents.length < (firstPageSize ?? pageEvents.length)) {
      stopReason = "short_page";
      break;
    }
  }
  return asJson({
    scope,
    query,
    pageCount,
    fetchedPages,
    uniqueResultsCount: results.length,
    stopReason,
    ...(rateLimit ? { rateLimit } : {}),
    results,
    attempts: attemptsTotal,
  });
}

async function runAccount(_args: Record<string, unknown>, context: AdapterContext): Promise<Json> {
  const page = pageFor(context);
  await ensureLeakixOrigin(page);
  const probed = await fetchLeakixPage(page, "service", "test", 0, context.signal);
  return asJson({
    provider: "leakix",
    authenticated: true,
    probe: { scope: "service", resultCount: probed.events.length },
    attempts: probed.attempts,
  });
}

export const leakixAdapter: AdapterDefinition = {
  id: "leakix-web",
  version: 1,
  description:
    "LeakIX service and sanitized leak search via an authenticated leakix.net browser context",
  hosts: ["leakix.net"],
  capabilities: ["internet-search", "host-search", "leak-search", "account-info"],
  auth: {
    loginUrl: "https://leakix.net/auth/login",
    domains: ["leakix.net"],
    isAuthenticated: isLeakixAuthenticated,
  },
  actions: {
    search: {
      description: "Search one LeakIX scope on a fixed page without returning leak content or credentials",
      risk: "read",
      browser: "required",
      args: {
        scope: { type: "string", description: "Search scope: service or leak", required: true, valueHint: "SCOPE" },
        query: { type: "string", description: "LeakIX query expression", required: true, valueHint: "query" },
        page: { type: "string", description: "Result page between 0 and 100", default: "0", valueHint: "PAGE" },
      },
      examples: ["search --scope service --query 'port:443' --page 0"],
      run: runSearch,
    },
    "search-pages": {
      description: "Fetch up to 10 LeakIX pages per scope with dedupe and stop reasons",
      risk: "read",
      browser: "required",
      args: {
        scope: { type: "string", description: "Search scope: service or leak", required: true, valueHint: "SCOPE" },
        query: { type: "string", description: "LeakIX query expression", required: true, valueHint: "query" },
        pageCount: { type: "string", description: "Pages to fetch between 1 and 10", default: "1", valueHint: "PAGES" },
      },
      examples: ["search-pages --scope service --query 'port:443' --pageCount 3"],
      run: runSearchPages,
    },
    account: {
      description:
        "Explicit active probe that runs a one-page service search to derive authenticated state; not a quota inspection",
      risk: "read",
      browser: "required",
      examples: ["account"],
      run: runAccount,
    },
  },
};
