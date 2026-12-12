import { INSTANCE_ID, RETRIEVAL_CANDIDATES } from "../config/instance.ts";
import type { SearchChunk, SearchParams, SearchResponse } from "../config/types.ts";
import { mapChunks } from "../serve/map-chunks.ts";
import { selectCitations } from "../serve/select-citations.ts";

export type SystemFilter =
  | string
  | { $nin: ReadonlyArray<string> }
  | { $in: ReadonlyArray<string> };

export type SearchCall = {
  ai_search_options: {
    query_rewrite: { enabled: false };
    reranking: { enabled: false };
    retrieval: {
      filters?: { system: SystemFilter };
      max_num_results: number;
      retrieval_type: "vector";
    };
  };
  query: string;
};

export type SearchInstance = {
  items: {
    list(options?: {
      page?: number;
      per_page?: number;
      status?: string;
    }): Promise<{ result: Array<{ status?: string }> }>;
  };
  search(input: SearchCall): Promise<{ chunks?: Array<SearchChunk> }>;
};

export type AiSearchNamespace = {
  get(id: string): SearchInstance;
};

export type WorkerEnv = {
  AI_SEARCH: AiSearchNamespace;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
  INDEX?: KVNamespace;
  INDEX_WEBHOOK_URL?: string;
  PAGE_QUEUE?: D1Database;
  STATUS_TOKEN?: string;
};

function retrievalFilters(
  params: SearchParams,
  excludeSystems?: ReadonlySet<string>,
): { system: SystemFilter } | undefined {
  if (params.system) {
    return { system: params.system };
  }

  if (excludeSystems?.size) {
    return { system: { $nin: [...excludeSystems] } };
  }

  return undefined;
}

export async function searchCitations(
  env: WorkerEnv,
  params: SearchParams,
  excludeSystems?: ReadonlySet<string>,
): Promise<SearchResponse> {
  const instance = env.AI_SEARCH.get(INSTANCE_ID);
  const filters = retrievalFilters(params, excludeSystems);

  const retrieval: SearchCall["ai_search_options"]["retrieval"] = {
    max_num_results: RETRIEVAL_CANDIDATES,
    retrieval_type: "vector",
  };

  if (filters) {
    retrieval.filters = filters;
  }

  const result = await instance.search({
    ai_search_options: {
      query_rewrite: { enabled: false },
      reranking: { enabled: false },
      retrieval,
    },
    query: params.query,
  });

  const chunks = await withoutStaleCopies(env.PAGE_QUEUE, result.chunks ?? []);

  return { results: selectCitations(mapChunks(chunks), params.k) };
}

async function withoutStaleCopies(
  db: D1Database | undefined,
  chunks: ReadonlyArray<SearchChunk>,
): Promise<Array<SearchChunk>> {
  if (!db || chunks.length === 0) {
    return [...chunks];
  }

  const urls: Array<string> = [];

  for (const chunk of chunks) {
    const url = chunk.item?.metadata?.source_url;

    if (url && !urls.includes(url)) {
      urls.push(url);
    }
  }

  if (urls.length === 0) {
    return [...chunks];
  }

  const listed = await db
    .prepare(
      `SELECT url, content_hash FROM page_copy WHERE url IN (${urls.map(() => "?").join(", ")})`,
    )
    .bind(...urls)
    .all<{ content_hash: string; url: string }>();

  const live = new Map(listed.results.map((row) => [row.url, row.content_hash]));

  if (live.size === 0) {
    return [...chunks];
  }

  const matched = new Set<string>();

  for (const chunk of chunks) {
    const url = chunk.item?.metadata?.source_url;

    if (!url) {
      continue;
    }

    const hash = live.get(url);

    if (hash && chunk.item?.metadata?.content_hash === hash) {
      matched.add(url);
    }
  }

  return chunks.filter((chunk) => {
    const url = chunk.item?.metadata?.source_url;

    if (!url || !live.has(url)) {
      return true;
    }

    const hash = live.get(url);

    if (!hash) {
      return false;
    }

    if (!matched.has(url)) {
      return true;
    }

    return chunk.item?.metadata?.content_hash === hash;
  });
}

export async function indexHasCompletedItems(env: WorkerEnv): Promise<boolean> {
  try {
    const listed = await env.AI_SEARCH.get(INSTANCE_ID).items.list({
      page: 1,
      per_page: 1,
      status: "completed",
    });

    return listed.result.length > 0;
  } catch {
    return false;
  }
}
