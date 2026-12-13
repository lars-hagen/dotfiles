import { describe, expect, it } from "bun:test";
import {
  classifyApiFailure,
  collectSearchPages,
  encodeApiQuery,
  fofaApiAdapter,
  fofaRequest,
  normalizeSearchPayload,
  parseApiQuery,
  parseBoundedInt,
  parseFieldsInput,
  readApiKey,
  resolveEnvPath,
  rowIdentity,
  sanitizeAccount,
} from "../src/adapters/fofa-api.ts";
import { validateAdapter } from "../src/adapters/registry.ts";

function expectErrorName(fn: () => unknown, name: string, pattern?: RegExp): void {
  try {
    fn();
  } catch (error) {
    expect((error as Error).name).toBe(name);
    if (pattern) expect((error as Error).message).toMatch(pattern);
    return;
  }
  throw new Error(`expected ${name}`);
}

describe("fofa-api input validation", () => {
  it("parses fields with safe defaults and strict names", () => {
    expect(parseFieldsInput(undefined)).toEqual(["host", "ip", "port"]);
    expect(parseFieldsInput("")).toEqual(["host", "ip", "port"]);
    expect(parseFieldsInput("host,title")).toEqual(["host", "title"]);
    expect(parseFieldsInput(" host , ip ")).toEqual(["host", "ip"]);
    expectErrorName(() => parseFieldsInput("host;drop"), "InputError", /invalid name/);
    expectErrorName(() => parseFieldsInput(","), "InputError", /1 and 50/);
    expectErrorName(() => parseFieldsInput(new Array(51).fill("host").join(",")), "InputError", /1 and 50/);
  });

  it("bounds integers and requires non-empty queries", () => {
    expect(parseBoundedInt("3", "page-count", 1, 100)).toBe(3);
    expect(parseBoundedInt(100, "size", 1, 10_000)).toBe(100);
    expectErrorName(() => parseBoundedInt("0", "page", 1, 1_000_000), "InputError", /between/);
    expectErrorName(() => parseBoundedInt("x", "size", 1, 10_000), "InputError", /integer/);
    expect(parseApiQuery('app="X"')).toBe('app="X"');
    expectErrorName(() => parseApiQuery("  "), "InputError", /required/);
  });

  it("round-trips queries through base64", () => {
    const query = 'port="443"';
    expect(Buffer.from(encodeApiQuery(query), "base64").toString("utf-8")).toBe(query);
  });

  it("resolves the env path and requires the api key", () => {
    expect(typeof resolveEnvPath()).toBe("string");
    const prevEnv = process.env["API_MAKER_ENV"];
    const prevKey = process.env["FOFA_API_KEY"];
    process.env["API_MAKER_ENV"] = "/nonexistent/api-maker-test.env";
    delete process.env["FOFA_API_KEY"];
    try {
      expectErrorName(() => readApiKey(), "MissingCredentialError", /FOFA_API_KEY/);
    } finally {
      if (prevEnv === undefined) delete process.env["API_MAKER_ENV"];
      else process.env["API_MAKER_ENV"] = prevEnv;
      if (prevKey === undefined) delete process.env["FOFA_API_KEY"];
      else process.env["FOFA_API_KEY"] = prevKey;
    }
  });
});

describe("fofa-api schema handling", () => {
  it("zips rows to fields and rejects width drift", () => {
    const result = normalizeSearchPayload("q", 1, 100, ["host", "ip", "port"], {
      mode: "extended",
      size: 2,
      results: [
        ["a.example", "203.0.113.1", 443],
        ["b.example", "203.0.113.2", 80],
      ],
    });
    expect(result.resultCount).toBe(2);
    expect(result.rows[0]).toEqual({ host: "a.example", ip: "203.0.113.1", port: 443 });
    expect(result.mode).toBe("extended");
    expectErrorName(
      () => normalizeSearchPayload("q", 1, 100, ["host", "ip", "port"], { results: [["a.example", "203.0.113.1"]] }),
      "SchemaError",
      /width/,
    );
    expectErrorName(() => normalizeSearchPayload("q", 1, 100, ["host"], { results: "nope" }), "SchemaError", /results array/);
    expectErrorName(() => normalizeSearchPayload("q", 1, 100, ["host"], [1, 2]), "SchemaError", /not an object/);
  });

  it("classifies balance exhaustion separately from upstream errors", () => {
    expect(classifyApiFailure({ error: false })).toBeNull();
    expect(classifyApiFailure({ error: true, errmsg: "[820031] 余额不足" })?.kind).toBe("insufficient-balance");
    expect(classifyApiFailure({ error: true, errmsg: "boom", code: 820031 })?.kind).toBe("insufficient-balance");
    expect(classifyApiFailure({ error: true, errmsg: "boom", code: 820000 })?.kind).toBe("upstream");
    expect(classifyApiFailure({ error: true, errmsg: "boom" })?.kind).toBe("upstream");
  });

  it("sanitizes credentials out of account payloads", () => {
    const clean = sanitizeAccount({
      username: "alice", email: "alice@example.com", KEY: "secret", api_key: "secret", Token: "secret",
      query: "sensitive-query", session: "sensitive-session", plan: "pro", level: 2,
      nested: { token: "nested-secret" },
    });
    expect(clean).toEqual({ plan: "pro", level: 2 });
    expect(JSON.stringify(clean)).not.toMatch(/alice|secret|query|session/i);
  });

  it("dedupes page collection on host or ip and port", () => {
    expect(rowIdentity({ host: "a.example", ip: "203.0.113.9", port: 1 })).toBe("a.example");
    expect(rowIdentity({ ip: "203.0.113.1", port: 443 })).toBe("203.0.113.1:443");
  });
});

describe("fofa-api request handling without live requests", () => {
  function stubFetch(payload: unknown, status = 200): typeof fetch {
    return (async () =>
      new Response(typeof payload === "string" ? payload : JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
  }

  it("returns payloads for account and search", async () => {
    const account = await fofaRequest("/api/v1/info/my", {}, {
      fetchImpl: stubFetch({ error: false, username: "alice" }),
      apiKey: "test-key",
    });
    expect(account["username"]).toBe("alice");

    const search = await fofaRequest("/api/v1/search/all", { qbase64: "eA==" }, {
      fetchImpl: stubFetch({ error: false, results: [] }),
      apiKey: "test-key",
    });
    expect(search["results"]).toEqual([]);
  });

  it("maps balance, upstream, http, and schema failures", async () => {
    await expect(
      fofaRequest("/x", {}, { fetchImpl: stubFetch({ error: true, errmsg: "[820031] 余额不足" }), apiKey: "k" }),
    ).rejects.toMatchObject({ name: "InsufficientBalanceError" });
    await expect(
      fofaRequest("/x", {}, { fetchImpl: stubFetch({ error: true, errmsg: "boom" }), apiKey: "k" }),
    ).rejects.toMatchObject({ name: "UpstreamAPIError" });
    await expect(
      fofaRequest("/x", {}, { fetchImpl: stubFetch({ error: false }, 500), apiKey: "k" }),
    ).rejects.toMatchObject({ name: "HTTPError" });
    await expect(
      fofaRequest("/x", {}, { fetchImpl: stubFetch("not json"), apiKey: "k" }),
    ).rejects.toMatchObject({ name: "SchemaError" });
    await expect(
      fofaRequest("/x", {}, { fetchImpl: stubFetch([1, 2]), apiKey: "k" }),
    ).rejects.toMatchObject({ name: "SchemaError" });
  });

  it("never reproduces provider messages, query values, or credentials in failures", async () => {
    const providerSecret = "provider-secret-session";
    for (const operation of [
      fofaRequest("/x", { qbase64: "sensitive-query" }, {
        fetchImpl: stubFetch({ error: true, errmsg: providerSecret }), apiKey: "credential-secret",
      }),
      fofaRequest("/x", { qbase64: "sensitive-query" }, {
        fetchImpl: stubFetch({ error: true, code: providerSecret }), apiKey: "credential-secret",
      }),
      fofaRequest("/x", { qbase64: "sensitive-query" }, {
        fetchImpl: (async () => { throw new Error(`failed https://fofa.info/?KEY=credential-secret&q=sensitive-query`); }) as unknown as typeof fetch,
        apiKey: "credential-secret",
      }),
    ]) {
      try {
        await operation;
        throw new Error("expected request failure");
      } catch (error) {
        const text = JSON.stringify({ name: (error as Error).name, message: (error as Error).message });
        expect(text).not.toMatch(/provider-secret|credential-secret|sensitive-query/);
      }
    }
  });

  it("pins the exact FOFA origin on every request", async () => {
    const seen: string[] = [];
    const impl = (async (url: unknown) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ error: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    await fofaRequest("/api/v1/info/my", {}, { fetchImpl: impl, apiKey: "k" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.startsWith("https://fofa.info/api/v1/info/my?")).toBe(true);
    expect(seen[0]).toContain("KEY=k");
  });

  it("collects pages with dedupe and short-page stop", async () => {
    const full = await collectSearchPages(1, 3, async (page) => ({
      resultCount: 2,
      rows: page === 1
        ? [{ host: "a.example" }, { host: "b.example" }]
        : [{ host: "b.example" }, { host: "c.example" }],
    }));
    expect(full.stopReason).toBe("requested_pages_complete");
    expect(full.fetchedPages).toEqual([1, 2, 3]);
    expect(full.rows.map((row) => row["host"])).toEqual(["a.example", "b.example", "c.example"]);

    const short = await collectSearchPages(5, 3, async (page) => ({
      resultCount: page === 5 ? 1 : 0,
      rows: page === 5 ? [{ host: "solo.example" }] : [],
    }));
    expect(short.stopReason).toBe("short_page");
    expect(short.fetchedPages).toEqual([5, 6]);
    expect(short.rows).toHaveLength(1);
  });
});

describe("fofa-api adapter definition", () => {
  it("passes registry validation with direct fetch actions", () => {
    expect(validateAdapter(fofaApiAdapter)).toEqual([]);
    expect(fofaApiAdapter.hosts).toEqual(["fofa.info"]);
    expect(fofaApiAdapter.auth).toBeUndefined();
    for (const name of ["env", "account", "search", "search-pages"]) {
      const action = fofaApiAdapter.actions[name];
      expect(action?.browser).toBe("none");
      expect(action?.risk).toBe("read");
      expect(action?.description.trim().length).toBeGreaterThan(0);
      expect(action?.examples?.length).toBeGreaterThan(0);
      expect(typeof action?.run).toBe("function");
    }
    expect(fofaApiAdapter.actions["search"]?.args?.["query"]?.required).toBe(true);
    expect(fofaApiAdapter.actions["search-pages"]?.args?.["start-page"]?.required).toBe(true);
    expect(fofaApiAdapter.actions["search-pages"]?.args?.["page-count"]?.required).toBe(true);
  });

  it("exposes no credential material in the static definition", () => {
    const text = JSON.stringify(fofaApiAdapter);
    expect(text).not.toContain("FOFA_API_KEY=");
    for (const secret of ["token=", "cookie"]) {
      expect(text.toLowerCase()).not.toContain(secret);
    }
  });
});
