import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    const entries = journal.entries.slice(0, boundary);
    await mkdir(join(root, "meta"));
    await writeFile(join(root, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    await Promise.all(entries.map(({ tag }) => copyFile(join(bundle, tag + ".sql"), join(root, tag + ".sql"))));

    const fixture = new Database(path);
    try {
      migrate(drizzle(fixture), { migrationsFolder: root });
      fixture.run("INSERT INTO organizations (id, name) VALUES ('org-1', 'before')");
      for (const table of rebuilt) {
        fixture.run(`CREATE TRIGGER check_${table} AFTER UPDATE ON organizations BEGIN SELECT 1 FROM ${table}; END`);
      }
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

    // Boot the real migrator twice so the second run also checks idempotence.
    const script = `
      const { db } = await import("./src/db/index.ts");
      const { sql } = await import("drizzle-orm");
      await db.run(sql.raw("UPDATE organizations SET name = 'after' WHERE id = 'org-1'"));
      console.log(JSON.stringify([
        ...await db.all(sql.raw("PRAGMA foreign_keys")),
        ...await db.all(sql.raw("PRAGMA legacy_alter_table")),
        ...await db.all(sql.raw("PRAGMA foreign_key_check"))
      ]));
    `;
    for (let boot = 0; boot < 2; ++boot) {
      const result = Bun.spawnSync([Bun.which("bun")!, "--no-env-file", "-e", script], {
        cwd: backend,
        env: { NODE_ENV: "test", DATABASE_URL: `file:${path}`, STORAGE_DIR: root },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!)).toEqual([
        { foreign_keys: 1 },
        { legacy_alter_table: 0 },
      ]);
    }
    const db = new Database(path, { readonly: true });
    try {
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
});
