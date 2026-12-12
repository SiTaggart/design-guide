import type { SearchCall, SystemFilter, WorkerEnv } from "../../src/index/ai-search.ts";
import type { SearchChunk } from "../../src/config/types.ts";
import { PARKS_KEY } from "../../src/index/parks.ts";

function isStringFilter(filter: SystemFilter): filter is string {
  return typeof filter === "string";
}

function matchesSystemFilter(system: string | undefined, filter?: SystemFilter): boolean {
  if (filter === undefined) {
    return true;
  }

  const value = system ?? "";

  if (isStringFilter(filter)) {
    return value === filter;
  }

  if ("$nin" in filter) {
    return !filter.$nin.includes(value);
  }

  return filter.$in.includes(value);
}

export function parksKvGetThrows(
  kv: KVNamespace & { store: Map<string, string> },
  error: Error = new Error("kv timeout"),
): KVNamespace & { store: Map<string, string> } {
  const get = kv.get.bind(kv);
  // SAFETY: the JSON or row matches the asserted document.
  kv.get = (async (key: string) => {
    if (key === PARKS_KEY) {
      throw error;
    }

    return get(key);
  }) as KVNamespace["get"];

  return kv;
}

export function parksKvGetRaw(
  kv: KVNamespace & { store: Map<string, string> },
  raw: string | null,
): KVNamespace & { store: Map<string, string> } {
  const get = kv.get.bind(kv);
  // SAFETY: the JSON or row matches the asserted document.
  kv.get = (async (key: string) => {
    if (key === PARKS_KEY) {
      return raw;
    }

    return get(key);
  }) as KVNamespace["get"];

  return kv;
}

export function memoryKV(
  init: Record<string, string> = {},
): KVNamespace & { store: Map<string, string> } {
  const store = new Map(Object.entries(init));

  // SAFETY: the JSON or row matches the asserted document.
  return {
    delete: async (key: string) => {
      store.delete(key);
      // SAFETY: the JSON or row matches the asserted document.
    },
    get: (async (key: string) => store.get(key) ?? null) as KVNamespace["get"],
    getWithMetadata() {
      throw new Error("memory KV has no metadata");
      // SAFETY: the JSON or row matches the asserted document.
    },
    list: (async () => ({
      cacheStatus: null,
      keys: [...store.keys()].map((name) => ({ name })),
      list_complete: true,
    })) as KVNamespace["list"],
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    store,
  } as KVNamespace & { store: Map<string, string> };
}

export function envWithIndex(
  chunks: Array<SearchChunk>,
  ready = true,
  extra: Partial<WorkerEnv> = {},
) {
  const calls: Array<SearchCall> = [];

  return {
    calls,
    env: {
      AI_SEARCH: {
        get: () => ({
          items: {
            list: async () => ({ result: ready ? [{ status: "completed" }] : [] }),
          },
          search: async (input: SearchCall) => {
            calls.push(input);

            if (input.query.includes("no-such-passage")) {
              return { chunks: [] };
            }

            const limit = input.ai_search_options.retrieval.max_num_results;

            const matched = chunks.filter((chunk) =>
              matchesSystemFilter(
                chunk.item?.metadata?.system,
                input.ai_search_options.retrieval.filters?.system,
              ),
            );

            return { chunks: matched.slice(0, limit) };
          },
        }),
      },
      ...extra,
    },
  };
}
