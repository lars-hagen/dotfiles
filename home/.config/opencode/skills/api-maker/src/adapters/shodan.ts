import type { Page, Response } from "playwright-core";
import { ApiMakerError } from "../core/error.ts";
import type { AdapterContext, AdapterDefinition, Json } from "../types.ts";
import { asJson, pageFor, parseRetryAfter, sleep } from "./helpers.ts";

export const SHODAN_SEARCH_ORIGIN = "https://www.shodan.io";
export const SHODAN_ACCOUNT_ORIGIN = "https://account.shodan.io";
const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_WAIT_CAP_MS = 10_000;
const CHALLENGE_WAIT_MS = 45_000;
const CHALLENGE_POLL_MS = 1_000;
const QUERY_MAX_BYTES = 4_000;
const FACET_MAX_CHARS = 128;
const FACET_RE = /^[a-zA-Z0-9_.-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(name: string, message: string, details?: Record<string, unknown>): never {
  const error = new ApiMakerError(`${name}: ${message}`);
  error.name = name;
  if (details) Object.assign(error, details);
  throw error;
}

export function parseShodanQuery(raw: unknown, action: string): string {
  const query = String(raw ?? "").trim();
  if (!query) fail("InputError", `${action} requires a non-empty query`);
  if (Buffer.byteLength(query, "utf8") > QUERY_MAX_BYTES) {
    fail("InputError", `${action} query exceeds ${QUERY_MAX_BYTES} UTF-8 bytes`);
  }
  return query;
}

function boundedInteger(raw: unknown, name: string, minimum: number, maximum: number, fallback?: number): number {
  const value = raw === undefined && fallback !== undefined ? fallback : typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    fail("InputError", `${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

export const parseShodanPage = (raw: unknown): number => boundedInteger(raw, "page", 1, 1_000, 1);
export const parseShodanStartPage = (raw: unknown): number => boundedInteger(raw, "start-page", 1, 10_000);
export const parseShodanPageCount = (raw: unknown): number => boundedInteger(raw, "page-count", 1, 100);

export function parseShodanFacet(raw: unknown): string {
  const facet = String(raw ?? "").trim();
  if (!FACET_RE.test(facet) || facet.length > FACET_MAX_CHARS) {
    fail("InputError", `facet must match ^[a-zA-Z0-9_.-]+$ and contain at most ${FACET_MAX_CHARS} characters`);
  }
  return facet;
}

export function shodanSearchUrl(query: string, page: number): string {
  const url = new URL("/search", SHODAN_SEARCH_ORIGIN);
  url.searchParams.set("query", query);
  if (page > 1) url.searchParams.set("page", String(page));
  return url.href;
}

export function shodanFacetUrl(query: string, facet: string): string {
  const url = new URL("/search/facet", SHODAN_SEARCH_ORIGIN);
  url.searchParams.set("query", query);
  url.searchParams.set("facet", facet);
  return url.href;
}

async function navigateWithRetry(page: Page, url: string, context: AdapterContext): Promise<Response | null> {
  const origin = new URL(url).origin;
  if (origin !== SHODAN_SEARCH_ORIGIN && origin !== SHODAN_ACCOUNT_ORIGIN) {
    fail("ShodanContractError", `refusing unexpected Shodan origin: ${origin}`);
  }
  let firstRetryAfterMs: number | null = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: REQUEST_TIMEOUT_MS });
    if (!response || response.status() !== 429) return response;
    const headers: Record<string, string> = await response.allHeaders().catch(() => ({}));
    const retryAfterMs = parseRetryAfter(headers["retry-after"] ?? null);
    firstRetryAfterMs ??= retryAfterMs;
    if (attempt === 1) {
      await sleep(Math.min(retryAfterMs ?? 1_000, RETRY_WAIT_CAP_MS), context.signal);
      continue;
    }
    fail("ShodanRateLimitError", "Shodan rate limited the request after one bounded retry", {
      httpStatus: 429,
      retryable: true,
      retryAfterMs: retryAfterMs ?? firstRetryAfterMs,
      attempts: 2,
    });
  }
  return fail("ShodanContractError", "Shodan retry loop exhausted unexpectedly");
}

interface PageSignals {
  title: string;
  url: string;
  hasCfChallenge: boolean;
  loginAlert: string | null;
  accessAlert: string | null;
  hasLoginLink: boolean;
  onLoginPage: boolean;
  hasBlockMessage: boolean;
  hasNoResultsNote: boolean;
}

async function readPageSignals(page: Page): Promise<PageSignals> {
  return page.evaluate(() => {
    const title = document.title || "";
    const url = window.location.href;
    const text = document.body?.innerText ?? "";
    const alerts = Array.from(document.querySelectorAll(".alert, .alert-error, .warning"))
      .map((element) => (element as HTMLElement).innerText.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const menu = document.querySelector(".right-menu, .main-menu");
    return {
      title,
      url,
      hasCfChallenge: /just a moment|attention required.*cloudflare/i.test(title) ||
        !!document.querySelector("#challenge-form, #cf-turnstile, .cf-turnstile, #challenge-platform, #cf-wrapper"),
      loginAlert: alerts.find((text) => /please log in|login required/i.test(text)) ?? null,
      accessAlert: alerts.find((text) => /purchase a shodan membership|access more than|upgrade your account|^error:/i.test(text)) ?? null,
      hasLoginLink: !!(menu?.querySelector('a[href*="/login"], a[href*="/dashboard"]') &&
        !menu.querySelector('a[href*="/account"], a[href*="/logout"]')),
      onLoginPage: url.includes("/login") || url.includes("/dashboard"),
      hasBlockMessage: /access denied/i.test(title) || /rate limit exceeded|too many requests|1020 access denied/i.test(text),
      hasNoResultsNote: Array.from(document.querySelectorAll(".alert, .notice, .note, main"))
        .some((element) => /no results found/i.test((element as HTMLElement).innerText)),
    };
  });
}

function checkPageSignals(signals: PageSignals, response: Response | null, kind: string): void {
  if (signals.hasCfChallenge) fail("ShodanCloudflareError", `Cloudflare challenge encountered on Shodan ${kind} page`);
  const status = response?.status() ?? null;
  if (signals.hasBlockMessage || status === 403 || status === 429) {
    fail("ShodanAccessError", `Shodan access blocked or rate limited (HTTP ${status ?? "unknown"})`, {
      httpStatus: status,
      retryable: status === 429 || signals.hasBlockMessage,
    });
  }
  if (signals.loginAlert || signals.onLoginPage || (signals.hasLoginLink && !signals.hasNoResultsNote)) {
    fail("ShodanAuthError", "Shodan login wall detected: browser context is unauthenticated");
  }
  if (signals.accessAlert) fail("ShodanAccessError", `Shodan access restricted: ${signals.accessAlert}`);
}

export async function waitForShodanChallenge(
  page: Page,
  response: Response | null,
  context: AdapterContext,
  kind: string,
  waitMs = CHALLENGE_WAIT_MS,
  pollMs = CHALLENGE_POLL_MS,
): Promise<{ signals: PageSignals; response: Response | null }> {
  let signals = await readPageSignals(page);
  if (!signals.hasCfChallenge) return { signals, response };
  if (context.headless !== false) checkPageSignals(signals, response, kind);

  context.emit("shodan_challenge_wait_started", { kind, waitMs });
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())), context.signal);
    signals = await readPageSignals(page);
    if (!signals.hasCfChallenge) {
      context.emit("shodan_challenge_cleared", { kind });
      return { signals, response: null };
    }
  }
  fail("ShodanCloudflareError", `Cloudflare challenge on Shodan ${kind} page did not clear within ${waitMs}ms`);
}

/** Detect a completed interactive login without exposing account data. */
export async function isShodanAuthenticated(page: Page): Promise<boolean> {
  const signals = await page.evaluate(() => {
    const host = window.location.hostname.toLowerCase();
    const path = window.location.pathname.toLowerCase();
    const body = document.body?.innerText ?? "";
    const hasLogout = Boolean(document.querySelector('a[href*="/logout"]')) || /\b(?:log out|sign out)\b/i.test(body);
    const hasAccountLink = Boolean(document.querySelector('a[href*="account.shodan.io"], a[href="/account"], a[href^="/account/"]'));
    const accountOverview = /account overview/i.test(body);
    const accountLevel = /account level/i.test(body);
    let authenticated = false;
    if (path.includes("/login")) return { authenticated };
    if (host === "account.shodan.io") {
      authenticated = accountOverview && accountLevel && hasLogout;
    } else if (host === "beta.shodan.io" || host === "shodan.io" || host.endsWith(".shodan.io")) {
      authenticated = hasLogout || (path.includes("/dashboard") && hasAccountLink);
    }
    return { authenticated };
  });
  return signals.authenticated;
}

export interface ShodanResult {
  ip: string;
  port: number | null;
  transport: string | null;
  searchUrl: string | null;
  scanTime: string | null;
  hostnames: string[];
  organization: string | null;
  location: { country: string | null; city: string | null } | null;
  tags: string[];
  banner: string;
}

interface ParsedSearchPage {
  totalRaw: string | null;
  results: ShodanResult[];
  malformedResults: number;
  facets: Record<string, { label: string; value: string; count: number | null }[]>;
  pagination: { hasNext: boolean; hasPrev: boolean; nextPage: number | null; prevPage: number | null };
}

async function parseSearchDom(page: Page, query: string): Promise<ParsedSearchPage> {
  return page.evaluate((currentQuery) => {
    const resultElements = Array.from(document.querySelectorAll(".result"));
    const facets: Record<string, { label: string; value: string; count: number | null }[]> = {};
    for (const heading of Array.from(document.querySelectorAll(".summary h6"))) {
      const group = (heading as HTMLElement).innerText.trim();
      if (!group || group.toUpperCase() === "TOTAL RESULTS") continue;
      let sibling = heading.nextElementSibling;
      while (sibling && sibling.tagName !== "UL" && sibling.tagName !== "H6") sibling = sibling.nextElementSibling;
      if (!sibling || sibling.tagName !== "UL") continue;
      const entries = Array.from(sibling.querySelectorAll("li")).flatMap((item) => {
        const text = (item as HTMLElement).innerText.trim();
        if (/more\.\.\./i.test(text)) return [];
        const anchor = item.querySelector("a") as HTMLAnchorElement | null;
        const span = item.querySelector("span") as HTMLElement | null;
        const label = anchor?.innerText.trim() || text.split("\n")[0]?.trim() || "";
        const countText = span?.innerText ?? text.split("\n")[1] ?? "";
        const parsedCount = parseInt(countText.replace(/,/g, "").trim(), 10);
        let value = label;
        const match = anchor?.href.match(/(?:country|org|port|product|version|os)%3A%22?([^%&"]+)/);
        if (match?.[1]) {
          try { value = decodeURIComponent(match[1]); } catch { value = match[1]; }
        }
        return [{ label, value, count: Number.isNaN(parsedCount) ? null : parsedCount }];
      });
      if (entries.length > 0) facets[group] = entries;
    }

    const pagination = { hasNext: false, hasPrev: false, nextPage: null as number | null, prevPage: null as number | null };
    for (const anchor of Array.from(document.querySelectorAll(".pagination a"))) {
      const text = (anchor as HTMLElement).innerText.trim().toLowerCase();
      const match = (anchor.getAttribute("href") ?? "").match(/[?&]page=(\d+)/);
      const number = match?.[1] ? parseInt(match[1], 10) : null;
      if (text.includes("next")) {
        pagination.hasNext = true;
        pagination.nextPage = number;
      } else if (text.includes("prev")) {
        pagination.hasPrev = true;
        pagination.prevPage = number;
      }
    }

    const portMatch = currentQuery.match(/\bport:(?:"(\d+)"|(\d+))/);
    const portFallback = portMatch ? parseInt(portMatch[1] || portMatch[2] || "", 10) : null;
    const results: ShodanResult[] = [];
    let malformedResults = 0;
    for (const result of resultElements) {
      const heading = result.querySelector(".heading");
      const title = heading?.querySelector("a.title") as HTMLElement | null;
      const ip = title?.innerText.trim() || "";
      if (!ip) {
        malformedResults += 1;
        continue;
      }
      const external = heading?.querySelector("a:not(.title)") as HTMLAnchorElement | null;
      const searchUrl = external?.getAttribute("href") || null;
      let transport: string | null = null;
      let port: number | null = null;
      if (searchUrl) {
        try {
          const url = new URL(searchUrl);
          transport = url.protocol.replace(":", "");
          port = url.port ? parseInt(url.port, 10) : transport === "http" ? 80 : transport === "https" ? 443 : null;
        } catch {
          transport = null;
        }
      }
      if (port === null && portFallback !== null) port = portFallback;
      const details = result.querySelector(".result-details");
      const country = (details?.querySelector("img.flag")?.getAttribute("title") ||
        (details?.querySelector('a[href*="country%3A"]') as HTMLElement | null)?.innerText.trim()) ?? null;
      const city = (details?.querySelector('a[href*="city%3A"]') as HTMLElement | null)?.innerText.trim() || null;
      const rawBanner = (result.querySelector(".banner-data pre") as HTMLElement | null)?.innerText ?? "";
      results.push({
        ip,
        port,
        transport,
        searchUrl,
        scanTime: (heading?.querySelector(".timestamp") as HTMLElement | null)?.innerText.trim() || null,
        hostnames: details ? Array.from(details.querySelectorAll(".hostnames")).map((node) => (node as HTMLElement).innerText.trim()).filter(Boolean) : [],
        organization: (details?.querySelector(".filter-org") as HTMLElement | null)?.innerText.trim() || null,
        location: country || city ? { country, city } : null,
        tags: details ? Array.from(details.querySelectorAll(".tag")).map((node) => (node as HTMLElement).innerText.trim()).filter(Boolean) : [],
        banner: rawBanner.length > 4_000 ? `${rawBanner.slice(0, 4_000)}... [truncated]` : rawBanner,
      });
    }
    return {
      totalRaw: (document.querySelector(".total-results") as HTMLElement | null)?.innerText.trim() || null,
      results,
      malformedResults,
      facets,
      pagination,
    };
  }, query);
}

export function normalizeShodanSearchPage(parsed: ParsedSearchPage, hasNoResultsNote: boolean): {
  totalResults: number;
  results: ShodanResult[];
  facets: ParsedSearchPage["facets"];
  pagination: ParsedSearchPage["pagination"];
  hasNoResultsNote: boolean;
} {
  if (!isRecord(parsed) || !Array.isArray(parsed.results) || !isRecord(parsed.facets) || !isRecord(parsed.pagination)) {
    fail("ShodanContractError", "Shodan search parser returned an invalid shape");
  }
  if (parsed.malformedResults > 0) fail("ShodanContractError", "Shodan result cards are missing IP headings");
  let totalResults = 0;
  if (parsed.totalRaw) {
    const match = parsed.totalRaw.match(/[0-9][0-9,]*/);
    if (!match) fail("ShodanContractError", `Shodan total results count malformed: ${parsed.totalRaw}`);
    totalResults = parseInt(match[0].replace(/,/g, ""), 10);
  } else if (!hasNoResultsNote) {
    fail("ShodanContractError", "Shodan search schema drift: total-results element is missing");
  }
  if (hasNoResultsNote && parsed.results.length > 0) fail("ShodanContractError", "Shodan page reports no results but contains result cards");
  if (parsed.results.length > totalResults) fail("ShodanContractError", "Shodan returned more results than its total count");
  return { totalResults, results: parsed.results, facets: parsed.facets, pagination: parsed.pagination, hasNoResultsNote };
}

async function fetchSearchPage(page: Page, query: string, pageNumber: number, context: AdapterContext) {
  const response = await navigateWithRetry(page, shodanSearchUrl(query, pageNumber), context);
  const resolved = await waitForShodanChallenge(page, response, context, "search");
  checkPageSignals(resolved.signals, resolved.response, "search");
  const signals = resolved.signals;
  return normalizeShodanSearchPage(await parseSearchDom(page, query), signals.hasNoResultsNote);
}

export function shodanDedupeKey(result: Pick<ShodanResult, "ip" | "port" | "scanTime">): string {
  return `${result.ip}:${result.port ?? ""}:${result.scanTime ?? ""}`;
}

function mergeFacets(
  target: Record<string, { label: string; value: string; count: number | null }[]>,
  source: Record<string, { label: string; value: string; count: number | null }[]>,
): void {
  for (const [group, entries] of Object.entries(source)) {
    const output = target[group] ?? (target[group] = []);
    const seen = new Set(output.map((entry) => `${entry.label}|${entry.value}`));
    for (const entry of entries) {
      const key = `${entry.label}|${entry.value}`;
      if (!seen.has(key)) {
        seen.add(key);
        output.push(entry);
      }
    }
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

async function runSearch(args: Record<string, unknown>, context: AdapterContext): Promise<Json> {
  const query = parseShodanQuery(args.query, "search");
  const pageNumber = parseShodanPage(args.page);
  return withWorkPage(context, async (page) => {
    const data = await fetchSearchPage(page, query, pageNumber, context);
    if (pageNumber > 1 && data.totalResults === 0) fail("ShodanContractError", `requested page ${pageNumber} but search has no results`);
    return asJson({ query, page: pageNumber, totalResults: data.totalResults, pagination: data.pagination, results: data.results, facets: data.facets });
  });
}

async function runSearchPages(args: Record<string, unknown>, context: AdapterContext): Promise<Json> {
  const query = parseShodanQuery(args.query, "search-pages");
  const startPage = parseShodanStartPage(args["start-page"] ?? args.startPage);
  const pageCount = parseShodanPageCount(args["page-count"] ?? args.pageCount);
  return withWorkPage(context, async (page) => {
    const results: ShodanResult[] = [];
    const seen = new Set<string>();
    const fetchedPages: number[] = [];
    const facets: Record<string, { label: string; value: string; count: number | null }[]> = {};
    let totalResults: number | null = null;
    let paginationStopReason = "max_pages_reached";
    for (let current = startPage; current < startPage + pageCount; current += 1) {
      const data = await fetchSearchPage(page, query, current, context);
      totalResults ??= data.totalResults;
      if (data.hasNoResultsNote || data.results.length === 0) {
        if (current === startPage) {
          totalResults = 0;
          paginationStopReason = "empty_results";
        } else {
          paginationStopReason = "no_next_page";
        }
        break;
      }
      fetchedPages.push(current);
      for (const result of data.results) {
        const key = shodanDedupeKey(result);
        if (!seen.has(key)) {
          seen.add(key);
          results.push(result);
        }
      }
      mergeFacets(facets, data.facets);
      if (!data.pagination.hasNext) {
        paginationStopReason = "no_next_page";
        break;
      }
    }
    return asJson({
      query,
      startPage,
      pageCount,
      fetchedPages,
      totalResults: totalResults ?? 0,
      uniqueResultsCount: results.length,
      paginationStopReason,
      results,
      facets,
    });
  });
}

interface FacetDom {
  total: number | null;
  entries: { label: string; value: string; count: number | null }[];
  hasCard: boolean;
}

async function runFacet(args: Record<string, unknown>, context: AdapterContext): Promise<Json> {
  const query = parseShodanQuery(args.query, "facet");
  const facet = parseShodanFacet(args.facet);
  return withWorkPage(context, async (page) => {
    const response = await navigateWithRetry(page, shodanFacetUrl(query, facet), context);
    const resolved = await waitForShodanChallenge(page, response, context, "facet");
    checkPageSignals(resolved.signals, resolved.response, "facet");
    const hasNoInfo = await page.evaluate(() => /no information available/i.test(document.body?.innerText ?? ""));
    if (hasNoInfo) return asJson({ query, facet, totalResults: 0, entries: [], entryCount: 0 });
    const parsed = await page.evaluate((): FacetDom => {
      let total: number | null = null;
      for (const heading of Array.from(document.querySelectorAll("h6"))) {
        const match = (heading as HTMLElement).innerText.match(/TOTAL:\s*([0-9,]+)/i);
        if (match?.[1]) {
          total = parseInt(match[1].replace(/,/g, ""), 10);
          break;
        }
      }
      const card = document.querySelector(".facets-card");
      const names = card ? Array.from(card.querySelectorAll(".name")) : [];
      const values = card ? Array.from(card.querySelectorAll(".value")) : [];
      const entries = names.map((name, index) => {
        const strong = name.querySelector("strong") as HTMLElement | null;
        const anchor = name.querySelector("a") as HTMLElement | null;
        const description = name.querySelector(".text-xs") as HTMLElement | null;
        const value = strong?.innerText.trim() || anchor?.innerText.trim() || (name as HTMLElement).innerText.split("\n")[0]?.trim() || "";
        const count = values[index] ? parseInt((values[index] as HTMLElement).innerText.replace(/,/g, "").trim(), 10) : NaN;
        return { label: description?.innerText.trim() || value, value, count: Number.isNaN(count) ? null : count };
      });
      return { total, entries, hasCard: !!card };
    });
    if (!parsed.hasCard || typeof parsed.total !== "number" || !Array.isArray(parsed.entries)) {
      fail("ShodanContractError", "Shodan facet schema drift: total or facets card is missing");
    }
    return asJson({ query, facet, totalResults: parsed.total, entries: parsed.entries, entryCount: parsed.entries.length });
  });
}

export function sanitizeShodanAccount(rows: unknown): Record<string, Json> {
  if (!isRecord(rows)) fail("ShodanContractError", "Shodan account table is invalid");
  const accountLevel = rows["Account Level"];
  const memberText = rows.Member;
  if (typeof accountLevel !== "string" || typeof memberText !== "string" || !/^(yes|no)$/i.test(memberText.trim())) {
    fail("ShodanContractError", "Shodan account schema drift: Account Level or Member is missing");
  }
  const rawDisplayName = rows["Display Name"];
  const displayName = typeof rawDisplayName === "string" && rawDisplayName.trim() &&
    !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(rawDisplayName.trim()) ? rawDisplayName.trim() : null;
  return {
    accountLevel: accountLevel.trim(),
    ...(displayName ? { displayName } : {}),
    member: memberText.trim().toLowerCase() === "yes",
  };
}

async function runAccount(_args: Record<string, unknown>, context: AdapterContext): Promise<Json> {
  return withWorkPage(context, async (page) => {
    const response = await navigateWithRetry(page, `${SHODAN_ACCOUNT_ORIGIN}/`, context);
    const resolved = await waitForShodanChallenge(page, response, context, "account");
    checkPageSignals(resolved.signals, resolved.response, "account");
    const rows = await page.evaluate(() => {
      const table = document.querySelector("table");
      if (!table) return null;
      const output: Record<string, string> = {};
      for (const row of Array.from(table.querySelectorAll("tr"))) {
        const cells = Array.from(row.querySelectorAll("th, td")).map((cell) => (cell as HTMLElement).innerText.trim());
        if (cells.length >= 2 && cells[0] && cells[1]) output[cells[0]] = cells[1];
      }
      return output;
    });
    return asJson(sanitizeShodanAccount(rows));
  });
}

export const shodanAdapter: AdapterDefinition = {
  id: "shodan-web",
  version: 1,
  description: "Shodan search, bounded multi-page aggregation, facets, and sanitized account details through an authenticated browser context",
  hosts: ["shodan.io", "www.shodan.io", "beta.shodan.io", "account.shodan.io"],
  capabilities: ["internet-search", "host-search", "facet-analysis", "account-info"],
  auth: {
    loginUrl: `${SHODAN_SEARCH_ORIGIN}/dashboard`,
    domains: ["shodan.io", "www.shodan.io", "beta.shodan.io", "account.shodan.io"],
    isAuthenticated: isShodanAuthenticated,
  },
  actions: {
    search: {
      description: "Search one Shodan result page",
      risk: "read",
      browser: "required",
      args: {
        query: { type: "string", description: "Shodan search query", required: true, valueHint: "query" },
        page: { type: "string", description: "Result page between 1 and 1000", default: "1", valueHint: "PAGE" },
      },
      examples: ["search --query 'product:nginx'", "search --query 'port:443' --page 2"],
      run: runSearch,
    },
    "search-pages": {
      description: "Search consecutive Shodan pages with result dedupe and bounded banners",
      risk: "read",
      browser: "required",
      args: {
        query: { type: "string", description: "Shodan search query", required: true, valueHint: "query" },
        "start-page": { type: "string", description: "First page between 1 and 10000", required: true, valueHint: "PAGE" },
        "page-count": { type: "string", description: "Pages to fetch between 1 and 100", required: true, valueHint: "COUNT" },
      },
      examples: ["search-pages --query 'product:nginx' --start-page 1 --page-count 3"],
      run: runSearchPages,
    },
    facet: {
      description: "Return one Shodan facet breakdown for a query",
      risk: "read",
      browser: "required",
      args: {
        query: { type: "string", description: "Shodan search query", required: true, valueHint: "query" },
        facet: { type: "string", description: "Facet token such as country, port, org, or product", required: true, valueHint: "FACET" },
      },
      examples: ["facet --query 'product:nginx' --facet country"],
      run: runFacet,
    },
    account: {
      description: "Return only non-email Shodan account level, display name, and membership state",
      risk: "read",
      browser: "required",
      args: {},
      examples: ["account"],
      run: runAccount,
    },
  },
};
