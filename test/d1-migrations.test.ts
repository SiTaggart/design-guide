import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { MAX_ATTEMPTS } from "../src/index/page-queue.ts";
import { memoryD1 } from "./helpers/d1.ts";

const root = join(import.meta.dirname, "..");

function tableNames(sqlite: DatabaseSync): Array<string> {
  // SAFETY: PRAGMA table_info returns one row per column with a name string.
  return (sqlite.prepare("PRAGMA table_info(discover_run)").all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

const PAGE_WORK_COLUMNS = [
  "system_id",
  "url",
  "kind",
  "status",
  "enqueued_at",
  "attempts",
  "last_crawled",
  "last_indexed",
  "claimed_at",
  "error",
  "item_key",
];

const PAGE_WORK_COLUMNS_NOW = [...PAGE_WORK_COLUMNS, "claim_token"];

const MIGRATIONS = [
  "0001_page_queue.sql",
  "0002_fill_guards.sql",
  "0003_seed_refresh.sql",
  "0004_cap_defer.sql",
  "0005_discover_frontier.sql",
  "0006_discover_attempt.sql",
  "0007_discover_capped_any.sql",
  "0008_discover_skipped_any.sql",
  "0009_discover_start_failures.sql",
  "0010_cap_defer_streak.sql",
  "0011_page_work.sql",
  "0012_fill_lease.sql",
  "0013_claim_token.sql",
  "0014_discover_resume.sql",
  "0015_discover_run_drop_state.sql",
  "0016_queue.sql",
  "0017_page_copy.sql",
  "0018_clear_discover_run.sql",
  "0019_page_work_canon.sql",
  "0020_queue_canon.sql",
  "0021_discover_url_canon.sql",
  "0022_discover_indexable_canon.sql",
  "0023_discover_frontier_canon.sql",
  "0024_primer_exclusion_deletes.sql",
  "0025_drop_finished_primer_exclusions.sql",
  "0026_reset_done_attempts.sql",
  "0027_drop_discover.sql",
  "0028_queue_attempts.sql",
];

function filesUnder(dir: string): Array<string> {
  const found: Array<string> = [];

  for (const name of readdirSync(dir)) {
    const path = join(dir, name);

    if (statSync(path).isDirectory()) {
      found.push(...filesUnder(path));
      continue;
    }

    found.push(path);
  }

  return found;
}

describe("page queue migrations", () => {
  it("creates page_work from the migration, and applying that file again changes nothing", () => {
    const sql = readFileSync(join(root, "migrations/0011_page_work.sql"), "utf8");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS page_work");
    expect(sql).toContain("PRIMARY KEY (system_id, url)");

    for (const column of PAGE_WORK_COLUMNS) {
      expect(sql).toContain(column);
    }

    const db = new DatabaseSync(":memory:");
    db.exec(sql);
    db.exec(sql);

    // SAFETY: the JSON or row matches the asserted document.
    const columns = db.prepare("PRAGMA table_info(page_work)").all() as Array<{
      name: string;
      pk: number;
    }>;

    expect(columns.map((column) => column.name)).toEqual(PAGE_WORK_COLUMNS);
    expect(columns.filter((column) => column.pk > 0).map((column) => column.name)).toEqual([
      "system_id",
      "url",
    ]);
  });

  it("applies every migration in test setup, including the current page_work columns", async () => {
    const db = memoryD1();
    const columns = await db.prepare("PRAGMA table_info(page_work)").all<{ name: string }>();
    expect(columns.results.map((column) => column.name)).toEqual(PAGE_WORK_COLUMNS_NOW);
    const lease = await db.prepare("PRAGMA table_info(fill_lease)").all<{ name: string }>();
    expect(lease.results.map((column) => column.name)).toEqual(["id", "owner", "claimed_at"]);
    const queue = await db.prepare("PRAGMA table_info(queue)").all<{ name: string }>();
    expect(queue.results.map((column) => column.name)).toEqual([
      "url",
      "system_id",
      "enqueued_at",
      "error",
      "op",
      "attempts",
    ]);

    const tables = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all<{ name: string }>();

    const names = tables.results.map((row) => row.name);

    for (const dropped of [
      "discover_run",
      "discover_resume",
      "discover_url",
      "discover_frontier",
      "discover_indexable",
      "discover_attempt",
      "cap_defer",
      "recovery_attempt",
      "seed_refresh",
    ]) {
      expect(names).not.toContain(dropped);
    }

    const migrated = new DatabaseSync(":memory:");

    const dropState = "0015_discover_run_drop_state.sql";
    const beforeDrop = MIGRATIONS.slice(0, MIGRATIONS.indexOf(dropState));

    for (const name of beforeDrop) {
      migrated.exec(readFileSync(join(root, "migrations", name), "utf8"));
    }

    expect(tableNames(migrated)).toEqual(
      expect.arrayContaining(["state", "error", "slice_frontier_start", "slice_accepted"]),
    );
    migrated.exec(readFileSync(join(root, "migrations", dropState), "utf8"));
    expect(tableNames(migrated)).not.toContain("state");
    expect(tableNames(migrated)).toEqual(
      expect.arrayContaining(["slice_frontier_start", "slice_accepted"]),
    );
  });

  it("adds slice progress columns in the discover_resume migration", () => {
    const sql = readFileSync(join(root, "migrations/0014_discover_resume.sql"), "utf8");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS discover_resume");
    expect(sql).toContain("ALTER TABLE discover_run ADD COLUMN slice_frontier_start INTEGER");
    expect(sql).toContain(
      "ALTER TABLE discover_run ADD COLUMN slice_accepted INTEGER NOT NULL DEFAULT 0",
    );
  });

  it("deletes discover_run rows once", () => {
    const db = new DatabaseSync(":memory:");
    const clear = "0018_clear_discover_run.sql";

    for (const name of MIGRATIONS.slice(0, MIGRATIONS.indexOf(clear))) {
      db.exec(readFileSync(join(root, "migrations", name), "utf8"));
    }

    db.prepare(
      `INSERT INTO discover_run (
			   system_id, kind, trigger_name, job_id, start_url, poll_failures, started_at, updated_at
			 ) VALUES ('patternfly', 'seed', 'deploy-drift', 'job-patternfly', 'https://www.patternfly.org/', 0, ?, ?)`,
    ).run("2026-10-29T17:20:00.000Z", "2026-10-29T17:20:00.000Z");
    db.exec(readFileSync(join(root, "migrations", clear), "utf8"));
    // SAFETY: the JSON or row matches the asserted document.
    const left = db.prepare("SELECT COUNT(*) AS n FROM discover_run").get() as { n: number };
    expect(left.n).toBe(0);
  });

  it("adds claim_token in its own migration", () => {
    const sql = readFileSync(join(root, "migrations/0013_claim_token.sql"), "utf8");
    expect(sql).toContain("ALTER TABLE page_work ADD COLUMN claim_token");
  });

  it("creates the fill lease with IF NOT EXISTS", () => {
    const sql = readFileSync(join(root, "migrations/0012_fill_lease.sql"), "utf8");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS fill_lease");
    expect(sql).toContain("PRIMARY KEY");
  });

  it("collapses url spellings and drops excluded primer rows", () => {
    const db = new DatabaseSync(":memory:");

    for (const name of MIGRATIONS) {
      if (name >= "0019") {
        break;
      }

      db.exec(readFileSync(join(root, "migrations", name), "utf8"));
    }

    const insertPage = db.prepare(
      `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts, last_indexed)
			 VALUES (?, ?, ?, ?, ?, 0, ?)`,
    );

    insertPage.run(
      "primer",
      "https://primer.style/product/button/",
      "seed",
      "pending",
      "2026-10-02T00:00:00.000Z",
      null,
    );
    insertPage.run(
      "primer",
      "https://primer.style/product/button?view=1",
      "reindex",
      "done",
      "2026-10-03T00:00:00.000Z",
      "2026-10-03T00:00:00.000Z",
    );
    insertPage.run(
      "primer",
      "https://primer.style/Product/Button",
      "seed",
      "done",
      "2026-10-01T00:00:00.000Z",
      "2026-10-01T00:00:00.000Z",
    );
    insertPage.run(
      "primer",
      "https://primer.style/view-components/lookbook/inspect/button",
      "seed",
      "pending",
      "2026-10-01T00:00:00.000Z",
      null,
    );
    insertPage.run(
      "primer",
      "https://primer.style/view-components/components/button/_list",
      "seed",
      "pending",
      "2026-10-01T00:00:00.000Z",
      null,
    );
    insertPage.run(
      "primer",
      "https://primer.style/octicons/icon/shield-lock-24/",
      "seed",
      "pending",
      "2026-10-01T00:00:00.000Z",
      null,
    );
    insertPage.run(
      "primer",
      "https://primer.style/foundations/icons",
      "seed",
      "done",
      "2026-09-01T00:00:00.000Z",
      "2026-09-01T00:00:00.000Z",
    );
    insertPage.run(
      "primer",
      "https://primer.style:443/brand/logo/",
      "seed",
      "done",
      "2026-09-02T00:00:00.000Z",
      "2026-09-02T00:00:00.000Z",
    );
    insertPage.run(
      "primer",
      "https://primer.style/view-components/Lookbook/inspect",
      "seed",
      "done",
      "2026-09-03T00:00:00.000Z",
      "2026-09-03T00:00:00.000Z",
    );
    insertPage.run(
      "govuk",
      "https://design-system.service.gov.uk/components/button/",
      "seed",
      "pending",
      "2026-10-04T00:00:00.000Z",
      null,
    );
    insertPage.run(
      "govuk",
      "https://design-system.service.gov.uk/components/button",
      "seed",
      "done",
      "2026-10-05T00:00:00.000Z",
      null,
    );
    insertPage.run(
      "uswds",
      "https://designsystem.digital.gov/components/button",
      "seed",
      "done",
      "2026-10-06T00:00:00.000Z",
      "2026-10-06T00:00:00.000Z",
    );

    const insertQueue = db.prepare(
      "INSERT INTO queue (url, system_id, enqueued_at, op) VALUES (?, ?, ?, 'fetch')",
    );

    insertQueue.run("https://primer.style/product/button/", "primer", "2026-10-30T00:00:01.000Z");
    insertQueue.run(
      "https://primer.style/product/button?view=1",
      "primer",
      "2026-10-30T00:00:00.000Z",
    );
    insertQueue.run(
      "https://primer.style/view-components/lookbook/preview/button",
      "primer",
      "2026-10-30T00:00:02.000Z",
    );
    insertQueue.run(
      "https://design-system.service.gov.uk/components/button/",
      "govuk",
      "2026-10-30T00:00:03.000Z",
    );
    insertQueue.run(
      "https://designsystem.digital.gov/components/button",
      "uswds",
      "2026-10-30T00:00:04.000Z",
    );
    db.prepare("INSERT INTO queue (url, system_id, enqueued_at, op) VALUES (?, ?, ?, 'seen')").run(
      "https://primer.style/product/button",
      "primer",
      "2026-10-29T00:00:00.000Z",
    );
    db.prepare("INSERT INTO discover_frontier (system_id, url) VALUES (?, ?)").run(
      "primer",
      "https://primer.style/octicons/icon/star-fill-16/",
    );
    db.prepare("INSERT INTO discover_frontier (system_id, url) VALUES (?, ?)").run(
      "primer",
      "https://primer.style/brand/visual-assets/",
    );
    db.prepare("INSERT INTO discover_url (system_id, url) VALUES (?, ?)").run(
      "govuk",
      "https://design-system.service.gov.uk/styles/",
    );

    for (const name of MIGRATIONS) {
      if (name < "0019" || name >= "0027") {
        continue;
      }

      db.exec(readFileSync(join(root, "migrations", name), "utf8"));
    }

    // SAFETY: the JSON or row matches the asserted document.
    const pages = db
      .prepare(
        "SELECT system_id, url, kind, status, enqueued_at FROM page_work ORDER BY system_id, url",
      )
      .all() as Array<{
      enqueued_at: string;
      kind: string;
      status: string;
      system_id: string;
      url: string;
    }>;

    expect(pages).toEqual([
      {
        enqueued_at: "2026-10-04T00:00:00.000Z",
        kind: "seed",
        status: "done",
        system_id: "govuk",
        url: "https://design-system.service.gov.uk/components/button",
      },
      {
        enqueued_at: "2026-10-01T00:00:00.000Z",
        kind: "seed",
        status: "done",
        system_id: "primer",
        url: "https://primer.style/Product/Button",
      },
      {
        enqueued_at: "2026-09-02T00:00:00.000Z",
        kind: "seed",
        status: "done",
        system_id: "primer",
        url: "https://primer.style/brand/logo",
      },
      {
        enqueued_at: "2026-09-01T00:00:00.000Z",
        kind: "seed",
        status: "done",
        system_id: "primer",
        url: "https://primer.style/foundations/icons",
      },
      {
        enqueued_at: "2026-10-02T00:00:00.000Z",
        kind: "seed",
        status: "done",
        system_id: "primer",
        url: "https://primer.style/product/button",
      },
      {
        enqueued_at: "2026-09-03T00:00:00.000Z",
        kind: "seed",
        status: "done",
        system_id: "primer",
        url: "https://primer.style/view-components/Lookbook/inspect",
      },
      {
        enqueued_at: "2026-10-06T00:00:00.000Z",
        kind: "seed",
        status: "done",
        system_id: "uswds",
        url: "https://designsystem.digital.gov/components/button",
      },
    ]);

    const queued = db
      .prepare("SELECT system_id, url, enqueued_at, op FROM queue ORDER BY system_id, url")
      .all();

    expect(queued).toEqual([
      {
        enqueued_at: "2026-10-30T00:00:03.000Z",
        op: "fetch",
        system_id: "govuk",
        url: "https://design-system.service.gov.uk/components/button",
      },
      {
        enqueued_at: "2026-10-30T00:00:00.000Z",
        op: "fetch",
        system_id: "primer",
        url: "https://primer.style/product/button",
      },
      {
        enqueued_at: "2026-10-30T00:00:04.000Z",
        op: "fetch",
        system_id: "uswds",
        url: "https://designsystem.digital.gov/components/button",
      },
    ]);

    // SAFETY: the JSON or row matches the asserted document.
    const frontier = db.prepare("SELECT url FROM discover_frontier ORDER BY url").all() as Array<{
      url: string;
    }>;

    expect(frontier.map((row) => row.url)).toEqual(["https://primer.style/brand/visual-assets"]);

    // SAFETY: the JSON or row matches the asserted document.
    const govukDiscover = db.prepare("SELECT url FROM discover_url").all() as Array<{
      url: string;
    }>;

    expect(govukDiscover.map((row) => row.url)).toEqual([
      "https://design-system.service.gov.uk/styles",
    ]);
    db.exec(readFileSync(join(root, "migrations/0027_drop_discover.sql"), "utf8"));

    const left = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('discover_frontier', 'discover_url')",
      )
      .all();

    expect(left).toEqual([]);
  });

  it("drops finished excluded primer pages that are no longer queued for delete", () => {
    const db = new DatabaseSync(":memory:");

    for (const name of MIGRATIONS) {
      if (name >= "0025") {
        break;
      }

      db.exec(readFileSync(join(root, "migrations", name), "utf8"));
    }

    const insertPage = db.prepare(
      `INSERT INTO page_work (system_id, url, kind, status, enqueued_at, attempts)
			 VALUES (?, ?, 'seed', ?, '2026-10-01T00:00:00.000Z', 0)`,
    );

    insertPage.run(
      "primer",
      "https://primer.style/view-components/lookbook/inspect/button",
      "done",
    );
    insertPage.run("primer", "https://primer.style/octicons/icon/shield-lock-24", "done");
    insertPage.run(
      "primer",
      "https://primer.style/view-components/lookbook/preview/button",
      "pending",
    );
    insertPage.run("primer", "https://primer.style/product/button", "done");
    insertPage.run("primer", "https://primer.style/view-components/Lookbook/inspect", "done");
    insertPage.run("uswds", "https://designsystem.digital.gov/components/button", "done");
    insertPage.run("govuk", "https://design-system.service.gov.uk/components/button", "done");
    db.prepare(
      "INSERT INTO queue (url, system_id, enqueued_at, op) VALUES (?, 'primer', '2026-11-01T00:00:00.000Z', 'delete')",
    ).run("https://primer.style/octicons/icon/shield-lock-24");

    // SAFETY: the JSON or row matches the asserted document.
    const othersBefore = db
      .prepare("SELECT COUNT(*) AS n FROM page_work WHERE system_id != 'primer'")
      .get() as { n: number };

    db.exec(
      readFileSync(join(root, "migrations/0025_drop_finished_primer_exclusions.sql"), "utf8"),
    );

    const pages = db
      .prepare("SELECT system_id, url, status FROM page_work ORDER BY system_id, url")
      .all();

    expect(pages).toEqual([
      {
        status: "done",
        system_id: "govuk",
        url: "https://design-system.service.gov.uk/components/button",
      },
      {
        status: "done",
        system_id: "primer",
        url: "https://primer.style/octicons/icon/shield-lock-24",
      },
      {
        status: "done",
        system_id: "primer",
        url: "https://primer.style/product/button",
      },
      {
        status: "done",
        system_id: "primer",
        url: "https://primer.style/view-components/Lookbook/inspect",
      },
      {
        status: "pending",
        system_id: "primer",
        url: "https://primer.style/view-components/lookbook/preview/button",
      },
      {
        status: "done",
        system_id: "uswds",
        url: "https://designsystem.digital.gov/components/button",
      },
    ]);

    // SAFETY: the JSON or row matches the asserted document.
    const othersAfter = db
      .prepare("SELECT COUNT(*) AS n FROM page_work WHERE system_id != 'primer'")
      .get() as { n: number };

    expect(othersAfter.n).toBe(othersBefore.n);
  });

  it("clears attempts on finished pages and returns an over-cap failure to the claim path", async () => {
    const db = new DatabaseSync(":memory:");
    const repair = "0026_reset_done_attempts.sql";

    for (const name of MIGRATIONS) {
      if (name >= repair) {
        break;
      }

      db.exec(readFileSync(join(root, "migrations", name), "utf8"));
    }

    const insert = db.prepare(
      `INSERT INTO page_work (
			   system_id, url, kind, status, enqueued_at, attempts, last_indexed, error, claimed_at
			 ) VALUES (?, ?, 'seed', ?, '2026-10-01T00:00:00.000Z', ?, ?, ?, ?)`,
    );

    const finished = "https://primer.style/product/button";
    const untouched = "https://primer.style/product/action-list";
    const inProgress = "https://design-system.service.gov.uk/components/button";
    const overCap = "https://primer.style/product/components/progress-bar";
    const exhausted = "https://designsystem.digital.gov/components/button";
    const cooling = "https://ant.design/components/button";
    insert.run("primer", finished, "done", MAX_ATTEMPTS, "2026-10-01T00:00:00.000Z", null, null);
    insert.run("primer", untouched, "done", 0, "2026-10-02T00:00:00.000Z", null, null);
    insert.run("govuk", inProgress, "pending", MAX_ATTEMPTS - 1, null, null, null);
    insert.run(
      "primer",
      overCap,
      "failed",
      MAX_ATTEMPTS + 1,
      "2026-10-03T00:00:00.000Z",
      "fetch failed 422",
      null,
    );
    insert.run("uswds", exhausted, "failed", MAX_ATTEMPTS, null, "gave up", null);
    insert.run(
      "antd",
      cooling,
      "failed",
      MAX_ATTEMPTS,
      null,
      "fetch failed 422",
      "2026-10-28T00:00:00.000Z",
    );
    const sql = readFileSync(join(root, "migrations", repair), "utf8");

    const readRows = () =>
      db
        .prepare(
          "SELECT system_id, url, status, attempts, error, claimed_at, last_indexed FROM page_work ORDER BY url",
        )
        .all();

    db.exec(sql);
    const after = readRows();
    db.exec(sql);
    expect(readRows()).toEqual(after);
    expect(after).toEqual([
      {
        attempts: MAX_ATTEMPTS,
        claimed_at: "2026-10-28T00:00:00.000Z",
        error: "fetch failed 422",
        last_indexed: null,
        status: "failed",
        system_id: "antd",
        url: cooling,
      },
      {
        attempts: MAX_ATTEMPTS - 1,
        claimed_at: null,
        error: null,
        last_indexed: null,
        status: "pending",
        system_id: "govuk",
        url: inProgress,
      },
      {
        attempts: MAX_ATTEMPTS,
        claimed_at: null,
        error: "gave up",
        last_indexed: null,
        status: "failed",
        system_id: "uswds",
        url: exhausted,
      },
      {
        attempts: 0,
        claimed_at: null,
        error: null,
        last_indexed: "2026-10-02T00:00:00.000Z",
        status: "done",
        system_id: "primer",
        url: untouched,
      },
      {
        attempts: 0,
        claimed_at: null,
        error: null,
        last_indexed: "2026-10-01T00:00:00.000Z",
        status: "done",
        system_id: "primer",
        url: finished,
      },
      {
        attempts: 0,
        claimed_at: null,
        error: null,
        last_indexed: "2026-10-03T00:00:00.000Z",
        status: "pending",
        system_id: "primer",
        url: overCap,
      },
    ]);

    // SAFETY: the JSON or row matches the asserted document.
    const claimable = db
      .prepare("SELECT url FROM page_work WHERE status = 'pending' AND attempts < ?")
      .all(MAX_ATTEMPTS) as Array<{ url: string }>;

    const claimableUrls = claimable.map((row) => row.url);
    expect(claimableUrls).toContain(overCap);
    expect(claimableUrls).toContain(inProgress);
    expect(claimableUrls).not.toContain(exhausted);
    expect(claimableUrls).not.toContain(cooling);
    expect(claimableUrls).not.toContain(finished);
  });

  it("keeps CREATE TABLE out of the worker source", () => {
    const hits = filesUnder(join(root, "src")).filter((path) =>
      readFileSync(path, "utf8").includes("CREATE TABLE"),
    );

    expect(hits).toEqual([]);
  });

  it("applies remote D1 migrations before the worker deploy, and a failed step stops the job", () => {
    const yml = readFileSync(join(root, ".github/workflows/deploy.yml"), "utf8");
    const wrangler = readFileSync(join(root, "wrangler.jsonc"), "utf8");

    const migrations = readdirSync(join(root, "migrations"))
      .filter((name) => name.endsWith(".sql"))
      .sort();

    expect(migrations).toEqual(MIGRATIONS);
    expect(wrangler).toContain('"migrations_dir": "migrations"');
    const applyLine = yml.split("\n").find((line) => line.includes("migrations apply"));
    expect(applyLine).toContain("bunx wrangler d1 migrations apply PAGE_QUEUE --remote");
    expect(applyLine).not.toMatch(/\.sql/);
    const migrate = yml.indexOf("bunx wrangler d1 migrations apply PAGE_QUEUE --remote");
    const deploy = yml.indexOf("bunx wrangler deploy");
    expect(migrate).toBeGreaterThan(-1);
    expect(deploy).toBeGreaterThan(migrate);
    expect(yml).not.toContain("continue-on-error");
  });
});
