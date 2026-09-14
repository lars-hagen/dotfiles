import { describe, expect, it } from "bun:test";
import {
  extractNetlasAccount,
  extractNetlasCount,
  extractNetlasSearchItems,
  extractNetlasSearchTotal,
  netlasAdapter,
  netlasCountPath,
  netlasDedupeKey,
  netlasErrorForStatus,
  netlasSearchPath,
  normalizeNetlasHighlights,
  normalizeNetlasItem,
  normalizeNetlasTags,
  normalizeNetlasTarget,
  sanitizeNetlasHeaders,
  summarizeNetlasGeo,
} from "../src/adapters/netlas.ts";
import { validateAdapter } from "../src/adapters/registry.ts";

function searchItem(ip: string, { sha = `sha-${ip}`, port = 443 }: { sha?: string; port?: number } = {}) {
  return {
    highlight: { "data.host": [`<em>${ip}</em>`] },
    scan_label: "scan-weekly",
    data: {
      ip,
      uri: `https://${ip}:${port}/login`,
      host_type: "ipv4",
      prot7: "https",
      prot4: "tcp",
      target: ip,
      geo: { country: "United States", city: "Ashburn", asn: 14618 },
      path: "/login",
      protocol: "https",
      "@timestamp": "2026-09-01T00:00:00Z",
      port,
      whois: { registrar: "Example Registrar", contact_email: "private@example.com" },
      host: `host-${ip}.example.com`,
      http: {
        headers: {
          Server: "nginx/1.25",
          "Content-Type": "text/html",
          "Set-Cookie": "sessionid=secret-value; HttpOnly",
          Authorization: "Bearer secret-token",
        },
        status_code: 200,
        body_sha256: sha,
        body: "<html>secret raw body content</html>",
        status_line: "HTTP/1.1 200 OK",
        version: "HTTP/1.1",
        content_length: 1024,
        title: `Title ${ip}`,
      },
      tag: ["login-page", "tls"],
      scan_date: "2026-09-01",
    },
  };
}

describe("netlas adapter definition", () => {
  it("passes registry validation with read browser actions", () => {
    expect(validateAdapter(netlasAdapter)).toEqual([]);
    expect(netlasAdapter.hosts).toEqual(["app.netlas.io"]);
    for (const name of ["search", "search-pages", "count", "account"]) {
      const action = netlasAdapter.actions[name];
      expect(action?.risk).toBe("read");
      expect(action?.browser).toBe("required");
      expect(action?.description.trim().length).toBeGreaterThan(0);
    }
    expect(netlasAdapter.actions.search?.args?.query?.required).toBe(true);
  });
});

describe("netlas header and geo sanitization", () => {
  it("keeps only the safe allowlist and drops auth material", () => {
    expect(
      sanitizeNetlasHeaders({
        Server: "nginx",
        "Content-Type": "text/html",
        Location: "/next",
        "Set-Cookie": "secret",
        Authorization: "Bearer secret",
        "X-Auth-Token": "secret",
      }),
    ).toEqual({ server: "nginx", "content-type": "text/html", location: "/next" });
    expect(sanitizeNetlasHeaders(null)).toEqual({});
  });

  it("summarizes geo allowlist and drops whois-shaped fields", () => {
    const geo = summarizeNetlasGeo({ country: "US", asn: 1, registrar: "Example", contact_email: "p@example.com" });
    expect(geo).toEqual({ country: "US", asn: 1 });
    expect(summarizeNetlasGeo(null)).toBeNull();
  });

  it("bounds tags and highlights", () => {
    expect(normalizeNetlasTags("single")).toEqual(["single"]);
    expect(normalizeNetlasTags([{ name: "nginx" }, { fullname: "HSTS" }, { description: "ignored" }])).toEqual(["nginx", "HSTS"]);
    expect(normalizeNetlasTags(null)).toEqual([]);
    expect(normalizeNetlasTarget({ domain: "example.com", type: "domain" })).toBe("example.com");
    expect(normalizeNetlasTarget({ type: "domain" })).toBeNull();
    expect(normalizeNetlasHighlights({ field: ["a", "b"] })[0]?.matches).toEqual(["a", "b"]);
    expect(normalizeNetlasHighlights(null)).toEqual([]);
  });
});

describe("netlas normalization", () => {
  it("normalizes origin, scheme, and safe evidence without secrets", () => {
    const record = normalizeNetlasItem(searchItem("203.0.113.10"), "http.title:login", 0);
    expect(record.provider).toBe("netlas");
    expect(record.scheme).toBe("https");
    expect(record.origin).toBe("https://host-203.0.113.10.example.com:443");
    expect(record.statusCode).toBe(200);
    expect(record.server).toBe("nginx/1.25");
    expect(record.bodySha256).toBe("sha-203.0.113.10");
    expect(record.sourceQuery).toBe("http.title:login");
    expect(record.sourceStart).toBe(0);
    expect(record.tags).toEqual(["login-page", "tls"]);
    expect(Object.keys(record.headers).sort()).toEqual(["content-type", "server"]);
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain("secret-value");
    expect(serialized).not.toContain("secret-token");
    expect(serialized).not.toContain("secret raw body");
    expect(serialized).not.toContain("private@example.com");
  });

  it("does not emit sentinel negative content lengths", () => {
    const item = searchItem("203.0.113.11");
    item.data.http.content_length = -1;
    expect(normalizeNetlasItem(item, "q", 0).contentLength).toBeNull();
  });

  it("dedupes on origin, scan date, and body hash", () => {
    const a = normalizeNetlasItem(searchItem("192.0.2.1"), "q", 0);
    const b = normalizeNetlasItem(searchItem("192.0.2.1"), "q", 0);
    const c = normalizeNetlasItem(searchItem("192.0.2.2"), "q", 0);
    expect(netlasDedupeKey(a)).toBe(netlasDedupeKey(b));
    expect(netlasDedupeKey(a)).not.toBe(netlasDedupeKey(c));
  });
});

describe("netlas paths and response validation", () => {
  it("builds exact endpoint paths with trailing indices", () => {
    expect(netlasSearchPath("http.title:login", 0)).toBe("/api/responses/?q=http.title%3Alogin&start=0&indices=");
    expect(netlasCountPath("port:443")).toBe("/api/responses_count/?q=port%3A443&indices=");
  });

  it("extracts items and totals, failing closed on drift", () => {
    expect(extractNetlasSearchItems({ items: [1], total: 5 })).toEqual([1]);
    expect(extractNetlasSearchTotal({ total: 5 }, 1)).toBe(5);
    expect(extractNetlasSearchTotal({ count: 7 }, 1)).toBe(7);
    expect(extractNetlasSearchTotal({}, 3)).toBe(3);
    expect(() => extractNetlasSearchItems({})).toThrow(/top-level items array/);
    expect(() => extractNetlasCount({})).toThrow(/numeric count/);
    expect(extractNetlasCount({ data: { count: 42 } })).toBe(42);
  });

  it("keeps only quota shape from account responses", () => {
    const out = extractNetlasAccount({
      email: "user@example.com",
      api_key: "secret-key",
      requests_left: { remained: 90, limit: 100, will_be_updated: "2026-10-01" },
    });
    expect(out).toEqual({ authenticated: true, quota: { remained: 90, limit: 100, willBeUpdated: "2026-10-01" } });
    expect(JSON.stringify(out)).not.toContain("secret-key");
    expect(() => extractNetlasAccount({})).toThrow(/requests_left/);
  });

  it("classifies rate, auth, upstream, and contract states", () => {
    expect(netlasErrorForStatus(429)).toBe("NetlasRateLimitError");
    expect(netlasErrorForStatus(401)).toBe("NetlasAuthError");
    expect(netlasErrorForStatus(403)).toBe("NetlasAuthError");
    expect(netlasErrorForStatus(500)).toBe("NetlasUpstreamError");
    expect(netlasErrorForStatus(200)).toBe("NetlasContractError");
  });
});
