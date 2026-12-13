// Run credentials can install local or explicitly shared modules and providers.
// They never grant registry management or an account identity.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../src/db";
import {
  apiIdempotencyKeys,
  configurationVersions,
  organizations,
  registryModules,
  registryModuleVersions,
  runs,
  runTokens,
  stateVersions,
  workspaces,
} from "../../src/db/schema";
import { mintRunToken, revokeRunTokens, revokeRunTokenValue, writeRunCliConfig } from "../../src/lib/run-token";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { jsonHeaders, persistExecutionSeed, request } from "./compat_contract_helpers";
import { validTarGzip } from "./test-archives";

const local = `local-${crypto.randomUUID()}`;
const foreign = `foreign-${crypto.randomUUID()}`;
const directory = join(process.env["STORAGE_DIR"]!, local);
const day = 24 * 60 * 60 * 1000;
const get = (url: string, token: string) => request(url, { headers: jsonHeaders(token) });
const versions = (orgId: string) => `/api/registry/v1/modules/${orgId}/network/aws/versions`;
const history = (ws: string) => `/api/v2/workspaces/${ws}/state-versions`;
const state = (workspaceId: string, serial: number) =>
  JSON.stringify({
    version: 4,
    terraform_version: "1.7.0",
    serial,
    lineage: workspaceId,
    resources: [],
    outputs: { owner: { type: "string", value: workspaceId } },
  });

function workspace(orgId: string) {
  const workspaceId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const stateId = crypto.randomUUID();
  return {
    orgId,
    workspaceId,
    runId,
    stateId,
    outputs: `/api/v2/state-versions/${stateId}/state-version-outputs`,
    mint: (ttl?: number) => mintRunToken(runId, workspaceId, orgId, ttl),
  };
}

const own = workspace(local);
const sibling = workspace(local);
const unrelated = workspace(foreign);

async function startRun(workspaceId: string, status = "applying") {
  const id = crypto.randomUUID();
  const configurationVersionId = crypto.randomUUID();
  await db.insert(configurationVersions).values({ id: configurationVersionId, workspaceId, status: "uploaded" });
  await db.insert(runs).values({ id, workspaceId, configurationVersionId, status, createdAt: Date.now() });
  return { id, mint: (ttl?: number) => mintRunToken(id, workspaceId, local, ttl) };
}

beforeAll(async () => {
  const archivePath = join(directory, "network.tar.gz");
  await Bun.write(archivePath, validTarGzip('output "version" { value = "1.0.0" }'));
  for (const id of [local, foreign]) {
    await db.insert(organizations).values({ id, name: id });
    await db.insert(registryModules).values({ id, orgId: id, namespace: id, name: "network", provider: "aws" });
    await db.insert(registryModuleVersions).values({ id, moduleId: id, version: "1.0.0", status: "ok", archivePath });
  }
  for (const { orgId, workspaceId, runId, stateId } of [own, sibling, unrelated]) {
    await persistExecutionSeed({
      orgId,
      workspaceId,
      workspaceName: workspaceId,
      runId,
      stateId,
      status: "applied",
      serial: 1,
      statePayload: state(workspaceId, 1),
    });
  }
});

afterAll(async () => {
  await db.delete(organizations).where(inArray(organizations.id, [local, foreign]));
  await rm(directory, { recursive: true, force: true });
});

test("stores only the keyed hash and delivers the credential in a private CLI configuration", async () => {
  const token = await own.mint();
  expect(token).toStartWith("trun_");
  const digest = hashAuthenticationToken(token);
  const rows = await db.query.runTokens.findMany({ where: inArray(runTokens.tokenHash, [token, digest]) });
  expect(rows).toMatchObject([
    {
      tokenHash: digest,
      runId: own.runId,
      workspaceId: own.workspaceId,
      organizationId: local,
      revokedAt: null,
    },
  ]);
  const row = rows[0];
  if (!row) throw new Error("Missing run token");
  expect(row.expiresAt - row.createdAt).toBe(day);
  const path = await writeRunCliConfig(directory, "lab.example.test:8443", token);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  const config = await Bun.file(path).text();
  expect(config).toContain('credentials "lab.example.test:8443" {');
  expect(config).toContain(`token = "${token}"`);
});

// Regression: fa95d43
test("honors assessment lifetimes up to the run limit", async () => {
  for (const ttl of [1, 10 * 60_000, day - 1, day]) {
    const token = await own.mint(ttl);
    const row = await db.query.runTokens.findFirst({ where: eq(runTokens.tokenHash, hashAuthenticationToken(token)) });
    if (!row) throw new Error("Missing assessment token");
    expect(row.expiresAt - row.createdAt).toBe(ttl);
  }
  for (const invalid of [0, -1, 1.5, Number.NaN, Infinity, day + 1]) {
    expect(await own.mint(invalid).catch((error: unknown) => error)).toBeInstanceOf(RangeError);
  }
});

// Regression: fa95d43
test.each(["applying", "applied"])(
  "revoking one registry credential leaves a concurrent credential usable while %s",
  async (status) => {
    const run = await startRun(own.workspaceId, status);
    const first = await run.mint(10 * 60_000);
    const second = await run.mint();
    const response = await get(versions(local), first);
    expect(response.status).toBe(200);
    expect((await response.json()).modules).toEqual([{ versions: [{ version: "1.0.0" }] }]);
    await revokeRunTokenValue(first);
    expect((await get(versions(local), first)).status).toBe(404);
    expect((await get(versions(local), second)).status).toBe(200);
  },
);

test("keeps private registries separate and denies account and organization APIs", async () => {
  const token = await own.mint();
  expect((await get(versions(foreign), await unrelated.mint())).status).toBe(200);
  expect((await get(versions(foreign), token)).status).toBe(404);
  expect((await get(`/api/v2/organizations/${local}/registry-modules`, token)).status).toBe(404);
  expect((await get("/api/v2/account/details", token)).status).toBe(404);
  expect((await get("/api/v2/organizations", token)).status).toBe(401);
});

test("scopes history and outputs to the issuing workspace even within the same organization", async () => {
  const token = await own.mint();
  for (const target of [own, sibling, unrelated]) {
    const control = target === own ? token : await target.mint();
    const list = await get(history(target.workspaceId), control);
    expect(list.status).toBe(200);
    expect((await list.json()).data).toMatchObject([{ id: target.stateId }]);
    const output = await get(target.outputs, control);
    expect(output.status).toBe(200);
    expect((await output.json()).data).toMatchObject([{ attributes: { name: "owner", value: target.workspaceId } }]);
    if (target === own) continue;
    expect((await get(history(target.workspaceId), token)).status).toBe(404);
    expect((await get(target.outputs, token)).status).toBe(404);
  }
});

test("expiry and run-wide revocation stop previously authorized reads without affecting other runs", async () => {
  const run = await startRun(own.workspaceId);
  const expired = await run.mint();
  const live = await run.mint();
  const assessment = await run.mint(600_000);
  const control = await own.mint();
  const read = async (token: string) => (await get(own.outputs, token)).status;
  expect(await read(expired)).toBe(200);
  await db
    .update(runTokens)
    .set({ expiresAt: Date.now() - 1 })
    .where(eq(runTokens.tokenHash, hashAuthenticationToken(expired)));
  expect(await read(expired)).toBe(401);
  expect(await read(live)).toBe(200);
  expect(await read(assessment)).toBe(200);
  await revokeRunTokens(run.id);
  expect(await read(live)).toBe(401);
  expect(await read(assessment)).toBe(401);
  expect(await read(control)).toBe(200);
  expect(await read(`trun_${crypto.randomUUID()}`)).toBe(401);
});

test.each(["inline", "raw"])("attributes %s state uploads and retries to one apply", async (mode) => {
  const ws = crypto.randomUUID();
  const key = crypto.randomUUID();
  await db.insert(workspaces).values({ id: ws, orgId: local, name: ws });
  const raw = state(ws, 1);
  const attributes = {
    serial: 1,
    state: Buffer.from(raw).toString("base64"),
    md5: createHash("md5").update(raw).digest("hex"),
  };
  const upload = (token: string, runId?: string) =>
    request(history(ws) + (mode === "raw" ? "/upload" : ""), {
      method: "POST",
      headers: { ...jsonHeaders(token), "Idempotency-Key": key },
      body:
        mode === "raw"
          ? raw
          : JSON.stringify({
              data: {
                type: "state-versions",
                attributes,
                relationships: runId === undefined ? undefined : { run: { data: { id: runId, type: "runs" } } },
              },
            }),
    });
  const first = await startRun(ws);
  try {
    const created = await upload(await first.mint());
    expect(created.status).toBe(201);
    const { data } = await created.json();
    // A worker can reconnect with a fresh credential for the same apply.
    const retried = await upload(await first.mint());
    expect(retried.status).toBe(201);
    expect((await retried.json()).data.id).toBe(data.id);
    await db.update(runs).set({ status: "applied" }).where(eq(runs.id, first.id));
    await revokeRunTokens(first.id);
    const next = await startRun(ws);
    const token = await next.mint();
    if (mode === "inline") {
      const mismatch = await upload(token, first.id);
      expect(mismatch.status).toBe(422);
      expect((await mismatch.json()).errors[0].detail).toBe("run must match the run-scoped credential");
    }
    const replay = await upload(token);
    expect(replay.status).toBe(409);
    expect((await replay.json()).errors[0].detail).toContain("Idempotency-Key");
    const versions = await db.query.stateVersions.findMany({ where: eq(stateVersions.workspaceId, ws) });
    expect(versions).toMatchObject([{ id: data.id, runId: first.id, serial: 1 }]);
  } finally {
    await db.delete(apiIdempotencyKeys).where(eq(apiIdempotencyKeys.key, key));
  }
});
