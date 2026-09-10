import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { analyzeJavaScript, analyzeJavaScriptFile } from "../src/tools/analyze.ts";

const FIXTURE = `
import { fetchUser } from "./user";
export const loader = async () => {
  const token = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.signature";
  const res = await fetch("/api/v1/users?active=1", {
    headers: { authorization: "Bearer " + token, "content-type": "application/json", "x-api-key": "k" },
  });
  localStorage.setItem("session", token);
  document.cookie = "a=b";
  const ws = new WebSocket("wss://example.com/socket");
  const q = "{ user { id } } graphql persistedquery";
  return { res, ws, q };
};
//# sourceMappingURL=app.bundle.js.map
const absolute = "https://cdn.example.com/lib.js";
const other = "https://cdn.example.com/lib.js";
const legacy = "bundle.legacy.js.map?version=2";
const route = "/settings/profile";
const login = "https://example.com/oauth/callback";
`;

describe("analyzeJavaScript", () => {
  it("extracts bounded deterministic endpoints, routes, and source maps", () => {
    const result = analyzeJavaScript(FIXTURE, "https://example.com/app.js");
    expect(result.schemaVersion).toBe(1);
    expect(result.sourceUrl).toBe("https://example.com/app.js");
    expect(result.absoluteUrls).toEqual([...result.absoluteUrls].sort());
    expect(result.absoluteUrls).toContain("https://cdn.example.com/lib.js");
    expect(result.absoluteUrls).toContain("https://example.com/oauth/callback");
    expect(result.absoluteUrls.filter((u) => u === "https://cdn.example.com/lib.js")).toHaveLength(1);
    expect(result.webSockets).toEqual(["wss://example.com/socket"]);
    expect(result.apiPaths).toContain("/api/v1/users?active=1");
    expect(result.routeStrings).toContain("/api/v1/users?active=1");
    expect(result.routeStrings).toContain("/settings/profile");
    expect(result.sourceMaps).toContain("app.bundle.js.map");
    expect(result.sourceMaps).toContain("bundle.legacy.js.map?version=2");
    expect(result.endpoints).toEqual([...result.endpoints].sort());
    expect(result.endpoints).toContain("https://cdn.example.com/lib.js");
    expect(result.endpoints).toContain("wss://example.com/socket");
    expect(result.endpoints).toContain("/api/v1/users?active=1");
  });

  it("reports auth, header, storage, and transport hints with keyword hits", () => {
    const result = analyzeJavaScript(FIXTURE);
    expect(result.sourceUrl).toBeNull();
    expect(result.authHints).toContain("authorization");
    expect(result.authHints).toContain("bearer");
    expect(result.authHints).toContain("api-key");
    expect(result.authHints).toContain("jwt");
    expect(result.headerHints).toContain("content-type");
    expect(result.headerHints).toContain("x-api-header");
    expect(result.storageHints).toContain("localstorage");
    expect(result.storageHints).toContain("document.cookie");
    expect(result.transportHints).toContain("fetch");
    expect(result.transportHints).toContain("websocket");
    expect(result.transportHints).toContain("graphql");
    expect(result.transportHints).toContain("persisted-query");
    expect(result.keywordHits.length).toBeGreaterThan(0);
    expect(result.keywordHits.length).toBeLessThanOrEqual(200);
    expect(result.keywordHits.every((h) => h.text.length <= 300)).toBe(true);
    expect(result.signals.module).toBe(true);
    expect(result.signals.hasSourceMapComment).toBe(true);
    expect(result.signals.usesFetch).toBe(true);
    expect(result.signals.usesWebSocket).toBe(true);
    expect(result.signals.usesGraphQL).toBe(true);
    expect(result.signals.hasJwtShape).toBe(true);
  });

  it("flags minified bundles and is pure", () => {
    const minified = `var a="${"x".repeat(9000)}";var b="${"y".repeat(9000)}";fetch("/api/v1/x");`;
    const result = analyzeJavaScript(minified);
    expect(result.signals.format).toBe("minified");
    expect(analyzeJavaScript(FIXTURE)).toEqual(analyzeJavaScript(FIXTURE));
  });

  it("bounds repeated matches", () => {
    const spam = Array.from({ length: 900 }, (_, i) => `"https://cdn.example.com/f${i}.js"`).join("\n");
    const result = analyzeJavaScript(spam);
    expect(result.absoluteUrls.length).toBeLessThanOrEqual(500);
    expect(result.endpoints.length).toBeLessThanOrEqual(1000);
  });
});

describe("analyzeJavaScriptFile", () => {
  it("reads small files and rejects oversize files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "api-maker-analyze-"));
    try {
      const small = path.join(dir, "bundle.js");
      await writeFile(small, FIXTURE);
      const result = await analyzeJavaScriptFile(small);
      expect(result.absoluteUrls).toContain("https://cdn.example.com/lib.js");
      const big = path.join(dir, "big.js");
      await writeFile(big, "x".repeat(100));
      await expect(analyzeJavaScriptFile(big, undefined, 10)).rejects.toThrow(/exceeds/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
