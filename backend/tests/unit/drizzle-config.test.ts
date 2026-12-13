import { expect, test } from "bun:test";
import { join } from "node:path";

const BACKEND_ROOT = join(import.meta.dir, "../..");

// Regression: 5094b2ca
test("each Drizzle config loads its own table dialect regardless of the deployment URL", () => {
  // Fresh processes prevent a cached schema selector from masking a URL-dependent import.
  const script = `
    import { is, Table } from "drizzle-orm";
    import { SQLiteTable } from "drizzle-orm/sqlite-core";
    import { PgTable } from "drizzle-orm/pg-core";
    for (const [file, dialect, expected] of [
      ["./drizzle.config.ts", "sqlite", SQLiteTable],
      ["./drizzle.config.pg.ts", "postgresql", PgTable],
    ]) {
      const config = (await import(file)).default;
      const schema = await import(config.schema);
      const tables = Object.values(schema).filter((value) => is(value, Table));
      if (config.dialect !== dialect || !is(schema.users, expected) || !tables.every((table) => is(table, expected))) {
        throw new Error(file + " loaded tables from the wrong dialect");
      }
    }
  `;
  for (const url of [":memory:", "postgres://example.invalid/terrence", "postgresql://example.invalid/terrence"]) {
    const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
      cwd: BACKEND_ROOT,
      env: { ...Bun.env, DATABASE_URL: url },
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
  }
});
