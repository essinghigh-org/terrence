import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { throws } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BootConfigError,
  bootConfigPath,
  parseBootConfig,
  resolveDatabaseConfig,
  resolveDatabaseConfigWithOrigin,
  storageSecretPath,
  writeBootDatabaseConfig,
  writeDatabaseUrlSecret,
} from "../../src/lib/boot-config";

let storageDir: string;

beforeEach(() => {
  storageDir = mkdtempSync(join(tmpdir(), "terrence-boot-config-"));
});

afterEach(() => {
  rmSync(storageDir, { recursive: true, force: true });
});

describe("database selection at boot", () => {
  it("prefers DATABASE_URL over persisted settings and defaults to local SQLite", () => {
    expect(resolveDatabaseConfigWithOrigin({}, storageDir)).toEqual({
      origin: "default",
      configuration: { driver: "sqlite", url: `file:${join(storageDir, "terrence.db")}` },
    });

    const database = { driver: "postgres", url: "postgres://db.internal:5432/terrence" } as const;
    writeFileSync(bootConfigPath(storageDir), JSON.stringify({ database }));
    expect(resolveDatabaseConfigWithOrigin({}, storageDir)).toEqual({ origin: "persisted", configuration: database });
    expect(resolveDatabaseConfigWithOrigin({ DATABASE_URL: "file:/tmp/custom.db" }, storageDir)).toEqual({
      origin: "environment",
      configuration: { driver: "sqlite", url: "file:/tmp/custom.db" },
    });
  });

  it("can override a broken configuration with a PostgreSQL URL", () => {
    writeFileSync(bootConfigPath(storageDir), "{ not json");
    expect(() => resolveDatabaseConfig({}, storageDir)).toThrow(/not valid JSON/);
    const url = "postgresql://terrence:password@localhost:5432/terrence";
    expect(resolveDatabaseConfig({ DATABASE_URL: url }, storageDir)).toEqual({ driver: "postgres", url });
  });

  it("rejects invalid explicit URLs without disclosing credentials or falling back to saved settings", () => {
    writeBootDatabaseConfig(storageDir, { driver: "sqlite" });
    for (const url of [
      "",
      " ",
      "file:",
      "file:/tmp/invalid\u0000.db",
      "postgres:///nodb",
      "postgres://user:private-marker@",
      "mysql://user:private-marker@example.com/db",
    ]) {
      throws(
        () => resolveDatabaseConfig({ DATABASE_URL: url }, storageDir),
        (error) => error instanceof BootConfigError && !error.message.includes("private-marker"),
        `Expected a redacted configuration error for ${JSON.stringify(url)}`,
      );
    }
  });

  it("rejects mistyped or unknown database settings without repeating private values", () => {
    for (const database of [
      { driver: "sqlite", url: 123 },
      { driver: "sqlite", urlSecret: false },
      { driver: "sqlite", urll: "private-marker" },
      { driver: "private-marker" },
    ]) {
      throws(
        () => parseBootConfig({ database }, "test"),
        (error) => error instanceof BootConfigError && !error.message.includes("private-marker"),
        JSON.stringify(database),
      );
    }
  });

  it.each([
    [{ driver: "postgres", url: "http://host/db" }, /postgres:\/\//],
    [{ driver: "postgres", urlSecret: "postgres://s:p@h/db" }, /secret name/],
    [{ driver: "postgres", urlSecret: "../.encryption-key" }, /secret name/],
    [{ driver: "postgres", url: "postgres://h/db", urlSecret: "database-url" }, /mutually exclusive/],
    [{ driver: "sqlite", urlSecret: "database-url" }, /only valid for the postgres driver/],
  ] as const)("rejects invalid database configuration %j", (database, reason) => {
    expect(() => parseBootConfig({ database }, "test")).toThrow(reason);
  });

  it.each([
    ["a missing file", undefined, /Missing storage secret "database-url"/],
    ["an empty file", "", /is empty/],
    ["a truncated envelope", "enc:v1:truncated", /Cannot decrypt storage secret "database-url"/],
    ["a non-PostgreSQL URL", "mysql://host/db", /postgres:\/\//],
  ] as const)("rejects a database secret with %s", (_, contents, reason) => {
    writeBootDatabaseConfig(storageDir, { driver: "postgres", urlSecret: "database-url" });
    if (contents !== undefined) {
      mkdirSync(join(storageDir, "secrets"));
      writeFileSync(storageSecretPath(storageDir, "database-url"), contents);
    }
    expect(() => resolveDatabaseConfig({}, storageDir)).toThrow(reason);
  });
});

describe("database changes made by the migration wizard", () => {
  it("preserves unrelated settings, protects inline credentials and keeps the last valid configuration", () => {
    const path = bootConfigPath(storageDir);
    const telemetry = { enabled: false };
    writeFileSync(path, JSON.stringify({ telemetry }));
    const database = { driver: "postgres", url: "postgres://user:password@host/db" } as const;
    writeBootDatabaseConfig(storageDir, database);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ telemetry, database });
    expect(statSync(path).mode & 0o777).toBe(0o600);

    expect(() => {
      writeBootDatabaseConfig(storageDir, { driver: "postgres" });
    }).toThrow(/requires/);
    expect(resolveDatabaseConfig({}, storageDir)).toEqual(database);

    const sqlite = { driver: "sqlite", url: "file:/tmp/other.db" } as const;
    writeBootDatabaseConfig(storageDir, sqlite);
    expect(resolveDatabaseConfig({}, storageDir)).toEqual(sqlite);
  });

  it("stores only the reference in terrence.json and resolves the private encrypted URL at boot", async () => {
    const url = "postgres://user:private-marker@host/db";
    const database = { driver: "postgres", urlSecret: "database-url" } as const;
    const previous = process.env["STORAGE_DIR"];
    process.env["STORAGE_DIR"] = storageDir;
    try {
      await writeDatabaseUrlSecret(storageDir, database.urlSecret, url);
    } finally {
      if (previous === undefined) delete process.env["STORAGE_DIR"];
      else process.env["STORAGE_DIR"] = previous;
    }
    writeBootDatabaseConfig(storageDir, database);

    expect(JSON.parse(readFileSync(bootConfigPath(storageDir), "utf8"))).toEqual({ database });
    const path = storageSecretPath(storageDir, database.urlSecret);
    const blob = readFileSync(path, "utf8");
    expect(blob).toStartWith("enc:v1:");
    expect(blob).not.toContain("private-marker");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(resolveDatabaseConfig({}, storageDir)).toEqual({ driver: "postgres", url });
  });
});
