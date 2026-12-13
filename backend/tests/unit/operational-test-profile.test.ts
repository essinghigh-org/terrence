import { afterAll, describe, expect, test } from "bun:test";
import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createOperationalTestDirectory,
  managedCommand,
  normalizeOperationalTestSeed,
  operationalFixtureSuffix,
  parseOperationalTestProfile,
  terminateManagedProcess,
} from "../../src/lib/operational-test-profile";
import matrix from "../e2e/cli_matrix.json";

const createdDirectories: string[] = [];

afterAll(async (): Promise<void> => {
  await Promise.all(createdDirectories.map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("operational test profiles", () => {
  // Regression: 9eab7364
  test("database test jobs provision the endpoint each suite uses and migrate from SQLite", async () => {
    type Env = Record<string, string>;
    type Job = {
      env?: Env;
      services?: { postgres?: { env: Env; ports: string[] } };
      steps?: { run?: string; env?: Env }[];
    };
    const workflow = await readFile(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");
    const { jobs, env: defaults } = Bun.YAML.parse(workflow) as { jobs: Record<string, Job>; env?: Env };
    const migrations = new Set(["db-migration.test.ts", "db-export.test.ts"]);
    for (const [name, job] of Object.entries(jobs)) {
      const service = job.services?.postgres;
      for (const step of job.steps ?? []) {
        if (step.run === undefined) continue;
        const env = { ...defaults, ...job.env, ...step.env };
        const admin = env["PG_TEST_ADMIN_URL"];
        const target = admin ?? env["DATABASE_URL"];
        if (target?.startsWith("postgres") !== true) continue;
        const url = new URL(target);
        expect(service, name).toBeDefined();
        expect(["localhost", "127.0.0.1"]).toContain(url.hostname);
        expect(service?.ports).toContain(`${url.port || "5432"}:5432`);
        expect(service?.env["POSTGRES_DB"]).toBe(url.pathname.slice(1));
        expect(service?.env["POSTGRES_USER"]).toBe(url.username);
        expect(service?.env["POSTGRES_PASSWORD"] === url.password).toBe(true);
        if (admin !== undefined) {
          // A PostgreSQL application URL skips the SQLite source path.
          expect(env["DATABASE_URL"]?.startsWith("postgres")).not.toBe(true);
          for (const arg of step.run.split(/\s+/)) migrations.delete(arg.split("/").at(-1) ?? "");
        }
      }
    }
    expect([...migrations], "migration suites missing a PostgreSQL test service").toEqual([]);
  });

  test("rejects unknown profiles and unsafe fixture seeds", () => {
    expect(() => parseOperationalTestProfile("constructor")).toThrow("Unknown operational test profile");
    expect(() => normalizeOperationalTestSeed("bad seed")).toThrow("Operational test seed");
    expect(normalizeOperationalTestSeed(" ENG21_Local ")).toBe("eng21_local");
  });

  test("derives repeatable bounded fixture names", () => {
    expect(operationalFixtureSuffix("eng21", "terraform")).toBe("eng21-terraform");
    expect(operationalFixtureSuffix("a".repeat(32), "terraform").length).toBeLessThanOrEqual(30);
    expect(`pe2e-proj-${operationalFixtureSuffix("eng21-terraform-current", "terraform")}`.length).toBeLessThanOrEqual(
      40,
    );
    expect(operationalFixtureSuffix("a".repeat(32), "terraform")).not.toBe(
      operationalFixtureSuffix("a".repeat(31) + "b", "terraform"),
    );
  });

  test("a failed CLI job exports safe evidence and an executable replay of its matrix row", async () => {
    const directory = createOperationalTestDirectory("terrence-profile-test-");
    createdDirectories.push(directory);
    // Only the stub can resolve as bun, including when reproduce.sh starts it.
    for (const tool of process.platform === "linux" ? ["env", "setsid"] : ["env"]) {
      const path = Bun.which(tool);
      if (!path) throw new Error(`Missing ${tool}`);
      await symlink(path, join(directory, tool));
    }
    await writeFile(
      join(directory, "bun"),
      `#!/bin/sh
set -eu
if [ "$1" = run ]; then
  printf '%s\\n' "$*" "$TERRENCE_E2E_SEED" "$TERRENCE_E2E_CLI" "$TERRENCE_E2E_TIER"
  exit 0
fi
[ "$1" = test ] && [ "$DATABASE_URL" = 'postgres://user:fixture-password@localhost/db' ] || exit 90
printf '%s\\n' "$TERRENCE_E2E_CLI $TERRENCE_E2E_TIER $TERRENCE_E2E_TOFU_VERSION"
printf 'Authorization: Bearer %s\\n' "$GITHUB_TOKEN" >&2
i=0
while [ "$i" -lt 800 ]; do
  printf 'resource[%d]: %1024s\\n' "$i" 'refreshing' >&2
  i=$((i+1))
done
printf 'ENCRYPTION_KEY=%s\\n' "$ENCRYPTION_KEY" >&2
printf 'connection failed: %s\\n' "$DATABASE_URL" >&2
exit 17
`,
      { mode: 0o700 },
    );
    const env = { HOME: directory, TMPDIR: directory, PATH: directory };
    const runner = resolve(import.meta.dir, "../../scripts/test-profile.ts");
    const result = Bun.spawnSync([process.execPath, "--no-env-file", runner, "postgres-cli", "--seed", "CI-42"], {
      cwd: directory,
      env: {
        ...env,
        TERRENCE_E2E_RESULTS_DIR: directory,
        TERRENCE_E2E_CLI: "tofu",
        TERRENCE_E2E_TIER: "floor",
        DATABASE_URL: "postgres://user:fixture-password@localhost/db",
        GITHUB_TOKEN: "fixture-token",
        ENCRYPTION_KEY: "fixture-encryption",
        UNRELATED: "fixture-unrelated",
      },
    });
    expect(result.exitCode, result.stderr.toString().slice(-500)).toBe(17);
    const file = (name: string): string => join(directory, `postgres-cli-ci-42-${name}`);
    const profile = await readFile(file("profile.json"), "utf8");
    expect(profile).not.toMatch(/fixture-|ENCRYPTION_KEY|GITHUB_TOKEN|UNRELATED|DATABASE_URL/);
    expect(JSON.parse(profile)).toMatchObject({
      status: "failed",
      cli: { filter: "tofu", tier: "floor", pinnedVersions: { tofu: matrix.tofu.floor } },
    });
    const failure = await readFile(file("failure.json"), "utf8");
    const stderr = await readFile(file("stderr.log"), "utf8");
    expect(stderr).toStartWith("Authorization: Bearer [redacted]\n");
    expect(stderr).toEndWith("connection failed: postgres://user:[redacted]@localhost/db\n");
    expect(stderr).toContain("diagnostic truncated");
    expect(stderr).not.toContain("fixture-");
    expect(Buffer.byteLength(stderr)).toBeLessThanOrEqual(200_000);
    expect(JSON.parse(failure)).toMatchObject({
      exitCode: 17,
      stdout: `tofu floor ${matrix.tofu.floor}\n`,
      stderr,
    });
    const replay = Bun.spawnSync([file("reproduce.sh")], {
      cwd: directory,
      env: { ...env, TERRENCE_E2E_CLI: "terraform", TERRENCE_E2E_TIER: "current" },
    });
    expect(replay.exitCode, replay.stderr.toString()).toBe(0);
    expect(replay.stdout.toString()).toBe("run test:profile -- postgres-cli --keep-artifacts\nci-42\ntofu\nfloor\n");
  });

  test.if(process.platform === "linux")("escalates when a stalled job ignores SIGTERM", async () => {
    const child = Bun.spawn(managedCommand(["/bin/sh", "-c", "trap '' TERM; echo ready; exec sleep 10"]), {
      stdout: "pipe",
    });
    expect((await child.stdout.getReader().read()).done).toBe(false);
    await terminateManagedProcess(child, 50);
    expect(child.signalCode).toBe("SIGKILL");
  });
});
