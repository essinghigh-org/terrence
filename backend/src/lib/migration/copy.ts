// Idempotent, resumable SQLite → PostgreSQL data copy.
//
// The copy phase:
//   - Reads from a single read-only SQLite connection held in a long-lived
//     read transaction (WAL snapshot): every table sees one consistent
//     point-in-time view, and each table has its own cursor so the
//     source is streamed, never loaded wholesale.
//   - Inserts into PostgreSQL with `ON CONFLICT DO NOTHING`, so re-running
//     the copy after an interruption only adds rows that are missing.
//   - Runs in foreign-key topological order (parents first) because the
//     NOT VALID constraints still enforce new inserts on PostgreSQL.
//   - Coerces values per column mode (boolean/json from the Drizzle schema,
//     everything else from the declared SQLite type).
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { toComparableString } from "../comparable";
import type { DeepReadonly } from "../types";

export type PostgresQueryable = Readonly<{
  unsafe: <T = Record<string, unknown>>(sql: string, values?: readonly unknown[]) => Promise<T[]>;
}>;

export type ColumnMode = "boolean" | "json" | "integer" | "numeric" | "real" | "text" | "blob" | "datetime";

export type CopyColumn = Readonly<{
  name: string;
  mode: ColumnMode;
}>;

export type CopyTable = Readonly<{
  name: string;
  columns: readonly CopyColumn[];
  /** PK columns in order; empty for tables without a usable primary key. */
  pkColumns: readonly string[];
}>;

export type CopyBatch = Readonly<{
  table: string;
  rowsCopied: number;
}>;

export type CopyOptions = Readonly<{
  batchSize?: number;
  onBatch?: (batch: CopyBatch) => void;
  isCancelled?: () => boolean;
}>;

const DEFAULT_BATCH_SIZE = 250;

function quoted(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function coerceBoolean(value: unknown): boolean {
  if (value === true) return true;
  if (value === false) return false;
  if (value === 1n || value === 1 || value === "1" || value === "t" || value === "true") return true;
  if (value === 0n || value === 0 || value === "0" || value === "f" || value === "false") return false;
  throw new Error(`Boolean column holds ${toComparableString(value)} (${typeof value}); refusing to guess`);
}

function coerceCell(value: unknown, mode: ColumnMode): unknown {
  if (value === null || value === undefined) return null;
  switch (mode) {
    case "boolean":
      return coerceBoolean(value);
    case "json":
      return typeof value === "string" ? value : JSON.stringify(value);
    case "blob":
      // bun:sqlite returns BLOB as Uint8Array; Bun.sql binds bytea from it.
      return value instanceof Uint8Array ? value : Buffer.from(toComparableString(value), "binary");
    case "integer":
    case "numeric":
      return typeof value === "bigint" ? value.toString() : value;
    case "real":
    case "text":
    case "datetime":
      return value;
    default:
      return value;
  }
}

type DataRow = Readonly<Record<string, unknown>>;

/** A dedicated statement remains open across writes to the other database.
 * Never page by an assumed rowid alias or round SQLite integers through a double. */
function* sqliteRows(source: Readonly<Database>, table: CopyTable, order = ""): Generator<DataRow> {
  const statement = source.prepare<Record<string, unknown>, []>(`SELECT * FROM ${quoted(table.name)}${order}`);
  try {
    yield* statement.safeIntegers(true).iterate();
  } finally {
    statement.finalize();
  }
}

function* batches(source: Readonly<Database>, table: CopyTable, batchSize: number): Generator<readonly DataRow[]> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError("Expected a positive batch size");
  let batch: DataRow[] = [];
  for (const row of sqliteRows(source, table)) {
    batch.push(row);
    if (batch.length === batchSize) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) yield batch;
}

function insertSql(table: CopyTable, count: number): string {
  const columns = table.columns.map((column): string => quoted(column.name)).join(", ");
  let position = 0;
  const groups = Array.from({ length: count }, (): string => {
    // Bun.SQL encodes JavaScript strings as JSON strings when binding jsonb
    // directly. Let PostgreSQL parse the original text, including large numbers.
    const bindings = table.columns.map((column): string => {
      position += 1;
      return column.mode === "json" ? `$${position}::text::jsonb` : `$${position}`;
    });
    return `(${bindings.join(", ")})`;
  });
  return `INSERT INTO ${quoted(table.name)} (${columns}) VALUES ${groups.join(", ")} ON CONFLICT DO NOTHING`;
}

/** Replaying the same snapshot skips existing keys. Progress counts rows visited. */
export async function copyTable(
  source: Readonly<Database>,
  target: PostgresQueryable,
  table: CopyTable,
  options: CopyOptions = {},
): Promise<number> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  if (options.isCancelled?.() === true) return 0;
  let total = 0;
  let sql = "";
  for (const rows of batches(source, table, batchSize)) {
    if (total === 0 || rows.length < batchSize) sql = insertSql(table, rows.length);
    const params: unknown[] = [];
    for (const row of rows) {
      for (const column of table.columns) params.push(coerceCell(row[column.name], column.mode));
    }
    try {
      await target.unsafe(sql, params);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Copy failed on table "${table.name}" (batch of ${String(rows.length)} rows): ${message}`);
    }
    total += rows.length;
    options.onBatch?.({ table: table.name, rowsCopied: total });
    if (options.isCancelled?.() === true) break;
  }
  return total;
}

// PostgreSQL jsonb expands exponents and may retain trailing zeros. Normalize
// the original numeric token without rounding it to an IEEE-754 double.
function jsonDecimal(source: string): string {
  const [base = "", power = "0"] = source.split(/[eE]/);
  const [whole = "", fraction = ""] = base.split(".");
  const digits = (whole.replace(/^-/, "") + fraction).replace(/^0+/, "");
  if (digits === "") return "0";
  let end = digits.length;
  while (digits[end - 1] === "0") end -= 1;
  const exponent = BigInt(power) + BigInt(digits.length - end - fraction.length);
  return `${source.startsWith("-") ? "-" : ""}${digits.slice(0, end)}e${exponent.toString()}`;
}

// JSON.parse visits children before parents. Each child is already serialized
// when its array or object is visited. Sort object keys, never array elements.
function jsonToken(_key: string, value: unknown, context?: Readonly<{ source?: string }>): string {
  if (typeof value === "number") return jsonDecimal(context?.source ?? String(value));
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.join(",")}]`;
  const record = value as Record<string, string>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key): string => `${JSON.stringify(key)}:${record[key]}`).join(",")}}`;
}

function canonicalJsonCell(value: unknown): string {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  try {
    return `j${JSON.parse(serialized, jsonToken) as string}`;
  } catch {
    return `s${serialized}`;
  }
}

function canonicalIntegerCell(value: unknown): string {
  if (typeof value === "bigint") return `i${value.toString()}`;
  if (typeof value === "number") return Number.isInteger(value) ? `i${value.toString()}` : `f${value.toString()}`;
  if (typeof value === "string") return /^-?\d+$/.test(value) ? `i${value}` : `s${value}`;
  return `s${String(value)}`;
}

function canonicalNumericCell(value: unknown): string {
  if (typeof value === "number" || typeof value === "bigint") return `n${value.toString()}`;
  return `n${String(value)}`;
}

function canonicalRealCell(value: unknown): string {
  return typeof value === "number" ? `f${value.toString()}` : `f${String(value)}`;
}

function canonicalBlobCell(value: unknown): string {
  if (value instanceof Uint8Array) return `x${Buffer.from(value).toString("hex")}`;
  return `x${Buffer.from(String(value), "binary").toString("hex")}`;
}

/**
 * Canonical cell rendering for digest comparison. Both sides (SQLite row
 * values and PostgreSQL row values) render through the same function so type
 * differences (bigint-as-string, jsonb re-serialization, boolean true vs 1)
 * collapse to identical output.
 */
export function canonicalCell(value: unknown, mode: ColumnMode): string {
  if (value === null || value === undefined) return "n";
  switch (mode) {
    case "boolean":
      return coerceBoolean(value) ? "b1" : "b0";
    case "json":
      return canonicalJsonCell(value);
    case "integer":
      return canonicalIntegerCell(value);
    case "numeric":
      return canonicalNumericCell(value);
    case "real":
      return canonicalRealCell(value);
    case "blob":
      return canonicalBlobCell(value);
    case "text":
    case "datetime":
    default:
      return `s${toComparableString(value)}`;
  }
}

export type TableDigestResult = Readonly<{
  digest: string;
  rows: number;
}>;

// Text keys must sort in UTF-8 byte order even when the PostgreSQL server
// uses a language-specific collation or the SQLite column uses NOCASE.
function digestOrder(table: CopyTable, collation: string): string {
  if (table.pkColumns.length === 0) throw new Error(`Table ${table.name} has no primary key; digest requires one`);
  return table.pkColumns
    .map((key): string => {
      const text = table.columns.some((column) => column.name === key && column.mode === "text");
      return text ? `${quoted(key)} COLLATE ${collation}` : quoted(key);
    })
    .join(", ");
}

function tableDigest(table: CopyTable) {
  const hash = createHash("sha256");
  let rows = 0;
  return {
    add(batch: Readonly<Iterable<DataRow>>): void {
      for (const row of batch) {
        hash.update(JSON.stringify(table.columns.map((column) => canonicalCell(row[column.name], column.mode))));
        rows += 1;
      }
    },
    finish: (): TableDigestResult => ({ digest: hash.digest("hex"), rows }),
  };
}

export function digestTableSource(source: Readonly<Database>, table: CopyTable): TableDigestResult {
  const digest = tableDigest(table);
  digest.add(sqliteRows(source, table, ` ORDER BY ${digestOrder(table, "BINARY")}`));
  return digest.finish();
}

/** The caller holds a repeatable-read transaction on one connection. */
export async function digestTableTarget(target: PostgresQueryable, table: CopyTable): Promise<TableDigestResult> {
  const digest = tableDigest(table);
  const order = digestOrder(table, '"C"');
  // Read JSON as serialized text on both sides. The driver otherwise
  // unwraps strings and collapses JSON null into SQL NULL.
  const projection = table.columns
    .map((column): string => {
      const name = quoted(column.name);
      return column.mode === "json" ? `${name}::text AS ${name}` : name;
    })
    .join(", ");
  // Most tables fit in one request. For large tables, skip the first page
  // once and keep a forward-only cursor instead of rescanning every prefix.
  const query = `SELECT ${projection} FROM ${quoted(table.name)} ORDER BY ${order}`;
  const size = 512;
  let page = await target.unsafe(`${query} LIMIT ${size}`);
  digest.add(page);
  if (page.length === size) {
    await target.unsafe(`DECLARE verify_rows NO SCROLL CURSOR FOR ${query} OFFSET ${size}`);
    do {
      page = await target.unsafe(`FETCH FORWARD ${size} FROM verify_rows`);
      digest.add(page);
    } while (page.length === size);
    await target.unsafe("CLOSE verify_rows");
  }
  return digest.finish();
}

/** Advance identity sequences to the copied max so future inserts do not collide. */
export async function syncIdentitySequences(target: PostgresQueryable, tables: readonly CopyTable[]): Promise<void> {
  for (const table of tables) {
    for (const column of table.columns) {
      if (column.mode !== "integer") continue;
      // Only identity-capable single-column PKs carry a sequence; probe
      // pg_get_serial_sequence for every integer PK column.
      if (!table.pkColumns.includes(column.name)) continue;
      const sequenceRow = await target.unsafe(`SELECT pg_get_serial_sequence($1, $2) AS seq`, [
        table.name,
        column.name,
      ]);
      const sequence = sequenceRow[0]?.["seq"];
      if (typeof sequence !== "string" || sequence === "") continue;
      await target.unsafe(
        `SELECT setval($1::regclass, COALESCE((SELECT MAX(${quoted(column.name)}) FROM ${quoted(table.name)}), 1), (SELECT MAX(${quoted(column.name)}) FROM ${quoted(table.name)}) IS NOT NULL)`,
        [sequence],
      );
    }
  }
}

export type ForeignKeyViolation = Readonly<{
  table: string;
  constraint: string;
  error: string;
}>;

/** Validate every translated foreign key on the target (idempotent). */
export async function validateForeignKeys(
  target: PostgresQueryable,
  tables: readonly CopyTable[],
  fkNames: DeepReadonly<Map<string, readonly string[]>>,
): Promise<readonly ForeignKeyViolation[]> {
  const violations: ForeignKeyViolation[] = [];
  for (const table of tables) {
    for (const name of fkNames.get(table.name) ?? []) {
      try {
        await target.unsafe(`ALTER TABLE ${quoted(table.name)} VALIDATE CONSTRAINT ${quoted(name)}`);
      } catch (error: unknown) {
        violations.push({
          table: table.name,
          constraint: name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return violations;
}
