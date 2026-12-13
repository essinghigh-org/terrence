import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db, getQueryCount, resetQueryCount } from "../../src/db";
import {
  agentPools,
  agentJobs,
  configurationVersions,
  dataRetentionPolicies,
  logs,
  runs,
  stateVersions,
  workspaces,
} from "../../src/db/schema";
import { applyDataRetentionGarbageCollection as collect } from "../../src/lib/lifecycle";
import { runLogArchivePath } from "../../src/lib/run-logs";
import {
  cleanupSeed,
  expectCollection,
  expectNoContent,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

const seed = seedOrg("retention");
const workspaceId = "ws-" + seed.suffix;
const workspace = "/api/v2/workspaces/" + workspaceId;
const org = "/api/v2/organizations/" + seed.orgName;
const policy = "/relationships/data-retention-policy";
const headers = jsonHeaders(seed.token);
const day = 86_400_000;
const now = Date.now();
const old = now - 2 * day;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "retention-"));
  await persistSeed(seed);
  await db.insert(workspaces).values({ id: workspaceId, name: "lab", orgId: seed.orgId });
});
afterEach(async () => {
  await cleanupSeed(seed);
  await rm(dir, { recursive: true, force: true });
});

const get = (path: string) => request(path, { headers });
const post = (path: string, data?: object) =>
  request(path, { method: "POST", headers, body: JSON.stringify({ data }) });
const config = (id: string) => "/api/v2/configuration-versions/" + id;
const restore = "/actions/restore_backing_data";
const remove = "/actions/permanently_delete_backing_data";
const hide = "/actions/soft_delete_backing_data";

test("inherited retention preserves an in-flight snapshot through unlock and allows recovery until the grace period ends", async () => {
  const current = async () =>
    expectSuccessResponse(await get(workspace + "/current-state-version"), 200, "state-versions");
  const upload = async (serial: number, intermediate: boolean) => {
    const raw = JSON.stringify({ version: 4, serial, lineage: "lab", resources: [] });
    const response = await post(workspace + "/state-versions", {
      type: "state-versions",
      attributes: {
        serial,
        intermediate,
        state: Buffer.from(raw).toString("base64"),
        md5: createHash("md5").update(raw).digest("base64"),
      },
    });
    return expectSuccessResponse(response, 201, "state-versions");
  };
  expect((await post(workspace + "/actions/lock")).status).toBe(200);
  const previous = await upload(1, false);
  const next = await upload(2, true);
  expect(next.attributes["intermediate"]).toBe(true);
  await db.update(stateVersions).set({ createdAt: old }).where(eq(stateVersions.workspaceId, workspaceId));
  const type = "data-retention-policy-delete-olders";
  const save = await post(org + policy, { type, attributes: { "delete-older-than-n-days": 1 } });
  expect(save.status).toBe(201);
  const saved = (await save.json()).data;
  expect((await (await get(org)).json()).data.relationships["data-retention-policy"].data).toEqual({
    id: saved.id,
    type,
  });
  expect(saved.meta.gc[workspaceId]).toMatchObject({ softDeleted: 0, policySource: "organization" });
  expect((await current()).id).toBe(previous.id);
  expect((await post(workspace + "/actions/unlock")).status).toBe(200);
  expect(await current()).toMatchObject({ id: next.id, attributes: { serial: 2, intermediate: false } });
  const pass = await post(workspace + "/actions/gc");
  expect(pass.status).toBe(200);
  expect((await pass.json()).data).toMatchObject({ count: 2, softDeleted: 1, permanentlyDeleted: 0 });
  const versions = expectCollection(await (await get(workspace + "/state-versions")).json(), "state-versions");
  expect(versions.find((x) => x.id === previous.id)?.attributes).toMatchObject({
    status: "backing_data_soft_deleted",
    md5: null,
    size: null,
  });
  const path = "/api/v2/state-versions/" + previous.id;
  expect((await post(path + restore)).status).toBe(200);
  expect((await expectSuccessResponse(await get(path), 200, "state-versions")).attributes["status"]).toBe("finalized");
  expect(await collect(workspaceId, { now })).toMatchObject({ softDeleted: 1, permanentlyDeleted: 0 });
  await expectNoContent(await request(org + policy, { method: "DELETE", headers }));
  const sweep = (time: number) => collect(workspaceId, { now: time, gracePeriodMs: day });
  expect(await sweep(now + day - 1)).toMatchObject({ reason: "no-policy", permanentlyDeleted: 0 });
  expect(await sweep(now + day)).toMatchObject({ reason: "cleanup", permanentlyDeleted: 1 });
  expect((await get(path)).status).toBe(404);
  expect((await current()).id).toBe(next.id);
});

async function configuration(label: string, createdAt: number) {
  const id = "cv-" + label + "-" + seed.suffix;
  const archivePath = join(dir, label + ".tar.gz");
  await writeFile(archivePath, label);
  await db.insert(configurationVersions).values({ id, workspaceId, archivePath, createdAt, status: "uploaded" });
  return { id, archivePath };
}

test("archiving the newest upload leaves the last usable one and the configuration of a pending approval intact", async () => {
  const stale = await configuration("unused", old - 3);
  const active = await configuration("active", old - 2);
  const fallback = await configuration("fallback", old - 1);
  const latest = await configuration("archived", old);
  await db.insert(runs).values({
    id: "run-" + seed.suffix,
    workspaceId,
    status: "planned",
    configurationVersionId: active.id,
    createdAt: old,
  });
  expect((await post(config(latest.id) + "/actions/archive")).status).toBe(202);
  const save = await post(workspace + policy, {
    type: "data-retention-policy-delete-olders",
    attributes: { "delete-older-than-n-days": 1 },
  });
  expect(save.status).toBe(201);
  expect((await save.json()).data.meta.gc.configurationVersions.softDeleted).toBe(1);
  for (const cv of [active, fallback]) {
    expect((await post(config(cv.id) + hide)).status).toBe(400);
    expect(await (await get(config(cv.id) + "/download")).text()).toBe(cv === active ? "active" : "fallback");
  }
  expect((await get(config(stale.id) + "/download")).status).toBe(404);
  expect((await post(config(stale.id) + restore)).status).toBe(200);
  expect((await post(config(stale.id) + hide)).status).toBe(200);
  expect((await post(config(stale.id) + remove)).status).toBe(200);
  expect((await post(config(stale.id) + restore)).status).toBe(400);
  expect(await Bun.file(stale.archivePath).exists()).toBe(false);
  await expectNoContent(await request(org, { method: "DELETE", headers }));
  for (const cv of [active, fallback]) expect(await Bun.file(cv.archivePath).exists()).toBe(false);
});

test("overlapping cleanups archive a completed run once without disturbing live logs", async () => {
  const done = "run-done-" + seed.suffix;
  const draining = "agent-" + seed.suffix;
  const stopping = "worker-" + seed.suffix;
  const live = "run-live-" + seed.suffix;
  const archive = await configuration("old", old);
  const current = await configuration("current", now);
  await db.insert(dataRetentionPolicies).values({ id: "policy-" + seed.suffix, workspaceId, deleteOlderThanNDays: 1 });
  await db.insert(runs).values([
    { id: done, workspaceId, status: "applied", logToken: "old-link", createdAt: old },
    { id: live, workspaceId, status: "planning", createdAt: old },
    { id: draining, workspaceId, status: "canceled", createdAt: old },
    { id: stopping, workspaceId, status: "force_canceled", executionLeaseExpiresAt: now + 2 * day, createdAt: old },
    ...Array.from({ length: 64 }, (_, i) => ({
      id: "cancel-" + i + "-" + seed.suffix,
      workspaceId,
      status: "discarded",
      createdAt: old,
    })),
  ]);
  const agentPoolId = "pool-" + seed.suffix;
  await db.insert(agentPools).values({ id: agentPoolId, orgId: seed.orgId, name: "runner" });
  await db.insert(agentJobs).values({
    id: "job-" + seed.suffix,
    runId: draining,
    agentPoolId,
    status: "claimed",
    claimedAt: now,
    phase: "apply",
  });
  await db.insert(logs).values([
    { id: "log-old-" + seed.suffix, runId: done, phase: "apply", outputText: "complete", createdAt: old },
    { id: "log-live-" + seed.suffix, runId: live, phase: "plan", outputText: "in progress", createdAt: old },
  ]);
  const previous = process.env["TERRENCE_QUERY_COUNT"];
  process.env["TERRENCE_QUERY_COUNT"] = "1";
  try {
    resetQueryCount();
    const passes = await Promise.all([collect(workspaceId, { now }), collect(workspaceId, { now })]);
    // Two cleanups should not require one more query per log-free run.
    expect(getQueryCount()).toBeGreaterThan(0);
    expect(getQueryCount()).toBeLessThan(64);
    for (const key of ["logsDeleted", "logsArchived"])
      expect(passes.map((result) => result[key]).sort()).toEqual([0, 1]);
  } finally {
    if (previous === undefined) delete process.env["TERRENCE_QUERY_COUNT"];
    else process.env["TERRENCE_QUERY_COUNT"] = previous;
  }
  const log = async (id: string, phase: string) => (await get("/api/v2/runs/" + id + "/" + phase + "/log")).text();
  expect(await log(done, "apply")).toBe("complete");
  expect(await log(live, "plan")).toBe("in progress");
  expect(await db.query.runs.findFirst({ where: eq(runs.id, done) })).toMatchObject({
    logToken: null,
    softDeletedAt: now,
  });
  expect(await db.query.logs.findFirst({ where: eq(logs.runId, done) })).toBeUndefined();
  expect(await Bun.file(archive.archivePath).exists()).toBe(true);
  expect(await collect(workspaceId, { now: now + day, gracePeriodMs: day })).toMatchObject({
    configurationVersions: { softDeleted: 0, permanentlyDeleted: 1, archivesDeleted: 1 },
    runs: { softDeleted: 0, permanentlyDeleted: 65, archivesDeleted: 1 },
  });
  for (const id of [stopping, draining])
    expect((await db.query.runs.findFirst({ where: eq(runs.id, id) }))?.softDeletedAt).toBeNull();
  expect(await Bun.file(archive.archivePath).exists()).toBe(false);
  expect(await Bun.file(current.archivePath).exists()).toBe(true);
  expect(await Bun.file(runLogArchivePath(done)).exists()).toBe(false);
  expect(await db.query.runs.findFirst({ where: eq(runs.id, done) })).toBeUndefined();
  expect(await log(live, "plan")).toBe("in progress");
  await db.update(agentJobs).set({ status: "completed" }).where(eq(agentJobs.runId, draining));
  expect(await collect(workspaceId, { now: now + 2 * day, gracePeriodMs: day })).toMatchObject({
    runs: { softDeleted: 2, permanentlyDeleted: 0 },
  });
});

test("a failed archive removal cannot make a deleted configuration restorable and the next sweep retries it", async () => {
  const first = await configuration("first", old - 2);
  const blocked = await configuration("blocked", old - 1);
  await configuration("current", now);
  await db
    .update(configurationVersions)
    .set({ status: "backing_data_soft_deleted", softDeletedAt: old })
    .where(eq(configurationVersions.id, first.id));
  expect((await post(config(blocked.id) + hide)).status).toBe(200);
  // Force a real unlink failure on both root and non-root test runners.
  await rm(blocked.archivePath);
  await mkdir(blocked.archivePath);
  const sweep = () => collect(workspaceId, { now: now + 2 * day, gracePeriodMs: day });
  const failure: unknown = await sweep().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  await rm(blocked.archivePath, { recursive: true });
  await writeFile(blocked.archivePath, "blocked");
  for (const cv of [first, blocked]) {
    expect((await get(config(cv.id) + "/download")).status).toBe(404);
    expect((await post(config(cv.id) + restore)).status).toBe(400);
  }
  expect(await sweep()).toMatchObject({ reason: "cleanup", configurationVersions: { permanentlyDeleted: 0 } });
  for (const cv of [first, blocked]) expect(await Bun.file(cv.archivePath).exists()).toBe(false);
  expect(await sweep()).toMatchObject({ reason: "no-policy" });
});
