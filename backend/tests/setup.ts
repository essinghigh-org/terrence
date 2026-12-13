// Test setup: redirect database to an isolated temp directory so tests
// never touch the production database.
import { afterAll, afterEach, mock } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.NODE_ENV ??= "test";
process.env["TERRENCE_ALLOWED_HOSTS"] ??= "terrence.test,test.local,t";
process.env["TERRENCE_ENABLE_LOCAL_SIGNUP"] ??= "true";
// The run sandbox is fail-closed by default; CI/dev hosts usually lack
// the Landlock ABI the sandbox needs, so tests explicitly opt out.
process.env["TERRENCE_RUN_SANDBOX"] ??= "false";
// Tests drive queue functions explicitly or spawn the main backend entrypoint,
// so background workers stay disabled in the shared test process. Dedicated
// spawned backends that exercise scheduling opt back in with
// TERRENCE_DISABLE_WORKER=0.
process.env["TERRENCE_DISABLE_WORKER"] ??= "1";

export function makeTestDbName(prefix: string): string {
  const name = `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error(`Invalid database identifier: ${name}`);
  return name;
}

// Bun loads .env before this preload. Never let a SQLite URL or a storage
// directory from a developer's environment reach the first application import.
const testDir = mkdtempSync(join(tmpdir(), "terrence-test-"));
const testDbUrl = process.env["DATABASE_URL"] ?? "";
process.env["STORAGE_DIR"] = join(testDir, "storage");
if (testDbUrl.startsWith("postgres")) {
  // PostgreSQL installs its query counter when db is first imported below.
  process.env["TERRENCE_QUERY_COUNT"] ??= "1";
} else {
  process.env["DATABASE_URL"] = `file:${join(testDir, "terrence.db")}`;
}

// Backend archive/API tests use an offline stand-in. Root CLI harnesses
// need the real terraform-config-inspect from the production lookup path.
if (process.cwd() === join(import.meta.dir, "..") && process.env["TERRAFORM_CONFIG_INSPECT_PATH"] === undefined) {
  const inspector = join(testDir, "terraform-config-inspect");
  writeFileSync(
    inspector,
    `#!/usr/bin/env bun
const directory = Bun.argv.at(-1) ?? "";
const subnet = directory.endsWith("/modules/subnet");
const example = directory.endsWith("/examples/basic");
const value = subnet ? {
  variables: { cidr: { type: "string", required: true } },
  managed_resources: { "aws_subnet.this": { name: "this", type: "aws_subnet" } },
} : example ? {
  module_calls: { network: { name: "network", source: "../.." } },
} : {
  required_providers: { aws: { name: "aws", source: "hashicorp/aws", version_constraints: ["~> 6.0"] } },
  module_calls: { labels: { name: "labels", source: "cloudposse/label/null", version: "0.25.0" } },
  managed_resources: { "aws_vpc.main": { name: "main", type: "aws_vpc" } },
  data_resources: { "aws_region.current": { name: "current", type: "aws_region" } },
  outputs: { vpc_id: { description: "Created VPC ID", sensitive: true } },
};
process.stdout.write(JSON.stringify(value));
`,
  );
  chmodSync(inspector, 0o755);
  process.env["TERRAFORM_CONFIG_INSPECT_PATH"] = inspector;
}

// By default Bun runs this preload once per test process. Its afterAll
// runs after the shared suite. Only remove the directory we allocated here.
afterAll(() => {
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch {
    // Best-effort: a failed unlink must never mask test results.
  }
});

// Share one disk-backed binary cache (backend/storage is gitignored, real
// filesystem) instead of downloading tofu/terraform into every worker's
// tmpfs storage dir. /tmp is tmpfs, so per-worker downloads are charged to
// the cgroup's RAM and accumulate quickly under parallel workers. Spawned
// test backends inherit this via process.env, so they cache-hit instead of
// re-downloading into their own fresh storage dirs too.
process.env["TERRENCE_BINARY_CACHE_DIR"] ??= join(import.meta.dir, "..", "storage", "binaries");

// The incoming PostgreSQL URL is the administrative connection. Migrate
// only the disposable database and drop it after the shared suite.
export async function createTestPostgresDatabase(template?: string, adminUrl = testDbUrl) {
  if (!adminUrl.startsWith("postgres")) throw new Error("PostgreSQL is not configured");
  if (template !== undefined && !/^terrence_test_[0-9a-f]{12}$/.test(template))
    throw new Error("Invalid test template");
  const name = makeTestDbName("terrence_test");
  const url = new URL(adminUrl);
  url.pathname = "/" + name;
  const admin = new Bun.SQL(adminUrl);
  try {
    const source = template === undefined ? "" : ` TEMPLATE "${template}"`;
    await admin.unsafe(`CREATE DATABASE "${name}"` + source);
  } finally {
    await admin.close();
  }
  return {
    name,
    url: url.href,
    async drop(): Promise<void> {
      const cleanup = new Bun.SQL(adminUrl);
      try {
        await cleanup.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await cleanup.close();
      }
    },
  };
}

if (testDbUrl.startsWith("postgres")) {
  const database = await createTestPostgresDatabase();
  process.env["DATABASE_URL"] = database.url;
  afterAll(async (): Promise<void> => {
    try {
      const { closeDatabase } = await import("../src/db");
      await closeDatabase();
    } finally {
      await database.drop();
    }
  }, 30_000);
  const { applyPgMigrations } = await import("../src/db");
  await applyPgMigrations();
}

// Restore spies after each test, including failed assertions.
afterEach((): void => {
  mock.restore();
});
