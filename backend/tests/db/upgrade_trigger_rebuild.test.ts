import { bootDatabase, stageMigrationPrefix } from "./migration-prefix";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const backend = join(import.meta.dir, "../..");
const bundle = join(backend, "drizzle");
// Each table already exists at 0046 and is rebuilt at least once by 0070.
const rebuilt = ["stacks", "stack_agent_jobs", "stack_state_locks", "state_versions", "workload_identity_tokens"];

// Regression: 648827a
test("startup preserves sibling triggers across generated SQLite table rebuilds and restores both pragmas", async () => {
  const root = await mkdtemp(join(tmpdir(), "terrence-trigger-upgrade-"));
  const path = join(root, "upgrade.db");
  try {
    const journal = JSON.parse(await readFile(join(bundle, "meta/_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const boundary = journal.entries.findIndex(({ tag }) => tag === "0047_gray_sentinel");
    expect(boundary).toBeGreaterThan(0);
    await stageMigrationPrefix(bundle, root, boundary);
    const fixture = new Database(path);
    try {
      migrate(drizzle(fixture), { migrationsFolder: root });
      fixture.transaction(() => {
        fixture.run("INSERT INTO organizations (id, name) VALUES ('org-1', 'before')");
        for (const table of rebuilt) {
          fixture.run(`CREATE TRIGGER check_${table} AFTER UPDATE ON organizations BEGIN SELECT 1 FROM ${table}; END`);
        }
      })();
      // Control case on a copy. The rename collides with the sibling trigger
      // between dropping the original table and installing its replacement.
      const control = Database.deserialize(fixture.serialize());
      try {
        control.run("PRAGMA legacy_alter_table = OFF");
        expect(() => {
          migrate(drizzle(control), { migrationsFolder: bundle });
        }).toThrow(/ALTER TABLE .* RENAME TO/i);
      } finally {
        control.close();
      }
    } finally {
      fixture.close();
    }

    bootDatabase("file:" + path, root);
    bootDatabase("file:" + path, root);
    const db = new Database(path);
    try {
      // Updating the trigger owner forces SQLite to resolve all sibling tables.
      db.run("UPDATE organizations SET name='after' WHERE id='org-1'");
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(db.query("SELECT name FROM organizations WHERE id = 'org-1'").get()).toEqual({ name: "after" });
      expect(db.query("SELECT count(*) AS n FROM __drizzle_migrations").get()).toEqual({ n: journal.entries.length });
      const triggers = db.query("SELECT name FROM sqlite_master WHERE type='trigger'").all();
      for (const table of rebuilt) expect(triggers).toContainEqual({ name: "check_" + table });
    } finally {
      db.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
