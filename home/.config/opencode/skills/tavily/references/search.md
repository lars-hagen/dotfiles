# Tavily Search (`POST /search`)

Find pages and answer questions. Returns results ranked by relevance score, each with
title, URL, content snippet, and optionally raw page content or an AI answer.

```bash
curl -fsS -X POST https://api.tavily.com/search \
  -H "Authorization: Bearer $TAVILY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"query":"quantum computing breakthroughs","search_depth":"basic","max_results":10}' \
| jq -r '.results[] | "\(.score)\t\(.url)"'
```

Default to `search_depth:"basic"` and `max_results:10`. Prefer breadth over depth: fan out
2-4 basic queries in parallel (one intent each) before reaching for `advanced`. A 3-way basic
fan-out benched at ~2x the unique-domain coverage and ~1/3 the wall-clock latency of one
advanced query, for 1 extra credit. Reserve a single `advanced` query for when you need source
authority on one precise fact (there it returns a higher-quality top source for its 2 credits).
Read the per-result `.content` snippet; avoid `include_raw_content` (use `/extract` on a
specific URL when you actually need the full page).

## Body parameters

| Field                        | Type            | Default   | Notes                                                                 |
| ---------------------------- | --------------- | --------- | --------------------------------------------------------------------- |
| `query`                      | string          | required  | Keep under ~1500 chars. Think search query, not prompt.               |
| `search_depth`               | string          | `basic`   | `ultra-fast`, `fast`, `basic`, `advanced` (see table below).          |
| `chunks_per_source`          | int 1-3         | 3         | Snippets per source; `basic`, `fast` and `advanced` depth. `ultra-fast` returns one summary instead. |
| `max_results`                | int 1-20        | 10        | Number of results returned.                                           |
| `topic`                      | string          | `general` | `general`, `news`, `finance`. `news` adds `published_date` per result and is the pick for recent events. |
| `time_range`                 | string          | null      | `day`/`week`/`month`/`year` (or `d`/`w`/`m`/`y`). Relative window back from today. Use this or `start_date`/`end_date`, never both. |
| `start_date` / `end_date`    | string          | null      | `YYYY-MM-DD`, filters by publish/update date. Compute from the current date. |
| `include_answer`             | bool \| string  | false     | `true`/`basic` quick answer, `advanced` detailed. Adds `.answer`. Skip it if you will synthesize with your own model. |
| `include_raw_content`        | bool \| string  | false     | `true`/`markdown` or `text`. Folds extraction into the search.        |
| `include_images`             | bool            | false     | Adds top-level `images` + per-result `images`.                        |
| `include_image_descriptions` | bool            | false     | Needs `include_images`; adds AI descriptions.                         |
| `include_favicon`            | bool            | false     | Favicon URL per result.                                               |
| `include_domains`            | string[]        | []        | Whitelist, max 300 domains. Supports wildcards, e.g. `*.gov`, `linkedin.com/in`. |
| `include_domains_mode`       | string          | null      | `filter` (default, hard restrict) or `boost` (prefer listed domains but allow the rest of the web). Requires `include_domains`. |
| `exclude_domains`            | string[]        | []        | Blacklist, max 150 domains.                                           |
| `country`                    | string          | null      | Boost a country (lowercase name); `topic:general` only.              |
| `language`                   | string          | null      | Boost a language: ISO 639-1 code (`en`, `fr`) or name (`english`). Write the query in the same language. |
| `filter_by_language`         | bool            | false     | Strictly drop non-matching languages. Requires `language`. Can return few or zero results. |
| `safe_search`                | bool            | false     | Filter adult content. Not supported with `fast` or `ultra-fast`.      |
| `auto_parameters`            | bool            | false     | Tavily auto-tunes params from the query. May cost 2 credits.          |
| `exact_match`                | bool            | false     | Only results containing quoted phrase(s) in the query.                |
| `include_usage`              | bool            | false     | Adds `usage.credits` to the response.                                 |

## Search depth

| Depth        | Speed   | Relevance | Best for                          | Cost     |
| ------------ | ------- | --------- | --------------------------------- | -------- |
| `ultra-fast` | Fastest | Lower     | Real-time chat, autocomplete      | 1 credit |
| `fast`       | Fast    | Good      | Need chunks, latency matters      | 1 credit |
| `basic`      | Medium  | High      | General-purpose (default)         | 1 credit |
| `advanced`   | Slower  | Highest   | Precision, specific facts         | 2 credits |

## Examples

Recency rule: Tavily ranks by relevance, not date. There is no sort by
newest. When the query says recent, latest, current, news, or names a year,
always add a date filter and read `published_date` in the output.

```bash
# Recent news, relative window (copy-pasteable)
curl -fsS -X POST https://api.tavily.com/search \
  -H "Authorization: Bearer $TAVILY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"query":"AI regulation news","topic":"news","time_range":"week","max_results":10}' \
| jq -r '.results[] | "\(.published_date // "no-date") \(.score) \(.title)\n\(.url)\n"'

# Exact window, last 30 days back from today (compute dates, do not hardcode)
START=$(date -u -v-30d +%F); TODAY=$(date -u +%F)
curl -fsS -X POST https://api.tavily.com/search \
  -H "Authorization: Bearer $TAVILY_API_KEY" \
  -H "Content-Type: application/json" \
  -d "$(jq -nc --arg s "$START" --arg t "$TODAY" '{query:"vector database launch",topic:"news",start_date:$s,end_date:$t,max_results:10}')" \
| jq -r '.results[] | "\(.published_date // "no-date") \(.title)\n\(.url)\n"'
# topic:"general" omits published_date; use topic:"news" (or "finance") when you need to verify freshness.

# Domain-filtered (copy-pasteable)
curl -fsS -X POST https://api.tavily.com/search \
  -H "Authorization: Bearer $TAVILY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"query":"SEC filings Apple","include_domains":["sec.gov","reuters.com"],"max_results":10}' \
| jq -r '.results[] | "\(.score)\t\(.url)"'

# Boost trusted sources without excluding everything else
curl -fsS -X POST https://api.tavily.com/search \
  -H "Authorization: Bearer $TAVILY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"query":"quarterly earnings outlook","include_domains":["bloomberg.com","reuters.com"],"include_domains_mode":"boost","max_results":10}' \
| jq -r '.results[] | "\(.score)\t\(.url)"'

# Country-boosted general search
curl -fsS -X POST https://api.tavily.com/search \
  -H "Authorization: Bearer $TAVILY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"query":"election results","topic":"general","country":"denmark","max_results":10}' \
| jq -r '.results[] | "\(.score)\t\(.url)"'
```

Dynamic query without interpolation pitfalls:

```bash
Q="latest on $TOPIC"
jq -nc --arg q "$Q" '{query:$q,search_depth:"basic",max_results:10}' \
| curl -fsS -X POST https://api.tavily.com/search \
    -H "Authorization: Bearer $TAVILY_API_KEY" -H "Content-Type: application/json" -d @- \
| jq -r '.results[].url'
```

## Tips

- Fan out: break complex questions into sub-queries, one intent each, issued as parallel basic calls. This is the default, not single advanced.
- `score` measures relevance, not correctness. Post-filter for strict needs: `jq '.results[] | select(.score > 0.5)'`.
- Avoid `include_raw_content`; the `.content` snippet is usually enough, and `/extract` handles the rare full-page need on a known URL.
- Recency: `topic:"news"` + `time_range` for recent events; `start_date`/`end_date` for exact windows. Never send both. Always print `published_date` so you can verify freshness.
- `include_domains` to pin trusted sources; add `include_domains_mode:"boost"` when an empty result is worse than a non-listed source. `exclude_domains` to drop noise.
- Response also carries `response_time` and (with `include_usage`) `usage.credits`.

## Response shape

```jsonc
{
  "query": "...",
  "answer": "...",        // only with include_answer
  "results": [
    {
      "title": "...",
      "url": "...",
      "content": "...",
      "score": 0.81,
      "published_date": "Fri, 28 Aug 2026 00:00:00 GMT", // with topic:news or topic:finance; omitted on general
      "raw_content": null
    }
  ],
  "images": [],
  "response_time": 1.67
}
```
