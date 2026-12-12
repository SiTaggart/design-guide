import { describe, expect, it } from "vitest";
import { MAX_QUERY_CHARS } from "../src/config/instance.ts";
import type { SearchCall, WorkerEnv } from "../src/index/ai-search.ts";
import { SYSTEM_IDS, type SearchChunk } from "../src/config/types.ts";
import worker from "../src/worker.ts";
import { fixtureChunks, withVectorScore } from "./fixtures/chunks.ts";

const GOLDEN_QUERY = "accessible combobox or listbox keyboard and focus guidance";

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

function envWithIndex(chunks: Array<SearchChunk>, ready = true) {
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

type RpcCall = {
  id?: number;
  jsonrpc?: "2.0";
  method?: string;
  params?: {
    arguments?: { k?: number; query?: string; system?: string };
    capabilities?: { tools?: { listChanged?: boolean } };
    clientInfo?: { name: string; version: string };
    name?: string;
    protocolVersion?: string;
  };
};

type RpcEnvelope = {
  error?: { code: number };
  id?: number;
  jsonrpc?: string;
  result?: {
    content?: Array<{ text?: string; type?: string }>;
    isError?: boolean;
    tools?: Array<{
      description?: string;
      inputSchema?: { properties?: object; required?: Array<string> };
      name?: string;
    }>;
  };
};

async function mcpPost(env: WorkerEnv, body: RpcCall | Array<RpcCall>): Promise<Response> {
  return worker.fetch(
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
}

async function readMcpBody(response: Response) {
  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";

  if (contentType.includes("text/event-stream")) {
    const frames = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter(Boolean);

    const frame = frames.at(-1);

    if (frame === undefined) {
      return undefined;
    }

    return JSON.parse(frame);
  }

  if (!text) {
    return undefined;
  }

  return JSON.parse(text);
}

async function mcpRpc(env: WorkerEnv, message: RpcCall): Promise<Response> {
  return mcpPost(env, message);
}

function isResultBody(
  body: RpcEnvelope,
): body is RpcEnvelope & { result: NonNullable<RpcEnvelope["result"]> } {
  return body.result !== undefined;
}

function rpcResult(body: RpcEnvelope): NonNullable<RpcEnvelope["result"]> {
  expect(body).toMatchObject({ jsonrpc: "2.0" });
  expect(body).not.toHaveProperty("error");

  if (!isResultBody(body)) {
    throw new Error("mcp response has no result");
  }

  return body.result;
}

describe("streamable HTTP MCP on the search worker", () => {
  it("returns initialize, lists search_design_guidance, and treats notifications as 202", async () => {
    const { env } = envWithIndex(fixtureChunks);

    const initialized = await mcpRpc(env, {
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
        protocolVersion: "2025-03-26",
      },
    });

    expect(initialized.status).toBe(200);
    expect(rpcResult(await readMcpBody(initialized))).toMatchObject({
      capabilities: { tools: expect.any(Object) },
      protocolVersion: "2025-03-26",
      serverInfo: { name: "design-guide", version: "0.1.0" },
    });

    const notice = await mcpRpc(env, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    });

    expect(notice.status).toBe(202);
    expect(await notice.text()).toBe("");

    const listed = await mcpRpc(env, { id: 2, jsonrpc: "2.0", method: "tools/list" });
    expect(listed.status).toBe(200);

    // SAFETY: the JSON or row matches the asserted document.
    const listedResult = rpcResult(await readMcpBody(listed)) as {
      tools: Array<{
        description: string;
        inputSchema: {
          properties?: {
            k?: { maximum?: number; minimum?: number; type?: string };
            query?: { description?: string; type?: string };
            system?: { enum?: Array<string> };
          };
          required?: Array<string>;
        };
        name: string;
      }>;
    };

    expect(listedResult.tools).toHaveLength(1);
    expect(listedResult.tools[0].name).toBe("search_design_guidance");
    expect(listedResult.tools[0].description).toBe(
      "Search indexed design-system docs and return cited passages. The score is a ranking signal only. The calling agent decides relevance. Never invent passages or scores.",
    );
    expect(listedResult.tools[0].inputSchema.required).toEqual(["query"]);
    expect(listedResult.tools[0].inputSchema.properties?.query?.type).toBe("string");
    expect(listedResult.tools[0].inputSchema.properties?.query?.description).toContain("2000");
    expect(listedResult.tools[0].inputSchema.properties?.system?.enum).toEqual([...SYSTEM_IDS]);
    expect(listedResult.tools[0].inputSchema.properties?.k).toMatchObject({
      maximum: 50,
      minimum: 1,
      type: "integer",
    });
  });

  it("returns the same citation JSON as POST /v1/search for the golden query", async () => {
    const { calls, env } = envWithIndex(fixtureChunks);

    const http = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ k: 8, query: GOLDEN_QUERY }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    const mcp = await mcpRpc(env, {
      id: 3,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { k: 8, query: GOLDEN_QUERY },
        name: "search_design_guidance",
      },
    });

    expect(http.status).toBe(200);
    expect(mcp.status).toBe(200);
    const httpBody = await http.json();

    // SAFETY: the JSON or row matches the asserted document.
    const tool = rpcResult(await readMcpBody(mcp)) as {
      content: Array<{ text: string; type: string }>;
      isError?: boolean;
    };

    expect(tool.isError).toBeUndefined();
    expect(tool.content).toEqual([{ text: JSON.stringify(httpBody), type: "text" }]);
    expect(JSON.parse(tool.content[0].text)).toEqual({ results: fixtureCitations });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(calls[1]);
    expect(calls[0].ai_search_options.query_rewrite).toEqual({ enabled: false });
  });

  it("accepts a query of the cap in code points and rejects one more", async () => {
    const { calls, env } = envWithIndex(fixtureChunks);
    const atCap = "😀".repeat(MAX_QUERY_CHARS);

    const accepted = await mcpRpc(env, {
      id: 12,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { query: atCap },
        name: "search_design_guidance",
      },
    });

    expect(accepted.status).toBe(200);
    // SAFETY: the JSON or row matches the asserted document.
    const ok = rpcResult(await readMcpBody(accepted)) as { isError?: boolean };
    expect(ok.isError).toBeUndefined();
    expect(calls.map((call) => call.query)).toEqual([atCap]);

    const rejected = await mcpRpc(env, {
      id: 13,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { query: `${atCap}😀` },
        name: "search_design_guidance",
      },
    });

    expect(rejected.status).toBe(200);

    // SAFETY: the JSON or row matches the asserted document.
    const tool = rpcResult(await readMcpBody(rejected)) as {
      content: Array<{ text: string; type: string }>;
      isError?: boolean;
    };

    expect(tool.isError).toBe(true);
    expect(JSON.parse(tool.content[0]?.text ?? "")).toEqual({ error: "query_too_long" });
    expect(calls.map((call) => call.query)).toEqual([atCap]);
  });

  it("returns a tool error for a query longer than the cap and does not search", async () => {
    const { calls, env } = envWithIndex(fixtureChunks);

    const response = await mcpRpc(env, {
      id: 11,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { query: "q".repeat(MAX_QUERY_CHARS + 1) },
        name: "search_design_guidance",
      },
    });

    expect(response.status).toBe(200);

    // SAFETY: the JSON or row matches the asserted document.
    const tool = rpcResult(await readMcpBody(response)) as {
      content: Array<{ text: string; type: string }>;
      isError?: boolean;
    };

    expect(tool.isError).toBe(true);
    expect(JSON.parse(tool.content[0]?.text ?? "")).toEqual({ error: "query_too_long" });
    expect(calls).toEqual([]);
  });

  it("returns a tool error for a missing query", async () => {
    const { calls, env } = envWithIndex(fixtureChunks);

    const response = await mcpRpc(env, {
      id: 4,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: { k: 4 }, name: "search_design_guidance" },
    });

    expect(response.status).toBe(200);

    // SAFETY: the JSON or row matches the asserted document.
    const tool = rpcResult(await readMcpBody(response)) as {
      content: Array<{ text: string; type: string }>;
      isError?: boolean;
    };

    expect(tool.isError).toBe(true);
    expect(tool.content[0]?.type).toBe("text");
    expect(tool.content[0]?.text.toLowerCase()).toContain("query");
    expect(calls).toEqual([]);
  });

  it("rejects an unknown system and returns empty results when the index matches nothing", async () => {
    const { calls, env } = envWithIndex(fixtureChunks);

    const unknown = await mcpRpc(env, {
      id: 5,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { query: GOLDEN_QUERY, system: "bootstrap" },
        name: "search_design_guidance",
      },
    });

    // SAFETY: the JSON or row matches the asserted document.
    const unknownTool = rpcResult(await readMcpBody(unknown)) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };

    expect(unknownTool.isError).toBe(true);
    expect(unknownTool.content[0]?.text.toLowerCase()).toMatch(/system|enum|invalid/);
    expect(calls).toEqual([]);

    const miss = await mcpRpc(env, {
      id: 6,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { query: "no-such-passage" },
        name: "search_design_guidance",
      },
    });

    expect(rpcResult(await readMcpBody(miss))).toEqual({
      content: [{ text: JSON.stringify({ results: [] }), type: "text" }],
    });
    expect(calls[0].query).toBe("no-such-passage");
  });

  it("drops a 0.59 hit from the tool text and keeps a 0.6 hit", async () => {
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

    const response = await mcpRpc(env, {
      id: 7,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { query: GOLDEN_QUERY },
        name: "search_design_guidance",
      },
    });

    // SAFETY: the JSON or row matches the asserted document.
    const tool = rpcResult(await readMcpBody(response)) as {
      content: Array<{ text: string }>;
    };

    expect(JSON.parse(tool.content[0].text)).toEqual({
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

  it("returns a tool error when search cannot reach a ready index", async () => {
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

    const response = await mcpRpc(env, {
      id: 8,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        arguments: { query: "combobox" },
        name: "search_design_guidance",
      },
    });

    expect(rpcResult(await readMcpBody(response))).toEqual({
      content: [{ text: JSON.stringify({ error: "index_not_ready" }), type: "text" }],
      isError: true,
    });
  });

  it("lets the SDK reject a missing jsonrpc field and an empty batch", async () => {
    const { env } = envWithIndex(fixtureChunks);

    const missing = await mcpPost(env, { id: 1, method: "ping" });
    expect(missing.status).toBeGreaterThanOrEqual(400);
    expect(await readMcpBody(missing)).toMatchObject({
      error: { code: -32_600 },
      jsonrpc: "2.0",
    });

    const empty = await mcpPost(env, []);
    expect(empty.status).toBeGreaterThanOrEqual(400);
    expect(await readMcpBody(empty)).toMatchObject({
      error: { code: -32_600 },
      jsonrpc: "2.0",
    });
  });

  it("returns 405 for GET /mcp and leaves POST /v1/search on the HTTP contract", async () => {
    const { env } = envWithIndex(fixtureChunks);
    const get = await worker.fetch(new Request("https://example.test/mcp"), env);
    expect(get.status).toBe(405);

    const search = await worker.fetch(
      new Request("https://example.test/v1/search", {
        body: JSON.stringify({ k: 4 }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env,
    );

    expect(search.status).toBe(400);
    expect(await search.json()).toEqual({ error: "query_required" });
  });
});
