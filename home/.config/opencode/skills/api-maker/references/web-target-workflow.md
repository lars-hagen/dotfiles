# Website and API target workflow (v4)

Discover the real request contract with the browser first. Cheap document
evidence precedes crawling and scanning. Every stage writes durable evidence
that determines the next command. Substitute `api-maker` with
`bun "$SKILL_DIR/src/cli.ts"` when the binary is not linked.

```bash
SKILL_DIR="$HOME/.config/opencode/skills/api-maker"
```

## 1. Create or resume one durable run

```bash
RUN="$(api-maker run init --target https://target.example/app --print-run | jq -r .)"
api-maker run versions --run "$RUN" --require-all \
  curl httpx katana nuclei ffuf nmap subfinder
api-maker run select-origin --run "$RUN" --origin https://target.example/
```

Omit `--run` to create a timestamped run; pass an existing path to resume that
exact target URL and domain-scope boundary. `init` accepts `--minutes 1..15`
(default 15), `--root`, and `--scope-root-domain` for explicit whole-domain
scope. Fixed budgets: 400 requests total (200 primary, 200 worker), 400 per
exact origin, at most 5 origins. `run state` reads the full manifest, origin
ledger, and candidate ledger.

## 2. Discover the request and preserve the first document

```bash
api-maker auth target login --run "$RUN" --profile default --from brave
api-maker capture https://target.example/app --run "$RUN" --profile default
api-maker analyze-js ./app.js
```

Target auth is optional for public pages. It can import Chrome, Brave, or Edge.
Headed Chrome requires a real TTY and saves state after Enter; noninteractive
callers use `--from`. `capture` reserves from the
run budget, navigates under the selected exact-origin guard with service workers
blocked, and writes bounded capture plus browser-shutdown evidence inside the
run. The `0600` evidence artifact includes status, headers, redirects,
allowed/blocked requests, HTML (2M chars), scripts, links, forms, hydration keys,
and source maps. Stdout contains only a bounded sanitized summary. The
browser always closes and the reservation settles. Classify each contract:

- **Public:** an unauthenticated direct request matches browser replay.
- **Authenticated direct-replayable:** a direct request with only the stable
  credential plus required CSRF pair matches browser replay.
- **Browser-bound:** the equivalent direct request still fails while in-page
  replay succeeds (clearance, dynamic signing, browser identity, runtime).

Vary one variable at a time. A direct unauthenticated 401 proves
authentication, not browser dependence. Record credential and CSRF sources,
refresh behavior, cookie attributes, and `Origin`, `Referer`, `Sec-Fetch-*`
dependencies. CORS and preflight comparisons are for safe, idempotent, or
explicitly reversible requests only.

## 3. Build the origin ledger and calibrated baselines

```bash
api-maker run add-origin --run "$RUN" --origin https://cdn.example/ \
  --scope candidate --source redirect-chain --auth-mode unknown
api-maker run add-origin --run "$RUN" --origin https://cdn.example/ \
  --scope allowed --source expansion-rule-1
api-maker run select-origin --run "$RUN" --origin https://cdn.example/
api-maker run available --run "$RUN" --actor primary \
  --origin https://cdn.example/
```

Record observed redirects, sibling hosts, and explicit ports as `candidate`
with source, relation, and evidence. Only an explicit supplied expansion rule
promotes one to `allowed`; origins normalize to `scheme://host:port` and
selection of a non-allowed origin fails. Capture a known-good and a random
nonexistent-path response per origin or route prefix (status, final URL,
redirect chain, content type, length, digest or JSON-key shape, title,
latency). Distinguish soft-404, wildcard, login, and challenge responses
before accepting a route. Test at most 8 stack-relevant metadata paths
(OpenAPI, robots, sitemap, manifests, published schemas) via `run check-list`
plus one bounded request per validated URL.

## 4. Reserve, execute, settle

Every active command runs through a reservation. Unknown actual counts charge
the full reservation; timeouts past the run deadline are rejected.

```bash
api-maker run reserve --run "$RUN" --actor primary \
  --origin https://target.example/ --requests 2 --command fingerprint \
  --artifact "$RUN/httpx.jsonl"
api-maker run execute --run "$RUN" --name httpx-fingerprint \
  --actor primary --origin https://target.example/ --requests 2 \
  --timeout-seconds 30 --artifact "$RUN/httpx.jsonl" -- \
  httpx -silent -u https://target.example/ -nfs -timeout 10 -retries 0 \
  -rate-limit 2 -threads 2 -sc -cl -ct -location -hash sha256 -rt -title \
  -server -td -ip -cname -cdn -tls-grab -j -o "$RUN/httpx.jsonl"
api-maker run settle --run "$RUN" --reservation "$RESERVATION_ID" \
  --exit-status 0 --actual 2 --checkpoint-stage fingerprint
```

Managed executables are `curl`, `ffuf`, `httpx`, `katana`, `nmap`, `nuclei`,
and `subfinder`. Passive provider and archive traffic uses `run execute
--external` (deadline-bound, uncharged; limited to passive Subfinder and
approved archive `curl`). Exit `124` marks a managed timeout: keep partial
files and narrow the input instead of rerunning unchanged. `127` marks spawn
failure. Settle orphaned reservations conservatively at full charge with exit
124 before continuing.

## 5. Map a public surface

Use this branch only for the selected public contract or origin. Public,
authenticated, and browser-bound contracts can coexist on one host.

```bash
api-maker run validate-urls --run "$RUN" --origin https://target.example/ \
  --input urls.unchecked.txt --output urls.txt --max 80
api-maker run check-list --path route-candidates.txt --max 25
```

Order: `httpx` fingerprint, then bounded same-authority `katana` crawl, then
validated metadata checks. `nmap` covers one explicitly observed host and port
only, never broad discovery. `subfinder` runs only when `scope-root-domain`
was explicitly supplied, stays passive, and its output enters the ledger as
candidates before any active probe. Never feed crawler, archive, or bundle
output directly into a scanner; validate first.

## 6. Capture streaming transports when observed

- **GraphQL/RPC:** save endpoint, operation name, variables, persisted-query
  hash, batching, and errors. Replay the observed operation; at most one
  introspection request when confirmed and budget remains.
- **WebSocket/SSE:** save upgrade URL, origin, auth source, subprotocol, and at
  most 20 frames or events (30 seconds) around one natural action. The guard
  blocks sockets and event streams by default; streaming needs its dedicated
  bounded capture, and the handshake counts as target traffic.

## 7. Focused technology and sink checks

Assign fingerprint confidence: high for a served schema, manifest, version
endpoint, or corroborated banner; medium for multiple consistent
headers/assets; low for title or heuristic inference. Select at most 20 exact
template IDs from medium/high-confidence evidence into a reviewed
`nuclei-template-ids.txt` (one ID per line, no tags as executable plans),
preflight with `run check-list --kind nuclei-id`, and cap at 120 requests
scaled to the remaining primary budget. Treat hits as leads until the matched
exchange or callback proves the behavior; preserve template version,
`template-id`, `matched-at`, and the raw exchange, then reproduce once.
`ffuf` follows only after traffic, crawl output, or bundle analysis reveals a
naming family: at most 25 attributable entries against the observed prefix,
compared with calibrated baselines; continue only on a stable differential.

## 8. Analyze JavaScript only when traffic leaves a gap

```bash
api-maker analyze-js ./app.js
```

Use bundle analysis when live traffic shows hidden route construction,
signatures, encrypted bodies, persisted GraphQL hashes, or custom decoders.
`analyze-js` is pure and local: one file up to 5MB, returning endpoint
candidates, API paths, routes, source maps, auth/header/storage/transport
hints, and minified-versus-readable signals. Replay every candidate against
the live target before treating it as a contract. One-time tokens and dead
bundle strings are not contracts.

## 9. Passive history and adjacent versions after a plateau

After live extraction and crawling stop producing candidates, query one passive
archive source via `run execute --external`, keep at most 200 in-scope URLs,
cluster offline by route shape and version, and live-validate at most 20
high-confidence candidates through `run validate-urls`. Test at most two
adjacent or explicitly referenced API versions with the same method. Never
enumerate arbitrary ranges.

## 10. Lease one detailed background review

```bash
api-maker run handoff --run "$RUN" --candidate-id candidate-1 \
  --origin https://target.example/ --requested 200 \
  --scope-basis observed-form --auth-mode authenticated \
  --baseline "$RUN/baselines/known-good.body" \
  --request-contract "$RUN/contract.json" \
  --discovery-evidence "$RUN/evidence/note.json" \
  --allowed-method GET --expected-evidence raw-exchange \
  --expected-evidence coverage-matrix --stop-condition budget-or-deadline
api-maker run finish-candidate --run "$RUN" --candidate-id candidate-1
```

At most one leased candidate at a time. The worker gets a unique session and
profile plus a read-only auth snapshot; only the primary refreshes canonical
state and never probes the leased origin concurrently. Worker commands use
`--actor worker --candidate-id`. The result matrix marks every area `checked`,
`finding`, `not-applicable`, or `blocked`; `confirmed` requires independent
durable evidence. The primary validates and owns the queue transition.

## 11. Validate, merge, and stop

Require two stable repetitions against saved controls, or a correlated
callback, before promoting a finding. Stop when budgets exhaust, every
high-confidence candidate is disposed, two consecutive stages yield nothing
new, a second explicit 429 follows honored `Retry-After` and halved rate, or
5xx exceeds 10 percent of the last 20 responses after reducing concurrency.

```bash
api-maker run checkpoint --run "$RUN" --stage review --status completed
api-maker run finish-browser --run "$RUN" --session "$SESSION" \
  --reason pages-closed --evidence "$RUN/browser/shutdown-evidence.json"
api-maker run finalize --run "$RUN" --status completed --reason all-disposed
```

Shutdown evidence must be run-contained JSON with the matching session,
`contextClosed: true`, and `remainingPages: 0`. Use `--status stopped` or
`failed` for the actual outcome. Finalization rejects unsettled commands, so
settle orphans and close passive external records first. On resume, inspect
`manifest.json`, `commands.jsonl`, and `checkpoints.jsonl`, then continue the
recorded stage without repeating a charged command.
