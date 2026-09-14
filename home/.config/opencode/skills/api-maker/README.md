# API Maker v4

Guarded Bun/TypeScript toolkit for bounded authenticated web exploration and
reusable provider adapters. Browser-bound auth first, exact-origin guards,
request and deadline budgets, durable evidence, deterministic JSON output.

## Install

```bash
bun install
bun test && bunx tsc --noEmit
bun link
```

`bun link` exposes the `api-maker` binary. Without it, substitute
`bun "$SKILL_DIR/src/cli.ts"` with
`SKILL_DIR="$HOME/.config/opencode/skills/api-maker"`.

## Use

```bash
api-maker adapters list
api-maker adapters describe shodan-web
api-maker auth login shodan-web --profile default --from brave
api-maker adapter shodan-web search --query 'product:nginx' --profile default
RUN="$(api-maker run init --target https://target.example/app --print-run | jq -r .)"
api-maker run select-origin --run "$RUN" --origin https://target.example/
api-maker auth target login --run "$RUN" --profile default --from brave
api-maker capture https://target.example/app --run "$RUN" --profile default
api-maker analyze-js ./bundle.js
api-maker run finalize --run "$RUN" --status completed --reason done
```

Every command supports `--help`. `SKILL.md` lists the mandatory safety rules
and canonical workflows; `references/web-target-workflow.md` details the run
lifecycle; `references/adapter-authoring.md` covers new adapters.

## Safety summary

Browser-bound auth first; storage state `0600`, profile dirs `0700`, umask
`077`. Exact-origin guards install before any navigation; service workers are
blocked. Runs cap at 400 requests (200 primary, 200 worker), 5 origins, 15
minutes. `write`/`destructive` actions need `--approve` plus user confirmation.
Schema drift fails closed. No raw secrets in output.

## Layout

- `src/cli.ts`: command surface (`adapters`, `auth`, `adapter`, `run`,
  `wave`, `rank`, `capture`, `analyze-js`).
- `src/adapters/`: six built-ins (`censys-platform`, `fofa-web`, `shodan-web`,
  `netlas-web`, `leakix-web`, `replit-web`) plus `define.ts`/`registry.ts`.
- `src/browser/`: auth import, runtime, exact-origin guard, capture.
- `src/core/`: run state, scope, budgets, managed processes, errors.
- `src/waves/`: resumable FOFA/Shodan coordinators and result ranking.
- `src/tools/`: bounded JavaScript bundle analysis.
- `tests/`: contract tests (`bun test`).
