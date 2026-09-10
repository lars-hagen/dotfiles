import type { Page } from "playwright-core";
import { ApiMakerError } from "../core/error.ts";
import type { AdapterContext, AdapterDefinition, Json } from "../types.ts";
import { asJson, pageFor, parseRetryAfter, sleep, textArg } from "./helpers.ts";

export const CENSYS_ORIGIN = "https://platform.censys.io";
const SEARCH_PATH = "/api/search.data";
const CREDITS_PATH = "/api/credits/balance";
const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_WAIT_CAP_MS = 10_000;

interface WireResponse {
  status: number;
  contentType: string;
  body: string;
  retryAfter: string | null;
  rateLimitLimit: string | null;
  rateLimitRemaining: string | null;
  rateLimitReset: string | null;
}

interface FetchedResponse extends WireResponse {
  attempts: number;
  retryAfterMs: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(name: string, message: string, details?: Record<string, unknown>): never {
  const error = new ApiMakerError(`${name}: ${message}`);
  error.name = name;
  if (details) Object.assign(error, details);
  throw error;
}

function record(value: unknown, message: string): Record<string, unknown> {
  if (!isRecord(value)) fail("CensysContractError", message);
  return value;
}

function optionalArray(value: unknown, field: string): unknown[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) fail("CensysContractError", `${field} must be an array`);
  return value;
}

export function hydrateCensysResponse(flat: unknown): Record<string, unknown> {
  if (!Array.isArray(flat) || flat.length === 0) {
    fail("CensysContractError", "Censys flattened response is not a non-empty array");
  }
  const memo = new Map<number, unknown>();
  const visiting = new Set<number>();
  const hydrate = (index: number): unknown => {
    if (!Number.isInteger(index)) fail("CensysContractError", `non-integer Censys reference: ${index}`);
    if (index < 0) return null;
    if (index >= flat.length) fail("CensysContractError", `out-of-range Censys reference: ${index}`);
    if (memo.has(index)) return memo.get(index);
    if (visiting.has(index)) fail("CensysContractError", `cyclic Censys reference: ${index}`);
    visiting.add(index);
    const value = flat[index];
    let output: unknown;
    if (Array.isArray(value)) {
      output = value.map((item) => (typeof item === "number" ? hydrate(item) : item));
    } else if (isRecord(value)) {
      const object: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [keyReference, valueReference] of Object.entries(value)) {
        if (!/^_\d+$/.test(keyReference)) {
          fail("CensysContractError", `unexpected Censys reference key: ${keyReference}`);
        }
        const key = hydrate(Number(keyReference.slice(1)));
        if (typeof key !== "string") fail("CensysContractError", `Censys object key reference ${keyReference} is not a string`);
        object[key] = typeof valueReference === "number" ? hydrate(valueReference) : valueReference;
      }
      output = object;
    } else {
      output = value;
    }
    visiting.delete(index);
    memo.set(index, output);
    return output;
  };
  return record(hydrate(0), "Censys flattened root is not an object");
}

function normalizeSoftware(value: unknown, field: string): Json[] {
  return optionalArray(value, field).map((entry, index) => {
    const item = record(entry, `${field}[${index}] must be an object`);
    return {
      product: typeof item.product === "string" ? item.product : "",
      vendor: typeof item.vendor === "string" ? item.vendor : "",
      version: typeof item.version === "string" ? item.version : "",
    };
  });
}

function normalizeHighlights(value: unknown): Json[] {
  return optionalArray(value, "highlights").map((entry, index) => {
    const item = record(entry, `highlights[${index}] must be an object`);
    const segment = item.segment === null || item.segment === undefined ? {} : record(item.segment, "highlight.segment must be an object");
    return {
      field: typeof item.field === "string" ? item.field : null,
      match: typeof segment.match === "string" ? segment.match : null,
      path: typeof item.json_path === "string" ? item.json_path : null,
    };
  });
}

export function normalizeCensysHit(value: unknown): Record<string, Json> {
  const hit = record(value, "Censys hit must be an object");
  const highlights = normalizeHighlights(hit.highlights);
  const webOuter = isRecord(hit.web) ? hit.web : null;
  if (webOuter && isRecord(webOuter.web)) {
    const web = webOuter.web;
    return {
      assetType: "web",
      hostname: typeof web.hostname === "string" ? web.hostname : null,
      port: typeof web.port === "number" ? web.port : null,
      scanTime: isRecord(web.scan_time) && typeof web.scan_time.value === "string" ? web.scan_time.value : null,
      software: normalizeSoftware(web.software, "web.software"),
      paths: optionalArray(web.endpoints, "web.endpoints").map((entry, index) => {
        const endpoint = record(entry, `web.endpoints[${index}] must be an object`);
        return typeof endpoint.path === "string" ? endpoint.path : null;
      }).filter((path): path is string => path !== null),
      highlights,
    };
  }
  const hostOuter = isRecord(hit.host) ? hit.host : null;
  if (hostOuter && isRecord(hostOuter.host)) {
    const host = hostOuter.host;
    const location = host.location === null || host.location === undefined ? null : record(host.location, "host.location must be an object");
    const dns = host.dns === null || host.dns === undefined ? null : record(host.dns, "host.dns must be an object");
    return {
      assetType: "host",
      ip: typeof host.ip === "string" ? host.ip : null,
      names: dns ? optionalArray(dns.names, "host.dns.names").filter((name): name is string => typeof name === "string") : [],
      location: location ? {
        country: typeof location.country === "string" ? location.country : null,
        city: typeof location.city === "string" ? location.city : null,
      } : null,
      services: optionalArray(host.services, "host.services").map((entry, index) => {
        const service = record(entry, `host.services[${index}] must be an object`);
        return {
          port: typeof service.port === "number" ? service.port : null,
          protocol: typeof service.transport_protocol === "string" ? service.transport_protocol : null,
          serviceName: typeof service.service_name === "string" ? service.service_name : null,
          software: normalizeSoftware(service.software, `host.services[${index}].software`),
        };
      }),
      highlights,
    };
  }
  const certificateOuter = isRecord(hit.certificate) ? hit.certificate : null;
  if (certificateOuter && isRecord(certificateOuter.certificate)) {
    const certificate = certificateOuter.certificate;
    return {
      assetType: "certificate",
      fingerprint: typeof certificate.fingerprint_sha256 === "string" ? certificate.fingerprint_sha256 : null,
      names: optionalArray(certificate.names, "certificate.names").filter((name): name is string => typeof name === "string"),
      parsed: asJson(certificate.parsed ?? null),
      highlights,
    };
  }
  return fail("CensysContractError", "Censys returned an unsupported result asset type");
}

export function normalizeCensysSearch(flat: unknown): Record<string, Json> {
  const root = hydrateCensysResponse(flat);
  const route = record(root["routes/api.search"], "Censys search route is missing");
  const data = record(route.data, "Censys search route data is missing");
  const results = record(data.results, "Censys search results are missing");
  if (typeof results.total_hits !== "number" || !Number.isFinite(results.total_hits)) {
    fail("CensysContractError", "Censys search total_hits is missing or invalid");
  }
  if (!Array.isArray(results.hits) || !Array.isArray(results.errors)) {
    fail("CensysContractError", "Censys search hits or errors array is missing");
  }
  if (results.errors.length > 0) fail("CensysQueryError", `Censys query errors: ${JSON.stringify(results.errors)}`);
  const hits = results.hits.map(normalizeCensysHit);
  if (hits.length > results.total_hits) fail("CensysContractError", "Censys returned more hits than total_hits");
  return {
    totalHits: results.total_hits,
    hits,
    errors: asJson(results.errors),
    datasets: asJson(optionalArray(results.query_datasets, "query_datasets")),
    queryDurationMs: typeof results.query_duration_millis === "number" ? results.query_duration_millis : null,
    nextPageToken: typeof results.next_page_token === "string" ? results.next_page_token : null,
    previousPageToken: typeof results.previous_page_token === "string" ? results.previous_page_token : null,
    moreThanTotalHits: typeof results.is_more_than_total_hits === "boolean" ? results.is_more_than_total_hits : false,
    pageLimitMessage: typeof data.pageLimitMessage === "string" ? data.pageLimitMessage : null,
  };
}

export function normalizeCensysCredits(value: unknown): Record<string, Json> {
  const root = record(value, "Censys credits response must be an object");
  const creditBalance = record(root.creditBalance, "Censys credits creditBalance is missing");
  const balance = record(creditBalance.balance, "Censys credits balance is missing");
  if (typeof balance.value !== "number" || !Number.isFinite(balance.value)) {
    fail("CensysContractError", "Censys credits creditBalance.balance.value is missing or invalid");
  }
  const initial = isRecord(creditBalance.initialBalance) ? creditBalance.initialBalance.value : 0;
  const aggregations = isRecord(creditBalance.aggregations) ? creditBalance.aggregations : {};
  return {
    balance: balance.value,
    initialBalance: typeof initial === "number" && Number.isFinite(initial) ? initial : 0,
    nextExpiresAt: isRecord(creditBalance.nextExpiresAt) && typeof creditBalance.nextExpiresAt.value === "string"
      ? creditBalance.nextExpiresAt.value
      : null,
    dailyAverage: typeof aggregations.dailyAverage === "number" ? aggregations.dailyAverage : null,
    totalConsumed: typeof aggregations.totalCount === "number" ? aggregations.totalCount : null,
  };
}

async function fetchWire(page: Page, url: string, timeoutMessage: string): Promise<WireResponse> {
  return page.evaluate(async ({ requestUrl, timeoutMs, timeoutText }) => {
    if (new URL(requestUrl).origin !== "https://platform.censys.io") throw new Error("invalid Censys request origin");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(timeoutText)), timeoutMs);
    try {
      const response = await fetch(requestUrl, { credentials: "include", signal: controller.signal });
      return {
        status: response.status,
        contentType: response.headers.get("content-type") ?? "",
        body: await response.text(),
        retryAfter: response.headers.get("retry-after"),
        rateLimitLimit: response.headers.get("x-ratelimit-limit"),
        rateLimitRemaining: response.headers.get("x-ratelimit-remaining"),
        rateLimitReset: response.headers.get("x-ratelimit-reset"),
      };
    } finally {
      clearTimeout(timer);
    }
  }, { requestUrl: url, timeoutMs: REQUEST_TIMEOUT_MS, timeoutText: timeoutMessage });
}

async function fetchWithRetry(page: Page, url: string, timeoutMessage: string, context: AdapterContext): Promise<FetchedResponse> {
  const first = await fetchWire(page, url, timeoutMessage);
  const firstRetry = parseRetryAfter(first.retryAfter);
  if (first.status !== 429) return { ...first, attempts: 1, retryAfterMs: firstRetry };
  await sleep(Math.min(firstRetry ?? 1_000, RETRY_WAIT_CAP_MS), context.signal);
  const second = await fetchWire(page, url, timeoutMessage);
  return { ...second, attempts: 2, retryAfterMs: parseRetryAfter(second.retryAfter) ?? firstRetry };
}

function requireContract(result: FetchedResponse, contentType: string, label: string): void {
  if (result.status === 200 && result.contentType.toLowerCase().includes(contentType)) return;
  const name = result.status === 429
    ? "CensysRateLimitError"
    : result.status === 401 || result.status === 403
      ? "CensysAuthError"
      : result.status >= 500
        ? "CensysUpstreamError"
        : "CensysContractError";
  fail(name, `${label}: HTTP ${result.status}, content-type ${result.contentType}`, {
    httpStatus: result.status,
    retryable: result.status === 429 || result.status >= 500,
    retryAfterMs: result.retryAfterMs,
    attempts: result.attempts,
    headers: {
      retryAfter: result.retryAfter,
      rateLimitLimit: result.rateLimitLimit,
      rateLimitRemaining: result.rateLimitRemaining,
      rateLimitReset: result.rateLimitReset,
    },
  });
}

function parseBody(body: string, label: string): unknown {
  try {
    return JSON.parse(body);
  } catch (error) {
    fail("CensysContractError", `${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function ensureOrigin(page: Page): Promise<void> {
  let origin = "";
  try {
    origin = new URL(page.url()).origin;
  } catch {
    origin = "";
  }
  if (origin !== CENSYS_ORIGIN) {
    await page.goto(`${CENSYS_ORIGIN}/search`, { waitUntil: "domcontentloaded", timeout: REQUEST_TIMEOUT_MS });
  }
}

async function withWorkPage<T>(context: AdapterContext, run: (page: Page) => Promise<T>): Promise<T> {
  const shared = pageFor(context);
  const work = await shared.context().newPage();
  try {
    return await run(work);
  } finally {
    await work.close().catch(() => undefined);
  }
}

async function runCredits(_args: Record<string, unknown>, context: AdapterContext): Promise<Json> {
  return withWorkPage(context, async (page) => {
    await ensureOrigin(page);
    const result = await fetchWithRetry(page, `${CENSYS_ORIGIN}${CREDITS_PATH}`, "Censys credits request timed out", context);
    requireContract(result, "application/json", "Censys credits contract changed");
    return asJson({ ...normalizeCensysCredits(parseBody(result.body, "Censys credits response")), attempts: result.attempts });
  });
}

async function runSearch(args: Record<string, unknown>, context: AdapterContext): Promise<Json> {
  const query = textArg(args, "query");
  return withWorkPage(context, async (page) => {
    await ensureOrigin(page);
    const url = new URL(SEARCH_PATH, CENSYS_ORIGIN);
    url.searchParams.set("q", query);
    url.searchParams.set("_routes", "routes/api.search");
    const result = await fetchWithRetry(page, url.href, "Censys search request timed out", context);
    requireContract(result, "text/x-script", "Censys search contract changed");
    return asJson({ query, ...normalizeCensysSearch(parseBody(result.body, "Censys search response")), attempts: result.attempts });
  });
}

export const censysAdapter: AdapterDefinition = {
  id: "censys-platform",
  version: 1,
  description: "Censys host, web property, and certificate search plus credit balance through an authenticated browser context",
  hosts: ["censys.io", "platform.censys.io"],
  capabilities: ["internet-search", "host-search", "web-property-search", "certificate-search", "account-credits"],
  auth: {
    loginUrl: `${CENSYS_ORIGIN}/search`,
    domains: ["censys.io"],
    browserOrigins: [CENSYS_ORIGIN],
  },
  actions: {
    search: {
      description: "Search Censys hosts, web properties, and certificates with a Censys query",
      risk: "read",
      browser: "required",
      args: {
        query: { type: "string", description: "Censys search query", required: true, valueHint: "query" },
      },
      examples: ["search --query 'services.service_name: HTTP'", "search --query 'web.hostname: example.com'"],
      run: runSearch,
    },
    credits: {
      description: "Return the authenticated Censys account credit balance and usage summary",
      risk: "read",
      browser: "required",
      args: {},
      examples: ["credits"],
      run: runCredits,
    },
  },
};
