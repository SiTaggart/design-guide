import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CrawlAuth } from "../src/crawl/browser-run.ts";
import type { Seed } from "../src/config/types.ts";
import { reindex } from "../src/index/reindex.ts";

const itemsRest = await import("../src/index/items-rest.ts");

const browserRun = await import("../src/crawl/browser-run.ts");

const listItems = vi.spyOn(itemsRest, "listItems");

const deleteItem = vi.spyOn(itemsRest, "deleteItem");

const ensureInstance = vi.spyOn(itemsRest, "ensureInstance");

const uploadItem = vi.spyOn(itemsRest, "uploadItem");

const crawlSeed = vi.spyOn(browserRun, "crawlSeed");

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
    await reindex({ accountId: "acct", apiToken: "token" });
    expect(deleteItem.mock.calls.map((call) => call[1])).toEqual(["rs-1", "c-1"]);
    expect(uploadItem).not.toHaveBeenCalled();
  });
});
