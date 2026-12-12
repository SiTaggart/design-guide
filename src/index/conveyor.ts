import { INSTANCE_ID } from "../config/instance.ts";
import { SEEDS, seedById } from "../config/seed.ts";
import { isSystemId, type Seed, type SystemId } from "../config/types.ts";
import { fetchPageMarkdown, reachedRunawayCeiling, type CrawlAuth } from "../crawl/browser-run.ts";
import { admittedUrl, canonicalLink, frontierLinks, pageKey } from "../crawl/links.ts";
import { isCrawlCapError } from "./crawl-cap.ts";
import { contentHash } from "./content-hash.ts";
import { D1PageQueue, DRAIN_LIMIT, FILL_TICK_DEADLINE_MS, MAX_ATTEMPTS } from "./page-queue.ts";
import {
  deleteItem,
  listItems,
  uploadItem,
  type ItemRecord,
  type ItemsAuth,
} from "./items-rest.ts";
import { pageItemKey } from "./drain.ts";
import { fitsItem, type SystemReindexResult } from "./reindex.ts";
import { reindexAuth } from "./trigger.ts";
import { isSitemapFile, expandSitemap } from "./refresh-delta.ts";
import { clearPark } from "./parks.ts";
import { clearRetrievalHold } from "./retrieval-hold.ts";
import { readStoredStatus, writeStatus } from "./status.ts";
import { readMarks, writeMark, UrlQueue, type QueueRow } from "./url-queue.ts";
import type { WorkerEnv } from "./ai-search.ts";

export const REFRESH_MS = 7 * 24 * 60 * 60 * 1000;

export type FetchedPage = {
  body: string;
  status: number;
};

export type ConveyorReport = {
  appended: number;
  deleted: number;
  depth: number;
  failed: number;
  indexed: number;
  oldestAgeMs: number | null;
  unchanged: number;
};

export type ConveyorDeps = {
  deadlineMs?: number;
  deletePage?: (systemId: SystemId, url: string) => Promise<void>;
  fetchPage?: (url: string) => Promise<FetchedPage>;
  fetchText?: (url: string) => Promise<FetchedPage>;
  limit?: number;
  listItems?: () => Promise<Array<ItemRecord>>;
  upload?: (input: {
    hash: string;
    markdown: string;
    now: string;
    systemId: SystemId;
    url: string;
  }) => Promise<void>;
};

type Clock = { ms: number };

export function discoveryRows(seed: Seed): Array<{ op: "fetch" | "sitemap"; url: string }> {
  const origin = new URL(seed.startUrl).origin;
  const start = admittedUrl(seed.startUrl, seed);
  const rows: Array<{ op: "fetch" | "sitemap"; url: string }> = [];

  if (start) {
    rows.push({ op: "fetch", url: start });
  }

  for (const url of [
    `${origin}/robots.txt`,
    `${origin}/sitemap.xml`,
    `${origin}/sitemap_index.xml`,
  ]) {
    rows.push({ op: "sitemap", url });
  }

  return rows;
}

export async function seedSystem(input: {
  clock: Clock;
  queue: UrlQueue;
  seed: Seed;
}): Promise<Array<string>> {
  const rows = discoveryRows(input.seed);
  await input.queue.enqueue(
    rows.map((row) => ({ op: row.op, systemId: input.seed.id, url: row.url })),
    input.clock,
  );

  return rows.map((row) => row.url);
}

export async function applyRefresh(input: {
  clock: Clock;
  known: ReadonlyArray<string>;
  pages: D1Database;
  queue: UrlQueue;
  seed: Seed;
  systemId: SystemId;
}): Promise<number> {
  const rows = discoveryRows(input.seed).filter((row) => row.op === "sitemap");
  const seen = new Set(rows.map((row) => row.url));

  const worked = await input.pages
    .prepare(
      `SELECT url FROM page_work
			 WHERE system_id = ? AND status = 'done'`,
    )
    .bind(input.systemId)
    .all<{ url: string }>();

  for (const url of [...input.known, ...worked.results.map((row) => row.url)]) {
    const admitted = admittedUrl(url, input.seed);

    if (!admitted || seen.has(admitted)) {
      continue;
    }

    seen.add(admitted);
    rows.push({ op: "fetch", url: admitted });
  }

  return input.queue.enqueue(
    rows.map((row) => ({ op: row.op, systemId: input.systemId, url: row.url })),
    input.clock,
  );
}

export async function consumeQueue(input: {
  clock: Clock;
  deadline?: number;
  deletePage: (systemId: SystemId, url: string) => Promise<void>;
  fetchPage: (url: string) => Promise<FetchedPage>;
  fetchText?: (url: string) => Promise<FetchedPage>;
  knownHashes: Map<string, string>;
  knownUrls: Set<string>;
  limit: number;
  now: string;
  pages?: D1Database;
  queue: UrlQueue;
  retain?: (systemId: SystemId, url: string, hash: string) => Promise<void>;
  upload: (row: QueueRow, markdown: string, hash: string) => Promise<void>;
}): Promise<
  Pick<ConveyorReport, "indexed" | "unchanged" | "deleted" | "failed" | "appended"> & {
    systems: Array<SystemId>;
  }
> {
  const batch = await input.queue.takeOldest(input.limit);
  let indexed = 0;
  let unchanged = 0;
  let deleted = 0;
  let failed = 0;
  let appended = 0;
  const systems: Array<SystemId> = [];
  const deadline = input.deadline ?? Number.POSITIVE_INFINITY;
  const retain = input.retain ?? (async () => undefined);

  for (const row of batch) {
    if (Date.now() >= deadline) {
      break;
    }

    try {
      if (row.op === "sitemap") {
        appended += await expandQueuedSitemap(input.queue, row, input.fetchText, input.clock);
        continue;
      }

      if (row.op === "delete") {
        await input.queue.commitCopy(row.systemId, row.url, "");
        await input.deletePage(row.systemId, row.url);
        await dropPageWork(input.pages, row);
        await input.queue.remove(row.url);
        deleted += 1;
        continue;
      }

      const page = await input.fetchPage(row.url);

      if (page.status === 404 || page.status === 410) {
        await input.queue.commitCopy(row.systemId, row.url, "");
        await input.deletePage(row.systemId, row.url);
        await input.queue.remove(row.url);
        await dropPageWork(input.pages, row);
        deleted += 1;
        continue;
      }

      if (page.status !== 200) {
        await recordFailure(input, row, `fetch failed ${page.status}`);
        failed += 1;
        continue;
      }

      const seed = seedById(row.systemId);
      const hash = contentHash(page.body);
      const stored = input.knownHashes.get(`${row.systemId}\0${row.url}`);

      if (stored !== undefined && stored === hash) {
        await input.queue.commitCopy(row.systemId, row.url, hash);
        await retain(row.systemId, row.url, hash);
        appended += await appendLinks(
          input.queue,
          seed,
          row.url,
          page.body,
          input.knownUrls,
          input.clock,
        );
        await input.queue.remove(row.url);
        await finishPage(input.pages, row, input.now, false);
        input.knownUrls.add(`${row.systemId}\0${row.url}`);
        unchanged += 1;
        continue;
      }

      if (!fitsItem({ markdown: page.body, status: "completed", url: row.url }, seed)) {
        await input.queue.remove(row.url);
        await finishPage(input.pages, row, input.now, false);
        continue;
      }

      await input.upload(row, page.body, hash);
      await input.queue.commitCopy(row.systemId, row.url, hash);
      await retain(row.systemId, row.url, hash);
      appended += await appendLinks(
        input.queue,
        seed,
        row.url,
        page.body,
        input.knownUrls,
        input.clock,
      );
      await input.queue.remove(row.url);
      await finishPage(input.pages, row, input.now, true);
      input.knownUrls.add(`${row.systemId}\0${row.url}`);
      input.knownHashes.set(`${row.systemId}\0${row.url}`, hash);
      systems.push(row.systemId);
      indexed += 1;
    } catch (error) {
      await recordFailure(input, row, errorMessage(error));
      failed += 1;
    }
  }

  return { appended, deleted, failed, indexed, systems, unchanged };
}

async function expandQueuedSitemap(
  queue: UrlQueue,
  row: QueueRow,
  fetchText: ((url: string) => Promise<FetchedPage>) | undefined,
  clock: Clock,
): Promise<number> {
  if (!fetchText) {
    throw new Error("sitemap fetch is missing");
  }

  const page = await fetchText(row.url);

  if (page.status === 404 || page.status === 410) {
    await queue.remove(row.url);

    return 0;
  }

  if (page.status !== 200) {
    throw new Error(`fetch failed ${page.status}`);
  }

  const seed = seedById(row.systemId);
  const expanded = expandSitemap(page.body, (url) => admittedUrl(url, seed));

  const sitemaps = expanded.sitemaps.flatMap((url) => {
    const canonical = canonicalLink(url, url);

    return canonical ? [canonical] : [];
  });

  const appended = await queue.enqueue(
    [
      ...sitemaps.map((url) => ({ op: "sitemap" as const, systemId: row.systemId, url })),
      ...expanded.pages.map((url) => ({ op: "fetch" as const, systemId: row.systemId, url })),
    ],
    clock,
  );

  await queue.completeSitemap(row.url);

  return appended;
}

async function appendLinks(
  queue: UrlQueue,
  seed: Seed,
  pageUrl: string,
  markdown: string,
  knownUrls: ReadonlySet<string>,
  clock: Clock,
): Promise<number> {
  const links = frontierLinks(markdown, pageUrl, seed).filter(
    (url) => !knownUrls.has(`${seed.id}\0${url}`) && !isSitemapFile(url),
  );

  const fresh: Array<string> = [];

  for (const url of links) {
    if (!(await queue.has(url))) {
      fresh.push(url);
    }
  }

  return queue.enqueue(
    fresh.map((url) => ({ op: "fetch" as const, systemId: seed.id, url })),
    clock,
  );
}

function stamp(clock: Clock): string {
  const value = new Date(clock.ms).toISOString();
  clock.ms += 1;

  return value;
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

async function copyPendingPageWork(db: D1Database): Promise<void> {
  await db
    .prepare(
      `INSERT INTO queue (url, system_id, enqueued_at, op)
			 SELECT url, system_id, enqueued_at, 'fetch'
			 FROM page_work
			 WHERE status = 'pending' OR status = 'claimed'
			 ON CONFLICT(url) DO NOTHING`,
    )
    .run();
}

function settledDrainResult(
  system: SystemId,
  done: number,
  existing: SystemReindexResult | undefined,
): SystemReindexResult | undefined {
  if (reachedRunawayCeiling(done)) {
    if (existing?.hitLimit === true && existing.incomplete === true) {
      return undefined;
    }

    return {
      ...(existing ?? {
        crawl: { disallowed: 0, errored: 0, finished: done, skipped: 0, total: done },
        hitLimit: true,
        indexed: 0,
        keptPrevious: true,
        startUrl: seedById(system).startUrl,
        system,
        usable: done,
      }),
      hitLimit: true,
      incomplete: true,
    };
  }

  if (
    !existing ||
    (existing.hitLimit !== true && existing.incomplete !== true && !isCrawlCapError(existing.error))
  ) {
    return undefined;
  }

  const next: SystemReindexResult = { ...existing, hitLimit: false };
  delete next.incomplete;

  if (isCrawlCapError(next.error)) {
    delete next.error;
  }

  return next;
}

async function replaceIdleDrainResults(env: WorkerEnv, db: D1Database): Promise<void> {
  const freshness = await new D1PageQueue(db).freshness();
  const current = await readStoredStatus(env);
  const bySystem = new Map(current.systems.map((entry) => [entry.system, entry]));
  let changed = false;

  for (const row of freshness) {
    if (row.pending + row.claimed > 0) {
      continue;
    }

    const next = settledDrainResult(row.system, row.done, bySystem.get(row.system));

    if (!next) {
      continue;
    }

    bySystem.set(row.system, next);
    changed = true;
  }

  if (!changed) {
    return;
  }

  const seen = new Set(current.systems.map((entry) => entry.system));
  const systems = current.systems.map((entry) => bySystem.get(entry.system) ?? entry);

  for (const [system, result] of bySystem) {
    if (!seen.has(system)) {
      systems.push(result);
    }
  }

  await writeStatus(env, { ...current, systems });
}

async function settleStaleRun(env: WorkerEnv, now: Date): Promise<void> {
  const current = await readStoredStatus(env);

  if (current.state !== "running") {
    return;
  }

  await writeStatus(env, {
    ...current,
    finishedAt: now.toISOString(),
    state: "ok",
  });
}

async function recordFailure(
  input: {
    clock: Clock;
    pages?: D1Database;
    queue: UrlQueue;
  },
  row: QueueRow,
  message: string,
): Promise<void> {
  const attempts = await input.queue.sendBack(row.url, stamp(input.clock), message);
  await noteFailure(input.pages, row, message);

  if (attempts < MAX_ATTEMPTS) {
    return;
  }

  if (row.op === "sitemap") {
    await input.queue.completeSitemap(row.url);

    return;
  }

  await input.queue.remove(row.url);
}

async function noteFailure(
  db: D1Database | undefined,
  row: QueueRow,
  error: string,
): Promise<void> {
  if (!db) {
    return;
  }

  await db
    .prepare(
      `UPDATE page_work
			 SET error = ?,
			     attempts = attempts + 1,
			     status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END,
			     claimed_at = NULL,
			     claim_token = NULL
			 WHERE system_id = ? AND url = ?`,
    )
    .bind(error, MAX_ATTEMPTS, row.systemId, row.url)
    .run();
}

async function dropPageWork(db: D1Database | undefined, row: QueueRow): Promise<void> {
  if (!db) {
    return;
  }

  const url = canonicalLink(row.url, row.url);

  if (!url) {
    return;
  }

  await db
    .prepare("DELETE FROM page_work WHERE system_id = ? AND url = ?")
    .bind(row.systemId, url)
    .run();
}

async function finishPage(
  db: D1Database | undefined,
  row: QueueRow,
  now: string,
  indexed: boolean,
): Promise<void> {
  if (!db) {
    return;
  }

  const url = canonicalLink(row.url, row.url);

  if (!url) {
    return;
  }

  await db
    .prepare(
      `INSERT INTO page_work (
			   system_id, url, kind, status, enqueued_at, attempts, last_crawled, last_indexed
			 ) VALUES (?, ?, 'reindex', 'done', ?, 0, ?, ?)
			 ON CONFLICT(system_id, url) DO UPDATE SET
			   status = 'done',
			   last_crawled = excluded.last_crawled,
			   last_indexed = CASE WHEN ? = 1 THEN excluded.last_indexed ELSE page_work.last_indexed END,
			   error = NULL,
			   claimed_at = NULL,
			   claim_token = NULL,
			   attempts = 0`,
    )
    .bind(row.systemId, url, now, now, indexed ? now : null, indexed ? 1 : 0)
    .run();
}

export function oldestAgeMs(enqueuedAt: string | null, nowMs: number): number | null {
  if (!enqueuedAt) {
    return null;
  }

  return Math.max(0, nowMs - Date.parse(enqueuedAt));
}

export async function conveyorTick(
  env: WorkerEnv,
  now = new Date(),
  deps: ConveyorDeps = {},
): Promise<ConveyorReport | undefined> {
  if (!env.PAGE_QUEUE) {
    return;
  }

  const auth = reindexAuth(env);

  if (!auth) {
    return;
  }

  const db = env.PAGE_QUEUE;
  const queue = new UrlQueue(db);
  const holder = new D1PageQueue(db);
  const owner = crypto.randomUUID();
  let held = false;

  try {
    held = await holder.claimFillLease(owner, now.toISOString());
  } catch {
    return;
  }

  if (!held) {
    return;
  }

  try {
    return await runConveyor({ auth, db, deps, env, now, queue });
  } finally {
    await holder.releaseFillLease(owner).catch(() => undefined);
  }
}

async function runConveyor(input: {
  auth: CrawlAuth;
  db: D1Database;
  deps: ConveyorDeps;
  env: WorkerEnv;
  now: Date;
  queue: UrlQueue;
}): Promise<ConveyorReport | undefined> {
  const { auth, db, deps, env, now, queue } = input;
  await settleStaleRun(env, now);
  const clock: Clock = { ms: now.getTime() };
  const fetchText = deps.fetchText ?? fetchPlain;
  const fetchPage = deps.fetchPage ?? ((url: string) => fetchRenderedPage(auth, url));
  const deadline = deps.deadlineMs ?? Date.now() + FILL_TICK_DEADLINE_MS;
  const items = await loadItems(auth, deps.listItems);
  const known = items ? indexItems(items) : new Map<string, { hash: string }>();
  let appended = 0;

  const marks = await readMarks(db);

  for (const seed of SEEDS) {
    if (Date.now() >= deadline) {
      break;
    }

    const mark = marks.get(seed.id);

    if (mark?.lastDiscovered) {
      continue;
    }

    const rows = discoveryRows(seed);
    appended += await queue.enqueue(
      rows.map((row) => ({ op: row.op, systemId: seed.id, url: row.url })),
      clock,
    );
    await writeMark(db, seed.id, { lastDiscovered: now.toISOString() });
  }

  if (items) {
    appended += await refreshDue({
      clock,
      db,
      deadline,
      known,
      now,
      queue,
    });
  }

  await copyPendingPageWork(db);
  const knownHashes = new Map<string, string>();
  const knownUrls = new Set<string>();

  for (const [key, page] of known) {
    knownHashes.set(key, page.hash);
    knownUrls.add(key);
  }

  // SAFETY: the empty list is a SystemId array.
  const consumed = items
    ? await consumeQueue({
        clock,
        deadline,
        deletePage:
          deps.deletePage ?? ((systemId, url) => deleteStoredPage(auth, items, systemId, url)),
        fetchPage,
        fetchText,
        knownHashes,
        knownUrls,
        limit: deps.limit ?? DRAIN_LIMIT,
        now: now.toISOString(),
        pages: db,
        queue,
        retain: async (systemId, url, hash) => {
          await deleteOtherCopies(auth, items, systemId, url, hash);
        },
        upload: async (row, markdown, hash) => {
          if (deps.upload) {
            await deps.upload({
              hash,
              markdown,
              now: now.toISOString(),
              systemId: row.systemId,
              url: row.url,
            });

            return;
          }

          await uploadIndexedPage(auth, row, markdown, hash, now.toISOString());
        },
      })
    : {
        appended: 0,
        deleted: 0,
        failed: 0,
        indexed: 0,
        systems: [] as Array<SystemId>,
        unchanged: 0,
      };

  appended += consumed.appended;

  for (const systemId of new Set(consumed.systems)) {
    await clearPark(env, systemId);
    await clearRetrievalHold(env, systemId);
  }

  await replaceIdleDrainResults(env, db);

  const depth = await queue.depth();
  const oldest = await queue.oldest();
  const age = oldestAgeMs(oldest?.enqueuedAt ?? null, now.getTime());

  const report: ConveyorReport = {
    appended,
    deleted: consumed.deleted,
    depth,
    failed: consumed.failed,
    indexed: consumed.indexed,
    oldestAgeMs: age,
    unchanged: consumed.unchanged,
  };

  return report;
}

async function refreshDue(input: {
  clock: Clock;
  db: D1Database;
  deadline: number;
  known: Map<string, { hash: string }>;
  now: Date;
  queue: UrlQueue;
}): Promise<number> {
  const marks = await readMarks(input.db);
  let appended = 0;

  for (const seed of SEEDS) {
    if (Date.now() >= input.deadline) {
      break;
    }

    const mark = marks.get(seed.id);

    if (!mark?.lastDiscovered) {
      continue;
    }

    if (input.now.getTime() - Date.parse(mark.lastDiscovered) < REFRESH_MS) {
      continue;
    }

    const collected = knownPages(input.known, seed.id);
    appended += await applyRefresh({
      clock: input.clock,
      known: collected,
      pages: input.db,
      queue: input.queue,
      seed,
      systemId: seed.id,
    });
    await writeMark(input.db, seed.id, { lastDiscovered: input.now.toISOString() });
  }

  return appended;
}

function knownPages(known: Map<string, { hash: string }>, systemId: SystemId): Array<string> {
  const prefix = `${systemId}\0`;
  const urls: Array<string> = [];

  for (const key of known.keys()) {
    if (key.startsWith(prefix)) {
      urls.push(key.slice(prefix.length));
    }
  }

  return urls;
}

function indexItems(items: ReadonlyArray<ItemRecord>): Map<string, { hash: string }> {
  const known = new Map<string, { hash: string }>();

  for (const item of items) {
    const system = item.metadata?.system;
    const source = item.metadata?.source_url;

    if (!system || !isSystemId(system) || !source) {
      continue;
    }

    known.set(`${system}\0${pageKey(source)}`, { hash: item.metadata?.content_hash ?? "" });
  }

  return known;
}

async function loadItems(
  auth: CrawlAuth,
  override: ConveyorDeps["listItems"],
): Promise<Array<ItemRecord> | null> {
  if (override) {
    return override();
  }

  try {
    return await listItems({ ...auth, instanceId: INSTANCE_ID });
  } catch {
    return null;
  }
}

async function uploadIndexedPage(
  auth: CrawlAuth,
  row: QueueRow,
  markdown: string,
  hash: string,
  now: string,
): Promise<void> {
  const seed = seedById(row.systemId);
  const itemsAuth: ItemsAuth = { ...auth, instanceId: INSTANCE_ID };
  const key = pageItemKey(row.systemId, row.url, 1, now);
  await uploadItem(itemsAuth, key, markdown, {
    content_hash: hash,
    lastCrawled: now,
    lastIndexed: now,
    source: seed.source,
    source_url: row.url,
    system: seed.id,
  });
}

async function deleteOtherCopies(
  auth: CrawlAuth,
  items: ReadonlyArray<ItemRecord>,
  systemId: SystemId,
  url: string,
  keepHash: string,
): Promise<void> {
  const itemsAuth: ItemsAuth = { ...auth, instanceId: INSTANCE_ID };

  for (const item of items) {
    if (item.metadata?.system !== systemId) {
      continue;
    }

    const source = item.metadata.source_url;

    if (!source || pageKey(source) !== url) {
      continue;
    }

    const hash = item.metadata.content_hash;

    if (hash === keepHash) {
      continue;
    }

    await deleteItem(itemsAuth, item.id);
  }
}

async function deleteStoredPage(
  auth: CrawlAuth,
  items: ReadonlyArray<ItemRecord>,
  systemId: SystemId,
  url: string,
  keepKey?: string,
): Promise<void> {
  const itemsAuth: ItemsAuth = { ...auth, instanceId: INSTANCE_ID };

  for (const item of items) {
    if (item.key === keepKey || item.metadata?.system !== systemId) {
      continue;
    }

    const source = item.metadata.source_url;

    if (!source || pageKey(source) !== url) {
      continue;
    }

    await deleteItem(itemsAuth, item.id);
  }
}

async function fetchPlain(url: string): Promise<FetchedPage> {
  const response = await fetch(url, { redirect: "follow" });

  return { body: await response.text(), status: response.status };
}

async function fetchRenderedPage(auth: CrawlAuth, url: string): Promise<FetchedPage> {
  const response = await fetch(url, { redirect: "follow" });

  if (response.status !== 200) {
    return { body: "", status: response.status };
  }

  const body = await fetchPageMarkdown(auth, url);

  return { body, status: 200 };
}
