import { SYSTEM_IDS, type SystemId } from "../config/types.ts";
import type { WorkerEnv } from "./ai-search.ts";

export const PARKS_KEY = "parks";

export type ParkRecord = {
  at: string;
  reason: "stub";
  usable: number;
};

export type Parks = Partial<Record<SystemId, ParkRecord>>;

export type ParksRead = { kind: "ok"; parks: Parks } | { kind: "unread" };

function isPlainObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function liveSystemIds(parks: Parks): Array<SystemId> {
  return SYSTEM_IDS.filter((id) => parks[id] === undefined);
}

export async function readParks(env: WorkerEnv): Promise<ParksRead> {
  if (!env.INDEX) {
    return { kind: "ok", parks: {} };
  }

  try {
    const raw = await env.INDEX.get(PARKS_KEY);

    if (!raw) {
      return { kind: "ok", parks: {} };
    }

    const parsed: unknown = JSON.parse(raw);

    if (!isPlainObject(parsed)) {
      return { kind: "unread" };
    }

    // SAFETY: parks JSON is the system-id map written by clearPark and the indexer.
    return { kind: "ok", parks: parsed as Parks };
  } catch {
    return { kind: "unread" };
  }
}

export async function loadLiveSystemIds(env: WorkerEnv): Promise<Set<SystemId>> {
  const read = await readParks(env);

  if (read.kind === "unread") {
    throw new Error("parks unread");
  }

  return new Set(liveSystemIds(read.parks));
}

export async function clearPark(env: WorkerEnv, system: SystemId): Promise<void> {
  const read = await readParks(env);

  if (read.kind === "unread" || read.parks[system] === undefined || !env.INDEX) {
    return;
  }

  delete read.parks[system];
  await env.INDEX.put(PARKS_KEY, JSON.stringify(read.parks));
}
