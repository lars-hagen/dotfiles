---
name: parallel-search
description: "Search the web and fetch page markdown via the Parallel Search MCP endpoint using raw curl (no MCP client, no SDK). Load when the user wants current information, recent news, docs lookups, fact checking, or clean markdown from known URLs: phrases like \"search for\", \"look up\", \"what's the latest on\", \"fetch this page\". Replays opencode's Parallel-backend websearch call directly over HTTP. Free anonymous tier, no key required. Tools: web_search, web_fetch."
allowed-tools: Bash(curl:*) Bash(jq:*)
---

# Parallel Search (raw curl)

One of opencode's built-in `websearch` backends (Parallel; opencode splits traffic with Exa) is one JSON-RPC `tools/call` to
`https://search.parallel.ai/mcp` (tool `web_search`). Replay it with plain `curl`: no MCP client, no SDK, no
handshake. Force single-object JSON with `Accept: application/json` and
`jq` parses everything; no SSE handling needed.

## Auth

The anonymous tier is free, no key required. For higher limits, send a
Parallel key as a Bearer token. Never paste the key into commands or
committed files; reference the env var.

```bash
[ -n "${PARALLEL_API_KEY:-}" ] && echo "key set (paid limits)" || echo "anonymous tier"
```

Build the optional header so empty vars stay safe in bash and zsh:

```bash
auth=(); [ -n "${PARALLEL_API_KEY:-}" ] && auth=(-H "Authorization: Bearer $PARALLEL_API_KEY")
```

## Mental model

Each `web_search` takes two inputs with different jobs:

- `objective`: one focused research brief. What to find, preferred sources,
  freshness needs. Write it like briefing a subagent, not keywords.
- `search_queries`: 2-4 concise keyword queries, 3-6 words each, varied
  angles. At least one is required; batch angles into one call instead of
  chaining calls.

There are no date or domain parameters by design. Put constraints in text:
`site:example.com`, the current year (2026) for recent topics, `past week`.
One call returns roughly 25k chars of excerpts; read those before fetching
full pages.

`session_id`: generate one stable random 32+ char string per task and reuse
it across every call (free-tier rate limiting and log correlation).
`model_name` is analytics only; omit it.

## Quick start: web_search

```bash
SID=$(openssl rand -hex 16)  # once per task, reuse for every call
auth=(); [ -n "${PARALLEL_API_KEY:-}" ] && auth=(-H "Authorization: Bearer $PARALLEL_API_KEY")
curl -fsS --max-time 25 -X POST https://search.parallel.ai/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json" \
  ${auth[@]+"${auth[@]}"} \
  -d "$(jq -nc --arg sid "$SID" '{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"web_search",arguments:{objective:"Latest Bun runtime release notes 2026, focus on breaking changes",search_queries:["Bun release notes","Bun changelog breaking changes"],session_id:$sid}}}')" \
| jq -r '.result.content[0].text | fromjson | .results[] | "## \(.title)  [\(.publish_date // "no-date")]\n\(.url)\n\(.excerpts // [] | join("\n"))\n"'
```

## Quick start: web_fetch

Known URLs only (max 20 per call). Excerpts by default; pass
`full_content:true` only when the whole page is truly needed, since it can
return tens of thousands of tokens. When fetching `web_search` hits, pass
back the same `objective` and `search_queries` to focus the excerpts.

```bash
# uses $SID and $auth from the web_search snippet above; rerun those two lines in a fresh shell
curl -fsS --max-time 25 -X POST https://search.parallel.ai/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json" \
  ${auth[@]+"${auth[@]}"} \
  -d "$(jq -nc --arg sid "$SID" '{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"web_fetch",arguments:{urls:["https://example.com/article"],objective:"breaking changes",search_queries:["Bun breaking changes"],session_id:$sid}}}')" \
| jq -r '.result.content[0].text | fromjson | .results[] | "\n# \(.title)  [\(.publish_date // "no-date")]\n\(.url)\n\(.excerpts // [] | join("\n"))"'
```

## jq recipes

```bash
# fail fast on tool errors (isError true means the call failed, not empty results)
... | jq -e '.error == null and ((.result.isError // false) | not)'
# URLs only
... | jq -r '.result.content[0].text | fromjson | .results[].url'
# search_id for support or log correlation
... | jq -r '.result.content[0].text | fromjson | .search_id'
# failed fetches
... | jq -r '.result.content[0].text | fromjson | .errors[]?'
# usage metadata and cost
... | jq '.result._meta'
```

## Authenticated overrides (optional)

With a Bearer key, pin Search API settings for every `web_search` on the
connection via URL query params, e.g.
`https://search.parallel.ai/mcp?mode=fast&advanced_settings.max_results=5`,
or an `x-parallel-search-config` header carrying the same JSON shape.
Anonymous requests ignore these. `objective` and `search_queries` stay
per-call inputs and cannot be pinned.

## Errors and cost

- Always build the JSON body with `jq -n` (`--arg` for variables) instead of
  string interpolation, so quotes and URLs survive the shell.
- `result.isError:true`: tool call failed (e.g. missing required args); HTTP status stays 200 and the text carries the reason.
- HTTP `400`: invalid connection override settings or malformed request.
- HTTP `401`: invalid or expired API key.
- HTTP `402`: insufficient credits on a paid key.
- HTTP `429`: rate limited; back off and retry.
- Anonymous tier is free with lower limits; paid usage is metered per call
  (see `result._meta`). Opencode itself allows 25 seconds per call; match it
  with `--max-time 25`.
