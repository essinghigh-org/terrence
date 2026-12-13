import { afterAll, beforeAll, expect } from "bun:test";
import { createTestPostgresDatabase } from "./setup";
import { probeLandlockAbi } from "../src/lib/sandbox";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function thawTestDirectories(path: string): Promise<void> {
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await thawTestDirectories(join(path, entry.name));
  }
}

type Environment = Readonly<Record<string, string>>;
async function runChild(
  directory: string,
  databaseUrl: string,
  script: string,
  overrides: Environment = {},
): Promise<string> {
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...Bun.env,
      NODE_ENV: "test",
      ...overrides,
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: join(directory, "storage"),
      TEST_DIR: directory,
      TMPDIR: directory,
      TERRENCE_BINARY_CACHE_DIR: join(directory, "storage", "binaries"),
      TERRENCE_RUN_CGROUPS_DISABLED: "1",
      ...(overrides["TERRENCE_SANDBOX_EXTRA_RW_ALLOWED"] === "true"
        ? { TERRENCE_SANDBOX_EXTRA_RW_PATHS: join(directory, "record") }
        : {}),
      TERRENCE_DISABLE_WORKER: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(stderr || stdout || "Backend fixture failed");
  return stdout;
}

// Migrate an empty schema once, close it and give each process a private copy.
// No agent, lease or workspace state is shared between the scenarios.
export function isolatedProcess(defaults: Environment = {}) {
  let blankSqlite: Buffer;
  let template: Awaited<ReturnType<typeof createTestPostgresDatabase>> | undefined;
  beforeAll(async () => {
    const root = await mkdtemp(join(tmpdir(), "terrence-schema-"));
    try {
      if (process.env["DATABASE_URL"]?.startsWith("postgres")) template = await createTestPostgresDatabase();
      const path = join(root, "empty.db");
      await runChild(
        root,
        template?.url ?? "file:" + path,
        `
      const { applyPgMigrations, checkpointWal, closeDatabase, isPostgres } = await import("./src/db/index.ts");
      if (isPostgres) await applyPgMigrations();
      else checkpointWal();
      await closeDatabase();
    `,
      );
      if (!template) blankSqlite = await readFile(path);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  afterAll(async () => {
    await template?.drop();
  }, 30_000);

  return async function runProcess(script: string, environment: Environment = {}) {
    const root = await mkdtemp(join(tmpdir(), "terrence-execution-"));
    try {
      await mkdir(join(root, "record"));
      const path = join(root, "terrence.db");
      const pg = template && (await createTestPostgresDatabase(template.name));
      try {
        if (!pg) await writeFile(path, blankSqlite, { flag: "wx", mode: 0o600 });
        const stdout = await runChild(root, pg?.url ?? "file:" + path, script, { ...defaults, ...environment });
        return JSON.parse(stdout.trim().split("\n").at(-1)!) as Record<string, unknown>;
      } finally {
        await pg?.drop();
      }
    } finally {
      // Native policy materialization leaves read-only directories.
      await thawTestDirectories(root);
      await rm(root, { recursive: true, force: true });
    }
  };
}

// Local worker scenarios run a temporary engine shim under the production
// sandbox when the host has Landlock. Only the private record path is writable.
export function workerFixture(defaults: Environment = {}) {
  return isolatedProcess({
    TERRENCE_RUN_SANDBOX: probeLandlockAbi() >= 1 ? "true" : "false",
    TERRENCE_SANDBOX_EXTRA_RW_ALLOWED: "true",
    ...defaults,
  });
}

// PostgreSQL JSONB sorts object keys. Compare times in phase order and
// allow transitions recorded within a single millisecond.
export function expectPhaseOrder(timestamps: unknown, stages: readonly string[]): void {
  let previous = 0;
  for (const name of stages) {
    const timestamp = (timestamps as Record<string, string>)[name];
    expect(timestamp, name).toBeString();
    const at = Date.parse(timestamp!);
    expect(at, name).toBeGreaterThanOrEqual(previous);
    previous = at;
  }
}
