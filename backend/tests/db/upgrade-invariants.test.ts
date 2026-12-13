import { bootDatabase, stageMigrationPrefix } from "./migration-prefix";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle as sqliteDrizzle } from "drizzle-orm/bun-sqlite";
import { migrate as migrateSqlite } from "drizzle-orm/bun-sqlite/migrator";
import { drizzle as pgDrizzle } from "drizzle-orm/bun-sql";
import { migrate as migratePostgres } from "drizzle-orm/bun-sql/migrator";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databaseConstraint } from "../../src/lib/database-errors";
import { decryptSecret, encryptSecret } from "../../src/lib/secrets";
import { decryptStatePayload, encryptStatePayload } from "../../src/lib/validation";
import { variableValueForRead } from "../../src/lib/variable-crypto";
import { verifyArtifactReferences } from "../../src/lib/migration/artifacts";

const postgres = process.env["DATABASE_URL"]?.startsWith("postgres") === true;
const bundled = join(import.meta.dir, postgres ? "../../drizzle/pg" : "../../drizzle");
const journal = JSON.parse(await readFile(join(bundled, "meta/_journal.json"), "utf8")) as {
  entries: { when: number }[];
};

async function hasColumn(
  execute: (query: string, parameters?: readonly (string | number)[]) => Promise<unknown[]>,
  table: string,
  column: string,
): Promise<boolean> {
  if (postgres) {
    const rows = await execute(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2",
      [table, column],
    );
    return rows.length > 0;
  }
  const rows = await execute(`PRAGMA table_info("${table}")`);
  return rows.some((row) => (row as { name?: unknown }).name === column);
}

async function tfectlVersion(): Promise<string> {
  const bun = Bun.which("bun");
  if (bun === null) throw new Error("bun is required for the upgrade fixture CLI check");
  const process = Bun.spawn([bun, join(import.meta.dir, "../../scripts/tfectl.ts"), "--version"], {
    cwd: join(import.meta.dir, "../.."),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`tfectl --version failed: ${stderr.trim()}`);
  return stdout.trim();
}

const beforeJobUniqueness = postgres ? 12 : 16;
for (const count of [1, beforeJobUniqueness, journal.entries.length - 2, journal.entries.length - 1]) {
  test(`${postgres ? "PostgreSQL" : "SQLite"} upgrade from ${count} bundled migration(s) preserves state, secrets, artifacts and CLI behavior`, async () => {
    const folder = await mkdtemp(join(tmpdir(), "terrence-upgrade-"));
    const artifactRoot = await mkdtemp(join(tmpdir(), "terrence-upgrade-artifacts-"));
    let sqlite: Database | undefined;
    let client: Bun.SQL | undefined;
    let admin: Bun.SQL | undefined;
    const databaseName = `upgrade_${crypto.randomUUID().replaceAll("-", "")}`;
    try {
      await stageMigrationPrefix(bundled, folder, count);
      let execute: (query: string, parameters?: readonly (string | number)[]) => Promise<unknown[]>;
      let urlForBoot: string;
      if (postgres) {
        const url = new URL(process.env["DATABASE_URL"] ?? "");
        admin = new Bun.SQL(url.toString());
        await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
        url.pathname = `/${databaseName}`;
        const connection = new Bun.SQL(url.toString());
        client = connection;
        execute = async (query, parameters = []) => connection.unsafe(query, [...parameters]);
        urlForBoot = url.href;
        await migratePostgres(pgDrizzle(connection), { migrationsFolder: folder });
      } else {
        const file = join(folder, "upgrade.db");
        urlForBoot = "file:" + file;
        const connection = new Database(file);
        sqlite = connection;
        execute = async (query, parameters = []) => connection.query(query.replace(/\$\d+/g, "?")).all(...parameters);
        migrateSqlite(sqliteDrizzle(connection), { migrationsFolder: folder });
        connection.run("PRAGMA foreign_keys=ON");
      }

      const userId = `prior-user-${crypto.randomUUID()}`;
      const username = `prior-username-${crypto.randomUUID()}`;
      const organizationId = `prior-org-${crypto.randomUUID()}`;
      const workspaceId = `prior-workspace-${crypto.randomUUID()}`;
      const stateId = `prior-state-${crypto.randomUUID()}`;
      const variableId = `prior-variable-${crypto.randomUUID()}`;
      const configurationVersionId = `prior-configuration-${crypto.randomUUID()}`;
      const mfaSeed = "JBSWY3DPEHPK3PXP";
      const sensitiveValue = "prior-release-sensitive-value";
      const stateJson = JSON.stringify({
        version: 4,
        serial: 7,
        lineage: "prior-release-lineage",
        resources: [{ mode: "managed", type: "fixture_resource", name: "retained", instances: [] }],
      });
      const encryptedState = await encryptStatePayload(stateJson);
      if (encryptedState === null) throw new Error("state fixture encryption unexpectedly returned null");

      await mkdir(join(artifactRoot, "configuration"));
      await writeFile(join(artifactRoot, "configuration", "main.tf"), 'terraform { required_version = ">= 1.0" }\n');
      const archivePath = join(artifactRoot, "configuration.tar.gz");
      const tar = Bun.spawn(["tar", "-czf", archivePath, "-C", join(artifactRoot, "configuration"), "main.tf"], {
        stdout: "ignore",
        stderr: "pipe",
      });
      const [tarExitCode, tarStderr] = await Promise.all([tar.exited, new Response(tar.stderr).text()]);
      if (tarExitCode !== 0) throw new Error(`configuration artifact fixture failed: ${tarStderr.trim()}`);

      await execute("INSERT INTO users (id, username, password_hash, is_site_admin) VALUES ($1, $2, $3, FALSE)", [
        userId,
        username,
        "retained-hash",
      ]);
      await execute("INSERT INTO organizations (id, name) VALUES ($1, $2)", [
        organizationId,
        `prior-organization-${crypto.randomUUID()}`,
      ]);
      await execute("INSERT INTO workspaces (id, name, org_id, created_at) VALUES ($1, $2, $3, $4)", [
        workspaceId,
        "prior-workspace",
        organizationId,
        Date.now(),
      ]);
      await execute(
        "INSERT INTO state_versions (id, workspace_id, serial, state_payload, status, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
        [stateId, workspaceId, 7, encryptedState, "finalized", Date.now()],
      );
      await execute(
        "INSERT INTO configuration_versions (id, workspace_id, status, archive_path, created_at) VALUES ($1, $2, $3, $4, $5)",
        [configurationVersionId, workspaceId, "uploaded", archivePath, Date.now()],
      );

      const hasAuthor = await hasColumn(execute, "state_versions", "created_by");
      if (hasAuthor) await execute("UPDATE state_versions SET created_by=$1 WHERE id=$2", [userId, stateId]);
      const legacyProjectId = `prior-project-${crypto.randomUUID()}`;
      const legacySetId = `prior-set-${crypto.randomUUID()}`;
      await execute("INSERT INTO projects (id, org_id, name, created_at) VALUES ($1,$2,$3,$4)", [
        legacyProjectId,
        organizationId,
        "Prior project",
        Date.now(),
      ]);
      await execute("INSERT INTO variable_sets (id, org_id, parent_project_id, name) VALUES ($1,$2,$3,$4)", [
        legacySetId,
        organizationId,
        legacyProjectId,
        "Prior project set",
      ]);

      const hasEncryptedVariable = await hasColumn(execute, "workspace_variables", "value_encrypted");
      if (hasEncryptedVariable) {
        const valueEnvelope = await encryptSecret(sensitiveValue);
        await execute(
          "INSERT INTO workspace_variables (id, workspace_id, key, value, value_encrypted, sensitive, hcl, category) VALUES ($1, $2, $3, $4, $5, TRUE, FALSE, $6)",
          [variableId, workspaceId, "prior_secret", "", valueEnvelope, "terraform"],
        );
      } else {
        await execute(
          "INSERT INTO workspace_variables (id, workspace_id, key, value, sensitive, hcl, category) VALUES ($1, $2, $3, $4, TRUE, FALSE, $5)",
          [variableId, workspaceId, "prior_secret", sensitiveValue, "terraform"],
        );
      }

      const hasEncryptedMfa = await hasColumn(execute, "user_2fa", "secret_encrypted");
      if (hasEncryptedMfa) {
        const mfaEnvelope = await encryptSecret(mfaSeed);
        await execute(
          "INSERT INTO user_2fa (user_id, secret, secret_encrypted, enabled, created_at) VALUES ($1, $2, $3, TRUE, $4)",
          [userId, "", mfaEnvelope, Date.now()],
        );
      } else {
        await execute("INSERT INTO user_2fa (user_id, secret, enabled, created_at) VALUES ($1, $2, TRUE, $3)", [
          userId,
          mfaSeed,
          Date.now(),
        ]);
      }

      const legacyTokenId = `prior-token-${crypto.randomUUID()}`;
      const hasWorkloadTokens = await hasColumn(execute, "workload_identity_tokens", "jti");
      if (hasWorkloadTokens) {
        const priorRunId = `prior-run-${crypto.randomUUID()}`;
        await execute("INSERT INTO runs (id, workspace_id, status, created_at) VALUES ($1, $2, $3, $4)", [
          priorRunId,
          workspaceId,
          "planning",
          Date.now(),
        ]);
        await execute(
          "INSERT INTO workload_identity_tokens (jti, run_id, key_id, audience, subject, issued_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
          [
            legacyTokenId,
            priorRunId,
            "prior-key",
            "fixture-audience",
            "fixture-subject",
            Date.now(),
            Date.now() + 600_000,
          ],
        );
      }

      if (count === beforeJobUniqueness) {
        await execute(`INSERT INTO durable_jobs (id,kind,dedupe_key,status,run_after,created_at,updated_at) VALUES
          ('running','notify','a','running',1,1,1),('queued','notify','a','queued',2,2,2),
          ('older','notify','b','queued',3,3,3),('newer','notify','b','queued',4,4,4),
          ('other','webhook','b','queued',5,5,5)`);
      }
      if (postgres && count === journal.entries.length - 2) {
        // Fail on the final stamp, after the preceding migration has run.
        await execute(`ALTER TABLE drizzle.__drizzle_migrations ADD CONSTRAINT interrupt_upgrade
          CHECK (created_at < ${journal.entries.at(-1)?.when})`);
        expect(() => {
          bootDatabase(urlForBoot, artifactRoot);
        }).toThrow(/interrupt_upgrade/);
        expect(await execute("SELECT count(*)::int AS recorded FROM drizzle.__drizzle_migrations")).toEqual([
          { recorded: count },
        ]);
        await execute("ALTER TABLE drizzle.__drizzle_migrations DROP CONSTRAINT interrupt_upgrade");
      }
      bootDatabase(urlForBoot, artifactRoot);
      expect(
        await execute("SELECT parent_project_id, implicit_project_assignment FROM variable_sets WHERE id = $1", [
          legacySetId,
        ]),
      ).toEqual([{ parent_project_id: legacyProjectId, implicit_project_assignment: postgres ? true : 1 }]);
      expect(await execute("SELECT hyok_enabled FROM workspaces WHERE id = $1", [workspaceId])).toEqual([
        { hyok_enabled: postgres ? false : 0 },
      ]);
      await execute("UPDATE workspaces SET hyok_enabled = TRUE WHERE id = $1", [workspaceId]);
      const skippedKeys = postgres && count === journal.entries.length - 1;
      if (skippedKeys) {
        // Old controllers stamped a whole migration after installing only the
        // first key per table. Converted databases also use different names.
        await execute("ALTER TABLE users DROP CONSTRAINT users_email_unique");
        await execute("ALTER TABLE policy_set_policies DROP CONSTRAINT policy_set_policies_policy_id_policies_id_fk");
        await execute(
          "ALTER TABLE provider_set_workspaces RENAME CONSTRAINT provider_set_workspaces_workspace_id_workspaces_id_fk TO fk_provider_set_workspaces_1",
        );
        await execute("ALTER TABLE state_versions DROP CONSTRAINT state_versions_created_by_users_id_fk");
        await execute("UPDATE state_versions SET created_by = 'removed-user' WHERE id = $1", [stateId]);
      }
      bootDatabase(urlForBoot, artifactRoot);
      expect(await execute("SELECT hyok_enabled FROM workspaces WHERE id = $1", [workspaceId])).toEqual([
        { hyok_enabled: postgres ? true : 1 },
      ]);
      if (count === beforeJobUniqueness) {
        expect(await execute("SELECT id, dedupe_key FROM durable_jobs ORDER BY created_at")).toEqual([
          { id: "running", dedupe_key: "a" },
          { id: "queued", dedupe_key: null },
          { id: "older", dedupe_key: null },
          { id: "newer", dedupe_key: "b" },
          { id: "other", dedupe_key: "b" },
        ]);
        const duplicate = await execute("UPDATE durable_jobs SET dedupe_key='a' WHERE id='queued'").catch(
          databaseConstraint,
        );
        expect(duplicate).toBe("unique");
      }
      if (admin !== undefined) {
        if (skippedKeys) {
          expect(await execute("SELECT created_by FROM state_versions WHERE id = $1", [stateId])).toEqual([
            { created_by: "removed-user" },
          ]);
          const rejected = await execute("UPDATE state_versions SET created_by = 'other-missing-user' WHERE id = $1", [
            stateId,
          ]).catch(databaseConstraint);
          expect(rejected).toBe("foreign-key");
          await execute("UPDATE state_versions SET created_by = $1 WHERE id = $2", [userId, stateId]);
          await execute("ALTER TABLE state_versions VALIDATE CONSTRAINT state_versions_created_by_users_id_fk");
        }
        // Compare the actual installed constraints. A journal can be complete
        // even when a skipped foreign key silently allows orphan records.
        const keys = `SELECT conrelid::regclass::text AS source, pg_get_constraintdef(oid) AS definition
          FROM pg_constraint WHERE contype IN ('f','u') AND connamespace = current_schema()::regnamespace
          ORDER BY source, definition`;
        expect(Array.from(await execute(keys))).toEqual(Array.from(await admin.unsafe(keys)));
      }
      if (hasWorkloadTokens) {
        const retained = await execute(
          "SELECT jti, execution_id, module_test_run_id, assessment_result_id FROM workload_identity_tokens WHERE jti = $1",
          [legacyTokenId],
        );
        expect(retained).toEqual([
          { jti: legacyTokenId, execution_id: null, module_test_run_id: null, assessment_result_id: null },
        ]);
        if (!postgres) expect(await execute('PRAGMA foreign_key_check("workload_identity_tokens")')).toEqual([]);
      }
      const rows = await execute("SELECT id, username, password_hash, is_site_admin FROM users WHERE id = $1", [
        userId,
      ]);
      expect(rows).toEqual([
        { id: userId, username, password_hash: "retained-hash", is_site_admin: postgres ? false : 0 },
      ]);

      expect(await execute("SELECT created_by FROM state_versions WHERE id=$1", [stateId])).toEqual([
        { created_by: hasAuthor ? userId : null },
      ]);
      if (sqlite !== undefined) expect(await execute("PRAGMA foreign_key_check")).toEqual([]);
      const stateRows = await execute("SELECT state_payload FROM state_versions WHERE id = $1", [stateId]);
      expect(stateRows).toHaveLength(1);
      expect(decryptStatePayload(String((stateRows[0] as { state_payload: unknown }).state_payload))).toBe(stateJson);

      const variableRows = await execute("SELECT value, value_encrypted FROM workspace_variables WHERE id = $1", [
        variableId,
      ]);
      expect(variableRows).toHaveLength(1);
      const variable = variableRows[0] as { value: unknown; value_encrypted: unknown };
      expect(
        await variableValueForRead({
          value: typeof variable.value === "string" ? variable.value : "",
          valueEncrypted: typeof variable.value_encrypted === "string" ? variable.value_encrypted : null,
        }),
      ).toBe(sensitiveValue);

      const mfaRows = await execute("SELECT secret, secret_encrypted FROM user_2fa WHERE user_id = $1", [userId]);
      expect(mfaRows).toHaveLength(1);
      const mfa = mfaRows[0] as { secret: unknown; secret_encrypted: unknown };
      const storedMfa =
        typeof mfa.secret_encrypted === "string" && mfa.secret_encrypted !== ""
          ? mfa.secret_encrypted
          : typeof mfa.secret === "string"
            ? mfa.secret
            : "";
      expect(await decryptSecret(storedMfa)).toBe(mfaSeed);

      const configurationRows = await execute("SELECT archive_path FROM configuration_versions WHERE id = $1", [
        configurationVersionId,
      ]);
      expect(configurationRows).toEqual([{ archive_path: archivePath }]);
      expect(await Bun.file(archivePath).exists()).toBe(true);
      if (sqlite !== undefined) {
        const checks = await verifyArtifactReferences(sqlite);
        expect(checks.find((check) => check.table === "configuration_versions")).toEqual({
          table: "configuration_versions",
          column: "archive_path",
          checked: 1,
          unavailable: 0,
        });
      }
      expect(await tfectlVersion()).toBe("tfectl 2.0.0-compatible");

      let conflict: unknown;
      try {
        await execute("INSERT INTO users (id, username, password_hash) VALUES ($1, $2, $3)", [
          "duplicate-user",
          username,
          "unused",
        ]);
      } catch (error: unknown) {
        conflict = error;
      }
      expect(databaseConstraint(conflict)).toBe("unique");
      const applied = await execute(`SELECT COUNT(*) AS n FROM ${postgres ? "drizzle." : ""}__drizzle_migrations`);
      expect(Number((applied[0] as { n: unknown }).n)).toBe(journal.entries.length);
    } finally {
      sqlite?.close();
      await client?.close();
      if (admin !== undefined) {
        try {
          await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`);
        } finally {
          await admin.close();
        }
      }
      await rm(folder, { recursive: true, force: true });
      await rm(artifactRoot, { recursive: true, force: true });
    }
  }, 60_000);
}
