import { describe, expect, it } from "bun:test";
import { defineAdapter } from "../src/adapters/define.ts";

describe("public adapter SDK", () => {
  it("returns valid definitions without changing identity", () => {
    const definition = {
      id: "sdk-demo",
      version: 1,
      description: "SDK validation fixture",
      hosts: ["example.com"],
      capabilities: ["search"],
      actions: {
        search: {
          description: "Search the fixture",
          risk: "read" as const,
          browser: "none" as const,
          args: { query: { type: "string" as const, description: "Query" } },
          run: async () => ({ ok: true } as const),
        },
      },
    };
    expect(defineAdapter(definition)).toBe(definition);
  });

  it("rejects invalid definitions deterministically", () => {
    expect(() => defineAdapter({
      id: "../bad",
      version: 0,
      description: "",
      hosts: [],
      capabilities: [],
      actions: {},
    })).toThrow(/^invalid adapter "\.\.\/bad":/);
  });
});
