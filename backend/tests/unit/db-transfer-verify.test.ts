import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import {
  createSqliteSource,
  digestTable,
  verifyTransfer,
  type TransferSource,
  type TransferTable,
  type TransferTarget,
} from "../../src/lib/db-transfer";

// Issue #620: large tables must report sample coverage instead of silently
// hashing a slice, and both digest bounds must be operator-configurable.
const table: TransferTable = {
  name: "things",
  columns: [
    { name: "id", dataType: "number", columnType: "SQLiteInteger", primary: true, notNull: true, mode: undefined },
    { name: "label", dataType: "string", columnType: "SQLiteText", primary: false, notNull: false, mode: undefined },
  ],
};

test("inspecting the transfer schema does not initialize the deployment database", () => {
  const directory = mkdtempSync(join(tmpdir(), "terrence-schema-"));
  try {
    const path = join(directory, "terrence.db");
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'import { schemaTables } from "./src/lib/db-transfer"; if (!schemaTables().length) process.exit(1);',
      ],
      {
        cwd: join(import.meta.dir, "../.."),
        env: { ...process.env, DATABASE_URL: `file:${path}`, STORAGE_DIR: directory },
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(existsSync(path)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Regression: 614ee34
test("SQLite transfer keeps a single ordered snapshot across batches and verification", async () => {
  const directory = mkdtempSync(join(tmpdir(), "terrence-transfer-"));
  const path = join(directory, "source.db");
  const writer = new Database(path);
  try {
    writer.run("PRAGMA journal_mode = WAL");
    writer.run("CREATE TABLE things (id INTEGER NOT NULL, label TEXT)");
    const columns = table.columns.map((column) => ({ ...column, primary: false }));
    const insert = writer.query("INSERT INTO things VALUES (?, ?)");
    const rows = fc.array(fc.tuple(fc.integer({ min: 1, max: 4 }), fc.option(fc.string({ maxLength: 8 }))), {
      minLength: 4,
      maxLength: 24,
    });
    await fc.assert(
      fc.asyncProperty(rows, fc.integer({ min: 1, max: 3 }), async (values, batchSize) => {
        writer.transaction(() => {
          writer.run("DELETE FROM things");
          for (const [id, label] of values) insert.run(id, label);
        })();
        const expected = writer.query("SELECT id, label FROM things ORDER BY id, label").values();
        const source = createSqliteSource(path);
        try {
          await source.beginSnapshot();
          expect(await source.count(table.name)).toBe(values.length);
          const received: unknown[][] = [];
          await source.streamRows(table.name, columns, batchSize, (batch) => {
            expect(batch.length).toBeGreaterThan(0);
            expect(batch.length).toBeLessThanOrEqual(batchSize);
            if (received.length === 0) insert.run(0, "arrived during export");
            for (const item of batch) received.push([...item]);
          });
          expect(received).toEqual(expected);
          expect(await source.count(table.name)).toBe(values.length);
        } finally {
          await source.endSnapshot();
        }
      }),
      { numRuns: 32, seed: 0x614ee34 },
    );
  } finally {
    writer.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

type Rows = readonly (readonly unknown[])[];

// Regression: 9e81dc2
test("digest coverage follows operator limits and samples ignore insertion order", async () => {
  const directory = mkdtempSync(join(tmpdir(), "terrence-digest-"));
  const path = join(directory, "source.db");
  const writer = new Database(path);
  try {
    writer.run("CREATE TABLE things (id INTEGER NOT NULL UNIQUE, label TEXT)");
    writer.run("CREATE TABLE reversed (id INTEGER NOT NULL UNIQUE, label TEXT)");
    const insert = writer.query("INSERT INTO things VALUES (?, ?)");
    const bound = fc.integer({ min: 1, max: 16 });
    const joinColumns = table.columns.map((column) => ({ ...column, primary: false }));
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 24 }), bound, bound, async (count, fullDigestLimit, sampleLimit) => {
        writer.transaction(() => {
          writer.run("DELETE FROM things");
          writer.run("DELETE FROM reversed");
          for (let index = 0; index < count; index++) insert.run(index, `item-${index}`);
          writer.run("INSERT INTO reversed SELECT * FROM things ORDER BY id DESC");
        })();
        const source = createSqliteSource(path);
        try {
          await source.beginSnapshot();
          const limits = { fullDigestLimit, sampleLimit };
          const stream = spyOn(source, "streamRows");
          const sample = spyOn(source, "readSampleRows");
          const keyed = await digestTable(source, table, limits);
          expect(stream).toHaveBeenCalledTimes(count <= fullDigestLimit ? 1 : 0);
          expect(sample).toHaveBeenCalledTimes(count <= fullDigestLimit ? 0 : 1);
          expect(keyed.full).toBe(count <= fullDigestLimit);
          expect(keyed.rows).toBe(keyed.full ? count : Math.min(sampleLimit, count));
          expect(await digestTable(source, { ...table, name: "reversed" }, limits)).toEqual(keyed);
          const sampled = await digestTable(source, { ...table, columns: joinColumns }, limits);
          expect(sampled.full).toBe(false);
          expect(sampled.rows).toBe(Math.min(sampleLimit, count));
          expect(await digestTable(source, { name: "reversed", columns: joinColumns }, limits)).toEqual(sampled);
        } finally {
          await source.endSnapshot();
        }
      }),
      { numRuns: 48, seed: 0x9e81dc2 },
    );
  } finally {
    writer.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("verifyTransfer coverage reporting", (): void => {
  function emptyStore(): TransferSource & TransferTarget {
    const noRows: Rows = [];
    return {
      ping: async (): Promise<void> => {
        await Promise.resolve();
      },
      hasTable: async (): Promise<boolean> => true,
      count: async (): Promise<number> => 0,
      countWhere: async (): Promise<number> => 0,
      queryDistinctCount: async (): Promise<number> => 0,
      streamRows: async (_n, _c, _b, onBatch): Promise<void> => {
        await onBatch(noRows);
      },
      readSampleRows: async (): Promise<Rows> => noRows,
      beginSnapshot: async (): Promise<void> => {
        await Promise.resolve();
      },
      endSnapshot: async (): Promise<void> => {
        await Promise.resolve();
      },
      listForeignKeys: async (): Promise<readonly { child: string; parent: string }[]> => [],
      listUniqueIndexes: async (): Promise<
        readonly { name: string; table: string; columns: readonly string[] }[]
      > => [],
      beginTable: async (): Promise<void> => {
        await Promise.resolve();
      },
      insertRows: async (): Promise<void> => {
        await Promise.resolve();
      },
      commitTable: async (): Promise<void> => {
        await Promise.resolve();
      },
      runForeignKeysCheck: async (): Promise<
        readonly { table: string; rowid: number | null; parent: string; fkid: number }[]
      > => [],
      foreignKeysEnabled: async (): Promise<boolean> => false,
      finishAndClose: async (): Promise<void> => {
        await Promise.resolve();
      },
    };
  }

  test("empty tables report full coverage and pass", async (): Promise<void> => {
    const store = emptyStore();
    const report = await verifyTransfer(store, store);
    expect(report.allPassed).toBe(true);
    expect(report.tables.length).toBeGreaterThan(0);
    // Empty tables hash zero rows; PK tables cover fully while PK-less
    // tables take the sorted-set sample path by construction.
    for (const entry of report.tables) {
      expect(entry.sampleHash.rowsHashed).toBe(0);
      expect(entry.sampleHash.match).toBe(true);
      expect(["full", "sample"]).toContain(entry.sampleHash.coverage);
    }
    expect(report.tables.some((entry): boolean => entry.sampleHash.coverage === "full")).toBe(true);
  });
});
