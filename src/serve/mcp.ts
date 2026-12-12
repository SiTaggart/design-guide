import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { z } from "zod";
import { MAX_K, MAX_QUERY_CHARS, MIN_K } from "../config/instance.ts";
import type { SystemId } from "../config/types.ts";
import type { WorkerEnv } from "../index/ai-search.ts";
import { liveSet } from "../index/retrieval-hold.ts";
import { parseSearchFields } from "./parse.ts";
import { parkedFromLive, resolveSearch, type SearchOutcome } from "./search.ts";

const SERVER_NAME = "design-guide";

const SERVER_VERSION = "0.1.0";

const MCP_HEADERS = {
  "access-control-allow-headers":
    "content-type, accept, mcp-session-id, mcp-protocol-version, last-event-id",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "mcp-session-id, mcp-protocol-version",
};

function searchInput(live: Array<SystemId>) {
  const fields = {
    k: z
      .number()
      .int()
      .min(MIN_K)
      .max(MAX_K)
      .optional()
      .describe(
        "Optional upper bound on results, 1-50. Omit it to return every passage at or above 0.6, up to 50.",
      ),
    query: z
      .string()
      .describe(`Search query, at most ${MAX_QUERY_CHARS} Unicode code points after trimming.`),
  };

  if (live.length === 0) {
    return z.object(fields);
  }

  // SAFETY: live system ids are a non-empty tuple z.enum accepts.
  return z.object({
    ...fields,
    system: z
      .enum(live as [SystemId, ...Array<SystemId>])
      .optional()
      .describe("Optional seed id"),
  });
}

type ToolResult = {
  content: Array<{ text: string; type: "text" }>;
  isError?: boolean;
};

function toolFromOutcome(outcome: SearchOutcome): ToolResult {
  if (outcome.kind === "query_required" || outcome.kind === "query_too_long") {
    return {
      content: [{ text: JSON.stringify({ error: outcome.kind }), type: "text" }],
      isError: true,
    };
  }

  if (outcome.kind === "empty") {
    return { content: [{ text: JSON.stringify({ results: [] }), type: "text" }] };
  }

  if (outcome.kind === "ok") {
    return { content: [{ text: JSON.stringify(outcome.body), type: "text" }] };
  }

  return {
    content: [{ text: JSON.stringify({ error: "index_not_ready" }), type: "text" }],
    isError: true,
  };
}

function createDesignGuideServer(env: WorkerEnv, live: Set<SystemId>): McpServer {
  const liveIds = [...live];
  const parked = parkedFromLive(live);

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );

  server.registerTool(
    "search_design_guidance",
    {
      description:
        "Search indexed design-system docs and return cited passages. The score is a ranking signal only. The calling agent decides relevance. Never invent passages or scores.",
      inputSchema: searchInput(liveIds),
    },
    async (args) =>
      toolFromOutcome(await resolveSearch(env, parseSearchFields(args, live), parked)),
  );

  return server;
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);

  for (const [key, value] of Object.entries(MCP_HEADERS)) {
    headers.set(key, value);
  }

  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

export async function handleMcp(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: MCP_HEADERS, status: 204 });
  }

  const live = await liveSet(env);

  if (!live) {
    return withCors(
      new Response(JSON.stringify({ error: "index_not_ready" }), {
        headers: { "content-type": "application/json; charset=utf-8" },
        status: 503,
      }),
    );
  }

  const handler = createMcpHandler(() => createDesignGuideServer(env, live));

  return withCors(await handler.fetch(request));
}
