# Architecture

Cited retrieval over indexed design-system docs. The worker returns stored passages. It does not write them.

## Seed to queue to index

```mermaid
flowchart LR
  cron["Worker cron"] --> seed["Seed or weekly refresh"]
  seed --> queue["D1 queue\noldest URL first"]
  queue --> worker["Fetch, hash, upsert"]
  worker --> items["AI Search"]
  worker --> queue
```

Seed ids: `paste`, `primer`, `uswds`, `govuk`, `nhs`, `antd`, `gitlab-pajamas`, `patternfly`, `cloudscape`, `vanilla`, `siemens-ix`, `backpack`, `garden`, `ouds-web`. One `startUrl` each.

The cron reads `queue` (`url`, `system_id`, `enqueued_at`, `op`). `url` is unique. Seeding a system appends its root as a page fetch and its robots and sitemap URLs as sitemap rows. It does not fetch them. A weekly refresh runs when `system_mark.last_discovered` is at least 7 days old. It appends those sitemap rows, every known page URL, and every done `page_work` URL for that system, in one insert. It does not fetch those pages, and a URL missing from the sitemap is not deleted. A gone page is removed because that weekly refresh enqueues those URLs and the consumer deletes the stored page on 404 or 410. The worker then takes the oldest rows, up to the existing drain batch, and stops at the tick deadline. A sitemap row is fetched once, and its child sitemaps and page URLs are appended to the back, so a sitemap that spans ticks continues from the queue. An unchanged hash removes the row only after any older copy of that page is gone, and it does not upload. A new or changed page is uploaded, which chunks and embeds it, and the row stays until those older copies are deleted. A failed fetch or a failed delete updates `enqueued_at`, `error`, and `attempts` so the row sits at the back. The attempt that reaches the same max as `page_work` removes a fetch or delete row. A sitemap row finishes through the same seen-row cleanup as a completed sitemap. While a page is fetched, links that are not already stored or queued are appended with the same insert.

Depth and age are visible on `/v1/index-status` and the status page.

`page_work` remains. `ReindexWorkflow` is gone. Migration `0027_drop_discover.sql` drops `discover_run`, `discover_resume`, `discover_url`, `discover_frontier`, `discover_indexable`, `discover_attempt`, `cap_defer`, `recovery_attempt`, and `seed_refresh`. The cron does not read those tables. A tick copies pending and claimed `page_work` onto `queue` when that URL is not already there, and writes `last_crawled` back when the URL is fetched. `last_indexed` moves only when the page is uploaded. A non-200 or a thrown fetch writes `page_work.error`, increments `attempts`, and sets `failed` once `attempts` reaches the existing max. A success sets `attempts` back to 0.

`GET /v1/index-status` returns the last-run JSON plus queue depths (`pending`, `claimed`, `failed`, `done`) and per-system `lastCrawled`, `lastIndexed`, and `lastDiscovered`. `discover` is `null`. `GET /status` renders the rollup and per-seed rows from that same read. Unparked ids and the crawl/render/index error lists stay on the JSON document. Both routes require the Worker secret `STATUS_TOKEN` via `Authorization: Bearer` or `?token=`. A missing or wrong token is `401`. Set it with `bunx wrangler secret put STATUS_TOKEN` and do not commit the value. `/health`, `/v1/search`, and `/mcp` stay public. The HTML page is server-rendered markup and CSS, with no client script. A browser refresh is a new GET. It has no queue, reindex, or park controls. `bun run reindex` stays debug-only.

## Query to citation JSON

```mermaid
flowchart LR
  q["POST /v1/search or POST /mcp\nquery, k?, system?"] --> worker["Worker\nsearch() only"]
  items["AI Search Items"] --> worker
  worker --> filter["vector score >= 0.6\none hit per page"]
  filter --> json["results\npassage, source, url, system, score"]
```

`query` required. `k` is optional, max 50. Omit it to return every passage at or above 0.6, up to 50. A set `k` only shortens that list. `system` optional, a seed id. `POST /mcp` is Streamable HTTP MCP on the same worker. `@modelcontextprotocol/server` `createMcpHandler` owns the JSON-RPC envelope. `tools/call` for `search_design_guidance` uses the same parse and `searchCitations` path as `/v1/search`. It does not loop back over HTTP. Install steps for Cursor, Claude Code, and Codex live in the [root README](../README.md).

```json
{
  "results": [
    { "passage": "…", "source": "Primer", "url": "https://…", "system": "primer", "score": 0.72 }
  ]
}
```

`passage` is the chunk text, verbatim. `url` is the page https URL. `source` is the label. `system` is the seed id. `score` is the AI Search vector similarity score (`scoring_details.vector_score`). The 0.6 floor uses that same score. The worker asks AI Search for the top 50 chunks by vector similarity (`retrieval_type: "vector"`) and sends `reranking: { enabled: false }`. It drops `llms.txt` index files, keeps the highest-scoring chunk of each page, and sorts by similarity, highest first. A page under 0.6 is never returned. The calling agent decides relevance.

No matches after the filter: `{ "results": [] }`. Missing query: `400` `{ "error": "query_required" }`.

The query path calls `search()` only. No rewrite. No chat completions.

The golden query is `accessible combobox or listbox keyboard and focus guidance`. A pass is HTTP 200 with at least two distinct `system` values. Each hit has `passage`, `source`, `url`, and `score` of 0.6 or greater. A human spot-check confirms the passages are about combobox or listbox keyboard and focus accessibility.

`GET /health` is `200` when the index is ready. `GET /v1/index-status` is last-run health plus the live page queue: depths, per-system `lastCrawled` / `lastIndexed` / `lastDiscovered`, parks, unparked ids, and crawl/render/index errors. `discover` is null. `GET /status` is the HTML view of that read. `GET /v1/fill-health` returns `{ "fill": "ok" | "alarm", "alarms", "checkedAt" }`. A healthy body includes `"fill":"ok"`. An alarm stays HTTP 200 and omits that substring. `fleet_freeze` is nothing pending or claimed, and a seed that is Empty or seed-drift eligible. Parked seeds and Live seeds do not count, including a Live seed whose KV hash has drifted. `stuck:<systemId>` is that seed's `failed > 0` with nothing pending or claimed. `pending_no_claims:<systemId>` is a Filling seed with pending pages, no claim, and no done pages while another seed has a claim. `hard_fail` is global state `fail`, a stored run error, or a non-Parked seed whose current result still has an error and an idle queue. `crawl_stalled` is pending pages whose newest `lastCrawled` is older than 30 minutes, plus `crawl_stalled:<systemId>` for each mid-fill seed. The route uses the same `STATUS_TOKEN` gate and does not write the queue.
