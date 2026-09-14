import { describe, expect, it } from "bun:test";
import {
  buildResultUrl,
  classifyApiCode,
  dedupeKey,
  dedupeResults,
  encodeWebQuery,
  fofaWebAdapter,
  normalizeSearchResponse,
  normalizeStatsView,
  parseWebFilterType,
  parseWebPageCount,
  parseWebQuery,
  parseWebSize,
} from "../src/adapters/fofa-web.ts";
import { validateAdapter } from "../src/adapters/registry.ts";

function expectInputError(fn: () => unknown, pattern: RegExp): void {
  try {
    fn();
  } catch (error) {
    expect((error as Error).name).toBe("InputError");
    expect((error as Error).message).toMatch(pattern);
    return;
  }
  throw new Error("expected InputError");
}

describe("fofa-web input validation", () => {
  it("accepts defaults and rejects bad sizes", () => {
    expect(parseWebSize(undefined)).toBe(50);
    expect(parseWebSize("20")).toBe(20);
    expect(parseWebSize(10)).toBe(10);
    expectInputError(() => parseWebSize("15"), /10, 20, 30, 40, 50/);
    expectInputError(() => parseWebSize("huge"), /10, 20, 30, 40, 50/);
    expectInputError(() => parseWebSize(0), /10, 20, 30, 40, 50/);
  });

  it("validates filter types against the strict pattern", () => {
    expect(parseWebFilterType(undefined)).toBe("last_year");
    expect(parseWebFilterType("all")).toBe("all");
    expectInputError(() => parseWebFilterType("Last-Year"), /\^/);
    expectInputError(() => parseWebFilterType("a b"), /\^/);
    expectInputError(() => parseWebFilterType(""), /\^/);
  });

  it("bounds page counts and requires non-empty queries", () => {
    expect(parseWebPageCount("1")).toBe(1);
    expect(parseWebPageCount(100)).toBe(100);
    expectInputError(() => parseWebPageCount("0"), /1 and 100/);
    expectInputError(() => parseWebPageCount("101"), /1 and 100/);
    expectInputError(() => parseWebPageCount("x"), /1 and 100/);
    expect(parseWebQuery('app="X"', "search")).toBe('app="X"');
    expectInputError(() => parseWebQuery("   ", "search"), /non-empty query/);
  });

  it("round-trips queries through base64 and builds result urls", () => {
    const query = 'app="Apache" && country="CN"';
    const encoded = encodeWebQuery(query);
    expect(Buffer.from(encoded, "base64").toString("utf-8")).toBe(query);
    expect(buildResultUrl(encoded, "last_year")).toBe(`https://fofa.info/result?qbase64=${encodeURIComponent(encoded)}`);
    expect(buildResultUrl(encoded, "all")).toContain("filter_type=all");
  });
});

describe("fofa-web api normalization", () => {
  const asset = {
    link: "https://203.0.113.1:443/",
    host: "a.example",
    domain: "",
    ip: "203.0.113.1",
    port: 443,
    protocol: "https",
    title: "demo",
    fid: "fid-1",
    country_en: "China",
    country_code2: "CN",
    region: "Beijing",
    city: "Beijing",
    asn_no: 4134,
    org: "Example Org",
    mtime: "2026-09-01 10:00:00",
    header: "Server: demo",
    banner: null,
    body: "hello",
  };

  it("normalizes a success payload and enforces the expected page", () => {
    const payload = { code: 0, data: { page: { num: 1, size: 50, total: 120 }, assets: [asset] } };
    const page = normalizeSearchResponse(payload, { page: 1, size: 50 }, 1);
    expect(page?.pageNumber).toBe(1);
    expect(page?.pageSize).toBe(50);
    expect(page?.totalResults).toBe(120);
    expect(page?.results).toHaveLength(1);
    expect(page?.results[0]).toMatchObject({
      host: "a.example",
      ip: "203.0.113.1",
      port: 443,
      protocol: "https",
      fid: "fid-1",
      countryCode: "CN",
      asn: "4134",
      updateDate: "2026-09-01",
      source: "api.intercept",
    });
    expect(page?.results[0]?.hostnames).toEqual(["a.example"]);
  });

  it("fails closed on page mismatch, error codes, and bad shapes", () => {
    const payload = { code: 0, data: { page: { num: 2, size: 50, total: 120 }, assets: [asset] } };
    expect(normalizeSearchResponse(payload, { page: 2, size: 50 }, 1)).toBeNull();
    expect(normalizeSearchResponse({ code: 45012, message: "fast" }, null, null)).toBeNull();
    expect(normalizeSearchResponse({ code: 0, data: null }, null, null)).toBeNull();
    expect(normalizeSearchResponse({ code: 0, data: { assets: "nope" } }, null, null)).toBeNull();
    expect(normalizeSearchResponse(null, null, null)).toBeNull();
  });

  it("caps unbounded bodies and drops rows without identity", () => {
    const wide = { ...asset, host: null, ip: null, link: null };
    const payload = { code: 0, data: { assets: [wide, { ...asset, body: "x".repeat(9000) }] } };
    const page = normalizeSearchResponse(payload, null, null);
    expect(page?.results).toHaveLength(1);
    expect((page?.results[0]?.rawText ?? "").length).toBeLessThanOrEqual(6000 + 20);
    expect(page?.results[0]?.rawText).toContain("[truncated]");
  });

  it("normalizes stats facets and falls back to nulls on drift", () => {
    const view = normalizeStatsView({
      data: {
        size: 42,
        distinct: { ip: 7 },
        ranks: { port: [{ name: "443", count: 5 }] },
        countries: [{ name: "China", name_code: "CN", count: 7, regions: [{ name: "Beijing", count: 2 }] }],
      },
    });
    expect(view.totalResults).toBe(42);
    expect(view.uniqueIps).toBe(7);
    expect(view.facets["port"]).toHaveLength(1);
    expect(view.facets["country"]).toHaveLength(1);
    const drifted = normalizeStatsView({ unexpected: true });
    expect(drifted.totalResults).toBeNull();
    expect(drifted.uniqueIps).toBeNull();
    expect(drifted.facets).toEqual({});
  });
});

describe("fofa-web plan and rate classification", () => {
  it("detects rate limits by code and message", () => {
    expect(classifyApiCode(45012, "anything")).toBe("rate_limited");
    expect(classifyApiCode("45012", "anything")).toBe("rate_limited");
    expect(classifyApiCode(0, "[45012] too fast")).toBe("rate_limited");
    expect(classifyApiCode(0, "调用接口频率超过限制")).toBe("rate_limited");
    expect(classifyApiCode(0, "请求速度过快")).toBe("rate_limited");
  });

  it("detects plan limits by code and message", () => {
    expect(classifyApiCode(800004, "anything")).toBe("plan_limited");
    expect(classifyApiCode(0, "[800004] 权限不足")).toBe("plan_limited");
    expect(classifyApiCode(0, "限制为个人版权限")).toBe("plan_limited");
  });

  it("passes through ok and unknown errors distinctly", () => {
    expect(classifyApiCode(0, "ok")).toBe("ok");
    expect(classifyApiCode(12345, "weird")).toBe("error");
  });

  it("dedupes on host, ip, port, and fid", () => {
    const base = {
      host: "a.example",
      ip: "203.0.113.1",
      port: 443,
      fid: "fid-1",
    };
    expect(dedupeKey(base)).toBe("a.example|203.0.113.1|443|fid-1");
    const rows = [base, { ...base }, { ...base, port: 80 }, { host: null, ip: "198.51.100.1", port: null, fid: null }];
    expect(dedupeResults(rows)).toHaveLength(3);
  });
});

describe("fofa-web adapter definition", () => {
  it("passes registry validation with browser, read risk, and examples", () => {
    expect(validateAdapter(fofaWebAdapter)).toEqual([]);
    expect(fofaWebAdapter.hosts).toEqual(["fofa.info", "en.fofa.info", "api.fofa.info", "v5static.fofa.info"]);
    expect(fofaWebAdapter.auth?.domains).toEqual(["fofa.info"]);
    expect(fofaWebAdapter.auth?.validateNativeCookies?.(["fofa_token"])).toEqual([]);
    expect(fofaWebAdapter.auth?.validateNativeCookies?.(["fofa_theme"])).toEqual(["FOFA session"]);
    for (const name of ["search", "search-pages", "stats", "account"]) {
      const action = fofaWebAdapter.actions[name];
      expect(action?.browser).toBe("required");
      expect(action?.risk).toBe("read");
      expect(action?.description.trim().length).toBeGreaterThan(0);
      expect(action?.examples?.length).toBeGreaterThan(0);
      expect(typeof action?.run).toBe("function");
    }
    const searchArgs = fofaWebAdapter.actions["search"]?.args ?? {};
    expect(searchArgs["query"]?.required).toBe(true);
    expect(searchArgs["size"]?.default).toBe("50");
    expect(searchArgs["filter-type"]?.default).toBe("last_year");
    expect(fofaWebAdapter.actions["search-pages"]?.args?.["page-count"]?.required).toBe(true);
  });

  it("never exposes signing material in the static definition", () => {
    const text = JSON.stringify(fofaWebAdapter);
    for (const secret of ["sign=", "app_id=", "ts=", "cookie", "token", "set-cookie", "authorization"]) {
      expect(text.toLowerCase()).not.toContain(secret);
    }
  });

  it("does not pass provider-controlled diagnostics into public errors", async () => {
    const source = await Bun.file(new URL("../src/adapters/fofa-web.ts", import.meta.url)).text();
    expect(source).not.toContain('fail("FofaApiContractError", outcome.reason');
    expect(source).not.toMatch(/fail\([^\n]+bodyText/);
    expect(source).not.toMatch(/fail\([^\n]+diagnostic/);
  });
});
