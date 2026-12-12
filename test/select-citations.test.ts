import { describe, expect, it } from "vitest";
import { MAX_K, MIN_SEARCH_SCORE } from "../src/config/instance.ts";
import type { Citation } from "../src/config/types.ts";
import { selectCitations } from "../src/serve/select-citations.ts";

function hit(partial: Partial<Citation> & Pick<Citation, "url" | "score">): Citation {
  return {
    passage: partial.passage ?? "guidance",
    score: partial.score,
    source: partial.source ?? "Paste",
    system: partial.system ?? "paste",
    url: partial.url,
  };
}

describe("selectCitations", () => {
  it("drops scores under 0.6, llms index files, and duplicate pages, then sorts by similarity", () => {
    const selected = selectCitations([
      hit({
        passage: "trailing slash",
        score: 0.7,
        url: "https://paste-dsys.com/components/button/",
      }),
      hit({ passage: "best chunk", score: 0.91, url: "https://paste-dsys.com/components/button" }),
      hit({
        passage: "hash copy",
        score: 0.8,
        url: "https://paste-dsys.com/components/button-Xts9ZQlB",
      }),
      hit({ score: 0.99, url: "https://paste-dsys.com/llms.txt" }),
      hit({ score: 0.59, source: "Primer", system: "primer", url: "https://primer.style/button" }),
      hit({
        score: 0.88,
        source: "PatternFly",
        system: "patternfly",
        url: "https://www.patternfly.org/components/alert",
      }),
    ]);

    expect(selected.map((item) => item.score)).toEqual([0.91, 0.88]);
    expect(selected.map((item) => item.url)).toEqual([
      "https://paste-dsys.com/components/button",
      "https://www.patternfly.org/components/alert",
    ]);
    expect(selected.every((item) => item.score >= MIN_SEARCH_SCORE)).toBe(true);
    expect(selected.some((item) => item.url.includes("llms"))).toBe(false);
  });

  it("caps an omitted k at 50 and a larger k at 50", () => {
    const citations = Array.from({ length: 60 }, (_, index) =>
      hit({
        score: 0.6 + index / 1000,
        url: `https://paste-dsys.com/components/item-${index}`,
      }),
    );

    expect(selectCitations(citations)).toHaveLength(MAX_K);
    expect(selectCitations(citations, 1)).toHaveLength(1);
    expect(selectCitations(citations, 80)).toHaveLength(MAX_K);
    expect(selectCitations(citations, 1)[0]?.url).toBe(selectCitations(citations)[0]?.url);
  });

  it("returns nothing when every score is under the floor, including a gibberish query with no match", () => {
    expect(selectCitations([])).toEqual([]);
    expect(
      selectCitations([hit({ score: 0.458, url: "https://paste-dsys.com/components/button" })]),
    ).toEqual([]);
  });
});
