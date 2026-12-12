import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Seed } from "../src/config/types.ts";
import type { CrawlAuth } from "../src/crawl/browser-run.ts";
import { reindex, type ReindexPorts } from "../src/index/reindex.ts";

const listItems = vi.fn<ReindexPorts["listItems"]>();

const deleteItem = vi.fn<ReindexPorts["deleteItem"]>();

const ensureInstance = vi.fn<ReindexPorts["ensureInstance"]>();

const uploadItem = vi.fn<ReindexPorts["uploadItem"]>();

const crawlSeed = vi.fn(async (_auth: CrawlAuth, seed: Seed) => ({
  counts: { disallowed: 0, errored: 0, finished: 0, skipped: 0, total: 0 },
  records: [],
  startUrl: seed.startUrl,
  status: "failed",
}));

const ports: ReindexPorts = {
  crawlSeed,
  deleteItem,
  ensureInstance,
  listItems,
  uploadItem,
};

const PARKED = [
  { id: "rs-1", key: "react-spectrum/20260908t061435z/8506864cbf332c6e.md" },
  { id: "c-1", key: "carbon/gen/deadbeef.md" },
];

beforeEach(() => {
  listItems.mockReset();
  deleteItem.mockReset();
  ensureInstance.mockReset();
  uploadItem.mockReset();
  crawlSeed.mockReset();
  ensureInstance.mockResolvedValue(undefined);
  deleteItem.mockResolvedValue(undefined);
  listItems.mockResolvedValue([...PARKED, { id: "p-1", key: "paste/20260908t125426z/aaaa.md" }]);
  crawlSeed.mockImplementation(async (_auth: CrawlAuth, seed: Seed) => ({
    counts: { disallowed: 0, errored: 0, finished: 0, skipped: 0, total: 0 },
    records: [],
    startUrl: seed.startUrl,
    status: "failed",
  }));
});

describe("reindex dropped-system sweep", () => {
  it("deletes AI Search keys whose prefix is not in SYSTEM_IDS", async () => {
    await reindex({ accountId: "acct", apiToken: "token" }, undefined, ports);
    expect(deleteItem.mock.calls.map((call) => call[1])).toEqual(["rs-1", "c-1"]);
    expect(uploadItem).not.toHaveBeenCalled();
  });
});
