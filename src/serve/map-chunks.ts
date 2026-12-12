import type { Citation } from "../config/types.ts";

type ChunkInput = {
  item?: {
    key?: unknown;
    metadata?: {
      source?: unknown;
      source_url?: unknown;
      system?: unknown;
    };
  };
  score?: unknown;
  scoring_details?: {
    vector_score?: unknown;
  };
  text?: unknown;
};

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function httpsUrl(value: string): string | null {
  if (!value.startsWith("https://")) {
    return null;
  }

  try {
    const parsed = new URL(value);

    if (parsed.protocol !== "https:") {
      return null;
    }

    return parsed.toString();
  } catch {
    return null;
  }
}

export function mapChunks(chunks: ReadonlyArray<ChunkInput>): Array<Citation> {
  const results: Array<Citation> = [];

  for (const chunk of chunks) {
    const passage = isString(chunk.text) ? chunk.text.trim() : "";
    const metadata = chunk.item?.metadata;
    const sourceName = isString(metadata?.source) ? metadata.source.trim() : "";
    const key = isString(chunk.item?.key) ? chunk.item.key.trim() : "";
    const source = sourceName || key;
    const rawUrl = isString(metadata?.source_url) ? metadata.source_url.trim() : "";
    const url = rawUrl === "" ? null : httpsUrl(rawUrl);
    const rawScore = chunk.scoring_details?.vector_score;
    const score = isFiniteNumber(rawScore) && rawScore >= 0 && rawScore <= 1 ? rawScore : undefined;

    if (!passage || !source || !url || score === undefined) {
      continue;
    }

    results.push({
      passage,
      score,
      source,
      system: isString(metadata?.system) ? metadata.system.trim() : "",
      url,
    });
  }

  return results;
}
