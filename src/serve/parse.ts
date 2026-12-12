import { MAX_K, MAX_QUERY_CHARS, MIN_K } from "../config/instance.ts";
import { isSystemId, type SearchParams, type SystemId } from "../config/types.ts";

export type ParseOk = { kind: "ok"; params: SearchParams };

export type ParseEmpty = { kind: "empty" };

export type ParseMissing = { kind: "query_required" };

export type ParseTooLong = { kind: "query_too_long" };

export type ParseResult = ParseOk | ParseEmpty | ParseMissing | ParseTooLong;

type SearchFieldInput = {
  k?: string | number;
  query?: string;
  system?: string;
};

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNumber(value: string | number): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPlainObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function codePointLength(value: string): number {
  let count = 0;

  for (let index = 0; index < value.length;) {
    const code = value.codePointAt(index);

    if (code === undefined) {
      break;
    }

    count += 1;
    index += code > 0xff_ff ? 2 : 1;
  }

  return count;
}

function clampK(value: string | number | undefined): number | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }

  const n = isNumber(value) ? value : Number(value);

  if (!Number.isFinite(n)) {
    return undefined;
  }

  return Math.min(MAX_K, Math.max(MIN_K, Math.trunc(n)));
}

function readSystem(
  value: string | undefined,
  live?: ReadonlySet<string>,
): SystemId | "unknown" | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }

  if (!isSystemId(value)) {
    return "unknown";
  }

  if (live && !live.has(value)) {
    return "unknown";
  }

  return value;
}

export function parseSearchFields(
  fields: SearchFieldInput,
  live?: ReadonlySet<string>,
): ParseResult {
  const query = fields.query?.trim() ?? "";

  if (!query) {
    return { kind: "query_required" };
  }

  if (codePointLength(query) > MAX_QUERY_CHARS) {
    return { kind: "query_too_long" };
  }

  const system = readSystem(fields.system, live);

  if (system === "unknown") {
    return { kind: "empty" };
  }

  return {
    kind: "ok",
    params: {
      k: clampK(fields.k),
      query,
      system,
    },
  };
}

export async function parseSearchRequest(
  request: Request,
  url: URL,
  live?: ReadonlySet<string>,
): Promise<ParseResult> {
  const fromQuery: SearchFieldInput = {
    k: url.searchParams.get("k") ?? undefined,
    query: url.searchParams.get("query") ?? undefined,
    system: url.searchParams.get("system") ?? undefined,
  };

  if (request.method === "GET") {
    return parseSearchFields(fromQuery, live);
  }

  if (request.method !== "POST") {
    return { kind: "query_required" };
  }

  const contentType = request.headers.get("content-type") ?? "";

  if (!contentType.includes("application/json")) {
    return parseSearchFields(fromQuery, live);
  }

  try {
    const body: unknown = await request.json();
    const fields: SearchFieldInput = { ...fromQuery };

    if (isPlainObject(body)) {
      if ("k" in body && (isString(body.k) || isFiniteNumber(body.k))) {
        fields.k = body.k;
      }

      if ("query" in body && isString(body.query)) {
        fields.query = body.query;
      }

      if ("system" in body && isString(body.system)) {
        fields.system = body.system;
      }
    }

    return parseSearchFields(fields, live);
  } catch {
    return { kind: "query_required" };
  }
}
