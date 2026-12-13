import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import * as fc from "fast-check";

const SCRIPT = join(import.meta.dir, "../../scripts/doctor.ts");
const OFFLINE = join(import.meta.dir, "doctor-offline.ts");

type DoctorCheck = {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
};

function runDoctor(
  env: Record<string, string | undefined>,
  ...args: string[]
): { status: number; checks: DoctorCheck[] } {
  const result = spawnSync(process.execPath, ["--no-env-file", "--preload", OFFLINE, SCRIPT, "--json", ...args], {
    env: { NODE_ENV: "test", TERRENCE_RUN_SANDBOX: "false", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.status === null) throw new Error(`doctor timed out or failed to spawn: ${result.error}`);
  if (env["ADMIN_PASSWORD"]) {
    expect(result.stdout).not.toContain(env["ADMIN_PASSWORD"]);
    expect(result.stderr).not.toContain(env["ADMIN_PASSWORD"]);
  }
  return { status: result.status, checks: (JSON.parse(result.stdout) as { checks: DoctorCheck[] }).checks };
}

function checkFor(checks: DoctorCheck[], name: string): DoctorCheck {
  const found = checks.find((c) => c.name === name);
  if (found === undefined) throw new Error(`missing check ${name}`);
  return found;
}

const tempDirs: string[] = [];

function freshStorage(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "terrence-doctor-"));
  tempDirs.push(dir);
  return { dir, dbPath: join(dir, "terrence.db") };
}

function baseEnv(dir: string, dbPath: string): Record<string, string | undefined> {
  return { STORAGE_DIR: dir, DATABASE_URL: `file:${dbPath}` };
}

function createUsersDb(dbPath: string, usernames: string[]): void {
  const engine = new Database(dbPath, { create: true });
  engine.run("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT)");
  engine.transaction(() => {
    for (const [i, username] of usernames.entries()) {
      engine.run("INSERT INTO users VALUES (?, ?)", [`u${i}`, username]);
    }
  })();
  engine.close();
}

afterAll((): void => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("doctor self-diagnostics (issue #593)", () => {
  // Regression: f989e6d
  test("bootstrap diagnostics follow existing users after first boot and never require the consumed password", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 64 }),
        fc.oneof(
          fc.constant(undefined),
          fc.constant(""),
          fc.uuid().map((id) => `doctor-fixture-${id}`),
        ),
        (count, password) => {
          const { dir, dbPath } = freshStorage();
          createUsersDb(
            dbPath,
            Array.from({ length: count }, (_, i) => `operator-${i}`),
          );
          const before = readFileSync(dbPath);
          const { status, checks } = runDoctor({ ...baseEnv(dir, dbPath), ADMIN_PASSWORD: password }, "--fail");
          const bootstrap = checkFor(checks, "admin-bootstrap");
          expect(checkFor(checks, "database").status).toBe("ok");
          expect(checkFor(checks, "config:ADMIN_PASSWORD").status).toBe(password ? "ok" : "warn");
          expect(bootstrap.status).toBe(count > 0 || password ? "ok" : "warn");
          if (!password && count > 0) expect(bootstrap.detail.startsWith(`${count} local user`)).toBe(true);
          expect(status).toBe(0);
          expect(readFileSync(dbPath)).toEqual(before);
        },
      ),
      {
        seed: 593,
        numRuns: 24,
        examples: [
          [1, undefined],
          [0, undefined],
          [0, ""],
          [0, "doctor-fixture-before-boot"],
          [1, ""],
          [64, "doctor-fixture-after-boot"],
        ],
      },
    );
  });

  test("an unreadable user count is never shown as a complete bootstrap", () => {
    const { dir, dbPath } = freshStorage();
    const fresh = new Database(dbPath, { create: true });
    fresh.run("CREATE TABLE unrelated (id TEXT PRIMARY KEY)");
    fresh.close();
    const { checks, status } = runDoctor(baseEnv(dir, dbPath), "--fail");
    expect(checkFor(checks, "database").status).toBe("ok");
    expect(checkFor(checks, "admin-bootstrap").status).toBe("warn");
    expect(status).toBe(0);
  });

  test("TERRENCE_DISABLE_WORKER=true reports drain mode like =1", () => {
    const { dir, dbPath } = freshStorage();
    createUsersDb(dbPath, ["admin"]);
    for (const value of ["1", "true"]) {
      const { checks } = runDoctor({ ...baseEnv(dir, dbPath), TERRENCE_DISABLE_WORKER: value });
      expect(checkFor(checks, "worker").status).toBe("warn");
    }
    const { checks } = runDoctor(baseEnv(dir, dbPath));
    expect(checkFor(checks, "worker").status).toBe("ok");
  });

  test("an unsupported DATABASE_URL scheme is a clean finding, not a crash", () => {
    const { dir, dbPath } = freshStorage();
    const { status, checks } = runDoctor(
      { ...baseEnv(dir, dbPath), DATABASE_URL: "mysql://example.invalid/db" },
      "--fail",
    );
    expect(status).toBe(1);
    expect(checkFor(checks, "database").status).toBe("fail");
  });
});
