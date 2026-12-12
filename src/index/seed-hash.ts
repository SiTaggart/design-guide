import { createHash } from "node:crypto";
import {
  BROWSER_CRAWL_DEPTH,
  BROWSER_CRAWL_LIMIT,
  CRAWL_RUNAWAY_PAGES,
} from "../config/instance.ts";
import { SEEDS } from "../config/seed.ts";
import type { Seed, SystemId } from "../config/types.ts";

export type CrawlBounds = {
  browserCrawlDepth: number;
  browserCrawlLimit: number;
  runawayPages: number;
};

export function crawlBounds(): CrawlBounds {
  return {
    browserCrawlDepth: BROWSER_CRAWL_DEPTH,
    browserCrawlLimit: BROWSER_CRAWL_LIMIT,
    runawayPages: CRAWL_RUNAWAY_PAGES,
  };
}

export function seedHashKey(id: SystemId): string {
  return `seedHash/${id}`;
}

type HashValue = string | number | boolean | null | Array<string>;

export function systemSeedHash(seed: Seed, bounds: CrawlBounds = crawlBounds()): string {
  const fields: Array<readonly [string, HashValue]> = [
    ["id", seed.id],
    ["source", seed.source],
    ["startUrl", seed.startUrl],
    ["fallbackStartUrl", seed.fallbackStartUrl ?? null],
    ["includePatterns", seed.includePatterns ?? null],
    ["excludePatterns", seed.excludePatterns ?? null],
    ["indexUrlSuffixes", seed.indexUrlSuffixes ?? null],
    ["render", seed.render ?? true],
    ["includeSubdomains", seed.includeSubdomains ?? false],
    ["browserCrawlLimit", bounds.browserCrawlLimit],
    ["browserCrawlDepth", bounds.browserCrawlDepth],
    ["runawayPages", bounds.runawayPages],
  ];

  const payload: Record<string, HashValue> = {};

  for (const [key, value] of fields) {
    payload[key] = value;
  }

  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function catalogHash(seeds: ReadonlyArray<Seed> = SEEDS): string {
  const hashes = [...seeds]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((seed) => systemSeedHash(seed));

  return createHash("sha256").update(hashes.join("")).digest("hex");
}

export const SEED_HASH = catalogHash();
