import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { createCipheriv, randomBytes } from "node:crypto";
import * as pgSchema from "../../src/db/schema-pg";
import * as schema from "../../src/db/schema-sqlite";
import { storageDir } from "../../src/db/driver";
import { isPostgres } from "../../src/db";
import { drizzle as postgresDrizzle } from "drizzle-orm/bun-sql";
import { migrate as migratePostgres } from "drizzle-orm/bun-sql/migrator";
import {
  BACKUP_MANIFEST_FILE,
  BACKUP_STATUS_FILE,
  type BackupSourceOptions,
  createBackupManifestForSource,
  readBackupStatus,
  runRestoreRehearsal,
  verifyBackupIntegrity,
} from "../../src/lib/backup-verification";

// Rehearse database and artifact recovery without invoking a CLI installed on the host.
function rehearse(source: BackupSourceOptions) {
  return runRestoreRehearsal({ source, cliPath: "" });
}

async function createTar(source: string, archive: string, members: readonly string[]): Promise<void> {
  const proc = Bun.spawn(["tar", "-cf", archive, "-C", source, ...members], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (exitCode !== 0) throw new Error(stderr || "tar failed");
}

const backupStatusPath = join(storageDir, BACKUP_STATUS_FILE);
const originalBackupStatus = (await Bun.file(backupStatusPath).exists()) ? await readFile(backupStatusPath) : null;

afterEach(async () => {
  if (originalBackupStatus === null) await rm(backupStatusPath, { force: true });
  else await writeFile(backupStatusPath, originalBackupStatus, { mode: 0o600 });
});

// Generate the snapshot independently of the application's encryption code.
function encryptedFixture(key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update("backup-secret", "utf8"), cipher.final()]);
  return [
    "enc",
    "v1",
    iv.toString("base64"),
    cipher.getAuthTag().toString("base64"),
    ciphertext.toString("base64"),
  ].join(":");
}

const registryModule = { id: "mod-backup", orgId: "org-backup", namespace: "backup", name: "network", provider: "aws" };

function registryVariables(key: Buffer) {
  const moduleId = registryModule.id;
  return [
    { id: "var-private", moduleId, key: "PRIVATE", sensitive: true, value: encryptedFixture(key) },
    // An application-encrypted public string cannot be opened with the backup key.
    { id: "var-public", moduleId, key: "PUBLIC", sensitive: false, value: encryptedFixture(randomBytes(32)) },
  ];
}

describe("backup verification and restore rehearsal", () => {
  let root: string;
  const key = randomBytes(32);
  const artifact = "backup archive fixture";
  const archiveFile = join("cv", "config-backup.tar.gz");

  // Migrate one independent SQLite snapshot even when the application uses PostgreSQL.
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "terrence-backup-test-"));
    const backupStorage = join(root, "original");
    await mkdir(join(backupStorage, "cv"), { recursive: true });
    const backupDatabase = join(backupStorage, "terrence.db");
    await writeFile(join(backupStorage, ".encryption-key"), key.toString("base64"), { mode: 0o600 });
    // Configuration uploads with STORAGE_DIR=./storage persist the relative path.
    const archivePath = join("storage", archiveFile);
    await writeFile(join(backupStorage, archiveFile), artifact, { mode: 0o600 });
    const sqlite = new Database(backupDatabase, { create: true });
    try {
      const fixture = drizzle(sqlite, { schema });
      migrate(fixture, { migrationsFolder: join(import.meta.dir, "../../drizzle") });
      await fixture.insert(schema.organizations).values({ id: "org-backup", name: "backup" });
      await fixture.insert(schema.workspaces).values({ id: "ws-backup", orgId: "org-backup", name: "backup" });
      await fixture
        .insert(schema.configurationVersions)
        .values({ id: "cv-backup", workspaceId: "ws-backup", status: "uploaded", archivePath });
      await fixture.insert(schema.workspaceVariables).values({
        id: "var-backup",
        workspaceId: "ws-backup",
        key: "secret",
        value: "",
        valueEncrypted: encryptedFixture(key),
        sensitive: true,
      });
      await fixture.insert(schema.registryModules).values(registryModule);
      await fixture.insert(schema.testVariables).values(registryVariables(key));
    } finally {
      sqlite.close();
    }
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function copyBackup() {
    const sourcePath = await mkdtemp(join(root, "backup-"));
    const storagePath = join(sourcePath, "storage");
    await cp(join(root, "original"), storagePath, { recursive: true });
    return { sourcePath, storagePath, databasePath: join(storagePath, "terrence.db") };
  }

  it("verifies nested SQLite storage and a database with a colocated manifest", async () => {
    const { sourcePath, storagePath, databasePath } = await copyBackup();
    const { manifest } = await createBackupManifestForSource({ sourcePath }, { outputDirectory: sourcePath });
    expect(manifest.database).toMatchObject({ driver: "sqlite", file: "terrence.db", tables: { workspaces: 1 } });
    expect(manifest.encryptedTestVariables).toBe(1);
    expect(JSON.stringify(manifest)).not.toContain(key.toString("base64"));

    const report = await verifyBackupIntegrity({ sourcePath });
    expect(report.checks.filter((check) => check.status === "fail")).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.checks.find((check) => check.name === "database-integrity")?.status).toBe("pass");
    expect(report.checks.find((check) => check.name === "key-identifiers")?.status).toBe("pass");
    expect(report.checks.find((check) => check.name === "encrypted-records")?.detail).toBe(
      "2 selected encrypted record(s) decrypted",
    );
    expect(report.checks.find((check) => check.name === "artifact-references")?.detail).toBe(
      "1 referenced artifact(s) are readable",
    );

    await cp(join(sourcePath, BACKUP_MANIFEST_FILE), join(storagePath, BACKUP_MANIFEST_FILE));
    expect((await verifyBackupIntegrity({ sourcePath: databasePath })).passed).toBe(true);
  });

  it("persists a usable archive manifest and cleans extraction directories on success and failure", async () => {
    const { sourcePath } = await copyBackup();
    const archive = join(sourcePath, "backup.tar");
    await createTar(sourcePath, archive, ["storage"]);
    const scratch = join(sourcePath, "scratch");
    await mkdir(scratch);
    const previousTmpdir = process.env["TMPDIR"];
    try {
      process.env["TMPDIR"] = scratch;
      const created = await createBackupManifestForSource({ sourcePath: archive });
      if (created.path === null) throw new Error("expected persisted archive manifest");
      expect(await readdir(scratch)).toEqual([]);
      expect(verifyBackupIntegrity({ sourcePath: archive })).rejects.toMatchObject({ code: "manifest-missing" });
      expect(await readdir(scratch)).toEqual([]);

      await cp(created.path, join(sourcePath, BACKUP_MANIFEST_FILE));
      await createTar(sourcePath, archive, ["storage", BACKUP_MANIFEST_FILE]);
      const report = await verifyBackupIntegrity({ sourcePath: archive });
      expect(report.passed).toBe(true);
      expect(report.checks.find((check) => check.name === "archive")?.status).toBe("pass");
      expect(await readdir(scratch)).toEqual([]);
    } finally {
      if (previousTmpdir === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = previousTmpdir;
    }
  });

  it("requires an explicit database when several SQLite snapshots are present", async () => {
    const { sourcePath, storagePath, databasePath } = await copyBackup();
    const snapshot = join(storagePath, "latest.db");
    await rename(databasePath, snapshot);
    await cp(snapshot, join(storagePath, "previous.db"));
    await createBackupManifestForSource({ sourcePath, databasePath: snapshot }, { outputDirectory: sourcePath });
    expect(verifyBackupIntegrity({ sourcePath })).rejects.toMatchObject({ code: "database-ambiguous" });
    expect((await verifyBackupIntegrity({ sourcePath, databasePath: snapshot })).passed).toBe(true);
  });

  it("rehearses separately supplied database and storage paths and records the verified snapshot", async () => {
    const { sourcePath, storagePath, databasePath } = await copyBackup();
    const manifestRoot = join(sourcePath, "manifest");
    const { manifest } = await createBackupManifestForSource(
      { sourcePath, storagePath, databasePath },
      { outputDirectory: manifestRoot },
    );
    const rehearsal = await rehearse({ sourcePath: manifestRoot, storagePath, databasePath });
    expect(rehearsal.checks.filter((check) => check.status === "fail")).toEqual([]);
    expect(rehearsal.passed).toBe(true);
    expect(rehearsal.checks.find((check) => check.name === "schema-migration")?.status).toBe("pass");
    expect(rehearsal.lastVerifiedRestoreAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(await readBackupStatus()).toEqual({
      lastVerifiedRestoreAt: rehearsal.lastVerifiedRestoreAt,
      lastRehearsalId: rehearsal.id,
      lastVerifiedDatabaseDriver: "sqlite",
      lastVerifiedManifestSha256: manifest.manifestSha256,
    });
  });

  it("rejects a missing relative archive even when a different file has the same name", async () => {
    const { sourcePath, storagePath } = await copyBackup();
    await rename(join(storagePath, archiveFile), join(storagePath, "config-backup.tar.gz"));
    // The loss predates the manifest, so all files it lists still match their digests.
    await createBackupManifestForSource({ sourcePath }, { outputDirectory: sourcePath });
    const report = await verifyBackupIntegrity({ sourcePath });
    expect(report.passed).toBe(false);
    expect(report.checks.filter((check) => check.status === "fail")).toMatchObject([{ name: "artifact-references" }]);
  });

  it("detects same-size artifact changes and edits to a still-readable database", async () => {
    const { sourcePath, storagePath, databasePath } = await copyBackup();
    // Keep the database outside storage so each digest check can fail on its own.
    const snapshot = join(sourcePath, "terrence.db");
    await rename(databasePath, snapshot);
    await createBackupManifestForSource({ sourcePath }, { outputDirectory: sourcePath });
    const archivePath = join(storagePath, archiveFile);
    await writeFile(archivePath, artifact.toUpperCase());
    const report = await verifyBackupIntegrity({ sourcePath });
    expect(report.passed).toBe(false);
    expect(report.checks.filter((check) => check.status === "fail")).toMatchObject([{ name: "storage-digests" }]);

    await writeFile(archivePath, artifact);
    const sqlite = new Database(snapshot);
    try {
      sqlite.run("UPDATE workspaces SET name = 'edited' WHERE id = 'ws-backup'");
    } finally {
      sqlite.close();
    }
    const databaseReport = await verifyBackupIntegrity({ sourcePath });
    expect(databaseReport.passed).toBe(false);
    expect(databaseReport.checks.find((check) => check.name === "database-integrity")?.status).toBe("pass");
    expect(databaseReport.checks.filter((check) => check.status === "fail")).toMatchObject([
      { name: "database-digest" },
    ]);
  });
});

it.skipIf(!isPostgres)(
  "verifies an isolated PostgreSQL restore with SELECT-only credentials and retains evidence after failures",
  async () => {
    const folder = await mkdtemp(join(tmpdir(), "terrence-backup-postgres-"));
    const databaseName = `backup_${crypto.randomUUID().replaceAll("-", "")}`;
    const roleName = `backup_reader_${crypto.randomUUID().replaceAll("-", "")}`;
    const password = crypto.randomUUID();
    const url = new URL(process.env["DATABASE_URL"] ?? "");
    const admin = new Bun.SQL(url.toString());
    let restored: Bun.SQL | undefined;
    let roleCreated = false;
    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      url.pathname = `/${databaseName}`;
      restored = new Bun.SQL(url.toString());
      const fixture = postgresDrizzle(restored);
      await migratePostgres(fixture, { migrationsFolder: join(import.meta.dir, "../../drizzle/pg") });
      const backupStorage = join(folder, "storage");
      await mkdir(backupStorage);
      const key = randomBytes(32);
      await writeFile(join(backupStorage, ".encryption-key"), key.toString("base64"), { mode: 0o600 });
      const archivePath = join(backupStorage, "configuration.tar.gz");
      await writeFile(archivePath, "postgres archive fixture");
      const encrypted = encryptedFixture(key);
      await restored.unsafe("INSERT INTO organizations (id, name) VALUES ($1, $2)", ["org-backup", "backup"]);
      await fixture.insert(pgSchema.registryModules).values(registryModule);
      await fixture.insert(pgSchema.testVariables).values(registryVariables(key));
      await restored.unsafe("INSERT INTO workspaces (id, org_id, name, created_at) VALUES ($1, $2, $3, $4)", [
        "ws-backup",
        "org-backup",
        "backup",
        Date.now(),
      ]);
      await restored.unsafe(
        "INSERT INTO configuration_versions (id, workspace_id, status, archive_path, created_at) VALUES ($1, $2, $3, $4, $5)",
        ["cv-backup", "ws-backup", "uploaded", archivePath, Date.now()],
      );
      await restored.unsafe(
        "INSERT INTO workspace_variables (id, workspace_id, key, value, value_encrypted, sensitive) VALUES ($1, $2, $3, $4, $5, TRUE)",
        ["var-backup", "ws-backup", "secret", "", encrypted],
      );
      await admin.unsafe(`CREATE ROLE "${roleName}" LOGIN PASSWORD '${password}'`);
      roleCreated = true;
      await restored.unsafe(`GRANT USAGE ON SCHEMA public, drizzle TO "${roleName}"`);
      await restored.unsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA public, drizzle TO "${roleName}"`);
      url.username = roleName;
      url.password = password;
      const source = { sourcePath: folder, postgresTargetUrl: url.toString() };
      const created = await createBackupManifestForSource(source, { outputDirectory: folder });
      expect(created.manifest.database.driver).toBe("postgres");
      expect(created.manifest.encryptedTestVariables).toBe(1);
      expect(JSON.stringify(created.manifest)).not.toContain(password);
      const success = await rehearse(source);
      expect(success.checks.filter((check) => check.status === "fail")).toEqual([]);
      expect(success.passed).toBe(true);
      expect(success.databaseDriver).toBe("postgres");
      expect(success.checks.find((check) => check.name === "schema-migration")?.status).toBe("pass");
      expect(success.checks.find((check) => check.name === "encrypted-records")?.detail).toBe(
        "2 selected encrypted record(s) decrypted",
      );
      const status = await readBackupStatus();
      expect(status.lastVerifiedDatabaseDriver).toBe("postgres");
      expect(status.lastRehearsalId).toBe(success.id);
      expect(status.lastVerifiedRestoreAt).toBe(success.lastVerifiedRestoreAt);

      const failed = async (name: string): Promise<void> => {
        const report = await rehearse(source);
        expect(report.passed).toBe(false);
        expect(report.checks.find((check) => check.name === name)?.status).toBe("fail");
        expect(await readBackupStatus()).toEqual(status);
      };
      // A path outside the snapshot must not resolve to a matching file inside it.
      await restored.unsafe("UPDATE configuration_versions SET archive_path = $1", [
        "../old/storage/configuration.tar.gz",
      ]);
      await failed("artifact-references");
      await restored.unsafe("UPDATE configuration_versions SET archive_path = $1", [archivePath]);
      await rm(archivePath);
      await failed("artifact-references");
      await writeFile(archivePath, "postgres archive fixture");
      await writeFile(join(backupStorage, ".encryption-key"), randomBytes(32).toString("base64"));
      await failed("encrypted-records");
      await writeFile(join(backupStorage, ".encryption-key"), key.toString("base64"));
      // Row counts stay the same even if all protected registry values disappear.
      await restored.unsafe("UPDATE test_variables SET sensitive = FALSE WHERE id = 'var-private'");
      await failed("encrypted-counts");
      await restored.unsafe("UPDATE test_variables SET sensitive = TRUE WHERE id = 'var-private'");
      await restored.unsafe("DELETE FROM workspace_variables WHERE id = $1", ["var-backup"]);
      await failed("table-counts");
      await restored.unsafe(
        "INSERT INTO workspace_variables (id, workspace_id, key, value, value_encrypted, sensitive) VALUES ($1, $2, $3, $4, $5, TRUE)",
        ["var-backup", "ws-backup", "secret", "", encrypted],
      );
      await restored.unsafe(
        "UPDATE drizzle.__drizzle_migrations SET hash = $1 WHERE id = (SELECT max(id) FROM drizzle.__drizzle_migrations)",
        ["corrupt-fixture-migration"],
      );
      await failed("schema-migration");
      await restored.unsafe("DELETE FROM drizzle.__drizzle_migrations");
      expect(createBackupManifestForSource(source, { outputDirectory: folder })).rejects.toMatchObject({
        code: "schema-migration",
        message: "The restored PostgreSQL database has no applied migration history",
      });
      expect(await readBackupStatus()).toEqual(status);
      await restored.unsafe("ALTER TABLE users ADD COLUMN fixture_drift text");
      await failed("schema");
      await restored.unsafe("DROP TABLE workspace_variables");
      await failed("schema-incompatible");
      const missing = await rehearse({ sourcePath: folder });
      expect(missing.passed).toBe(false);
      expect(missing.checks.find((check) => check.name === "database-input")?.status).toBe("fail");
      const live = await rehearse({ sourcePath: folder, postgresTargetUrl: process.env["DATABASE_URL"] ?? "" });
      expect(live.checks.find((check) => check.name === "postgres-target-live")?.status).toBe("fail");
      expect(await readBackupStatus()).toEqual(status);
      const missingUrl = new URL(url);
      missingUrl.pathname = `/missing_${databaseName}`;
      const unavailable = await rehearse({ sourcePath: folder, postgresTargetUrl: missingUrl.toString() });
      expect(unavailable.passed).toBe(false);
      expect(JSON.stringify(unavailable)).not.toContain(password);
      expect(unavailable.checks.find((check) => check.name === "postgres-target-unavailable")?.status).toBe("fail");
    } finally {
      await restored?.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      if (roleCreated) await admin.unsafe(`DROP ROLE "${roleName}"`);
      await admin.close();
      await rm(folder, { recursive: true, force: true });
    }
  },
  60_000,
);
