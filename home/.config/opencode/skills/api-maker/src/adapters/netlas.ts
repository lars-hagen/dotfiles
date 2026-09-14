import type { Page } from "playwright-core";
import type { AdapterContext, AdapterDefinition, Json } from "../types.ts";
import { asJson, intArg, pageFor, parseRetryAfter, sleep, textArg } from "./helpers.ts";

export const NETLAS_ORIGIN = "https://app.netlas.io";
const LANDING_PATH = "/responses/";
const SEARCH_PATH = "/api/responses/";
const COUNT_PATH = "/api/responses_count/";
const PROFILE_PATH = "/api/users/profile_data/";
const FETCH_TIMEOUT_MS = 30_000;
const RETRY_WAIT_CAP_MS = 60_000;

const SAFE_HEADERS = new Set(["server", "content-type", "location"]);
const GEO_ALLOW = new Set([
  "country",
  "country_code",
  "city",
  "region",
  "asn",
  "asname",
  "org",
  "network",
  "isp",
  "continent",
]);

export type NetlasErrorName =
  | "NetlasRateLimitError"
  | "NetlasAuthError"
  | "NetlasUpstreamError"
  | "NetlasContractError";

export interface NetlasHighlight {
  field: string | null;
  matches: string[];
}

export interface NetlasResult {
  provider: "netlas";
  host: string | null;
  ip: string | null;
  port: number | null;
  scheme: string;
  origin: string | null;
  uri: string | null;
  path: string | null;
  protocol: string | null;
  transport: string | null;
  target: string | null;
  hostType: string | null;
  statusCode: number | null;
  server: string | null;
  title: string | null;
  bodySha256: string | null;
  contentLength: number | null;
  httpVersion: string | null;
  statusLine: string | null;
  headers: Record<string, string>;
  scanDate: Json;
  timestamp: Json;
  scanLabel: string | null;
  geo: Record<string, string | number | boolean> | null;
  network: Record<string, string | number | boolean> | null;
  tags: string[];
  highlights: NetlasHighlight[];
  sourceQuery: string;
  sourceStart: number;
}

export interface NetlasQuota {
  remained: number;
  limit: number;
  willBeUpdated: Json;
}

function bound(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.length > max ? text.slice(0, max) : text;
}

function contractError(message: string): Error {
  const error = new Error(message);
  error.name = "NetlasContractError";
  return error;
}

export function netlasErrorForStatus(status: number): NetlasErrorName {
  if (status === 429) return "NetlasRateLimitError";
  if (status === 401 || status === 403) return "NetlasAuthError";
  if (status >= 500) return "NetlasUpstreamError";
  return "NetlasContractError";
}

export function sanitizeNetlasHeaders(headers: unknown): Record<string, string> {
  const output: Record<string, string> = {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return output;
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = String(rawKey).toLowerCase();
    if (key.includes("cookie") || key.includes("authorization") || key === "auth" || key.startsWith("x-auth")) continue;
    if (!SAFE_HEADERS.has(key)) continue;
    if (rawValue === null || rawValue === undefined) continue;
    const capped = bound(rawValue, 500);
    if (capped !== null) output[key] = capped;
  }
  return output;
}

export function summarizeNetlasGeo(geo: unknown): Record<string, string | number | boolean> | null {
  if (!geo || typeof geo !== "object" || Array.isArray(geo)) return null;
  const output: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(geo)) {
    if (!GEO_ALLOW.has(key)) continue;
    if (value === null || value === undefined) continue;
    if (typeof value === "string") output[key] = value.length > 200 ? value.slice(0, 200) : value;
    else if (typeof value === "number" || typeof value === "boolean") output[key] = value;
  }
  return Object.keys(output).length > 0 ? output : null;
}

export function normalizeNetlasTags(tag: unknown): string[] {
  const raw = Array.isArray(tag) ? tag : tag === null || tag === undefined ? [] : [tag];
  const out: string[] = [];
  for (const entry of raw) {
    const object = recordOf(entry);
    const candidate = typeof entry === "object" && entry !== null
      ? object.name ?? object.fullname ?? null
      : entry;
    const capped = bound(candidate, 200);
    if (capped) {
      out.push(capped);
      if (out.length >= 50) break;
    }
  }
  return out;
}

export function normalizeNetlasTarget(target: unknown): string | null {
  if (target === null || target === undefined) return null;
  if (typeof target !== "object" || Array.isArray(target)) return bound(target, 1000);
  const object = recordOf(target);
  return bound(object.domain ?? object.ip ?? object.host ?? object.value ?? object.name ?? null, 1000);
}

export function normalizeNetlasHighlights(highlight: unknown): NetlasHighlight[] {
  if (!highlight || typeof highlight !== "object" || Array.isArray(highlight)) return [];
  const output: NetlasHighlight[] = [];
  for (const [field, matches] of Object.entries(highlight)) {
    if (output.length >= 20) break;
    const list = Array.isArray(matches) ? matches : [matches];
    const capped: string[] = [];
    for (const entry of list) {
      const text = bound(entry, 500);
      if (text) {
        capped.push(text);
        if (capped.length >= 10) break;
      }
    }
    output.push({ field: bound(field, 200), matches: capped });
  }
  return output;
}

function recordOf(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function nonNegativeFiniteNumber(value: unknown): number | null {
  const number = finiteNumber(value);
  return number !== null && number >= 0 ? number : null;
}

export function normalizeNetlasItem(item: unknown, query: string, start: number): NetlasResult {
  const root = recordOf(item);
  const data = recordOf(root.data);
  const http = recordOf(data.http);
  const headers = sanitizeNetlasHeaders(http.headers);

  const ip = typeof data.ip === "string" ? data.ip : data.ip === null || data.ip === undefined ? null : String(data.ip);
  const host = typeof data.host === "string" ? data.host : data.host === null || data.host === undefined ? null : String(data.host);
  const port = finiteNumber(data.port);
  const protocolRaw = data.protocol ?? data.prot7 ?? null;
  const protocol = typeof protocolRaw === "string" ? protocolRaw : protocolRaw === null || protocolRaw === undefined ? null : String(protocolRaw);
  const transportRaw = data.prot4 ?? null;
  const transport = typeof transportRaw === "string" ? transportRaw : transportRaw === null || transportRaw === undefined ? null : String(transportRaw);

  let scheme: string | null = null;
  let uri = typeof data.uri === "string" ? data.uri : data.uri === null || data.uri === undefined ? null : String(data.uri);
  const schemeMatch = typeof uri === "string" ? uri.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//) : null;
  if (schemeMatch?.[1]) scheme = schemeMatch[1].toLowerCase();
  if (!scheme && typeof protocol === "string" && /^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(protocol)) scheme = protocol.toLowerCase();
  if (!scheme) scheme = "http";

  const path = typeof data.path === "string" ? data.path : data.path === null || data.path === undefined ? null : String(data.path);
  if (!uri) {
    const authority = host ?? ip;
    if (authority) uri = `${scheme}://${authority}${port !== null ? `:${port}` : ""}${typeof path === "string" && path ? path : ""}`;
  }
  const authority = host ?? ip;
  const origin = authority ? `${scheme}://${authority}${port !== null ? `:${port}` : ""}` : null;

  const scanDate = (data.scan_date ?? data["@timestamp"] ?? null) as Json;
  const timestamp = (data["@timestamp"] ?? null) as Json;
  const geo = summarizeNetlasGeo(data.geo);

  return {
    provider: "netlas",
    host,
    ip,
    port,
    scheme,
    origin,
    uri: bound(uri, 1000),
    path: bound(path, 1000),
    protocol: bound(protocol, 100),
    transport: bound(transport, 100),
    target: normalizeNetlasTarget(data.target ?? null),
    hostType: bound(data.host_type ?? null, 100),
    statusCode: finiteNumber(http.status_code ?? http.statusCode ?? http.status ?? http.code),
    server: bound(headers.server ?? null, 500),
    title: bound(http.title ?? http.page_title ?? null, 500),
    bodySha256: bound(http.body_sha256 ?? http.bodySha256 ?? null, 200),
    contentLength: nonNegativeFiniteNumber(http.content_length ?? http.contentLength ?? http.length),
    httpVersion: bound(http.version ?? http.http_version ?? http.proto ?? null, 50),
    statusLine: bound(http.status_line ?? http.statusLine ?? http.status_text ?? null, 500),
    headers,
    scanDate,
    timestamp,
    scanLabel: bound(root.scan_label ?? root.scanLabel ?? null, 200),
    geo,
    network: geo,
    tags: normalizeNetlasTags(data.tag),
    highlights: normalizeNetlasHighlights(root.highlight),
    sourceQuery: query,
    sourceStart: start,
  };
}

export function netlasDedupeKey(record: Pick<NetlasResult, "origin" | "scanDate" | "timestamp" | "bodySha256">): string {
  const scan = record.scanDate ?? record.timestamp;
  return `${record.origin ?? ""}|${typeof scan === "string" ? scan : JSON.stringify(scan) ?? ""}|${record.bodySha256 ?? ""}`;
}

export function netlasSearchPath(query: string, start: number): string {
  return `${SEARCH_PATH}?q=${encodeURIComponent(query)}&start=${encodeURIComponent(String(start))}&indices=`;
}

export function netlasCountPath(query: string): string {
  return `${COUNT_PATH}?q=${encodeURIComponent(query)}&indices=`;
}

export function extractNetlasSearchItems(parsed: unknown): unknown[] {
  const root = recordOf(parsed);
  if (parsed === null || parsed === undefined || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(root.items)) {
    throw contractError("Netlas search contract changed: top-level items array is missing");
  }
  return root.items;
}

export function extractNetlasSearchTotal(parsed: unknown, fallback: number): number {
  const root = recordOf(parsed);
  const total = root.total;
  const count = root.count;
  if (typeof total === "number") return total;
  if (typeof count === "number") return count;
  return fallback;
}

export function extractNetlasCount(parsed: unknown): number {
  const root = recordOf(parsed === null || typeof parsed !== "object" ? null : parsed);
  const data = recordOf(root.data);
  const total = root.count ?? root.total ?? root.results_count ?? data.count ?? null;
  if (typeof total !== "number") throw contractError("Netlas count contract changed: numeric count is missing");
  return total;
}

export function extractNetlasAccount(parsed: unknown): { authenticated: boolean; quota: NetlasQuota } {
  const root = recordOf(parsed === null || typeof parsed !== "object" ? null : parsed);
  const quotaRaw = root.requests_left ?? root.requestsLeft ?? root.quota ?? null;
  const quota = recordOf(quotaRaw === null || typeof quotaRaw !== "object" ? null : quotaRaw);
  if (quotaRaw === null || typeof quotaRaw !== "object" || Array.isArray(quotaRaw)) {
    throw contractError("Netlas account contract changed: requests_left is missing");
  }
  const remained = quota.remained ?? quota.remaining ?? null;
  const limit = quota.limit ?? null;
  const willBeUpdated = (quota.will_be_updated ?? quota.willBeUpdated ?? null) as Json;
  if (typeof remained !== "number" || typeof limit !== "number") {
    throw contractError("Netlas account contract changed: requests_left remained/limit are missing");
  }
  const authenticated = Boolean(root.authenticated ?? root.is_authenticated ?? root.email ?? root.username ?? true);
  return { authenticated, quota: { remained, limit, willBeUpdated } };
}

interface WireResponse {
  status: number;
  contentType: string;
  body: string;
  retryAfter: string | null;
}

interface FetchedResponse extends WireResponse {
  attempts: number;
  retryAfterMs: number | null;
}

async function fetchWire(page: Page, path: string, timeoutMessage: string): Promise<WireResponse> {
  const raw = await page.evaluate(
    async ({ path: reqPath, timeoutMsg, timeoutMs }: { path: string; timeoutMsg: string; timeoutMs: number }) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(timeoutMsg)), timeoutMs);
      try {
        const response = await fetch(reqPath, {
          credentials: "include",
          signal: controller.signal,
          headers: { accept: "application/json" },
        });
        return {
          status: response.status,
          contentType: response.headers.get("content-type") ?? "",
          body: await response.text(),
          retryAfter: response.headers.get("retry-after"),
        };
      } finally {
        clearTimeout(timer);
      }
    },
    { path, timeoutMsg: timeoutMessage, timeoutMs: FETCH_TIMEOUT_MS },
  );
  const res = raw as WireResponse;
  return { status: res.status, contentType: res.contentType ?? "", body: res.body ?? "", retryAfter: res.retryAfter ?? null };
}

async function fetchWithRetry(page: Page, path: string, timeoutMessage: string, signal?: AbortSignal): Promise<FetchedResponse> {
  const first = await fetchWire(page, path, timeoutMessage);
  if (first.status !== 429) return { ...first, attempts: 1, retryAfterMs: parseRetryAfter(first.retryAfter) };
  const firstMs = parseRetryAfter(first.retryAfter);
  await sleep(Math.min(firstMs ?? 1000, RETRY_WAIT_CAP_MS), signal);
  const second = await fetchWire(page, path, timeoutMessage);
  return { ...second, attempts: 2, retryAfterMs: parseRetryAfter(second.retryAfter) ?? firstMs };
}

function throwForStatus(result: FetchedResponse, label: string): never {
  const error = new Error(`${label}: HTTP ${result.status}, content-type ${result.contentType}`);
  error.name = netlasErrorForStatus(result.status);
  (error as Error & { details: unknown }).details = {
    httpStatus: result.status,
    retryable: result.status === 429 || result.status >= 500,
    retryAfterMs: result.retryAfterMs ?? null,
    attempts: result.attempts ?? 1,
  };
  throw error;
}

function requireJsonContract(result: FetchedResponse, label: string): void {
  if (result.status === 200 && result.contentType.toLowerCase().includes("application/json")) return;
  throwForStatus(result, label);
}

function parseJsonBody(body: string, label: string, result: FetchedResponse): unknown {
  try {
    return JSON.parse(body);
  } catch (parseError) {
    const error = new Error(`${label}: response is not JSON (${parseError instanceof Error ? parseError.message : String(parseError)})`);
    error.name = "NetlasContractError";
    (error as Error & { details: unknown }).details = {
      httpStatus: result.status,
      retryable: false,
      attempts: result.attempts ?? 1,
    };
    throw error;
  }
}

async function ensureNetlasOrigin(page: Page): Promise<void> {
  let current = "";
  try {
    current = new URL(page.url()).origin.toLowerCase();
  } catch {
    current = "";
  }
  if (current !== NETLAS_ORIGIN.toLowerCase()) {
    await page.goto(`${NETLAS_ORIGIN}${LANDING_PATH}`, { waitUntil: "domcontentloaded", timeout: FETCH_TIMEOUT_MS });
  }
}

async function fetchSearchPage(
  page: Page,
  query: string,
  start: number,
  signal?: AbortSignal,
): Promise<{ parsed: unknown; attempts: number }> {
  const result = await fetchWithRetry(page, netlasSearchPath(query, start), "Netlas search request timed out after 30000ms", signal);
  requireJsonContract(result, "Netlas search contract changed");
  return { parsed: parseJsonBody(result.body, "Netlas search contract changed", result), attempts: result.attempts };
}

async function runSearch(args: Record<string, unknown>, context: AdapterContext): Promise<Json> {
  const query = textArg(args, "query");
  const start = intArg(args, "start", 0, 10000, 0);
  const page = pageFor(context);
  await ensureNetlasOrigin(page);
  const { parsed, attempts } = await fetchSearchPage(page, query, start, context.signal);
  const items = extractNetlasSearchItems(parsed);
  const results = items.map((item) => normalizeNetlasItem(item, query, start));
  return asJson({ query, start, total: extractNetlasSearchTotal(parsed, results.length), count: results.length, results, attempts });
}

async function runSearchPages(args: Record<string, unknown>, context: AdapterContext): Promise<Json> {
  const query = textArg(args, "query");
  const pageCount = intArg(args, "pageCount", 1, 10, 1);
  const page = pageFor(context);
  await ensureNetlasOrigin(page);
  const results: NetlasResult[] = [];
  const seen = new Set<string>();
  const fetchedStarts: number[] = [];
  let stopReason = "max_pages_reached";
  let rateLimited = false;
  let rateLimitAttempts = 0;
  let start = 0;
  for (let i = 0; i < pageCount; i++) {
    let pageData: { parsed: unknown; attempts: number };
    try {
      pageData = await fetchSearchPage(page, query, start, context.signal);
    } catch (error) {
      if (error instanceof Error && error.name === "NetlasRateLimitError" && results.length > 0) {
        stopReason = "rate_limited";
        rateLimited = true;
        const details = (error as Error & { details?: { attempts?: unknown } }).details;
        rateLimitAttempts = typeof details?.attempts === "number" ? details.attempts : 2;
        break;
      }
      throw error;
    }
    const items = extractNetlasSearchItems(pageData.parsed);
    if (items.length === 0) {
      stopReason = "empty_page";
      break;
    }
    fetchedStarts.push(start);
    for (const item of items) {
      const record = normalizeNetlasItem(item, query, start);
      const key = netlasDedupeKey(record);
      if (!seen.has(key)) {
        seen.add(key);
        results.push(record);
      }
    }
    if (items.length < 20) {
      stopReason = "short_page";
      break;
    }
    start += items.length || 20;
    if (i === pageCount - 1) stopReason = "max_pages_reached";
  }
  return asJson({
    query,
    pageCount,
    fetchedStarts,
    uniqueResultsCount: results.length,
    stopReason,
    rateLimited,
    rateLimitAttempts,
    results,
  });
}

async function runCount(args: Record<string, unknown>, context: AdapterContext): Promise<Json> {
  const query = textArg(args, "query");
  const page = pageFor(context);
  await ensureNetlasOrigin(page);
  const result = await fetchWithRetry(page, netlasCountPath(query), "Netlas count request timed out after 30000ms", context.signal);
  requireJsonContract(result, "Netlas count contract changed");
  return asJson({ query, total: extractNetlasCount(parseJsonBody(result.body, "Netlas count contract changed", result)), attempts: result.attempts });
}

async function runAccount(_args: Record<string, unknown>, context: AdapterContext): Promise<Json> {
  const page = pageFor(context);
  await ensureNetlasOrigin(page);
  const result = await fetchWithRetry(page, PROFILE_PATH, "Netlas account request timed out after 30000ms", context.signal);
  requireJsonContract(result, "Netlas account contract changed");
  const { authenticated, quota } = extractNetlasAccount(parseJsonBody(result.body, "Netlas account contract changed", result));
  return asJson({ authenticated, quota, attempts: result.attempts });
}

export const netlasAdapter: AdapterDefinition = {
  id: "netlas-web",
  version: 1,
  description:
    "Netlas responses search, count, and account quota via an authenticated app.netlas.io browser context",
  hosts: ["app.netlas.io"],
  capabilities: ["internet-search", "host-search", "account-info"],
  auth: {
    loginUrl: "https://app.netlas.io/responses/",
    domains: ["app.netlas.io"],
  },
  actions: {
    search: {
      description: "Search Netlas responses for one query at a fixed start offset",
      risk: "read",
      browser: "required",
      args: {
        query: { type: "string", description: "Netlas query expression", required: true, valueHint: "query" },
        start: { type: "string", description: "Result offset between 0 and 10000", default: "0", valueHint: "START" },
      },
      examples: ["search --query 'http.title:login' --start 0"],
      run: runSearch,
    },
    "search-pages": {
      description: "Fetch up to 10 Netlas response pages with dedupe and stop reasons",
      risk: "read",
      browser: "required",
      args: {
        query: { type: "string", description: "Netlas query expression", required: true, valueHint: "query" },
        pageCount: { type: "string", description: "Pages to fetch between 1 and 10", default: "1", valueHint: "PAGES" },
      },
      examples: ["search-pages --query 'http.status:200' --pageCount 3"],
      run: runSearchPages,
    },
    count: {
      description: "Return the total Netlas response count for one query",
      risk: "read",
      browser: "required",
      args: {
        query: { type: "string", description: "Netlas query expression", required: true, valueHint: "query" },
      },
      examples: ["count --query 'port:443'"],
      run: runCount,
    },
    account: {
      description: "Return sanitized Netlas quota and authenticated state only",
      risk: "read",
      browser: "required",
      examples: ["account"],
      run: runAccount,
    },
  },
};
