export const SYSTEM_IDS = [
  "paste",
  "primer",
  "uswds",
  "govuk",
  "nhs",
  "antd",
  "gitlab-pajamas",
  "patternfly",
  "cloudscape",
  "vanilla",
  "siemens-ix",
  "backpack",
  "garden",
  "ouds-web",
] as const;

export type SystemId = (typeof SYSTEM_IDS)[number];

export type Seed = {
  excludePatterns?: Array<string>;
  fallbackStartUrl?: string;
  id: SystemId;
  includePatterns?: Array<string>;
  includeSubdomains?: boolean;
  indexUrlSuffixes?: Array<string>;
  render?: boolean;
  source: string;
  startUrl: string;
};

export type CrawlCounts = {
  disallowed: number;
  errored: number;
  finished: number;
  skipped: number;
  total: number;
};

export type Citation = {
  passage: string;
  score: number;
  source: string;
  system: string;
  url: string;
};

export type SearchParams = {
  /** Upper bound on returned pages. Omitted means every passage at or above the floor, up to MAX_K. */
  k?: number;
  query: string;
  system?: SystemId;
};

export type SearchResponse = {
  results: Array<Citation>;
};

export type ChunkMetadata = {
  content_hash?: string;
  source?: string;
  source_url?: string;
  system?: string;
};

export type SearchChunk = {
  item?: {
    key?: string;
    metadata?: ChunkMetadata;
  };
  score?: number;
  scoring_details?: {
    vector_score?: number | string;
  };
  text?: string;
};

export function isSystemId(value: string): value is SystemId {
  return SYSTEM_IDS.some((id) => id === value);
}
