import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import {
  configurationVersions,
  controlPlaneNodes,
  organizations,
  registryModules,
  registryModuleVersions,
  workspaces,
} from "../../src/db/schema";
import { ABANDONED_UPLOAD_GRACE_MS, checkSqliteExport, sweepUploadTemps } from "../../src/lib/upload-sweep";
import { controlPlaneInstanceId } from "../../src/lib/ha-config";
import { HA_PROTOCOL_VERSION } from "../../src/lib/ha-protocol";
import {
  acquireUploadTempLease,
  readUploadTempLease,
  releaseUploadTempLease,
  uploadTempLeaseMutationLockPath,
  uploadTempLeasePath,
  withUploadTempLeaseMutationLock,
} from "../../src/lib/upload-temp-lease";

// Issue #619: the boot sweep removes crash-stranded upload temps and
// orphaned archives while keeping referenced files and valid exports.
describe("sweepUploadTemps", (): void => {
  const suffix = crypto.randomUUID();
  const orgId = "sweep-org-" + suffix;
  const workspaceId = "sweep-ws-" + suffix;
  const cvId = "sweep-cv-" + suffix;
  const moduleId = "sweep-mod-" + suffix;
  const versionId = "sweep-ver-" + suffix;
  const liveNodeId = "sweep-node-" + suffix;
  let root = "";

  afterAll(async (): Promise<void> => {
    await db.delete(controlPlaneNodes).where(eq(controlPlaneNodes.id, liveNodeId));
    await db.delete(registryModuleVersions).where(eq(registryModuleVersions.id, versionId));
    await db.delete(registryModules).where(eq(registryModules.id, moduleId));
    await db.delete(configurationVersions).where(eq(configurationVersions.id, cvId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    if (root !== "") await rm(root, { recursive: true, force: true });
  });

  // Regression: 603d29b
  test("repeated sweeps remove only abandoned files, preserving even old referenced archives", async (): Promise<void> => {
    root = await mkdtemp(join(tmpdir(), "terrence-upload-sweep-"));
    const stateUploadsDir = join(root, "state-uploads");
    const cvDir = join(root, "cv");
    const exportsDir = join(root, "exports");
    const modulesDir = join(root, "modules");
    for (const dir of [stateUploadsDir, cvDir, exportsDir, modulesDir]) {
      await mkdir(dir, { recursive: true });
    }
    await db.insert(controlPlaneNodes).values({
      id: liveNodeId,
      hostname: liveNodeId,
      instanceId: controlPlaneInstanceId,
      role: "follower",
      status: "active",
      protocolVersion: HA_PROTOCOL_VERSION,
      readinessChecks: [],
      registeredAt: Date.now(),
      lastHeartbeatAt: Date.now(),
    });

    // Referenced files the sweep must keep.
    const keptCvArchive = join(cvDir, "config-kept.tar.gz");
    const keptModuleArchive = join(modulesDir, "kept.tar.gz");
    await db.insert(organizations).values({ id: orgId, name: orgId });
    await db.insert(workspaces).values({ id: workspaceId, name: workspaceId, orgId });
    await db
      .insert(configurationVersions)
      .values({ id: cvId, workspaceId, status: "uploaded", archivePath: keptCvArchive });
    await db.insert(registryModules).values({ id: moduleId, orgId, namespace: orgId, name: "kept", provider: "aws" });
    await db
      .insert(registryModuleVersions)
      .values({ id: versionId, moduleId, version: "1.0.0", archivePath: keptModuleArchive });

    // Crash leftovers the sweep must remove.
    const stateTemp = join(stateUploadsDir, "state-abc123.json");
    const cvTmp = join(cvDir, "config-cv1-token.tar.gz.tmp");
    const moduleUpload = join(cvDir, "registry-module-ver1.uuid.upload");
    const orphanCvArchive = join(cvDir, "config-orphan.tar.gz");
    const orphanModuleArchive = join(modulesDir, "orphan.tar.gz");
    const partialExport = join(exportsDir, "partial.db");
    const garbageExport = join(exportsDir, "garbage.db");
    await writeFile(stateTemp, "{}");
    await writeFile(cvTmp, "partial body");
    await writeFile(moduleUpload, "partial ingest");
    await writeFile(orphanCvArchive, "stranded archive");
    await writeFile(orphanModuleArchive, "stranded archive");
    await writeFile(garbageExport, "not a database file");

    // Genuine exports: a complete database is kept, a truncated one is not.
    const genuine = new Database(join(exportsDir, "valid.db"), { create: true });
    genuine.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1); PRAGMA wal_checkpoint(TRUNCATE);",
    );
    genuine.close();
    const genuineBytes = await readFile(join(exportsDir, "valid.db"));
    await writeFile(partialExport, genuineBytes.subarray(0, 100));

    // Files the sweep must keep.
    const stateKeep = join(stateUploadsDir, "README.txt");
    const cvKeep = join(cvDir, "notes.txt");
    const validExport = join(exportsDir, "valid.db");
    const activeStateUpload = join(stateUploadsDir, "state-active.json");
    const activeCvArchive = join(cvDir, "config-active-token.tar.gz");
    const activeCvTemp = `${activeCvArchive}.tmp`;
    const orphanStateLeaseTarget = join(stateUploadsDir, "state-orphan.json");
    const orphanCvLeaseTarget = join(cvDir, "config-orphan-lease.tar.gz");
    await writeFile(stateKeep, "not a temp");
    await writeFile(cvKeep, "not a temp");
    await writeFile(keptCvArchive, "referenced archive");
    await writeFile(keptModuleArchive, "referenced archive");
    await writeFile(activeStateUpload, "{}");
    await writeFile(activeCvTemp, "active partial body");
    await acquireUploadTempLease(activeStateUpload);
    await acquireUploadTempLease(activeCvArchive);

    const abandonedClaimedAt = Date.now() - ABANDONED_UPLOAD_GRACE_MS - 120_000;
    await writeFile(
      uploadTempLeasePath(orphanStateLeaseTarget),
      JSON.stringify({ ownerInstanceId: "dead-instance", claimedAt: abandonedClaimedAt }),
    );
    await writeFile(
      uploadTempLeasePath(orphanCvLeaseTarget),
      JSON.stringify({ ownerInstanceId: "dead-instance", claimedAt: abandonedClaimedAt }),
    );

    // Model files stranded before startup, independent of filesystem clock precision.
    const old = new Date(Date.now() - ABANDONED_UPLOAD_GRACE_MS - 60_000);
    for (const path of [
      stateTemp,
      cvTmp,
      moduleUpload,
      orphanCvArchive,
      orphanModuleArchive,
      keptCvArchive,
      keptModuleArchive,
      partialExport,
      garbageExport,
      validExport,
      activeStateUpload,
      activeCvTemp,
      uploadTempLeasePath(activeStateUpload),
      uploadTempLeasePath(orphanStateLeaseTarget),
      uploadTempLeasePath(orphanCvLeaseTarget),
    ]) {
      await utimes(path, old, old);
    }
    const result = await sweepUploadTemps(root);

    expect(result).toEqual({
      stateUploads: 2,
      cvTemps: 3,
      unclaimedArchives: 1,
      invalidExports: 2,
      orphanedModuleArchives: 1,
    });
    expect(await sweepUploadTemps(root)).toEqual({
      stateUploads: 0,
      cvTemps: 0,
      unclaimedArchives: 0,
      invalidExports: 0,
      orphanedModuleArchives: 0,
    });
    for (const gone of [
      stateTemp,
      cvTmp,
      moduleUpload,
      orphanCvArchive,
      orphanModuleArchive,
      partialExport,
      garbageExport,
      uploadTempLeasePath(orphanStateLeaseTarget),
      uploadTempLeasePath(orphanCvLeaseTarget),
    ]) {
      expect(await Bun.file(gone).exists()).toBe(false);
    }
    for (const kept of [
      stateKeep,
      cvKeep,
      keptCvArchive,
      keptModuleArchive,
      validExport,
      activeStateUpload,
      activeCvTemp,
    ]) {
      expect(await Bun.file(kept).exists()).toBe(true);
    }
    await releaseUploadTempLease(activeStateUpload);
    await releaseUploadTempLease(activeCvArchive);
  });
});

// Regression: 59959ff
test("concurrent lease mutations stay exclusive and release the lock after failures", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "terrence-lease-mutations-"));
  try {
    const target = join(dir, "config-race.tar.gz");
    const interrupted = new Error("interrupted upload");
    for (const failures of [[true], [true, false], [false, true, false, true]]) {
      let active = 0;
      let peak = 0;
      const attempts = failures.map((fail) =>
        withUploadTempLeaseMutationLock(target, async () => {
          peak = Math.max(peak, ++active);
          try {
            await Bun.sleep(1);
            if (fail) throw interrupted;
          } finally {
            active--;
          }
        }),
      );
      const results = await Promise.allSettled(attempts);
      results.forEach((result, index) => {
        expect(result.status).toBe(failures[index] ? "rejected" : "fulfilled");
        if (result.status === "rejected") expect(result.reason).toBe(interrupted);
      });
      expect(peak).toBe(1);
      expect(await Bun.file(uploadTempLeaseMutationLockPath(target)).exists()).toBe(false);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("lease acquisition waits for orphan cleanup of the same target", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "terrence-upload-lease-race-"));
  try {
    const target = join(dir, "config-race.tar.gz");
    const oldLease = { ownerInstanceId: "dead-instance", claimedAt: Date.now() - ABANDONED_UPLOAD_GRACE_MS - 60_000 };
    await writeFile(uploadTempLeasePath(target), JSON.stringify(oldLease));

    let replacementFinished = false;
    let replacement: Promise<void> | undefined;
    await withUploadTempLeaseMutationLock(target, async (): Promise<void> => {
      replacement = acquireUploadTempLease(target).then((): void => {
        replacementFinished = true;
      });
      await Bun.sleep(25);
      expect(replacementFinished).toBe(false);
      await rm(uploadTempLeasePath(target), { force: true });
    });
    await replacement;

    const current = await readUploadTempLease(target);
    expect(current?.ownerInstanceId).toBe(controlPlaneInstanceId);
    expect(current?.claimedAt).toBeGreaterThan(oldLease.claimedAt);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("checkSqliteExport", (): void => {
  // Regression: 603d29b
  test("a single torn byte invalidates an export for every supported SQLite page size", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terrence-export-pages-"));
    try {
      for (let size = 512; size <= 65536; size *= 2) {
        const path = join(dir, `${size}.db`);
        const db = new Database(path, { create: true });
        try {
          db.exec(`PRAGMA page_size=${size}; CREATE TABLE t(x);`);
        } finally {
          db.close();
        }
        const full = await readFile(path);
        expect(full.readUInt16BE(16)).toBe(size === 65536 ? 1 : size);
        expect(await checkSqliteExport(path)).toBe("valid");
        await writeFile(path, full.subarray(0, -1));
        expect(await checkSqliteExport(path)).toBe("invalid");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("separates valid, invalid, and uninspectable files", async (): Promise<void> => {
    const dir = await mkdtemp(join(tmpdir(), "terrence-export-check-"));
    try {
      const valid = join(dir, "valid.db");
      const genuine = new Database(valid, { create: true });
      genuine.exec("CREATE TABLE t(x);");
      genuine.close();
      expect(await checkSqliteExport(valid)).toBe("valid");

      const truncated = join(dir, "truncated.db");
      const full = await readFile(valid);
      await writeFile(truncated, full.subarray(0, 100));
      expect(await checkSqliteExport(truncated)).toBe("invalid");

      const garbage = join(dir, "garbage.db");
      await writeFile(garbage, "plain text, not sqlite");
      expect(await checkSqliteExport(garbage)).toBe("invalid");

      expect(await checkSqliteExport(join(dir, "missing.db"))).toBe("unknown");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
