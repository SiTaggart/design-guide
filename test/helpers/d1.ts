import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { SystemId } from "../../src/config/types.ts";

export function applyMigrations(db: DatabaseSync): void {
  const dir = join(import.meta.dirname, "../../migrations");

  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort();

  for (const name of files) {
    db.exec(readFileSync(join(dir, name), "utf8"));
  }
}

type MemoryStatement = {
  all: <T>() => Promise<{ results: Array<T> }>;
  first: <T>() => Promise<T | null>;
  run: () => Promise<{ meta: { changes: number }; success: true }>;
  sql: string;
  values: Array<SQLInputValue>;
};

function isMemoryStatement(value: {
  sql?: string;
  values?: Array<SQLInputValue>;
}): value is MemoryStatement {
  return typeof value.sql === "string" && Array.isArray(value.values);
}

export function databaseAsD1(db: DatabaseSync): D1Database {
  const statement = (sql: string, values: Array<SQLInputValue>): MemoryStatement => ({
    async all<T>() {
      const stmt = db.prepare(sql);
      // SAFETY: the SELECT list matches the caller's row type T.
      const results = (values.length > 0 ? stmt.all(...values) : stmt.all()) as Array<T>;

      return { results };
    },
    async first<T>() {
      const stmt = db.prepare(sql);
      // SAFETY: the SELECT list matches the caller's row type T.
      const row = (values.length > 0 ? stmt.get(...values) : stmt.get()) as T | undefined;

      return row ?? null;
    },
    async run() {
      const stmt = db.prepare(sql);
      const info = values.length > 0 ? stmt.run(...values) : stmt.run();

      return { meta: { changes: Number(info.changes) }, success: true as const };
    },
    sql,
    values,
  });

  const prepare = (sql: string) => {
    const bound = statement(sql, []);

    return {
      all: <T>() => bound.all<T>(),
      bind: (...params: Array<unknown>) =>
        // SAFETY: bind arguments are SQL scalars. undefined becomes null, matching D1.
        statement(
          sql,
          params.map((value) => (value === undefined ? null : value)) as Array<SQLInputValue>,
        ),
      first: <T>() => bound.first<T>(),
      run: () => bound.run(),
      sql,
      values: bound.values,
    };
  };

  const database = {
    async batch(statements: Array<{ sql?: string; values?: Array<SQLInputValue> }>) {
      db.exec("BEGIN");

      try {
        const results = [];

        for (const entry of statements) {
          if (!isMemoryStatement(entry)) {
            throw new Error("memory D1 received a foreign statement");
          }

          const stmt = db.prepare(entry.sql);

          if (/^\s*select/i.test(entry.sql)) {
            const rows = entry.values.length > 0 ? stmt.all(...entry.values) : stmt.all();
            results.push({ meta: { changes: 0 }, results: rows, success: true as const });
            continue;
          }

          const info = entry.values.length > 0 ? stmt.run(...entry.values) : stmt.run();
          results.push({
            meta: { changes: Number(info.changes) },
            results: [],
            success: true as const,
          });
        }

        db.exec("COMMIT");

        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    dump: () => Promise.resolve(new ArrayBuffer(0)),
    async exec(sql: string) {
      db.exec(sql);

      return { count: 0, duration: 0 };
    },
    prepare,
    withSession() {
      return database;
    },
  };

  if (!isD1Database(database)) {
    throw new Error("memory D1 is incomplete");
  }

  return database;
}

type DatabaseLike = {
  batch: (
    statements: Array<{ sql?: string; values?: Array<SQLInputValue> }>,
  ) => Promise<Array<unknown>>;
  dump: () => Promise<ArrayBuffer>;
  exec: (sql: string) => Promise<{ count: number; duration: number }>;
  prepare: (sql: string) => {
    bind: (...params: Array<unknown>) => MemoryStatement;
  };
  withSession: () => DatabaseLike;
};

function isD1Database(value: DatabaseLike): value is D1Database & DatabaseLike {
  return (
    typeof value.prepare === "function" &&
    typeof value.batch === "function" &&
    typeof value.exec === "function"
  );
}

export function memoryD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  applyMigrations(db);

  return databaseAsD1(db);
}

export async function stampClaim(
  db: D1Database,
  systemId: SystemId,
  url: string,
  claimedAt: string,
) {
  await db
    .prepare(
      "UPDATE page_work SET status = 'claimed', claimed_at = ?, claim_token = ? WHERE system_id = ? AND url = ? AND status = 'pending' AND attempts = 0",
    )
    .bind(claimedAt, "fixture-claim", systemId, url)
    .run();

  return { attempts: 0, claimedAt, claimToken: "fixture-claim", systemId, url };
}
