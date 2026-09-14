import type { Page } from "playwright-core";
import { ApiMakerError } from "../core/error.ts";
import type { AdapterAction, AdapterContext, AdapterDefinition, Json } from "../types.ts";
import { asJson, cap, pageFor, sleep } from "./helpers.ts";

export const FOFA_WEB_BASE = "https://fofa.info";
export const FOFA_WEB_SIZES = [10, 20, 30, 40, 50] as const;
export type FofaWebSize = (typeof FOFA_WEB_SIZES)[number];

const FILTER_RE = /^[a-z0-9_]+$/;
const PAGE_PACING_MS = 3000;
const STATE_TIMEOUT_MS = 25000;
const MAX_RATE_LIMIT_RETRIES = 1;
const RATE_RETRY_WAIT_MS = 10000;
const RATE_RETRY_AFTER_MS = 45000;
const MAX_CARDS = 60;
const QUERY_MAX_BYTES = 4000;

function validateFofaNativeCookies(cookieNames: readonly string[]): readonly string[] {
  return cookieNames.includes("fofa_token") ? [] : ["FOFA session"];
}

function fail(name: string, message: string): never {
  const error = new ApiMakerError(`${name}: ${message}`);
  error.name = name;
  throw error;
}

function rateLimitError(recovery: RateRecovery, contextLabel: string): never {
  const retryAfterMs = recovery.retries >= MAX_RATE_LIMIT_RETRIES ? RATE_RETRY_AFTER_MS : RATE_RETRY_WAIT_MS;
  const error = new ApiMakerError(`FofaRateLimitError: FOFA request rate was too high${contextLabel ? ` during ${contextLabel}` : ""}`);
  error.name = "FofaRateLimitError";
  (error as unknown as Record<string, unknown>)["retryable"] = true;
  (error as unknown as Record<string, unknown>)["retryAfterMs"] = retryAfterMs;
  throw error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asInt(value: unknown): number | null {
  return Number.isInteger(value) ? (value as number) : null;
}

function asText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : String(value);
}

export function parseWebQuery(raw: unknown, action: string): string {
  const value = String(raw ?? "").trim();
  if (!value) fail("InputError", `${action} requires a non-empty query`);
  if (Buffer.byteLength(value, "utf8") > QUERY_MAX_BYTES) {
    fail("InputError", `query exceeds ${QUERY_MAX_BYTES} UTF-8 bytes`);
  }
  return value;
}

function parseNumber(
  raw: unknown,
  fallback: unknown,
  valid: (value: number) => boolean,
  label: string,
  rule: string,
): number {
  const source = raw ?? fallback;
  const value = typeof source === "number" ? source : Number(source);
  if (!valid(value)) fail("InputError", `Invalid ${label}: "${String(raw ?? "")}". ${rule}`);
  return value;
}

export function parseWebSize(raw: unknown): FofaWebSize {
  return parseNumber(raw, 50, (value) => FOFA_WEB_SIZES.includes(value as FofaWebSize), "size", "Must be one of 10, 20, 30, 40, 50.") as FofaWebSize;
}

export function parseWebFilterType(raw: unknown): string {
  const value = String(raw ?? "last_year");
  if (!value || !FILTER_RE.test(value)) {
    fail(
      "InputError",
      `Invalid filter-type: "${value}". Must match ^[a-z0-9_]+$ (default last_year; e.g. last_year, all).`,
    );
  }
  return value;
}

export function parseWebPageCount(raw: unknown): number {
  return parseNumber(raw, undefined, (value) => Number.isInteger(value) && value >= 1 && value <= 100, "page-count", "Must be an integer between 1 and 100.");
}

export function encodeWebQuery(query: string): string {
  return Buffer.from(query, "utf-8").toString("base64");
}

export function buildResultUrl(queryB64: string, filterType: string): string {
  const encoded = encodeURIComponent(queryB64);
  if (filterType && filterType !== "last_year") {
    return `${FOFA_WEB_BASE}/result?qbase64=${encoded}&filter_type=${encodeURIComponent(filterType)}`;
  }
  return `${FOFA_WEB_BASE}/result?qbase64=${encoded}`;
}

export type FofaWebSignal = "ok" | "rate_limited" | "plan_limited" | "error";

export function classifyApiCode(code: unknown, message: unknown): FofaWebSignal {
  const text = String(message ?? "");
  const numeric = typeof code === "number" ? code : Number(code);
  if (numeric === 45012 || /45012|请求速度过快|调用接口频率超过限制/.test(text)) return "rate_limited";
  if (numeric === 800004 || /800004|权限不足|个人版权限/.test(text)) return "plan_limited";
  if (numeric === 0) return "ok";
  return "error";
}

export interface FofaSearchMeta {
  page: number | null;
  size: number | null;
}

export interface FofaWebResult {
  index: number;
  host: string | null;
  serviceUrl: string | null;
  ip: string | null;
  port: number | null;
  protocol: string | null;
  title: string | null;
  hostnames: string[];
  fid: string | null;
  country: string | null;
  countryCode: string | null;
  region: string | null;
  city: string | null;
  asn: string | null;
  organization: string | null;
  updateDate: string | null;
  httpHeader: string | null;
  tabLabels: string[];
  rawText: string | null;
  source: "api.intercept" | "rendered";
}

export interface FofaNormalizedPage {
  pageNumber: number | null;
  pageSize: number | null;
  totalResults: number | null;
  results: FofaWebResult[];
}

export function normalizeSearchResponse(
  payload: unknown,
  meta: FofaSearchMeta | null,
  expectedPage: number | null,
): FofaNormalizedPage | null {
  if (!isRecord(payload) || payload["code"] !== 0) return null;
  const data = payload["data"];
  if (!isRecord(data) || !Array.isArray(data["assets"])) return null;
  const pageRaw = data["page"];
  const pageInfo = isRecord(pageRaw) ? pageRaw : {};
  const pageNumber = asInt(pageInfo["num"]) ?? meta?.page ?? null;
  if (expectedPage !== null && pageNumber !== expectedPage) return null;
  const assets = data["assets"] as unknown[];
  const results: FofaWebResult[] = [];
  for (const [offset, item] of assets.slice(0, MAX_CARDS).entries()) {
    if (!isRecord(item)) return null;
    const host = asText(item["host"] ?? item["domain"] ?? item["ip"]);
    const serviceUrl = asText(item["link"]);
    const ip = asText(item["ip"]);
    const port = asInt(item["port"]);
    const mtime = asText(item["mtime"]);
    const labels: string[] = [];
    if (item["header"]) labels.push("header");
    if (item["banner"]) labels.push("banner");
    if (item["body"]) labels.push("body");
    const entry: FofaWebResult = {
      index: offset + 1,
      host: cap(host, 200),
      serviceUrl,
      ip,
      port: port !== null && port > 0 ? port : null,
      protocol: asText(item["protocol"] ?? item["base_protocol"]),
      title: cap(asText(item["title"]), 300),
      hostnames: host && ip && host !== ip ? [cap(host, 200) as string] : [],
      fid: asText(item["fid"]),
      country: cap(asText(item["country_en"] ?? item["country"]), 100),
      countryCode: asText(item["country_code2"]),
      region: cap(asText(item["region"]), 100),
      city: cap(asText(item["city"]), 100),
      asn: asInt(item["asn_no"]) !== null ? String(item["asn_no"]) : null,
      organization: cap(asText(item["org"] ?? item["asn_org"] ?? item["isp"]), 200),
      updateDate: typeof mtime === "string" ? mtime.slice(0, 10) : null,
      httpHeader: cap(asText(item["header"] ?? item["banner"]), 4000),
      tabLabels: labels,
      rawText: cap(asText(item["body"] ?? item["banner"] ?? item["header"]), 6000),
      source: "api.intercept",
    };
    if (entry.host || entry.ip || entry.serviceUrl) results.push(entry);
  }
  return {
    pageNumber,
    pageSize: asInt(pageInfo["size"]) ?? meta?.size ?? null,
    totalResults: asInt(pageInfo["total"]),
    results,
  };
}

export interface FofaStatsView {
  totalResults: number | null;
  uniqueIps: number | null;
  facets: Record<string, Json>;
}

export function normalizeStatsView(data: unknown): FofaStatsView {
  const root = isRecord(data) ? data : {};
  const payload = isRecord(root["data"]) ? (root["data"] as Record<string, unknown>) : {};
  const ranks = isRecord(payload["ranks"]) ? (payload["ranks"] as Record<string, unknown>) : {};
  const ent = (list: unknown, limit = 20): { name: Json; count: number; code: Json }[] => {
    if (!Array.isArray(list)) return [];
    return list.slice(0, limit).map((item) => {
      const row = isRecord(item) ? item : {};
      const rawCount = row["count"];
      return {
        name: (typeof row["name"] === "string" ? row["name"] : String(row["name"] ?? "")) as Json,
        count: typeof rawCount === "number" ? rawCount : parseInt(String(rawCount ?? ""), 10) || 0,
        code: (typeof row["code"] === "string" ? row["code"] : null) as Json,
      };
    });
  };
  const countries = Array.isArray(payload["countries"]) ? payload["countries"].slice(0, 25) : [];
  const countryFacet = countries.map((item) => {
    const row = isRecord(item) ? item : {};
    const regions = Array.isArray(row["regions"]) ? row["regions"].slice(0, 5) : [];
    return {
      name: row["name"],
      code: row["name_code"] ?? null,
      count: row["count"],
      regions: regions.map((region) => {
        const entry = isRecord(region) ? region : {};
        return { name: entry["name"], count: entry["count"] };
      }),
    };
  });
  const facets: Record<string, Json> = {};
  const facetRows: [string, unknown[]][] = [
    ["fingerprint", ent(ranks["fid"])],
    ["icon", ent(isRecord(payload["domains"]) ? payload["domains"]["list"] : [])],
    ["country", countryFacet],
    ["port", ent(ranks["port"])],
    ["server", ent(ranks["server"])],
    ["title", ent(ranks["title"])],
  ];
  for (const [name, rows] of facetRows) {
    if (rows.length > 0) facets[name] = rows as Json;
  }
  const distinct = isRecord(payload["distinct"]) ? (payload["distinct"] as Record<string, unknown>) : {};
  return {
    totalResults: typeof payload["size"] === "number" ? payload["size"] : null,
    uniqueIps:
      typeof distinct["ip"] === "number"
        ? (distinct["ip"] as number)
        : typeof payload["distinct_ips"] === "number"
          ? (payload["distinct_ips"] as number)
          : null,
    facets,
  };
}

export function dedupeKey(entry: Pick<FofaWebResult, "host" | "ip" | "port" | "fid">): string {
  return `${entry.host ?? ""}|${entry.ip ?? ""}|${entry.port ?? ""}|${entry.fid ?? ""}`;
}

export function dedupeResults<T extends Pick<FofaWebResult, "host" | "ip" | "port" | "fid">>(results: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of results) {
    const key = dedupeKey(entry);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(entry);
    }
  }
  return out;
}

interface CapturedPayload {
  code?: unknown;
  message?: unknown;
  data?: unknown;
}

interface Captured {
  stats: CapturedPayload | null;
  search: CapturedPayload | null;
  searchMeta: FofaSearchMeta | null;
  profile: CapturedPayload | null;
}

export interface RateRecovery {
  encountered: boolean;
  retries: number;
  waitedMs: number;
}

function emptyCaptured(): Captured {
  return { stats: null, search: null, searchMeta: null, profile: null };
}

function freshRecovery(): RateRecovery {
  return { encountered: false, retries: 0, waitedMs: 0 };
}

function resetSearchCapture(captured: Captured): void {
  captured.search = null;
  captured.searchMeta = null;
}

function attachResponseCapture(page: Page, captured: Captured): void {
  page.on("response", (res) => {
    const url = res.url();
    if (!url.startsWith("https://api.fofa.info/")) return;
    res
      .json()
      .then((data) => {
        if (!isRecord(data)) return;
        if (url.includes("/v1/search/stats?") && !url.includes("/stats/fid")) {
          captured.stats = data;
        } else if (url.includes("/v1/search?")) {
          captured.search = data;
          try {
            const parsed = new URL(url);
            captured.searchMeta = {
              page: parseInt(parsed.searchParams.get("page") ?? "", 10) || null,
              size: parseInt(parsed.searchParams.get("size") ?? "", 10) || null,
            };
          } catch {
            captured.searchMeta = { page: null, size: null };
          }
        } else if (url.includes("/v1/m/profile")) {
          captured.profile = data;
        }
      })
      .catch(() => undefined);
  });
}

async function evalPage<R, A = undefined>(page: Page, fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await page.evaluate(fn as never, arg as never);
    } catch (error) {
      if (/Execution context was destroyed/i.test(String((error as Error)?.message ?? error))) {
        lastError = error;
        await page.waitForTimeout(600);
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new Error("safeEval exhausted retries");
}

async function waitForState<T, A = undefined>(page: Page, fn: (arg: A) => T, timeoutMs: number, arg?: A): Promise<T | "timeout"> {
  try {
    const handle = await page.waitForFunction(fn as never, arg as never, { timeout: timeoutMs, polling: 400 });
    return (await handle.jsonValue()) as T;
  } catch {
    return "timeout";
  }
}

type SettleState = "api" | "items" | "empty" | "challenge" | "login" | "permission" | "rateLimit" | "structuredError" | "timeout";

async function settle(page: Page, timeoutMs = STATE_TIMEOUT_MS): Promise<SettleState> {
  const result = await waitForState(page, () => {
    const text = document.body ? document.body.innerText : "";
    const title = document.title || "";
    if (document.querySelector('.hsxa-meta-data-item .hsxa-host a[href^="http"]')) return "items";
    if (
      /just a moment/i.test(title) ||
      document.querySelector("#challenge-form, #cf-turnstile, #cf-wrapper, #challenge-platform")
    ) {
      return "challenge";
    }
    const codeMatch = text.match(/\[(\d{4,6})\]/);
    if (codeMatch) {
      const code = codeMatch[1];
      if (code === "800004") return "permission";
      if (code === "45012") return "rateLimit";
      return "structuredError";
    }
    const summaryEl = document.querySelector(".search-results-summary") as HTMLElement | null;
    if (summaryEl && summaryEl.innerText.trim() && /[\d,]/.test(summaryEl.innerText)) {
      const totalMatch = summaryEl.innerText.match(/[\d,]+/);
      const total = totalMatch ? parseInt(totalMatch[0].replace(/,/g, ""), 10) : null;
      if (total === 0) return "empty";
    }
    if (window.location.href.includes("/login") || (text.includes("登录") && text.includes("密码"))) return "login";
    return undefined;
  }, timeoutMs);
  if (typeof result === "string") return result as SettleState;
  return "timeout";
}

async function recoverRateLimit(page: Page, recovery: RateRecovery): Promise<boolean> {
  recovery.encountered = true;
  if (recovery.retries >= MAX_RATE_LIMIT_RETRIES) return false;
  recovery.retries += 1;
  await page.waitForTimeout(RATE_RETRY_WAIT_MS);
  recovery.waitedMs += RATE_RETRY_WAIT_MS;
  const refresh = page.locator("button, a, span").filter({ hasText: /^刷新重试$/ });
  if (await refresh.count()) {
    await refresh.first().evaluate((el) => (el as HTMLElement).click());
  } else {
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
  }
  return true;
}

async function navigateToQuery(
  page: Page,
  captured: Captured,
  recovery: RateRecovery,
  queryB64: string,
  filterType: string,
): Promise<SettleState> {
  const url = buildResultUrl(queryB64, filterType);
  const currentUrl = page.url().startsWith("http") ? page.url() : "";
  if (currentUrl.includes("fofa.info")) await page.waitForTimeout(2000);
  let navigationError: unknown = null;
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90000 });
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    if (/ERR_HTTP_RESPONSE_CODE_FAILURE|ERR_ABORTED|Timeout/i.test(message)) navigationError = error;
    else throw error;
  }
  let state = await settle(page);
  while (state === "rateLimit" && (await recoverRateLimit(page, recovery))) {
    state = await settle(page);
  }
  if (state === "timeout" && navigationError) throw navigationError;
  return state;
}

type FrontendOutcome = { available: boolean; payload?: CapturedPayload; error?: { name?: unknown; message?: unknown; code?: unknown } };

async function invokeFrontendSearch(
  page: Page,
  captured: Captured,
  recovery: RateRecovery,
  pageNumber: number,
  pageSize: number,
  queryB64: string,
  filterType: string,
): Promise<FrontendOutcome> {
  const invoke = (): Promise<FrontendOutcome> =>
    evalPage(
      page,
      async (input: { pageNumber: number; pageSize: number; queryB64: string; filterType: string }) => {
        const record = (value: unknown): value is Record<string, unknown> =>
          typeof value === "object" && value !== null && !Array.isArray(value);
        const moduleUrl = Array.from(document.scripts)
          .map((script) => script.src)
          .find((src) => /^https:\/\/v5static\.fofa\.info\/_nuxt\/[^/]+\.js$/.test(src));
        if (!moduleUrl) return { available: false };
        let module: Record<string, unknown>;
        try {
          module = (await import(moduleUrl)) as Record<string, unknown>;
        } catch {
          return { available: false };
        }
        const candidates = Object.entries(module).filter(([, value]) => {
          if (typeof value !== "function") return false;
          const source = Function.prototype.toString.call(value).replace(/\s+/g, "");
          return /^[A-Za-z_$][\w$]*=>[A-Za-z_$][\w$]*\(["']\/search["'],[A-Za-z_$][\w$]*\)$/.test(source);
        });
        if (candidates.length !== 1) return { available: false };
        const search = candidates[0]?.[1] as (args: Record<string, string>) => Promise<unknown>;
        try {
          const payload = await search({
            qbase64: input.queryB64,
            filter_type: input.filterType === "last_year" ? "" : input.filterType,
            page: String(input.pageNumber),
            size: String(input.pageSize),
          });
          return { available: true, payload: payload as CapturedPayload };
        } catch (error) {
          const detail = error as { name?: unknown; message?: unknown; data?: unknown; response?: unknown; code?: unknown };
          const data = record(detail.data) ? detail.data : {};
          const responseData = record(detail.response) ? detail.response : {};
          const responsePayload = record(responseData["data"]) ? responseData["data"] : {};
          return {
            available: true,
            error: {
              name: typeof detail.name === "string" ? detail.name : "Error",
              message: String(detail.message ?? error).slice(0, 300),
              code: data["code"] ?? responsePayload["code"] ?? detail.code ?? null,
            },
          };
        }
      },
      { pageNumber, pageSize, queryB64, filterType },
    );

  const classify = (outcome: FrontendOutcome): FrontendOutcome => {
    const err = outcome.error;
    if (!err) return outcome;
    const signal = classifyApiCode(err.code, err.message);
    if (signal === "rate_limited" || signal === "plan_limited") {
      return {
        available: true,
        payload: { code: signal === "rate_limited" ? 45012 : 800004, message: String(err.message ?? "").slice(0, 300) },
      };
    }
    fail("FofaFrontendApiError", "FOFA frontend search invocation failed");
  };

  let outcome = classify(await invoke());
  if (!outcome.available) return outcome;
  captured.search = outcome.payload ?? null;
  captured.searchMeta = { page: pageNumber, size: pageSize };
  if (captured.search?.code === 45012) {
    recovery.encountered = true;
    if (recovery.retries < MAX_RATE_LIMIT_RETRIES) {
      recovery.retries += 1;
      await page.waitForTimeout(RATE_RETRY_WAIT_MS);
      recovery.waitedMs += RATE_RETRY_WAIT_MS;
      outcome = classify(await invoke());
      captured.search = outcome.payload ?? null;
      captured.searchMeta = { page: pageNumber, size: pageSize };
    }
  }
  return outcome;
}

function normalizedOrThrow(
  captured: Captured,
  expectedPage: number,
  contextLabel: string,
): FofaNormalizedPage {
  const normalized = normalizeSearchResponse(captured.search, captured.searchMeta, expectedPage);
  if (!normalized) {
    fail("FofaApiContractError", `FOFA frontend search returned an unreadable success payload during ${contextLabel}`);
  }
  return normalized;
}

type StopReason = "max_pages_reached" | "no_next" | "rate_limited" | "plan_limit" | "empty";
const API_STOPS = {
  rate_limited: { stopReason: "rate_limited", notice: "[45012] FOFA request rate was too high" },
  plan_limited: { stopReason: "plan_limit", notice: "[800004] FOFA plan permission limit reached" },
} as const;

function paginationStop(state: SettleState, captured: Captured) {
  if (state === "permission" || captured.search?.code === 800004) return API_STOPS.plan_limited;
  if (state === "rateLimit") return API_STOPS.rate_limited;
  return null;
}

function handleApiSignal(
  captured: Captured,
  recovery: RateRecovery,
  contextLabel: string,
  partial = false,
) {
  const signal = classifyApiCode(captured.search?.code, captured.search?.message);
  if (signal === "ok") return null;
  if (signal === "error") {
    fail("FofaStructuredApiError", "FOFA search returned a structured upstream error");
  }
  if (partial) return API_STOPS[signal];
  if (signal === "rate_limited") rateLimitError(recovery, contextLabel);
  fail("FofaPlanLimitError", "FOFA plan permission limit ([800004]) reached before any results were collected");
}

async function directPageOne(
  page: Page,
  captured: Captured,
  recovery: RateRecovery,
  queryB64: string,
  filterType: string,
  size: FofaWebSize,
): Promise<FofaNormalizedPage | null> {
  await page.goto(`${FOFA_WEB_BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  const outcome = await invokeFrontendSearch(page, captured, recovery, 1, size, queryB64, filterType);
  if (!outcome.available) return null;
  handleApiSignal(captured, recovery, "direct search");
  return normalizedOrThrow(captured, 1, "direct search");
}

type SummaryView = Awaited<ReturnType<typeof parseSummary>>;

async function parseSummary(page: Page) {
  return evalPage(page, () => {
    const el = document.querySelector(".search-results-summary") as HTMLElement | null;
    const text = el ? el.innerText : "";
    const nums = Array.from(el ? el.querySelectorAll('.hsxa-summary-text [class*="--color-main"]') : [])
      .map((node) => parseInt((node as HTMLElement).innerText.replace(/,/g, ""), 10))
      .filter((n) => !isNaN(n));
    const strictModes = el
      ? Array.from(el.querySelectorAll('[class*="--color-keyword-search-font"]'))
          .map((node) => (node as HTMLElement).innerText.trim())
          .filter(Boolean)
      : [];
    const modeMatch = text.match(/(关键词搜索|全文搜索|Keyword Search|Full-text Search|Full Text Search)/i);
    const filterWrap = el ? el.querySelector(".hsxa-summary-filter-wrap") : null;
    let filterText = filterWrap ? (filterWrap as HTMLElement).innerText.trim() : null;
    if (!filterText || /^[\d.]+$/.test(filterText)) {
      const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
      const last = lines.length > 0 ? lines[lines.length - 1] : null;
      filterText = last && !/^[\d.,]+$/.test(last) ? last.slice(0, 40) : null;
    }
    return {
      total: nums.length >= 1 ? (nums[0] as number) : null,
      uniqueIps: nums.length >= 2 ? (nums[1] as number) : null,
      durationMs: nums.length >= 3 ? (nums[2] as number) : null,
      searchMode: ((strictModes[0] as string | undefined) ?? modeMatch?.[1] ?? null),
      filterText: filterText && filterText.length <= 40 ? filterText : null,
    };
  });
}

type PaginationView = Awaited<ReturnType<typeof parsePagination>>;

async function parsePagination(page: Page) {
  return evalPage(page, () => {
    const totalEl = document.querySelector(".el-pagination__total");
    const sizesEl = document.querySelector(".el-pagination__sizes");
    const paginationEl = document.querySelector(".el-pagination");
    const pagerActive = document.querySelector(".el-pager .is-active");
    const pageNums = Array.from(document.querySelectorAll(".el-pager li.number"))
      .map((li) => parseInt(((li as HTMLElement).innerText || "").trim(), 10))
      .filter((n) => !isNaN(n));
    const nextBtn = document.querySelector(".el-pagination .btn-next");
    const prevBtn = document.querySelector(".el-pagination .btn-prev");
    const totalMatch = totalEl ? (totalEl as HTMLElement).innerText.match(/([\d,]+)/) : null;
    const sizeMatch =
      (sizesEl ? (sizesEl as HTMLElement).innerText.match(/(\d+)/) : null) ||
      ((paginationEl ? (paginationEl as HTMLElement).innerText : "").match(/(\d+)\s*(?:条\/页|\/page)/i));
    return {
      totalFromPager: totalMatch ? parseInt((totalMatch[1] as string).replace(/,/g, ""), 10) : null,
      currentSize: sizeMatch ? parseInt(sizeMatch[1] as string, 10) : null,
      activePage: pagerActive ? parseInt(((pagerActive as HTMLElement).innerText || "").trim(), 10) : null,
      pageNumbers: pageNums,
      nextDisabled: !nextBtn || nextBtn.classList.contains("is-disabled") || (nextBtn as HTMLButtonElement).disabled,
      prevDisabled: !prevBtn || prevBtn.classList.contains("is-disabled") || (prevBtn as HTMLButtonElement).disabled,
    };
  });
}

async function parseCards(page: Page): Promise<FofaWebResult[]> {
  return evalPage(page, () => {
    const decodeQbase64 = (href: string): string | null => {
      try {
        const raw = decodeURIComponent((href.split("?qbase64=")[1] || "").split("&")[0] || "");
        return raw ? atob(raw) : null;
      } catch {
        return null;
      }
    };
    const readField = (href: string): { field: string; value: string } | null => {
      const decoded = decodeQbase64(href);
      if (!decoded) return null;
      const match = decoded.match(/^([a-z_][a-z0-9_]*)\s*=\s*"?([^"]*)"?$/i);
      return match ? { field: (match[1] as string).toLowerCase(), value: match[2] as string } : null;
    };
    const capText = (value: string | null, limit: number): string | null => {
      if (!value) return value;
      const text = String(value).slice(0, limit);
      return text.length < String(value).length ? `${text}... [truncated]` : text;
    };
    const cards = Array.from(document.querySelectorAll(".hsxa-meta-data-item"));
    return cards.slice(0, 60).map((card, index) => {
      const text = ((card as HTMLElement).innerText || "").replace(/\s+/g, " ").trim();
      const lv1 = card.querySelector(".hsxa-meta-data-list-revision-lv1");
      const left = card.querySelector(".hsxa-meta-data-list-main-left");
      const right = card.querySelector(".hsxa-meta-data-list-main-right");
      const hostLink = lv1 ? lv1.querySelector('.hsxa-host a[href^="http"]') : null;
      const fidEl = lv1 ? lv1.querySelector(".hsxa-fid a.hsxa-fid-box") : null;
      const portEl = lv1 ? lv1.querySelector(".hsxa-port") : null;
      const titleEl = left ? left.querySelector("p.hsxa-one-line") : null;
      const ipEl = left ? left.querySelector(".hsxa-ip a.hsxa-jump-a") : null;
      const jumps = left ? Array.from(left.querySelectorAll("a.hsxa-jump-a")) : [];

      let country: string | null = null;
      let countryCode: string | null = null;
      let region: string | null = null;
      let city: string | null = null;
      let asn: string | null = null;
      let organization: string | null = null;
      for (const anchor of jumps) {
        const parsed = readField(anchor.getAttribute("href") || "");
        if (!parsed) continue;
        const label = (anchor as HTMLElement).innerText.trim() || parsed.value;
        if (parsed.field === "country") {
          country = label;
          countryCode = parsed.value;
        } else if (parsed.field === "region") region = label;
        else if (parsed.field === "city") city = label;
        else if (parsed.field === "asn") asn = label;
        else if (parsed.field === "org") organization = label;
      }

      const dateMatch = (left ? (left as HTMLElement).innerText : "").match(/\b(20\d{2}-\d{2}-\d{2})\b/);
      let header: string | null = null;
      let bannerBody: string | null = null;
      const tabLabels: string[] = [];
      const activeLabel =
        right && right.querySelector(".hsxa-meta-tab-pane.active .tab-content")
          ? ((right.querySelector(".hsxa-meta-tab-pane.active .tab-content") as HTMLElement).innerText.trim() || null)
          : null;
      if (right) {
        for (const pane of Array.from(right.querySelectorAll(".hsxa-meta-tab-pane"))) {
          const label = ((pane.querySelector(".tab-content") as HTMLElement | null)?.innerText || "").trim();
          if (label) tabLabels.push(label);
        }
        const activeBody = ((right.querySelector(".hsxa-body-content .el-scrollbar__view") as HTMLElement | null)?.innerText || "");
        if (activeLabel) {
          if (/^header$/i.test(activeLabel)) header = activeBody;
          else if (/^banner$/i.test(activeLabel)) bannerBody = activeBody;
        }
      }

      const serviceUrl = hostLink ? hostLink.getAttribute("href") : null;
      const host = hostLink ? (hostLink as HTMLElement).innerText.trim() : null;
      const ip = ipEl ? (ipEl as HTMLElement).innerText.trim() : null;
      let protocol: string | null = null;
      if (serviceUrl) {
        try {
          protocol = new URL(serviceUrl).protocol.replace(":", "");
        } catch {
          protocol = null;
        }
      }
      const port = portEl ? parseInt(((portEl as HTMLElement).innerText || "").trim(), 10) : null;
      const title = titleEl ? (titleEl as HTMLElement).innerText.trim() : null;
      return {
        index: index + 1,
        host: capText(host, 200),
        serviceUrl,
        ip,
        port: Number.isInteger(port) && (port as number) > 0 ? (port as number) : null,
        protocol,
        title: capText(title, 300),
        hostnames: host && host !== ip ? [capText(host, 200) as string] : [],
        fid: fidEl ? (fidEl as HTMLElement).innerText.trim() : null,
        country: capText(country, 100),
        countryCode,
        region: capText(region, 100),
        city: capText(city, 100),
        asn,
        organization: capText(organization, 200),
        updateDate: dateMatch?.[1] ?? null,
        httpHeader: capText(header || bannerBody, 4000),
        tabLabels: tabLabels.slice(0, 8),
        rawText: capText(text, 6000),
        source: "rendered",
      };
    });
  });
}

async function ensureRenderedCards(
  page: Page,
  captured: Captured,
  recovery: RateRecovery,
  queryB64: string,
  filterType: string,
  expectedTotal: number | null,
): Promise<{ results: FofaWebResult[]; recovery: { waitedMs: number; reloads: number } }> {
  const usable = (list: FofaWebResult[]): FofaWebResult[] =>
    list.filter((entry) => entry.host || entry.ip || entry.serviceUrl);
  let results = usable(await parseCards(page));
  const renderRecovery = { waitedMs: 0, reloads: 0 };
  if (results.length > 0 || expectedTotal === 0) return { results, recovery: renderRecovery };

  const waitStarted = Date.now();
  await waitForState(
    page,
    () => {
      if (document.querySelector('.hsxa-meta-data-item .hsxa-host a[href^="http"]')) return true;
      const text = document.body ? document.body.innerText : "";
      return (
        /\[(?:45012|800004)\]/.test(text) || /just a moment/i.test(document.title || "") || location.href.includes("/login")
      );
    },
    10000,
  );
  renderRecovery.waitedMs = Date.now() - waitStarted;
  results = usable(await parseCards(page));
  if (results.length > 0) return { results, recovery: renderRecovery };

  renderRecovery.reloads = 1;
  resetSearchCapture(captured);
  const state = await navigateToQuery(page, captured, recovery, queryB64, filterType);
  if (state === "challenge") fail("FofaChallengeError", "Cloudflare challenge encountered while recovering incomplete FOFA results");
  if (state === "login") fail("ExpiredLoginError", "FOFA login wall detected while recovering incomplete FOFA results");
  if (state === "permission" || captured.search?.code === 800004) {
    fail("FofaPlanLimitError", "FOFA plan permission limit reached while recovering incomplete results");
  }
  if (state === "rateLimit") rateLimitError(recovery, "render recovery");
  await waitForState(
    page,
    () => !!document.querySelector('.hsxa-meta-data-item .hsxa-host a[href^="http"]'),
    10000,
  );
  results = usable(await parseCards(page));
  if (results.length > 0) return { results, recovery: renderRecovery };

  fail("FofaIncompleteRenderError", "FOFA result cards remained unavailable after a bounded wait and one reload");
}

async function ensurePagination(
  page: Page,
  pagination: PaginationView,
  totalResults: number | null,
  pageSize: number,
): Promise<{ pagination: PaginationView; recovery: { waitedMs: number } }> {
  const recovery = { waitedMs: 0 };
  if (totalResults === null || totalResults <= pageSize || pagination.pageNumbers.length > 0) {
    return { pagination, recovery };
  }
  const started = Date.now();
  await waitForState(page, () => document.querySelectorAll(".el-pager li.number").length > 0, 10000);
  recovery.waitedMs = Date.now() - started;
  return { pagination: await parsePagination(page), recovery };
}

async function settlePageNumber(
  page: Page,
  captured: Captured,
  expectedPage: number,
  timeoutMs = STATE_TIMEOUT_MS,
): Promise<"api" | "items" | "challenge" | "login" | "permission" | "rateLimit" | "structuredError" | "timeout"> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (captured.search) {
      if (captured.search.code === 45012) return "rateLimit";
      if (captured.search.code === 800004) return "permission";
      if (captured.search.code !== 0) return "structuredError";
      if (captured.searchMeta?.page === expectedPage) {
        const data = captured.search.data;
        if (isRecord(data) && Array.isArray(data["assets"])) return "api";
      }
    }
    const state = await evalPage(page, (pageNumber: number) => {
      const text = document.body ? document.body.innerText : "";
      const title = document.title || "";
      if (/just a moment/i.test(title)) return "challenge";
      const codeMatch = text.match(/\[(\d{4,6})\]/);
      if (codeMatch?.[1] === "45012") return "rateLimit";
      if (codeMatch?.[1] === "800004") return "permission";
      if (codeMatch) return "structuredError";
      if (location.href.includes("/login")) return "login";
      const active = document.querySelector(".el-pager .is-active");
      const activePage = active ? parseInt(((active as HTMLElement).innerText || "").trim(), 10) : null;
      const hasCard = !!document.querySelector('.hsxa-meta-data-item .hsxa-host a[href^="http"]');
      return activePage === pageNumber && hasCard ? "items" : null;
    }, expectedPage);
    if (state) return state;
    await page.waitForTimeout(400);
  }
  return "timeout";
}

async function pollForStats(captured: Captured, limitMs = 4000): Promise<CapturedPayload | null> {
  const deadline = Date.now() + limitMs;
  while (!captured.stats && Date.now() < deadline) {
    await sleep(100);
  }
  return captured.stats;
}

async function parseStatsTabUI(page: Page): Promise<Record<string, { name: string; count: number }[]>> {
  return evalPage(page, async () => {
    const tabs = Array.from(document.querySelectorAll(".el-tabs__item"));
    const statsTab = tabs.find((tab) => ((tab as HTMLElement).innerText || "").trim() === "数据统计");
    if (statsTab) (statsTab as HTMLElement).click();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const text = document.body ? document.body.innerText : "";
    const groups: Record<string, { name: string; count: number }[]> = {};
    const headings = ["网站指纹排名", "相关Icon", "国家/地区排名", "端口排名", "Server排名", "网站标题排名"];
    for (const heading of headings) {
      const index = text.indexOf(heading);
      if (index < 0) continue;
      const chunk = text.slice(index + heading.length, index + heading.length + 500);
      const entries: { name: string; count: number }[] = [];
      const lines = chunk.split("\n").map((line) => line.trim());
      for (let i = 0; i + 1 < lines.length && entries.length < 10; i += 2) {
        const name = lines[i] as string;
        const count = parseInt(((lines[i + 1] as string) || "").replace(/,/g, ""), 10);
        if (name && !isNaN(count) && name !== heading) entries.push({ name: name.slice(0, 120), count });
      }
      if (entries.length > 0) groups[heading] = entries;
    }
    return groups;
  });
}

async function applySize(page: Page, recovery: RateRecovery, desiredSize: FofaWebSize): Promise<SettleState> {
  let pagination = await parsePagination(page);
  if (pagination.currentSize === desiredSize) return "items";
  let state = await settle(page, 8000);
  while (state === "rateLimit" && (await recoverRateLimit(page, recovery))) {
    state = await settle(page, 15000);
  }
  if (state === "permission") return "permission";
  pagination = await parsePagination(page);
  if (pagination.currentSize === desiredSize) return "items";
  if ((await page.locator(".el-pagination__sizes .el-select__wrapper").count()) === 0) return "items";
  await sleep(PAGE_PACING_MS);
  const optionPattern = new RegExp(`^${desiredSize}\\s*(?:条/页|/\\s*page)?$`, "i");
  let option = page.locator("[role=option]:visible, .el-select-dropdown__item:visible").filter({ hasText: optionPattern });
  if ((await option.count()) === 0) {
    const trigger = page.locator(".el-pagination__sizes .el-select__wrapper");
    const expanded = await trigger.locator("input[role=combobox]").getAttribute("aria-expanded").catch(() => null);
    if (expanded === "true") {
      await trigger.evaluate((el) => (el as HTMLElement).click());
      await page.waitForTimeout(250);
    }
    await trigger.evaluate((el) => (el as HTMLElement).click());
    await waitForState(
      page,
      (size: number) =>
        Array.from(document.querySelectorAll("[role=option], .el-select-dropdown__item")).some((el) => {
          const visible = !!(el as HTMLElement).offsetWidth || !!(el as HTMLElement).offsetHeight || el.getClientRects().length;
          return visible && new RegExp(`^${size}\\s*(?:条/页|/\\s*page)?$`, "i").test(((el as HTMLElement).innerText || "").trim());
        }),
      10000,
      desiredSize,
    );
    option = page.locator("[role=option]:visible, .el-select-dropdown__item:visible").filter({ hasText: optionPattern });
    if ((await option.count()) === 0) {
      await trigger.press("Enter").catch(() => undefined);
      await page.waitForTimeout(750);
      option = page.locator("[role=option]:visible, .el-select-dropdown__item:visible").filter({ hasText: optionPattern });
    }
  }
  if ((await option.count()) === 0) {
    fail("FofaApiContractError", `Size option "${desiredSize}条/页" not found in FOFA pagination menu`);
  }
  await option.first().evaluate((el) => (el as HTMLElement).click());
  await waitForState(
    page,
    (size: number) => {
      const pager = document.querySelector(".el-pagination");
      const match = pager ? ((pager as HTMLElement).innerText.match(/(\d+)\s*(?:条\/页|\/page)/i) || []) : [];
      return match.length > 0 && parseInt(match[1] as string, 10) === size && !!document.querySelector(".hsxa-meta-data-item");
    },
    25000,
    desiredSize,
  );
  let settled = await settle(page);
  if (settled === "rateLimit" && (await recoverRateLimit(page, recovery))) {
    settled = await settle(page);
  }
  return settled;
}

function checkResultState(
  captured: Captured,
  recovery: RateRecovery,
  state: SettleState,
  contextLabel: string,
): void {
  if (state === "challenge") fail("FofaChallengeError", "Cloudflare challenge encountered on FOFA result page");
  if (state === "login") fail("ExpiredLoginError", "FOFA login wall detected: session or profile is unauthenticated");
  if (state === "permission" || captured.search?.code === 800004) {
    fail(
      "FofaPlanLimitError",
      "FOFA plan permission limit ([800004]) reached before any results were collected",
    );
  }
  if (state === "rateLimit") rateLimitError(recovery, contextLabel);
  if (state === "timeout" || state === "structuredError") {
    fail(
      "FofaApiContractError",
      state === "timeout"
        ? "FOFA result page did not settle into items, a zero-result summary, or an error state"
        : "FOFA structured error on result page",
    );
  }
}

async function withWorkPage<T>(context: AdapterContext, fn: (page: Page) => Promise<T>): Promise<T> {
  const shared = pageFor(context);
  let work: Page | null = null;
  try {
    try {
      work = await shared.context().newPage();
    } catch {
      work = shared;
    }
    return await fn(work);
  } finally {
    if (work && work !== shared) await work.close().catch(() => undefined);
  }
}

interface QueryInput {
  query: string;
  queryB64: string;
  filterType: string;
}

interface SearchInput extends QueryInput {
  size: FofaWebSize;
}

function startSession(page: Page) {
  const session = { captured: emptyCaptured(), recovery: freshRecovery() };
  attachResponseCapture(page, session.captured);
  return session;
}

async function loadRenderedQuery(
  page: Page,
  session: ReturnType<typeof startSession>,
  input: QueryInput,
  contextLabel: string,
  size?: FofaWebSize,
): Promise<SummaryView> {
  const { captured, recovery } = session;
  const state = await navigateToQuery(page, captured, recovery, input.queryB64, input.filterType);
  checkResultState(captured, recovery, state, contextLabel);
  await pollForStats(captured, 4000);
  const summary = await parseSummary(page);
  if (size === undefined) return summary;
  const applyState = await applySize(page, recovery, size);
  if (applyState === "permission" || captured.search?.code === 800004) {
    fail("FofaPlanLimitError", "FOFA plan permission limit ([800004]) reached");
  }
  if (applyState === "rateLimit") rateLimitError(recovery, "page-size selection");
  if (applyState === "timeout") fail("FofaApiContractError", "FOFA result page did not settle after applying page size");
  return summary;
}

async function prepareRenderedPageOne(
  page: Page,
  session: ReturnType<typeof startSession>,
  input: SearchInput,
  initialSummary: SummaryView,
) {
  const { captured, recovery } = session;
  let pagination = await parsePagination(page);
  let stats = normalizeStatsView(captured.stats);
  let totalResults = stats.totalResults ?? pagination.totalFromPager ?? initialSummary.total;
  const rendered = await ensureRenderedCards(page, captured, recovery, input.queryB64, input.filterType, totalResults);
  const summary = await parseSummary(page);
  pagination = await parsePagination(page);
  stats = normalizeStatsView(captured.stats);
  totalResults = stats.totalResults ?? pagination.totalFromPager ?? summary.total;
  const paginationReady = await ensurePagination(page, pagination, totalResults, input.size);
  return {
    summary,
    pagination: paginationReady.pagination,
    stats,
    totalResults,
    uniqueIps: stats.uniqueIps ?? summary.uniqueIps,
    rendered,
    paginationRecovery: paginationReady.recovery,
  };
}

function queryFields(input: SearchInput) {
  return { query: input.query, queryB64: input.queryB64, size: input.size, filterType: input.filterType };
}

function searchPayload(input: SearchInput, results: FofaWebResult[], details: Record<string, unknown>) {
  return { ...queryFields(input), ...details, results, resultsCount: results.length } as unknown as Record<string, Json>;
}

function pagesPayload(
  input: SearchInput & { pageCount: number },
  results: FofaWebResult[],
  fetchedPageNumbers: number[],
  facets: Record<string, Json>,
) {
  return {
    ...queryFields(input),
    requestedPages: input.pageCount,
    fetchedPageNumbers,
    resultsCount: results.length,
    results,
    facets,
  } as unknown as Record<string, Json>;
}

async function runWebSearch(page: Page, input: SearchInput, context: AdapterContext): Promise<Record<string, Json>> {
  return runWebSearchPages(page, { ...input, pageCount: 1 }, context, true);
}

async function runWebSearchPages(
  page: Page,
  input: SearchInput & { pageCount: number },
  context: AdapterContext,
  singlePage = false,
): Promise<Record<string, Json>> {
  const session = startSession(page);
  const { captured, recovery } = session;

  const direct = await directPageOne(page, captured, recovery, input.queryB64, input.filterType, input.size);
  if (direct) {
    if (singlePage) {
      const data = isRecord(captured.search?.data) ? captured.search.data : {};
      return searchPayload(input, direct.results, {
        totalResults: direct.totalResults,
        uniqueIps: null,
        searchMode: typeof data["mode"] === "string" ? data["mode"] : null,
        searchDurationMs: typeof data["took"] === "number" ? data["took"] : null,
        filterText: null,
        pagination: {
          totalFromPager: direct.totalResults,
          currentSize: direct.pageSize,
          activePage: 1,
          pageNumbers: [],
          nextDisabled: direct.totalResults !== null && direct.totalResults <= input.size,
          prevDisabled: true,
        },
        searchTransport: { source: "frontend.module" },
        rateLimitRecovery: { ...recovery },
      });
    }
    const totalPages = direct.totalResults !== null ? Math.ceil(direct.totalResults / input.size) : null;
    let results = dedupeResults(direct.results);
    const fetchedPageNumbers = direct.pageNumber === null ? [] : [direct.pageNumber];
    let stopReason: StopReason = "max_pages_reached";
    let notice: string | null = null;
    for (let current = 2; current <= input.pageCount; current += 1) {
      if (totalPages !== null && current > totalPages) {
        stopReason = "no_next";
        break;
      }
      await sleep(PAGE_PACING_MS, context.signal);
      resetSearchCapture(captured);
      const outcome = await invokeFrontendSearch(page, captured, recovery, current, input.size, input.queryB64, input.filterType);
      if (!outcome.available) {
        fail("FofaApiContractError", "FOFA frontend search function became unavailable");
      }
      const partial = handleApiSignal(captured, recovery, "pagination", true);
      if (partial) {
        ({ stopReason, notice } = partial);
        break;
      }
      const apiPage = normalizeSearchResponse(captured.search, captured.searchMeta, current);
      if (!apiPage || apiPage.results.length === 0) {
        stopReason = "no_next";
        break;
      }
      results = dedupeResults([...results, ...apiPage.results]);
      if (apiPage.pageNumber !== null) fetchedPageNumbers.push(apiPage.pageNumber);
    }
    return {
      ...pagesPayload(input, results, fetchedPageNumbers, {}),
      totalResults: direct.totalResults,
      uniqueIps: null,
      searchTransport: { source: "frontend.module" },
      stopReason,
      notice,
      rateLimitRecovery: { ...recovery },
    } as unknown as Record<string, Json>;
  }

  const initialSummary = await loadRenderedQuery(page, session, input, "initial search", input.size);
  const ready = await prepareRenderedPageOne(page, session, input, initialSummary);
  const { stats, totalResults, uniqueIps, rendered } = ready;
  let pagination = ready.pagination;

  if (singlePage) {
    return searchPayload(input, rendered.results, {
      totalResults,
      uniqueIps,
      searchMode: ready.summary.searchMode,
      searchDurationMs: ready.summary.durationMs,
      filterText: ready.summary.filterText,
      pagination,
      searchTransport: { source: "rendered" },
      renderRecovery: rendered.recovery,
      paginationRecovery: ready.paginationRecovery,
      rateLimitRecovery: recovery,
    });
  }

  const mergedFacets: Record<string, Json> = { ...(stats.facets as Record<string, Json>) };
  const mergeFacetEntries = (facets: Record<string, Json>): void => {
    for (const [key, entries] of Object.entries(facets)) {
      if (!Array.isArray(entries)) continue;
      const current = Array.isArray(mergedFacets[key]) ? mergedFacets[key] : [];
      mergedFacets[key] = [...new Map([...current, ...entries].map((entry) => [JSON.stringify(entry), entry])).values()] as Json;
    }
  };

  if (rendered.results.length === 0 || totalResults === 0) {
    return {
      ...pagesPayload(input, [], [], mergedFacets),
      totalResults: 0,
      uniqueIps: 0,
      searchTransport: { source: "rendered" },
      renderRecovery: rendered.recovery,
      paginationRecovery: ready.paginationRecovery,
      rateLimitRecovery: { ...recovery },
      stopReason: "empty",
      notice: null,
    } as unknown as Record<string, Json>;
  }

  let merged = dedupeResults(rendered.results);
  const fetchedPageNumbers = [1];
  let stopReason: StopReason = "max_pages_reached";
  let notice: string | null = null;
  const totalPages = totalResults !== null && input.size > 0 ? Math.ceil(totalResults / input.size) : null;

  if (input.pageCount > 1 && totalResults !== null && totalResults > input.size && !pagination.pageNumbers.includes(2)) {
    fail(
      "FofaIncompletePaginationError",
      `FOFA pagination remained unavailable after waiting ${ready.paginationRecovery.waitedMs} ms`,
    );
  }

  for (let current = 2; current <= input.pageCount; current += 1) {
    if (totalPages !== null && current > totalPages) {
      stopReason = "no_next";
      break;
    }
    await sleep(PAGE_PACING_MS, context.signal);
    const target = page.locator(".el-pager li.number").filter({ hasText: new RegExp(`^${current}$`) });
    if ((await target.count()) === 0) {
      stopReason = "no_next";
      break;
    }
    resetSearchCapture(captured);
    await target.first().scrollIntoViewIfNeeded().catch(() => undefined);
    await target.first().evaluate((el) => (el as HTMLElement).click());
    let settled = await settlePageNumber(page, captured, current);
    while (settled === "rateLimit" && (await recoverRateLimit(page, recovery))) {
      settled = await settlePageNumber(page, captured, current);
    }
    if (settled === "challenge") fail("FofaChallengeError", "Cloudflare challenge encountered during FOFA pagination");
    if (settled === "login") fail("ExpiredLoginError", "FOFA login wall detected during FOFA pagination");
    const partial = paginationStop(settled, captured);
    if (partial) {
      ({ stopReason, notice } = partial);
      break;
    }
    if (settled === "items" || settled === "api") {
      const apiPage = normalizeSearchResponse(captured.search, captured.searchMeta, current);
      const cards = apiPage ? apiPage.results : await parseCards(page);
      if (cards.length === 0) {
        stopReason = "no_next";
        break;
      }
      merged = dedupeResults([...merged, ...cards]);
      fetchedPageNumbers.push(current);
      if (captured.stats) mergeFacetEntries(normalizeStatsView(captured.stats).facets as Record<string, Json>);
      if (apiPage) {
        await waitForState(
          page,
          (pageNumber: number) => {
            const active = document.querySelector(".el-pager .is-active");
            return active && parseInt(((active as HTMLElement).innerText || "").trim(), 10) === pageNumber;
          },
          5000,
          current,
        );
      }
      const pagerNow = await parsePagination(page);
      if (!apiPage && (pagerNow.pageNumbers.length === 0 || (pagerNow.activePage !== null && pagerNow.activePage !== current))) {
        stopReason = "no_next";
        break;
      }
    } else {
      stopReason = "no_next";
      break;
    }
  }

  return {
    ...pagesPayload(input, merged, fetchedPageNumbers, mergedFacets),
    totalResults,
    uniqueIps,
    searchTransport: { source: "rendered" },
    renderRecovery: rendered.recovery,
    paginationRecovery: ready.paginationRecovery,
    rateLimitRecovery: recovery,
    stopReason,
    notice,
  } as unknown as Record<string, Json>;
}

async function runWebStats(
  page: Page,
  input: QueryInput,
): Promise<Record<string, Json>> {
  const session = startSession(page);
  const { captured, recovery } = session;
  const summary = await loadRenderedQuery(page, session, input, "stats search");

  const normalized = normalizeStatsView(captured.stats);
  let facets = normalized.facets;
  let facetSource = Object.keys(facets).length > 0 ? "api.intercept" : "ui.tab";
  if (Object.keys(facets).length === 0) {
    facets = (await parseStatsTabUI(page)) as unknown as Record<string, Json>;
    facetSource = "ui.tab";
  }
  return {
    query: input.query,
    filterType: input.filterType,
    totalResults: normalized.totalResults ?? summary.total,
    uniqueIps: normalized.uniqueIps ?? summary.uniqueIps,
    searchMode: summary.searchMode,
    searchDurationMs: summary.durationMs,
    filterText: summary.filterText,
    facetSource,
    facets,
    rateLimitRecovery: { ...recovery },
  };
}

async function runWebAccount(page: Page): Promise<Record<string, Json>> {
  const captured = emptyCaptured();
  attachResponseCapture(page, captured);
  await page.goto(`${FOFA_WEB_BASE}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(1500);
  let waited = 0;
  while (!captured.profile && waited < 80) {
    await page.waitForTimeout(150);
    waited += 1;
  }
  if (!captured.profile) {
    fail("ExpiredLoginError", "FOFA account state unavailable because the session is unauthenticated");
  }
  const profile = captured.profile as unknown as Record<string, unknown>;
  const data = isRecord(profile["data"]) ? (profile["data"] as Record<string, unknown>) : {};
  const info = isRecord(data["info"]) ? (data["info"] as Record<string, unknown>) : {};
  const limits = isRecord(info["data_limit"]) ? (info["data_limit"] as Record<string, unknown>) : {};
  const num = (value: unknown): number | null => (typeof value === "number" ? value : null);
  const bool = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
  return {
    account: {
      username: asText(info["username"]),
      nickname: asText(info["nickname"]),
      category: asText(info["category"]),
      rankName: asText(info["rank_name"]),
      rankLevel: num(info["rank_level"]),
      isAdmin: bool(info["is_admin"]),
      accountStatus: asText(info["account_status"]),
      riskState: asText(info["risk_state"]),
      credits: num(info["credits"]),
      coins: num(info["coins"]),
      fofaPoint: num(info["fofa_point"]),
      canPayCoins: num(info["can_pay_coins"]),
      createdAt: asText(info["created_at"]),
      dataLimit: {
        webQuery: num(limits["web_query"]),
        webData: num(limits["web_data"]),
        apiQuery: num(limits["api_query"]),
        apiData: num(limits["api_data"]),
        query: num(limits["query"]),
        data: num(limits["data"]),
      },
    },
  };
}

type PageRunner<T> = (page: Page, input: T, context: AdapterContext) => Promise<Record<string, Json>>;

function pageAction<T>(parse: (args: Record<string, unknown>) => T, run: PageRunner<T>): AdapterAction["run"] {
  return async (args, context) => asJson(await withWorkPage(context, (page) => run(page, parse(args), context)));
}

function queryAction<T extends QueryInput>(
  action: string,
  parse: (base: QueryInput, args: Record<string, unknown>) => T,
  run: PageRunner<T>,
): AdapterAction["run"] {
  return pageAction((args) => {
    const query = parseWebQuery(args["query"], action);
    return parse(
      {
        query,
        queryB64: encodeWebQuery(query),
        filterType: parseWebFilterType(args["filter-type"] ?? args["filterType"] ?? "last_year"),
      },
      args,
    );
  }, run);
}

export const fofaWebAdapter: AdapterDefinition = {
  id: "fofa-web",
  version: 1,
  description:
    "FOFA asset search through the authenticated web frontend; the adapter invokes the live frontend search module so it generates fresh ts/sign/app_id values, consumes the returned JSON directly, and falls back to rendered pages if that module contract is unavailable",
  hosts: ["fofa.info", "en.fofa.info", "api.fofa.info", "v5static.fofa.info"],
  capabilities: ["internet-search", "host-search", "asset-search", "facet-analysis", "account-info"],
  auth: {
    loginUrl: "https://fofa.info/",
    domains: ["fofa.info"],
    validateNativeCookies: validateFofaNativeCookies,
  },
  actions: {
    search: {
      description: "Search FOFA assets through the authenticated web frontend (single page).",
      risk: "read",
      browser: "required",
      args: {
        query: { type: "string", description: "Plain FOFA query text.", required: true, valueHint: "query" },
        size: { type: "string", description: "Results per page; one of 10, 20, 30, 40, 50.", default: "50", valueHint: "size" },
        "filter-type": {
          type: "string",
          description: "Result time filter; lowercase letters, digits, underscore.",
          default: "last_year",
          valueHint: "filter",
        },
      },
      examples: ["search --query 'app=\"Apache\"' --size 50", "search --query 'port=\"443\"' --size 20 --filter-type all"],
      run: queryAction(
        "search",
        (base, args) => ({ ...base, size: parseWebSize(args["size"] ?? 50) }),
        runWebSearch,
      ),
    },
    "search-pages": {
      description: "Search FOFA assets across multiple pages with dedupe and plan-limit partial stop.",
      risk: "read",
      browser: "required",
      args: {
        query: { type: "string", description: "Plain FOFA query text.", required: true, valueHint: "query" },
        "page-count": { type: "string", description: "Pages to fetch; integer 1-100.", required: true, valueHint: "count" },
        size: { type: "string", description: "Results per page; one of 10, 20, 30, 40, 50.", default: "50", valueHint: "size" },
        "filter-type": {
          type: "string",
          description: "Result time filter; lowercase letters, digits, underscore.",
          default: "last_year",
          valueHint: "filter",
        },
      },
      examples: ["search-pages --query 'app=\"Apache\"' --page-count 3 --size 50"],
      run: queryAction(
        "search-pages",
        (base, args) => ({
          ...base,
          pageCount: parseWebPageCount(args["page-count"] ?? args["pageCount"]),
          size: parseWebSize(args["size"] ?? 50),
        }),
        runWebSearchPages,
      ),
    },
    stats: {
      description: "Aggregate FOFA facet statistics for a query without returning result rows.",
      risk: "read",
      browser: "required",
      args: {
        query: { type: "string", description: "Plain FOFA query text.", required: true, valueHint: "query" },
        "filter-type": {
          type: "string",
          description: "Result time filter; lowercase letters, digits, underscore.",
          default: "last_year",
          valueHint: "filter",
        },
      },
      examples: ["stats --query 'app=\"Apache\"'"],
      run: queryAction("stats", (base) => base, runWebStats),
    },
    account: {
      description: "Read FOFA account profile and quota limits for the authenticated session.",
      risk: "read",
      browser: "required",
      args: {},
      examples: ["account"],
      run: pageAction(() => undefined, runWebAccount),
    },
  },
};
