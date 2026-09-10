# Adapter authoring (v4)

Ship a new provider as a validated `defineAdapter` definition. Keep the
adapter thin: one native operation, bounded retry, provider normalization.
Ranking, waves, budgets, and browser lifecycle stay outside. Ship no
placeholders; every action must run and every contract must validate.

## Minimal read-only adapter

```ts
import { defineAdapter } from "../../src/adapters/define.ts";
import { expiredLoginError } from "../../src/browser/runtime.ts";
import type { Json } from "../../src/types.ts";

export const demoAdapter = defineAdapter({
  id: "demo-web",
  version: 1,
  description: "Demo provider search through an authenticated browser context",
  hosts: ["demo.example.com"],
  capabilities: ["internet-search"],
  auth: {
    loginUrl: "https://demo.example.com/login",
    domains: ["demo.example.com"],
    browserOrigins: ["https://demo.example.com"],
  },
  actions: {
    search: {
      description: "Search demo records on one result page",
      risk: "read",
      browser: "required",
      args: {
        query: { type: "string", description: "Demo search query",
          required: true, valueHint: "query" },
        page: { type: "string", description: "Result page between 1 and 50",
          default: "1", valueHint: "PAGE" },
      },
      examples: ["search --query 'widget' --page 1"],
      run: async (args, context): Promise<Json> => {
        const page = context.page;
        if (!page) throw new Error("Search requires a browser page");
        const query = String(args.query ?? "").trim();
        if (!query) throw new Error("query is required");
        const url = `https://demo.example.com/search?q=${encodeURIComponent(query)}`;
        const response = await page.goto(url,
          { waitUntil: "domcontentloaded", timeout: 30_000 });
        if (!response || response.status() === 401) {
          throw expiredLoginError("Demo login wall: re-run auth login demo-web");
        }
        if (response.status() !== 200) {
          throw new Error(`Demo contract changed: HTTP ${response.status()}`);
        }
        return await page.evaluate(() => ({
          results: Array.from(document.querySelectorAll(".result")).map((el) => ({
            title: (el.querySelector(".title") as HTMLElement | null)
              ?.innerText.trim() ?? "",
          })),
        })) as Json;
      },
    },
  },
});
```

Register it in `src/adapters/index.ts` and confirm
`api-maker adapters list` shows the id and `adapters describe demo-web`
renders the contract below.

## Metadata

- `id`: portable unique id (`[a-z0-9]`, dash, underscore; starts alnum).
- `version`: positive integer; bump on contract changes.
- `description`: one honest sentence naming transport and scope.
- `hosts`: exact lowercase hostnames, no scheme, port, or path; unique.
- `capabilities`: nonempty search or account tokens consumers can match.
- `auth` (browser adapters): `loginUrl` for headed login, `domains` covered
  by `hosts` for native import filtering, and required canonical
  `browserOrigins` for every exact origin the adapter navigates.

## Arguments

Each arg declares `type` (`string`, `boolean`, `positional`), a nonempty
`description`, and optionally `required`, `default`, `alias`, `valueHint`.
Names and aliases must be unique; `profile` and `approve` are framework-reserved.
Use named string arguments for complex queries so examples and generated help
agree. Bounded integers parse with explicit min/max and fail `InputError` (exit
64) outside them. Document units and bounds so `--help` is self-sufficient.

## Browser modes and risks

- Every action explicitly declares both `browser` and `risk`.
- `browser: "none"`: direct HTTPS, no page. Use for official APIs such as
  `fofa-api` with `FOFA_API_KEY` from `API_MAKER_ENV`.
- `browser: "required"`: the CLI opens storage state, installs the
  exact-origin guard over `auth.browserOrigins`, runs the action with `page`,
  persists state, and cleans up. The action must never navigate outside those origins or disable the
  guard. Pair with `auth` so login, import, and expiry all work.
- Browser actions may set `allowWebSocket: true` or `allowEventStream: true`
  only when the provider operation requires that transport. Exact-origin and
  request-cap enforcement still apply.
- Browser actions that load unusually large first-party applications may set a
  bounded `maxRequests` override between 1 and 1000. Use the smallest observed
  cap that lets the required provider flow complete.
- `risk: "read"` runs freely. `risk: "write"` or `"destructive"` forces the
  caller to pass `--approve`; treat that flag as necessary but not sufficient
  and confirm irreversible operations with the user first.

## Action payloads and validation

Fail fast on drift: unexpected status, content type, or body shape throws a
named error (`<Provider>ContractError`, `<Provider>AuthError`,
`<Provider>RateLimitError`) instead of returning guesses. Bound query bytes,
page ranges, body sizes, and timeouts; one bounded retry on 429 honoring
`Retry-After`, then surface the limit. Sanitize account output to level, plan,
and quota fields. Return JSON-compatible values only; binary blobs, cookies,
tokens, and signed URLs never leave the browser.

## Tests

Cover the contract, not the network: validation rejects bad ids, hosts,
actions, and args; normalization maps representative fixtures to the exact
output shape; drift fixtures (missing total, malformed rows, login-wall
markers) throw the named error; secrets never appear in results. Run
`bun test` and `bunx tsc --noEmit` before reporting done.

## Stable describe contract

`api-maker adapters describe <id>` emits `{id, version, description, hosts,
capabilities, auth?, actions}` where each action carries `{description, risk,
browser, args, examples}` with function bodies excluded. Consumers read this
output to invoke the adapter, so keep descriptions, arg names, defaults, and
examples accurate; they are the interface.
