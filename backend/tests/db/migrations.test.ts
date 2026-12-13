import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { readBundledMigrationJournal } from "../../src/db/reconcile";

// Regression: 356a0d83
test("reboot preserves imported run IDs, log references and plan filenames across ID formats", async () => {
  const directory = await mkdtemp(join(tmpdir(), "terrence-id-stability-"));
  const database = join(directory, "terrence.db");
  const plans = join(directory, "plan-json");
  const ids = ["00000000-0000-4000-8000-000000000001", "run-ab000000000001", "run-abcd000000000001"];
  try {
    await mkdir(plans);
    const writer = new Database(database);
    try {
      migrate(drizzle(writer), { migrationsFolder: join(import.meta.dir, "../../drizzle") });
      writer.run("INSERT INTO organizations (id, name) VALUES ('org-fixture', 'fixture')");
      writer.run(
        "INSERT INTO workspaces (id, name, org_id, created_at) VALUES ('ws-fixture', 'app', 'org-fixture', 1)",
      );
      writer.transaction(() => {
        for (const id of ids) {
          writer.run("INSERT INTO runs (id, workspace_id, created_at) VALUES (?, 'ws-fixture', 1)", [id]);
          writer.run("INSERT INTO logs (id, run_id, phase, output_text, created_at) VALUES (?, ?, 'plan', ?, 1)", [
            `log-${id}`,
            id,
            id,
          ]);
        }
      })();
      await Promise.all(ids.map((id) => writeFile(join(plans, `${id}.json`), "{}")));
    } finally {
      writer.close();
    }
    boot(database, directory);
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
}, 60_000);

function boot(database: string, directory: string): void {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `
      const { db } = await import("./src/db/index.ts");
      const { sql } = await import("drizzle-orm");
      const [pragma] = await db.all(sql.raw("PRAGMA foreign_keys"));
      if (pragma.foreign_keys !== 1) throw Error("Foreign keys disabled after startup");
    `,
    ],
    {
      cwd: join(import.meta.dir, "../.."),
      env: { NODE_ENV: "test", DATABASE_URL: `file:${database}`, STORAGE_DIR: directory },
      timeout: 45_000,
    },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
}

test("startup applies the full SQLite journal and repairs a legacy installation while retaining its last recorded release", async () => {
  const dir = await mkdtemp(join(tmpdir(), "terrence-legacy-migration-"));
  const path = join(dir, "terrence.db");
  try {
    boot(path, dir);
    const raw = new Database(path);
    try {
      expect(raw.query("SELECT count(*) FROM __drizzle_migrations").values()).toEqual([
        [readBundledMigrationJournal(join(import.meta.dir, "../../drizzle")).length],
      ]);
      expect(raw.query("SELECT name FROM sqlite_master WHERE name='query_runs'").all()).toEqual([]);
      // A fabricated timestamp ahead of the current release prevents Drizzle
      // replay. The startup guards must repair both missing objects anyway.
      raw.run("DROP TABLE run_explanations");
      raw.run("ALTER TABLE runs DROP COLUMN scheduled_at");
      raw.run("DELETE FROM __drizzle_migrations");
      raw.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('legacy', 2000000000000)");
    } finally {
      raw.close();
    }
    boot(path, dir);
    const reader = new Database(path, { readonly: true });
    try {
      expect(reader.query("SELECT scheduled_at FROM runs LIMIT 1").all()).toEqual([]);
      expect(reader.query("SELECT run_id FROM run_explanations LIMIT 1").all()).toEqual([]);
      expect(
        reader.query("SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1").values(),
      ).toEqual([["legacy", 2000000000000]]);
    } finally {
      reader.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
