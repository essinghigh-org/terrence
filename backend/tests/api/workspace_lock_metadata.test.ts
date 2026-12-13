import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { agentJobs, agentPools, agents, organizationMemberships, runs, workspaces } from "../../src/db/schema";
import {
  cleanupSeed,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("workspace lock metadata and force-unlock", () => {
  const seed = seedOrg("lock");
  const other = seedOrg("other-lock");
  const { orgId, suffix, userId: ownerId, token: ownerToken } = seed;
  const wsId = `ws-${suffix}`;
  const path = `/api/v2/workspaces/${wsId}`;
  const act = (token: string, action: string, attributes?: Record<string, unknown>) =>
    request(`${path}/actions/${action}`, {
      method: "POST",
      headers: jsonHeaders(token),
      ...(attributes && { body: JSON.stringify({ data: { attributes } }) }),
    });

  const read = async () =>
    (await expectSuccessResponse(await request(path, { headers: jsonHeaders(ownerToken) }), 200, "workspaces"))
      .attributes;

  beforeAll(async () => {
    await persistSeed(seed);
    await persistSeed(other);
    await db
      .insert(organizationMemberships)
      .values({ id: crypto.randomUUID(), userId: other.userId, orgId, role: "owner" });
    await db.insert(workspaces).values({ id: wsId, name: "lock", orgId, executionMode: "remote" });
  });

  afterAll(async () => {
    await cleanupSeed(seed);
    await cleanupSeed(other);
  });

  it("preserves a user's lock after another owner tries to unlock, until that owner force-unlocks", async () => {
    const before = Date.now();
    const locked = await expectSuccessResponse(
      await act(ownerToken, "lock", { reason: "deploy freeze" }),
      200,
      "workspaces",
    );
    const expected = {
      locked: true,
      "locked-reason": "deploy freeze",
      "locked-by-type": "user",
      "locked-by-id": ownerId,
      "locked-at": locked.attributes["locked-at"],
    };
    expect(locked.attributes).toMatchObject(expected);
    const timestamp = Date.parse(String(expected["locked-at"]));
    expect(timestamp).toBeGreaterThanOrEqual(before);
    expect(timestamp).toBeLessThanOrEqual(Date.now());

    const refused = await act(other.token, "unlock");
    expect(refused.status).toBe(403);
    expect((await refused.json()).errors[0].detail).toContain("Only the lock owner can unlock this workspace");
    expect(await read()).toMatchObject(expected);

    const cleared = {
      locked: false,
      "locked-at": null,
      "locked-reason": null,
      "locked-by-type": null,
      "locked-by-id": null,
    };
    const unlocked = await expectSuccessResponse(await act(other.token, "force-unlock"), 200, "workspaces");
    expect(unlocked.attributes).toMatchObject(cleared);
    expect(await read()).toMatchObject(cleared);
  });

  it("clears the lock timestamp on an owner unlock", async () => {
    await expectSuccessResponse(await act(ownerToken, "lock", { reason: "second freeze" }), 200, "workspaces");
    expect((await read())["locked-at"]).not.toBeNull();
    const unlocked = await expectSuccessResponse(await act(ownerToken, "unlock"), 200, "workspaces");
    expect(unlocked.attributes).toMatchObject({ locked: false, "locked-at": null });
    expect((await read())["locked-at"]).toBeNull();
  });

  async function setRunLock(runId: string, status: string, owner: "agent-run" | "run") {
    await db.insert(runs).values({ id: runId, workspaceId: wsId, status, createdAt: Date.now() });
    await db
      .update(workspaces)
      .set({
        locked: true,
        lockedReason: "Run is applying",
        lockOwnerType: owner,
        lockOwnerId: runId,
      })
      .where(eq(workspaces.id, wsId));
  }

  async function requireForce(runId: string) {
    const refused = await act(other.token, "force-unlock");
    expect(refused.status).toBe(422);
    expect((await refused.json()).errors[0].detail).toContain(runId);
    expect(await read()).toMatchObject({ locked: true, "locked-by-id": runId });
    await expectSuccessResponse(await act(other.token, "force-unlock", { force: true }), 200, "workspaces");
    expect((await read())["locked"]).toBe(false);
  }

  it("requires explicit force while the run is applying", async () => {
    const runId = `run-live-${suffix}`;
    await setRunLock(runId, "applying", "agent-run");
    await requireForce(runId);
  });

  it("allows releasing a stale terminal-run lock without force", async () => {
    await setRunLock(`run-done-${suffix}`, "applied", "run");
    await expectSuccessResponse(await act(other.token, "force-unlock"), 200, "workspaces");
    expect((await read())["locked"]).toBe(false);
  });

  it("requires force after cancellation while the agent is still busy", async () => {
    const runId = `run-held-${suffix}`;
    const now = Date.now();
    await db.insert(agentPools).values({ id: `pool-${suffix}`, orgId, name: `pool-${suffix}` });
    await db.insert(agents).values({
      id: `agent-${suffix}`,
      agentPoolId: `pool-${suffix}`,
      name: `agent-${suffix}`,
      status: "busy",
      lastPingAt: now,
    });
    await setRunLock(runId, "force_canceled", "agent-run");
    await db.insert(agentJobs).values({
      id: `job-${suffix}`,
      runId,
      agentPoolId: `pool-${suffix}`,
      agentId: `agent-${suffix}`,
      phase: "apply",
      status: "canceled",
      createdAt: now,
    });
    await requireForce(runId);
  });
});
