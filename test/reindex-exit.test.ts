import { describe, expect, it } from "vitest";
import { SYSTEM_IDS, type Seed, type SystemId } from "../src/config/types.ts";
import {
  fitsItem,
  isDroppedSystemKey,
  isStubGeneration,
  reindexExitCode,
  type SystemReindexResult,
} from "../src/index/reindex.ts";
import { seedById } from "../src/config/seed.ts";

function result(system: SystemId, indexed: number, hitLimit = false): SystemReindexResult {
  return {
    crawl: { disallowed: 0, errored: 0, finished: indexed, skipped: 0, total: indexed },
    hitLimit,
    indexed,
    keptPrevious: indexed === 0,
    startUrl: `https://${system}.test/`,
    system,
  };
}

describe("reindexExitCode", () => {
  it("fails when any system hit the crawl limit or is incomplete", () => {
    expect(reindexExitCode([result("primer", 900), result("govuk", 0, true)])).toBe(1);
    expect(
      reindexExitCode([result("primer", 900), { ...result("govuk", 4), incomplete: true }]),
    ).toBe(1);
  });

  it("fails when every system kept its previous generation", () => {
    expect(reindexExitCode([result("primer", 0), result("govuk", 0)])).toBe(1);
    expect(reindexExitCode([result("primer", 0)])).toBe(1);
  });

  it("succeeds when at least one system indexed", () => {
    expect(reindexExitCode([result("primer", 900), result("govuk", 0)])).toBe(0);
  });
});

describe("isStubGeneration", () => {
  it("rejects a 0-page or 1-page usable set", () => {
    expect(isStubGeneration(0)).toBe(true);
    expect(isStubGeneration(1)).toBe(true);
    expect(isStubGeneration(2)).toBe(false);
    expect(isStubGeneration(40)).toBe(false);
  });
});

function suffixPage(url: string) {
  return { markdown: "# docs", status: "completed", url };
}

describe("fitsItem", () => {
  const filtered: Seed = { ...seedById("primer"), indexUrlSuffixes: [".md", ".mdx"] };
  const primer = seedById("primer");

  it("indexes only md and mdx urls when a seed sets indexUrlSuffixes", () => {
    expect(fitsItem(suffixPage("https://primer.style/index.mdx"), filtered)).toBe(true);
    expect(fitsItem(suffixPage("https://primer.style/ComboBox.md"), filtered)).toBe(true);
    expect(fitsItem(suffixPage("https://primer.style/WelcomeHeader.tsx"), filtered)).toBe(false);
  });

  it("does not apply suffix filters to other seeds", () => {
    expect(fitsItem(suffixPage("https://primer.style/components/button"), primer)).toBe(true);
  });

  it("does not index an llms.txt file", () => {
    expect(fitsItem(suffixPage("https://cloudscape.design/llms.txt"), primer)).toBe(false);
    expect(fitsItem(suffixPage("https://cloudscape.design/llms-full.txt"), primer)).toBe(false);
    expect(
      fitsItem(suffixPage("https://cloudscape.design/gen-ai/ai-tools/llms-txt-files/"), primer),
    ).toBe(true);
  });
});

describe("isDroppedSystemKey", () => {
  it("matches keys whose prefix is a parked system", () => {
    expect(isDroppedSystemKey("react-spectrum/20260908t061435z/8506864cbf332c6e.md")).toBe(true);
    expect(isDroppedSystemKey("carbon/gen/deadbeef.md")).toBe(true);
  });

  it("does not match keys whose prefix is a seeded system", () => {
    for (const id of SYSTEM_IDS) {
      expect(isDroppedSystemKey(`${id}/gen/aaaa.md`)).toBe(false);
    }
  });

  it("matches a non-system prefix and ignores an empty or slash-only key", () => {
    expect(isDroppedSystemKey("bootstrap/docs.md")).toBe(true);
    expect(isDroppedSystemKey("")).toBe(false);
    expect(isDroppedSystemKey("/orphan.md")).toBe(false);
  });
});
