import type { SearchResponse } from "../config/types.ts";
import { SYSTEM_IDS, type SystemId } from "../config/types.ts";
import type { WorkerEnv } from "../index/ai-search.ts";
import { searchCitations } from "../index/ai-search.ts";
import { liveSet } from "../index/retrieval-hold.ts";
import { parseSearchRequest, type ParseResult } from "./parse.ts";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

export type SearchOutcome =
  | { kind: "query_required" }
  | { kind: "query_too_long" }
  | { kind: "empty" }
  | { body: SearchResponse; kind: "ok" }
  | { kind: "index_not_ready" };

export function parkedFromLive(live: ReadonlySet<SystemId>): Set<string> {
  return new Set(SYSTEM_IDS.filter((id) => !live.has(id)));
}

export async function resolveSearch(
  env: WorkerEnv,
  parsed: ParseResult,
  parked?: ReadonlySet<string>,
): Promise<SearchOutcome> {
  if (
    parsed.kind === "query_required" ||
    parsed.kind === "query_too_long" ||
    parsed.kind === "empty"
  ) {
    return parsed;
  }

  try {
    const requested = parsed.params.k;
    const body = await searchCitations(env, parsed.params, parked);

    if (!parked?.size) {
      return { body, kind: "ok" };
    }

    return {
      body: {
        results: body.results.filter((hit) => !parked.has(hit.system)).slice(0, requested),
      },
      kind: "ok",
    };
  } catch {
    return { kind: "index_not_ready" };
  }
}

function searchHttpResponse(outcome: SearchOutcome): Response {
  if (outcome.kind === "query_required" || outcome.kind === "query_too_long") {
    return new Response(JSON.stringify({ error: outcome.kind }), {
      headers: JSON_HEADERS,
      status: 400,
    });
  }

  if (outcome.kind === "empty") {
    return new Response(JSON.stringify({ results: [] }), {
      headers: JSON_HEADERS,
      status: 200,
    });
  }

  if (outcome.kind === "ok") {
    return new Response(JSON.stringify(outcome.body), {
      headers: JSON_HEADERS,
      status: 200,
    });
  }

  return new Response(JSON.stringify({ error: "index_not_ready" }), {
    headers: JSON_HEADERS,
    status: 503,
  });
}

export async function handleSearch(request: Request, env: WorkerEnv, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response(JSON.stringify({ error: "method_not_allowed" }), {
      headers: JSON_HEADERS,
      status: 405,
    });
  }

  const live = await liveSet(env);

  if (!live) {
    return searchHttpResponse({ kind: "index_not_ready" });
  }

  return searchHttpResponse(
    await resolveSearch(env, await parseSearchRequest(request, url, live), parkedFromLive(live)),
  );
}
