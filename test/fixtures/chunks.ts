import type { SearchChunk } from "../../src/config/types.ts";

export function withVectorScore(chunk: SearchChunk, score: number): SearchChunk {
  return {
    ...chunk,
    score: 1,
    scoring_details: { ...chunk.scoring_details, vector_score: score },
  };
}

export const fixtureChunks: Array<SearchChunk> = [
  {
    item: {
      key: "paste/gen/aaaa.md",
      metadata: {
        source: "Paste",
        source_url: "https://paste-dsys.com/",
        system: "paste",
      },
    },
    score: 1,
    scoring_details: { vector_score: 0.81 },
    text: "ComboBox supports arrow keys, Enter to select, and Escape to close. Focus stays on the input while the listbox is open.",
  },
  {
    item: {
      key: "primer/gen/bbbb.md",
      metadata: {
        source: "Primer",
        source_url: "https://primer.style/product/components/select/react/accessibility",
        system: "primer",
      },
    },
    score: 1,
    scoring_details: { vector_score: 0.72 },
    text: "Select keeps keyboard focus in the text input. Arrow keys move active descendant in the listbox without shifting DOM focus.",
  },
  {
    item: {
      key: "uswds/gen/cccc.md",
      metadata: {
        source: "USWDS",
        source_url: "https://designsystem.digital.gov/components/combo-box/",
        system: "uswds",
      },
    },
    score: 1,
    scoring_details: { vector_score: 0.65 },
    text: "USWDS combo box documents keyboard interaction for the input and listbox, including focus visible on the selected option.",
  },
];

export const invalidChunks: Array<SearchChunk> = [
  {
    item: { metadata: { source: "X", source_url: "https://example.com/" } },
    score: 1,
    scoring_details: { vector_score: 0.9 },
    text: "   ",
  },
  {
    item: { metadata: { source: "", source_url: "https://example.com/" } },
    score: 1,
    scoring_details: { vector_score: 0.9 },
    text: "kept out",
  },
  {
    item: { metadata: { source: "X", source_url: "http://example.com/insecure" } },
    score: 1,
    scoring_details: { vector_score: 0.9 },
    text: "http only",
  },
  {
    item: { metadata: { source: "X" } },
    score: 1,
    scoring_details: { vector_score: 0.9 },
    text: "no url",
  },
];
