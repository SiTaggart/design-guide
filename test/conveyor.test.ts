import { describe, expect, it } from "vitest";
import { CRAWL_RUNAWAY_PAGES } from "../src/config/instance.ts";
import { seedById } from "../src/config/seed.ts";
import { SYSTEM_IDS, type SystemId } from "../src/config/types.ts";
import { searchCitations } from "../src/index/ai-search.ts";
import { contentHash } from "../src/index/content-hash.ts";
import { D1PageQueue, MAX_ATTEMPTS } from "../src/index/page-queue.ts";
import worker from "../src/worker.ts";
import type { SearchChunk } from "../src/config/types.ts";
import {
  applyRefresh,
  consumeQueue,
  conveyorTick,
  REFRESH_MS,
  seedSystem,
  type FetchedPage,
} from "../src/index/conveyor.ts";
import type { ItemRecord } from "../src/index/items-rest.ts";
import { urlsToSeed } from "../src/index/refresh-delta.ts";
import { UrlQueue } from "../src/index/url-queue.ts";
import type { SystemReindexResult } from "../src/index/reindex.ts";
import { emptyStatus, readStatus, writeStatus } from "../src/index/status.ts";
import { admittedUrl } from "../src/crawl/links.ts";
import { memoryD1 } from "./helpers/d1.ts";
import { envWithIndex, memoryKV } from "./helpers/index-env.ts";

const NOW = "2026-10-28T00:00:00.000Z";

const PRIMER = "https://primer.style/";

const ABOUT = "https://primer.style/about";

const PASTE = "https://paste-dsys.com/";

const FOUNDATIONS = "https://paste-dsys.com/foundations";

const RETIRED = "https://paste-dsys.com/retired";

function queue(): UrlQueue {
  return new UrlQueue(memoryD1());
}

function clock(ms = Date.parse(NOW)) {
  return { ms };
}

function page(status: number, body: string): FetchedPage {
  return { body, status };
}

async function insertDone(
  db: ReturnType<typeof memoryD1>,
  systemId: "paste" | "primer",
  url: string,
) {
  await db
    .prepare(
      `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts, last_indexed)
			 VALUES (?, ?, 'seed', 'done', ?, 0, ?)`,
    )
    .bind(systemId, url, NOW, NOW)
    .run();
  await db
    .prepare("INSERT INTO page_copy (url, system_id, content_hash) VALUES (?, ?, ?)")
    .bind(url, systemId, "hash-live")
    .run();
}

async function crawlFetched(
  db: ReturnType<typeof memoryD1>,
  pageQueue: UrlQueue,
  fetchPage: (url: string) => Promise<FetchedPage>,
) {
  const removed: Array<string> = [];

  const report = await consumeQueue({
    clock: clock(Date.parse(NOW) + 1000),
    deletePage: async (_systemId, url) => {
      removed.push(url);
    },
    fetchPage,
    knownHashes: new Map(),
    knownUrls: new Set(),
    limit: 5,
    now: NOW,
    pages: db,
    queue: pageQueue,
    upload: async () => undefined,
  });

  return { removed, report };
}

describe("seed and weekly refresh share one append", () => {
  it("seeding appends the root and the sitemap urls without fetching them", async () => {
    const pageQueue = queue();
    const primer = seedById("primer");

    const urls = await seedSystem({
      clock: clock(),
      queue: pageQueue,
      seed: primer,
    });

    expect(urls).toEqual([
      PRIMER,
      "https://primer.style/robots.txt",
      "https://primer.style/sitemap.xml",
      "https://primer.style/sitemap_index.xml",
    ]);
    expect((await pageQueue.list()).map((row) => [row.url, row.op])).toEqual([
      [PRIMER, "fetch"],
      ["https://primer.style/robots.txt", "sitemap"],
      ["https://primer.style/sitemap.xml", "sitemap"],
      ["https://primer.style/sitemap_index.xml", "sitemap"],
    ]);
  });

  it("enqueues sitemap rows and every known page, and does not delete a page the sitemap omitted", async () => {
    const db = memoryD1();
    const pageQueue = new UrlQueue(db);

    const appended = await applyRefresh({
      clock: clock(),
      known: [PRIMER, ABOUT],
      pages: db,
      queue: pageQueue,
      seed: seedById("primer"),
      systemId: "primer",
    });

    expect(appended).toBe(5);
    expect((await pageQueue.list()).map((row) => [row.url, row.op])).toEqual([
      ["https://primer.style/robots.txt", "sitemap"],
      ["https://primer.style/sitemap.xml", "sitemap"],
      ["https://primer.style/sitemap_index.xml", "sitemap"],
      [PRIMER, "fetch"],
      [ABOUT, "fetch"],
    ]);
  });

  it("admits the same urls urlsToSeed would admit", () => {
    const primer = seedById("primer");
    expect(
      urlsToSeed({
        admit: (url) => admittedUrl(url, primer),
        pageLinks: [],
        sitemapLocs: [ABOUT],
        startUrl: primer.startUrl,
      }),
    ).toEqual([PRIMER, ABOUT]);
  });
});

describe("queue consumer", () => {
  it("drains oldest first across systems", async () => {
    const pageQueue = queue();
    const seen: Array<string> = [];
    await pageQueue.enqueue(
      [
        { op: "fetch", systemId: "paste", url: PASTE },
        { op: "fetch", systemId: "primer", url: PRIMER },
        { op: "fetch", systemId: "primer", url: ABOUT },
      ],
      clock(),
    );
    await consumeQueue({
      clock: clock(Date.parse(NOW) + 10_000),
      deletePage: async () => undefined,
      fetchPage: async (url) => {
        seen.push(url);

        return page(200, `body ${url}`);
      },
      knownHashes: new Map(),
      knownUrls: new Set(),
      limit: 10,
      now: NOW,
      queue: pageQueue,
      upload: async () => undefined,
    });
    expect(seen).toEqual([PASTE, PRIMER, ABOUT]);
    expect(await pageQueue.depth()).toBe(0);
    expect(await pageQueue.errorCount()).toBe(0);
  });

  it("writes no embedding when the hash matches, and uploads when it does not", async () => {
    const pageQueue = queue();
    const same = "unchanged page";
    const hash = contentHash(same);
    await pageQueue.enqueue([{ op: "fetch", systemId: "primer", url: PRIMER }], clock());
    const uploads: Array<string> = [];
    await consumeQueue({
      clock: clock(Date.parse(NOW) + 1000),
      deletePage: async () => undefined,
      fetchPage: async () => page(200, same),
      knownHashes: new Map([[`primer\0${PRIMER}`, hash]]),
      knownUrls: new Set([`primer\0${PRIMER}`]),
      limit: 5,
      now: NOW,
      queue: pageQueue,
      upload: async () => {
        uploads.push("upload");
      },
    });
    expect(uploads).toEqual([]);
    expect(await pageQueue.depth()).toBe(0);

    await pageQueue.enqueue([{ op: "fetch", systemId: "primer", url: ABOUT }], clock());
    await consumeQueue({
      clock: clock(Date.parse(NOW) + 2000),
      deletePage: async () => undefined,
      fetchPage: async () => page(200, "changed page"),
      knownHashes: new Map([[`primer\0${ABOUT}`, hash]]),
      knownUrls: new Set(),
      limit: 5,
      now: NOW,
      queue: pageQueue,
      upload: async (_row, markdown) => {
        uploads.push(markdown);
      },
    });
    expect(uploads).toEqual(["changed page"]);
  });

  it("keeps the row when deleting the old copy fails, including a matching hash", async () => {
    const pageQueue = queue();
    const same = "unchanged page";
    const hash = contentHash(same);
    await pageQueue.enqueue(
      [
        { op: "fetch", systemId: "primer", url: PRIMER },
        { op: "fetch", systemId: "primer", url: ABOUT },
      ],
      clock(),
    );
    const uploads: Array<string> = [];
    await consumeQueue({
      clock: clock(Date.parse(NOW) + 60_000),
      deletePage: async () => undefined,
      fetchPage: async () => page(200, same),
      knownHashes: new Map([[`primer\0${PRIMER}`, hash]]),
      knownUrls: new Set([`primer\0${PRIMER}`]),
      limit: 1,
      now: NOW,
      queue: pageQueue,
      retain: async () => {
        throw new Error("old copy delete failed");
      },
      upload: async () => {
        uploads.push("upload");
      },
    });
    expect(uploads).toEqual([]);
    const afterMatch = await pageQueue.list();
    const matching = afterMatch.find((row) => row.url === PRIMER);
    const stillQueued = afterMatch.find((row) => row.url === ABOUT);
    expect(matching?.error).toBe("old copy delete failed");
    expect(Date.parse(matching?.enqueuedAt ?? NOW)).toBeGreaterThan(
      Date.parse(stillQueued?.enqueuedAt ?? NOW),
    );

    await consumeQueue({
      clock: clock(Date.parse(NOW) + 120_000),
      deletePage: async () => undefined,
      fetchPage: async (url) => page(200, url === ABOUT ? "changed page" : same),
      knownHashes: new Map([[`primer\0${ABOUT}`, "previous"]]),
      knownUrls: new Set([`primer\0${ABOUT}`]),
      limit: 1,
      now: NOW,
      queue: pageQueue,
      retain: async () => {
        throw new Error("old copy delete failed");
      },
      upload: async (_row, markdown) => {
        uploads.push(markdown);
      },
    });
    expect(uploads).toEqual(["changed page"]);
    const changed = (await pageQueue.list()).find((row) => row.url === ABOUT);
    expect(changed?.error).toBe("old copy delete failed");
    expect(await pageQueue.depth()).toBe(2);
  });

  it("removes a deleted page and a 404, and a failed fetch does not stop the next row", async () => {
    const pageQueue = queue();
    const removed: Array<string> = [];
    await pageQueue.enqueue(
      [
        { op: "delete", systemId: "primer", url: ABOUT },
        { op: "fetch", systemId: "primer", url: PRIMER },
        { op: "fetch", systemId: "paste", url: PASTE },
      ],
      clock(),
    );
    const seen: Array<string> = [];
    await consumeQueue({
      clock: clock(Date.parse(NOW) + 5000),
      deletePage: async (_systemId, url) => {
        removed.push(url);
      },
      fetchPage: async (url) => {
        seen.push(url);

        if (url === PRIMER) {
          throw new Error("primer down");
        }

        return page(404, "");
      },
      knownHashes: new Map(),
      knownUrls: new Set(),
      limit: 10,
      now: NOW,
      queue: pageQueue,
      upload: async () => undefined,
    });
    expect(removed).toEqual([ABOUT, PASTE]);
    expect(seen).toEqual([PRIMER, PASTE]);
    const left = await pageQueue.list();
    expect(left.map((row) => row.url)).toEqual([PRIMER]);
    expect(left[0]?.error).toBe("primer down");
    expect(Date.parse(left[0]?.enqueuedAt ?? NOW)).toBeGreaterThan(Date.parse(NOW));
  });

  it("drops the page_work row after a delete and hides a leftover search hit", async () => {
    const db = memoryD1();
    const url = "https://primer.style/view-components/lookbook/inspect/button";
    await db
      .prepare(
        `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts, last_indexed)
				 VALUES ('primer', ?, 'seed', 'done', ?, 0, ?)`,
      )
      .bind(url, NOW, NOW)
      .run();
    await db
      .prepare("INSERT INTO page_copy (url, system_id, content_hash) VALUES (?, 'primer', ?)")
      .bind(url, "hash-lookbook")
      .run();
    const pageQueue = new UrlQueue(db);
    await pageQueue.enqueue([{ op: "delete", systemId: "primer", url }], clock());
    await consumeQueue({
      clock: clock(Date.parse(NOW) + 1000),
      deletePage: async () => undefined,
      fetchPage: async () => page(200, "unused"),
      knownHashes: new Map(),
      knownUrls: new Set(),
      limit: 5,
      now: NOW,
      pages: db,
      queue: pageQueue,
      upload: async () => undefined,
    });
    expect(
      await db.prepare("SELECT url FROM page_work WHERE url = ?").bind(url).first(),
    ).toBeNull();
    expect(
      await db
        .prepare("SELECT content_hash FROM page_copy WHERE url = ?")
        .bind(url)
        .first<{ content_hash: string }>(),
    ).toEqual({ content_hash: "" });

    const { env } = envWithIndex(
      [
        {
          item: {
            key: "primer/page/lookbook.md",
            metadata: {
              content_hash: "hash-lookbook",
              source: "Primer",
              source_url: url,
              system: "primer",
            },
          },
          scoring_details: { vector_score: 0.91 },
          text: "Inspect the button in the lookbook.",
        },
      ],
      true,
      { PAGE_QUEUE: db },
    );

    expect(await searchCitations(env, { k: 3, query: "button" })).toEqual({ results: [] });
    expect(await pageQueue.depth()).toBe(0);
  });

  it("keeps the page and retries when the search delete fails", async () => {
    const db = memoryD1();
    const url = "https://primer.style/view-components/lookbook/inspect/button";
    await db
      .prepare(
        `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts, last_indexed)
				 VALUES ('primer', ?, 'seed', 'done', ?, 0, ?)`,
      )
      .bind(url, NOW, NOW)
      .run();
    const pageQueue = new UrlQueue(db);
    await pageQueue.enqueue([{ op: "delete", systemId: "primer", url }], clock());
    await consumeQueue({
      clock: clock(Date.parse(NOW) + 1000),
      deletePage: async () => {
        throw new Error("item delete failed item-1: overloaded");
      },
      fetchPage: async () => page(200, "unused"),
      knownHashes: new Map(),
      knownUrls: new Set(),
      limit: 5,
      now: NOW,
      pages: db,
      queue: pageQueue,
      upload: async () => undefined,
    });
    expect(
      await db
        .prepare("SELECT status, attempts FROM page_work WHERE url = ?")
        .bind(url)
        .first<{ attempts: number; status: string }>(),
    ).toEqual({ attempts: 1, status: "pending" });
    const left = await pageQueue.list();
    expect(left.map((row) => ({ error: row.error, op: row.op, url: row.url }))).toEqual([
      { error: "item delete failed item-1: overloaded", op: "delete", url },
    ]);
    expect(Date.parse(left[0]?.enqueuedAt ?? NOW)).toBeGreaterThan(Date.parse(NOW));
  });

  it("drops page_work when a fetch returns 404 or 410", async () => {
    const db = memoryD1();
    const pageQueue = new UrlQueue(db);

    for (const url of [FOUNDATIONS, RETIRED]) {
      await insertDone(db, "paste", url);
    }

    await pageQueue.enqueue(
      [
        { op: "fetch", systemId: "paste", url: FOUNDATIONS },
        { op: "fetch", systemId: "paste", url: RETIRED },
      ],
      clock(),
    );

    const { removed, report } = await crawlFetched(db, pageQueue, async (url) =>
      page(url === RETIRED ? 410 : 404, ""),
    );

    expect(removed).toEqual([FOUNDATIONS, RETIRED]);
    expect(report).toMatchObject({ deleted: 2, failed: 0, indexed: 0 });
    expect(await pageQueue.depth()).toBe(0);
    expect(
      await db.prepare("SELECT status, COUNT(*) AS n FROM page_work GROUP BY status").all(),
    ).toEqual({
      results: [],
    });

    for (const url of [FOUNDATIONS, RETIRED]) {
      expect(
        await db.prepare("SELECT url FROM page_work WHERE url = ?").bind(url).first(),
      ).toBeNull();
      expect(
        await db
          .prepare("SELECT content_hash FROM page_copy WHERE url = ?")
          .bind(url)
          .first<{ content_hash: string }>(),
      ).toEqual({ content_hash: "" });
    }
  });

  it("keeps page_work when a fetch times out or returns 500", async () => {
    const slow = "https://primer.style/slow";
    const db = memoryD1();
    const pageQueue = new UrlQueue(db);
    await insertDone(db, "primer", ABOUT);
    await insertDone(db, "primer", slow);
    await pageQueue.enqueue(
      [
        { op: "fetch", systemId: "primer", url: ABOUT },
        { op: "fetch", systemId: "primer", url: slow },
      ],
      clock(),
    );

    const { removed, report } = await crawlFetched(db, pageQueue, async (url) => {
      if (url === slow) {
        throw new Error("fetch timed out");
      }

      return page(500, "");
    });

    expect(removed).toEqual([]);
    expect(report).toMatchObject({ deleted: 0, failed: 2, indexed: 0 });
    expect(
      await db.prepare("SELECT status, COUNT(*) AS n FROM page_work GROUP BY status").all(),
    ).toEqual({
      results: [{ n: 2, status: "pending" }],
    });
    expect(
      await db
        .prepare("SELECT status, attempts, error FROM page_work WHERE url = ?")
        .bind(ABOUT)
        .first<{ attempts: number; error: string; status: string }>(),
    ).toEqual({ attempts: 1, error: "fetch failed 500", status: "pending" });
    expect(
      await db
        .prepare("SELECT status, attempts, error FROM page_work WHERE url = ?")
        .bind(slow)
        .first<{ attempts: number; error: string; status: string }>(),
    ).toEqual({ attempts: 1, error: "fetch timed out", status: "pending" });
    expect(await pageQueue.depth()).toBe(2);
  });

  it("finishes a 200 page as done", async () => {
    const db = memoryD1();
    await db
      .prepare(
        "INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts) VALUES ('primer', ?, 'seed', 'pending', ?, 0)",
      )
      .bind(ABOUT, NOW)
      .run();
    const pageQueue = new UrlQueue(db);
    await pageQueue.enqueue([{ op: "fetch", systemId: "primer", url: ABOUT }], clock());

    const { removed, report } = await crawlFetched(db, pageQueue, async () =>
      page(200, "Progress bar"),
    );

    expect(removed).toEqual([]);
    expect(report).toMatchObject({ deleted: 0, failed: 0, indexed: 1 });
    expect(
      await db
        .prepare("SELECT status, attempts, error FROM page_work WHERE url = ?")
        .bind(ABOUT)
        .first<{ attempts: number; error: string | null; status: string }>(),
    ).toEqual({ attempts: 0, error: null, status: "done" });
    expect(await pageQueue.depth()).toBe(0);
  });

  it("appends a newly found link that is not already known", async () => {
    const pageQueue = queue();
    await pageQueue.enqueue([{ op: "fetch", systemId: "primer", url: PRIMER }], clock());
    await consumeQueue({
      clock: clock(Date.parse(NOW) + 1000),
      deletePage: async () => undefined,
      fetchPage: async () =>
        page(200, `See [about](${ABOUT}) and [components](https://primer.style/components)`),
      knownHashes: new Map(),
      knownUrls: new Set([`primer\0${ABOUT}`]),
      limit: 5,
      now: NOW,
      queue: pageQueue,
      upload: async () => undefined,
    });
    expect((await pageQueue.list()).map((row) => row.url)).toEqual([
      "https://primer.style/components",
    ]);
  });

  it("drains a sitemap cycle across ticks", async () => {
    const pageQueue = queue();
    const indexA = "https://primer.style/sitemap-a.xml";
    const indexB = "https://primer.style/sitemap-b.xml";
    await pageQueue.enqueue([{ op: "sitemap", systemId: "primer", url: indexA }], clock());
    const fetched: Array<string> = [];
    const shared = clock(Date.parse(NOW) + 60_000);

    for (let tick = 0; tick < 4; tick += 1) {
      await consumeQueue({
        clock: shared,
        deletePage: async () => undefined,
        fetchPage: async () => page(404, ""),
        fetchText: async (url) => {
          fetched.push(url);
          const child = url === indexA ? indexB : indexA;

          return page(200, `<sitemapindex><sitemap><loc>${child}</loc></sitemap></sitemapindex>`);
        },
        knownHashes: new Map(),
        knownUrls: new Set(),
        limit: 1,
        now: NOW,
        queue: pageQueue,
        upload: async () => undefined,
      });
    }

    expect(fetched).toEqual([indexA, indexB]);
    expect(await pageQueue.depth()).toBe(0);
  });

  it("hides a stale copy when deleting it fails and keeps the queue row", async () => {
    const db = memoryD1();
    const pageQueue = new UrlQueue(db);
    const body = "current copy of the page";
    const hash = contentHash(body);
    await pageQueue.enqueue([{ op: "fetch", systemId: "primer", url: PRIMER }], clock());
    await consumeQueue({
      clock: clock(Date.parse(NOW) + 60_000),
      deletePage: async () => undefined,
      fetchPage: async () => page(200, body),
      knownHashes: new Map([[`primer\0${PRIMER}`, hash]]),
      knownUrls: new Set([`primer\0${PRIMER}`]),
      limit: 1,
      now: NOW,
      queue: pageQueue,
      retain: async () => {
        throw new Error("old copy delete failed");
      },
      upload: async () => {
        throw new Error("must not upload");
      },
    });
    const left = await pageQueue.list();
    expect(left.map((row) => row.url)).toEqual([PRIMER]);
    expect(left[0]?.error).toBe("old copy delete failed");

    const stale: SearchChunk = {
      item: {
        key: "primer/page/stale.md",
        metadata: {
          content_hash: "old-hash",
          source: "Primer",
          source_url: PRIMER,
          system: "primer",
        },
      },
      score: 1,
      scoring_details: { vector_score: 0.91 },
      text: "stale copy of the page",
    };

    const current: SearchChunk = {
      item: {
        key: "primer/page/current.md",
        metadata: { content_hash: hash, source: "Primer", source_url: PRIMER, system: "primer" },
      },
      score: 1,
      scoring_details: { vector_score: 0.72 },
      text: body,
    };

    const response = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ query: "copy of the page" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      {
        AI_SEARCH: {
          get: () => ({
            items: { list: async () => ({ result: [{ status: "completed" }] }) },
            search: async () => ({ chunks: [stale, current] }),
          }),
        },
        PAGE_QUEUE: db,
      },
    );

    expect(response.status).toBe(200);
    // SAFETY: the JSON or row matches the asserted document.
    const payload = (await response.json()) as { results: Array<{ passage: string }> };
    expect(payload.results.map((hit) => hit.passage)).toEqual([body]);
  });
});

describe("conveyor tick", () => {
  it("seeds every unmarked system on the first tick and drains in FIFO order", async () => {
    const db = memoryD1();
    const kv = memoryKV();

    const { env } = envWithIndex([], true, {
      CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_API_TOKEN: "token",
      INDEX: kv,
      PAGE_QUEUE: db,
    });

    const fetched: Array<string> = [];

    const report = await conveyorTick(env, new Date(NOW), {
      deletePage: async () => undefined,
      fetchPage: async (url) => {
        fetched.push(url);

        return page(200, `page ${url}`);
      },
      fetchText: async () => page(404, ""),
      limit: 3,
      listItems: async () => [],
      upload: async () => undefined,
    });

    expect(fetched).toEqual(["https://paste-dsys.com/"]);
    expect(report?.indexed).toBe(1);
    expect(report?.deleted).toBe(0);
    expect(report?.failed).toBe(0);
    expect(report?.depth).toBe(SYSTEM_IDS.length * 4 - 3);
    expect((await new UrlQueue(db).list()).some((row) => row.op === "sitemap")).toBe(true);
  });

  it("refetches a done page with no index copy and drops it when the refresh gets 404", async () => {
    const db = memoryD1();
    const kv = memoryKV();

    const { env } = envWithIndex([], true, {
      CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_API_TOKEN: "token",
      INDEX: kv,
      PAGE_QUEUE: db,
    });

    await markDiscovered(db);
    const dueAt = new Date(Date.parse(NOW) - REFRESH_MS - 1000).toISOString();
    await db
      .prepare("UPDATE system_mark SET last_discovered = ? WHERE system_id = ?")
      .bind(dueAt, "paste")
      .run();
    await db
      .prepare(
        `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts, last_indexed)
         VALUES ('paste', ?, 'seed', 'done', ?, 0, ?)`,
      )
      .bind(RETIRED, NOW, NOW)
      .run();

    const done = async () =>
      (await new D1PageQueue(db).freshness()).find((row) => row.system === "paste")?.done ?? 0;

    expect(await done()).toBe(1);

    const fetched: Array<string> = [];

    await conveyorTick(env, new Date(NOW), {
      deletePage: async () => undefined,
      fetchPage: async (url) => {
        fetched.push(url);

        return page(404, "");
      },
      fetchText: async () => page(404, ""),
      limit: 20,
      listItems: async () => [],
      upload: async () => undefined,
    });

    expect(fetched).toEqual([RETIRED]);
    expect(
      await db.prepare("SELECT url FROM page_work WHERE url = ?").bind(RETIRED).first(),
    ).toBeNull();
    expect(await done()).toBe(0);
  });

  it("enqueues and fetches a page that is in page_work and the index once", async () => {
    const db = memoryD1();
    const kv = memoryKV();

    const { env } = envWithIndex([], true, {
      CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_API_TOKEN: "token",
      INDEX: kv,
      PAGE_QUEUE: db,
    });

    await markDiscovered(db);
    const dueAt = new Date(Date.parse(NOW) - REFRESH_MS - 1000).toISOString();
    await db
      .prepare("UPDATE system_mark SET last_discovered = ? WHERE system_id = ?")
      .bind(dueAt, "paste")
      .run();
    await db
      .prepare(
        `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts, last_indexed)
         VALUES ('paste', ?, 'seed', 'done', ?, 0, ?)`,
      )
      .bind(FOUNDATIONS, NOW, NOW)
      .run();

    const body = "foundations";
    const hash = contentHash(body);
    const fetched: Array<string> = [];

    const deps = {
      deletePage: async () => undefined,
      fetchPage: async (url: string) => {
        fetched.push(url);

        return page(200, body);
      },
      fetchText: async (url: string) =>
        url === "https://paste-dsys.com/sitemap.xml"
          ? page(200, `<urlset><url><loc>${FOUNDATIONS}</loc></url></urlset>`)
          : page(404, ""),
      listItems: async (): Promise<Array<ItemRecord>> => [
        {
          id: "item-foundations",
          key: "paste/foundations.md",
          metadata: { content_hash: hash, source_url: FOUNDATIONS, system: "paste" },
        },
      ],
      upload: async () => {
        throw new Error("unchanged page must not be uploaded");
      },
    };

    const enqueued = await conveyorTick(env, new Date(NOW), { ...deps, limit: 0 });
    const rows = (await new UrlQueue(db).list()).filter((row) => row.url === FOUNDATIONS);

    expect(rows.map((row) => row.op)).toEqual(["fetch"]);
    expect(enqueued?.appended).toBe(4);
    expect(fetched).toEqual([]);

    await conveyorTick(env, new Date(Date.parse(NOW) + 60_000), { ...deps, limit: 20 });
    expect(fetched).toEqual([FOUNDATIONS]);
  });

  it("enqueues every known page on a weekly refresh, and an unchanged page uploads nothing", async () => {
    const db = memoryD1();
    const kv = memoryKV();

    const { env } = envWithIndex([], true, {
      CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_API_TOKEN: "token",
      INDEX: kv,
      PAGE_QUEUE: db,
    });

    const body = "stable";
    const hash = contentHash(body);
    const seededAt = new Date(Date.parse(NOW) - REFRESH_MS - 1000).toISOString();

    for (const id of SYSTEM_IDS) {
      await db
        .prepare("INSERT INTO system_mark (system_id, last_discovered) VALUES (?, ?)")
        .bind(id, seededAt)
        .run();
    }

    const items: Array<ItemRecord> = SYSTEM_IDS.map((id) => ({
      id: `item-${id}`,
      key: `${id}/page.md`,
      metadata: {
        content_hash: hash,
        source_url: seedById(id).startUrl,
        system: id,
      },
    }));

    const pageFetches: Array<string> = [];
    const deleted: Array<string> = [];

    const report = await conveyorTick(env, new Date(NOW), {
      deletePage: async (_systemId, url) => {
        deleted.push(url);
      },
      fetchPage: async (url) => {
        pageFetches.push(url);

        return page(200, body);
      },
      fetchText: async () => page(404, ""),
      limit: 80,
      listItems: async () => items,
      upload: async () => {
        throw new Error("unchanged page must not be uploaded");
      },
    });

    expect(pageFetches.length).toBe(SYSTEM_IDS.length);
    expect(deleted).toEqual([]);
    expect(report?.indexed).toBe(0);
    expect(report?.unchanged).toBe(SYSTEM_IDS.length);
    expect(report?.failed).toBe(0);
    expect(report?.deleted).toBe(0);
    expect(report?.depth).toBe(0);
    expect(
      await db
        .prepare("SELECT COUNT(*) AS n FROM queue WHERE error IS NOT NULL")
        .first<{ n: number }>(),
    ).toEqual({
      n: 0,
    });
  });

  it("continues a sitemap across ticks while a queued page still drains", async () => {
    const db = memoryD1();
    const kv = memoryKV();

    const { env } = envWithIndex([], true, {
      CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_API_TOKEN: "token",
      INDEX: kv,
      PAGE_QUEUE: db,
    });

    for (const id of SYSTEM_IDS) {
      await db
        .prepare("INSERT INTO system_mark (system_id, last_discovered) VALUES (?, ?)")
        .bind(id, NOW)
        .run();
    }

    const pageQueue = new UrlQueue(db);
    const indexUrl = "https://primer.style/sitemap_index.xml";
    const childA = "https://primer.style/sitemap-a.xml";
    const childB = "https://primer.style/sitemap-b.xml";
    const pageB = "https://primer.style/components";
    await pageQueue.enqueue(
      [
        { op: "fetch", systemId: "primer", url: ABOUT },
        { op: "sitemap", systemId: "primer", url: indexUrl },
        { op: "fetch", systemId: "primer", url: pageB },
      ],
      clock(Date.parse(NOW) - 60_000),
    );
    const textCalls: Array<string> = [];
    const pageCalls: Array<string> = [];

    const deps = {
      deletePage: async () => undefined,
      fetchPage: async (url: string) => {
        pageCalls.push(url);

        return page(200, `body ${url}`);
      },
      fetchText: async (url: string) => {
        textCalls.push(url);

        if (url === indexUrl) {
          return page(
            200,
            `<sitemapindex><sitemap><loc>${childA}</loc></sitemap><sitemap><loc>${childB}</loc></sitemap></sitemapindex>`,
          );
        }

        if (url === childA) {
          return page(200, `<urlset><url><loc>${ABOUT}</loc></url></urlset>`);
        }

        return page(404, "");
      },
      limit: 1,
      listItems: async (): Promise<Array<ItemRecord>> => [],
      upload: async () => undefined,
    };

    const tick = (offsetMs: number) =>
      conveyorTick(env, new Date(Date.parse(NOW) + offsetMs), deps);

    const first = await tick(0);
    expect(pageCalls).toEqual([ABOUT]);
    expect(textCalls).toEqual([]);
    expect(first?.indexed).toBe(1);
    expect((await pageQueue.list()).map((row) => row.url)).toEqual([indexUrl, pageB]);

    await tick(60_000);
    expect(textCalls).toEqual([indexUrl]);
    expect(pageCalls).toEqual([ABOUT]);
    expect((await pageQueue.list()).map((row) => row.url)).toEqual([pageB, childA, childB]);

    const third = await tick(120_000);
    expect(pageCalls).toEqual([ABOUT, pageB]);
    expect(textCalls).toEqual([indexUrl]);
    expect(third?.indexed).toBe(1);
    expect((await pageQueue.list()).map((row) => row.url)).toEqual([childA, childB]);

    await tick(180_000);
    expect(textCalls).toEqual([indexUrl, childA]);
    expect((await pageQueue.list()).map((row) => row.url)).toEqual([childB, ABOUT]);
  });

  it("crawls pending page_work that discover already marked", async () => {
    const db = memoryD1();
    const kv = memoryKV();

    const { env } = envWithIndex([], true, {
      CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_API_TOKEN: "token",
      INDEX: kv,
      PAGE_QUEUE: db,
    });

    for (const id of SYSTEM_IDS) {
      await db
        .prepare("INSERT INTO system_mark (system_id, last_discovered) VALUES (?, ?)")
        .bind(id, NOW)
        .run();
    }

    await db
      .prepare(
        "INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts) VALUES (?, ?, 'seed', 'pending', ?, 0)",
      )
      .bind("primer", ABOUT, "2026-10-29T17:00:00.000Z")
      .run();
    await writeStatus(env, {
      ...emptyStatus(false),
      finishedAt: null,
      startedAt: "2026-10-19T17:00:00.000Z",
      state: "running",
      trigger: "deploy-drift",
      workflowId: "discover-deploy-drift-patternfly",
    });
    const fetched: Array<string> = [];

    const report = await conveyorTick(env, new Date(NOW), {
      deletePage: async () => undefined,
      fetchPage: async (url) => {
        fetched.push(url);

        return page(200, `body ${url}`);
      },
      fetchText: async () => page(404, ""),
      limit: 5,
      listItems: async () => [],
      upload: async () => undefined,
    });

    const status = await readStatus(env);
    const primer = status.freshness.find((row) => row.system === "primer");
    expect(fetched).toContain(ABOUT);
    expect(report?.failed).toBe(0);
    expect(status.queue).toMatchObject({ claimed: 0, failed: 0, pending: 0 });
    expect(primer).toMatchObject({ lastCrawled: NOW, pending: 0 });
    expect(status.discover).toBeNull();
    expect(status.state).toBe("ok");
  });

  it("records a page_work failure after MAX_ATTEMPTS fetches of 500", async () => {
    const db = memoryD1();
    const kv = memoryKV();

    const { env } = envWithIndex([], true, {
      CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_API_TOKEN: "token",
      INDEX: kv,
      PAGE_QUEUE: db,
    });

    for (const id of SYSTEM_IDS) {
      await db
        .prepare("INSERT INTO system_mark (system_id, last_discovered) VALUES (?, ?)")
        .bind(id, NOW)
        .run();
    }

    await db
      .prepare(
        "INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts) VALUES (?, ?, 'seed', 'pending', ?, 0)",
      )
      .bind("primer", ABOUT, "2026-10-27T00:00:00.000Z")
      .run();

    const deps = {
      deletePage: async () => undefined,
      fetchPage: async () => page(500, ""),
      fetchText: async () => page(404, ""),
      limit: 5,
      listItems: async (): Promise<Array<ItemRecord>> => [],
      upload: async () => undefined,
    };

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      await conveyorTick(env, new Date(Date.parse(NOW) + attempt * 60_000), deps);
    }

    const row = await db
      .prepare("SELECT status, attempts, error FROM page_work WHERE url = ?")
      .bind(ABOUT)
      .first<{ attempts: number; error: string | null; status: string }>();

    const status = await readStatus(env);
    const primer = status.freshness.find((entry) => entry.system === "primer");
    expect(row).toEqual({ attempts: MAX_ATTEMPTS, error: "fetch failed 500", status: "failed" });
    expect(status.queue.failed).toBe(1);
    expect(primer).toMatchObject({ failed: 1, pending: 0 });
  });

  it("drops a queue-only row after MAX_ATTEMPTS fetches of 403", async () => {
    const db = memoryD1();
    const pageQueue = new UrlQueue(db);
    await pageQueue.enqueue([{ op: "fetch", systemId: "primer", url: ABOUT }], clock());

    const fail = async () => {
      await consumeQueue({
        clock: clock(Date.parse(NOW) + 1000),
        deletePage: async () => undefined,
        fetchPage: async () => page(403, ""),
        knownHashes: new Map(),
        knownUrls: new Set(),
        limit: 5,
        now: NOW,
        pages: db,
        queue: pageQueue,
        upload: async () => undefined,
      });
    };

    for (let attempt = 0; attempt < MAX_ATTEMPTS - 1; attempt += 1) {
      await fail();
    }

    expect((await pageQueue.list()).map((row) => row.url)).toEqual([ABOUT]);
    await fail();
    expect(await pageQueue.list()).toEqual([]);
    expect(
      await db.prepare("SELECT url FROM page_work WHERE url = ?").bind(ABOUT).first(),
    ).toBeNull();
  });

  it("clears seen sitemap rows when one sitemap succeeds and another caps out", async () => {
    const db = memoryD1();
    const pageQueue = new UrlQueue(db);
    const done = "https://primer.style/sitemap.xml";
    const stuck = "https://primer.style/sitemap_index.xml";
    await pageQueue.enqueue(
      [
        { op: "sitemap", systemId: "primer", url: done },
        { op: "sitemap", systemId: "primer", url: stuck },
      ],
      clock(),
    );

    const drain = async () => {
      await consumeQueue({
        clock: clock(Date.parse(NOW) + 1000),
        deletePage: async () => undefined,
        fetchPage: async () => page(200, "page"),
        fetchText: async (url) => (url === stuck ? page(403, "") : page(200, "<urlset></urlset>")),
        knownHashes: new Map(),
        knownUrls: new Set(),
        limit: 5,
        now: NOW,
        pages: db,
        queue: pageQueue,
        upload: async () => undefined,
      });
    };

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      await drain();
    }

    expect(await db.prepare("SELECT url FROM queue WHERE op = 'seen'").all()).toEqual({
      results: [],
    });
    expect(
      await pageQueue.enqueue([{ op: "sitemap", systemId: "primer", url: done }], clock()),
    ).toBe(1);
  });

  it("stays retryable when one refresh fails after the page had already used its attempts", async () => {
    const db = memoryD1();
    const url = "https://primer.style/product/components/progress-bar";
    await db
      .prepare(
        `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts, last_indexed)
				 VALUES ('primer', ?, 'seed', 'done', ?, ?, ?)`,
      )
      .bind(url, "2026-10-01T00:00:00.000Z", MAX_ATTEMPTS, "2026-10-01T00:00:00.000Z")
      .run();
    const pageQueue = new UrlQueue(db);

    const fetched = async (status: number) => {
      await pageQueue.enqueue([{ op: "fetch", systemId: "primer", url }], clock());
      await consumeQueue({
        clock: clock(Date.parse(NOW) + 1000),
        deletePage: async () => undefined,
        fetchPage: async () => page(status, "Progress bar"),
        knownHashes: new Map(),
        knownUrls: new Set(),
        limit: 5,
        now: NOW,
        pages: db,
        queue: pageQueue,
        upload: async () => undefined,
      });
    };

    await fetched(200);
    await fetched(500);
    expect(
      await db
        .prepare("SELECT status, attempts FROM page_work WHERE url = ?")
        .bind(url)
        .first<{ attempts: number; status: string }>(),
    ).toEqual({ attempts: 1, status: "pending" });
  });

  it("keeps the prior lastIndexed when the page is unchanged", async () => {
    const db = memoryD1();
    const kv = memoryKV();

    const { env } = envWithIndex([], true, {
      CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_API_TOKEN: "token",
      INDEX: kv,
      PAGE_QUEUE: db,
    });

    const prior = "2026-10-01T00:00:00.000Z";
    const body = "stable page";
    const hash = contentHash(body);

    for (const id of SYSTEM_IDS) {
      await db
        .prepare("INSERT INTO system_mark (system_id, last_discovered) VALUES (?, ?)")
        .bind(id, NOW)
        .run();
    }

    await db
      .prepare(
        `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts, last_indexed)
				 VALUES (?, ?, 'seed', 'pending', ?, 0, ?)`,
      )
      .bind("primer", ABOUT, "2026-10-27T00:00:00.000Z", prior)
      .run();
    await conveyorTick(env, new Date(NOW), {
      deletePage: async () => undefined,
      fetchPage: async () => page(200, body),
      fetchText: async () => page(404, ""),
      limit: 5,
      listItems: async (): Promise<Array<ItemRecord>> => [
        {
          id: "item-primer",
          key: "primer/about.md",
          metadata: { content_hash: hash, source_url: ABOUT, system: "primer" },
        },
      ],
      upload: async () => {
        throw new Error("unchanged page must not be uploaded");
      },
    });
    const status = await readStatus(env);
    const primer = status.freshness.find((entry) => entry.system === "primer");
    expect(primer).toMatchObject({ lastCrawled: NOW, lastIndexed: prior });
  });

  it("replaces a stale hitLimit result when that system's drain is idle", async () => {
    const db = memoryD1();
    const kv = memoryKV();

    const { env } = envWithIndex([], true, {
      CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_API_TOKEN: "token",
      INDEX: kv,
      PAGE_QUEUE: db,
      STATUS_TOKEN: "test-status-token",
    });

    await markDiscovered(db);
    await insertDonePages(db, "paste", 372, (i) => `https://paste-dsys.com/p/${i}`);
    await db
      .prepare(
        `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts)
				 VALUES ('primer', 'https://primer.style/a', 'seed', 'pending', ?, 0),
				        ('primer', 'https://primer.style/b', 'seed', 'pending', ?, 0)`,
      )
      .bind(NOW, NOW)
      .run();
    await writeStatus(env, {
      ...emptyStatus(false),
      finishedAt: "2026-10-07T20:00:00.000Z",
      state: "ok",
      systems: [stalePaste(), staleResult("primer")],
    });

    await conveyorTick(env, new Date(NOW), idleTickDeps());

    const status = await readStatus(env);
    const paste = status.systems.find((entry) => entry.system === "paste");
    const primer = status.systems.find((entry) => entry.system === "primer");
    expect(paste).toMatchObject({ hitLimit: false, indexed: 0, keptPrevious: true, usable: 0 });
    expect(paste?.incomplete).not.toBe(true);
    expect(primer).toMatchObject({ hitLimit: true });
    const html = await statusHtml(env);
    expect(phaseOf(html, "paste")).toBe("live");
    expect(phaseOf(html, "primer")).toBe("mid-fill");
    expect(html).toContain(">372<");

    await conveyorTick(env, new Date(NOW), idleTickDeps());
    const again = await readStatus(env);
    expect(again.systems.find((entry) => entry.system === "paste")).toMatchObject({
      hitLimit: false,
    });
    expect(phaseOf(await statusHtml(env), "paste")).toBe("live");
  });

  it("clears incomplete and a legacy cap error when the drain is idle", async () => {
    const db = memoryD1();
    const kv = memoryKV();

    const { env } = envWithIndex([], true, {
      CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_API_TOKEN: "token",
      INDEX: kv,
      PAGE_QUEUE: db,
      STATUS_TOKEN: "test-status-token",
    });

    await markDiscovered(db);
    await insertDonePages(db, "paste", 2, (i) => `https://paste-dsys.com/p/${i}`);
    await writeStatus(env, {
      ...emptyStatus(false),
      finishedAt: "2026-10-07T20:00:00.000Z",
      state: "ok",
      systems: [{ ...stalePaste(), error: "crawl hit the 500 page limit", incomplete: true }],
    });

    await conveyorTick(env, new Date(NOW), idleTickDeps());

    const paste = (await readStatus(env)).systems.find((entry) => entry.system === "paste");
    expect(paste).toMatchObject({ hitLimit: false, indexed: 0, keptPrevious: true, usable: 0 });
    expect(paste?.incomplete).toBeUndefined();
    expect(paste?.error).toBeUndefined();
    expect(phaseOf(await statusHtml(env), "paste")).toBe("live");
  });

  it("stores an incomplete result when the drain hits the runaway ceiling", async () => {
    const db = memoryD1();
    const kv = memoryKV();

    const { env } = envWithIndex([], true, {
      CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_API_TOKEN: "token",
      INDEX: kv,
      PAGE_QUEUE: db,
      STATUS_TOKEN: "test-status-token",
    });

    await markDiscovered(db);
    await insertDonePages(db, "paste", CRAWL_RUNAWAY_PAGES, (i) => `https://paste-dsys.com/p/${i}`);
    await writeStatus(env, {
      ...emptyStatus(false),
      finishedAt: "2026-10-07T20:00:00.000Z",
      state: "ok",
      systems: [{ ...stalePaste(), hitLimit: false, indexed: 372, keptPrevious: false }],
    });

    await conveyorTick(env, new Date(NOW), idleTickDeps());

    const status = await readStatus(env);
    const paste = status.systems.find((entry) => entry.system === "paste");
    expect(paste).toMatchObject({ hitLimit: true, incomplete: true });
    expect(phaseOf(await statusHtml(env), "paste")).toBe("incomplete");

    await conveyorTick(env, new Date(NOW), idleTickDeps());
    const again = await readStatus(env);
    const kept = again.systems.find((entry) => entry.system === "paste");
    expect(kept).toMatchObject({ hitLimit: true, incomplete: true });
    expect(phaseOf(await statusHtml(env), "paste")).toBe("incomplete");
  });
});

function stalePaste(): SystemReindexResult {
  return staleResult("paste");
}

function staleResult(system: SystemId): SystemReindexResult {
  return {
    crawl: { disallowed: 0, errored: 0, finished: 533, skipped: 0, total: 533 },
    hitLimit: true,
    indexed: 0,
    keptPrevious: true,
    startUrl: seedById(system).startUrl,
    system,
    usable: 0,
  };
}

async function markDiscovered(db: D1Database): Promise<void> {
  for (const id of SYSTEM_IDS) {
    await db
      .prepare("INSERT INTO system_mark (system_id, last_discovered) VALUES (?, ?)")
      .bind(id, NOW)
      .run();
  }
}

async function insertDonePages(
  db: D1Database,
  system: SystemId,
  count: number,
  urlFor: (index: number) => string,
): Promise<void> {
  const chunk = 400;

  for (let start = 0; start < count; start += chunk) {
    const values: Array<string> = [];
    const end = Math.min(count, start + chunk);

    for (let i = start; i < end; i += 1) {
      values.push(`('${system}','${urlFor(i)}','reindex','done','${NOW}',0,'${NOW}','${NOW}')`);
    }

    await db.exec(
      `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts, last_crawled, last_indexed) VALUES ${values.join(",")}`,
    );
  }
}

function idleTickDeps() {
  return {
    deletePage: async () => undefined,
    fetchPage: async () => page(200, "body"),
    fetchText: async () => page(404, ""),
    limit: 1,
    listItems: async (): Promise<Array<ItemRecord>> => [],
    upload: async () => undefined,
  };
}

async function statusHtml(env: Parameters<typeof worker.fetch>[1]): Promise<string> {
  const response = await worker.fetch(
    new Request("https://example.test/status", {
      headers: { authorization: "Bearer test-status-token" },
    }),
    env,
  );

  expect(response.status).toBe(200);

  return response.text();
}

function phaseOf(html: string, system: string): string {
  const match = html.match(new RegExp(`<tr data-system="${system}" data-phase="([^"]+)"`));

  return match?.[1] ?? "";
}
