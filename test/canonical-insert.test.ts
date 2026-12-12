import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { seedById } from "../src/config/seed.ts";
import { SYSTEM_IDS } from "../src/config/types.ts";
import { admittedUrl } from "../src/crawl/links.ts";
import {
  applyRefresh,
  consumeQueue,
  conveyorTick,
  type FetchedPage,
} from "../src/index/conveyor.ts";
import { UrlQueue } from "../src/index/url-queue.ts";
import { databaseAsD1, memoryD1 } from "./helpers/d1.ts";
import { envWithIndex, memoryKV } from "./helpers/index-env.ts";

const NOW = "2026-10-30T00:10:54.000Z";

const BUTTON = "https://primer.style/product/button";

const BUTTON_SLASH = `${BUTTON}/`;

const BUTTON_QUERY = `${BUTTON}?view=1`;

const BUTTON_HASH = `${BUTTON}#usage`;

const PASCAL = "https://primer.style/Product/Button";

const LOOKBOOK = "https://primer.style/view-components/lookbook/inspect/primer/button";

const LOOKBOOK_LIST = "https://primer.style/view-components/components/button/_list";

const OCTICON = "https://primer.style/octicons/icon/shield-lock-24";

const DOCS = "https://primer.style/product/contribute/design/";

const USWDS = "https://designsystem.digital.gov/components/button";

afterEach(() => {
  vi.restoreAllMocks();
});

function clock(ms = Date.parse(NOW)) {
  return { ms };
}

function page(status: number, body: string): FetchedPage {
  return { body, status };
}

describe("canonical inserts", () => {
  it("stores one queue row when the same page is slashed, queried, or anchored", async () => {
    const pageQueue = new UrlQueue(memoryD1());
    await pageQueue.enqueue(
      [BUTTON_SLASH, BUTTON_QUERY, BUTTON_HASH, PASCAL].map((url) => ({
        op: "fetch" as const,
        systemId: "primer" as const,
        url,
      })),
      clock(),
    );
    expect((await pageQueue.list()).map((row) => row.url).sort()).toEqual([BUTTON, PASCAL].sort());
  });

  it("stores sitemap index locs without a query or a trailing slash", async () => {
    const pageQueue = new UrlQueue(memoryD1());
    const index = "https://primer.style/sitemap_index.xml";
    await pageQueue.enqueue([{ op: "sitemap", systemId: "primer", url: index }], clock());
    await consumeQueue({
      clock: clock(),
      deletePage: async () => undefined,
      fetchPage: async () => page(200, "page"),
      fetchText: async () =>
        page(
          200,
          `<sitemapindex><sitemap><loc>https://primer.style/child.xml?from=index</loc></sitemap><sitemap><loc>https://primer.style/nested/</loc></sitemap></sitemapindex>`,
        ),
      knownHashes: new Map(),
      knownUrls: new Set(),
      limit: 5,
      now: NOW,
      queue: pageQueue,
      upload: async () => undefined,
    });
    const urls = (await pageQueue.list()).map((row) => row.url);
    expect(urls).toContain("https://primer.style/child.xml");
    expect(urls).toContain("https://primer.style/nested");
    expect(urls.some((url) => url.includes("?") || url.endsWith("nested/"))).toBe(false);
  });

  it("does not re-admit a slash twin or an excluded primer path on refresh", async () => {
    const db = memoryD1();
    const pageQueue = new UrlQueue(db);
    await pageQueue.enqueue([{ op: "fetch", systemId: "primer", url: BUTTON }], clock());
    await applyRefresh({
      clock: clock(),
      known: [BUTTON_SLASH, LOOKBOOK, LOOKBOOK_LIST, OCTICON, DOCS],
      pages: db,
      queue: pageQueue,
      seed: seedById("primer"),
      systemId: "primer",
    });
    expect((await pageQueue.list()).map((row) => row.url).sort()).toEqual(
      [
        BUTTON,
        "https://primer.style/product/contribute/design",
        "https://primer.style/robots.txt",
        "https://primer.style/sitemap.xml",
        "https://primer.style/sitemap_index.xml",
      ].sort(),
    );
  });

  it("copies a canonical pending row and keeps the earlier queue enqueued_at", async () => {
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

    const earlier = "2026-10-20T00:00:00.000Z";
    const insertedAt = "2026-10-25T06:15:00.000Z";
    const govuk = "https://design-system.service.gov.uk/components/button";
    await db
      .prepare(
        "INSERT INTO queue (url, system_id, enqueued_at, op) VALUES (?, 'primer', ?, 'fetch')",
      )
      .bind(BUTTON, earlier)
      .run();

    for (const [systemId, url] of [
      ["primer", BUTTON],
      ["govuk", govuk],
      ["uswds", USWDS],
    ] as const) {
      await db
        .prepare(
          `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts)
					 VALUES (?, ?, 'seed', 'pending', ?, 0)`,
        )
        .bind(systemId, url, insertedAt)
        .run();
    }

    await conveyorTick(env, new Date(NOW), {
      deadlineMs: Date.parse(NOW) - 1,
      listItems: async () => [],
    });

    const queued = await db
      .prepare("SELECT system_id, url, enqueued_at FROM queue ORDER BY system_id, url")
      .all<{ enqueued_at: string; system_id: string; url: string }>();

    expect(queued.results).toEqual([
      { enqueued_at: insertedAt, system_id: "govuk", url: govuk },
      { enqueued_at: earlier, system_id: "primer", url: BUTTON },
      { enqueued_at: insertedAt, system_id: "uswds", url: USWDS },
    ]);
  });

  it("admits primer docs and rejects the lookbook and octicon icon pages", () => {
    const primer = seedById("primer");
    expect(admittedUrl("https://primer.style/product/contribute/design/", primer)).toBe(
      "https://primer.style/product/contribute/design",
    );
    expect(admittedUrl("https://primer.style/brand/visual-assets", primer)).toBe(
      "https://primer.style/brand/visual-assets",
    );
    expect(admittedUrl("https://primer.style/foundations/icons", primer)).toBe(
      "https://primer.style/foundations/icons",
    );
    expect(admittedUrl("https://primer.style/accessibility/keyboard", primer)).toBe(
      "https://primer.style/accessibility/keyboard",
    );
    expect(admittedUrl(LOOKBOOK, primer)).toBeNull();
    expect(admittedUrl(LOOKBOOK_LIST, primer)).toBeNull();
    expect(admittedUrl(OCTICON, primer)).toBeNull();
    expect(admittedUrl(PASCAL, primer)).toBe(PASCAL);
  });

  it("removes an indexed excluded primer page from search and page_copy after the migration and a tick", async () => {
    const indexed = "https://primer.style/view-components/lookbook/inspect/button";
    const keyed = "https://primer.style/octicons/icon/shield-lock-24";
    const pendingOnly = "https://primer.style/view-components/lookbook/preview/button";
    const sqlite = new DatabaseSync(":memory:");
    const migrationDir = join(import.meta.dirname, "../migrations");

    const migrations = readdirSync(migrationDir)
      .filter((name) => name.endsWith(".sql"))
      .sort();

    for (const name of migrations) {
      if (name >= "0019") {
        break;
      }

      sqlite.exec(readFileSync(join(migrationDir, name), "utf8"));
    }

    const insertPage = sqlite.prepare(
      `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts, last_indexed)
			 VALUES ('primer', ?, 'seed', 'done', '2026-10-01T00:00:00.000Z', 0, ?)`,
    );

    insertPage.run(indexed, "2026-10-01T00:00:00.000Z");
    sqlite
      .prepare(
        `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts, item_key)
				 VALUES ('primer', ?, 'seed', 'done', '2026-10-01T00:00:00.000Z', 0, 'primer/page/icon.md')`,
      )
      .run(keyed);
    sqlite
      .prepare(
        `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts)
				 VALUES ('primer', ?, 'seed', 'pending', '2026-10-01T00:00:00.000Z', 0)`,
      )
      .run(pendingOnly);

    const insertCopy = sqlite.prepare(
      "INSERT INTO page_copy (url, system_id, content_hash) VALUES (?, 'primer', ?)",
    );

    insertCopy.run(indexed, "hash-lookbook");
    insertCopy.run(keyed, "hash-icon");

    for (const name of migrations) {
      if (name < "0019") {
        continue;
      }

      sqlite.exec(readFileSync(join(migrationDir, name), "utf8"));
    }

    const db = databaseAsD1(sqlite);

    for (const id of SYSTEM_IDS) {
      await db
        .prepare("INSERT INTO system_mark (system_id, last_discovered) VALUES (?, ?)")
        .bind(id, NOW)
        .run();
    }

    const deleted: Array<string> = [];
    const itemsRest = await import("../src/index/items-rest.ts");
    vi.spyOn(itemsRest, "deleteItem").mockImplementation(async (_auth, itemId) => {
      deleted.push(itemId);
    });
    const kv = memoryKV();

    const { env } = envWithIndex([], true, {
      CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_API_TOKEN: "token",
      INDEX: kv,
      PAGE_QUEUE: db,
    });

    await conveyorTick(env, new Date(NOW), {
      listItems: async () => [
        {
          id: "item-lookbook",
          key: "primer/page/lookbook.md",
          metadata: {
            content_hash: "hash-lookbook",
            source_url: indexed,
            system: "primer",
          },
        },
        {
          id: "item-icon",
          key: "primer/page/icon.md",
          metadata: {
            content_hash: "hash-icon",
            source_url: keyed,
            system: "primer",
          },
        },
      ],
    });

    const hashes = await db
      .prepare("SELECT url, content_hash FROM page_copy WHERE url IN (?, ?) ORDER BY url")
      .bind(keyed, indexed)
      .all<{ content_hash: string; url: string }>();

    const kept = await db
      .prepare("SELECT url, status FROM page_work WHERE url IN (?, ?) ORDER BY url")
      .bind(keyed, indexed)
      .all<{ status: string; url: string }>();

    const dropped = await db
      .prepare("SELECT url FROM page_work WHERE url = ?")
      .bind(pendingOnly)
      .first<{ url: string }>();

    expect(deleted.sort()).toEqual(["item-icon", "item-lookbook"]);
    expect(hashes.results).toEqual([
      { content_hash: "", url: keyed },
      { content_hash: "", url: indexed },
    ]);
    expect(kept.results).toEqual([]);
    expect(dropped).toBeNull();
  });
});
