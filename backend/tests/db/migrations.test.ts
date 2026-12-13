import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { pathToFileURL } from "url";

// Regression: 356a0d83
test("reboot preserves imported run IDs, log references and plan filenames across ID formats", async () => {
  const directory = await mkdtemp(join(tmpdir(), "terrence-id-stability-"));
  const database = join(directory, "terrence.db");
  const plans = join(directory, "plan-json");
  const ids = Array.from({ length: 8 }, (_, i) => {
    const hex = i.toString(16).padStart(12, "0");
    return [`00000000-0000-4000-8000-${hex}`, `run-ab${hex}`, `run-abcd${hex}`];
  })
    .flat()
    .sort();
  try {
    await mkdir(plans);
    const writer = new Database(database);
    try {
      migrate(drizzle(writer), { migrationsFolder: join(import.meta.dir, "../../drizzle") });
      writer.run("INSERT INTO organizations (id, name) VALUES ('org-fixture', 'fixture')");
      writer.run(
        "INSERT INTO workspaces (id, name, org_id, created_at) VALUES ('ws-fixture', 'app', 'org-fixture', 1)",
      );
      for (const id of ids) {
        writer.run("INSERT INTO runs (id, workspace_id, created_at) VALUES (?, 'ws-fixture', 1)", [id]);
        writer.run("INSERT INTO logs (id, run_id, phase, output_text, created_at) VALUES (?, ?, 'plan', ?, 1)", [
          `log-${id}`,
          id,
          id,
        ]);
        await writeFile(join(plans, `${id}.json`), "{}");
      }
    } finally {
      writer.close();
    }
    const boot = Bun.spawnSync([process.execPath, "--no-env-file", "-e", 'await import("./src/db/index.ts")'], {
      cwd: join(import.meta.dir, "../.."),
      env: { ...Bun.env, DATABASE_URL: `file:${database}`, STORAGE_DIR: directory },
    });
    expect(boot.exitCode, boot.stderr.toString()).toBe(0);
    const reader = new Database(database, { readonly: true });
    try {
      const links = reader.query(
        "SELECT runs.id, logs.output_text FROM runs JOIN logs ON logs.run_id = runs.id ORDER BY runs.id",
      );
      expect(links.values()).toEqual(ids.map((id) => [id, id]));
      expect((await readdir(plans)).sort()).toEqual(ids.map((id) => `${id}.json`));
    } finally {
      reader.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("migrates a fresh database on startup", async () => {
  const testDir = await mkdtemp(join(tmpdir(), "terrence-migrations-"));
  const dbModule = pathToFileURL(join(import.meta.dir, "../../src/db/index.ts")).href;
  const script = `
    const { db } = await import(${JSON.stringify(dbModule)});
    const { sql } = await import("drizzle-orm");
    const tables = await db.all(sql.raw("select name from sqlite_master where type = 'table'"));
    const runColumns = await db.all(sql.raw("PRAGMA table_info(runs)"));
    const organizationColumns = await db.all(sql.raw("PRAGMA table_info(organizations)"));
    const oauthClientColumns = await db.all(sql.raw("PRAGMA table_info(oauth_clients)"));
    const foreignKeys = await db.all(sql.raw("PRAGMA foreign_keys"));
    console.log(JSON.stringify({
      tables: tables.map(row => row.name),
      runColumns: runColumns.map(row => row.name),
      organizationColumns: organizationColumns.map(row => row.name),
      oauthClientColumns: oauthClientColumns.map(row => row.name),
      foreignKeys: foreignKeys[0].foreign_keys,
    }));
  `;

  try {
    const process = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: {
        ...Bun.env,
        DATABASE_URL: `file:${join(testDir, "terrence.db")}`,
        STORAGE_DIR: join(testDir, "storage"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);

    if (exitCode !== 0) {
      console.error(stderr);
    }
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      tables: expect.arrayContaining([
        "agent_pool_allowed_projects",
        "agent_pool_allowed_workspaces",
        "agent_jobs",
        "api_tokens",
        "refresh_sessions",
        "github_app_installations",
        "github_webhook_deliveries",
        "registry_gpg_keys",
        "saml_settings",
        "organization_memberships",
        "runs",
        "variable_sets",
      ]),
      runColumns: expect.arrayContaining([
        "agent_id",
        "agent_pool_id",
        "plan_resource_imports",
        "apply_resource_imports",
      ]),
      organizationColumns: expect.arrayContaining(["saml_enabled", "owners_team_saml_role_id"]),
      oauthClientColumns: expect.arrayContaining(["agent_pool_id"]),
      foreignKeys: 1,
    });
  } finally {
    await rm(testDir, { recursive: true, force: true });
  }
});

test("repairs the explainer table when a legacy journal skips the repair migration", async () => {
  const testDir = await mkdtemp(join(tmpdir(), "terrence-legacy-migration-"));
  const databasePath = join(testDir, "terrence.db");
  const migrationFolder = join(import.meta.dir, "../../drizzle");
  try {
    const raw = new Database(databasePath);
    migrate(drizzle(raw), { migrationsFolder: migrationFolder });
    raw.run("DROP TABLE run_explanations");
    raw.run("DELETE FROM __drizzle_migrations");
    raw.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [
      "legacy-last-migration",
      2000000000000,
    ]);
    raw.close();

    const dbModule = pathToFileURL(join(import.meta.dir, "../../src/db/index.ts")).href;
    const script = `
      const { db } = await import(${JSON.stringify(dbModule)});
      const { sql } = await import("drizzle-orm");
      const rows = await db.all(sql.raw("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'run_explanations'"));
      console.log(JSON.stringify(rows));
    `;
    const process = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: {
        ...Bun.env,
        DATABASE_URL: `file:${databasePath}`,
        STORAGE_DIR: join(testDir, "storage"),
      },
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
    expect(JSON.parse(stdout)).toEqual([{ name: "run_explanations" }]);
  } finally {
    await rm(testDir, { recursive: true, force: true });
  }
});

test("repairs the scheduled_at column when a legacy journal skips the column migration", async () => {
  const testDir = await mkdtemp(join(tmpdir(), "terrence-legacy-column-"));

  // Start from a fully migrated database, then reproduce production's state:
  // the scheduled_at column is missing and the journal holds fabricated rows
  // whose timestamps are newer than every journaled migration in the repo.
  // Drizzle then skips 0002_add_runs_scheduled_at exactly as it does on
  // production, and only the boot guard can repair it.
  const databasePath = join(testDir, "terrence.db");
  const migrationFolder = join(import.meta.dir, "../../drizzle");
  const dbModule = pathToFileURL(join(import.meta.dir, "../../src/db/index.ts")).href;
  const script = `
    const { db } = await import(${JSON.stringify(dbModule)});
    const { sql } = await import("drizzle-orm");
    const columns = await db.all(sql.raw("PRAGMA table_info(runs)"));
    const journal = await db.all(sql.raw("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1"));
    console.log(JSON.stringify({ hasScheduledAt: columns.some(row => row.name === "scheduled_at"), journal }));
  `;
  try {
    // Start from a fully migrated database, then reproduce production's
    // state: the scheduled_at column is missing and the journal holds
    // fabricated rows whose timestamps are newer than every journaled
    // migration in the repo. Drizzle then skips 0002_add_runs_scheduled_at
    // exactly as it does on production, and only the boot guard can repair
    // it. The raw connection is closed before the child process boots the
    // app module against the same file.
    const raw = new Database(databasePath);
    try {
      migrate(drizzle(raw), { migrationsFolder: migrationFolder });
      raw.run("ALTER TABLE runs DROP COLUMN scheduled_at");
      raw.run("DELETE FROM __drizzle_migrations");
      raw.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [
        "fabricated-legacy-row",
        2000000000000,
      ]);
    } finally {
      raw.close();
    }

    const process = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: {
        ...Bun.env,
        DATABASE_URL: `file:${databasePath}`,
        STORAGE_DIR: join(testDir, "storage"),
      },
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
    expect(JSON.parse(stdout)).toMatchObject({
      hasScheduledAt: true,
      // The guard must not touch the journal: the fabricated row stays the
      // newest so future journaled migrations keep skipping on this database.
      journal: [{ created_at: 2000000000000 }],
    });
  } finally {
    await rm(testDir, { recursive: true, force: true });
  }
});
