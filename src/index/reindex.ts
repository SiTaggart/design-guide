import { createHash } from "node:crypto";
import { INSTANCE_ID, MAX_ITEM_BYTES } from "../config/instance.ts";
import { SEEDS, seedById } from "../config/seed.ts";
import { isSystemId, type CrawlCounts, type Seed, type SystemId } from "../config/types.ts";
import {
  crawlSeed,
  crawlStoppedEarly,
  reachedRunawayCeiling,
  type CrawlAuth,
  type CrawlOutcome,
  type CrawlRecord,
} from "../crawl/browser-run.ts";
import { admittedUrl, isLlmsIndexFile } from "../crawl/links.ts";
import {
  deleteItem,
  ensureInstance,
  listItems,
  uploadItem,
  type ItemRequestOptions,
  type ItemsAuth,
} from "./items-rest.ts";

export type ReindexPorts = {
  crawlSeed: typeof crawlSeed;
  deleteItem: typeof deleteItem;
  ensureInstance: typeof ensureInstance;
  listItems: typeof listItems;
  uploadItem: typeof uploadItem;
};

const defaultPorts: ReindexPorts = {
  crawlSeed,
  deleteItem,
  ensureInstance,
  listItems,
  uploadItem,
};

export type ReindexAuth = CrawlAuth & { instanceId?: string };

export type SystemReindexResult = {
  crawl: CrawlCounts;
  deleted?: number;
  error?: string;
  held?: boolean;
  hitLimit: boolean;
  incomplete?: boolean;
  indexed: number;
  keptPrevious: boolean;
  parked?: boolean;
  startUrl: string;
  system: SystemId;
  usable?: number;
};

const EMPTY_COUNTS: CrawlCounts = { disallowed: 0, errored: 0, finished: 0, skipped: 0, total: 0 };

function itemKey(system: SystemId, generation: string, pageUrl: string): string {
  const digest = createHash("sha256").update(pageUrl).digest("hex").slice(0, 16);

  return `${system}/${generation}/${digest}.md`;
}

function generationId(now = new Date()): string {
  return now
    .toISOString()
    .replaceAll(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")
    .toLowerCase();
}

export function swapGeneration(system: SystemId, durableId?: string, now = new Date()): string {
  if (!durableId) {
    return generationId(now);
  }

  return createHash("sha256").update(`${durableId}\0${system}`).digest("hex").slice(0, 16);
}

function isSystemGenerationKey(key: string, system: SystemId, generation: string): boolean {
  return key.startsWith(`${system}/${generation}/`);
}

export function fitsItem(record: CrawlRecord, seed: Seed): boolean {
  if (isLlmsIndexFile(record.url)) {
    return false;
  }

  const markdown = record.markdown ?? "";

  if (!markdown.trim() || new TextEncoder().encode(markdown).byteLength > MAX_ITEM_BYTES) {
    return false;
  }

  const suffixes = seed.indexUrlSuffixes;

  if (!suffixes?.length) {
    return true;
  }

  const path = record.url.split("?")[0] ?? "";

  return suffixes.some((suffix) => path.endsWith(suffix));
}

function isError(value: unknown): value is Error {
  return (
    typeof value === "object" &&
    value !== null &&
    "message" in value &&
    typeof value.message === "string"
  );
}

function errorMessage(cause: unknown): string {
  return isError(cause) ? cause.message : String(cause);
}

async function deleteItems(
  auth: ItemsAuth,
  shouldDelete: (key: string) => boolean,
  options?: ItemRequestOptions,
  ports: ReindexPorts = defaultPorts,
): Promise<number> {
  let deleted = 0;

  for (const item of await ports.listItems(auth, options)) {
    if (shouldDelete(item.key)) {
      await ports.deleteItem(auth, item.id, options);
      deleted += 1;
    }
  }

  return deleted;
}

const CLEANUP_PASSES = 3;

async function deleteMatching(
  auth: ItemsAuth,
  shouldDelete: (key: string) => boolean,
  options?: ItemRequestOptions,
  ports: ReindexPorts = defaultPorts,
): Promise<void> {
  let lastError: unknown;

  for (let pass = 0; pass < CLEANUP_PASSES; pass += 1) {
    const pending = (await ports.listItems(auth, options)).filter((item) => shouldDelete(item.key));

    if (pending.length === 0) {
      return;
    }

    lastError = undefined;

    for (const item of pending) {
      try {
        await ports.deleteItem(auth, item.id, options);
      } catch (error) {
        lastError = error;
      }
    }
  }

  const left = (await ports.listItems(auth, options)).some((item) => shouldDelete(item.key));

  if (!left) {
    return;
  }

  throw isError(lastError) ? lastError : new Error("generation cleanup left items");
}

export function isDroppedSystemKey(key: string): boolean {
  const prefix = key.split("/")[0] ?? "";

  return prefix !== "" && !isSystemId(prefix);
}

export async function deleteDroppedSystemItems(
  auth: ItemsAuth,
  ports: ReindexPorts = defaultPorts,
): Promise<number> {
  return deleteItems(auth, isDroppedSystemKey, undefined, ports);
}

export function reindexFailure(seed: Seed, error: string): SystemReindexResult {
  return {
    crawl: EMPTY_COUNTS,
    error,
    hitLimit: false,
    indexed: 0,
    keptPrevious: true,
    startUrl: seed.startUrl,
    system: seed.id,
    usable: 0,
  };
}

function itemsAuthFrom(auth: ReindexAuth): ItemsAuth {
  return {
    accountId: auth.accountId,
    apiToken: auth.apiToken,
    instanceId: auth.instanceId ?? INSTANCE_ID,
  };
}

type SwapDecision =
  | { action: "keep"; error?: string; hitLimit: boolean; incomplete?: boolean; parked: boolean }
  | { action: "commit"; incomplete?: boolean };

function swapDecision(input: {
  counts: CrawlCounts;
  incomplete?: boolean;
  status: string;
  usable: number;
}): SwapDecision {
  if (input.status !== "completed" && input.status !== "cancelled_due_to_limits") {
    return {
      action: "keep",
      error: `crawl ended ${input.status}`,
      hitLimit: false,
      parked: false,
    };
  }

  const incomplete =
    input.incomplete === true ||
    crawlStoppedEarly(input.status, input.counts.finished) ||
    reachedRunawayCeiling(input.usable);

  if (incomplete) {
    return {
      action: "keep",
      hitLimit: false,
      incomplete: true,
      parked: false,
    };
  }

  if (isStubGeneration(input.usable)) {
    return {
      action: "keep",
      error: `stub: only ${input.usable} usable page(s)`,
      hitLimit: false,
      parked: true,
    };
  }

  return { action: "commit" };
}

function keepResult(
  seed: Seed,
  startUrl: string,
  counts: CrawlCounts,
  usable: number,
  decision: Extract<SwapDecision, { action: "keep" }>,
  indexed = 0,
  keptPrevious = true,
): SystemReindexResult {
  const result: SystemReindexResult = {
    crawl: counts,
    hitLimit: decision.hitLimit,
    indexed,
    keptPrevious,
    startUrl,
    system: seed.id,
    usable,
  };

  if (decision.incomplete) {
    result.incomplete = true;
  }

  if (decision.parked) {
    result.parked = true;
  }

  if (decision.error) {
    result.error = decision.error;
  }

  return result;
}

function admittedRecords(records: ReadonlyArray<CrawlRecord>, seed: Seed): Array<CrawlRecord> {
  const byUrl = new Map<string, CrawlRecord>();

  for (const record of records) {
    const url = admittedUrl(record.url, seed);

    if (!url) {
      continue;
    }

    const normalized = { ...record, url };

    if (fitsItem(normalized, seed)) {
      byUrl.set(url, normalized);
    }
  }

  return [...byUrl.values()];
}

async function uploadFittedRecords(
  auth: ReindexAuth,
  seed: Seed,
  generation: string,
  records: ReadonlyArray<CrawlRecord>,
  options?: ItemRequestOptions,
  ports: ReindexPorts = defaultPorts,
): Promise<void> {
  const itemsAuth = itemsAuthFrom(auth);

  for (const record of records) {
    await ports.uploadItem(
      itemsAuth,
      itemKey(seed.id, generation, record.url),
      record.markdown ?? "",
      {
        source: seed.source,
        source_url: record.url,
        system: seed.id,
      },
      options,
    );
  }
}

async function releaseFailedGeneration(
  auth: ReindexAuth,
  system: SystemId,
  generation: string,
  options?: ItemRequestOptions,
  ports: ReindexPorts = defaultPorts,
): Promise<{ indexed: number; keptPrevious: boolean }> {
  const itemsAuth = itemsAuthFrom(auth);
  const items = await ports.listItems(itemsAuth, options);
  const prefix = `${system}/${generation}/`;

  const prior = items.some(
    (item) => item.key.startsWith(`${system}/`) && !item.key.startsWith(prefix),
  );

  if (prior) {
    await deleteMatching(itemsAuth, (key) => key.startsWith(prefix), options, ports);
  }

  return { indexed: 0, keptPrevious: prior };
}

async function deletePreviousGeneration(
  auth: ReindexAuth,
  system: SystemId,
  generation: string,
  options?: ItemRequestOptions,
  ports: ReindexPorts = defaultPorts,
): Promise<number> {
  return deleteItems(
    itemsAuthFrom(auth),
    (key) => key.startsWith(`${system}/`) && !isSystemGenerationKey(key, system, generation),
    options,
    ports,
  );
}

export async function swapFromOutcome(
  auth: ReindexAuth,
  seed: Seed,
  outcome: CrawlOutcome,
  options?: { generation?: string },
  ports: ReindexPorts = defaultPorts,
): Promise<SystemReindexResult> {
  const usable = admittedRecords(outcome.records, seed);

  const decision = swapDecision({
    counts: outcome.counts,
    status: outcome.status,
    usable: usable.length,
  });

  const generation = options?.generation ?? swapGeneration(seed.id);

  if (decision.action === "keep") {
    return keepResult(seed, outcome.startUrl, outcome.counts, usable.length, decision);
  }

  try {
    await uploadFittedRecords(auth, seed, generation, usable, undefined, ports);
  } catch (error) {
    const released = await releaseFailedGeneration(auth, seed.id, generation, undefined, ports);

    return {
      ...keepResult(seed, outcome.startUrl, outcome.counts, usable.length, {
        action: "keep",
        error: errorMessage(error),
        hitLimit: false,
        parked: false,
      }),
      indexed: released.indexed,
      keptPrevious: released.keptPrevious,
    };
  }

  const deleted = await deletePreviousGeneration(auth, seed.id, generation, undefined, ports);

  return {
    crawl: outcome.counts,
    deleted,
    hitLimit: false,
    indexed: usable.length,
    keptPrevious: false,
    startUrl: outcome.startUrl,
    system: seed.id,
    usable: usable.length,
  };
}

export async function reindexSystem(
  auth: ReindexAuth,
  seed: Seed,
  ports: ReindexPorts = defaultPorts,
): Promise<SystemReindexResult> {
  let outcome: CrawlOutcome;

  try {
    outcome = await ports.crawlSeed(auth, seed);
  } catch (error) {
    return reindexFailure(seed, errorMessage(error));
  }

  return swapFromOutcome(auth, seed, outcome, undefined, ports);
}

export async function reindex(
  auth: ReindexAuth,
  only?: SystemId,
  ports: ReindexPorts = defaultPorts,
): Promise<Array<SystemReindexResult>> {
  const itemsAuth: ItemsAuth = {
    accountId: auth.accountId,
    apiToken: auth.apiToken,
    instanceId: auth.instanceId ?? INSTANCE_ID,
  };

  await ports.ensureInstance(itemsAuth);
  await deleteDroppedSystemItems(itemsAuth, ports);
  const seeds = only ? [seedById(only)] : [...SEEDS];
  const results: Array<SystemReindexResult> = [];

  for (const seed of seeds) {
    results.push(await reindexSystem(auth, seed, ports));
  }

  return results;
}

export function isStubGeneration(usable: number): boolean {
  return usable < 2;
}

export function reindexExitCode(results: ReadonlyArray<SystemReindexResult>): 0 | 1 {
  if (results.some((result) => result.hitLimit || result.incomplete)) {
    return 1;
  }

  if (results.length > 0 && results.every((result) => result.indexed === 0)) {
    return 1;
  }

  return 0;
}
