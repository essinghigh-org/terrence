import { bootDatabase, stageMigrationPrefix } from "./migration-prefix";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  sparseJournalReconcilePlan,
  readBundledMigrationJournal,
  readBundledMigrationJournalRows,
} from "../../src/db/reconcile";

/**
 * Sparse-journal reconciliation (2026-08-23 prod incident).
 *
 * Prod crash-looped because its migration journal stopped at 0025 while
 * idempotent boot-DDL guards kept creating schema objects outside the journal.
 * Drizzle replays every journal entry newer than the newest recorded row, so
 * each boot aborted on the first collision (`ALTER TABLE api_tokens ADD legacy`
 * against a column the Aug-19 emergency guard had already added) and the gap
 * grew with every release. These tests pin the reconciliation behavior.
 */
const DRIZZLE_DIR = join(import.meta.dir, "../../drizzle");
const PG_DRIZZLE_DIR = join(import.meta.dir, "../../drizzle/pg");

test("builds migration journal rows from the selected dialect bundle", () => {
  const sqliteEntries = readBundledMigrationJournal(DRIZZLE_DIR);
  const postgresEntries = readBundledMigrationJournal(PG_DRIZZLE_DIR);
  const sqliteRows = readBundledMigrationJournalRows(DRIZZLE_DIR);
  const postgresRows = readBundledMigrationJournalRows(PG_DRIZZLE_DIR);

  expect(postgresRows).toHaveLength(postgresEntries.length);
  expect(postgresRows.at(-1)?.createdAt).toBe(postgresEntries.at(-1)?.when);
  expect(sqliteRows).toHaveLength(sqliteEntries.length);
  expect(postgresRows.at(-1)?.hash).not.toBe(sqliteRows.at(-1)?.hash);
});

const journal = readBundledMigrationJournalRows(DRIZZLE_DIR);
const bootstrap = (file: string) => {
  bootDatabase("file:" + file, file + "-storage");
};

async function upgradeFixture(index: number, check: (database: Database, file: string) => void): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "terrence-upgrade-"));
  try {
    await stageMigrationPrefix(DRIZZLE_DIR, dir, index + 1);
    const path = join(dir, "fixture.db");
    const database = new Database(path);
    try {
      migrate(drizzle(database), { migrationsFolder: dir });
      check(database, path);
      expect(
        database.query("SELECT hash,created_at AS createdAt FROM __drizzle_migrations ORDER BY created_at").all(),
      ).toEqual(journal);
      expect(database.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

for (const boundary of [20, 21, 47, 48]) {
  test(`upgrading from migration ${boundary} retains organization and Stack uniqueness`, async () => {
    await upgradeFixture(boundary, (db, path) => {
      bootstrap(path);
      db.run("INSERT INTO organizations (id, name) VALUES ('org-a', 'home')");
      expect(() => db.run("INSERT INTO organizations (id, name) VALUES ('org-b', 'home')")).toThrow(/UNIQUE/);
      // EXPLAIN requires a valid conflict target without creating jobs.
      db.query(
        "EXPLAIN INSERT INTO stack_agent_jobs (id,step_id,phase) VALUES ('job','step','plan') ON CONFLICT (step_id,phase) DO NOTHING",
      ).all();
      db.query(
        "EXPLAIN INSERT INTO stack_state_locks (id,stack_id,deployment,updated_at) VALUES ('lock','stack','lab',1) ON CONFLICT (stack_id,deployment) DO NOTHING",
      ).all();
      expect(db.query("SELECT name FROM sqlite_master WHERE type='index'").values().flat()).toEqual(
        expect.arrayContaining([
          "stack_agent_jobs_pool_status_created_idx",
          "stack_agent_jobs_run_status_idx",
          "stack_state_locks_run_idx",
        ]),
      );
    });
  }, 60_000);
}

test("a journal stopped at 0025 keeps the seven production hotfix columns and installs the remaining schema once", async () => {
  await upgradeFixture(25, (db, path) => {
    db.transaction(() => {
      db.run("ALTER TABLE api_tokens ADD COLUMN legacy integer NOT NULL DEFAULT 0");
      db.run("ALTER TABLE configuration_versions ADD COLUMN upload_claim_expires_at integer");
      db.run("ALTER TABLE refresh_sessions ADD COLUMN successor_hash text");
      db.run("ALTER TABLE refresh_sessions ADD COLUMN rotated_at_ms integer");
      db.run("ALTER TABLE user_2fa ADD COLUMN secret_encrypted text");
      db.run("ALTER TABLE workspace_variables ADD COLUMN value_encrypted text");
      db.run("ALTER TABLE variable_set_variables ADD COLUMN value_encrypted text");
    })();
    bootstrap(path);
    bootstrap(path);
    const tables = db.query("SELECT name FROM sqlite_master WHERE type='table'").values().flat();
    expect(tables).toEqual(
      expect.arrayContaining([
        "identity_links",
        "organization_invitations",
        "notification_delivery_state",
        "rate_limit_buckets",
        "registry_components",
        "action_invocations",
        "state_output_index",
      ]),
    );
    expect(tables).not.toContain("query_runs");
    expect(db.query("SELECT legacy FROM api_tokens LIMIT 1").values()).toEqual([]);
    expect(db.query("SELECT is_provisional FROM users LIMIT 1").values()).toEqual([]);
  });
}, 60_000);

test("interruption cannot commit a data repair or advance the journal before a successful retry", async () => {
  await upgradeFixture(40, (db, path) => {
    db.run("INSERT INTO organizations (id,name) VALUES ('org','home')");
    db.run("INSERT INTO workspaces (id,name,org_id,created_at) VALUES ('ws','lab','org',1)");
    db.run("CREATE INDEX agents_last_ping_at_status_idx ON agents (last_ping_at, status)");
    db.run(
      "INSERT INTO workspace_variables (id,workspace_id,key,value,category) VALUES ('keep','ws','DUP','first','terraform'), ('drop','ws','DUP','second','terraform')",
    );
    const variables = db.query("SELECT id,value FROM workspace_variables ORDER BY rowid");
    // Reject a journal write only after the upgrade has deduplicated variables
    // and rebuilt dependent tables, without relying on process-kill timing.
    db.run(`CREATE TRIGGER interrupt BEFORE INSERT ON __drizzle_migrations WHEN NEW.created_at = ${journal[48]!.createdAt}
      BEGIN SELECT RAISE(ABORT,'interrupted upgrade'); END`);
    expect(() => {
      bootstrap(path);
    }).toThrow(/interrupted upgrade/);
    expect(variables.values()).toEqual([
      ["keep", "first"],
      ["drop", "second"],
    ]);
    expect(db.query("SELECT count(*) FROM __drizzle_migrations").values()).toEqual([[41]]);
    expect(db.query("SELECT name FROM sqlite_master WHERE name='query_runs'").get()).toBeTruthy();
    db.run("DROP TRIGGER interrupt");
    bootstrap(path);
    expect(variables.values()).toEqual([["keep", "first"]]);
    expect(() =>
      db.run(
        "INSERT INTO workspace_variables (id,workspace_id,key,value,category) VALUES ('retry','ws','DUP','third','terraform')",
      ),
    ).toThrow(/UNIQUE/);
  });
}, 60_000);

test("boot repairs invalid state attribution and finishes the stranded 0062 columns after 0053", async () => {
  await upgradeFixture(53, (db, path) => {
    db.run("INSERT INTO organizations (id,name) VALUES ('org','home')");
    db.run("INSERT INTO workspaces (id,name,org_id,created_at) VALUES ('ws','lab','org',1)");
    db.run("INSERT INTO users (id,username,password_hash) VALUES ('owner','user','hash')");
    db.run(
      "INSERT INTO state_versions (id,workspace_id,serial,created_by,created_at) VALUES ('s1','ws',1,'created_by',1),('s2','ws',2,'owner',2)",
    );
    // The September incident also left part of 0062 past a gap at 0053.
    db.run("ALTER TABLE agents ADD COLUMN protocol_version text DEFAULT '1' NOT NULL");
    db.run("ALTER TABLE agents ADD COLUMN capabilities text NOT NULL DEFAULT '[]'");
    bootstrap(path);
    bootstrap(path);
    expect(db.query("SELECT created_by FROM state_versions ORDER BY serial").values()).toEqual([[null], ["owner"]]);
    expect(db.query("SELECT artifact_formats FROM agents").all()).toEqual([]);
    expect(db.query("SELECT agent_protocol_version FROM runs").all()).toEqual([]);
    expect(db.query("SELECT fencing_token FROM stack_agent_jobs").all()).toEqual([]);
    expect(db.query("SELECT 1 FROM outbox_events").all()).toEqual([]);
  });
}, 60_000);

test("an out-of-journal retirement still allows the following agent migrations", async () => {
  await upgradeFixture(41, (db, path) => {
    db.run("DROP TABLE query_runs");
    bootstrap(path);
    expect(db.query("SELECT name FROM sqlite_master WHERE name='query_runs'").get()).toBeNull();
    expect(db.query("SELECT fencing_token FROM agent_jobs").all()).toEqual([]);
  });
}, 60_000);

// Regression: efeb8c4 4b0dc47 463ef60
test("property: every partial replica schema advances through the next column repair exactly once", () => {
  const entries = readBundledMigrationJournal(DRIZZLE_DIR).slice(25, 27);
  const rows = readBundledMigrationJournalRows(DRIZZLE_DIR);
  const replicas = ["locks", "oauth_handshake_states", "registry_sync_leases"];
  // Each table is absent, present without its expiry index, or fully present.
  for (let shape = 0; shape < 3 ** replicas.length; shape++) {
    const tables = new Set(["refresh_sessions", "api_tokens"]);
    const indexes = new Set<string>();
    const skip: boolean[] = [];
    for (const [i, name] of replicas.entries()) {
      const state = Math.floor(shape / 3 ** i) % 3;
      if (state > 0) tables.add(name);
      if (state === 2) indexes.add(`${name}_expires_idx`);
      skip.push(state > 0, state === 2);
    }
    for (const hasLegacy of [false, true]) {
      const columns = new Set(hasLegacy ? ["api_tokens.legacy"] : []);
      const facts = { appliedRows: rows.slice(23, 25), tables, indexes, columns };
      const plan = sparseJournalReconcilePlan(DRIZZLE_DIR, entries, facts);
      expect(plan.map(({ hash, when }) => ({ hash, createdAt: when }))).toEqual(rows.slice(25, 27));
      expect(plan[0]?.statements.map((statement) => statement.skip)).toEqual([...skip, false]);
      // An unjournaled installation may also replay 0025 directly.
      expect(plan[0]?.statements.slice(0, 6).every(({ sql }) => sql.includes("IF NOT EXISTS"))).toBe(true);
      expect(plan[1]?.statements[0]?.skip).toBe(hasLegacy);
      expect(plan[1]?.statements.slice(1).every((statement) => !statement.skip)).toBe(true);
      expect(sparseJournalReconcilePlan(DRIZZLE_DIR, entries, { ...facts, appliedRows: rows.slice(23, 27) })).toEqual(
        [],
      );
    }
  }
});

// Regression: 259f85e
test("property: rebuilding a table always recreates its unique indexes, even across consecutive rebuilds", () => {
  const entries = readBundledMigrationJournal(DRIZZLE_DIR);
  const rows = readBundledMigrationJournalRows(DRIZZLE_DIR);
  for (const [start, end, names] of [
    [22, 22, ["organizations_name_unique"]],
    [48, 49, ["stack_agent_jobs_step_phase_idx", "stack_state_locks_stack_deployment_idx"]],
  ] as const) {
    for (let mask = 0; mask < 2 ** names.length; mask++) {
      const indexes = new Set(names.filter((_, index) => (mask & (1 << index)) !== 0));
      const plan = sparseJournalReconcilePlan(DRIZZLE_DIR, entries.slice(start, end + 1), {
        appliedRows: rows.slice(start - 1, start),
        tables: new Set([
          "organizations",
          "notification_configurations",
          "policy_sets",
          "stack_agent_jobs",
          "stack_state_locks",
        ]),
        indexes,
        columns: new Set(),
      });
      expect(plan).toHaveLength(end - start + 1);
      for (const entry of plan) {
        const unique = entry.statements.filter(({ sql }) => sql.startsWith("CREATE UNIQUE INDEX"));
        expect(unique.length).toBeGreaterThan(0);
        expect(unique.every(({ skip }) => !skip)).toBe(true);
      }
    }
  }
});
