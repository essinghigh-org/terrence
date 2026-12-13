import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { cp, mkdtemp, rm, writeFile } from "fs/promises";
import { readdirSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { pathToFileURL } from "url";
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

/** Build a database whose journal stops at `maxIdx` using a truncated bundle copy. */
async function buildSparseDatabase(dir: string, maxIdx: number): Promise<string> {
  const dbPath = join(dir, "terrence.db");
  const oldFolder = join(dir, "drizzle-old");
  await cp(DRIZZLE_DIR, oldFolder, { recursive: true });
  const journalPath = join(oldFolder, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { idx: number }[] };
  journal.entries = journal.entries.filter((entry) => entry.idx <= maxIdx);
  await writeFile(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  const keptTags = new Set(journal.entries.map((entry) => (entry as unknown as { tag: string }).tag));
  for (const file of readdirSync(oldFolder)) {
    if (file.endsWith(".sql") && !keptTags.has(file.replace(/\.sql$/, ""))) await rm(join(oldFolder, file));
  }
  const raw = new Database(dbPath);
  migrate(drizzle(raw), { migrationsFolder: oldFolder });
  raw.close();
  return dbPath;
}

for (const previousMigration of [20, 21, 47, 48]) {
  test(`upgrading from migration ${previousMigration} retains organization and Stack uniqueness`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "terrence-sparse-rebuild-"));
    try {
      const dbPath = await buildSparseDatabase(dir, previousMigration);
      const script = `
        await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "../../src/db/index.ts")).href)});
        const { Database } = await import("bun:sqlite");
        const raw = new Database(${JSON.stringify(dbPath)});
        raw.run("INSERT INTO organizations (id, name) VALUES ('fixture-first', 'unique-fixture')");
        let duplicateRejected = false;
        try { raw.run("INSERT INTO organizations (id, name) VALUES ('fixture-second', 'unique-fixture')"); }
        catch { duplicateRejected = true; }
        raw.query("EXPLAIN INSERT INTO stack_agent_jobs (id, step_id, phase) VALUES ('job', 'step', 'plan') ON CONFLICT (step_id, phase) DO NOTHING").all();
        raw.query("EXPLAIN INSERT INTO stack_state_locks (id, stack_id, deployment, updated_at) VALUES ('lock', 'stack', 'deployment', 1) ON CONFLICT (stack_id, deployment) DO NOTHING").all();
        console.log(JSON.stringify({
          duplicateRejected,
          indexes: raw.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('organizations_name_unique', 'stack_agent_jobs_step_phase_idx', 'stack_agent_jobs_pool_status_created_idx', 'stack_agent_jobs_run_status_idx', 'stack_state_locks_stack_deployment_idx', 'stack_state_locks_run_idx') ORDER BY name").all().map(row => row.name),
        }));
        raw.close();
      `;
      const child = Bun.spawn([Bun.which("bun")!, "-e", script], {
        cwd: join(import.meta.dir, "../.."),
        env: { ...Bun.env, DATABASE_URL: `file:${dbPath}`, STORAGE_DIR: join(dir, "storage") },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(exitCode, stderr).toBe(0);
      const result = JSON.parse(stdout.trim().split("\n").pop()!) as { duplicateRejected: boolean; indexes: string[] };
      expect(result.duplicateRejected).toBe(true);
      expect(result.indexes).toEqual([
        "organizations_name_unique",
        "stack_agent_jobs_pool_status_created_idx",
        "stack_agent_jobs_run_status_idx",
        "stack_agent_jobs_step_phase_idx",
        "stack_state_locks_run_idx",
        "stack_state_locks_stack_deployment_idx",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
}

test("boots cleanly on the 2026-08-23 prod shape: journal at 0025 plus seven out-of-journal columns", async () => {
  const dir = await mkdtemp(join(tmpdir(), "terrence-sparse-prod-"));
  try {
    const dbPath = await buildSparseDatabase(dir, 25);
    // Out-of-journal columns exactly as probed on prod before the fix.
    const seed = new Database(dbPath);
    seed.run("ALTER TABLE api_tokens ADD COLUMN legacy integer NOT NULL DEFAULT 0");
    seed.run("ALTER TABLE configuration_versions ADD COLUMN upload_claim_expires_at integer");
    seed.run("ALTER TABLE refresh_sessions ADD COLUMN successor_hash text");
    seed.run("ALTER TABLE refresh_sessions ADD COLUMN rotated_at_ms integer");
    seed.run("ALTER TABLE user_2fa ADD COLUMN secret_encrypted text");
    seed.run("ALTER TABLE workspace_variables ADD COLUMN value_encrypted text");
    seed.run("ALTER TABLE variable_set_variables ADD COLUMN value_encrypted text");
    seed.close();

    const script = `
      await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "../../src/db/index.ts")).href)});
      const { Database } = await import("bun:sqlite");
      const raw = new Database(${JSON.stringify(dbPath)});
      console.log(JSON.stringify({
        journalCount: (raw.query("SELECT COUNT(*) c FROM __drizzle_migrations").get()).c,
        identityLinks: !!raw.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='identity_links'").get(),
        registryComponents: !!raw.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='registry_components'").get(),
        stateOutputIndex: !!raw.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='state_output_index'").get(),
        queryRuns: !!raw.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='query_runs'").get(),
        rateLimitBuckets: !!raw.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rate_limit_buckets'").get(),
        actionInvocations: !!raw.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='action_invocations'").get(),
        notificationDeliveryState: !!raw.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='notification_delivery_state'").get(),
        organizationInvitations: !!raw.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='organization_invitations'").get(),
        legacyColumns: (raw.query("SELECT COUNT(*) c FROM pragma_table_info('api_tokens') WHERE name='legacy'").get()).c,
        isProvisional: !!(raw.query("SELECT 1 FROM pragma_table_info('users') WHERE name='is_provisional'").get()),
      }));
    `;
    const process = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: { ...Bun.env, DATABASE_URL: `file:${dbPath}`, STORAGE_DIR: join(dir, "storage") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);
    if (exitCode !== 0) console.error(stderr);
    expect(exitCode).toBe(0);

    const result = JSON.parse(stdout.trim().split("\n").pop()!);
    // Journal completes to the bundled history; nothing replays on later boots.
    const bundled = JSON.parse(readFileSync(join(DRIZZLE_DIR, "meta/_journal.json"), "utf8")) as { entries: unknown[] };
    expect(result.journalCount).toBe(bundled.entries.length);
    // Every post-0025 table HEAD needs now exists.
    const expectedTables = {
      identity_links: "identityLinks",
      organization_invitations: "organizationInvitations",
      notification_delivery_state: "notificationDeliveryState",
      rate_limit_buckets: "rateLimitBuckets",
      registry_components: "registryComponents",
      action_invocations: "actionInvocations",
      state_output_index: "stateOutputIndex",
    } as const;
    for (const [table, key] of Object.entries(expectedTables)) {
      expect(result[key as keyof typeof result], `${table} must exist after boot`).toBe(true);
    }
    expect(result.queryRuns, "the removed query_runs table must not survive migration").toBe(false);
    // The collision column was repaired once, not duplicated.
    expect(result.legacyColumns).toBe(1);
    expect(result.isProvisional).toBe(true);

    // Re-boot is a no-op: journal stable, process exits cleanly.
    const reboot = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: { ...Bun.env, DATABASE_URL: `file:${dbPath}`, STORAGE_DIR: join(dir, "storage") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [rebootCode, rebootStdout] = await Promise.all([reboot.exited, new Response(reboot.stdout).text()]);
    expect(rebootCode).toBe(0);
    expect(JSON.parse(rebootStdout.trim().split("\n").pop()!).journalCount).toBe(bundled.entries.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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

test("plan classifier: skips existing objects and runs missing ones", () => {
  const entries = readBundledMigrationJournal(DRIZZLE_DIR);
  const entry26 = entries.find((entry) => entry.idx === 26)!;
  const entry27 = entries.find((entry) => entry.idx === 27)!;
  const entry28 = entries.find((entry) => entry.idx === 28)!;

  // Facts matching the live prod state at the time of the incident: 0025
  // journaled, api_tokens.legacy already created by an earlier boot guard,
  // everything else from 0026 onward missing.
  const facts = {
    appliedRows: [{ hash: "legacy-row", createdAt: entry25When(entries) }],
    tables: new Set(["api_tokens", "users"]),
    indexes: new Set<string>(),
    columns: new Set(["api_tokens.legacy"]),
  };

  const plan = sparseJournalReconcilePlan(DRIZZLE_DIR, [entry26, entry27, entry28], facts);
  // 0026 is partially present -> planned with statement-level repair.
  const plan26 = plan.find((entry) => entry.tag === entry26.tag);
  expect(plan26, "journal entry 0026 must be planned").toBeDefined();
  expect(plan26?.statements[0]).toEqual({ sql: expect.stringContaining("ADD `legacy`"), skip: true });
  expect(plan26?.statements.find((statement) => statement.sql.includes("is_provisional"))?.skip).toBe(false);
  expect(plan26?.statements.every((statement) => statement.sql.length > 0)).toBe(true);
  // 0027 creates identity_links which is missing -> planned with every
  // statement running: stamps must advance contiguously through the whole
  // replayable window, because drizzle replays everything newer than the
  // journal max anyway. Stopping at the first fully-absent entry strands
  // later partial entries past an unstamped gap (2026-09-06 prod incident:
  // 0062's pre-existing columns crashed drizzle's replay).
  const plan27 = plan.find((entry) => entry.tag === entry27.tag);
  expect(plan27, "journal entry 0027 must be planned").toBeDefined();
  expect(plan27?.statements.length).toBeGreaterThan(0);
  expect(plan27?.statements.every((statement) => !statement.skip)).toBe(true);
  const plan28 = plan.find((entry) => entry.tag === entry28.tag);
  expect(plan28, "journal entry 0028 must be planned").toBeDefined();
  expect(plan28?.statements.every((statement) => !statement.skip)).toBe(true);

  // Fully-present migration -> planned with every statement skipped (stamp-only).
  // Columns mirror exactly what 0026/0027 create, so every statement classifies
  // as already-present.
  const fullFacts = {
    appliedRows: [{ hash: "legacy-row", createdAt: entry25When(entries) }],
    tables: new Set([
      "api_tokens",
      "users",
      "configuration_versions",
      "refresh_sessions",
      "user_2fa",
      "workspace_variables",
      "variable_set_variables",
      "identity_links",
      "organization_invitations",
    ]),
    indexes: new Set([
      "identity_links_provider_external_idx",
      "identity_links_user_idx",
      "organization_invitations_token_hash_unique",
      "organization_invitations_org_idx",
      "organization_invitations_email_normalized_idx",
      "organization_invitations_org_email_pending_idx",
    ]),
    columns: new Set([
      "api_tokens.legacy",
      "configuration_versions.upload_claim_expires_at",
      "refresh_sessions.successor_hash",
      "refresh_sessions.rotated_at_ms",
      "user_2fa.secret_encrypted",
      "users.is_provisional",
      "users.deleted_at",
      "users.deleted_email_hash",
      "variable_set_variables.value_encrypted",
      "workspace_variables.value_encrypted",
    ]),
  };
  const planFull = sparseJournalReconcilePlan(DRIZZLE_DIR, [entry26, entry27], fullFacts);
  expect(planFull.find((entry) => entry.tag === entry26.tag)?.statements.every((statement) => statement.skip)).toBe(
    true,
  );
  expect(planFull.find((entry) => entry.tag === entry27.tag)?.statements.every((statement) => statement.skip)).toBe(
    true,
  );
});

function entry25When(entries: ReturnType<typeof readBundledMigrationJournal>): number {
  return entries.find((entry) => entry.idx === 25)!.when;
}

test("fresh database: reconciliation is inert and the migrator still applies everything", async () => {
  const dir = await mkdtemp(join(tmpdir(), "terrence-sparse-fresh-"));
  try {
    const dbPath = join(dir, "terrence.db");
    const script = `
      await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "../../src/db/index.ts")).href)});
      const { Database } = await import("bun:sqlite");
      const raw = new Database(${JSON.stringify(dbPath)});
      const count = (raw.query("SELECT COUNT(*) c FROM __drizzle_migrations").get()).c;
      const ok = !!raw.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get();
      const queryRuns: boolean = !!raw.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='query_runs'").get();
      console.log(JSON.stringify({ count, ok, queryRuns }));
    `;
    const process = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: { ...Bun.env, DATABASE_URL: `file:${dbPath}`, STORAGE_DIR: join(dir, "storage") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);
    if (exitCode !== 0) console.error(stderr);
    expect(exitCode).toBe(0);
    const bundled = JSON.parse(readFileSync(join(DRIZZLE_DIR, "meta/_journal.json"), "utf8")) as { entries: unknown[] };
    const result = JSON.parse(stdout.trim().split("\n").pop()!);
    expect(result.count).toBe(bundled.entries.length);
    expect(result.ok).toBe(true);
    expect(result.queryRuns).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test("boots when a migration index already exists outside the journal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "terrence-sparse-index-"));
  try {
    const dbPath = await buildSparseDatabase(dir, 40);
    const seed = new Database(dbPath);
    seed.run("CREATE INDEX agents_last_ping_at_status_idx ON agents (last_ping_at, status)");
    seed.close();

    const script = `
      await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "../../src/db/index.ts")).href)});
      const { Database } = await import("bun:sqlite");
      const raw = new Database(${JSON.stringify(dbPath)});
      console.log(JSON.stringify({
        journalCount: (raw.query("SELECT COUNT(*) c FROM __drizzle_migrations").get()).c,
        indexCount: (raw.query("SELECT COUNT(*) c FROM sqlite_master WHERE type = 'index' AND name = 'agents_last_ping_at_status_idx'").get()).c,
      }));
      raw.close();
    `;
    const process = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: { ...Bun.env, DATABASE_URL: `file:${dbPath}`, STORAGE_DIR: join(dir, "storage") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);
    if (exitCode !== 0) console.error(stderr);
    expect(exitCode).toBe(0);
    const result = JSON.parse(stdout.trim().split("\n").pop()!);
    const bundled = JSON.parse(readFileSync(join(DRIZZLE_DIR, "meta/_journal.json"), "utf8")) as { entries: unknown[] };
    expect(result.journalCount).toBe(bundled.entries.length);
    expect(result.indexCount).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test("deduplicates workspace variables before enforcing the composite key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "terrence-sparse-variable-index-"));
  try {
    const dbPath = await buildSparseDatabase(dir, 40);
    const seed = new Database(dbPath);
    seed.run("INSERT INTO workspace_variables (id, workspace_id, key, value, category) VALUES (?, ?, ?, ?, ?)", [
      "variable-keep",
      "workspace-duplicate",
      "DUPLICATE",
      "first",
      "terraform",
    ]);
    seed.run("INSERT INTO workspace_variables (id, workspace_id, key, value, category) VALUES (?, ?, ?, ?, ?)", [
      "variable-drop",
      "workspace-duplicate",
      "DUPLICATE",
      "second",
      "terraform",
    ]);
    seed.close();

    const script = `
      await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "../../src/db/index.ts")).href)});
      const { Database } = await import("bun:sqlite");
      const raw = new Database(${JSON.stringify(dbPath)});
      console.log(JSON.stringify({
        rows: raw.query("SELECT id, value FROM workspace_variables WHERE workspace_id = 'workspace-duplicate'").all(),
        indexCount: (raw.query("SELECT COUNT(*) c FROM sqlite_master WHERE type = 'index' AND name = 'workspace_variables_workspace_key_idx'").get()).c,
      }));
      raw.close();
    `;
    const process = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: { ...Bun.env, DATABASE_URL: `file:${dbPath}`, STORAGE_DIR: join(dir, "storage") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);
    if (exitCode !== 0) console.error(stderr);
    expect(exitCode).toBe(0);
    const result = JSON.parse(stdout.trim().split("\n").pop()!) as {
      rows: { id: string; value: string }[];
      indexCount: number;
    };
    expect(result.rows).toEqual([{ id: "variable-keep", value: "first" }]);
    expect(result.indexCount).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test("reconciles a retired table that was already removed before boot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "terrence-sparse-retired-"));
  try {
    const dbPath = await buildSparseDatabase(dir, 41);
    const seed = new Database(dbPath);
    seed.run("DROP TABLE query_runs");
    seed.close();

    const script = `
      await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "../../src/db/index.ts")).href)});
      const { Database } = await import("bun:sqlite");
      const raw = new Database(${JSON.stringify(dbPath)});
      console.log(JSON.stringify({
        journalCount: (raw.query("SELECT COUNT(*) c FROM __drizzle_migrations").get()).c,
        queryRuns: !!raw.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'query_runs'").get(),
        fencingToken: !!raw.query("SELECT 1 FROM pragma_table_info('agent_jobs') WHERE name = 'fencing_token'").get(),
      }));
      raw.close();
    `;
    const process = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: { ...Bun.env, DATABASE_URL: `file:${dbPath}`, STORAGE_DIR: join(dir, "storage") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);
    if (exitCode !== 0) console.error(stderr);
    expect(exitCode).toBe(0);
    const result = JSON.parse(stdout.trim().split("\n").pop()!);
    const bundled = JSON.parse(readFileSync(join(DRIZZLE_DIR, "meta/_journal.json"), "utf8")) as { entries: unknown[] };
    expect(result.journalCount).toBe(bundled.entries.length);
    expect(result.queryRuns).toBe(false);
    expect(result.fencingToken).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test("boots past a partially applied migration stranded past fully-absent ones (2026-09-06 prod incident)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "terrence-sparse-stranded-"));
  try {
    // Prod journal stopped at 0053 while agents already carried 0062's
    // first two columns outside the journal. The reconciler used to stop
    // scanning at the first fully-absent entry (0054), so drizzle
    // replayed 0062 natively and aborted on
    // `duplicate column name: protocol_version`, crash-looping every boot.
    const dbPath = await buildSparseDatabase(dir, 53);
    const seed = new Database(dbPath);
    seed.run("ALTER TABLE agents ADD COLUMN protocol_version text DEFAULT '1' NOT NULL");
    seed.run("ALTER TABLE agents ADD COLUMN capabilities text NOT NULL DEFAULT '[]'");
    seed.close();

    const script = `
      await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "../../src/db/index.ts")).href)});
      const { Database } = await import("bun:sqlite");
      const raw = new Database(${JSON.stringify(dbPath)});
      console.log(JSON.stringify({
        journalCount: (raw.query("SELECT COUNT(*) c FROM __drizzle_migrations").get()).c,
        artifactFormats: !!raw.query("SELECT 1 FROM pragma_table_info('agents') WHERE name='artifact_formats'").get(),
        agentProtocolVersion: !!raw.query("SELECT 1 FROM pragma_table_info('runs') WHERE name='agent_protocol_version'").get(),
        fencingToken: !!raw.query("SELECT 1 FROM pragma_table_info('stack_agent_jobs') WHERE name='fencing_token'").get(),
        outboxEvents: !!raw.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox_events'").get(),
      }));
      raw.close();
    `;
    const process = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: { ...Bun.env, DATABASE_URL: `file:${dbPath}`, STORAGE_DIR: join(dir, "storage") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);
    if (exitCode !== 0) console.error(stderr);
    expect(exitCode).toBe(0);
    const result = JSON.parse(stdout.trim().split("\n").pop()!);
    const bundled = JSON.parse(readFileSync(join(DRIZZLE_DIR, "meta/_journal.json"), "utf8")) as { entries: unknown[] };
    expect(result.journalCount).toBe(bundled.entries.length);
    expect(result.artifactFormats, "0062 remainder must apply").toBe(true);
    expect(result.agentProtocolVersion, "0062 remainder must apply").toBe(true);
    expect(result.fencingToken, "0062 remainder must apply").toBe(true);
    expect(result.outboxEvents, "0063 must apply").toBe(true);

    // Re-boot is a no-op: journal stable, process exits cleanly.
    const reboot = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: { ...Bun.env, DATABASE_URL: `file:${dbPath}`, STORAGE_DIR: join(dir, "storage") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [rebootCode, rebootStdout] = await Promise.all([reboot.exited, new Response(reboot.stdout).text()]);
    expect(rebootCode).toBe(0);
    expect(JSON.parse(rebootStdout.trim().split("\n").pop()!).journalCount).toBe(bundled.entries.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
