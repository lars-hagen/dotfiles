import { describe, expect, it } from "bun:test";
import {
  extractLeakixEvents,
  leakixAdapter,
  leakixDedupeKey,
  leakixErrorForStatus,
  leakixSearchPath,
  isLeakixAuthenticated,
  normalizeLeakixEvent,
  parseLimitedForMs,
  throwLeakixContract,
  sanitizeLeakixMetadata,
} from "../src/adapters/leakix.ts";
import { validateAdapter } from "../src/adapters/registry.ts";

const serviceEvent = {
  event_type: "service",
  event_source: "leakix",
  event_pipeline: "main",
  event_fingerprint: "fp-service-1",
  ip: "1.2.3.4",
  host: "example.com",
  reverse: "ptr.example.net",
  port: 443,
  transport: "tcp",
  protocol: "https",
  time: "2026-01-01T00:00:00Z",
  summary: "Open https service",
  service: {
    credentials: [{ username: "service-user", password: "service-password" }],
    software: { name: "nginx", version: "1.25", os: "linux", modules: ["http"], fingerprint: "abc123" },
  },
  tags: ["https"],
  geoip: { country: "US" },
  network: { asn: 123 },
};

const leakEvent = {
  event_type: "leak",
  event_source: "leakix",
  event_pipeline: "main",
  event_fingerprint: "fp-leak-1",
  ip: "5.6.7.8",
  host: "files.example.org",
  port: 21,
  transport: "tcp",
  protocol: "ftp",
  time: "2026-02-02T00:00:00Z",
  summary: "Exposed data index",
  tags: ["ftp", "leak"],
  leak: {
    dataset: "ComboList",
    type: "credentials",
    content: "victim@example.org hunter2 secret-body",
    credentials: [{ user: "victim@example.org", pass: "hunter2" }],
  },
};

describe("leakix adapter definition", () => {
  it("passes registry validation with read browser actions", () => {
    expect(validateAdapter(leakixAdapter)).toEqual([]);
    expect(leakixAdapter.hosts).toEqual(["leakix.net"]);
    for (const name of ["search", "search-pages", "account"]) {
      const action = leakixAdapter.actions[name];
      expect(action?.risk).toBe("read");
      expect(action?.browser).toBe("required");
    }
    expect(leakixAdapter.actions.account?.description).toMatch(/active probe/i);
  });
});

describe("leakix authentication detection", () => {
  it("accepts an authenticated account page and rejects the public landing page", async () => {
    const page = (url: string, body: string) => ({
      url: () => url,
      locator: () => ({ innerText: async () => body }),
    }) as never;
    expect(await isLeakixAuthenticated(page("https://leakix.net/", "Search Account Log out"))).toBe(true);
    expect(await isLeakixAuthenticated(page("https://leakix.net/", "Search Login/Register"))).toBe(false);
    expect(await isLeakixAuthenticated(page("https://example.com/", "Account Log out"))).toBe(false);
  });
});

describe("leakix normalization and output safety", () => {
  it("normalizes service events without credentials", () => {
    const record = normalizeLeakixEvent(serviceEvent, "service", "port:443", 0);
    expect(record.provider).toBe("leakix");
    expect(record.origin).toBe("https://example.com:443");
    expect(record.scheme).toBe("https");
    expect(record.software?.name).toBe("nginx");
    expect(record.sourceQuery).toBe("port:443");
    expect(record.sourcePage).toBe(0);
    expect(JSON.stringify(record)).not.toMatch(/service-user|service-password|credentials/i);
    expect("leakOmitted" in record).toBe(false);
  });

  it("omits leak content and keeps only leak metadata", () => {
    const record = normalizeLeakixEvent(leakEvent, "leak", "example.org", 0);
    expect(record.leakOmitted).toBe(true);
    expect(record.leakMeta?.dataset).toBe("ComboList");
    expect(record.leakMeta?.type).toBe("credentials");
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("secret-body");
    expect(serialized).not.toContain("victim@example.org");
    expect(serialized).not.toContain('"content"');
  });

  it("rejects non-object events and bounds metadata", () => {
    expect(() => normalizeLeakixEvent(null, "service", "q", 0)).toThrow(/l9event/);
    expect(sanitizeLeakixMetadata({ country: "US", nested: { a: 1 }, list: [1] })).toEqual({ country: "US" });
    expect(sanitizeLeakixMetadata(null)).toBeNull();
  });

  it("dedupes on fingerprint with a stable fallback key", () => {
    const a = normalizeLeakixEvent(serviceEvent, "service", "q", 0);
    const b = normalizeLeakixEvent({ ...serviceEvent, ip: "9.9.9.9" }, "service", "q", 0);
    expect(leakixDedupeKey(a)).toBe("fp-service-1");
    expect(leakixDedupeKey(a)).toBe(leakixDedupeKey(b));
    const noFp = normalizeLeakixEvent({ ...serviceEvent, event_fingerprint: null }, "service", "q", 0);
    expect(leakixDedupeKey(noFp)).toContain("1.2.3.4");
  });
});

describe("leakix paths, extraction, and classification", () => {
  it("builds exact search paths", () => {
    expect(leakixSearchPath("service", "port:443", 0)).toBe("/search?scope=service&q=port%3A443&page=0");
    expect(leakixSearchPath("leak", "example.org", 2)).toBe("/search?scope=leak&q=example.org&page=2");
  });

  it("treats JSON null as empty and rejects non-arrays", () => {
    expect(extractLeakixEvents(null)).toEqual([]);
    expect(extractLeakixEvents([{ a: 1 }])).toHaveLength(1);
    expect(() => extractLeakixEvents({})).toThrow(/JSON array/);
  });

  it("parses limited-for durations with units", () => {
    expect(parseLimitedForMs("7")).toBe(7000);
    expect(parseLimitedForMs("500ms")).toBe(500);
    expect(parseLimitedForMs("2m")).toBe(120_000);
    expect(parseLimitedForMs("nope")).toBeNull();
  });

  it("classifies rate, auth, upstream, and contract states", () => {
    expect(leakixErrorForStatus(429)).toBe("LeakixRateLimitError");
    expect(leakixErrorForStatus(403)).toBe("LeakixAuthError");
    expect(leakixErrorForStatus(500)).toBe("LeakixUpstreamError");
    expect(leakixErrorForStatus(200)).toBe("LeakixContractError");
  });

  it("does not reproduce malformed provider bodies in contract errors", () => {
    try {
      throwLeakixContract({ status: 200, contentType: "text/html", body: "session=provider-secret", limitedFor: null, attempts: 1 }, "search");
      throw new Error("expected contract error");
    } catch (error) {
      const text = JSON.stringify(error);
      expect((error as Error).message).toBe("LeakIX search returned an invalid response contract");
      expect(text).not.toContain("provider-secret");
      expect(text).not.toContain("session=");
    }
  });
});
