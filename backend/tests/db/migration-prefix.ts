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
