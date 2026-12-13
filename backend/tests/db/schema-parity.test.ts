// Schema parity: the runtime pg mirror (pg-convert.buildPgSchema) and the
// static drizzle-kit schema module (schema-pg.ts) must never drift. Both are
// derived from the same canonical sqlite schema, but through different code
// paths; this test pins them to structural equality so a change to either
// derivation is caught immediately.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getTableConfig as sqliteTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { getTableConfig as pgTableConfig, type PgTable } from "drizzle-orm/pg-core";
import * as sqliteSchema from "../../src/db/schema-sqlite";
import { buildPgSchema } from "../../src/db/pg-convert";
import { readBundledMigrationJournal } from "../../src/db/reconcile";
import * as staticPg from "../../src/db/schema-pg";

const NAME = Symbol.for("drizzle:Name");
const COLUMNS = Symbol.for("drizzle:Columns");
const EXTRA = Symbol.for("drizzle:ExtraConfigBuilder");

type Col = { name: string; columnType: string; notNull: boolean; primary: boolean; isUnique?: boolean };
type ExtraRow = { config?: { name?: string; unique?: boolean; columns?: Col[] } };

const REQUIRED_INDEXES: Readonly<
  Record<string, readonly { name: string; unique: boolean; columns: readonly string[] }[]>
> = {
  agents: [{ name: "agents_last_ping_at_status_idx", unique: false, columns: ["last_ping_at", "status"] }],
  auditLogs: [
    { name: "audit_logs_created_at_idx", unique: false, columns: ["created_at"] },
    { name: "audit_logs_org_created_at_idx", unique: false, columns: ["org_id", "created_at"] },
    { name: "audit_logs_resource_idx", unique: false, columns: ["resource_type", "resource_id", "created_at", "id"] },
  ],
  runComments: [{ name: "run_comments_run_created_idx", unique: false, columns: ["run_id", "created_at", "id"] }],
  runs: [{ name: "runs_workspace_created_id_idx", unique: false, columns: ["workspace_id", "created_at", "id"] }],
  workspaceVariables: [
    { name: "workspace_variables_workspace_key_idx", unique: true, columns: ["workspace_id", "category", "key"] },
  ],
};

function dbName(table: object): string {
  return String((table as unknown as Record<PropertyKey, unknown>)[NAME]);
}

function columnFingerprint(table: object): Readonly<Record<string, Col>> {
  const out: Record<string, Col> = {};
  for (const column of Object.values(
    (table as unknown as Record<PropertyKey, unknown>)[COLUMNS] as Record<
      string,
      Col & { hasDefault?: boolean; default?: unknown; hasDefaultFn?: boolean; defaultFn?: unknown }
    >,
  )) {
    out[column.name] = {
      name: column.name,
      columnType: column.columnType,
      notNull: column.notNull,
      primary: column.primary,
      ...(column.isUnique === true ? { isUnique: true } : {}),
      // Include default/defaultFn where present so drift in defaults is caught
      ...((column as unknown as Record<string, unknown>)["hasDefault"] === true
        ? { hasDefault: true as const, default: (column as unknown as Record<string, unknown>)["default"] }
        : {}),
      ...(typeof column.defaultFn === "function" ? { hasDefaultFn: true as const } : {}),
    } as Col;
  }
  return out;
}

function indexFingerprint(table: object): readonly { name: string; unique: boolean; columns: string[] }[] {
  const extra = (table as { [EXTRA]?: (t: object) => unknown[] })[EXTRA];
  if (extra === undefined) return [];
  const rows = extra(table) as ExtraRow[];
  return rows
    .filter(
      (row): row is ExtraRow & { config: { name: string; unique?: boolean; columns?: Col[] } } =>
        row.config !== undefined && typeof row.config.name === "string",
    )
    .map((row) => ({
      name: row.config.name as string,
      unique: row.config.unique === true,
      // Runtime-built IndexedColumns expose an opaque name; the static module
      // (generated from the same sqlite schema) carries the real column
      // names, so full column identity is compared there.
      columns: (row.config.columns ?? []).map((column): string => column.name ?? ""),
    }))
    .sort((left, right): number => left.name.localeCompare(right.name));
}

describe("pg schema parity", () => {
  test("runtime mirror and static schema expose the same tables", () => {
    const runtime = buildPgSchema(sqliteSchema);
    const runtimeNames = new Set(Object.keys(runtime));
    const staticNames = new Set(
      Object.entries(staticPg)
        .filter(
          ([, value]) =>
            value !== null &&
            typeof value === "object" &&
            (value as unknown as Record<PropertyKey, unknown>)[COLUMNS] !== undefined,
        )
        .map(([name]) => dbName(staticPg[name as keyof typeof staticPg] as object)),
    );
    expect([...runtimeNames].sort()).toEqual([...staticNames].sort());
  });

  // Regression: b863910
  test("column contracts, including default factories, are identical per table", () => {
    const runtime = buildPgSchema(sqliteSchema);
    for (const [exportName, sqliteTable] of Object.entries(sqliteSchema)) {
      if (
        sqliteTable === null ||
        typeof sqliteTable !== "object" ||
        (sqliteTable as unknown as Record<PropertyKey, unknown>)[COLUMNS] === undefined
      )
        continue;
      const name = dbName(sqliteTable as object);
      const runtimeTable = runtime[name];
      const staticTable = staticPg[exportName as keyof typeof staticPg];
      expect(runtimeTable, `runtime mirror missing table ${name}`).toBeDefined();
      expect(staticTable, `static schema missing table ${name}`).toBeDefined();
      expect(columnFingerprint(runtimeTable as object)).toEqual(columnFingerprint(staticTable as object));
    }
  });

  test("runtime jsonb columns pass objects directly to Bun.SQL", () => {
    const runtime = buildPgSchema(sqliteSchema);
    const workspaceColumns = (runtime["workspaces"] as unknown as Record<PropertyKey, unknown>)[COLUMNS] as Record<
      string,
      { mapToDriverValue(value: unknown): unknown }
    >;
    const value = { identifier: "hashicorp/terraform", branch: "main" };
    expect(workspaceColumns["vcsRepo"]?.mapToDriverValue(value)).toBe(value);
  });

  test("indexes are identical per table", () => {
    const runtime = buildPgSchema(sqliteSchema);
    for (const [exportName, sqliteTable] of Object.entries(sqliteSchema)) {
      if (
        sqliteTable === null ||
        typeof sqliteTable !== "object" ||
        (sqliteTable as unknown as Record<PropertyKey, unknown>)[COLUMNS] === undefined
      )
        continue;
      const name = dbName(sqliteTable as object);
      const runtimeTable = runtime[name];
      const staticTable = staticPg[exportName as keyof typeof staticPg];
      const runtimeFp = indexFingerprint(runtimeTable as object).map(({ name: n, unique, columns }) => ({
        name: n,
        unique,
        columnCount: columns.length,
      }));
      const staticFp = indexFingerprint(staticTable as object);
      expect(runtimeFp).toEqual(
        staticFp.map(({ name: n, unique, columns }) => ({ name: n, unique, columnCount: columns.length })),
      );
      const sqliteFp = indexFingerprint(sqliteTable as object);
      expect(staticFp).toEqual(sqliteFp);
      // Strengthen: also ensure unique flag and column names are not silently weakened
      for (const idx of staticFp) {
        expect(idx.columns.length, `index ${idx.name} on ${name} has empty columns`).toBeGreaterThan(0);
      }
    }
  });

  test("declares the required hot-path indexes in the canonical schema", () => {
    for (const [exportName, expectedIndexes] of Object.entries(REQUIRED_INDEXES)) {
      const table = sqliteSchema[exportName as keyof typeof sqliteSchema];
      expect(table, `canonical schema missing ${exportName}`).toBeDefined();
      const actual = indexFingerprint(table as object);
      for (const expected of expectedIndexes) {
        expect(actual, `missing index ${expected.name}`).toContainEqual({
          ...expected,
          columns: [...expected.columns],
        });
      }
    }
  });

  // Regression: b863910
  test("foreign key targets and actions agree between both mirrors and the sqlite schema", () => {
    const runtime = buildPgSchema(sqliteSchema);
    for (const [exportName, sqliteTable] of Object.entries(sqliteSchema)) {
      if (
        sqliteTable === null ||
        typeof sqliteTable !== "object" ||
        (sqliteTable as unknown as Record<PropertyKey, unknown>)[COLUMNS] === undefined
      )
        continue;
      const name = dbName(sqliteTable as object);
      const sqliteFks = sqliteTableConfig(sqliteTable as SQLiteTable).foreignKeys;
      const runtimeFks = pgTableConfig(runtime[name] as PgTable).foreignKeys;
      const staticFks = pgTableConfig(staticPg[exportName as keyof typeof staticPg] as PgTable).foreignKeys;
      expect(runtimeFks.length, `runtime FK count mismatch on ${name}`).toBe(sqliteFks.length);
      expect(staticFks.length, `static FK count mismatch on ${name}`).toBe(sqliteFks.length);
      const fkDetails = (fks: unknown[]): readonly object[] =>
        fks
          .map((value) => {
            const fk = value as {
              onDelete?: string;
              onUpdate?: string;
              reference(): { columns: Col[]; foreignColumns: Col[]; foreignTable: object };
            };
            const reference = fk.reference();
            expect(
              reference.foreignTable,
              `${name}: missing target for ${reference.columns.map((column) => column.name).join(",")}`,
            ).toBeDefined();
            return {
              onDelete: fk.onDelete ?? "no action",
              onUpdate: fk.onUpdate ?? "no action",
              columns: reference.columns.map((column) => column.name),
              foreignColumns: reference.foreignColumns.map((column) => column.name),
              foreignTable: dbName(reference.foreignTable),
            };
          })
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      expect(fkDetails(runtimeFks), `runtime FK details mismatch on ${name}`).toEqual(fkDetails(sqliteFks));
      expect(fkDetails(staticFks), `static FK details mismatch on ${name}`).toEqual(fkDetails(sqliteFks));
    }
  });
});

// Regression: 8b67026b 2fe5245 2dccdc0 d866043
test("both migration journals lead to complete schemas with indexes on frequently joined keys", () => {
  type Index = { columns: readonly (string | { expression: string })[] };
  type Snapshot = {
    id: string;
    prevId: string;
    tables: Record<string, { name: string; columns: Record<string, unknown>; indexes: Record<string, Index> }>;
  };
  const lookups = {
    runs: ["configuration_version_id"],
    organization_memberships: ["user_id"],
    team_memberships: ["user_id"],
    state_output_index: ["workspace_id", "state_version_id"],
    audit_logs: ["created_at", "org_id", "resource_type"],
    run_comments: ["run_id"],
    policy_checks: ["run_id"],
    policy_evaluations: ["run_id"],
    run_task_results: ["run_id"],
    state_versions: ["run_id"],
    task_stages: ["run_id"],
  };
  const canonical = Object.fromEntries(
    Object.values(sqliteSchema)
      .filter((table) => COLUMNS in table)
      .map((table) => [dbName(table), Object.keys(columnFingerprint(table)).sort()]),
  );
  for (const dialect of ["", "pg"]) {
    const directory = join(import.meta.dir, "../../drizzle", dialect);
    let previous = "00000000-0000-0000-0000-000000000000";
    let tables: Snapshot["tables"] = {};
    for (const entry of readBundledMigrationJournal(directory)) {
      const path = join(directory, "meta", `${String(entry.idx).padStart(4, "0")}_snapshot.json`);
      const snapshot = JSON.parse(readFileSync(path, "utf8")) as Snapshot;
      expect(snapshot.prevId, path).toBe(previous);
      previous = snapshot.id;
      tables = snapshot.tables;
    }
    const columnsByTable = Object.fromEntries(
      Object.values(tables).map((table) => [table.name, Object.keys(table.columns).sort()]),
    );
    expect(columnsByTable, directory).toEqual(canonical);
    for (const [name, columns] of Object.entries(lookups)) {
      const table = dialect === "pg" ? `public.${name}` : name;
      const leading = Object.values(tables[table]?.indexes ?? {}).map(({ columns: [first] }) =>
        typeof first === "string" ? first : first?.expression,
      );
      for (const column of columns) expect(leading, `${table}.${column}`).toContain(column);
    }
  }
});
