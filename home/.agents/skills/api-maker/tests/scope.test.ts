import { describe, expect, it } from "bun:test";
import { ApiMakerError } from "../src/core/error.ts";
import {
  MANAGED_EXECUTABLES,
  VERSION_ARGUMENTS,
  normalizeOrigin,
  normalizeScopeRootDomain,
  originDetails,
} from "../src/core/scope.ts";

describe("normalizeOrigin", () => {
  const valid: Array<[string, string]> = [
    ["https://Example.COM/path", "https://example.com:443"],
    ["https://Example.COM./path", "https://example.com:443"],
    ["http://example.com:8080/a", "http://example.com:8080"],
    ["http://example.com", "http://example.com:80"],
    ["https://example.com:443/x?y=1#z", "https://example.com:443"],
    ["HTTPS://Example.COM:443/", "https://example.com:443"],
    ["http://[::1]:8080/x", "http://[::1]:8080"],
  ];
  for (const [input, expected] of valid) {
    it(`normalizes ${input}`, () => {
      expect(normalizeOrigin(input)).toBe(expected);
    });
  }

  const invalid = [
    "ftp://example.com/file",
    "example.com/path",
    "",
    "https://user:pass@example.com/",
    "https://user@example.com/",
    "https://example.com:99999/",
    "https:///no-host",
    "data:text/plain,hello",
  ];
  for (const input of invalid) {
    it(`rejects ${JSON.stringify(input)}`, () => {
      expect(() => normalizeOrigin(input)).toThrow(ApiMakerError);
    });
  }

  it("uses exact-origin semantics", () => {
    expect(normalizeOrigin("https://example.com/a")).toBe(normalizeOrigin("https://example.com:443/b"));
    expect(normalizeOrigin("http://example.com/")).not.toBe(normalizeOrigin("https://example.com/"));
  });
});

describe("normalizeScopeRootDomain", () => {
  it("returns null for empty input", () => {
    expect(normalizeScopeRootDomain(null)).toBeNull();
    expect(normalizeScopeRootDomain(undefined)).toBeNull();
    expect(normalizeScopeRootDomain("   ")).toBeNull();
  });

  it("lowercases and strips trailing dots", () => {
    expect(normalizeScopeRootDomain("Example.ORG.")).toBe("example.org");
  });

  const invalid = [
    "bad_label.example.org",
    "example.com:8080",
    "https://example.org",
    "user@example.org",
    "127.0.0.1",
    "localhost",
    "example",
  ];
  for (const input of invalid) {
    it(`rejects ${input}`, () => {
      expect(() => normalizeScopeRootDomain(input)).toThrow(ApiMakerError);
    });
  }
});

describe("originDetails", () => {
  it("derives archive authority, scope regex, and slug", () => {
    const details = originDetails("https://Example.COM/app");
    expect(details.origin).toBe("https://example.com:443");
    expect(details.authority).toBe("example.com:443");
    expect(details.archiveAuthority).toBe("example.com");
    expect(details.profileSlug).toBe("https-example.com-443");
    const regex = new RegExp(details.scopeRegex);
    expect(regex.test("https://example.com:443/app")).toBe(true);
    expect(regex.test("https://example.com/app")).toBe(true);
    expect(regex.test("https://api.example.com:443/")).toBe(false);
    expect(regex.test("https://example.com:8443/")).toBe(false);
  });

  it("pins non-default ports exactly", () => {
    const details = originDetails("http://example.com:8080/a");
    expect(details.archiveAuthority).toBe("example.com:8080");
    const regex = new RegExp(details.scopeRegex);
    expect(regex.test("http://example.com:8080/a")).toBe(true);
    expect(regex.test("http://example.com:8080")).toBe(true);
    expect(regex.test("http://example.com:9090/")).toBe(false);
  });
});

describe("managed executables", () => {
  it("supports only recon tools plus bun, without subprocess browser wrappers", () => {
    expect([...MANAGED_EXECUTABLES].sort()).toEqual(
      ["curl", "ffuf", "httpx", "katana", "nmap", "nuclei", "subfinder"].sort(),
    );
    for (const deleted of ["page-fetch.sh", "playwright-cli"]) {
      expect(MANAGED_EXECUTABLES.has(deleted)).toBe(false);
    }
  });

  it("keeps version arguments in the bun era", () => {
    expect(Object.keys(VERSION_ARGUMENTS).sort()).toEqual(
      ["bun", "curl", "ffuf", "httpx", "katana", "nmap", "nuclei", "subfinder"].sort(),
    );
    for (const deleted of ["python3", "jq", "timeout", "mitmproxy", "playwright-cli", "page-fetch.sh"]) {
      expect(VERSION_ARGUMENTS[deleted]).toBeUndefined();
    }
  });
});
