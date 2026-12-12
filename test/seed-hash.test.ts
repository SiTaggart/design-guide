import { describe, expect, it } from "vitest";
import { SEEDS } from "../src/config/seed.ts";
import { seedById } from "../src/config/seed.ts";
import { SEED_HASH, catalogHash, crawlBounds, systemSeedHash } from "../src/index/seed-hash.ts";

describe("seed hashes", () => {
  it("is stable for the current catalog and per-seed payload", () => {
    expect(catalogHash()).toBe(SEED_HASH);
    expect(catalogHash(SEEDS)).toBe(SEED_HASH);
    expect(systemSeedHash(seedById("primer"))).toBe(
      "fec6d3fbc4cc1936500ce8f71a36c6d1b73dcb09e7d3c5a494cd7f22833a55a4",
    );
    expect(SEED_HASH).toBe("9cf4494b7d47b1f07c10877939fa7d52d6b5bc1cffcdffa5cd1d16780523c3f5");
    expect(systemSeedHash(seedById("primer"))).not.toBe(systemSeedHash(seedById("govuk")));
  });

  it("changes the per-seed hash when the crawl bounds change", () => {
    const primer = seedById("primer");
    const bounds = crawlBounds();
    expect(systemSeedHash(primer, { ...bounds, runawayPages: bounds.runawayPages - 1 })).not.toBe(
      systemSeedHash(primer, bounds),
    );
  });

  it("changes the per-seed hash when source is renamed", () => {
    const primer = seedById("primer");
    const renamed = systemSeedHash({ ...primer, source: "Primer Renamed" });
    expect(renamed).not.toBe(systemSeedHash(primer));
  });
});
