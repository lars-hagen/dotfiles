import { describe, expect, it } from "bun:test";
import {
  normalizeShodanSearchPage,
  isShodanAuthenticated,
  parseShodanFacet,
  parseShodanPage,
  parseShodanPageCount,
  parseShodanQuery,
  parseShodanStartPage,
  sanitizeShodanAccount,
  shodanAdapter,
  shodanDedupeKey,
  shodanFacetUrl,
  shodanSearchUrl,
  waitForShodanChallenge,
} from "../src/adapters/shodan.ts";
import { validateAdapter } from "../src/adapters/registry.ts";

function expectInputError(run: () => unknown): void {
  try {
    run();
  } catch (error) {
    expect((error as Error).name).toBe("InputError");
    return;
  }
  throw new Error("expected InputError");
}

describe("shodan input and fixed urls", () => {
  it("enforces query, page, range, and facet bounds", () => {
    expect(parseShodanQuery(" product:nginx ", "search")).toBe("product:nginx");
    expectInputError(() => parseShodanQuery(" ", "search"));
    expectInputError(() => parseShodanQuery("x".repeat(4_001), "search"));
    expect(parseShodanPage(undefined)).toBe(1);
    expect(parseShodanPage("1000")).toBe(1000);
    expect(parseShodanStartPage("10000")).toBe(10000);
    expect(parseShodanPageCount("100")).toBe(100);
    for (const run of [
      () => parseShodanPage(0),
      () => parseShodanPage(1001),
      () => parseShodanStartPage(10001),
      () => parseShodanPageCount(101),
      () => parseShodanFacet("bad facet"),
      () => parseShodanFacet("x".repeat(129)),
    ]) expectInputError(run);
    expect(parseShodanFacet("http.component")).toBe("http.component");
  });

  it("builds only fixed Shodan origins", () => {
    expect(shodanSearchUrl("port:443", 2)).toBe("https://www.shodan.io/search?query=port%3A443&page=2");
    expect(shodanFacetUrl("product:nginx", "country")).toBe(
      "https://www.shodan.io/search/facet?query=product%3Anginx&facet=country",
    );
  });
});

describe("shodan result contracts", () => {
  const result = {
    ip: "203.0.113.1",
    port: 443,
    transport: "https",
    searchUrl: "https://203.0.113.1/",
    scanTime: "2026-09-01",
    hostnames: ["example.com"],
    organization: "Example",
    location: { country: "US", city: null },
    tags: ["cloud"],
    banner: "HTTP/1.1 200 OK",
  };

  it("normalizes totals and fails closed on drift", () => {
    const parsed = {
      totalRaw: "1,234 results",
      results: [result],
      malformedResults: 0,
      facets: {},
      pagination: { hasNext: true, hasPrev: false, nextPage: 2, prevPage: null },
    };
    expect(normalizeShodanSearchPage(parsed, false)).toMatchObject({ totalResults: 1234, results: [result] });
    expect(() => normalizeShodanSearchPage({ ...parsed, totalRaw: null }, false)).toThrow(/total-results/);
    expect(() => normalizeShodanSearchPage({ ...parsed, malformedResults: 1 }, false)).toThrow(/IP headings/);
    expect(() => normalizeShodanSearchPage({ ...parsed, totalRaw: "0", results: [result] }, false)).toThrow(/more results/);
  });

  it("dedupes by IP, port, and scan time", () => {
    expect(shodanDedupeKey(result)).toBe("203.0.113.1:443:2026-09-01");
    expect(shodanDedupeKey({ ...result, port: 80 })).not.toBe(shodanDedupeKey(result));
  });
});

describe("shodan account safety", () => {
  it("allowlists stable fields and suppresses email display names", () => {
    expect(sanitizeShodanAccount({
      "Account Level": "Member",
      Member: "Yes",
      "Display Name": "alice",
      Email: "alice@example.com",
      "API Key": "secret",
    })).toEqual({ accountLevel: "Member", displayName: "alice", member: true });
    const email = sanitizeShodanAccount({ "Account Level": "Member", Member: "No", "Display Name": "alice@example.com" });
    expect(email).toEqual({ accountLevel: "Member", member: false });
    expect(JSON.stringify(email)).not.toContain("alice@example.com");
    expect(() => sanitizeShodanAccount({ "Account Level": "Member" })).toThrow(/Member/);
  });
});

describe("shodan interactive login", () => {
  it("detects authenticated account and search pages without reading credentials", async () => {
    const page = (host: string, path: string, table: string, hasLogout: boolean, hasAccountLink = false) => ({
      evaluate: async (fn: () => unknown) => {
        const previousWindow = globalThis.window;
        const previousDocument = globalThis.document;
        Object.assign(globalThis, {
          window: { location: { hostname: host, pathname: path } },
          document: {
            body: { innerText: host === "account.shodan.io"
              ? `${table} ${hasLogout ? "Log out" : "Log in"}`
              : `${table} ${hasLogout ? "Sign out" : "Sign in"}` },
            querySelector: (selector: string) => selector === "table"
              ? (table ? { textContent: table } : null)
              : (hasLogout || (hasAccountLink && selector.includes("account.shodan.io")) ? {} : null),
          },
        });
        try { return fn(); } finally {
          Object.assign(globalThis, { window: previousWindow, document: previousDocument });
        }
      },
    });
    expect(await isShodanAuthenticated(page("account.shodan.io", "/", "Account Overview Account Level Free Member No", true) as never)).toBe(true);
    expect(await isShodanAuthenticated(page("shodan.io", "/dashboard", "Dashboard Developer Access", false) as never)).toBe(false);
    expect(await isShodanAuthenticated(page("beta.shodan.io", "/dashboard", "Dashboard Developer Access", false, true) as never)).toBe(true);
    expect(await isShodanAuthenticated(page("shodan.io", "/search", "", true) as never)).toBe(true);
    expect(await isShodanAuthenticated(page("shodan.io", "/login", "", true) as never)).toBe(false);
  });

  it("keeps a headed action open until a Cloudflare challenge clears", async () => {
    const challenge = { hasCfChallenge: true };
    const ready = { hasCfChallenge: false };
    const states = [challenge, ready];
    const events: string[] = [];
    const resolved = await waitForShodanChallenge(
      { evaluate: async () => states.shift() } as never,
      { status: () => 403 } as never,
      {
        profile: "test",
        signal: new AbortController().signal,
        headless: false,
        emit: (event) => events.push(event),
      },
      "search",
      50,
      1,
    );
    expect(resolved.signals.hasCfChallenge).toBe(false);
    expect(resolved.response).toBeNull();
    expect(events).toEqual(["shodan_challenge_wait_started", "shodan_challenge_cleared"]);
  });
});

describe("shodan adapter definition", () => {
  it("declares complete read-only browser actions", () => {
    expect(validateAdapter(shodanAdapter)).toEqual([]);
    for (const name of ["search", "search-pages", "facet", "account"]) {
      const action = shodanAdapter.actions[name];
      expect(action?.risk).toBe("read");
      expect(action?.browser).toBe("required");
      expect(action?.examples?.length).toBeGreaterThan(0);
      expect(typeof action?.run).toBe("function");
    }
    expect(shodanAdapter.actions["search-pages"]?.args?.["start-page"]?.required).toBe(true);
    expect(shodanAdapter.actions["search-pages"]?.args?.["page-count"]?.required).toBe(true);
  });
});
