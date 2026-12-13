// End-to-end SQLite -> PostgreSQL migration wizard test.
//
// Seeds the sqlite test database, creates a fresh PostgreSQL target
// database, drives the wizard through the admin endpoints (test-connection,
// compatibility, start), polls to completion, and verifies the migrated
// rows, the manifest file, and the boot-config switch. The source sqlite
// database must remain untouched (it is the rollback image).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { runDbExport } from "../../src/lib/db-export";
import {
  copyTable,
  digestTableSource,
  digestTableTarget,
  type CopyTable,
  type PostgresQueryable,
} from "../../src/lib/migration/copy";
import { encryptSecret, decryptSecret } from "../../src/lib/secrets";
import { readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { eq, count } from "drizzle-orm";
import { app, systemApiApp } from "../../src/app";
import { db, isPostgres, setSqliteWritesPaused } from "../../src/db";
import {
  apiTokens,
  configurationVersions,
  organizationMemberships,
  organizationMembershipRoles,
  organizationRoles,
  organizations,
  runs,
  workspaceVariables,
  workspaces,
} from "../../src/db/schema";
import { isMaintenanceActive, exitMaintenance } from "../../src/lib/maintenance";
import { resolveDatabaseConfig, readBootConfigFile } from "../../src/lib/boot-config";
import { storageDir } from "../../src/db/driver";
import { databaseAdmin, hasPostgres, temporaryPostgres } from "../db/database-admin";
import type { PublicWizardState } from "../../src/lib/migration/wizard";
import { bootDatabase } from "../db/migration-prefix";
const { adminId, adminTokenId, adminRequest } = databaseAdmin();
const { adminRequest: restartRequest } = databaseAdmin();
const orgId = `mig-org-${crypto.randomUUID()}`;
const workspaceId = `ws-mig-${crypto.randomUUID()}`;
const runId = `run-${crypto.randomUUID()}`;
const archivePath = join(storageDir, "round-trip-configuration.tar.gz");
let targetDb: Awaited<ReturnType<typeof temporaryPostgres>> | undefined;
let targetUrl = "";
let encryptedValue = "";
const fixtureTimestamp = 1_788_000_123_456;
const fixtureMetadata = {
  identifier: "example/infrastructure",
  branch: "main",
  tags: ["one", "two"],
  enabled: false,
  nested: { value: null },
};

async function publicState(response: Response): Promise<PublicWizardState> {
  const text = await response.text();
  expect(text.includes(targetUrl)).toBe(false);
  const body = JSON.parse(text) as {
    data: { wizard?: PublicWizardState } & PublicWizardState;
  };
  const state = body.data.wizard ?? body.data;
  expect(state).not.toHaveProperty("targetUrl");
  expect(state).not.toHaveProperty("targetEncrypted");
  expect(state.targetMasked).toContain(new URL(targetUrl).hostname);
  return state;
}

async function waitForTerminalPhase(): Promise<PublicWizardState> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const response = await app.handle(adminRequest("/api/v2/admin/db-migration/status"));
    expect(response.status).toBe(200);
    const state = await publicState(response);
    if (!["draining", "copying", "verifying"].includes(state.phase)) return state;
    if (Date.now() > deadline) throw Error(`Migration stuck in ${state.phase}`);
    await Bun.sleep(100);
  }
}

const restart = process.env["TERRENCE_DISABLE_RESTART"];
beforeAll(async () => {
  process.env["TERRENCE_DISABLE_RESTART"] = "1";
  if (hasPostgres) {
    targetDb = await temporaryPostgres();
    targetUrl = targetDb.url;
  }
});

async function seedSource(): Promise<void> {
  await db.insert(organizations).values({
    id: orgId,
    name: `migration-${orgId.slice(-8)}`,
    assessmentsEnforced: false,
    globalModuleSharing: false,
    globalProviderSharing: false,
    accessBetaTools: false,
    samlEnabled: false,
    allowForceDeleteWorkspaces: false,
    stacksEnabled: false,
    showPreReleases: false,
    aggregatedCommitStatusEnabled: false,
    sendPassingStatusesForUntriggeredSpeculativePlans: false,
    defaultIacBinary: "tofu",
    defaultTerraformVersion: "latest",
    defaultExecutionMode: "remote",
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "migration-workspace",
    orgId,
    vcsRepo: fixtureMetadata,
    createdAt: fixtureTimestamp,
    updatedAt: fixtureTimestamp,
  });
  await db.insert(runs).values({
    id: runId,
    workspaceId,
    status: "applied",
    isDestroy: false,
    autoApply: true,
    planOnly: false,
    refresh: true,
    refreshOnly: false,
    debuggingMode: false,
    allowEmptyApply: true,
    savePlan: true,
    allowConfigGeneration: true,
    createdAt: Date.now(),
  });

  writeFileSync(archivePath, "retained-configuration-fixture");
  await db.insert(configurationVersions).values({ id: `cv-${orgId}`, workspaceId, status: "uploaded", archivePath });
  await db
    .insert(organizationMemberships)
    .values({ id: `membership-${orgId}`, orgId, userId: adminId, role: "member", status: "active", ssoSource: null });
  encryptedValue = await encryptSecret("round-trip-test-secret", { force: true });
  await db.insert(workspaceVariables).values({
    id: `variable-${orgId}`,
    workspaceId,
    key: "credential",
    value: "",
    valueEncrypted: encryptedValue,
    sensitive: true,
    hcl: false,
    category: "env",
    description: null,
  });
}

afterAll(async () => {
  if (restart === undefined) delete process.env["TERRENCE_DISABLE_RESTART"];
  else process.env["TERRENCE_DISABLE_RESTART"] = restart;
  exitMaintenance();
  rmSync(archivePath, { force: true });
  for (const name of [
    "migration-wizard.json",
    "terrence.json",
    "maintenance.json",
    "exports/migration-round-trip.db",
  ]) {
    rmSync(join(storageDir, name), { force: true });
  }
  await targetDb?.drop();
  await db.delete(organizations).where(eq(organizations.id, orgId));
});

describe("database migration wizard", () => {
  // Regression: 8da70f7
  test.skipIf(!hasPostgres)(
    "resuming a multi-page copy preserves mixed-case keys, large integers and distinct SQL and JSON nulls",
    async () => {
      const { SQL } = await import("bun");
      const client = new SQL({ url: targetUrl, max: 1 });
      const source = new Database(":memory:");
      const target = client as unknown as PostgresQueryable;
      const table: CopyTable = {
        name: "copy_fixture",
        pkColumns: ["workspace", "id"],
        columns: [
          { name: "workspace", mode: "text" },
          { name: "id", mode: "integer" },
          { name: "doc", mode: "json" },
          { name: "enabled", mode: "boolean" },
        ],
      };
      try {
        source.run(`CREATE TABLE copy_fixture (
          workspace TEXT COLLATE NOCASE, id INTEGER, doc TEXT, enabled INTEGER, PRIMARY KEY (workspace, id)
        )`);
        await client`CREATE TEMP TABLE copy_fixture (
          workspace text, id bigint, doc jsonb, enabled boolean, PRIMARY KEY (workspace, id)
        )`;
        const insert = source.query("INSERT INTO copy_fixture VALUES (?,?,?,?)");
        const docs = ['{"z":1.235e-5,"a":[false,null]}', '"hello"', "null", null, "9007199254740993", "true"];
        for (const [index, doc] of docs.entries()) insert.run("zürich", index, doc, index % 2);
        for (let id = 10; id < 2110; id++) insert.run(id % 2 ? "Prod" : "dev", id, null, 1);
        insert.run("zürich", "9223372036854775807", "[]", 0);
        const original = digestTableSource(source, table);
        let cancelled = false;
        expect(
          await copyTable(source, target, table, {
            batchSize: 2,
            onBatch: () => {
              cancelled = true;
            },
            isCancelled: () => cancelled,
          }),
        ).toBe(2);
        expect(await copyTable(source, target, table)).toBe(original.rows);
        await client.unsafe("BEGIN ISOLATION LEVEL REPEATABLE READ");
        expect(await digestTableTarget(target, table)).toEqual(original);
        expect((await client`SELECT MAX(id)::text AS id FROM copy_fixture`)[0]?.id).toBe("9223372036854775807");
        for (const [index, changed] of [
          [0, JSON.stringify(docs[0])],
          [2, null],
          [3, "null"],
          [4, "9007199254740992"],
        ] as const) {
          await client`UPDATE copy_fixture SET doc = ${changed}::text::jsonb WHERE id = ${index}`;
          expect((await digestTableTarget(target, table)).digest).not.toBe(original.digest);
          await client`UPDATE copy_fixture SET doc = ${docs[index]}::text::jsonb WHERE id = ${index}`;
          expect(await digestTableTarget(target, table)).toEqual(original);
        }
        await client.unsafe("ROLLBACK");
      } finally {
        source.close();
        await client.close();
      }
    },
  );

  test("rejects non-admin callers", async (): Promise<void> => {
    const response = await app.handle(new Request("http://localhost/api/v2/admin/db-migration/status"));
    expect(response.status).toBe(404);
  });

  test("reports status with the source database and guard rails", async (): Promise<void> => {
    const response = await app.handle(adminRequest("/api/v2/admin/db-migration/status"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: { "source-database": { path: string; memory: boolean } | null; "restart-disabled": boolean };
    };
    // The wizard is SQLite->Postgres only; on Postgres DATABASE_URL the
    // source is null (no sqlite file to migrate).
    if (isPostgres) {
      expect(body.data["source-database"]).toBeNull();
    } else {
      expect((body.data["source-database"] as { path: string }).path).toContain("terrence.db");
    }
    expect(body.data["restart-disabled"]).toBe(true);
  });

  test("validates a connection URL and reports failure for garbage", async (): Promise<void> => {
    const bad = await app.handle(
      adminRequest("/api/v2/admin/db-migration/test-connection", "POST", {
        data: { attributes: { url: "not a url" } },
      }),
    );
    expect(bad.status).toBe(200);
    const body = (await bad.json()) as { data: { ok: boolean; error: string } };
    expect(body.data.ok).toBe(false);
    expect(body.data.error.toLowerCase()).toMatch(/postgres|invalid url|cannot be parsed/);

    if (hasPostgres) {
      const ok = await app.handle(
        adminRequest("/api/v2/admin/db-migration/test-connection", "POST", {
          data: { attributes: { url: targetUrl } },
        }),
      );
      expect(ok.status).toBe(200);
      const okBody = (await ok.json()) as { data: { ok: boolean } };
      expect(okBody.data.ok).toBe(true);
    }
  });

  async function checkEmptyTarget(): Promise<void> {
    const response = await app.handle(
      adminRequest("/api/v2/admin/db-migration/compatibility", "POST", {
        data: { attributes: { url: targetUrl } },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: { ok: boolean; checks: { name: string; ok: boolean; detail: string }[] };
    };
    expect(body.data.ok).toBe(true);
    expect(body.data.checks.every((check): boolean => check.ok)).toBe(true);
  }

  async function cancelDuringDrain(): Promise<void> {
    await db.update(runs).set({ status: "planning" }).where(eq(runs.id, runId));
    const cancelled = new URL(targetUrl);
    cancelled.searchParams.set("application_name", "cancelled-attempt");
    const start = () =>
      app.handle(
        adminRequest("/api/v2/admin/db-migration/start", "POST", { data: { attributes: { url: cancelled.href } } }),
      );
    const contenders = await Promise.all([start(), start()]);
    expect(contenders.map((r) => r.status).sort()).toEqual([202, 409]);
    const deadline = Date.now() + 10_000;
    while (!isMaintenanceActive() && Date.now() < deadline) await Bun.sleep(15);
    expect(isMaintenanceActive()).toBe(true);
    expect((await app.handle(adminRequest("/api/v2/admin/db-migration/cancel", "POST"))).status).toBe(200);
    expect((await waitForTerminalPhase()).phase).toBe("aborted");
    expect(isMaintenanceActive()).toBe(false);
    await db.update(runs).set({ status: "applied" }).where(eq(runs.id, runId));
  }

  async function interruptMigration(): Promise<void> {
    rmSync(archivePath);
    const start = await app.handle(
      adminRequest("/api/v2/admin/db-migration/start", "POST", { data: { attributes: { url: targetUrl } } }),
    );
    expect(start.status).toBe(202);
    expect((await publicState(start)).phase).toBe("draining");
    const terminal = await waitForTerminalPhase();
    expect(terminal.phase).toBe("failed");
    expect(terminal.error).toContain("Artifact verification failed");
    expect(terminal.report?.artifactReferences).toContainEqual({
      table: "configuration_versions",
      column: "archive_path",
      checked: 1,
      unavailable: 1,
    });
    expect(terminal.canResume).toBe(true);
    const switchResponse = await app.handle(adminRequest("/api/v2/admin/db-migration/switch", "POST"));
    expect(switchResponse.status).toBe(409);
    expect(readBootConfigFile(storageDir).database).toBeUndefined();
    writeFileSync(archivePath, "retained-configuration-fixture");
    // Reconstruct the durable state a process exit during verification leaves.
    // Resume against the populated target and repeat every integrity check.
    const statePath = join(storageDir, "migration-wizard.json");
    const persisted = readFileSync(statePath, "utf8");
    expect(persisted.includes(targetUrl)).toBe(false);
    const stored = JSON.parse(persisted) as Record<string, unknown>;
    writeFileSync(statePath, JSON.stringify({ ...stored, phase: "verifying" }));
    const response = await app.handle(adminRequest("/api/v2/admin/db-migration/status"));
    const body = (await response.json()) as { data: { wizard: { phase: string } } };
    expect(body.data.wizard.phase).toBe("interrupted");
  }

  // Regression: b3d4b32 fdf9061
  test.skipIf(!hasPostgres || isPostgres)(
    "resumes an interrupted copy, verifies the restored artifacts and boots the switched database",
    async () => {
      await seedSource();
      await cancelDuringDrain();
      await checkEmptyTarget();
      const link = { membershipId: `membership-${orgId}`, roleId: `role-${orgId}` };
      await db.insert(organizationRoles).values({ id: link.roleId, orgId, name: "resume-role" });
      await db.insert(organizationMembershipRoles).values({ ...link, createdAt: fixtureTimestamp });
      await interruptMigration();
      // Reassigning the same role changes no counts. Its compound key must
      // still give us an ordered digest after resuming an existing copy.
      await db
        .delete(organizationMembershipRoles)
        .where(eq(organizationMembershipRoles.membershipId, link.membershipId));
      await db.insert(organizationMembershipRoles).values({ ...link, createdAt: fixtureTimestamp + 50 });
      const resume = () => app.handle(adminRequest("/api/v2/admin/db-migration/start", "POST"));
      expect((await resume()).status).toBe(202);
      const drift = await waitForTerminalPhase();
      expect(drift.phase).toBe("failed");
      expect(drift.verification?.find((row) => row.table === "organization_membership_roles")).toMatchObject({
        countMatch: true,
        digestMatch: false,
      });
      await db
        .update(organizationMembershipRoles)
        .set({ createdAt: fixtureTimestamp })
        .where(eq(organizationMembershipRoles.membershipId, link.membershipId));
      expect((await resume()).status).toBe(202);
      const terminal = await waitForTerminalPhase();
      expect(terminal.error).toBeNull();
      expect(terminal.phase).toBe("ready_to_switch");
      expect(terminal.report?.journalMatch).toBe(true);
      expect(terminal.verification?.find((row) => row.table === "organization_membership_roles")?.digestMatch).toBe(
        true,
      );
      expect(terminal.verification?.every((row) => row.countMatch && row.digestMatch === true)).toBe(true);
      expect(terminal.copyProgress).toBeNull();
      expect(isMaintenanceActive()).toBe(false);

      const [sourceOrgs, sourceWorkspaces, sourceRuns] = await Promise.all([
        db.select({ val: count() }).from(organizations),
        db.select({ val: count() }).from(workspaces),
        db.select({ val: count() }).from(runs),
      ]);
      const expectedOrgs = sourceOrgs[0]?.val ?? 1;
      const expectedWorkspaces = sourceWorkspaces[0]?.val ?? 1;
      const expectedRuns = sourceRuns[0]?.val ?? 1;

      // The target now holds the migrated rows.
      const { SQL } = await import("bun");
      const target = new SQL(targetUrl);
      try {
        const orgs = await target`SELECT COUNT(*)::int AS n FROM organizations`;
        expect(orgs[0]?.n).toBe(expectedOrgs);
        const workspaces = await target`SELECT COUNT(*)::int AS n FROM workspaces`;
        expect(workspaces[0]?.n).toBe(expectedWorkspaces);
        const runs = await target`SELECT COUNT(*)::int AS n FROM runs`;
        expect(runs[0]?.n).toBe(expectedRuns);
        const copied = await target`SELECT id, status FROM runs WHERE id = ${runId}`;
        expect(copied[0]?.status).toBe("applied");
        // Inspect the actual jsonb column before export. An envelope containing
        // a JSON string would otherwise parse as the same object on return.
        const vcs =
          await target`SELECT jsonb_typeof(vcs_repo) AS kind, vcs_repo AS metadata FROM workspaces WHERE id = ${workspaceId}`;
        expect(vcs[0]?.kind).toBe("object");
        expect(vcs[0]?.metadata).toEqual(fixtureMetadata);
      } finally {
        await target.end({ timeout: 1 });
      }

      // Export the migrated target through the supported exporter, then compare
      // domain values rather than PostgreSQL/SQLite physical representations.
      const exported = await runDbExport({ pgUrl: targetUrl, outputName: "migration-round-trip.db" });
      expect(exported.verification.allPassed).toBe(true);
      const restored = new Database(exported.filePath, { readonly: true });
      try {
        const workspace = restored
          .query("SELECT vcs_repo, created_at, updated_at FROM workspaces WHERE id = ?")
          .get(workspaceId) as { vcs_repo: string; created_at: number; updated_at: number };
        expect(JSON.parse(workspace.vcs_repo)).toEqual(fixtureMetadata);
        expect(workspace.created_at).toBe(fixtureTimestamp);
        expect(workspace.updated_at).toBe(fixtureTimestamp);
        const membership = restored
          .query("SELECT user_id, role, status, sso_source FROM organization_memberships WHERE org_id = ?")
          .get(orgId);
        expect(membership).toEqual({ user_id: adminId, role: "member", status: "active", sso_source: null });
        const variable = restored
          .query(
            "SELECT value, value_encrypted, sensitive, hcl, description FROM workspace_variables WHERE workspace_id = ?",
          )
          .get(workspaceId) as {
          value: string;
          value_encrypted: string;
          sensitive: number;
          hcl: number;
          description: null;
        };
        expect(variable).toEqual({
          value: "",
          value_encrypted: encryptedValue,
          sensitive: 1,
          hcl: 0,
          description: null,
        });
        expect(await decryptSecret(variable.value_encrypted)).toBe("round-trip-test-secret");
        expect(restored.query("PRAGMA foreign_key_check").all()).toEqual([]);
        const copiedToken = restored.query("SELECT token, user_id FROM api_tokens WHERE id = ?").get(adminTokenId);
        const sourceToken = await db.query.apiTokens.findFirst({ where: eq(apiTokens.id, adminTokenId) });
        expect(copiedToken).toEqual({ token: sourceToken?.token, user_id: adminId });
      } finally {
        restored.close();
      }

      // Manifest exists with per-table counts.
      const manifestPath = join(storageDir, `migration-${new Date().toISOString().slice(0, 10)}.json`);
      expect(existsSync(manifestPath)).toBe(true);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        source: string;
        destination: string;
        tables: Record<string, number>;
        artifact_references: { table: string; checked: number; unavailable: number }[];
      };
      expect(manifest.source).toBe("sqlite");
      expect(manifest.destination).toBe("postgres");
      expect(manifest.artifact_references.find((check) => check.table === "configuration_versions")).toMatchObject({
        checked: 1,
        unavailable: 0,
      });
      expect(manifest.tables["organizations"]).toBe(expectedOrgs);
      expect(manifest.tables["workspaces"]).toBe(expectedWorkspaces);
      expect(manifest.tables["runs"]).toBe(expectedRuns);

      // Switch writes the boot config. The wizard refuses while DATABASE_URL
      // is set (it would override the boot config at startup), so the switch
      // must run with the env override removed, as in a real deployment.
      expect((await app.handle(adminRequest("/api/v2/admin/db-migration/switch", "POST"))).status).toBe(409);
      const sourceUrl = process.env["DATABASE_URL"];
      try {
        delete process.env["DATABASE_URL"];
        const switchBackend = () => app.handle(adminRequest("/api/v2/admin/db-migration/switch", "POST"));
        await db.update(workspaces).set({ name: "changed-after-verification" }).where(eq(workspaces.id, workspaceId));
        expect((await switchBackend()).status).toBe(409);
        expect(readBootConfigFile(storageDir).database).toBeUndefined();
        await db.update(workspaces).set({ name: "migration-workspace" }).where(eq(workspaces.id, workspaceId));
        rmSync(archivePath);
        const missing = await switchBackend();
        expect(missing.status).toBe(409);
        expect(await missing.text()).toContain("missing archive");
        writeFileSync(archivePath, "retained-configuration-fixture");
        // Polling updates last_used_at. A change to the token itself still
        // blocks the switch even if the number of records did not change.
        const credentials = new Bun.SQL(targetUrl);
        try {
          const [previous] = await credentials`SELECT token FROM api_tokens WHERE id=${adminTokenId}`;
          await credentials`UPDATE api_tokens SET token='changed' WHERE id=${adminTokenId}`;
          expect((await switchBackend()).status).toBe(409);
          await credentials`UPDATE api_tokens SET token=${previous.token} WHERE id=${adminTokenId}`;
        } finally {
          await credentials.close();
        }
        await db.update(apiTokens).set({ lastUsedAt: Date.now() }).where(eq(apiTokens.id, adminTokenId));
        const writer = new Database(String(sourceUrl).replace(/^file:/, ""), { create: false });
        try {
          writer.run("BEGIN IMMEDIATE");
          const busy = await switchBackend();
          expect(busy.status).toBe(409);
          expect(await busy.text()).toContain("reserve SQLite");
          expect(readBootConfigFile(storageDir).database).toBeUndefined();
        } finally {
          writer.close();
        }
        const switched = await switchBackend();
        expect(switched.status).toBe(200);
        expect((await publicState(switched)).phase).toBe("switched");

        // A second operator's unused token would normally update last_used_at.
        // They can review the switch and restart, but no new work may be
        // accepted into the old database while waiting for the restart.
        const status = await app.handle(restartRequest("/api/v2/admin/db-migration/status"));
        expect(status.status).toBe(200);
        expect((await publicState(status)).phase).toBe("switched");
        const lateWrite = await app.handle(
          adminRequest("/api/v2/organizations", "POST", {
            data: { type: "organizations", attributes: { name: "late-write", email: "admin@homelab.local" } },
          }),
        );
        expect(lateWrite.status).toBe(503);
        expect(lateWrite.headers.get("retry-after")).toBeTruthy();
        expect((await systemApiApp.handle(adminRequest("/api/v1/nodes/primary/drain", "POST"))).status).toBe(503);
        const result = await db
          .update(workspaces)
          .set({ name: "late-worker" })
          .where(eq(workspaces.id, workspaceId))
          .catch((error: unknown) => error);
        expect(result).toMatchObject({ code: "SQLITE_READONLY" });
        expect((await app.handle(restartRequest("/api/v2/admin/db-migration/restart", "POST"))).status).toBe(200);
      } finally {
        setSqliteWritesPaused(false);
        if (sourceUrl !== undefined) process.env["DATABASE_URL"] = sourceUrl;
      }
      const config = readBootConfigFile(storageDir);
      expect(config.database?.driver).toBe("postgres");
      expect(config.database?.url).toBeUndefined();
      expect(config.database?.urlSecret).toBeTruthy();
      expect(resolveDatabaseConfig({}, storageDir).url === targetUrl).toBe(true);
      expect(isMaintenanceActive()).toBe(false);
      bootDatabase(undefined, storageDir);
      bootDatabase(undefined, storageDir);

      const second = await app.handle(
        adminRequest("/api/v2/admin/db-migration/start", "POST", {
          data: { attributes: { url: targetUrl } },
        }),
      );
      expect(second.status).toBe(409);
    },
    120_000,
  );
});
