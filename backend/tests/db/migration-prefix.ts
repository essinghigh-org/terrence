import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Stage a released prefix for Drizzle without copying development snapshots or the other dialect. */
export async function stageMigrationPrefix(source: string, target: string, count: number): Promise<void> {
  const journal = JSON.parse(await readFile(join(source, "meta/_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  if (count < 1 || count > journal.entries.length) throw new Error(`Invalid migration count ${count}`);
  const entries = journal.entries.slice(0, count);
  await mkdir(join(target, "meta"), { recursive: true });
  await writeFile(join(target, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  await Promise.all(entries.map(({ tag }) => copyFile(join(source, tag + ".sql"), join(target, tag + ".sql"))));
}

/** Upgrade through the same bootstrap that runs before Terrence accepts traffic. */
export function bootDatabase(databaseUrl: string | undefined, storage: string): void {
  const startup = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `
    import { applyPgMigrations, closeDatabase, db, isPostgres } from "./src/db/index.ts";
    import { sql } from "drizzle-orm";
    try {
      if (process.env.DATABASE_URL === undefined && !isPostgres) throw Error("Restart ignored the PostgreSQL boot configuration");
      if (isPostgres) await applyPgMigrations();
      else {
        const [fk] = await db.all(sql.raw("PRAGMA foreign_keys"));
        const [legacy] = await db.all(sql.raw("PRAGMA legacy_alter_table"));
        if (fk.foreign_keys !== 1 || legacy.legacy_alter_table !== 0) throw Error("Missing integrity checks");
      }
    } finally {
      await closeDatabase();
    }
  `,
    ],
    {
      cwd: join(import.meta.dir, "../.."),
      env: {
        NODE_ENV: "test",
        STORAGE_DIR: storage,
        ...(databaseUrl === undefined ? {} : { DATABASE_URL: databaseUrl }),
      },
      timeout: 45_000,
    },
  );
  if (startup.exitCode !== 0) throw new Error(startup.stderr.toString() || "Database startup failed");
}
