import { describe, expect, it } from "vitest";
import { SYSTEM_IDS } from "../src/config/types.ts";
import { PARKS_KEY } from "../src/index/parks.ts";
import { SEED_HASH } from "../src/index/seed-hash.ts";
import { emptyStatus, writeStatus, type IndexStatusDocument } from "../src/index/status.ts";
import { queueMotion, renderStatusPage, systemPhase } from "../src/serve/status-page.ts";
import worker from "../src/worker.ts";
import { fixtureChunks } from "./fixtures/chunks.ts";
import { memoryD1 } from "./helpers/d1.ts";
import { envWithIndex, memoryKV } from "./helpers/index-env.ts";

const STATUS_TOKEN = "test-status-token";

const NOW = "2026-09-30T12:00:00.000Z";

function authed(url: string, token = STATUS_TOKEN): Request {
  return new Request(url, { headers: { authorization: `Bearer ${token}` } });
}

function row(html: string, system: string): string {
  const match = html.match(new RegExp(`<tr data-system="${system}"[\\s\\S]*?</tr>`));
  expect(match, system).not.toBeNull();

  return match?.[0] ?? "";
}

describe("status token gate", () => {
  it("returns 401 for /status, /v1/index-status, and /v1/fill-health without a token", async () => {
    const { env } = envWithIndex(fixtureChunks, true, { INDEX: memoryKV(), STATUS_TOKEN });

    for (const path of ["/status", "/v1/index-status", "/v1/fill-health"]) {
      const response = await worker.fetch(new Request(`https://example.test${path}`), env);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
  });

  it("returns 401 for a wrong token and when STATUS_TOKEN is unset", async () => {
    const { env } = envWithIndex(fixtureChunks, true, { INDEX: memoryKV(), STATUS_TOKEN });
    const wrong = await worker.fetch(authed("https://example.test/status", "nope"), env);
    expect(wrong.status).toBe(401);

    const { env: open } = envWithIndex(fixtureChunks, true, { INDEX: memoryKV() });
    const missing = await worker.fetch(authed("https://example.test/v1/index-status"), open);
    expect(missing.status).toBe(401);
  });

  it("accepts Bearer or ?token= and leaves search, mcp, and health public", async () => {
    const { env } = envWithIndex(fixtureChunks, true, { INDEX: memoryKV(), STATUS_TOKEN });
    const bearer = await worker.fetch(authed("https://example.test/v1/index-status"), env);
    expect(bearer.status).toBe(200);

    const query = await worker.fetch(
      new Request(`https://example.test/status?token=${STATUS_TOKEN}`),
      env,
    );

    expect(query.status).toBe(200);
    expect(query.headers.get("content-type")).toContain("text/html");

    const health = await worker.fetch(new Request("https://example.test/health"), env);
    expect(health.status).toBe(200);

    const search = await worker.fetch(
      new Request("https://example.test/v1/search?query=combobox"),
      env,
    );

    expect(search.status).toBe(200);
    const mcp = await worker.fetch(new Request("https://example.test/mcp"), env);
    expect(mcp.status).not.toBe(401);
  });
});

describe("GET /status", () => {
  it("reads live discover and renders the same document as /v1/index-status", async () => {
    const kv = memoryKV();
    const db = memoryD1();

    const insert = db.prepare(
      `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts, error, claimed_at, last_crawled, last_indexed, item_key)
			 VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    );

    void insert
      .bind(
        "primer",
        "https://primer.style/a",
        "reindex",
        "pending",
        NOW,
        null,
        null,
        null,
        null,
        null,
      )
      .run();
    void insert
      .bind(
        "primer",
        "https://primer.style/b",
        "reindex",
        "claimed",
        NOW,
        null,
        NOW,
        null,
        null,
        null,
      )
      .run();
    void insert
      .bind(
        "uswds",
        "https://designsystem.digital.gov/a",
        "reindex",
        "failed",
        NOW,
        "render failed",
        null,
        null,
        null,
        null,
      )
      .run();
    void insert
      .bind(
        "paste",
        "https://paste-dsys.com/a",
        "seed",
        "done",
        NOW,
        null,
        null,
        NOW,
        NOW,
        "paste/key",
      )
      .run();
    await db
      .prepare(
        `INSERT INTO system_mark (system_id, last_discovered) VALUES ('paste', ?)
				 ON CONFLICT(system_id) DO UPDATE SET last_discovered = excluded.last_discovered`,
      )
      .bind(NOW)
      .run();

    const { env } = envWithIndex(fixtureChunks, true, { INDEX: kv, PAGE_QUEUE: db, STATUS_TOKEN });
    await kv.put(
      PARKS_KEY,
      JSON.stringify({ garden: { at: "2026-09-27T00:00:00.000Z", reason: "stub", usable: 1 } }),
    );
    await writeStatus(env, {
      ...emptyStatus(false),
      discover: {
        jobId: "stale-kv-job",
        kind: "seed",
        startedAt: "2020-01-01T00:00:00.000Z",
        systemId: "garden",
        trigger: "deploy-drift",
      },
      finishedAt: null,
      seedHash: SEED_HASH,
      startedAt: NOW,
      state: "running",
      systems: [
        {
          crawl: { disallowed: 0, errored: 1, finished: 0, skipped: 0, total: 0 },
          error: "crawl ended failed",
          hitLimit: false,
          indexed: 0,
          keptPrevious: true,
          startUrl: "https://designsystem.digital.gov/",
          system: "uswds",
          usable: 0,
        },
      ],
      trigger: "recrawl",
      workflowId: "discover-recrawl-primer",
    });

    const jsonResponse = await worker.fetch(authed("https://example.test/v1/index-status"), env);
    const htmlResponse = await worker.fetch(authed("https://example.test/status"), env);
    expect(jsonResponse.status).toBe(200);
    expect(htmlResponse.status).toBe(200);
    // SAFETY: the JSON or row matches the asserted document.
    const body = (await jsonResponse.json()) as IndexStatusDocument;
    const html = await htmlResponse.text();

    expect(body.discover).toBeNull();
    expect(body.state).toBe("running");
    expect(body.trigger).toBe("recrawl");
    expect(body.queue).toEqual({ claimed: 1, done: 1, failed: 1, pending: 1 });
    expect(body.runError).toBeUndefined();
    expect(html).not.toContain(STATUS_TOKEN);
    expect(html).not.toContain("stale-kv-job");
    expect(html).toContain('data-discover="none"');
    expect(html).toContain("No active discover");
    expect(html).toContain('data-queue="filling"');
    expect(html).not.toContain("Queue stuck");
    expect(html).toContain("Filling.");

    for (const field of [
      ["state", body.state],
      ["trigger", body.trigger],
      ["startedAt", body.startedAt],
      ["counts.systems", body.counts.systems],
      ["counts.indexed", body.counts.indexed],
      ["counts.parked", body.counts.parked],
      ["counts.errors", body.counts.errors],
      ["queue.pending", body.queue.pending],
      ["queue.claimed", body.queue.claimed],
      ["queue.failed", body.queue.failed],
      ["queue.done", body.queue.done],
    ] as const) {
      expect(html).toContain(`data-field="${field[0]}">${field[1]}`);
    }

    for (const id of SYSTEM_IDS) {
      expect(html).toContain(`data-system="${id}"`);
    }

    expect(row(html, "primer")).toContain('data-phase="mid-fill"');
    expect(row(html, "primer")).not.toContain(">Stuck<");
    expect(row(html, "primer")).toContain(`data-field="pending">1`);
    expect(row(html, "primer")).toContain(`data-field="claimed">1`);
    expect(row(html, "uswds")).toContain('data-phase="stuck"');
    expect(row(html, "uswds")).toContain("crawl ended failed");
    expect(row(html, "garden")).toContain('data-phase="parked"');
    expect(row(html, "garden")).toContain("park stub usable 1");
    expect(row(html, "paste")).toContain('data-phase="live"');
    expect(row(html, "paste")).toContain(`data-field="lastIndexed">${NOW}`);
    expect(row(html, "antd")).toContain('data-phase="empty"');
    expect(html.toLowerCase()).not.toContain("<form");
    expect(html.toLowerCase()).not.toContain("<button");
    expect(html.toLowerCase()).not.toContain("<script");
    expect(html.toLowerCase()).not.toContain("http-equiv");
    expect(html.toLowerCase()).not.toContain('method="post"');
  });

  it("reports discover null when no D1 run is open", async () => {
    const { env } = envWithIndex(fixtureChunks, true, {
      INDEX: memoryKV(),
      PAGE_QUEUE: memoryD1(),
      STATUS_TOKEN,
    });

    const response = await worker.fetch(authed("https://example.test/v1/index-status"), env);
    // SAFETY: the JSON or row matches the asserted document.
    const body = (await response.json()) as IndexStatusDocument;
    expect(body.discover).toBeNull();
    const html = await (await worker.fetch(authed("https://example.test/status"), env)).text();
    expect(html).toContain('data-discover="none"');
    expect(html).toContain("No active discover");
  });

  it("rejects writes on /status and /v1/index-status", async () => {
    const kv = memoryKV();
    const db = memoryD1();
    const { env } = envWithIndex(fixtureChunks, true, { INDEX: kv, PAGE_QUEUE: db, STATUS_TOKEN });
    await writeStatus(env, { ...emptyStatus(false), state: "ok", trigger: "recrawl" });
    const before = kv.store.get("status");

    for (const path of ["/status", "/v1/index-status", "/v1/fill-health"]) {
      const response = await worker.fetch(
        new Request(`https://example.test${path}`, {
          body: JSON.stringify({ reindex: true }),
          headers: { authorization: `Bearer ${STATUS_TOKEN}`, "content-type": "application/json" },
          method: "POST",
        }),
        env,
      );

      expect(response.status).toBe(405);
      expect(await response.json()).toEqual({ error: "method_not_allowed" });
    }

    expect(kv.store.get("status")).toBe(before);
    const queued = await db.prepare("SELECT COUNT(*) AS n FROM page_work").first<{ n: number }>();
    expect(queued?.n ?? 0).toBe(0);
  });
});

describe("stuck versus mid-fill", () => {
  it("keeps a moving queue out of the stuck treatment", () => {
    expect(queueMotion({ claimed: 0, failed: 4, pending: 2 })).toBe("filling");
    expect(queueMotion({ claimed: 1, failed: 4, pending: 0 })).toBe("filling");
    expect(queueMotion({ claimed: 0, failed: 4, pending: 0 })).toBe("stuck");
    expect(
      systemPhase({
        claimed: 1,
        done: 0,
        error: "crawl ended failed",
        failed: 4,
        lastCrawled: null,
        lastDiscovered: null,
        lastIndexed: null,
        parked: false,
        pending: 2,
      }),
    ).toBe("mid-fill");
    expect(
      systemPhase({
        claimed: 0,
        done: 0,
        failed: 4,
        lastCrawled: null,
        lastDiscovered: null,
        lastIndexed: null,
        parked: false,
        pending: 0,
      }),
    ).toBe("stuck");

    const html = renderStatusPage({
      ...emptyStatus(false),
      freshness: [
        {
          claimed: 0,
          done: 0,
          failed: 4,
          lastCrawled: null,
          lastDiscovered: null,
          lastIndexed: null,
          pending: 2,
          system: "primer",
        },
      ],
      queue: { claimed: 0, done: 0, failed: 4, pending: 2 },
      state: "running",
      trigger: "recrawl",
    });

    expect(html).toContain('data-queue="filling"');
    expect(html).not.toContain("Queue stuck");
    expect(row(html, "primer")).toContain('data-phase="mid-fill"');
    expect(row(html, "primer")).not.toContain(">Stuck<");
  });

  it("does not paint Live over a current error when older pages were indexed", () => {
    expect(
      systemPhase({
        claimed: 0,
        done: 3,
        error: "crawl ended failed",
        failed: 0,
        lastCrawled: "2026-09-30T12:00:00.000Z",
        lastDiscovered: "2026-09-30T12:00:00.000Z",
        lastIndexed: "2026-09-30T12:05:00.000Z",
        parked: false,
        pending: 0,
      }),
    ).toBe("stuck");

    const html = renderStatusPage({
      ...emptyStatus(false),
      freshness: [
        {
          claimed: 0,
          done: 3,
          failed: 0,
          lastCrawled: "2026-09-30T12:00:00.000Z",
          lastDiscovered: "2026-09-30T12:00:00.000Z",
          lastIndexed: "2026-09-30T12:05:00.000Z",
          pending: 0,
          system: "primer",
        },
      ],
      queue: { claimed: 0, done: 3, failed: 0, pending: 0 },
      state: "fail",
      systems: [
        {
          crawl: { disallowed: 0, errored: 1, finished: 0, skipped: 0, total: 0 },
          error: "crawl ended failed",
          hitLimit: false,
          indexed: 0,
          keptPrevious: true,
          startUrl: "https://primer.style/",
          system: "primer",
          usable: 0,
        },
      ],
      trigger: "recrawl",
    });

    const primer = row(html, "primer");
    expect(primer).toContain('data-phase="stuck"');
    expect(primer).not.toContain(">Live<");
    expect(primer).toContain("crawl ended failed");
  });

  it("shows a drained incomplete crawl as Incomplete with the ceiling", () => {
    const freshness = [
      {
        claimed: 0,
        done: 513,
        failed: 0,
        lastCrawled: "2026-10-07T19:55:09.039Z",
        lastDiscovered: null,
        lastIndexed: "2026-10-07T19:55:09.039Z",
        pending: 0,
        system: "paste" as const,
      },
    ];

    const queue = { claimed: 0, done: 513, failed: 0, pending: 0 };

    const base = {
      crawl: { disallowed: 0, errored: 0, finished: 533, skipped: 0, total: 533 },
      hitLimit: true,
      indexed: 0,
      keptPrevious: true,
      startUrl: "https://paste-dsys.com/",
      system: "paste" as const,
      usable: 513,
    };

    for (const system of [base, { ...base, error: "crawl hit the 500 page limit" }]) {
      const html = renderStatusPage({
        ...emptyStatus(false),
        freshness,
        queue,
        state: "running",
        systems: [system],
        trigger: "deploy-drift",
      });

      const paste = row(html, "paste");
      expect(paste).toContain('data-phase="incomplete"');
      expect(paste).not.toContain(">Live<");
      expect(paste).not.toContain(">Stuck<");
      expect(paste).toContain("incomplete: 513 pages, ceiling 10000");
      expect(paste).not.toContain("crawl hit the 500 page limit");
    }
  });

  it("paints Live after recovery once the current error is gone", () => {
    expect(
      systemPhase({
        claimed: 0,
        done: 3,
        failed: 0,
        lastCrawled: "2026-09-30T12:00:00.000Z",
        lastDiscovered: "2026-09-30T12:00:00.000Z",
        lastIndexed: "2026-09-30T12:05:00.000Z",
        parked: false,
        pending: 0,
      }),
    ).toBe("live");

    const html = renderStatusPage({
      ...emptyStatus(false),
      freshness: [
        {
          claimed: 0,
          done: 3,
          failed: 0,
          lastCrawled: "2026-09-30T12:00:00.000Z",
          lastDiscovered: "2026-09-30T12:00:00.000Z",
          lastIndexed: "2026-09-30T12:05:00.000Z",
          pending: 0,
          system: "primer",
        },
      ],
      queue: { claimed: 0, done: 3, failed: 0, pending: 0 },
      state: "ok",
      systems: [
        {
          crawl: { disallowed: 0, errored: 0, finished: 3, skipped: 0, total: 3 },
          hitLimit: false,
          indexed: 3,
          keptPrevious: false,
          startUrl: "https://primer.style/",
          system: "primer",
          usable: 3,
        },
      ],
      trigger: "recrawl",
    });

    const primer = row(html, "primer");
    expect(primer).toContain('data-phase="live"');
    expect(primer).not.toContain(">Stuck<");
  });

  it("makes a drained failed queue prominent", () => {
    expect(
      systemPhase({
        claimed: 0,
        done: 4,
        failed: 3,
        lastCrawled: "2026-09-30T12:00:00.000Z",
        lastDiscovered: null,
        lastIndexed: "2026-09-30T12:05:00.000Z",
        parked: false,
        pending: 0,
      }),
    ).toBe("stuck");

    const html = renderStatusPage({
      ...emptyStatus(false),
      freshness: [
        {
          claimed: 0,
          done: 0,
          failed: 3,
          lastCrawled: null,
          lastDiscovered: null,
          lastIndexed: null,
          pending: 0,
          system: "antd",
        },
      ],
      queue: { claimed: 0, done: 1, failed: 3, pending: 0 },
      runError: "queue stuck",
      state: "fail",
      trigger: "recrawl",
    });

    expect(html).toContain('data-queue="stuck"');
    expect(html).toContain("Queue stuck");
    expect(html).toContain('data-field="runError">queue stuck');
    expect(row(html, "antd")).toContain('data-phase="stuck"');
    expect(row(html, "primer")).toContain('data-phase="empty"');
  });

  it("escapes status text", () => {
    const html = renderStatusPage({
      ...emptyStatus(false),
      runError: `</script><img src=x onerror=alert(1)>`,
    });

    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;");
  });
});
