import { describe, expect, it } from "vitest";
import { mapChunks } from "../src/serve/map-chunks.ts";
import { fixtureChunks, invalidChunks, withVectorScore } from "./fixtures/chunks.ts";

const fixtureCitations = [
  {
    passage:
      "ComboBox supports arrow keys, Enter to select, and Escape to close. Focus stays on the input while the listbox is open.",
    score: 0.81,
    source: "Paste",
    system: "paste",
    url: "https://paste-dsys.com/",
  },
  {
    passage:
      "Select keeps keyboard focus in the text input. Arrow keys move active descendant in the listbox without shifting DOM focus.",
    score: 0.72,
    source: "Primer",
    system: "primer",
    url: "https://primer.style/product/components/select/react/accessibility",
  },
  {
    passage:
      "USWDS combo box documents keyboard interaction for the input and listbox, including focus visible on the selected option.",
    score: 0.65,
    source: "USWDS",
    system: "uswds",
    url: "https://designsystem.digital.gov/components/combo-box/",
  },
];

describe("mapChunks", () => {
  it("copies passage text, https metadata, and the vector similarity score", () => {
    expect(mapChunks(fixtureChunks)).toEqual(fixtureCitations);
  });

  it("drops empty passages, empty sources, and non-https urls", () => {
    expect(mapChunks(invalidChunks)).toEqual([]);
  });

  it("returns an empty list when the index is empty", () => {
    expect(mapChunks([])).toEqual([]);
  });

  it("uses the item key when source metadata is missing", () => {
    const mapped = mapChunks([
      {
        item: {
          key: "govuk/gen/dddd.md",
          metadata: {
            source_url: "https://design-system.service.gov.uk/components/select/",
          },
        },
        score: 1,
        scoring_details: { vector_score: 0.7 },
        text: "keyboard focus remains on the combobox input",
      },
    ]);

    expect(mapped).toEqual([
      {
        passage: "keyboard focus remains on the combobox input",
        score: 0.7,
        source: "govuk/gen/dddd.md",
        system: "",
        url: "https://design-system.service.gov.uk/components/select/",
      },
    ]);
  });

  it("publishes the vector similarity score and ignores a fused chunk score of 1", () => {
    const mapped = mapChunks([
      withVectorScore(
        {
          item: {
            metadata: {
              source: "Primer",
              source_url: "https://primer.style/",
              system: "primer",
            },
          },
          score: 1,
          text: "boundary keep",
        },
        0.6,
      ),
      withVectorScore(
        {
          item: {
            metadata: {
              source: "USWDS",
              source_url: "https://designsystem.digital.gov/",
              system: "uswds",
            },
          },
          score: 1,
          text: "just below",
        },
        0.59,
      ),
    ]);

    expect(mapped.map((hit) => hit.score)).toEqual([0.6, 0.59]);
  });

  it("drops one malformed hit and keeps a valid hit", () => {
    const mapped = mapChunks([
      {
        item: {
          metadata: { source: 123, source_url: 456, system: true },
        },
        scoring_details: { vector_score: 0.8 },
        text: 99,
      },
      {
        item: {
          metadata: {
            source: "Paste",
            source_url: "https://paste-dsys.com/",
            system: "paste",
          },
        },
        scoring_details: { vector_score: 0.7 },
        text: "good hit",
      },
    ]);

    expect(mapped).toEqual([
      {
        passage: "good hit",
        score: 0.7,
        source: "Paste",
        system: "paste",
        url: "https://paste-dsys.com/",
      },
    ]);
  });

  it("drops missing, string, out-of-range, and NaN scores without inventing a value", () => {
    const metadata = {
      source: "Primer",
      source_url: "https://primer.style/",
      system: "primer",
    };

    expect(
      mapChunks([
        { item: { metadata }, score: 1, scoring_details: { vector_score: 0.9 }, text: "kept" },
        { item: { metadata }, score: 1, text: "missing score" },
        {
          item: { metadata },
          score: 1,
          scoring_details: { vector_score: "0.9" },
          text: "string score",
        },
        {
          item: { metadata },
          score: 0.9,
          scoring_details: { vector_score: 1.1 },
          text: "out of range",
        },
        {
          item: { metadata },
          score: 0.9,
          scoring_details: { vector_score: Number.NaN },
          text: "nan score",
        },
      ]),
    ).toEqual([
      {
        passage: "kept",
        score: 0.9,
        source: "Primer",
        system: "primer",
        url: "https://primer.style/",
      },
    ]);
  });
});
