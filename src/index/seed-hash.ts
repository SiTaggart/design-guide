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

export function systemSeedHash(seed: Seed, bounds: CrawlBounds = crawlBounds()): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        browserCrawlDepth: bounds.browserCrawlDepth,
        browserCrawlLimit: bounds.browserCrawlLimit,
        excludePatterns: seed.excludePatterns ?? null,
        fallbackStartUrl: seed.fallbackStartUrl ?? null,
        id: seed.id,
        includePatterns: seed.includePatterns ?? null,
        includeSubdomains: seed.includeSubdomains ?? false,
        indexUrlSuffixes: seed.indexUrlSuffixes ?? null,
        render: seed.render ?? true,
        runawayPages: bounds.runawayPages,
        source: seed.source,
        startUrl: seed.startUrl,
      }),
    )
    .digest("hex");
}

export function catalogHash(seeds: ReadonlyArray<Seed> = SEEDS): string {
  const hashes = [...seeds]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((seed) => systemSeedHash(seed));

  return createHash("sha256").update(hashes.join("")).digest("hex");
}

export const SEED_HASH = catalogHash();
