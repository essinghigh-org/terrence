import { stageMigrationPrefix } from "./migration-prefix";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import * as schemaTables from "../../src/db/schema-sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { mkdtemp, rm } from "node:fs/promises";
import { readBundledMigrationJournal } from "../../src/db/reconcile";
import { tmpdir } from "os";
import { join } from "path";
import {
  generateForeignKeySql,
  orderTablesForCopy,
  parseCreateTableSql,
  translateDefault,
} from "../../src/lib/migration/ddl";

const DRIZZLE_DIR = join(import.meta.dir, "../../drizzle");

test("the generated SQLite history applies once without relying on startup repairs", () => {
  const raw = new Database(":memory:");
  try {
    const db = drizzle(raw);
    const migrations = readBundledMigrationJournal(DRIZZLE_DIR);
    // Drizzle skips migrations older than its newest timestamp on upgrade.
    let stamp = 0;
    for (const { when, tag } of migrations) {
      expect(when, tag).toBeGreaterThan(stamp);
      stamp = when;
    }
    migrate(db, { migrationsFolder: DRIZZLE_DIR });
    const columns = raw.query("SELECT name FROM pragma_table_info(?) ORDER BY name");
    for (const table of Object.values(schemaTables)) {
      if (!is(table, SQLiteTable)) continue;
      const expected = Object.values(getTableColumns(table))
        .map((column) => column.name)
        .sort();
      expect(columns.values(getTableName(table)).flat(), getTableName(table)).toEqual(expected);
    }
    const schema = raw.query("SELECT name, sql FROM sqlite_master ORDER BY name");
    const original = schema.values();
    const journal = raw.query("SELECT created_at FROM __drizzle_migrations ORDER BY created_at");
    expect(journal.values()).toEqual(migrations.map(({ when }) => [when]));
    migrate(db, { migrationsFolder: DRIZZLE_DIR });
    expect(schema.values()).toEqual(original);
    expect(journal.values()).toEqual(migrations.map(({ when }) => [when]));
    expect(raw.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    raw.close();
  }
}, 60_000);

test("the first two repairs upgrade a squashed release missing explanations and scheduling", async () => {
  const folder = await mkdtemp(join(tmpdir(), "terrence-mig-repair-"));
  const raw = new Database(":memory:");
  try {
    const db = drizzle(raw);
    await stageMigrationPrefix(DRIZZLE_DIR, folder, 1);
    migrate(db, { migrationsFolder: folder });
    // Some installations applied the original, incomplete baseline.
    raw.run("DROP TABLE IF EXISTS run_explanations");
    const columns = (table: string) =>
      raw
        .query(`PRAGMA table_info(${table})`)
        .values()
        .map((row) => row[1]);
    if (columns("runs").includes("scheduled_at")) raw.run("ALTER TABLE runs DROP COLUMN scheduled_at");
    await stageMigrationPrefix(DRIZZLE_DIR, folder, 3);
    migrate(db, { migrationsFolder: folder });
    expect(columns("run_explanations")).toEqual([
      "id",
      "run_id",
      "kind",
      "model",
      "content",
      "thinking",
      "input_hash",
      "created_at",
    ]);
    expect(columns("runs")).toContain("scheduled_at");
  } finally {
    raw.close();
    await rm(folder, { recursive: true, force: true });
  }
}, 60_000);

test("preserves SQLite defaults containing escaped single quotes", () => {
  expect(translateDefault("'a''b'")).toEqual({ sql: "'a''b'", dropped: false });
});

test("copies acyclic dependencies once and reserves only unresolved tables for the cycle pass", () => {
  for (const { sql, expected } of [
    {
      sql: [
        'CREATE TABLE "parent" ("id" INTEGER PRIMARY KEY)',
        'CREATE TABLE "child" ("id" INTEGER PRIMARY KEY, "parent_id" INTEGER REFERENCES "parent" ("id"))',
        'CREATE TABLE "leaf" ("child_id" INTEGER REFERENCES "child" ("id"))',
      ],
      expected: { ordered: ["parent", "child", "leaf"], cycle: [] },
    },
    {
      sql: [
        'CREATE TABLE "a" ("id" INTEGER PRIMARY KEY, "b_id" INTEGER REFERENCES "b" ("id"))',
        'CREATE TABLE "b" ("id" INTEGER PRIMARY KEY, "a_id" INTEGER REFERENCES "a" ("id"))',
        'CREATE TABLE "independent" ("id" INTEGER PRIMARY KEY)',
      ],
      expected: { ordered: ["independent"], cycle: ["a", "b"] },
    },
    {
      sql: ['CREATE TABLE "self" ("id" INTEGER PRIMARY KEY, "parent_id" INTEGER REFERENCES "self" ("id"))'],
      expected: { ordered: ["self"], cycle: [] },
    },
  ]) {
    const tables = sql.map((statement) => {
      const table = parseCreateTableSql(statement);
      if (table === null) throw new Error("expected fixture table to parse");
      return table;
    });
    expect(orderTablesForCopy(tables)).toEqual(expected);
  }
});

// Regression: c1fe195
test("property: inline and table-level foreign keys preserve shorthand, quoted targets and actions", () => {
  for (const [suffix, refColumns] of [
    ["", []],
    [' ("id")', ["id"]],
    [' ("parent id")', ["parent id"]],
    [' ("parent""id")', ['parent"id']],
  ] as const) {
    for (const actions of ["", " ON DELETE CASCADE", " ON UPDATE RESTRICT ON DELETE SET NULL"]) {
      const reference = `REFERENCES "parent"${suffix}${actions}`;
      for (const local of ['"parent_id" INTEGER', '"parent_id" INTEGER, FOREIGN KEY ("parent_id")']) {
        const table = parseCreateTableSql(`CREATE TABLE "child" (${local} ${reference})`);
        if (table === null) throw new Error("expected child table to parse");
        const fk = table.columns[0]?.references ?? table.tableForeignKeys[0];
        expect(fk?.table).toBe("parent");
        expect(fk?.columns).toEqual(["parent_id"]);
        expect(fk?.refColumns).toEqual([...refColumns]);
        expect(generateForeignKeySql(table)).toContain(
          `ALTER TABLE "child" ADD CONSTRAINT "fk_child_0" FOREIGN KEY ("parent_id") ${reference} NOT VALID;`,
        );
      }
    }
  }
});
