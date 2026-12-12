import { afterEach, describe, expect, it, vi } from "vitest";
import type { Seed } from "../src/config/types.ts";
import {
  CrawlStartError,
  crawlSeed,
  crawlStoppedEarly,
  startSeedCrawl,
  type CrawlRecord,
} from "../src/crawl/browser-run.ts";

type JobPage = { cursor?: string | number; records: Array<CrawlRecord> };

type FakeCrawl = {
  disallowed?: number;
  errored?: number;
  finished: number;
  jobStatus: string;
  pages: Record<string, Array<JobPage>>;
  skipped?: number;
  startStatus: Record<string, number>;
  total: number;
};

const auth = { accountId: "acct", apiToken: "token" };

const seed: Seed = {
  excludePatterns: ["**/*spectrum.adobe.com*"],
  fallbackStartUrl: "https://gitlab.com/gitlab-org/gitlab-services/design.gitlab.com",
  id: "gitlab-pajamas",
  source: "Pajamas",
  startUrl: "https://design.gitlab.com/",
};

type CrawlJson = {
  errors?: Array<{ code: number }>;
  result?:
    | string
    | {
        cursor?: string | number;
        disallowed?: number;
        errored?: number;
        finished?: number;
        id?: string;
        records?: Array<{ markdown?: string; status: string; url: string }>;
        skipped?: number;
        status?: string;
        total?: number;
      };
  success: boolean;
};

function json(body: CrawlJson, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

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

function installFakeCrawl(fake: FakeCrawl) {
  const startedUrls: Array<string> = [];
  const requests: Array<string> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(fetchTarget(input));
      requests.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);

      if (init?.method === "POST") {
        // SAFETY: the JSON or row matches the asserted document.
        const body = JSON.parse(String(init.body)) as { url: string };
        startedUrls.push(body.url);
        const status = fake.startStatus[body.url] ?? 200;

        return status === 200
          ? json({ result: "job-1", success: true })
          : json({ errors: [{ code: status }], success: false }, status);
      }

      const recordStatus = url.searchParams.get("status");

      if (recordStatus === null) {
        return json({
          result: {
            disallowed: fake.disallowed ?? 0,
            errored: fake.errored ?? 0,
            finished: fake.finished,
            id: "job-1",
            records: [],
            skipped: fake.skipped ?? 0,
            status: fake.jobStatus,
            total: fake.total,
          },
          success: true,
        });
      }

      const pages = fake.pages[recordStatus] ?? [{ records: [] }];
      const cursor = url.searchParams.get("cursor");

      const page =
        cursor === null
          ? pages[0]
          : (pages.find((_, index) => String(index) === cursor) ?? { records: [] });

      return json({
        result: {
          finished: fake.finished,
          id: "job-1",
          status: fake.jobStatus,
          total: fake.total,
          ...page,
        },
        success: true,
      });
    }),
  );

  return { requests, startedUrls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("crawlSeed", () => {
  it("collects counts and https markdown records from a completed job", async () => {
    const { requests, startedUrls } = installFakeCrawl({
      disallowed: 1,
      errored: 0,
      finished: 7,
      jobStatus: "completed",
      pages: {
        completed: [
          {
            cursor: 1,
            records: [
              { markdown: "# Pajamas", status: "completed", url: "https://design.gitlab.com/" },
              { markdown: "nope", status: "completed", url: "http://design.gitlab.com/insecure" },
              { markdown: "   ", status: "completed", url: "https://design.gitlab.com/blank" },
            ],
          },
          {
            records: [
              {
                markdown: "## Components",
                status: "completed",
                url: "https://design.gitlab.com/components/",
              },
            ],
          },
        ],
        disallowed: [
          { records: [{ status: "disallowed", url: "https://design.gitlab.com/private" }] },
        ],
        skipped: [
          { cursor: 1, records: [{ status: "skipped", url: "https://spectrum.adobe.com/" }] },
          { records: [{ status: "skipped", url: "https://x.test/" }] },
        ],
      },
      skipped: 2,
      startStatus: {},
      total: 7,
    });

    const outcome = await crawlSeed(auth, seed);
    expect(startedUrls).toEqual(["https://design.gitlab.com/"]);
    expect(outcome.startUrl).toBe("https://design.gitlab.com/");
    expect(outcome.status).toBe("completed");
    expect(outcome.counts).toEqual({
      disallowed: 1,
      errored: 0,
      finished: 7,
      skipped: 2,
      total: 7,
    });
    expect(outcome.records.map((record) => record.url)).toEqual([
      "https://design.gitlab.com/",
      "https://design.gitlab.com/components/",
    ]);
    expect(requests.filter((request) => request.includes("status=completed"))).toHaveLength(2);
    expect(requests.some((request) => request.includes("status=skipped"))).toBe(false);
    expect(requests.some((request) => request.includes("status=disallowed"))).toBe(false);
    expect(requests.some((request) => request.includes("status=errored"))).toBe(false);
    expect(crawlStoppedEarly(outcome.status, outcome.counts.finished)).toBe(false);
  });

  it("retries once with the fallback start url when the primary start is rejected", async () => {
    const { startedUrls } = installFakeCrawl({
      finished: 1,
      jobStatus: "completed",
      pages: {
        completed: [
          {
            records: [
              { markdown: "readme", status: "completed", url: "https://gitlab.com/readme" },
            ],
          },
        ],
      },
      startStatus: { "https://design.gitlab.com/": 404 },
      total: 1,
    });

    const outcome = await crawlSeed(auth, seed);
    expect(startedUrls).toEqual([
      "https://design.gitlab.com/",
      "https://gitlab.com/gitlab-org/gitlab-services/design.gitlab.com/-/tree/main/contents",
    ]);
    expect(outcome.startUrl).toBe(
      "https://gitlab.com/gitlab-org/gitlab-services/design.gitlab.com/-/tree/main/contents",
    );
    expect(outcome.records).toHaveLength(1);
  });

  it("does not fall back when the primary crawl completes with no records", async () => {
    const { startedUrls } = installFakeCrawl({
      finished: 0,
      jobStatus: "completed",
      pages: {},
      startStatus: {},
      total: 0,
    });

    const outcome = await crawlSeed(auth, seed);
    expect(startedUrls).toEqual(["https://design.gitlab.com/"]);
    expect(outcome.records).toEqual([]);
    expect(outcome.counts).toEqual({
      disallowed: 0,
      errored: 0,
      finished: 0,
      skipped: 0,
      total: 0,
    });
  });

  it("does not switch hosts when an explicit start url is rejected", async () => {
    const explicit = "https://design.gitlab.com/components";

    const { startedUrls } = installFakeCrawl({
      finished: 0,
      jobStatus: "completed",
      pages: {},
      startStatus: { [explicit]: 403 },
      total: 0,
    });

    await expect(startSeedCrawl(auth, seed, explicit)).rejects.toBeInstanceOf(CrawlStartError);
    expect(startedUrls).toEqual([explicit]);
  });

  it("throws with the failing url when the fallback start is rejected too", async () => {
    installFakeCrawl({
      finished: 0,
      jobStatus: "completed",
      pages: {},
      startStatus: {
        "https://design.gitlab.com/": 500,
        "https://gitlab.com/gitlab-org/gitlab-services/design.gitlab.com/-/tree/main/contents": 400,
      },
      total: 0,
    });
    await expect(crawlSeed(auth, seed)).rejects.toThrow(/gitlab\.com\/gitlab-org.*failed 400/);
  });

  it("returns counts instead of throwing when Cloudflare cancels the job for limits", async () => {
    installFakeCrawl({
      errored: 1,
      finished: 4200,
      jobStatus: "cancelled_due_to_limits",
      pages: {},
      startStatus: {},
      total: 5000,
    });
    const outcome = await crawlSeed(auth, seed);
    expect(outcome.status).toBe("cancelled_due_to_limits");
    expect(outcome.counts).toEqual({
      disallowed: 0,
      errored: 1,
      finished: 4200,
      skipped: 0,
      total: 5000,
    });
    expect(crawlStoppedEarly(outcome.status, outcome.counts.finished)).toBe(true);
  });
});
