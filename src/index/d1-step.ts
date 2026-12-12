import { NonRetryableError } from "cloudflare:workflows";

export const D1_STEP_RETRIES = {
  backoff: "exponential",
  delay: "10 seconds",
  limit: 3,
} as const;

export type D1StepRetries = typeof D1_STEP_RETRIES;

export type D1TickBudget = {
  /** Set once the tick deadline has refused a write or a retry sleep. */
  deadline: boolean;
  error?: unknown;
  exhausted: boolean;
  /** Token for pages this tick claimed and has not finished. */
  openClaimToken?: string;
  /** Retry sleeps already taken by any statement in this tick. */
  retriesUsed: number;
};

export type D1Tick = {
  budget: D1TickBudget;
  /** Wall time after which this tick starts no D1 write and no retry sleep. */
  deadlineMs?: number;
  retries: D1StepRetries;
  sleep?: (ms: number) => Promise<void>;
};

export type D1QueueOptions = {
  budget?: D1TickBudget;
  deadlineMs?: number;
  retries?: D1StepRetries;
  sleep?: (ms: number) => Promise<void>;
};

export type D1QueryStep = {
  db: D1Database;
  tick?: D1Tick;
};

export function createD1TickBudget(): D1TickBudget {
  return { deadline: false, exhausted: false, retriesUsed: 0 };
}

export function tickFrom(options?: D1QueueOptions): D1Tick | undefined {
  if (!options?.retries) {
    return undefined;
  }

  const tick: D1Tick = {
    budget: options.budget ?? createD1TickBudget(),
    retries: options.retries,
  };

  if (options.sleep) {
    tick.sleep = options.sleep;
  }

  if (options.deadlineMs !== undefined) {
    tick.deadlineMs = options.deadlineMs;
  }

  return tick;
}

function isError(value: unknown): value is Error {
  return (
    typeof value === "object" &&
    value !== null &&
    "message" in value &&
    typeof value.message === "string"
  );
}

export function isTransientD1Error(cause: unknown): boolean {
  const message = isError(cause) ? cause.message : String(cause);

  if (/object to be reset/i.test(message)) {
    return true;
  }

  return /internal error/i.test(message) && (/d1/i.test(message) || /storage/i.test(message));
}

function errorMessage(cause: unknown): string {
  return isError(cause) ? cause.message : String(cause);
}

function isNonRetryable(value: unknown): value is NonRetryableError {
  return isError(value) && value.name === "NonRetryableError";
}

export function budgetError(budget: D1TickBudget): Error {
  if (isError(budget.error)) {
    return budget.error;
  }

  return new NonRetryableError("D1 retry budget exhausted");
}

/**
 * Longest single retry sleep. A sleep starts only while the tick is still before its deadline,
 * so the backoff that can run past the deadline is one sleep, not the whole schedule.
 */
export function d1MaxBackoffMs(retries: D1StepRetries = D1_STEP_RETRIES): number {
  const base = delayMs(retries.delay);
  let max = 0;

  for (let attempt = 0; attempt < retries.limit; attempt += 1) {
    max = Math.max(max, backoffMs(base, attempt));
  }

  return max;
}

function delayMs(delay: D1StepRetries["delay"]): number {
  const match = /^(\d+)\s+seconds$/.exec(delay);

  if (!match) {
    throw new NonRetryableError(`unsupported D1 retry delay ${delay}`);
  }

  return Number(match[1]) * 1000;
}

function backoffMs(base: number, attempt: number): number {
  return base * 2 ** attempt;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

class TickDeadlineStop extends Error {
  readonly kind = "tick-deadline";

  constructor() {
    super("D1 tick deadline");
    this.name = "TickDeadlineStop";
  }
}

function isTickDeadlineStop(value: unknown): value is TickDeadlineStop {
  return (
    typeof value === "object" && value !== null && "kind" in value && value.kind === "tick-deadline"
  );
}

export function pastTickDeadline(tick: D1Tick | undefined): boolean {
  return tick?.deadlineMs !== undefined && Date.now() >= tick.deadlineMs;
}

function stopForDeadline(tick: D1Tick): never {
  if (!tick.budget.deadline) {
    tick.budget.deadline = true;
  }

  throw new TickDeadlineStop();
}

export async function d1Step<T>(name: string, tick: D1Tick, run: () => Promise<T>): Promise<T> {
  if (tick.budget.exhausted) {
    throw budgetError(tick.budget);
  }

  const sleep = tick.sleep ?? defaultSleep;
  const base = delayMs(tick.retries.delay);
  let last: unknown;

  for (;;) {
    if (pastTickDeadline(tick)) {
      stopForDeadline(tick);
    }

    try {
      return await run();
    } catch (error) {
      if (isTickDeadlineStop(error)) {
        throw error;
      }

      if (isNonRetryable(error) || !isTransientD1Error(error)) {
        throw isNonRetryable(error) ? error : new NonRetryableError(errorMessage(error));
      }

      last = error;

      if (tick.budget.retriesUsed >= tick.retries.limit) {
        tick.budget.exhausted = true;
        tick.budget.error = error;
        break;
      }

      if (pastTickDeadline(tick)) {
        stopForDeadline(tick);
      }

      const wait = backoffMs(base, tick.budget.retriesUsed);
      tick.budget.retriesUsed += 1;

      await sleep(wait);
    }
  }

  throw isError(last) ? last : new Error(String(last));
}

type Method = "all" | "run" | "first";

function invoke(db: D1Database, method: Method, sql: string, params: ReadonlyArray<unknown>) {
  const prepared = db.prepare(sql);

  // SAFETY: bind's rest arguments are the SQL placeholders.
  const statement =
    params.length === 0
      ? prepared
      : (
          prepared.bind as (
            this: D1PreparedStatement,
            ...values: Array<unknown>
          ) => D1PreparedStatement
        ).apply(prepared, [...params]);

  if (method === "all") {
    return statement.all();
  }

  if (method === "run") {
    return statement.run();
  }

  return statement.first();
}

export async function d1Query<T>(
  step: D1QueryStep,
  retry: boolean,
  method: Method,
  sql: string,
  params: ReadonlyArray<unknown>,
  bypassBudget = false,
): Promise<T> {
  if (step.tick?.budget.exhausted && !bypassBudget) {
    throw budgetError(step.tick.budget);
  }

  // One deadline for the whole tick. Past it, no new write or read starts.
  // Lease release bypasses the tick budget so it can run from finally.
  // A stop throws. Callers must not treat it as an empty result.
  if (!bypassBudget && step.tick && pastTickDeadline(step.tick)) {
    stopForDeadline(step.tick);
  }

  // SAFETY: the SQL projection matches caller T. D1 statements are untyped.
  const run = () => invoke(step.db, method, sql, params) as Promise<T>;

  if (!retry || !step.tick) {
    return run();
  }

  const name = sql.trim().split(/\s+/, 1)[0]?.toLowerCase() || "d1";

  return d1Step(name, step.tick, run);
}
