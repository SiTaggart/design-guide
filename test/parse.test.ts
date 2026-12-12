import { describe, expect, it } from "vitest";
import { MAX_QUERY_CHARS } from "../src/config/instance.ts";
import { parseSearchFields, parseSearchRequest } from "../src/serve/parse.ts";

function searchUrl(query: string): URL {
  return new URL(`https://example.test/v1/search?${query}`);
}

function postSearch(body: string, query: string): Request {
  return new Request(searchUrl(query), {
    body,
    headers: { "content-type": "application/json" },
    method: "POST",
  });
}

describe("parseSearchFields", () => {
  it("rejects a missing query", () => {
    expect(parseSearchFields({})).toEqual({ kind: "query_required" });
    expect(parseSearchFields({ query: "   " })).toEqual({ kind: "query_required" });
  });

  it("rejects a query longer than the cap and keeps one at the cap", () => {
    expect(parseSearchFields({ query: "q".repeat(MAX_QUERY_CHARS + 1) })).toEqual({
      kind: "query_too_long",
    });
    expect(parseSearchFields({ query: `  ${"q".repeat(MAX_QUERY_CHARS)}  ` })).toMatchObject({
      kind: "ok",
      params: { query: "q".repeat(MAX_QUERY_CHARS) },
    });
  });

  it("omits k unless the caller sets it, and clamps a set k to 1..50", () => {
    expect(parseSearchFields({ query: "focus" })).toMatchObject({
      kind: "ok",
      params: { k: undefined, query: "focus" },
    });
    expect(parseSearchFields({ k: 0, query: "focus" })).toMatchObject({
      params: { k: 1 },
    });
    expect(parseSearchFields({ k: 99, query: "focus" })).toMatchObject({
      params: { k: 50 },
    });
    expect(parseSearchFields({ k: "nope", query: "focus" })).toMatchObject({
      params: { k: undefined },
    });
    expect(parseSearchFields({ k: 4, query: "focus" })).toMatchObject({
      params: { k: 4 },
    });
  });

  it("keeps a present body field from falling back to the query string", async () => {
    expect(
      await parseSearchRequest(postSearch('{"query":1}', "query=focus"), searchUrl("query=focus")),
    ).toEqual({
      kind: "query_required",
    });
    expect(
      await parseSearchRequest(
        postSearch('{"query":"focus","system":1}', "system=primer"),
        searchUrl("system=primer"),
      ),
    ).toEqual({ kind: "empty" });
    expect(
      await parseSearchRequest(postSearch("null", "query=focus"), searchUrl("query=focus")),
    ).toEqual({
      kind: "query_required",
    });
    expect(
      await parseSearchRequest(postSearch('{"k":true,"query":"focus"}', "k=3"), searchUrl("k=3")),
    ).toMatchObject({ kind: "ok", params: { k: 1, query: "focus" } });
  });

  it("treats an unknown system as an empty result, not an invented filter", () => {
    expect(parseSearchFields({ query: "focus", system: "bootstrap" })).toEqual({
      kind: "empty",
    });
    expect(parseSearchFields({ query: "focus", system: "react-spectrum" })).toEqual({
      kind: "empty",
    });
    expect(parseSearchFields({ query: "focus", system: "carbon" })).toEqual({
      kind: "empty",
    });
  });
});
