import { describe, expect, it } from "bun:test";
import type { AdapterDefinition } from "../src/types.ts";
import {
  clearRegistry,
  describe as describeAdapter,
  describeAll,
  get,
  list,
  register,
  stableStringify,
  validateAdapter,
} from "../src/adapters/registry.ts";

function good(id = "demo"): AdapterDefinition {
  return {
    id,
    version: 1,
    description: "Demo adapter",
    hosts: ["example.com"],
    capabilities: ["search"],
    auth: {
      loginUrl: "https://example.com/login",
      domains: ["example.com"],
      browserOrigins: ["https://example.com"],
    },
    actions: {
      search: {
        description: "Search things",
        risk: "read",
        browser: "required",
        args: {
          query: { type: "string", description: "Query text" },
        },
        examples: ["search --query x"],
        run: async () => "ok",
      },
    },
  };
}

describe("registry validation", () => {
  it("registers, gets, and lists adapters", () => {
    clearRegistry();
    register(good("alpha"));
    register(good("beta"));
    expect(get("alpha")?.description).toBe("Demo adapter");
    expect(list().map((a) => a.id)).toEqual(["alpha", "beta"]);
    clearRegistry();
  });

  it("rejects duplicates", () => {
    clearRegistry();
    try {
      register(good("dup"));
      expect(() => register(good("dup"))).toThrow(/duplicate/);
    } finally {
      clearRegistry();
    }
  });

  it("rejects bad ids, hosts, and empty sections", () => {
    expect(validateAdapter({ ...good(), id: "../evil" }).length).toBeGreaterThan(0);
    expect(validateAdapter({ ...good(), hosts: [] }).length).toBeGreaterThan(0);
    expect(validateAdapter({ ...good(), hosts: ["https://example.com/x"] }).length).toBeGreaterThan(0);
    expect(validateAdapter({ ...good(), hosts: ["Example.COM"] }).length).toBeGreaterThan(0);
    expect(validateAdapter({ ...good(), capabilities: [] }).length).toBeGreaterThan(0);
    expect(validateAdapter({ ...good(), actions: {} }).length).toBeGreaterThan(0);
  });

  it("requires declared auth domains covered by hosts", () => {
    expect(
      validateAdapter({ ...good(), auth: { loginUrl: "https://example.com/login", domains: ["evil.com"] } }).length,
    ).toBeGreaterThan(0);
    expect(
      validateAdapter({
        ...good(),
        auth: { loginUrl: "https://example.com/login", domains: ["example.com"], browserOrigins: ["https://evil.com"] },
      }).length,
    ).toBeGreaterThan(0);
  });

  it("requires canonical exact origins covered by hosts for browser actions", () => {
    for (const browserOrigins of [
      ["https://Example.com"],
      ["https://example.com:443"],
      ["https://example.com/path"],
      ["https://user@example.com"],
      ["ftp://example.com"],
    ]) {
      expect(validateAdapter({ ...good(), auth: { ...good().auth!, browserOrigins } }).length).toBeGreaterThan(0);
    }
    const noAuth = good();
    delete noAuth.auth;
    expect(validateAdapter(noAuth).length).toBeGreaterThan(0);
  });

  it("requires the headed login origin in the exact browser origins", () => {
    const adapter = good();
    adapter.auth = { ...adapter.auth!, loginUrl: "https://login.example.com/auth" };
    expect(validateAdapter(adapter)).toContain(
      "auth.loginUrl origin https://login.example.com must appear exactly in auth.browserOrigins",
    );
  });

  it("requires action risk, descriptions, and argument metadata", () => {
    const noRisk = good();
    delete (noRisk.actions.search as { risk?: unknown }).risk;
    expect(validateAdapter(noRisk).length).toBeGreaterThan(0);
    const noBrowser = good();
    delete (noBrowser.actions.search as { browser?: unknown }).browser;
    expect(validateAdapter(noBrowser).length).toBeGreaterThan(0);
    const badRisk = good();
    (badRisk.actions.search as { risk: string }).risk = "nuke";
    expect(validateAdapter(badRisk).length).toBeGreaterThan(0);
    const badDesc = good();
    badDesc.actions.search!.description = "  ";
    expect(validateAdapter(badDesc).length).toBeGreaterThan(0);
    const badArg = good();
    badArg.actions.search!.args = { query: { type: "weird", description: "" } as never };
    expect(validateAdapter(badArg).length).toBeGreaterThan(0);
    const noRun = good();
    delete (noRun.actions.search as { run?: unknown }).run;
    expect(validateAdapter(noRun).length).toBeGreaterThan(0);
    const badSocketFlag = good();
    (badSocketFlag.actions.search as { allowWebSocket?: unknown }).allowWebSocket = "yes";
    expect(validateAdapter(badSocketFlag)).toContain("action search allowWebSocket must be boolean");
    const badStreamFlag = good();
    (badStreamFlag.actions.search as { allowEventStream?: unknown }).allowEventStream = "yes";
    expect(validateAdapter(badStreamFlag)).toContain("action search allowEventStream must be boolean");
    const badRequestCap = good();
    (badRequestCap.actions.search as { maxRequests?: unknown }).maxRequests = 1_001;
    expect(validateAdapter(badRequestCap)).toContain("action search maxRequests must be an integer between 1 and 1000");
  });

  it("rejects reserved or colliding names and malformed defaults or examples", () => {
    const reserved = good();
    reserved.actions.search!.args = { profile: { type: "string", description: "reserved" } };
    expect(validateAdapter(reserved).length).toBeGreaterThan(0);

    const aliases = good();
    aliases.actions.search!.args = {
      query: { type: "string", description: "query", alias: "q" },
      q: { type: "string", description: "collision" },
    };
    expect(validateAdapter(aliases).length).toBeGreaterThan(0);

    const badDefault = good();
    (badDefault.actions.search!.args!.query as unknown as { default: unknown }).default = 3;
    expect(validateAdapter(badDefault).length).toBeGreaterThan(0);

    const badExamples = good();
    badExamples.actions.search!.examples = ["ok", 7 as never];
    expect(validateAdapter(badExamples).length).toBeGreaterThan(0);
  });
});

describe("AI description output", () => {
  it("is stable JSON and excludes function bodies", () => {
    clearRegistry();
    try {
      register(good("stable"));
      const a = describeAll();
      const once = stableStringify(a);
      const twice = stableStringify(describeAll());
      expect(once).toBe(twice);
      expect(once).not.toContain("async");
      expect(once).not.toContain("=>");
      expect(once).toContain("Search things");
      const single = describeAdapter(get("stable") as AdapterDefinition);
      expect(single.actions.search?.risk).toBe("read");
      expect(single.auth?.domains).toEqual(["example.com"]);
      expect(stableStringify(single)).toBe(stableStringify(JSON.parse(JSON.stringify(single))));
    } finally {
      clearRegistry();
    }
  });
});
