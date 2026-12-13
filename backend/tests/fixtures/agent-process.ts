import { afterAll, beforeAll } from "bun:test";
import { createTestPostgresDatabase } from "../setup";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function thawTestDirectories(path: string): Promise<void> {
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await thawTestDirectories(join(path, entry.name));
  }
}

async function runChild(directory: string, databaseUrl: string, script: string): Promise<string> {
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
    cwd: join(import.meta.dir, "../.."),
    env: {
      ...Bun.env,
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: join(directory, "storage"),
      TEST_DIR: directory,
      TMPDIR: directory,
      TERRENCE_BINARY_CACHE_DIR: join(directory, "binaries"),
      TERRENCE_DISABLE_WORKER: "1",
      NODE_ENV: "test",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(stderr || stdout || "Agent fixture failed");
  return stdout;
}

// Migrate an empty schema once, close it and give each process a private copy.
// No agent, lease or workspace state is shared between the scenarios.
export function agentFixture() {
let blankSqlite: Buffer;
let template: Awaited<ReturnType<typeof createTestPostgresDatabase>> | undefined;
beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), "terrence-schema-"));
  try {
    if (process.env["DATABASE_URL"]?.startsWith("postgres")) template = await createTestPostgresDatabase();
    const path = join(root, "empty.db");
    await runChild(root, template?.url ?? "file:" + path, `
      const { applyPgMigrations, checkpointWal, closeDatabase, isPostgres } = await import("./src/db/index.ts");
      if (isPostgres) await applyPgMigrations();
      else checkpointWal();
      await closeDatabase();
    `);
    if (!template) blankSqlite = await readFile(path);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

afterAll(async () => {
  await template?.drop();
}, 30_000);

return async function runAgentProcess(script: string): Promise<Record<string, unknown>> {
  const root = await mkdtemp(join(tmpdir(), "terrence-agent-"));
  try {
    const path = join(root, "terrence.db");
    const pg = template && await createTestPostgresDatabase(template.name);
    try {
      if (!pg) await writeFile(path, blankSqlite, { flag: "wx", mode: 0o600 });
      const stdout = await runChild(root, pg?.url ?? "file:" + path, script);
      return JSON.parse(stdout.trim().split("\n").at(-1)!) as Record<string, unknown>;
    } finally {
      await pg?.drop();
    }
  } finally {
    // Native policy materialization leaves read-only directories.
    await thawTestDirectories(root);
    await rm(root, { recursive: true, force: true });
  }
}
}
