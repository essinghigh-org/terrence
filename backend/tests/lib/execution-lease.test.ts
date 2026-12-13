import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as fc from "fast-check";
import { db } from "../../src/db";
import { isPostgres } from "../../src/db/driver";
import { organizations, runs, stateVersions, workspaces } from "../../src/db/schema";
import {
  RunExecutionLeaseUnavailableError,
  StaleRunExecutionLeaseError,
  assertRunExecutionFenceTx,
  claimRunExecutionLease,
  clearExpiredRunExecutionLease,
  releaseRunExecutionLease,
  renewRunExecutionLease,
  withRunExecutionLease,
} from "../../src/lib/execution-lease";
import { beginLocalNodeDrain, cancelLocalNodeDrain } from "../../src/lib/node-drain";
import { insertStateVersionWithSerialRetry } from "../../src/lib/state-serial";

const suffix = crypto.randomUUID();
const orgId = `execution-lease-org-${suffix}`;
const workspaceId = `execution-lease-ws-${suffix}`;
const runA = `execution-lease-run-a-${suffix}`;
const runB = `execution-lease-run-b-${suffix}`;
const identityA = { nodeId: "node-a", instanceId: "instance-a" };
const identityB = { nodeId: "node-b", instanceId: "instance-b" };
const postgresTest = isPostgres ? test : test.skip;

beforeEach(async (): Promise<void> => {
  await db.insert(organizations).values({ id: orgId, name: orgId });
  await db.insert(workspaces).values({ id: workspaceId, orgId, name: workspaceId });
  await db.insert(runs).values([
    { id: runA, workspaceId, status: "planning", createdAt: Date.now() },
    { id: runB, workspaceId, status: "planning", createdAt: Date.now() + 1 },
  ]);
});

afterEach(async (): Promise<void> => {
  await db.delete(stateVersions).where(eq(stateVersions.workspaceId, workspaceId));
  await db.delete(runs).where(eq(runs.workspaceId, workspaceId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(organizations).where(eq(organizations.id, orgId));
});

describe("execution during a rolling upgrade", () => {
  const originalHa = process.env["TERRENCE_HA_ENABLED"];
  const originalNode = process.env["TERRENCE_NODE_ID"];
  const hooks = { onLeaseLost: (): void => undefined };
  const run = (id: string) => db.query.runs.findFirst({ where: eq(runs.id, id) });
  const workspace = () => db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });

  beforeEach(() => {
    process.env["TERRENCE_HA_ENABLED"] = "true";
    process.env["TERRENCE_NODE_ID"] = identityA.nodeId;
  });
  afterEach(async () => {
    await cancelLocalNodeDrain();
    if (originalHa === undefined) delete process.env["TERRENCE_HA_ENABLED"];
    else process.env["TERRENCE_HA_ENABLED"] = originalHa;
    if (originalNode === undefined) delete process.env["TERRENCE_NODE_ID"];
    else process.env["TERRENCE_NODE_ID"] = originalNode;
  });

  test("drain admits the current plan's apply but refuses new generations until uncordoned", async () => {
    const applying = await withRunExecutionLease(runA, "plan", hooks, async () => {
      await beginLocalNodeDrain();
      return withRunExecutionLease(runA, "apply", hooks, async () => ({
        run: await run(runA),
        workspace: await workspace(),
      }));
    });
    expect(applying).toMatchObject({
      run: { executionOwnerNodeId: identityA.nodeId, executionPhase: "apply", executionFencingToken: 1 },
      workspace: { executionRunId: runA, executionFencingToken: 1 },
    });
    for (const [id, generation] of [
      [runA, 1],
      [runB, 0],
    ] as const) {
      const result = await withRunExecutionLease(id, "plan", hooks, async () => "started").catch(
        (error: unknown) => error,
      );
      expect(result).toBeInstanceOf(RunExecutionLeaseUnavailableError);
      expect(await run(id)).toMatchObject({ executionOwnerNodeId: null, executionFencingToken: generation });
    }
    await cancelLocalNodeDrain();
    expect(await withRunExecutionLease(runB, "plan", hooks, () => run(runB))).toMatchObject({
      executionOwnerNodeId: identityA.nodeId,
      executionFencingToken: 1,
    });
  });

  test("a drain while the database confirms ownership releases both rows before work starts", async () => {
    let started = false;
    const claim = withRunExecutionLease(runA, "plan", hooks, async () => {
      started = true;
    });
    // No timer. The first call has yielded to the database, and drain sets its local gate synchronously.
    const [result] = await Promise.all([claim.catch((error: unknown) => error), beginLocalNodeDrain()]);
    expect(started).toBe(false);
    expect(result).toBeInstanceOf(RunExecutionLeaseUnavailableError);
    expect(await run(runA)).toMatchObject({ executionOwnerNodeId: null, executionPhase: null });
    expect(await workspace()).toMatchObject({ executionRunId: null, executionOwnerNodeId: null });
    expect(await claimRunExecutionLease(runA, "plan", identityB)).toMatchObject({ ownerNodeId: identityB.nodeId });
  });

  test("a single-node installation still executes without acquiring an HA lease", async () => {
    delete process.env["TERRENCE_HA_ENABLED"];
    await beginLocalNodeDrain();
    expect(await withRunExecutionLease(runA, "plan", hooks, () => run(runA))).toMatchObject({
      executionOwnerNodeId: null,
      executionFencingToken: 0,
    });
  });
});

describe("run execution leases", () => {
  // Regression: cd0037c
  test("expiry transfers exclusive ownership even when an identity or run is reused", async () => {
    // Start each generated trace (including shrinks) past all previous deadlines.
    let now = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 60_000 }),
        fc.boolean(),
        fc.boolean(),
        async (ttl, sameRun, sameOwner) => {
          now += 180_000;
          const old = await claimRunExecutionLease(runA, "plan", identityA, now, ttl);
          if (old === null) throw new Error("expected initial ownership");
          const id = sameRun ? runA : runB;
          const owner = sameOwner ? identityA : identityB;
          const boundary = now + ttl;
          expect(await claimRunExecutionLease(id, "apply", owner, boundary - 1, ttl)).toBeNull();
          expect(await renewRunExecutionLease(old, boundary, ttl)).toBeNull();
          const current = await claimRunExecutionLease(id, "apply", owner, boundary, ttl);
          if (current === null) throw new Error("expired owner blocked takeover");
          if (sameRun) expect(current.fencingToken).toBeGreaterThan(old.fencingToken);

          // A late recovery sweep may clear the old run, never its successor.
          expect(await clearExpiredRunExecutionLease(runA, boundary)).toBe(!sameRun);
          expect(await renewRunExecutionLease(old, boundary, ttl)).toBeNull();
          expect(await releaseRunExecutionLease(old)).toBe(false);
          expect(await renewRunExecutionLease(current, boundary, ttl)).toEqual(current);
          expect(await releaseRunExecutionLease(current)).toBe(true);
        },
      ),
      {
        seed: 902,
        numRuns: 12,
        examples: [
          [1, true, true],
          [1, false, true],
          [1, true, false],
          [1, false, false],
        ],
      },
    );
  });

  test("serializes a workspace, renews ownership, and monotonically fences takeover", async () => {
    const first = await claimRunExecutionLease(runA, "plan", identityA, 1_000, 100);
    expect(first).toMatchObject({
      runId: runA,
      workspaceId,
      ownerNodeId: "node-a",
      ownerInstanceId: "instance-a",
      fencingToken: 1,
      heartbeatAt: 1_000,
      expiresAt: 1_100,
    });
    if (first === null) throw new Error("expected initial execution lease");

    // Re-entrancy belongs to the live async execution context. A separate
    // top-level invocation from the same process is still a duplicate.
    expect(await claimRunExecutionLease(runA, "plan", identityA, 1_040, 100)).toBeNull();

    // A different run cannot execute the same workspace while the lease is live.
    expect(await claimRunExecutionLease(runB, "plan", identityB, 1_050, 100)).toBeNull();
    const blockedRun = await db.query.runs.findFirst({ where: eq(runs.id, runB) });
    expect(blockedRun).toMatchObject({
      executionOwnerNodeId: null,
      executionOwnerInstanceId: null,
      executionFencingToken: 0,
    });

    const renewed = await renewRunExecutionLease(first, 1_060, 100);
    expect(renewed).toMatchObject({ fencingToken: 1, heartbeatAt: 1_060, expiresAt: 1_160 });
    if (renewed === null) throw new Error("expected renewed execution lease");

    const takeover = await claimRunExecutionLease(runA, "apply", identityB, 1_161, 100);
    expect(takeover).toMatchObject({
      ownerNodeId: "node-b",
      ownerInstanceId: "instance-b",
      fencingToken: 2,
      phase: "apply",
      heartbeatAt: 1_161,
      expiresAt: 1_261,
    });
    if (takeover === null) throw new Error("expected execution lease takeover");

    expect(await renewRunExecutionLease(renewed, 1_162, 100)).toBeNull();
    expect(await releaseRunExecutionLease(renewed)).toBe(false);

    expect(await releaseRunExecutionLease(takeover)).toBe(true);
    const reacquired = await claimRunExecutionLease(runA, "plan", identityA, 1_170, 100);
    expect(reacquired).toMatchObject({ fencingToken: 3, ownerNodeId: "node-a" });
  });

  test("allows exactly one concurrent workspace owner", async () => {
    const claims = await Promise.all([
      claimRunExecutionLease(runA, "plan", identityA, 5_000, 500),
      claimRunExecutionLease(runB, "plan", identityB, 5_000, 500),
    ]);
    expect(claims.filter((claim) => claim !== null)).toHaveLength(1);

    const workspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    const winner = claims.find((claim) => claim !== null);
    expect(winner).not.toBeNull();
    expect(workspace?.executionRunId).toBe(winner?.runId);
    expect(workspace?.executionFencingToken).toBe(winner?.fencingToken);
  });

  test("rejects stale state publication in the same transaction as serial allocation", async () => {
    const now = Date.now();
    const first = await claimRunExecutionLease(runA, "apply", identityA, now, 60_000);
    if (first === null) throw new Error("expected initial execution lease");

    const serial = await insertStateVersionWithSerialRetry(
      {
        id: `state-current-${suffix}`,
        workspaceId,
        runId: runA,
        statePayload: null,
        jsonState: null,
        jsonStateOutputs: null,
        status: "finalized",
        createdAt: now,
      },
      first,
    );
    expect(serial).toBeGreaterThan(0);

    expect(await releaseRunExecutionLease(first)).toBe(true);
    const replacement = await claimRunExecutionLease(runA, "apply", identityB, now + 1, 60_000);
    expect(replacement?.fencingToken).toBe(2);

    let stalePublicationError: unknown;
    try {
      await insertStateVersionWithSerialRetry(
        {
          id: `state-stale-${suffix}`,
          workspaceId,
          runId: runA,
          statePayload: null,
          jsonState: null,
          jsonStateOutputs: null,
          status: "finalized",
          createdAt: now + 2,
        },
        first,
      );
    } catch (error: unknown) {
      stalePublicationError = error;
    }
    expect(stalePublicationError).toBeInstanceOf(StaleRunExecutionLeaseError);

    expect(await db.query.stateVersions.findMany({ where: eq(stateVersions.workspaceId, workspaceId) })).toHaveLength(
      1,
    );
  });

  postgresTest("blocks takeover behind an authoritative execution fence transaction", async () => {
    const now = Date.now();
    const first = await claimRunExecutionLease(runA, "apply", identityA, now, 60_000);
    if (first === null) throw new Error("expected initial execution lease");

    let releaseFence!: () => void;
    const holdFence = new Promise<void>((resolve): void => {
      releaseFence = resolve;
    });
    let fenceLocked!: () => void;
    const fenceReady = new Promise<void>((resolve): void => {
      fenceLocked = resolve;
    });

    const fencedCommit = db.transaction(async (transaction): Promise<void> => {
      await assertRunExecutionFenceTx(transaction, first);
      fenceLocked();
      await holdFence;
    });
    await fenceReady;

    let takeoverSettled = false;
    const takeoverPromise = claimRunExecutionLease(runA, "apply", identityB, first.expiresAt + 1, 60_000).then(
      (lease) => {
        takeoverSettled = true;
        return lease;
      },
    );

    await Bun.sleep(75);
    expect(takeoverSettled).toBe(false);

    releaseFence();
    await fencedCommit;
    const takeover = await takeoverPromise;
    expect(takeover).toMatchObject({
      ownerNodeId: "node-b",
      ownerInstanceId: "instance-b",
      fencingToken: 2,
    });
  });
});
