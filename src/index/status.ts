import type { SystemId } from "../config/types.ts";
import type { WorkerEnv } from "./ai-search.ts";
import { isCrawlCapError } from "./crawl-cap.ts";
import { D1PageQueue, emptyDepths, type QueueDepths, type SystemFreshness } from "./page-queue.ts";
import { readParks, type Parks } from "./parks.ts";
import type { SystemReindexResult } from "./reindex.ts";
import { SEED_HASH } from "./seed-hash.ts";

export const STATUS_KEY = "status";

export const LAST_INDEXED_HASH_KEY = "lastIndexedHash";

export type IndexTrigger = "deploy-drift" | "recrawl" | "recovery";

export type IndexRunState = "running" | "ok" | "fail";

export type IndexErrorChannel = "crawl" | "render" | "index";

export type IndexErrorEntry = {
  message: string;
  system?: SystemId;
};

export type IndexStatusCounts = {
  errors: number;
  indexed: number;
  parked: number;
  systems: number;
};

export type IndexDiscoverStatus = {
  jobId: string;
  kind: "seed" | "reindex";
  startedAt: string;
  systemId: SystemId;
  trigger: IndexTrigger;
};

export type IndexStatusDocument = {
  counts: IndexStatusCounts;
  discover: IndexDiscoverStatus | null;
  errors: Record<IndexErrorChannel, Array<IndexErrorEntry>>;
  finishedAt?: string | null;
  freshness: Array<SystemFreshness>;
  lastIndexedHash: string | null;
  parks: Parks;
  queue: QueueDepths;
  runError?: string;
  seedHash: string;
  startedAt?: string;
  state?: IndexRunState;
  systems: Array<SystemReindexResult>;
  trigger?: IndexTrigger;
  unbound: boolean;
  unparked: Array<SystemId>;
  workflowId: string | null;
};

const EMPTY_ERRORS: Record<IndexErrorChannel, Array<IndexErrorEntry>> = {
  crawl: [],
  index: [],
  render: [],
};

export function classifyMessage(error: string): IndexErrorChannel {
  const lowered = error.toLowerCase();

  if (lowered.includes("item ") || lowered.includes("upload") || lowered.includes("instance ")) {
    return "index";
  }

  if (lowered.includes("render")) {
    return "render";
  }

  return "crawl";
}

export function classifyError(result: SystemReindexResult): IndexErrorChannel | null {
  if (result.parked || !result.error || isCrawlCapError(result.error)) {
    return null;
  }

  return classifyMessage(result.error);
}

export function errorsFromResults(
  results: ReadonlyArray<SystemReindexResult>,
  runError?: string,
): Record<IndexErrorChannel, Array<IndexErrorEntry>> {
  const errors: Record<IndexErrorChannel, Array<IndexErrorEntry>> = {
    crawl: [],
    index: [],
    render: [],
  };

  for (const result of results) {
    const channel = classifyError(result);

    if (channel) {
      errors[channel].push({ message: result.error ?? "error", system: result.system });
    }
  }

  if (runError) {
    errors[classifyMessage(runError)].push({ message: runError });
  }

  return errors;
}

export function countsFrom(
  results: ReadonlyArray<SystemReindexResult>,
  parks: Parks,
  runError?: string,
): IndexStatusCounts {
  const errorCount = Object.values(errorsFromResults(results, runError)).reduce(
    (sum, entries) => sum + entries.length,
    0,
  );

  return {
    errors: errorCount,
    indexed: results.reduce((sum, result) => sum + result.indexed, 0),
    parked: Object.keys(parks).length,
    systems: results.length,
  };
}

export function emptyStatus(
  unbound: boolean,
  lastIndexedHash: string | null = null,
): IndexStatusDocument {
  return {
    counts: { errors: 0, indexed: 0, parked: 0, systems: 0 },
    discover: null,
    errors: { ...EMPTY_ERRORS, crawl: [], index: [], render: [] },
    freshness: [],
    lastIndexedHash,
    parks: {},
    queue: emptyDepths(),
    seedHash: SEED_HASH,
    systems: [],
    unbound,
    unparked: [],
    workflowId: null,
  };
}

export async function readLastIndexedHash(env: WorkerEnv): Promise<string | null> {
  if (!env.INDEX) {
    return null;
  }

  return env.INDEX.get(LAST_INDEXED_HASH_KEY);
}

export async function readStoredStatus(env: WorkerEnv): Promise<IndexStatusDocument> {
  if (!env.INDEX) {
    return emptyStatus(true);
  }

  const lastIndexedHash = await readLastIndexedHash(env);
  const parksRead = await readParks(env);

  try {
    const raw = await env.INDEX.get(STATUS_KEY);

    if (!raw) {
      const parks = parksRead.kind === "ok" ? parksRead.parks : {};

      return { ...emptyStatus(false, lastIndexedHash), counts: countsFrom([], parks), parks };
    }

    // SAFETY: status JSON is written by writeStatus. Older rows may omit fields.
    const parsed = JSON.parse(raw) as Partial<IndexStatusDocument>;
    const systems = parsed.systems ?? [];
    const runError = parsed.runError;
    const parks = parksRead.kind === "ok" ? parksRead.parks : (parsed.parks ?? {});

    return {
      ...emptyStatus(false, lastIndexedHash),
      ...parsed,
      counts: countsFrom(systems, parks, runError),
      discover: null,
      errors: errorsFromResults(systems, runError),
      lastIndexedHash,
      parks,
      runError,
      systems,
      unbound: false,
      unparked: parsed.unparked ?? [],
    };
  } catch {
    const parks = parksRead.kind === "ok" ? parksRead.parks : {};

    return { ...emptyStatus(false, lastIndexedHash), counts: countsFrom([], parks), parks };
  }
}

export async function readStatus(env: WorkerEnv): Promise<IndexStatusDocument> {
  const stored = await readStoredStatus(env);

  if (!env.PAGE_QUEUE || stored.unbound) {
    return stored;
  }

  try {
    const queue = new D1PageQueue(env.PAGE_QUEUE);
    const [depths, freshness] = await Promise.all([queue.depths(), queue.freshness()]);

    return { ...stored, discover: null, freshness, queue: depths };
  } catch {
    return stored;
  }
}

export async function writeStatus(env: WorkerEnv, document: IndexStatusDocument): Promise<void> {
  if (!env.INDEX) {
    return;
  }

  await env.INDEX.put(STATUS_KEY, JSON.stringify(document));
}
