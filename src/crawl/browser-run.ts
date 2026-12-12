import {
  BROWSER_CRAWL_DEPTH,
  BROWSER_CRAWL_LIMIT,
  CRAWL_RUNAWAY_PAGES,
} from "../config/instance.ts";
import type { CrawlCounts, Seed } from "../config/types.ts";
import { fallbackScope } from "./links.ts";

export type CrawlRecord = {
  markdown?: string;
  status: string;
  url: string;
};

export type CrawlAuth = {
  accountId: string;
  apiToken: string;
};

export type CrawlRequestBody = {
  contentUse: "reference";
  crawlPurposes: ["search"];
  depth: number;
  formats: ["markdown"];
  limit: number;
  options: {
    excludePatterns?: Array<string>;
    includeExternalLinks: false;
    includePatterns?: Array<string>;
    includeSubdomains: boolean;
  };
  render: boolean;
  source: "all";
  url: string;
};

export type CrawlOutcome = {
  counts: CrawlCounts;
  records: Array<CrawlRecord>;
  startUrl: string;
  status: string;
};

export type CrawlJobResult = {
  cursor?: string | number | null;
  disallowed?: number;
  errored?: number;
  finished?: number;
  records?: Array<CrawlRecord>;
  skipped?: number;
  status?: string;
  total?: number;
};

export type StartResult = { jobId: string } | { detail: string; httpStatus: number };

export class CrawlStartError extends Error {
  readonly httpStatus: number;

  constructor(httpStatus: number, message: string) {
    super(message);
    this.name = "CrawlStartError";
    this.httpStatus = httpStatus;
  }
}

export const CLI_POLL_INTERVAL_MS = 15_000;

export const CRAWL_POLL_DEADLINE_MS = 7 * 24 * 60 * 60 * 1000;

const MAX_CONSECUTIVE_POLL_FAILURES = 5;

function crawlUrl(accountId: string, jobId?: string): string {
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/browser-rendering/crawl`;

  return jobId ? `${base}/${jobId}` : base;
}

type CrawlApi = {
  detail: string;
  job: CrawlJobResult | null;
  jobId: string | null;
  markdown: string | null | undefined;
  ok: boolean;
  status: number;
};

function isPlainObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isCrawlRecord(
  value: unknown,
): value is { markdown?: unknown; status?: unknown; url: string } {
  return isPlainObject(value) && "url" in value && isString(value.url);
}

async function cfJson(auth: CrawlAuth, url: string, init?: RequestInit): Promise<CrawlApi> {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${auth.apiToken}`);

  if (init?.body) {
    headers.set("content-type", "application/json");
  }

  const response = await fetch(url, { ...init, headers });
  const body: unknown = await response.json();
  const detail = JSON.stringify(isPlainObject(body) && "errors" in body ? body.errors : body);
  let job: CrawlJobResult | null = null;
  let jobId: string | null = null;
  let markdown: string | null = null;

  if (isPlainObject(body) && "result" in body) {
    const result = body.result;

    if (isString(result)) {
      jobId = result;
      markdown = result;
    } else if (isPlainObject(result)) {
      const records: Array<CrawlRecord> = [];

      if ("records" in result && Array.isArray(result.records)) {
        for (const record of result.records) {
          if (!isCrawlRecord(record)) {
            continue;
          }

          const kept: CrawlRecord = {
            status: isString(record.status) ? record.status : "",
            url: record.url,
          };

          if (isString(record.markdown)) {
            kept.markdown = record.markdown;
          }

          records.push(kept);
        }
      }

      job = { records };

      if (
        "cursor" in result &&
        (result.cursor === null || isString(result.cursor) || isFiniteNumber(result.cursor))
      ) {
        job.cursor = result.cursor;
      }

      if ("status" in result && isString(result.status)) {
        job.status = result.status;
      }

      if ("disallowed" in result) {
        job.disallowed = isFiniteNumber(result.disallowed) ? result.disallowed : 0;
      }

      if ("errored" in result) {
        job.errored = isFiniteNumber(result.errored) ? result.errored : 0;
      }

      if ("finished" in result) {
        job.finished = isFiniteNumber(result.finished) ? result.finished : 0;
      }

      if ("skipped" in result) {
        job.skipped = isFiniteNumber(result.skipped) ? result.skipped : 0;
      }

      if ("total" in result) {
        job.total = isFiniteNumber(result.total) ? result.total : 0;
      }
    }
  }

  return { detail, job, jobId, markdown, ok: response.ok, status: response.status };
}

function seedForStart(seed: Seed, startUrl: string): Seed {
  const scoped = fallbackScope(seed);

  if (!scoped?.fallbackStartUrl) {
    return seed;
  }

  const prefix = scoped.fallbackStartUrl.replace(/\/$/, "");

  if (startUrl === prefix || startUrl.startsWith(`${prefix}/`)) {
    return scoped;
  }

  return seed;
}

export function crawlRequestBody(seed: Seed, startUrl: string): CrawlRequestBody {
  const scoped = seedForStart(seed, startUrl);

  const options: CrawlRequestBody["options"] = {
    includeExternalLinks: false,
    includeSubdomains: scoped.includeSubdomains ?? false,
  };

  if (scoped.includePatterns?.length) {
    options.includePatterns = scoped.includePatterns;
  }

  if (scoped.excludePatterns?.length) {
    options.excludePatterns = scoped.excludePatterns;
  }

  return {
    contentUse: "reference",
    crawlPurposes: ["search"],
    depth: BROWSER_CRAWL_DEPTH,
    formats: ["markdown"],
    limit: BROWSER_CRAWL_LIMIT,
    options,
    render: scoped.render ?? true,
    source: "all",
    url: startUrl,
  };
}

/** The crawl job stopped before the site's page list was finished. */
export function crawlStoppedEarly(status: string, finished: number): boolean {
  if (status === "cancelled_due_to_limits") {
    return true;
  }

  return status === "completed" && finished >= BROWSER_CRAWL_LIMIT;
}

/** The safety ceiling. This is incomplete, not a full index. */
export function reachedRunawayCeiling(pages: number): boolean {
  return pages >= CRAWL_RUNAWAY_PAGES;
}

export async function startCrawl(
  auth: CrawlAuth,
  seed: Seed,
  startUrl: string,
): Promise<StartResult> {
  const api = await cfJson(auth, crawlUrl(auth.accountId), {
    body: JSON.stringify(crawlRequestBody(seed, startUrl)),
    method: "POST",
  });

  if (!api.ok) {
    return { detail: api.detail, httpStatus: api.status };
  }

  if (!api.jobId) {
    throw new Error(`crawl start for ${startUrl} returned no job id`);
  }

  return { jobId: api.jobId };
}

export async function fetchPageMarkdown(auth: CrawlAuth, pageUrl: string): Promise<string> {
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${auth.accountId}/browser-rendering/markdown`;

  const api = await cfJson(auth, endpoint, {
    body: JSON.stringify({ url: pageUrl }),
    method: "POST",
  });

  if (!api.ok) {
    throw new Error(`markdown fetch failed ${api.status}: ${api.detail}`);
  }

  if (api.markdown === null || api.markdown === undefined) {
    throw new Error(`markdown fetch for ${pageUrl} returned no document`);
  }

  return api.markdown;
}

export async function pollJob(auth: CrawlAuth, jobId: string): Promise<CrawlJobResult> {
  const api = await cfJson(auth, `${crawlUrl(auth.accountId, jobId)}?limit=1`);

  if (!api.ok) {
    throw new Error(`crawl poll failed ${api.status}: ${api.detail}`);
  }

  return api.job ?? { records: [] };
}

async function waitForJob(auth: CrawlAuth, jobId: string): Promise<CrawlJobResult> {
  const deadline = Date.now() + CRAWL_POLL_DEADLINE_MS;
  let failures = 0;

  while (Date.now() < deadline) {
    try {
      const job = await pollJob(auth, jobId);

      if (job.status && job.status !== "running") {
        return job;
      }

      failures = 0;
    } catch (error) {
      failures += 1;

      if (failures >= MAX_CONSECUTIVE_POLL_FAILURES) {
        throw error;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, CLI_POLL_INTERVAL_MS));
  }

  throw new Error(`crawl ${jobId} still running at the poll deadline`);
}

export async function fetchCrawlPage(
  auth: CrawlAuth,
  jobId: string,
  recordStatus: string,
  cursor?: string | number,
  limit = 1,
): Promise<{ cursor: string | number | null; records: Array<CrawlRecord> }> {
  const query = new URL(crawlUrl(auth.accountId, jobId));
  query.searchParams.set("status", recordStatus);
  query.searchParams.set("limit", String(limit));

  if (cursor !== undefined) {
    query.searchParams.set("cursor", String(cursor));
  }

  const api = await cfJson(auth, query.toString());

  if (!api.ok) {
    throw new Error(`crawl results failed ${api.status}: ${api.detail}`);
  }

  const result = api.job ?? { records: [] };
  const next = result.cursor;

  if (next === undefined || next === null || next === "" || next === cursor) {
    return { cursor: null, records: result.records ?? [] };
  }

  return { cursor: next, records: result.records ?? [] };
}

async function* pageRecords(
  auth: CrawlAuth,
  jobId: string,
  recordStatus: string,
): AsyncGenerator<Array<CrawlRecord>> {
  let cursor: string | number | undefined;

  for (;;) {
    const page = await fetchCrawlPage(auth, jobId, recordStatus, cursor);
    yield page.records;

    if (page.cursor === null) {
      return;
    }

    cursor = page.cursor;
  }
}

async function completedRecords(auth: CrawlAuth, jobId: string): Promise<Array<CrawlRecord>> {
  const byUrl = new Map<string, CrawlRecord>();

  for await (const page of pageRecords(auth, jobId, "completed")) {
    for (const record of page) {
      if (
        record.status === "completed" &&
        record.markdown?.trim() &&
        record.url.startsWith("https://")
      ) {
        byUrl.set(record.url, record);
      }
    }
  }

  return [...byUrl.values()];
}

export async function startSeedCrawl(
  auth: CrawlAuth,
  seed: Seed,
  startUrlOverride?: string,
): Promise<{ jobId: string; startUrl: string }> {
  if (startUrlOverride) {
    const started = await startCrawl(auth, seed, startUrlOverride);

    if ("httpStatus" in started) {
      throw new CrawlStartError(
        started.httpStatus,
        `crawl start for ${startUrlOverride} failed ${started.httpStatus}: ${started.detail}`,
      );
    }

    return { jobId: started.jobId, startUrl: startUrlOverride };
  }

  let startUrl = seed.startUrl;
  let started = await startCrawl(auth, seed, startUrl);

  if (
    "httpStatus" in started &&
    seed.fallbackStartUrl &&
    started.httpStatus >= 400 &&
    started.httpStatus < 600
  ) {
    startUrl = fallbackScope(seed)?.startUrl ?? seed.fallbackStartUrl;
    started = await startCrawl(auth, seed, startUrl);
  }

  if ("httpStatus" in started) {
    throw new CrawlStartError(
      started.httpStatus,
      `crawl start for ${startUrl} failed ${started.httpStatus}: ${started.detail}`,
    );
  }

  return { jobId: started.jobId, startUrl };
}

export function crawlStatusCounts(
  job: Pick<CrawlJobResult, "total" | "finished" | "skipped" | "disallowed" | "errored">,
): CrawlCounts {
  return {
    disallowed: job.disallowed ?? 0,
    errored: job.errored ?? 0,
    finished: job.finished ?? 0,
    skipped: job.skipped ?? 0,
    total: job.total ?? 0,
  };
}

export async function collectOutcome(
  auth: CrawlAuth,
  jobId: string,
  startUrl: string,
  job: Pick<CrawlJobResult, "status" | "total" | "finished" | "skipped" | "disallowed" | "errored">,
): Promise<CrawlOutcome> {
  return {
    counts: crawlStatusCounts(job),
    records: await completedRecords(auth, jobId),
    startUrl,
    status: job.status ?? "unknown",
  };
}

export async function crawlSeed(auth: CrawlAuth, seed: Seed): Promise<CrawlOutcome> {
  const started = await startSeedCrawl(auth, seed);
  const job = await waitForJob(auth, started.jobId);

  return collectOutcome(auth, started.jobId, started.startUrl, job);
}
