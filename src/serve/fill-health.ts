import { seedById } from "../config/seed.ts";
import { SYSTEM_IDS, type SystemId } from "../config/types.ts";
import type { WorkerEnv } from "../index/ai-search.ts";
import { isCrawlCapError, seedFailure } from "../index/crawl-cap.ts";
import { seedHashKey, systemSeedHash } from "../index/seed-hash.ts";
import type { IndexStatusDocument } from "../index/status.ts";
import { readIndexOverlay } from "./index-status.ts";
import { systemPhase, type SystemPhase } from "./status-page.ts";

const JSON_HEADERS = {
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
};

export type FillHealthBody = {
  alarms: Array<string>;
  checkedAt: string;
  fill: "ok" | "alarm";
};

export type FillSchedule = {
  drifted?: ReadonlySet<SystemId>;
};

type SeedView = {
  claimed: number;
  done: number;
  error?: string;
  failed: number;
  parked: boolean;
  pending: number;
  phase: SystemPhase;
  system: SystemId;
};

export function fillHealthFrom(
  document: IndexStatusDocument,
  checkedAt: string,
  schedule: FillSchedule = {},
): FillHealthBody {
  const alarms = fillAlarms(document, Date.parse(checkedAt), schedule);

  return {
    alarms,
    checkedAt,
    fill: alarms.length === 0 ? "ok" : "alarm",
  };
}

export async function handleFillHealth(env: WorkerEnv): Promise<Response> {
  const checkedAt = new Date().toISOString();
  const document = await readIndexOverlay(env);
  const schedule = await readFillSchedule(env);

  return new Response(JSON.stringify(fillHealthFrom(document, checkedAt, schedule)), {
    headers: JSON_HEADERS,
    status: 200,
  });
}

async function readFillSchedule(env: WorkerEnv): Promise<FillSchedule> {
  return { drifted: await readDriftedSeeds(env) };
}

async function readDriftedSeeds(env: WorkerEnv): Promise<Set<SystemId>> {
  const index = env.INDEX;

  if (!index) {
    return new Set();
  }

  const drifted = new Set<SystemId>();
  await Promise.all(
    SYSTEM_IDS.map(async (id) => {
      try {
        const hash = await index.get(seedHashKey(id));

        if (hash !== systemSeedHash(seedById(id))) {
          drifted.add(id);
        }
      } catch {
        return;
      }
    }),
  );

  return drifted;
}

function fillAlarms(
  document: IndexStatusDocument,
  now: number,
  schedule: FillSchedule,
): Array<string> {
  const seeds = seedViews(document);
  const alarms: Array<string> = [];
  const idle = document.queue.pending + document.queue.claimed === 0;

  if (document.discover === null && idle && seeds.some((seed) => freezeEligible(seed, schedule))) {
    alarms.push("fleet_freeze");
  }

  for (const seed of seeds) {
    if (!seed.parked && seed.failed > 0 && seed.pending + seed.claimed === 0) {
      alarms.push(`stuck:${seed.system}`);
    }
  }

  if (seeds.some((seed) => seed.claimed > 0)) {
    for (const seed of seeds) {
      if (
        !seed.parked &&
        seed.phase === "mid-fill" &&
        seed.pending > 0 &&
        seed.claimed === 0 &&
        seed.done === 0
      ) {
        alarms.push(`pending_no_claims:${seed.system}`);
      }
    }
  }

  if (hardFail(document, seeds)) {
    alarms.push("hard_fail");
  }

  alarms.push(...crawlStallAlarms(document, seeds, now));

  return alarms;
}

const CRAWL_STALL_MS = 30 * 60 * 1000;

function crawlStallAlarms(
  document: IndexStatusDocument,
  seeds: ReadonlyArray<SeedView>,
  now: number,
): Array<string> {
  if (document.queue.pending <= 0) {
    return [];
  }

  let newest: number | null = null;

  for (const row of document.freshness) {
    if (row.lastCrawled === null) {
      continue;
    }

    const crawledAt = Date.parse(row.lastCrawled);

    if (Number.isNaN(crawledAt)) {
      continue;
    }

    if (newest === null || crawledAt > newest) {
      newest = crawledAt;
    }
  }

  if (newest === null || now - newest <= CRAWL_STALL_MS) {
    return [];
  }

  const alarms = ["crawl_stalled"];

  for (const seed of seeds) {
    if (seed.phase === "mid-fill") {
      alarms.push(`crawl_stalled:${seed.system}`);
    }
  }

  return alarms;
}

function seedViews(document: IndexStatusDocument): Array<SeedView> {
  const freshness = new Map(document.freshness.map((row) => [row.system, row]));
  const errors = new Map<SystemId, string>();

  for (const entry of document.systems) {
    if (entry.error) {
      errors.set(entry.system, entry.error);
    }
  }

  return SYSTEM_IDS.map((system) => {
    const row = freshness.get(system);
    const parked = document.parks[system] !== undefined;
    const pending = Number(row?.pending ?? 0);
    const claimed = Number(row?.claimed ?? 0);
    const failed = Number(row?.failed ?? 0);
    const done = Number(row?.done ?? 0);
    const lastCrawled = row?.lastCrawled ?? null;
    const lastIndexed = row?.lastIndexed ?? null;
    const lastDiscovered = row?.lastDiscovered ?? null;
    const rawError = errors.get(system);
    const error = seedFailure(rawError);
    const result = document.systems.find((entry) => entry.system === system);

    const incomplete =
      result?.incomplete === true || result?.hitLimit === true || isCrawlCapError(rawError);

    return {
      claimed,
      done,
      error,
      failed,
      parked,
      pending,
      phase: systemPhase({
        claimed,
        done,
        error,
        failed,
        incomplete,
        lastCrawled,
        lastDiscovered,
        lastIndexed,
        parked,
        pending,
      }),
      system,
    };
  });
}

function freezeEligible(seed: SeedView, schedule: FillSchedule): boolean {
  if (seed.parked) {
    return false;
  }

  if (seed.phase === "empty") {
    return true;
  }

  if (seed.phase === "live") {
    return false;
  }

  return schedule.drifted?.has(seed.system) ?? false;
}

function hardFail(document: IndexStatusDocument, seeds: ReadonlyArray<SeedView>): boolean {
  if (
    seeds.some(
      (seed) => !seed.parked && seed.error !== undefined && seed.pending + seed.claimed === 0,
    )
  ) {
    return true;
  }

  if (document.state !== "fail" && !document.runError) {
    return false;
  }

  // A leftover fail stays quiet only when crawl, index, or discover moved after finishedAt.
  // A stalled tick rewrites finishedAt, so claimed pages alone no longer hide it.
  const filling = document.discover !== null || document.queue.pending + document.queue.claimed > 0;

  if (filling && progressedSince(document)) {
    return false;
  }

  return true;
}

function progressedSince(document: IndexStatusDocument): boolean {
  const finishedAt = document.finishedAt;

  if (!finishedAt) {
    return false;
  }

  const marks: Array<string | null> = [];

  for (const row of document.freshness) {
    marks.push(row.lastCrawled, row.lastIndexed, row.lastDiscovered);
  }

  if (document.discover) {
    marks.push(document.discover.startedAt);
  }

  return marks.some((mark) => mark !== null && mark > finishedAt);
}
