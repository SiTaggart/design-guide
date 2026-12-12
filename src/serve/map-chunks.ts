import type { Citation, SearchChunk } from "../config/types.ts";

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function httpsUrl(value: string | undefined): string | null {
  if (!value?.startsWith("https://")) {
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

function similarityScore(chunk: SearchChunk): number | undefined {
  const value = chunk.scoring_details?.vector_score;

  if (!isFiniteNumber(value) || value < 0 || value > 1) {
    return undefined;
  }

  return value;
}

export function mapChunks(chunks: Array<SearchChunk>): Array<Citation> {
  const results: Array<Citation> = [];

  for (const chunk of chunks) {
    const passage = chunk.text?.trim() ?? "";
    const metadata = chunk.item?.metadata;
    const source = metadata?.source?.trim() || chunk.item?.key?.trim() || "";
    const url = httpsUrl(metadata?.source_url);
    const score = similarityScore(chunk);

    if (!passage || !source || !url || score === undefined) {
      continue;
    }

    results.push({
      passage,
      score,
      source,
      system: metadata?.system?.trim() ?? "",
      url,
    });
  }

  return results;
}
