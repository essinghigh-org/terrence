import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { canonicalCell, copyTable, type CopyTable, type PostgresQueryable } from "../../src/lib/migration/copy";

async function checkBatches(source: Database, columns: readonly string[]): Promise<void> {
  const table: CopyTable = {
    name: "items",
    columns: columns.map((name) => ({ name, mode: "text" })),
    pkColumns: [],
  };
  const expected = source.query("SELECT * FROM items").values();
  for (const batchSize of [1, 2, expected.length]) {
    const received: unknown[] = [];
    const progress: number[] = [];
    const target: PostgresQueryable = {
      unsafe(sql, values = []) {
        expect(sql).toEndWith("ON CONFLICT DO NOTHING");
        expect(values.length).toBeLessThanOrEqual(columns.length * batchSize);
        received.push(...values);
        // Fail boundedly if a cursor repeats a batch.
        expect(received.length).toBeLessThanOrEqual(columns.length * expected.length);
        return Promise.resolve([]);
      },
    };
    const copied = await copyTable(source, target, table, {
      batchSize,
      onBatch: ({ rowsCopied }) => progress.push(rowsCopied),
    });
    expect(copied).toBe(expected.length);
    expect(received).toEqual(expected.flat());
    expect(progress).toEqual(
      Array.from({ length: Math.ceil(expected.length / batchSize) }, (_, i) =>
        Math.min((i + 1) * batchSize, expected.length),
      ),
    );
  }
}

// Regression: 3134834
test("copy visits every sparse signed SQLite rowid exactly once across batch boundaries", async () => {
  const source = new Database(":memory:");
  try {
    source.run("CREATE TABLE items (payload TEXT)");
    const insert = source.query("INSERT INTO items (rowid, payload) VALUES (?, ?)");
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(fc.integer({ min: 1 }), { maxLength: 12 }), async (gaps) => {
        source.run("DELETE FROM items");
        const ids = ["9223372036854775807", "0", "-9223372036854775808", "9223372036854775806"];
        for (const gap of gaps) ids.push(String(gap), String(-gap));
        for (const id of ids) insert.run(id, id);
        await checkBatches(source, ["payload"]);
      }),
      { seed: 0x3134834, numRuns: 24 },
    );
  } finally {
    source.close();
  }
});

test("copy preserves user columns that shadow rowid aliases or the former cursor label", async () => {
  for (const names of [["rowid"], ["RoWiD"], ["ROWID", "_RoWiD_"], ["rowid", "_rowid_", "oid"], ["_terrence_rowid"]]) {
    const source = new Database(":memory:");
    try {
      const columns = ["payload", ...names];
      source.run(`CREATE TABLE items (${columns.map((name) => `"${name}" TEXT`).join(", ")})`);
      const insert = source.query(`INSERT INTO items VALUES (${columns.map(() => "?").join(", ")})`);
      for (const payload of ["b", "a", "c"]) insert.run(payload, ...names.map(() => "duplicate"));
      await checkBatches(source, columns);
    } finally {
      source.close();
    }
  }
});

test("JSON digests ignore object key order and decimal spelling, but retain type and every digit", () => {
  const cell = (value: string | null): string => canonicalCell(value, "json");
  const distinct = [null, "null", '"null"', "false", "0", '""', "[]", "{}", '"{}"', '"0"', "1e500", "1e501"];
  expect(new Set(distinct.map(cell)).size).toBe(distinct.length);
  expect(cell("-0.0000")).toBe(cell("0"));
  expect(cell("[1,2]")).not.toBe(cell("[2,1]"));
  fc.assert(
    fc.property(fc.bigInt({ min: 1n << 53n, max: 1n << 100n }), fc.integer({ min: 0, max: 64 }), (n, scale) => {
      const token = `${n}e-${scale}`;
      const digits = String(n).padStart(scale + 1, "0");
      const decimal = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits;
      const expected = cell(`{"b":[-${token}],"a":true}`);
      expect(cell(`{"a":true,"b":[-${decimal}]}`)).toBe(expected);
      expect(cell(`{"b":[-${n + 1n}e-${scale}],"a":true}`)).not.toBe(expected);
    }),
    { seed: 471623, numRuns: 128 },
  );
});
