import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "../../src/db";
import {
  organizations,
  projects,
  assessmentResults,
  moduleTestRuns,
  registryModules,
  registryModuleVersions,
  runs,
  workspaces,
  workloadIdentityKeys,
  workloadIdentityLeases,
  workloadIdentityTokens,
} from "../../src/db/schema";
import { eq } from "drizzle-orm";
import {
  issueModuleTestIdentityToken,
  issueWorkspaceIdentityToken,
  pruneExpiredWorkloadIdentityTokens,
  revokeWorkloadIdentityTokens,
  rotateWorkloadIdentityKey,
  trimWorkloadIdentityKeys,
  verifyWorkloadIdentityToken,
  workspaceIdentityEnvironment,
} from "../../src/lib/workload-identity";
import { workloadIdentityRoutes } from "../../src/routes/workload-identity";

const suffix = crypto.randomUUID();
const identity = {
  organizationId: `org-${suffix}`,
  organizationName: `identity-${suffix}`,
  projectId: `project-${suffix}`,
  projectName: "default",
  workspaceId: `workspace-${suffix}`,
  workspaceName: "network",
  phase: "plan",
  ttlSeconds: 600,
} as const;

const keyStates = () =>
  db.query.workloadIdentityKeys.findMany({
    columns: { id: true, status: true, retiredAt: true, revokedAt: true },
    orderBy: [workloadIdentityKeys.id],
  });
let originalKeys: Awaited<ReturnType<typeof keyStates>> = [];
const fixtureKeys: string[] = [];

beforeAll(async () => {
  const { organizationId: orgId, organizationName, projectId, projectName, workspaceId, workspaceName } = identity;
  await db.insert(organizations).values({ id: orgId, name: organizationName });
  await db.insert(projects).values({ id: projectId, orgId, name: projectName });
  await db.insert(workspaces).values({ id: workspaceId, orgId, projectId, name: workspaceName });
  // Other suites may have live tokens on the active signing key. Use a new key
  // for this suite and restore existing keys after exercising rotation and trim.
  originalKeys = await keyStates();
  fixtureKeys.push((await rotateWorkloadIdentityKey()).id);
});

afterAll(async () => {
  await db.delete(organizations).where(eq(organizations.id, identity.organizationId));
  for (const id of fixtureKeys) await db.delete(workloadIdentityKeys).where(eq(workloadIdentityKeys.id, id));
  for (const { id, ...state } of originalKeys) {
    await db.update(workloadIdentityKeys).set(state).where(eq(workloadIdentityKeys.id, id));
  }
});

async function createRun() {
  const id = `run-${crypto.randomUUID()}`;
  await db.insert(runs).values({ id, workspaceId: identity.workspaceId, status: "pending", createdAt: Date.now() });
  return id;
}

describe("workload identity", () => {
  // Regression: d411e86
  test("keeps tokens through the 24-hour expiry boundary and cascades deletion of their owner", async () => {
    const runId = await createRun();
    const cutoff = 1_700_000_000_000;
    const rows = [-1, 0, 1].flatMap((offset) =>
      [null, cutoff - 100].map((revokedAt) => ({
        runId,
        jti: crypto.randomUUID(),
        keyId: "test-key",
        audience: "test",
        subject: runId,
        issuedAt: cutoff - 1000,
        expiresAt: cutoff + offset,
        revokedAt,
      })),
    );
    await db.insert(workloadIdentityTokens).values(rows);
    const remaining = async () =>
      (await db.query.workloadIdentityTokens.findMany({ where: eq(workloadIdentityTokens.runId, runId) }))
        .map((row) => row.jti)
        .sort();
    await pruneExpiredWorkloadIdentityTokens(cutoff + 86_400_000);
    expect(await remaining()).toEqual(
      rows
        .filter((row) => row.expiresAt >= cutoff)
        .map((row) => row.jti)
        .sort(),
    );
    await db.delete(runs).where(eq(runs.id, runId));
    expect(await remaining()).toEqual([]);
  });

  test("does not publish a generated key after its lease expires", async () => {
    // The production database wrapper supports awaited transactions on both
    // drivers; Drizzle's SQLite declaration still describes a sync callback.
    const asyncDb = db as unknown as {
      transaction: (callback: (tx: typeof db) => Promise<unknown>, options?: unknown) => Promise<unknown>;
    };
    const originalTransaction = asyncDb.transaction.bind(db);
    const transaction = spyOn(asyncDb, "transaction").mockImplementation(async (callback, ...options) => {
      await db
        .update(workloadIdentityLeases)
        .set({ leaseExpiresAt: Date.now() - 1 })
        .where(eq(workloadIdentityLeases.id, "workload-identity-signing"));
      return originalTransaction(callback, ...options);
    });
    try {
      const before = await keyStates();
      await rejects(rotateWorkloadIdentityKey(), /Lost workload identity signing-key leadership/);
      expect(await keyStates()).toEqual(before);
    } finally {
      transaction.mockRestore();
    }
  });

  test("issues a module-test token with the documented subject and validity window", async () => {
    const runId = `module-run-${crypto.randomUUID()}`;
    const moduleId = `module-${crypto.randomUUID()}`;
    const versionId = `module-version-${crypto.randomUUID()}`;
    await db
      .insert(registryModules)
      .values({ id: moduleId, orgId: identity.organizationId, namespace: moduleId, name: "network", provider: "aws" });
    await db.insert(registryModuleVersions).values({ id: versionId, moduleId, version: "1.0.0" });
    await db.insert(moduleTestRuns).values({ id: runId, moduleId, versionId, status: "running" });
    expect(await db.query.runs.findFirst({ where: eq(runs.id, runId) })).toBeUndefined();
    const issued = await issueModuleTestIdentityToken({
      organizationId: identity.organizationId,
      organizationName: identity.organizationName,
      moduleName: "network",
      runId,
      audience: "aws.workload.identity",
      ttlSeconds: 600,
    });
    const claims = await verifyWorkloadIdentityToken(issued.token, "aws.workload.identity");
    expect(claims["sub"]).toBe(`organization:${identity.organizationName}:module:network:operation:test_run`);
    expect(claims["terraform_run_phase"]).toBe("plan");
    expect(Number(claims["nbf"])).toBe(Number(claims["iat"]) - 30);
    expect(Number(claims["exp"]) - Number(claims["iat"])).toBe(600);
    expect(claims["jti"]).toBe(issued.jti);

    await revokeWorkloadIdentityTokens(runId);
    await rejects(verifyWorkloadIdentityToken(issued.token, "aws.workload.identity"), /revoked/);
    await db.delete(moduleTestRuns).where(eq(moduleTestRuns.id, runId));
    expect(
      await db.query.workloadIdentityTokens.findFirst({ where: eq(workloadIdentityTokens.jti, issued.jti) }),
    ).toBeUndefined();
  });

  test("assessment identity uses its assessment owner and cascades when that owner is deleted", async () => {
    const assessmentId = `assessment-${crypto.randomUUID()}`;
    await db
      .insert(assessmentResults)
      .values({ id: assessmentId, workspaceId: identity.workspaceId, status: "running" });
    const issued = await issueWorkspaceIdentityToken({
      ...identity,
      runId: assessmentId,
      executionKind: "assessment",
      audience: "aws.workload.identity",
    });
    expect((await verifyWorkloadIdentityToken(issued.token))["jti"]).toBe(issued.jti);
    const record = await db.query.workloadIdentityTokens.findFirst({
      where: eq(workloadIdentityTokens.jti, issued.jti),
    });
    expect(record?.assessmentResultId).toBe(assessmentId);
    expect(record?.executionId).toBe(assessmentId);
    expect(record?.runId).toBeNull();
    expect(record?.moduleTestRunId).toBeNull();
    await db.delete(assessmentResults).where(eq(assessmentResults.id, assessmentId));
    expect(
      await db.query.workloadIdentityTokens.findFirst({ where: eq(workloadIdentityTokens.jti, issued.jti) }),
    ).toBeUndefined();
    await rejects(verifyWorkloadIdentityToken(issued.token), /revoked or expired/);
  });

  test("injects one token for each manual audience", async () => {
    const directory = await mkdtemp(join(tmpdir(), "terrence-oidc-test-"));
    try {
      const runId = await createRun();
      const result = await workspaceIdentityEnvironment(
        {
          ...identity,
          runId,
        },
        [
          { key: "TFC_WORKLOAD_IDENTITY_AUDIENCE", value: "custom.one", category: "env" },
          { key: "TFC_WORKLOAD_IDENTITY_AUDIENCE_SECOND", value: "custom.two", category: "env" },
          { key: "TFC_HCP_PROVIDER_AUTH", value: "true", category: "env" },
          { key: "TFC_HCP_RUN_PROVIDER_RESOURCE_NAME", value: "iam/project/pool/provider", category: "env" },
          { key: "TFC_KUBERNETES_PROVIDER_AUTH", value: "true", category: "env" },
          { key: "TFC_KUBERNETES_WORKLOAD_IDENTITY_AUDIENCE", value: "kubernetes", category: "env" },
        ],
        directory,
      );
      expect(result.tokens).toHaveLength(4);
      const env = result.environment;
      expect(env["TFC_HCP_PROVIDER_AUTH"]).toBe("true");
      expect(env["TFC_HCP_WORKLOAD_IDENTITY_AUDIENCE"]).toBe("iam/project/pool/provider");
      expect(env["TFC_KUBERNETES_PROVIDER_AUTH"]).toBe("true");
      const available = new Set(result.tokens.map((token) => token.jti));
      for (const [name, audience] of [
        ["TFC_WORKLOAD_IDENTITY_TOKEN", "custom.one"],
        ["TFC_WORKLOAD_IDENTITY_TOKEN_SECOND", "custom.two"],
        ["KUBE_TOKEN", "kubernetes"],
      ] as const) {
        const claims = await verifyWorkloadIdentityToken(env[name]!, audience);
        expect(claims["terraform_run_id"]).toBe(runId);
        expect(available.delete(String(claims["jti"]))).toBe(true);
      }
      const hcp = result.tokens.find((token) => available.has(token.jti))!;
      const claims = await verifyWorkloadIdentityToken(hcp.token, "iam/project/pool/provider");
      expect(claims["jti"]).toBe(hcp.jti);
      expect(await Bun.file(env["TFC_KUBERNETES_WORKLOAD_IDENTITY_TOKEN_FILE"]!).text()).toBe(env["KUBE_TOKEN"]!);

      // Pre-upgrade rows rely on runId when there is no explicit executionId.
      await db.update(workloadIdentityTokens).set({ executionId: null }).where(eq(workloadIdentityTokens.runId, runId));
      expect((await verifyWorkloadIdentityToken(hcp.token))["jti"]).toBe(hcp.jti);
      await db.delete(runs).where(eq(runs.id, runId));
      await rejects(verifyWorkloadIdentityToken(hcp.token), /revoked or expired/);
      expect(
        await db.query.workloadIdentityTokens.findFirst({
          where: eq(workloadIdentityTokens.jti, hcp.jti),
        }),
      ).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("publishes standard discovery metadata and retains retired keys for live tokens", async () => {
    const discovery = await workloadIdentityRoutes.handle(
      new Request("http://localhost/.well-known/openid-configuration"),
    );
    const document = (await discovery.json()) as Record<string, unknown>;
    expect(document["id_token_signing_alg_values_supported"]).toEqual(["RS256"]);
    expect(document["subject_types_supported"]).toEqual(["public"]);
    expect(document["response_types_supported"]).toEqual(["id_token"]);

    const runId = await createRun();
    const issued = await issueWorkspaceIdentityToken({
      ...identity,
      runId,
      audience: "aws.workload.identity",
    });
    fixtureKeys.push((await rotateWorkloadIdentityKey()).id);
    await trimWorkloadIdentityKeys();
    const retired = await db.query.workloadIdentityKeys.findFirst({
      where: eq(workloadIdentityKeys.keyId, issued.keyId),
    });
    expect(retired).toMatchObject({ status: "retired", revokedAt: null });
    expect((await verifyWorkloadIdentityToken(issued.token, "aws.workload.identity"))["jti"]).toBe(issued.jti);

    await db
      .update(workloadIdentityTokens)
      .set({ expiresAt: Date.now() - 1 })
      .where(eq(workloadIdentityTokens.jti, issued.jti));
    await trimWorkloadIdentityKeys();
    const expired = await db.query.workloadIdentityKeys.findFirst({
      where: eq(workloadIdentityKeys.keyId, issued.keyId),
    });
    expect(expired).toMatchObject({ status: "revoked", revokedAt: expect.any(Number) });
  });
});
