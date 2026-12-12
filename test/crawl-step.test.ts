import { afterEach, describe, expect, it, vi } from "vitest";
import { seedById } from "../src/config/seed.ts";
import {
  crawlStatusCounts,
  fetchCrawlPage,
  fetchPageMarkdown,
  startSeedCrawl,
} from "../src/crawl/browser-run.ts";

const auth = { accountId: "acct", apiToken: "token" };

afterEach(() => {
  vi.unstubAllGlobals();
});

function isRequestString(value: string | URL | Request): value is string {
  return typeof value === "string";
}

function fetchTarget(input: string | URL | Request): string {
  if (isRequestString(input)) {
    return input;
  }

  if ("href" in input) {
    return input.href;
  }

  return input.url;
}

describe("crawl step bounds", () => {
  it("reports skipped, disallowed, and errored from the job totals", () => {
    const calls: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = fetchTarget(input);
        calls.push(url);

        return Response.json({
          result: {
            cursor: "more",
            records: [
              {
                markdown: "x".repeat(2_000_000),
                status: "skipped",
                url: "https://primer.style/skipped",
              },
            ],
          },
          success: true,
        });
      }),
    );

    const counts = crawlStatusCounts({
      disallowed: 3,
      errored: 7,
      finished: 10,
      skipped: 20,
      total: 40,
    });

    expect(calls).toEqual([]);
    expect(counts).toEqual({ disallowed: 3, errored: 7, finished: 10, skipped: 20, total: 40 });
  });

  it("asks for one completed record per page fetch", async () => {
    const calls: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = fetchTarget(input);
        calls.push(url);

        return Response.json({
          result: {
            cursor: null,
            records: [
              {
                markdown: "# Primer",
                status: "completed",
                url: "https://primer.style/getting-started",
              },
            ],
          },
          success: true,
        });
      }),
    );
    const page = await fetchCrawlPage(auth, "job-1", "completed");
    expect(page).toEqual({
      cursor: null,
      records: [
        { markdown: "# Primer", status: "completed", url: "https://primer.style/getting-started" },
      ],
    });
    const query = new URL(calls[0] ?? "");
    expect(query.searchParams.get("status")).toBe("completed");
    expect(query.searchParams.get("limit")).toBe("1");
  });

  it("throws the Browser Run HTTP status when a crawl start is rejected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ errors: [{ message: "rejected" }] }), { status: 401 }),
      ),
    );
    await expect(startSeedCrawl(auth, seedById("paste"))).rejects.toMatchObject({
      httpStatus: 401,
    });
  });

  it("returns an empty markdown document", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ result: "", success: true })),
    );

    await expect(fetchPageMarkdown(auth, "https://example.test/page")).resolves.toBe("");
  });

  it("keeps a record when markdown is not a string", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          result: {
            records: [
              { markdown: null, status: "completed", url: "https://example.test/a" },
              { markdown: "", status: "completed", url: "https://example.test/b" },
            ],
          },
          success: true,
        }),
      ),
    );

    const page = await fetchCrawlPage(auth, "job-1", "completed");

    expect(page.records.map((record) => record.url)).toEqual([
      "https://example.test/a",
      "https://example.test/b",
    ]);
    expect(page.records[1]?.markdown).toBe("");
  });
});
