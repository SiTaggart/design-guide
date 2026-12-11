import { describe, expect, it } from "vitest";
import { CRAWL_RUNAWAY_PAGES } from "../src/config/instance.ts";
import { seedById } from "../src/config/seed.ts";
import { SYSTEM_IDS, type SystemId } from "../src/config/types.ts";
import { searchCitations } from "../src/index/ai-search.ts";
import { contentHash } from "../src/index/content-hash.ts";
import { MAX_ATTEMPTS } from "../src/index/page-queue.ts";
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

function clock(ms = Date.parse(NOW)): { ms: number } {
	return { ms };
}

function page(status: number, body: string): FetchedPage {
	return { status, body };
}

async function insertDone(db: ReturnType<typeof memoryD1>, systemId: "paste" | "primer", url: string) {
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
	const removed: string[] = [];
	const report = await consumeQueue({
		queue: pageQueue,
		pages: db,
		now: NOW,
		limit: 5,
		clock: clock(Date.parse(NOW) + 1000),
		knownHashes: new Map(),
		knownUrls: new Set(),
		fetchPage,
		upload: async () => undefined,
		deletePage: async (_systemId, url) => {
			removed.push(url);
		},
	});
	return { removed, report };
}

describe("seed and weekly refresh share one append", () => {
	it("seeding appends the root and the sitemap urls without fetching them", async () => {
		const pageQueue = queue();
		const primer = seedById("primer");
		const urls = await seedSystem({
			queue: pageQueue,
			seed: primer,
			clock: clock(),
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
		const pageQueue = queue();
		const appended = await applyRefresh({
			queue: pageQueue,
			systemId: "primer",
			seed: seedById("primer"),
			known: [PRIMER, ABOUT],
			clock: clock(),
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
				startUrl: primer.startUrl,
				sitemapLocs: [ABOUT],
				pageLinks: [],
				admit: (url) => admittedUrl(url, primer),
			}),
		).toEqual([PRIMER, ABOUT]);
	});
});

describe("queue consumer", () => {
	it("drains oldest first across systems", async () => {
		const pageQueue = queue();
		const seen: string[] = [];
		await pageQueue.enqueue(
			[
				{ url: PASTE, systemId: "paste", op: "fetch" },
				{ url: PRIMER, systemId: "primer", op: "fetch" },
				{ url: ABOUT, systemId: "primer", op: "fetch" },
			],
			clock(),
		);
		await consumeQueue({
			queue: pageQueue,
			now: NOW,
			limit: 10,
			clock: clock(Date.parse(NOW) + 10_000),
			knownHashes: new Map(),
			knownUrls: new Set(),
			fetchPage: async (url) => {
				seen.push(url);
				return page(200, `body ${url}`);
			},
			upload: async () => undefined,
			deletePage: async () => undefined,
		});
		expect(seen).toEqual([PASTE, PRIMER, ABOUT]);
		expect(await pageQueue.depth()).toBe(0);
		expect(await pageQueue.errorCount()).toBe(0);
	});

	it("writes no embedding when the hash matches, and uploads when it does not", async () => {
		const pageQueue = queue();
		const same = "unchanged page";
		const hash = contentHash(same);
		await pageQueue.enqueue([{ url: PRIMER, systemId: "primer", op: "fetch" }], clock());
		const uploads: string[] = [];
		await consumeQueue({
			queue: pageQueue,
			now: NOW,
			limit: 5,
			clock: clock(Date.parse(NOW) + 1000),
			knownHashes: new Map([[`primer\0${PRIMER}`, hash]]),
			knownUrls: new Set([`primer\0${PRIMER}`]),
			fetchPage: async () => page(200, same),
			upload: async () => {
				uploads.push("upload");
			},
			deletePage: async () => undefined,
		});
		expect(uploads).toEqual([]);
		expect(await pageQueue.depth()).toBe(0);

		await pageQueue.enqueue([{ url: ABOUT, systemId: "primer", op: "fetch" }], clock());
		await consumeQueue({
			queue: pageQueue,
			now: NOW,
			limit: 5,
			clock: clock(Date.parse(NOW) + 2000),
			knownHashes: new Map([[`primer\0${ABOUT}`, hash]]),
			knownUrls: new Set(),
			fetchPage: async () => page(200, "changed page"),
			upload: async (_row, markdown) => {
				uploads.push(markdown);
			},
			deletePage: async () => undefined,
		});
		expect(uploads).toEqual(["changed page"]);
	});

	it("keeps the row when deleting the old copy fails, including a matching hash", async () => {
		const pageQueue = queue();
		const same = "unchanged page";
		const hash = contentHash(same);
		await pageQueue.enqueue(
			[
				{ url: PRIMER, systemId: "primer", op: "fetch" },
				{ url: ABOUT, systemId: "primer", op: "fetch" },
			],
			clock(),
		);
		const uploads: string[] = [];
		await consumeQueue({
			queue: pageQueue,
			now: NOW,
			limit: 1,
			clock: clock(Date.parse(NOW) + 60_000),
			knownHashes: new Map([[`primer\0${PRIMER}`, hash]]),
			knownUrls: new Set([`primer\0${PRIMER}`]),
			fetchPage: async () => page(200, same),
			upload: async () => {
				uploads.push("upload");
			},
			deletePage: async () => undefined,
			retain: async () => {
				throw new Error("old copy delete failed");
			},
		});
		expect(uploads).toEqual([]);
		const afterMatch = await pageQueue.list();
		const matching = afterMatch.find((row) => row.url === PRIMER);
		const stillQueued = afterMatch.find((row) => row.url === ABOUT);
		expect(matching?.error).toBe("old copy delete failed");
		expect(Date.parse(matching?.enqueuedAt ?? NOW)).toBeGreaterThan(Date.parse(stillQueued?.enqueuedAt ?? NOW));

		await consumeQueue({
			queue: pageQueue,
			now: NOW,
			limit: 1,
			clock: clock(Date.parse(NOW) + 120_000),
			knownHashes: new Map([[`primer\0${ABOUT}`, "previous"]]),
			knownUrls: new Set([`primer\0${ABOUT}`]),
			fetchPage: async (url) => page(200, url === ABOUT ? "changed page" : same),
			upload: async (_row, markdown) => {
				uploads.push(markdown);
			},
			deletePage: async () => undefined,
			retain: async () => {
				throw new Error("old copy delete failed");
			},
		});
		expect(uploads).toEqual(["changed page"]);
		const changed = (await pageQueue.list()).find((row) => row.url === ABOUT);
		expect(changed?.error).toBe("old copy delete failed");
		expect(await pageQueue.depth()).toBe(2);
	});

	it("removes a deleted page and a 404, and a failed fetch does not stop the next row", async () => {
		const pageQueue = queue();
		const removed: string[] = [];
		await pageQueue.enqueue(
			[
				{ url: ABOUT, systemId: "primer", op: "delete" },
				{ url: PRIMER, systemId: "primer", op: "fetch" },
				{ url: PASTE, systemId: "paste", op: "fetch" },
			],
			clock(),
		);
		const seen: string[] = [];
		await consumeQueue({
			queue: pageQueue,
			now: NOW,
			limit: 10,
			clock: clock(Date.parse(NOW) + 5000),
			knownHashes: new Map(),
			knownUrls: new Set(),
			fetchPage: async (url) => {
				seen.push(url);
				if (url === PRIMER) {
					throw new Error("primer down");
				}
				return page(404, "");
			},
			upload: async () => undefined,
			deletePage: async (_systemId, url) => {
				removed.push(url);
			},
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
		await pageQueue.enqueue([{ url, systemId: "primer", op: "delete" }], clock());
		await consumeQueue({
			queue: pageQueue,
			pages: db,
			now: NOW,
			limit: 5,
			clock: clock(Date.parse(NOW) + 1000),
			knownHashes: new Map(),
			knownUrls: new Set(),
			fetchPage: async () => page(200, "unused"),
			upload: async () => undefined,
			deletePage: async () => undefined,
		});
		expect(await db.prepare("SELECT url FROM page_work WHERE url = ?").bind(url).first()).toBeNull();
		expect(
			await db.prepare("SELECT content_hash FROM page_copy WHERE url = ?").bind(url).first<{ content_hash: string }>(),
		).toEqual({ content_hash: "" });
		const { env } = envWithIndex(
			[
				{
					text: "Inspect the button in the lookbook.",
					scoring_details: { vector_score: 0.91 },
					item: {
						key: "primer/page/lookbook.md",
						metadata: {
							system: "primer",
							source: "Primer",
							source_url: url,
							content_hash: "hash-lookbook",
						},
					},
				},
			],
			true,
			{ PAGE_QUEUE: db },
		);
		expect(await searchCitations(env, { query: "button", k: 3 })).toEqual({ results: [] });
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
		await pageQueue.enqueue([{ url, systemId: "primer", op: "delete" }], clock());
		await consumeQueue({
			queue: pageQueue,
			pages: db,
			now: NOW,
			limit: 5,
			clock: clock(Date.parse(NOW) + 1000),
			knownHashes: new Map(),
			knownUrls: new Set(),
			fetchPage: async () => page(200, "unused"),
			upload: async () => undefined,
			deletePage: async () => {
				throw new Error("item delete failed item-1: overloaded");
			},
		});
		expect(
			await db
				.prepare("SELECT status, attempts FROM page_work WHERE url = ?")
				.bind(url)
				.first<{ status: string; attempts: number }>(),
		).toEqual({ status: "pending", attempts: 1 });
		const left = await pageQueue.list();
		expect(left.map((row) => ({ url: row.url, op: row.op, error: row.error }))).toEqual([
			{ url, op: "delete", error: "item delete failed item-1: overloaded" },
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
				{ url: FOUNDATIONS, systemId: "paste", op: "fetch" },
				{ url: RETIRED, systemId: "paste", op: "fetch" },
			],
			clock(),
		);
		const { removed, report } = await crawlFetched(db, pageQueue, async (url) =>
			page(url === RETIRED ? 410 : 404, ""),
		);
		expect(removed).toEqual([FOUNDATIONS, RETIRED]);
		expect(report).toMatchObject({ deleted: 2, failed: 0, indexed: 0 });
		expect(await pageQueue.depth()).toBe(0);
		expect(await db.prepare("SELECT status, COUNT(*) AS n FROM page_work GROUP BY status").all()).toEqual({
			results: [],
		});
		for (const url of [FOUNDATIONS, RETIRED]) {
			expect(await db.prepare("SELECT url FROM page_work WHERE url = ?").bind(url).first()).toBeNull();
			expect(
				await db.prepare("SELECT content_hash FROM page_copy WHERE url = ?").bind(url).first<{ content_hash: string }>(),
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
				{ url: ABOUT, systemId: "primer", op: "fetch" },
				{ url: slow, systemId: "primer", op: "fetch" },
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
		expect(await db.prepare("SELECT status, COUNT(*) AS n FROM page_work GROUP BY status").all()).toEqual({
			results: [{ status: "pending", n: 2 }],
		});
		expect(
			await db
				.prepare("SELECT status, attempts, error FROM page_work WHERE url = ?")
				.bind(ABOUT)
				.first<{ status: string; attempts: number; error: string }>(),
		).toEqual({ status: "pending", attempts: 1, error: "fetch failed 500" });
		expect(
			await db
				.prepare("SELECT status, attempts, error FROM page_work WHERE url = ?")
				.bind(slow)
				.first<{ status: string; attempts: number; error: string }>(),
		).toEqual({ status: "pending", attempts: 1, error: "fetch timed out" });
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
		await pageQueue.enqueue([{ url: ABOUT, systemId: "primer", op: "fetch" }], clock());
		const { removed, report } = await crawlFetched(db, pageQueue, async () => page(200, "Progress bar"));
		expect(removed).toEqual([]);
		expect(report).toMatchObject({ indexed: 1, deleted: 0, failed: 0 });
		expect(
			await db
				.prepare("SELECT status, attempts, error FROM page_work WHERE url = ?")
				.bind(ABOUT)
				.first<{ status: string; attempts: number; error: string | null }>(),
		).toEqual({ status: "done", attempts: 0, error: null });
		expect(await pageQueue.depth()).toBe(0);
	});

	it("appends a newly found link that is not already known", async () => {
		const pageQueue = queue();
		await pageQueue.enqueue([{ url: PRIMER, systemId: "primer", op: "fetch" }], clock());
		await consumeQueue({
			queue: pageQueue,
			now: NOW,
			limit: 5,
			clock: clock(Date.parse(NOW) + 1000),
			knownHashes: new Map(),
			knownUrls: new Set([`primer\0${ABOUT}`]),
			fetchPage: async () => page(200, `See [about](${ABOUT}) and [components](https://primer.style/components)`),
			upload: async () => undefined,
			deletePage: async () => undefined,
		});
		expect((await pageQueue.list()).map((row) => row.url)).toEqual(["https://primer.style/components"]);
	});

	it("drains a sitemap cycle across ticks", async () => {
		const pageQueue = queue();
		const indexA = "https://primer.style/sitemap-a.xml";
		const indexB = "https://primer.style/sitemap-b.xml";
		await pageQueue.enqueue([{ url: indexA, systemId: "primer", op: "sitemap" }], clock());
		const fetched: string[] = [];
		const shared = clock(Date.parse(NOW) + 60_000);
		for (let tick = 0; tick < 4; tick += 1) {
			await consumeQueue({
				queue: pageQueue,
				now: NOW,
				limit: 1,
				clock: shared,
				knownHashes: new Map(),
				knownUrls: new Set(),
				fetchText: async (url) => {
					fetched.push(url);
					const child = url === indexA ? indexB : indexA;
					return page(200, `<sitemapindex><sitemap><loc>${child}</loc></sitemap></sitemapindex>`);
				},
				fetchPage: async () => page(404, ""),
				upload: async () => undefined,
				deletePage: async () => undefined,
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
		await pageQueue.enqueue([{ url: PRIMER, systemId: "primer", op: "fetch" }], clock());
		await consumeQueue({
			queue: pageQueue,
			now: NOW,
			limit: 1,
			clock: clock(Date.parse(NOW) + 60_000),
			knownHashes: new Map([[`primer\0${PRIMER}`, hash]]),
			knownUrls: new Set([`primer\0${PRIMER}`]),
			fetchPage: async () => page(200, body),
			upload: async () => {
				throw new Error("must not upload");
			},
			deletePage: async () => undefined,
			retain: async () => {
				throw new Error("old copy delete failed");
			},
		});
		const left = await pageQueue.list();
		expect(left.map((row) => row.url)).toEqual([PRIMER]);
		expect(left[0]?.error).toBe("old copy delete failed");
		const stale: SearchChunk = {
			text: "stale copy of the page",
			score: 1,
			scoring_details: { vector_score: 0.91 },
			item: {
				key: "primer/page/stale.md",
				metadata: { system: "primer", source: "Primer", source_url: PRIMER, content_hash: "old-hash" },
			},
		};
		const current: SearchChunk = {
			text: body,
			score: 1,
			scoring_details: { vector_score: 0.72 },
			item: {
				key: "primer/page/current.md",
				metadata: { system: "primer", source: "Primer", source_url: PRIMER, content_hash: hash },
			},
		};
		const response = await worker.fetch(
			new Request("https://example.test/v1/search", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ query: "copy of the page" }),
			}),
			{
				AI_SEARCH: {
					get: () => ({
						search: async () => ({ chunks: [stale, current] }),
						items: { list: async () => ({ result: [{ status: "completed" }] }) },
					}),
				},
				PAGE_QUEUE: db,
			},
		);
		expect(response.status).toBe(200);
		const payload = (await response.json()) as { results: Array<{ passage: string }> };
		expect(payload.results.map((hit) => hit.passage)).toEqual([body]);
	});
});

describe("conveyor tick", () => {
	it("seeds every unmarked system on the first tick and drains in FIFO order", async () => {
		const db = memoryD1();
		const kv = memoryKV();
		const { env } = envWithIndex([], true, {
			INDEX: kv,
			PAGE_QUEUE: db,
			CLOUDFLARE_ACCOUNT_ID: "acct",
			CLOUDFLARE_API_TOKEN: "token",
		});
		const fetched: string[] = [];
		const report = await conveyorTick(env, "*/5 * * * *", new Date(NOW), {
			limit: 3,
			listItems: async () => [],
			fetchText: async () => page(404, ""),
			fetchPage: async (url) => {
				fetched.push(url);
				return page(200, `page ${url}`);
			},
			upload: async () => undefined,
			deletePage: async () => undefined,
		});
		expect(fetched).toEqual(["https://paste-dsys.com/"]);
		expect(report?.indexed).toBe(1);
		expect(report?.deleted).toBe(0);
		expect(report?.failed).toBe(0);
		expect(report?.depth).toBe(SYSTEM_IDS.length * 4 - 3);
		expect((await new UrlQueue(db).list()).some((row) => row.op === "sitemap")).toBe(true);
	});

	it("enqueues every known page on a weekly refresh, and an unchanged page uploads nothing", async () => {
		const db = memoryD1();
		const kv = memoryKV();
		const { env } = envWithIndex([], true, {
			INDEX: kv,
			PAGE_QUEUE: db,
			CLOUDFLARE_ACCOUNT_ID: "acct",
			CLOUDFLARE_API_TOKEN: "token",
		});
		const body = "stable";
		const hash = contentHash(body);
		const seededAt = new Date(Date.parse(NOW) - REFRESH_MS - 1000).toISOString();
		for (const id of SYSTEM_IDS) {
			await db.prepare("INSERT INTO system_mark (system_id, last_discovered) VALUES (?, ?)").bind(id, seededAt).run();
		}
		const items: ItemRecord[] = SYSTEM_IDS.map((id) => ({
			id: `item-${id}`,
			key: `${id}/page.md`,
			metadata: {
				system: id,
				source_url: seedById(id).startUrl,
				content_hash: hash,
			},
		}));
		const pageFetches: string[] = [];
		const deleted: string[] = [];
		const report = await conveyorTick(env, "*/5 * * * *", new Date(NOW), {
			limit: 80,
			listItems: async () => items,
			fetchText: async () => page(404, ""),
			fetchPage: async (url) => {
				pageFetches.push(url);
				return page(200, body);
			},
			upload: async () => {
				throw new Error("unchanged page must not be uploaded");
			},
			deletePage: async (_systemId, url) => {
				deleted.push(url);
			},
		});
		expect(pageFetches.length).toBe(SYSTEM_IDS.length);
		expect(deleted).toEqual([]);
		expect(report?.indexed).toBe(0);
		expect(report?.unchanged).toBe(SYSTEM_IDS.length);
		expect(report?.failed).toBe(0);
		expect(report?.deleted).toBe(0);
		expect(report?.depth).toBe(0);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM queue WHERE error IS NOT NULL").first<{ n: number }>()).toEqual({
			n: 0,
		});
	});

	it("continues a sitemap across ticks while a queued page still drains", async () => {
		const db = memoryD1();
		const kv = memoryKV();
		const { env } = envWithIndex([], true, {
			INDEX: kv,
			PAGE_QUEUE: db,
			CLOUDFLARE_ACCOUNT_ID: "acct",
			CLOUDFLARE_API_TOKEN: "token",
		});
		for (const id of SYSTEM_IDS) {
			await db.prepare("INSERT INTO system_mark (system_id, last_discovered) VALUES (?, ?)").bind(id, NOW).run();
		}
		const pageQueue = new UrlQueue(db);
		const indexUrl = "https://primer.style/sitemap_index.xml";
		const childA = "https://primer.style/sitemap-a.xml";
		const childB = "https://primer.style/sitemap-b.xml";
		const pageB = "https://primer.style/components";
		await pageQueue.enqueue(
			[
				{ url: ABOUT, systemId: "primer", op: "fetch" },
				{ url: indexUrl, systemId: "primer", op: "sitemap" },
				{ url: pageB, systemId: "primer", op: "fetch" },
			],
			clock(Date.parse(NOW) - 60_000),
		);
		const textCalls: string[] = [];
		const pageCalls: string[] = [];
		const deps = {
			limit: 1,
			listItems: async (): Promise<ItemRecord[]> => [],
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
			fetchPage: async (url: string) => {
				pageCalls.push(url);
				return page(200, `body ${url}`);
			},
			upload: async () => undefined,
			deletePage: async () => undefined,
		};
		const tick = (offsetMs: number) => conveyorTick(env, "*/5 * * * *", new Date(Date.parse(NOW) + offsetMs), deps);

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
			INDEX: kv,
			PAGE_QUEUE: db,
			CLOUDFLARE_ACCOUNT_ID: "acct",
			CLOUDFLARE_API_TOKEN: "token",
		});
		for (const id of SYSTEM_IDS) {
			await db.prepare("INSERT INTO system_mark (system_id, last_discovered) VALUES (?, ?)").bind(id, NOW).run();
		}
		await db
			.prepare(
				"INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts) VALUES (?, ?, 'seed', 'pending', ?, 0)",
			)
			.bind("primer", ABOUT, "2026-10-29T17:00:00.000Z")
			.run();
		await writeStatus(env, {
			...emptyStatus(false),
			workflowId: "discover-deploy-drift-patternfly",
			trigger: "deploy-drift",
			state: "running",
			startedAt: "2026-10-19T17:00:00.000Z",
			finishedAt: null,
		});
		const fetched: string[] = [];
		const report = await conveyorTick(env, "*/5 * * * *", new Date(NOW), {
			limit: 5,
			listItems: async () => [],
			fetchText: async () => page(404, ""),
			fetchPage: async (url) => {
				fetched.push(url);
				return page(200, `body ${url}`);
			},
			upload: async () => undefined,
			deletePage: async () => undefined,
		});
		const status = await readStatus(env);
		const primer = status.freshness.find((row) => row.system === "primer");
		expect(fetched).toContain(ABOUT);
		expect(report?.failed).toBe(0);
		expect(status.queue).toMatchObject({ pending: 0, claimed: 0, failed: 0 });
		expect(primer).toMatchObject({ pending: 0, lastCrawled: NOW });
		expect(status.discover).toBeNull();
		expect(status.state).toBe("ok");
	});

	it("records a page_work failure after MAX_ATTEMPTS fetches of 500", async () => {
		const db = memoryD1();
		const kv = memoryKV();
		const { env } = envWithIndex([], true, {
			INDEX: kv,
			PAGE_QUEUE: db,
			CLOUDFLARE_ACCOUNT_ID: "acct",
			CLOUDFLARE_API_TOKEN: "token",
		});
		for (const id of SYSTEM_IDS) {
			await db.prepare("INSERT INTO system_mark (system_id, last_discovered) VALUES (?, ?)").bind(id, NOW).run();
		}
		await db
			.prepare(
				"INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts) VALUES (?, ?, 'seed', 'pending', ?, 0)",
			)
			.bind("primer", ABOUT, "2026-10-27T00:00:00.000Z")
			.run();
		const deps = {
			limit: 5,
			listItems: async (): Promise<ItemRecord[]> => [],
			fetchText: async () => page(404, ""),
			fetchPage: async () => page(500, ""),
			upload: async () => undefined,
			deletePage: async () => undefined,
		};
		for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
			await conveyorTick(env, "*/5 * * * *", new Date(Date.parse(NOW) + attempt * 60_000), deps);
		}
		const row = await db
			.prepare("SELECT status, attempts, error FROM page_work WHERE url = ?")
			.bind(ABOUT)
			.first<{ status: string; attempts: number; error: string | null }>();
		const status = await readStatus(env);
		const primer = status.freshness.find((entry) => entry.system === "primer");
		expect(row).toEqual({ status: "failed", attempts: MAX_ATTEMPTS, error: "fetch failed 500" });
		expect(status.queue.failed).toBe(1);
		expect(primer).toMatchObject({ failed: 1, pending: 0 });
	});

	it("drops a queue-only row after MAX_ATTEMPTS fetches of 403", async () => {
		const db = memoryD1();
		const pageQueue = new UrlQueue(db);
		await pageQueue.enqueue([{ url: ABOUT, systemId: "primer", op: "fetch" }], clock());
		const fail = async () => {
			await consumeQueue({
				queue: pageQueue,
				pages: db,
				now: NOW,
				limit: 5,
				clock: clock(Date.parse(NOW) + 1000),
				knownHashes: new Map(),
				knownUrls: new Set(),
				fetchPage: async () => page(403, ""),
				upload: async () => undefined,
				deletePage: async () => undefined,
			});
		};
		for (let attempt = 0; attempt < MAX_ATTEMPTS - 1; attempt += 1) {
			await fail();
		}
		expect((await pageQueue.list()).map((row) => row.url)).toEqual([ABOUT]);
		await fail();
		expect(await pageQueue.list()).toEqual([]);
		expect(await db.prepare("SELECT url FROM page_work WHERE url = ?").bind(ABOUT).first()).toBeNull();
	});

	it("clears seen sitemap rows when one sitemap succeeds and another caps out", async () => {
		const db = memoryD1();
		const pageQueue = new UrlQueue(db);
		const done = "https://primer.style/sitemap.xml";
		const stuck = "https://primer.style/sitemap_index.xml";
		await pageQueue.enqueue(
			[
				{ url: done, systemId: "primer", op: "sitemap" },
				{ url: stuck, systemId: "primer", op: "sitemap" },
			],
			clock(),
		);
		const drain = async () => {
			await consumeQueue({
				queue: pageQueue,
				pages: db,
				now: NOW,
				limit: 5,
				clock: clock(Date.parse(NOW) + 1000),
				knownHashes: new Map(),
				knownUrls: new Set(),
				fetchText: async (url) => (url === stuck ? page(403, "") : page(200, "<urlset></urlset>")),
				fetchPage: async () => page(200, "page"),
				upload: async () => undefined,
				deletePage: async () => undefined,
			});
		};
		for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
			await drain();
		}
		expect(await db.prepare("SELECT url FROM queue WHERE op = 'seen'").all()).toEqual({ results: [] });
		expect(await pageQueue.enqueue([{ url: done, systemId: "primer", op: "sitemap" }], clock())).toBe(1);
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
			await pageQueue.enqueue([{ url, systemId: "primer", op: "fetch" }], clock());
			await consumeQueue({
				queue: pageQueue,
				pages: db,
				now: NOW,
				limit: 5,
				clock: clock(Date.parse(NOW) + 1000),
				knownHashes: new Map(),
				knownUrls: new Set(),
				fetchPage: async () => page(status, "Progress bar"),
				upload: async () => undefined,
				deletePage: async () => undefined,
			});
		};
		await fetched(200);
		await fetched(500);
		expect(
			await db
				.prepare("SELECT status, attempts FROM page_work WHERE url = ?")
				.bind(url)
				.first<{ status: string; attempts: number }>(),
		).toEqual({ status: "pending", attempts: 1 });
	});

	it("keeps the prior lastIndexed when the page is unchanged", async () => {
		const db = memoryD1();
		const kv = memoryKV();
		const { env } = envWithIndex([], true, {
			INDEX: kv,
			PAGE_QUEUE: db,
			CLOUDFLARE_ACCOUNT_ID: "acct",
			CLOUDFLARE_API_TOKEN: "token",
		});
		const prior = "2026-10-01T00:00:00.000Z";
		const body = "stable page";
		const hash = contentHash(body);
		for (const id of SYSTEM_IDS) {
			await db.prepare("INSERT INTO system_mark (system_id, last_discovered) VALUES (?, ?)").bind(id, NOW).run();
		}
		await db
			.prepare(
				`INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts, last_indexed)
				 VALUES (?, ?, 'seed', 'pending', ?, 0, ?)`,
			)
			.bind("primer", ABOUT, "2026-10-27T00:00:00.000Z", prior)
			.run();
		await conveyorTick(env, "*/5 * * * *", new Date(NOW), {
			limit: 5,
			listItems: async (): Promise<ItemRecord[]> => [
				{
					id: "item-primer",
					key: "primer/about.md",
					metadata: { system: "primer", source_url: ABOUT, content_hash: hash },
				},
			],
			fetchText: async () => page(404, ""),
			fetchPage: async () => page(200, body),
			upload: async () => {
				throw new Error("unchanged page must not be uploaded");
			},
			deletePage: async () => undefined,
		});
		const status = await readStatus(env);
		const primer = status.freshness.find((entry) => entry.system === "primer");
		expect(primer).toMatchObject({ lastCrawled: NOW, lastIndexed: prior });
	});

	it("replaces a stale hitLimit result when that system's drain is idle", async () => {
		const db = memoryD1();
		const kv = memoryKV();
		const { env } = envWithIndex([], true, {
			INDEX: kv,
			PAGE_QUEUE: db,
			STATUS_TOKEN: "test-status-token",
			CLOUDFLARE_ACCOUNT_ID: "acct",
			CLOUDFLARE_API_TOKEN: "token",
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
			state: "ok",
			finishedAt: "2026-10-07T20:00:00.000Z",
			systems: [stalePaste(), staleResult("primer")],
		});

		await conveyorTick(env, "*/5 * * * *", new Date(NOW), idleTickDeps());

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

		await conveyorTick(env, "*/5 * * * *", new Date(NOW), idleTickDeps());
		const again = await readStatus(env);
		expect(again.systems.find((entry) => entry.system === "paste")).toMatchObject({ hitLimit: false });
		expect(phaseOf(await statusHtml(env), "paste")).toBe("live");
	});

	it("clears incomplete and a legacy cap error when the drain is idle", async () => {
		const db = memoryD1();
		const kv = memoryKV();
		const { env } = envWithIndex([], true, {
			INDEX: kv,
			PAGE_QUEUE: db,
			STATUS_TOKEN: "test-status-token",
			CLOUDFLARE_ACCOUNT_ID: "acct",
			CLOUDFLARE_API_TOKEN: "token",
		});
		await markDiscovered(db);
		await insertDonePages(db, "paste", 2, (i) => `https://paste-dsys.com/p/${i}`);
		await writeStatus(env, {
			...emptyStatus(false),
			state: "ok",
			finishedAt: "2026-10-07T20:00:00.000Z",
			systems: [{ ...stalePaste(), incomplete: true, error: "crawl hit the 500 page limit" }],
		});

		await conveyorTick(env, "*/5 * * * *", new Date(NOW), idleTickDeps());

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
			INDEX: kv,
			PAGE_QUEUE: db,
			STATUS_TOKEN: "test-status-token",
			CLOUDFLARE_ACCOUNT_ID: "acct",
			CLOUDFLARE_API_TOKEN: "token",
		});
		await markDiscovered(db);
		await insertDonePages(db, "paste", CRAWL_RUNAWAY_PAGES, (i) => `https://paste-dsys.com/p/${i}`);
		await writeStatus(env, {
			...emptyStatus(false),
			state: "ok",
			finishedAt: "2026-10-07T20:00:00.000Z",
			systems: [{ ...stalePaste(), hitLimit: false, keptPrevious: false, indexed: 372 }],
		});

		await conveyorTick(env, "*/5 * * * *", new Date(NOW), idleTickDeps());

		const status = await readStatus(env);
		const paste = status.systems.find((entry) => entry.system === "paste");
		expect(paste).toMatchObject({ hitLimit: true, incomplete: true });
		expect(phaseOf(await statusHtml(env), "paste")).toBe("incomplete");

		await conveyorTick(env, "*/5 * * * *", new Date(NOW), idleTickDeps());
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
		system,
		startUrl: seedById(system).startUrl,
		crawl: { total: 533, finished: 533, skipped: 0, disallowed: 0, errored: 0 },
		indexed: 0,
		hitLimit: true,
		keptPrevious: true,
		usable: 0,
	};
}

async function markDiscovered(db: D1Database): Promise<void> {
	for (const id of SYSTEM_IDS) {
		await db.prepare("INSERT INTO system_mark (system_id, last_discovered) VALUES (?, ?)").bind(id, NOW).run();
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
		const values: string[] = [];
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
		limit: 1,
		listItems: async (): Promise<ItemRecord[]> => [],
		fetchText: async () => page(404, ""),
		fetchPage: async () => page(200, "body"),
		upload: async () => undefined,
		deletePage: async () => undefined,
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
