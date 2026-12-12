import { describe, expect, it } from "vitest";
import { SYSTEM_IDS, type SystemId } from "../src/config/types.ts";
import type { WorkerEnv } from "../src/index/ai-search.ts";
import { fixtureChunks } from "./fixtures/chunks.ts";
import { envWithIndex, memoryKV, parksKvGetRaw, parksKvGetThrows } from "./helpers/index-env.ts";
import {
  clearPark,
  liveSystemIds,
  loadLiveSystemIds,
  PARKS_KEY,
  readParks,
} from "../src/index/parks.ts";
import { parseSearchFields } from "../src/serve/parse.ts";
import worker from "../src/worker.ts";

type RpcCall = {
  id?: number;
  jsonrpc: "2.0";
  method: string;
  params?: {
    arguments?: { k?: number; query?: string; system?: string };
    name?: string;
  };
};

async function mcpRpc(env: Parameters<typeof worker.fetch>[1], body: RpcCall) {
  const response = await worker.fetch(
    new Request("https://example.test/mcp", {
      body: JSON.stringify(body),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      method: "POST",
    }),
    env,
  );

  const text = await response.text();

  const frames = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .filter(Boolean);

  return JSON.parse(frames.at(-1) ?? text);
}

const GOLDEN = "accessible combobox or listbox keyboard and focus guidance";

describe("park state", () => {
  it("treats a missing INDEX as an empty park map and the full live set", async () => {
    const { env } = envWithIndex(fixtureChunks);
    expect(await readParks(env)).toEqual({ kind: "ok", parks: {} });
    expect(await loadLiveSystemIds(env)).toEqual(new Set(SYSTEM_IDS));
    expect(liveSystemIds({})).toEqual([...SYSTEM_IDS]);
  });

  it("writes a stub park that parse and HTTP search treat as unknown", async () => {
    const kv = memoryKV();
    const { calls, env } = envWithIndex(fixtureChunks, true, { INDEX: kv });
    await putPark(env, "garden", 1, "2026-09-27T00:00:00.000Z");
    expect(await readParks(env)).toEqual({
      kind: "ok",
      parks: { garden: { at: "2026-09-27T00:00:00.000Z", reason: "stub", usable: 1 } },
    });
    expect(
      parseSearchFields({ query: "focus", system: "garden" }, await loadLiveSystemIds(env)),
    ).toEqual({
      kind: "empty",
    });
    expect(
      parseSearchFields({ query: "focus", system: "primer" }, await loadLiveSystemIds(env)),
    ).toMatchObject({
      kind: "ok",
      params: { system: "primer" },
    });

    const filtered = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ query: GOLDEN, system: "garden" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(filtered.status).toBe(200);
    expect(await filtered.json()).toEqual({ results: [] });
    expect(calls).toEqual([]);
  });

  it("drops parked-system citations from an unfiltered search", async () => {
    const kv = memoryKV();
    const { env } = envWithIndex(fixtureChunks, true, { INDEX: kv });
    await putPark(env, "paste", 0);

    const response = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ query: GOLDEN }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    // SAFETY: the JSON or row matches the asserted document.
    const body = (await response.json()) as { results: Array<{ system: string }> };
    expect(body.results.map((hit) => hit.system)).toEqual(["primer", "uswds"]);
  });

  it("excludes parked systems at retrieval so they do not consume k", async () => {
    const kv = memoryKV();
    const { calls, env } = envWithIndex(fixtureChunks, true, { INDEX: kv });
    await putPark(env, "paste", 0);

    const response = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ k: 1, query: GOLDEN }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    // SAFETY: the JSON or row matches the asserted document.
    const body = (await response.json()) as { results: Array<{ system: string }> };
    expect(calls[0]?.ai_search_options.retrieval.max_num_results).toBe(50);
    expect(calls[0]?.ai_search_options.retrieval.filters).toEqual({ system: { $nin: ["paste"] } });
    expect(body.results.map((hit) => hit.system)).toEqual(["primer"]);
  });

  it("excludes a parked system from the MCP skill enum", async () => {
    const kv = memoryKV();
    const { calls, env } = envWithIndex(fixtureChunks, true, { INDEX: kv });
    await putPark(env, "garden", 1);

    // SAFETY: the JSON or row matches the asserted document.
    const listed = (await mcpRpc(env, { id: 1, jsonrpc: "2.0", method: "tools/list" })) as {
      result: {
        tools: Array<{ inputSchema: { properties?: { system?: { enum?: Array<string> } } } }>;
      };
    };

    expect(listed.result.tools[0]?.inputSchema.properties?.system?.enum).toEqual(
      SYSTEM_IDS.filter((id) => id !== "garden"),
    );

    // SAFETY: the JSON or row matches the asserted document.
    const called = (await mcpRpc(env, {
      id: 2,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { query: GOLDEN, system: "garden" },
        name: "search_design_guidance",
      },
    })) as { result: { isError?: boolean } };

    expect(called.result.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it("omits the system enum when every seed is parked", async () => {
    const kv = memoryKV();
    const { env } = envWithIndex(fixtureChunks, true, { INDEX: kv });

    for (const id of SYSTEM_IDS) {
      await putPark(env, id, 0);
    }

    // SAFETY: the JSON or row matches the asserted document.
    const listed = (await mcpRpc(env, { id: 1, jsonrpc: "2.0", method: "tools/list" })) as {
      result: {
        tools: Array<{ inputSchema: { properties?: { system?: { enum?: Array<string> } } } }>;
      };
    };

    expect(listed.result.tools[0]?.inputSchema.properties?.system).toBeUndefined();
  });

  it("returns a parked system to search and MCP after persist clears the park", async () => {
    const gardenChunk = {
      item: {
        key: "garden/gen/dddd.md",
        metadata: {
          source: "Garden",
          source_url: "https://garden.zendesk.com/",
          system: "garden",
        },
      },
      score: 0.84,
      scoring_details: { vector_score: 0.84 },
      text: "Garden combobox keeps keyboard focus in the input while the listbox is open.",
    };

    const kv = memoryKV();
    const { calls, env } = envWithIndex([gardenChunk], true, { INDEX: kv });
    await putPark(env, "garden", 1);

    const parked = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ query: GOLDEN, system: "garden" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(parked.status).toBe(200);
    expect(await parked.json()).toEqual({ results: [] });
    expect(calls).toEqual([]);
    await clearPark(env, "garden");
    expect(
      parseSearchFields({ query: "focus", system: "garden" }, await loadLiveSystemIds(env)),
    ).toEqual({
      kind: "ok",
      params: { k: undefined, query: "focus", system: "garden" },
    });

    const searched = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ query: GOLDEN, system: "garden" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(searched.status).toBe(200);
    expect(await searched.json()).toEqual({
      results: [
        {
          passage: "Garden combobox keeps keyboard focus in the input while the listbox is open.",
          score: 0.84,
          source: "Garden",
          system: "garden",
          url: "https://garden.zendesk.com/",
        },
      ],
    });

    // SAFETY: the JSON or row matches the asserted document.
    const listed = (await mcpRpc(env, { id: 1, jsonrpc: "2.0", method: "tools/list" })) as {
      result: {
        tools: Array<{ inputSchema: { properties?: { system?: { enum?: Array<string> } } } }>;
      };
    };

    expect(listed.result.tools[0]?.inputSchema.properties?.system?.enum).toEqual([...SYSTEM_IDS]);

    // SAFETY: the JSON or row matches the asserted document.
    const called = (await mcpRpc(env, {
      id: 2,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { query: GOLDEN, system: "garden" },
        name: "search_design_guidance",
      },
    })) as { result: { content?: Array<{ text: string }>; isError?: boolean } };

    expect(called.result.isError).toBeUndefined();
    expect(JSON.parse(called.result.content?.[0]?.text ?? "")).toEqual({
      results: [
        {
          passage: "Garden combobox keeps keyboard focus in the input while the listbox is open.",
          score: 0.84,
          source: "Garden",
          system: "garden",
          url: "https://garden.zendesk.com/",
        },
      ],
    });
  });

  it("treats a missing parks key as an empty map", async () => {
    const kv = parksKvGetRaw(memoryKV(), null);
    const { env } = envWithIndex(fixtureChunks, true, { INDEX: kv });
    expect(await readParks(env)).toEqual({ kind: "ok", parks: {} });
  });

  it("treats parks KV get or parse failure as unread, not empty", async () => {
    const thrown = parksKvGetThrows(memoryKV());
    const junk = parksKvGetRaw(memoryKV(), "{not-json");
    expect(await readParks(envWithIndex(fixtureChunks, true, { INDEX: thrown }).env)).toEqual({
      kind: "unread",
    });
    expect(await readParks(envWithIndex(fixtureChunks, true, { INDEX: junk }).env)).toEqual({
      kind: "unread",
    });
  });

  it("returns 503 index_not_ready from search and MCP when parks are unread", async () => {
    const kv = parksKvGetThrows(memoryKV());
    const { calls, env } = envWithIndex(fixtureChunks, true, { INDEX: kv });

    const searched = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ query: GOLDEN, system: "garden" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(searched.status).toBe(503);
    expect(await searched.json()).toEqual({ error: "index_not_ready" });

    const listed = await worker.fetch(
      new Request("https://example.test/mcp", {
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        method: "POST",
      }),
      env,
    );

    expect(listed.status).toBe(503);
    expect(await listed.json()).toEqual({ error: "index_not_ready" });
    expect(calls).toEqual([]);
  });

  it("has no manual unpark HTTP route", async () => {
    const { env } = envWithIndex(fixtureChunks);

    for (const method of ["GET", "POST"] as const) {
      const response = await worker.fetch(
        new Request("https://example.test/v1/unpark", { method }),
        env,
      );

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
  });
});

async function putPark(
  env: WorkerEnv,
  system: SystemId,
  usable: number,
  at = new Date().toISOString(),
): Promise<void> {
  const read = await readParks(env);
  const parks = read.kind === "ok" ? { ...read.parks } : {};
  parks[system] = { at, reason: "stub", usable };
  await env.INDEX?.put(PARKS_KEY, JSON.stringify(parks));
}
