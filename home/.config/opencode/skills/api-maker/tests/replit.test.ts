import { describe, expect, it } from "bun:test";
import { parseGraphqlOperations, replitAdapter, sanitizeReplitUrl } from "../src/adapters/replit.ts";
import { validateAdapter } from "../src/adapters/registry.ts";

describe("Replit adapter", () => {
  it("declares a valid bounded browser action with WebSocket access", () => {
    expect(validateAdapter(replitAdapter)).toEqual([]);
    expect(replitAdapter.actions.observe.browser).toBe("required");
    expect(replitAdapter.actions.observe.risk).toBe("read");
    expect(replitAdapter.actions.observe.allowWebSocket).toBe(true);
    expect(replitAdapter.actions.wake.risk).toBe("write");
    expect(replitAdapter.actions.wake.browser).toBe("required");
  });

  it("removes socket credentials and query values from evidence", () => {
    expect(sanitizeReplitUrl("wss://eval.kira.platform.replit.com/wsv2/secret/path?token=other#fragment"))
      .toBe("wss://eval.kira.platform.replit.com/wsv2/<token>");
    expect(sanitizeReplitUrl("wss://replit.com/graphql_subscriptions?auth=secret"))
      .toBe("wss://replit.com/graphql_subscriptions");
    expect(sanitizeReplitUrl("https://app.launchdarkly.com/sdk/evalx/client/contexts/private"))
      .toBe("https://app.launchdarkly.com/<redacted>");
  });

  it("captures only GraphQL operation names and variable keys", () => {
    expect(parseGraphqlOperations(JSON.stringify({
      operationName: "WorkspaceQuery",
      variables: { replId: "private-value", includeSecrets: true },
    }))).toEqual([{ operationName: "WorkspaceQuery", variableKeys: ["includeSecrets", "replId"] }]);
    expect(parseGraphqlOperations("not-json")).toEqual([]);
  });
});
