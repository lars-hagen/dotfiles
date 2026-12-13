import { describe, expect, it } from "bun:test";
import {
  candidateFromResult,
  candidatesFromDocument,
  mergeCandidates,
  normalizeEndpoint,
  providerFromEvent,
  rankDocuments,
  scoreCandidate,
  shodanQueryPort,
} from "../src/waves/rank.ts";
import type { Json } from "../src/waves/shared.ts";

function doc(event: string, extra: Record<string, Json> = {}) {
  return { event, ok: true, ...extra };
}

const SHODAN_EVENT = "blackbox_adapter.shodan.search";
const FOFA_EVENT = "blackbox_adapter.fofa_web.search";
const CENSYS_EVENT = "blackbox_adapter.censys.search";

describe("provider and endpoint helpers", () => {
  it("derives providers and ports", () => {
    expect(providerFromEvent("blackbox_adapter.censys.search")).toBe("censys");
    expect(providerFromEvent("blackbox_adapter.fofa_api.account")).toBe("fofa-api");
    expect(providerFromEvent("blackbox_adapter.shodan.search_pages")).toBe("shodan");
    expect(shodanQueryPort('ssl:true port:"443"')).toBe(443);
    expect(shodanQueryPort("port:80")).toBe(80);
    expect(shodanQueryPort("no port here")).toBeNull();
    const ep = normalizeEndpoint("Example.COM.", null, "443", null, null);
    expect(ep).toMatchObject({ host: "example.com", port: 443, scheme: "https" });
    expect(normalizeEndpoint(null, "1.2.3.4", 80, null, "http://1.2.3.4:80/x").origin).toBe("http://1.2.3.4:80");
  });
});

describe("cross-provider merge", () => {
  it("catalog evidence beats a blog title for the same endpoint", () => {
    const blog = candidateFromResult("shodan", "q", "a.json", {
      ip: "203.0.113.7",
      port: 8000,
      title: "My blog about tutorials",
      paths: ["/v1/models"],
    } as any);
    const catalog = candidateFromResult("censys", "q", "b.json", {
      ip: "203.0.113.7",
      port: 8000,
      paths: ["/v1/models"],
    } as any);
    const blogScore = blog.score;
    const merged = mergeCandidates([blog, catalog]);
    expect(merged.length).toBe(1);
    expect(merged[0]!.candidateId).toHaveLength(16);
    expect(merged[0]!.sourceProviders.sort()).toEqual(["censys", "shodan"]);
    expect(merged[0]!.score).toBeGreaterThan(blogScore);
    expect(merged[0]!.signals).toContain("/v1/models");
  });

  it("fills a single known port and merges root with leaf paths", () => {
    const root = candidateFromResult("fofa", "q", "a.json", { host: "api.example.com", port: null } as any);
    const leaf = candidateFromResult("fofa", "q", "b.json", {
      host: "api.example.com",
      port: 443,
      paths: ["/v1/chat/completions"],
    } as any);
    const merged = mergeCandidates([root, leaf]);
    expect(merged.length).toBe(1);
    expect(merged[0]!.port).toBe(443);
    expect(merged[0]!.score).toBeGreaterThanOrEqual(12);
  });

  it("sorts deterministically by score, cluster, origin", () => {
    const a = candidateFromResult("shodan", "q", "a.json", { ip: "10.0.0.1", port: 1, title: "blog news" } as any);
    const b = candidateFromResult("shodan", "q", "b.json", { ip: "10.0.0.2", port: 2, paths: ["/v1/models"] } as any);
    const merged = mergeCandidates([a, b]);
    expect(merged[0]!.ip).toBe("10.0.0.2");
    expect(mergeCandidates([a, b]).map((c) => c.candidateId)).toEqual(mergeCandidates([b, a]).map((c) => c.candidateId));
  });
});

describe("document handling", () => {
  it("reports failed adapter documents as input errors", () => {
    const { candidates, errors } = candidatesFromDocument(
      { event: "blackbox_adapter.censys.error", ok: false, error: { name: "CensysError", message: "bad" } } as Json,
      "in.json",
    );
    expect(candidates).toEqual([]);
    expect(errors.length).toBe(1);
    expect(errors[0]!.provider).toBe("censys");
  });

  it("scores fofa rows and clusters shared fingerprints", () => {
    const { candidates } = candidatesFromDocument(
      doc(FOFA_EVENT, {
        results: [
          { host: "h1.example", ip: "10.1.0.1", port: 8000, fid: "fp-1", title: "OpenAI API docs" },
          { host: "h2.example", ip: "10.1.0.2", port: 8000, fid: "fp-1", title: "vLLM server", software: [{ product: "vLLM" }] },
        ],
      }) as Json,
      "fofa.json",
    );
    expect(candidates.length).toBe(2);
    const merged = mergeCandidates(candidates as any[]);
    const first = merged.find((c) => c.host === "h2.example")!;
    expect(first.score).toBeGreaterThanOrEqual(5);
    expect(first.fingerprintClusterSize).toBe(2);
  });

  it("restores shodan ports from quoted queries", () => {
    const { candidates } = candidatesFromDocument(
      doc(SHODAN_EVENT, {
        query: 'ssl:true port:"443"',
        results: [{ ip: "203.0.113.9", title: "x" }],
      }) as Json,
      "shodan.json",
    );
    expect(candidates.length).toBe(1);
    expect((candidates[0] as any).port).toBe(443);
  });

  it("rejects unknown shapes and docs-only lows", () => {
    const { candidates, errors } = candidatesFromDocument({ event: "x.y", ok: true } as Json, "u.json");
    expect(candidates).toEqual([]);
    expect(errors[0]!.error).toMatchObject({ name: "UnreadableResults" });
    const docsOnly = candidateFromResult("shodan", "q", "s.json", { ip: "10.9.0.1", port: 80, paths: ["/docs"] } as any);
    expect(docsOnly.confidence).toBe("low");
  });

  it("scores headers, software, noise, and staleness", () => {
    const blob = "HTTP/1.1 200 OK\r\nserver: ollama\r\n" + JSON.stringify({ software: [{ product: "FastAPI" }] });
    const { score, signals } = scoreCandidate({ software: [{ product: "fastapi" }], title: "news digest" } as any, blob);
    expect(signals).toContain("header:ollama");
    expect(signals).toContain("software:fastapi");
    expect(signals.some((s) => s.startsWith("noise:"))).toBe(true);
    expect(score).toBeLessThan(6 + 2);
  });

  it("rankDocuments merges inputs and honors min-score", () => {
    const payload = rankDocuments(
      [
        {
          source: "a.json",
          doc: doc(SHODAN_EVENT, {
            results: [
              { ip: "10.0.0.1", port: 8000, paths: ["/v1/models"] },
              { ip: "10.0.0.2", port: 80, title: "plain blog news" },
            ],
          }) as Json,
        },
        {
          source: "b.json",
          doc: doc(CENSYS_EVENT, {
            results: "not-an-array",
            hits: [{ assetType: "certificate" }],
          }) as Json,
        },
      ],
      8,
    );
    expect(payload.inputCount).toBe(2);
    expect(payload.inputErrors.length).toBe(1);
    expect(payload.candidates.every((c) => c.score >= 8)).toBe(true);
    expect(payload.candidateCount).toBe(payload.candidates.length);
    expect(payload.generatedAt).toBeTruthy();
  });
});
