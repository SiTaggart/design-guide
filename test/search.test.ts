import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SearchCall, WorkerEnv } from "../src/index/ai-search.ts";
import type { SearchChunk } from "../src/config/types.ts";
import worker from "../src/worker.ts";
import { fixtureChunks, withVectorScore } from "./fixtures/chunks.ts";
import { MAX_QUERY_CHARS, RETRIEVAL_CANDIDATES, MIN_SEARCH_SCORE } from "../src/config/instance.ts";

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

function envWithIndex(chunks: typeof fixtureChunks, ready = true) {
  const calls: Array<SearchCall> = [];

  return {
    calls,
    env: {
      AI_SEARCH: {
        get: () => ({
          items: {
            list: async () => ({ result: ready ? [{ status: "completed" }] : [] }),
          },
          search: async (input: SearchCall) => {
            calls.push(input);

            if (input.query.includes("no-such-passage")) {
              return { chunks: [] };
            }

            return { chunks };
          },
        }),
      },
    },
  };
}

describe("HTTP search against a fixture index", () => {
  it("returns 400 when the query is longer than the cap and does not search", async () => {
    const { calls, env } = envWithIndex(fixtureChunks);
    const overLong = "q".repeat(MAX_QUERY_CHARS + 1);

    const posted = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ query: overLong }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(posted.status).toBe(400);
    expect(await posted.json()).toEqual({ error: "query_too_long" });

    const gotten = await worker.fetch(
      new Request(`https://example.test/v1/search?query=${overLong}`),
      env,
    );

    expect(gotten.status).toBe(400);
    expect(await gotten.json()).toEqual({ error: "query_too_long" });
    expect(calls).toEqual([]);
  });

  it("accepts a query of the cap in code points and rejects one more", async () => {
    const { calls, env } = envWithIndex(fixtureChunks);
    const atCap = "😀".repeat(MAX_QUERY_CHARS);

    const posted = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ query: atCap }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(posted.status).toBe(200);
    expect(calls.map((call) => call.query)).toEqual([atCap]);

    const rejected = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ query: `${atCap}😀` }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "query_too_long" });
    expect(calls.map((call) => call.query)).toEqual([atCap]);
  });

  it("returns 400 when query is missing", async () => {
    const { env } = envWithIndex(fixtureChunks);

    const response = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ k: 4 }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "query_required" });
  });

  it("returns an empty results list when the index matches nothing", async () => {
    const { calls, env } = envWithIndex(fixtureChunks);

    const response = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ query: "no-such-passage" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: [] });
    expect(calls[0].query).toBe("no-such-passage");
    expect(calls[0].ai_search_options.query_rewrite.enabled).toBe(false);
  });

  it("maps fixture chunks to citation JSON and never sends messages", async () => {
    const { calls, env } = envWithIndex(fixtureChunks);

    const response = await worker.fetch(
      new Request(
        "https://example.test/v1/search?query=accessible%20combobox%20or%20listbox%20keyboard%20and%20focus%20guidance&k=8",
      ),
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: fixtureCitations });
    expect(calls[0]).not.toHaveProperty("messages");
    expect(calls[0].ai_search_options.query_rewrite).toEqual({ enabled: false });
    expect(calls[0].ai_search_options.reranking).toEqual({ enabled: false });
    expect(calls[0].ai_search_options.retrieval).toEqual({
      max_num_results: RETRIEVAL_CANDIDATES,
      retrieval_type: "vector",
    });
  });

  it("omits a 0.59 hit from citation JSON and keeps a 0.6 hit", async () => {
    const extra: Array<SearchChunk> = [
      withVectorScore(
        {
          item: {
            metadata: {
              source: "GOV.UK",
              source_url: "https://design-system.service.gov.uk/",
              system: "govuk",
            },
          },
          score: 1,
          text: "just below",
        },
        0.59,
      ),
      withVectorScore(
        {
          item: {
            metadata: {
              source: "NHS",
              source_url: "https://service-manual.nhs.uk/",
              system: "nhs",
            },
          },
          score: 1,
          text: "boundary keep",
        },
        0.6,
      ),
    ];

    const { env } = envWithIndex([...fixtureChunks, ...extra]);

    const response = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({
          query: "accessible combobox or listbox keyboard and focus guidance",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [
        ...fixtureCitations,
        {
          passage: "boundary keep",
          score: 0.6,
          source: "NHS",
          system: "nhs",
          url: "https://service-manual.nhs.uk/",
        },
      ],
    });
  });

  it("drops missing, string, out-of-range, and NaN scores from HTTP results", async () => {
    const metadata = {
      source: "GOV.UK",
      source_url: "https://design-system.service.gov.uk/",
      system: "govuk",
    };

    const extras: Array<SearchChunk> = [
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
    ];

    const { env } = envWithIndex([...fixtureChunks, ...extras]);

    const response = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({
          query: "accessible combobox or listbox keyboard and focus guidance",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: fixtureCitations });
  });

  it("omits a hit under 0.6 and keeps a hit at or above it", async () => {
    const chunks: Array<SearchChunk> = [
      withVectorScore(
        {
          item: {
            metadata: {
              source: "Paste",
              source_url: "https://paste-dsys.com/components/button",
              system: "paste",
            },
          },
          score: 1,
          text: "Buttons show the actions available on a page.",
        },
        0.458,
      ),
      withVectorScore(
        {
          item: {
            metadata: {
              source: "Paste",
              source_url: "https://paste-dsys.com/page-templates/wizard",
              system: "paste",
            },
          },
          score: 1,
          text: "The wizard includes a Button.",
        },
        0.833,
      ),
    ];

    const { env } = envWithIndex(chunks);

    const response = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ query: "Paste buttons guidance" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(response.status).toBe(200);
    // SAFETY: the JSON or row matches the asserted document.
    const body = (await response.json()) as { results: Array<{ score: number; url: string }> };
    expect(body.results.map((hit) => ({ score: hit.score, url: hit.url }))).toEqual([
      { score: 0.833, url: "https://paste-dsys.com/page-templates/wizard" },
    ]);
    expect(body.results.every((hit) => hit.score >= MIN_SEARCH_SCORE)).toBe(true);
  });

  it("returns an empty results list when every hit scores below 0.6", async () => {
    const low = fixtureChunks.map((chunk) => withVectorScore({ ...chunk, score: 1 }, 0.59));
    const { env } = envWithIndex(low);

    const response = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({
          query: "accessible combobox or listbox keyboard and focus guidance",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: [] });
  });

  it("returns 503 from /health when no completed items exist", async () => {
    const { env } = envWithIndex(fixtureChunks, false);
    const response = await worker.fetch(new Request("https://example.test/health"), env);
    expect(response.status).toBe(503);
  });

  it("keeps chat completions and messages off the query path", () => {
    const serve = readFileSync("src/serve/search.ts", "utf8");
    const client = readFileSync("src/index/ai-search.ts", "utf8");
    expect(`${serve}\n${client}`).not.toMatch(/chatCompletions|messages/);
  });

  it("returns 503 when search cannot reach a ready index", async () => {
    const env: WorkerEnv = {
      AI_SEARCH: {
        get: () => ({
          items: { list: async () => ({ result: [] }) },
          search: async () => {
            throw new Error("instance missing");
          },
        }),
      },
    };

    const response = await worker.fetch(
      new Request("https://example.test/v1/search?query=combobox"),
      env,
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "index_not_ready" });
  });

  it("returns 200 from /health when the index is ready", async () => {
    const { env } = envWithIndex(fixtureChunks, true);
    const response = await worker.fetch(new Request("https://example.test/health"), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });
});
