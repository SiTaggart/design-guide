import { describe, expect, it } from "vitest";
import { SEED_HASH } from "../src/index/seed-hash.ts";
import { PARKS_KEY } from "../src/index/parks.ts";
import { writeStatus } from "../src/index/status.ts";
import worker from "../src/worker.ts";
import { fixtureChunks } from "./fixtures/chunks.ts";
import { envWithIndex, memoryKV } from "./helpers/index-env.ts";

const STATUS_TOKEN = "test-status-token";

function authed(url: string): Request {
  return new Request(url, { headers: { authorization: `Bearer ${STATUS_TOKEN}` } });
}

describe("GET /v1/index-status", () => {
  it("returns unbound 200 when INDEX is missing", async () => {
    const { env } = envWithIndex(fixtureChunks);

    const response = await worker.fetch(authed("https://example.test/v1/index-status"), {
      ...env,
      STATUS_TOKEN,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      counts: { errors: 0, indexed: 0, parked: 0, systems: 0 },
      discover: null,
      errors: { crawl: [], index: [], render: [] },
      freshness: [],
      lastIndexedHash: null,
      parks: {},
      queue: { claimed: 0, done: 0, failed: 0, pending: 0 },
      seedHash: SEED_HASH,
      systems: [],
      unbound: true,
      unparked: [],
      workflowId: null,
    });
  });

  it("returns last-run JSON with parks, errors, and workflow id", async () => {
    const kv = memoryKV();
    const { env } = envWithIndex(fixtureChunks, true, { INDEX: kv });
    await kv.put(
      PARKS_KEY,
      JSON.stringify({ garden: { at: "2026-09-27T00:00:00.000Z", reason: "stub", usable: 1 } }),
    );
    await writeStatus(env, {
      counts: { errors: 0, indexed: 0, parked: 0, systems: 0 },
      discover: null,
      errors: { crawl: [], index: [], render: [] },
      finishedAt: "2026-09-27T00:10:00.000Z",
      freshness: [],
      lastIndexedHash: null,
      parks: {},
      queue: { claimed: 0, done: 0, failed: 0, pending: 0 },
      seedHash: SEED_HASH,
      startedAt: "2026-09-27T00:00:00.000Z",
      state: "fail",
      systems: [
        {
          crawl: { disallowed: 0, errored: 0, finished: 1, skipped: 0, total: 1 },
          error: "stub: only 1 usable page(s)",
          hitLimit: false,
          indexed: 0,
          keptPrevious: true,
          parked: true,
          startUrl: "https://garden.zendesk.com/",
          system: "garden",
          usable: 1,
        },
        {
          crawl: { disallowed: 0, errored: 0, finished: 0, skipped: 0, total: 0 },
          error: "item upload failed primer/x.md: boom",
          hitLimit: false,
          indexed: 0,
          keptPrevious: true,
          startUrl: "https://primer.style/",
          system: "primer",
          usable: 0,
        },
      ],
      trigger: "deploy-drift",
      unbound: false,
      unparked: [],
      workflowId: "reindex-drift-test",
    });

    const response = await worker.fetch(authed("https://example.test/v1/index-status"), {
      ...env,
      STATUS_TOKEN,
    });

    expect(response.status).toBe(200);

    // SAFETY: the JSON or row matches the asserted document.
    const body = (await response.json()) as {
      counts: { errors: number; parked: number; systems: number };
      errors: { crawl: Array<unknown>; index: Array<{ system: string }> };
      parks: { garden: { reason: string } };
      unbound: boolean;
      workflowId: string;
    };

    expect(body.unbound).toBe(false);
    expect(body.workflowId).toBe("reindex-drift-test");
    expect(body.parks.garden.reason).toBe("stub");
    expect(body.errors.index).toEqual([
      { message: "item upload failed primer/x.md: boom", system: "primer" },
    ]);
    expect(body.errors.crawl).toEqual([]);
    expect(body.counts.parked).toBe(1);
    expect(body.counts.errors).toBe(1);
    expect(body.counts.systems).toBe(2);
  });
});
