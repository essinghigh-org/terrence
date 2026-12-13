// Ephemeral per-run tokens (the reference format run-token model).
//
// A run token is minted per run, delivered to the terraform process via a
// private CLI config file (TF_CLI_CONFIG_FILE), and grants ONLY:
//   - registry module reads for the run's own organization
//   - state read/write for the run's own workspace
// It is revoked on terminal state and expires after 24h regardless.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desc, eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import {
  apiTokens,
  configurationVersions,
  organizations,
  runs,
  runTokens,
  stateVersions,
  users,
  workspaces,
} from "../../src/db/schema";
import {
  hashRunToken,
  mintRunToken,
  RUN_TOKEN_TTL_MS,
  revokeRunTokenValue,
  revokeRunTokens,
  writeRunCliConfig,
} from "../../src/lib/run-token";
import { makeRegistryModuleArchive } from "../registry-module-helpers";

let suffix = "";
let adminToken = "";
let adminUserId = "";

let orgA = "";
let orgB = "";
let wsA = "";
let wsB = "";
let runA = "";
let stateVersionId = "";
let moduleFixtureDirectory = "";
let moduleArchivePath = "";

function request(path: string, method = "GET", token?: string, body?: unknown): Request {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers["Authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/vnd.api+json";
  return new Request(`http://terrence.test${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function seedRegistryModule(orgName: string, name: string): Promise<string> {
  const res = await app.handle(
    request(`/api/v2/organizations/${orgName}/registry-modules`, "POST", adminToken, {
      data: { attributes: { name, provider: "aws", namespace: orgName } },
    }),
  );
  expect(res.status).toBe(201);
  const id = (await res.json()).data.id as string;
  await db.insert(await import("../../src/db/schema").then((m) => m.registryModuleVersions)).values({
    id: `modver-${crypto.randomUUID()}`,
    moduleId: id,
    version: "1.0.0",
    status: "ok",
    archivePath: moduleArchivePath,
    createdAt: Date.now(),
  });
  return id;
}

beforeAll(async () => {
  moduleFixtureDirectory = await mkdtemp(join(tmpdir(), "terrence-run-token-module-"));
  moduleArchivePath = join(moduleFixtureDirectory, "module.tar.gz");
  await makeRegistryModuleArchive(moduleArchivePath);
  suffix = crypto.randomUUID().slice(0, 8);
  adminUserId = `rt-admin-${suffix}`;
  adminToken = `rt-admin-tok-${suffix}`;
  await db.insert(users).values({ id: adminUserId, username: adminUserId, passwordHash: "unused", isSiteAdmin: true });
  await db.insert(apiTokens).values({
    id: crypto.randomUUID(),
    token: createHash("sha256").update(adminToken).digest("hex"),
    userId: adminUserId,
    createdAt: Date.now(),
  });

  orgA = `org-a-${suffix}`;
  orgB = `org-b-${suffix}`;
  for (const orgId of [orgA, orgB]) {
    await db.insert(organizations).values({ id: orgId, name: orgId });
  }
  await db.insert(workspaces).values([
    { id: `ws-a-${suffix}`, name: `ws-a-${suffix}`, orgId: orgA },
    { id: `ws-b-${suffix}`, name: `ws-b-${suffix}`, orgId: orgB },
  ]);
  // Issue #574 rejects CV-less run creation; the run-token flow needs a
  // creatable run on ws-a.
  await db.insert(configurationVersions).values({
    id: `cv-a-${suffix}`,
    workspaceId: `ws-a-${suffix}`,
    status: "uploaded",
    archivePath: `test-only/cv-a-${suffix}.tar.gz`,
  });
  wsA = `ws-a-${suffix}`;
  wsB = `ws-b-${suffix}`;

  const runRes = await app.handle(
    request(`/api/v2/workspaces/${wsA}/runs`, "POST", adminToken, {
      data: { type: "runs", attributes: { message: "run token test" } },
    }),
  );
  expect(runRes.status).toBe(201);
  runA = (await runRes.json()).data.id as string;
  await db.update(runs).set({ status: "applying" }).where(eq(runs.id, runA));

  await seedRegistryModule(orgA, `vpc-${suffix}`);
  await seedRegistryModule(orgB, `vpc-${suffix}`);

  stateVersionId = `sv-${suffix}`;
  await db.insert(stateVersions).values({
    id: stateVersionId,
    workspaceId: wsA,
    serial: 1,
    statePayload: JSON.stringify({
      version: 4,
      serial: 1,
      terraform_version: "1.0.0",
      lineage: `run-token-lineage-${suffix}`,
      resources: [],
    }),
    status: "finalized",
    createdAt: Date.now(),
  });
});

afterAll(async () => {
  await db.delete(runTokens).where(eq(runTokens.runId, runA));
  await db.delete(stateVersions).where(eq(stateVersions.id, stateVersionId));
  await db.delete(runs).where(eq(runs.id, runA));
  await db.delete(configurationVersions).where(eq(configurationVersions.workspaceId, wsA));
  await db.delete(workspaces).where(eq(workspaces.id, wsA));
  await db.delete(workspaces).where(eq(workspaces.id, wsB));
  await db.delete(organizations).where(eq(organizations.id, orgA));
  await db.delete(organizations).where(eq(organizations.id, orgB));
  await db.delete(apiTokens).where(eq(apiTokens.userId, adminUserId));
  await db.delete(users).where(eq(users.id, adminUserId));
  await rm(moduleFixtureDirectory, { recursive: true, force: true });
});

describe("run token minting and storage", () => {
  test("mints trun_-prefixed tokens and stores only the hash", async () => {
    const token = await mintRunToken(runA, wsA, orgA);
    expect(token.startsWith("trun_")).toBe(true);
    const row = await db.query.runTokens.findFirst({ where: eq(runTokens.tokenHash, hashRunToken(token)) });
    expect(row).toBeDefined();
    expect(row?.runId).toBe(runA);
    expect(row?.workspaceId).toBe(wsA);
    expect(row?.organizationId).toBe(orgA);
    expect(row?.revokedAt).toBeNull();
    const rt = row!;
    // Plaintext must not be stored.
    const plaintextRows = await db.query.runTokens.findFirst({ where: eq(runTokens.tokenHash, token) });
    expect(plaintextRows).toBeUndefined();
    // 24h expiry.
    expect(rt.expiresAt! - rt.createdAt!).toBe(24 * 60 * 60 * 1000);
    await db.delete(runTokens).where(eq(runTokens.tokenHash, hashRunToken(token)));
  });

  // Regression: fa95d43
  test("assessment credentials preserve each accepted lifetime up to the run limit", async () => {
    for (const ttl of [1, 10 * 60_000, RUN_TOKEN_TTL_MS - 1, RUN_TOKEN_TTL_MS]) {
      const token = await mintRunToken(runA, wsA, orgA, ttl);
      try {
        const record = await db.query.runTokens.findFirst({ where: eq(runTokens.tokenHash, hashRunToken(token)) });
        if (record?.expiresAt == null || record.createdAt == null) throw new Error("Expected token expiry metadata");
        expect(record.expiresAt - record.createdAt).toBe(ttl);
        expect(record.expiresAt - Date.now()).toBeLessThanOrEqual(ttl);
      } finally {
        await db.delete(runTokens).where(eq(runTokens.tokenHash, hashRunToken(token)));
      }
    }
    for (const invalid of [0, -1, 1.5, Number.NaN, Infinity, RUN_TOKEN_TTL_MS + 1]) {
      const rejection = await mintRunToken(runA, wsA, orgA, invalid).then(
        (): null => null,
        (error: unknown): unknown => error,
      );
      expect(rejection).toBeInstanceOf(RangeError);
    }
  });

  // Regression: fa95d43
  test.each(["applying", "applied"])("isolates registry assessment credentials while %s", async (status) => {
    const first = await mintRunToken(runA, wsA, orgA, 10 * 60_000);
    const second = await mintRunToken(runA, wsA, orgA);
    try {
      await db.update(runs).set({ status }).where(eq(runs.id, runA));
      const versions = `/api/registry/v1/modules/${orgA}/vpc-${suffix}/aws/versions`;
      expect((await app.handle(request(versions, "GET", first))).status).toBe(200);
      await revokeRunTokenValue(first);
      const firstRow = await db.query.runTokens.findFirst({ where: eq(runTokens.tokenHash, hashRunToken(first)) });
      const secondRow = await db.query.runTokens.findFirst({ where: eq(runTokens.tokenHash, hashRunToken(second)) });
      expect(firstRow?.revokedAt).not.toBeNull();
      expect(secondRow?.revokedAt).toBeNull();
      expect((await app.handle(request(versions, "GET", first))).status).toBeGreaterThanOrEqual(400);
      expect((await app.handle(request(versions, "GET", second))).status).toBe(200);
    } finally {
      await db.update(runs).set({ status: "applying" }).where(eq(runs.id, runA));
      await db.delete(runTokens).where(eq(runTokens.tokenHash, hashRunToken(first)));
      await db.delete(runTokens).where(eq(runTokens.tokenHash, hashRunToken(second)));
    }
  });

  test("writes a 0600 CLI config scoped to the hostname", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rt-tfrc-"));
    try {
      const token = `trun_${randomBytes(8).toString("base64url")}`;
      const path = await writeRunCliConfig(dir, "terraform.example.com", token);
      const handle = await open(path, "r");
      try {
        const mode = (await handle.stat()).mode & 0o777;
        expect(mode).toBe(0o600);
        const content = await handle.readFile("utf8");
        expect(content).toContain(`credentials "terraform.example.com"`);
        expect(content).toContain(token);
      } finally {
        await handle.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("run token authorization", () => {
  test("reads registry modules from its own organization", async () => {
    const token = await mintRunToken(runA, wsA, orgA);
    const res = await app.handle(request(`/api/registry/v1/modules/${orgA}/vpc-${suffix}/aws/versions`, "GET", token));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { modules: { versions: { version: string }[] }[] };
    expect(body.modules[0]?.versions[0]?.version).toBe("1.0.0");
    await db.delete(runTokens).where(eq(runTokens.tokenHash, hashRunToken(token)));
  });

  test("cannot read registry modules from another organization", async () => {
    const token = await mintRunToken(runA, wsA, orgA);
    const res = await app.handle(request(`/api/registry/v1/modules/${orgB}/vpc-${suffix}/aws/versions`, "GET", token));
    expect(res.status).toBe(404);
    await db.delete(runTokens).where(eq(runTokens.tokenHash, hashRunToken(token)));
  });

  test("cannot call user-facing API endpoints", async () => {
    const token = await mintRunToken(runA, wsA, orgA);
    const res = await app.handle(request("/api/v2/account/details", "GET", token));
    expect(res.status).toBeGreaterThanOrEqual(400);
    const orgsRes = await app.handle(request("/api/v2/organizations", "GET", token));
    expect(orgsRes.status).toBeGreaterThanOrEqual(400);
    await db.delete(runTokens).where(eq(runTokens.tokenHash, hashRunToken(token)));
  });

  test("reads state for its own workspace only", async () => {
    const token = await mintRunToken(runA, wsA, orgA);
    const own = await app.handle(request(`/api/v2/workspaces/${wsA}/state-versions`, "GET", token));
    expect(own.status).toBe(200);
    const other = await app.handle(request(`/api/v2/workspaces/${wsB}/state-versions`, "GET", token));
    expect(other.status).toBe(404);
    await db.delete(runTokens).where(eq(runTokens.tokenHash, hashRunToken(token)));
  });

  test("writes state for its own workspace", async () => {
    const token = await mintRunToken(runA, wsA, orgA);
    const res = await app.handle(
      request(`/api/v2/workspaces/${wsA}/state-versions`, "POST", token, {
        data: {
          type: "state-versions",
          attributes: {
            serial: 2,
            state: JSON.stringify({
              version: 4,
              serial: 2,
              terraform_version: "1.0.0",
              lineage: `run-token-lineage-${suffix}`,
              resources: [],
            }),
            md5: createHash("md5")
              .update(
                JSON.stringify({
                  version: 4,
                  serial: 2,
                  terraform_version: "1.0.0",
                  lineage: `run-token-lineage-${suffix}`,
                  resources: [],
                }),
              )
              .digest("base64"),
          },
        },
      }),
    );
    expect(res.status).toBe(201);
    await db.delete(runTokens).where(eq(runTokens.tokenHash, hashRunToken(token)));
  });

  test("persists run linkage for raw state uploads", async () => {
    const token = await mintRunToken(runA, wsA, orgA);
    const latest = await db.query.stateVersions.findFirst({
      where: eq(stateVersions.workspaceId, wsA),
      orderBy: [desc(stateVersions.serial)],
      columns: { serial: true },
    });
    const serial = (latest?.serial ?? 0) + 1;
    const state = JSON.stringify({
      version: 4,
      serial,
      terraform_version: "1.0.0",
      lineage: `run-token-lineage-${suffix}`,
      resources: [],
    });
    const res = await app.handle(
      new Request(`http://terrence.test/api/v2/workspaces/${wsA}/state-versions/upload`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/vnd.api+json",
        },
        body: state,
      }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: { id: string } };
    const stored = await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, body.data.id) });
    expect(stored?.runId).toBe(runA);
    await db.delete(stateVersions).where(eq(stateVersions.id, body.data.id));
    await db.delete(runTokens).where(eq(runTokens.tokenHash, hashRunToken(token)));
  });

  test("cannot attribute a state version to a different run in the same workspace", async () => {
    const token = await mintRunToken(runA, wsA, orgA);
    const res = await app.handle(
      request(`/api/v2/workspaces/${wsA}/state-versions`, "POST", token, {
        data: {
          type: "state-versions",
          attributes: { serial: 2 },
          relationships: { run: { data: { id: `run-other-${suffix}`, type: "runs" } } },
        },
      }),
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { errors: { detail?: string }[] };
    expect(body.errors[0]?.detail).toBe("run must match the run-scoped credential");
    await db.delete(runTokens).where(eq(runTokens.tokenHash, hashRunToken(token)));
  });

  test("rejects revoked tokens", async () => {
    const token = await mintRunToken(runA, wsA, orgA);
    await revokeRunTokens(runA);
    const res = await app.handle(request("/api/v2/account/details", "GET", token));
    expect(res.status).toBe(401);
  });

  test("rejects expired tokens", async () => {
    const token = await mintRunToken(runA, wsA, orgA);
    await db
      .update(runTokens)
      .set({ expiresAt: Date.now() - 1000 })
      .where(eq(runTokens.runId, runA));
    const res = await app.handle(request("/api/v2/account/details", "GET", token));
    expect(res.status).toBe(401);
    await db.delete(runTokens).where(eq(runTokens.runId, runA));
  });

  test("rejects unknown tokens with a revoked-like error", async () => {
    const res = await app.handle(
      request("/api/v2/account/details", "GET", `trun_${randomBytes(16).toString("base64url")}`),
    );
    expect(res.status).toBe(401);
  });
});
