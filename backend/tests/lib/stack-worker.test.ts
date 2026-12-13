import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { app } from "../../src/app";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, basename, join } from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../src/db";
import {
  agents,
  agentPoolTokens,
  agentPools,
  apiTokens,
  durableJobs,
  organizations,
  stackAgentJobs,
  stackRecords,
  stackStateLocks,
  stacks,
} from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { claimStackAgentJob, completeStackAgentJob, heartbeatStackAgentJob } from "../../src/lib/stack-agent-jobs";
import {
  deferredChangesFromCapturedOutput,
  removeStackState,
  runStackDeploymentJob,
  saveStackState,
} from "../../src/lib/stack-worker";
import { captureProcessOutput, PROCESS_OUTPUT_PREVIEW_CHARS } from "../../src/lib/process-output";
import type { DurableJob } from "../../src/lib/durable-jobs";

const context = {
  signal: new AbortController().signal,
  heartbeat: async (): Promise<boolean> => true,
  canceled: async (): Promise<boolean> => false,
};

async function archive(): Promise<{ directory: string; path: string }> {
  const directory = await mkdtemp(join(tmpdir(), "terrence-stack-test-"));
  await mkdir(join(directory, "a"), { recursive: true });
  await mkdir(join(directory, "b"), { recursive: true });
  await writeFile(join(directory, "a", "main.tf"), "terraform {}\n");
  await writeFile(join(directory, "b", "main.tf"), "terraform {}\n");
  const path = join(directory, "stack.tar.gz");
  const tar = Bun.spawn(["tar", "-czf", path, "-C", directory, "a", "b"], { stdout: "pipe", stderr: "pipe" });
  expect(await tar.exited).toBe(0);
  return { directory, path };
}

function job(runId: string, id = crypto.randomUUID()): DurableJob {
  return {
    id,
    kind: "stack-deployment",
    dedupeKey: null,
    status: "running",
    payload: { runId },
    payloadSchemaVersion: 1,
    attempts: 1,
    runAfter: Date.now(),
    lockedBy: "test",
    lockToken: "test",
    leaseExpiresAt: Date.now() + 30_000,
    heartbeatAt: Date.now(),
    lastError: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

describe("Stack deployment worker", () => {
  const orgId = `stack-worker-org-${crypto.randomUUID()}`;
  const stackId = `stack-worker-stack-${crypto.randomUUID()}`;
  let archiveDirectory = "";
  let archivePath = "";
  const previousRuns = process.env["SIMULATED_RUNS"];
  const previousChanges = process.env["SIMULATED_STACK_PLAN_CHANGES"];
  const previousDeferred = process.env["SIMULATED_STACK_DEFERRED"];

  beforeAll(async () => {
    const archiveValue = await archive();
    archiveDirectory = archiveValue.directory;
    archivePath = archiveValue.path;
    process.env["SIMULATED_RUNS"] = "true";
    await db.insert(organizations).values({ id: orgId, name: orgId });
    await db.insert(stacks).values({
      id: stackId,
      orgId,
      projectId: null,
      executionMode: "remote",
      name: "stack-worker",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });

  test("detects deferred markers beyond the output preview boundary", async () => {
    const directory = await mkdtemp(join(tmpdir(), "terrence-stack-deferred-test-"));
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `process.stdout.write("x".repeat(${PROCESS_OUTPUT_PREVIEW_CHARS + 128})); process.stdout.write("\\ndeferred\\n")`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const captured = await captureProcessOutput(child.stdout, child.stderr, directory, "deferred-marker");
      expect(await child.exited).toBe(0);
      expect(captured.stdout.truncated).toBe(true);
      expect(await deferredChangesFromCapturedOutput("plan", captured)).toBe(true);
      expect(await deferredChangesFromCapturedOutput("apply", captured)).toBe(false);

      const nonMarkerChild = Bun.spawn([process.execPath, "-e", 'process.stdout.write("deferredly")'], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const nonMarker = await captureProcessOutput(
        nonMarkerChild.stdout,
        nonMarkerChild.stderr,
        directory,
        "deferred-negative",
      );
      expect(await nonMarkerChild.exited).toBe(0);
      expect(await deferredChangesFromCapturedOutput("plan", nonMarker)).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    if (previousRuns === undefined) delete process.env["SIMULATED_RUNS"];
    else process.env["SIMULATED_RUNS"] = previousRuns;
    if (previousChanges === undefined) delete process.env["SIMULATED_STACK_PLAN_CHANGES"];
    else process.env["SIMULATED_STACK_PLAN_CHANGES"] = previousChanges;
    if (previousDeferred === undefined) delete process.env["SIMULATED_STACK_DEFERRED"];
    else process.env["SIMULATED_STACK_DEFERRED"] = previousDeferred;
    await db.delete(stacks).where(eq(stacks.id, stackId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    if (archiveDirectory !== "") await rm(archiveDirectory, { recursive: true, force: true });
  });

  test("orders components and reaches an empty-plan terminal state", async () => {
    const configurationId = `stack-config-${crypto.randomUUID()}`;
    const groupId = `stack-group-${crypto.randomUUID()}`;
    const runId = `stack-run-${crypto.randomUUID()}`;
    await db.insert(stackRecords).values([
      {
        id: configurationId,
        stackId,
        parentId: null,
        recordType: "stack-configurations",
        name: null,
        status: "completed",
        payload: {
          archivePath,
          components: [
            { name: "a", directory: "a", source: null, dependsOn: [] },
            { name: "b", directory: "b", source: null, dependsOn: ["a"] },
          ],
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: groupId,
        stackId,
        parentId: configurationId,
        recordType: "stack-deployment-groups",
        name: "default",
        status: "pending",
        payload: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: runId,
        stackId,
        parentId: groupId,
        recordType: "stack-deployment-runs",
        name: "default",
        status: "planning",
        payload: { configurationId, componentIndex: 0, cycle: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: `stack-step-${crypto.randomUUID()}`,
        stackId,
        parentId: runId,
        recordType: "stack-deployment-steps",
        name: "a",
        status: "queued",
        payload: { phase: "plan", "operation-type": "plan", componentIndex: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ]);
    const completedNames = async (): Promise<(string | null)[]> => {
      const steps = await db.query.stackRecords.findMany({
        where: and(eq(stackRecords.parentId, runId), eq(stackRecords.recordType, "stack-deployment-steps")),
      });
      // Row order is not execution order, particularly after PostgreSQL updates.
      return steps.filter((step) => step.status === "completed").map((step) => step.name);
    };
    await runStackDeploymentJob(job(runId), context);
    expect(await completedNames()).toEqual(["a"]);
    await runStackDeploymentJob(job(runId), context);
    expect(await completedNames()).toEqual(["a"]);
    await runStackDeploymentJob(job(runId), context);
    expect((await completedNames()).sort()).toEqual(["a", "b"]);
    await runStackDeploymentJob(job(runId), context);
    const run = await db.query.stackRecords.findFirst({
      where: eq(stackRecords.id, runId),
    });
    expect((await completedNames()).sort()).toEqual(["a", "b"]);
    expect(run?.status).toBe("succeeded");
    expect(await db.query.stackStateLocks.findFirst({ where: eq(stackStateLocks.runId, runId) })).toBeUndefined();
  });

  test("keeps the state lock through apply and convergence", async () => {
    const configurationId = `stack-config-${crypto.randomUUID()}`;
    const groupId = `stack-group-${crypto.randomUUID()}`;
    const runId = `stack-run-${crypto.randomUUID()}`;
    const stepId = `stack-step-${crypto.randomUUID()}`;
    await db.insert(stackRecords).values([
      {
        id: configurationId,
        stackId,
        parentId: null,
        recordType: "stack-configurations",
        name: null,
        status: "completed",
        payload: { archivePath, components: [{ name: "a", directory: "a", source: null, dependsOn: [] }] },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: groupId,
        stackId,
        parentId: configurationId,
        recordType: "stack-deployment-groups",
        name: "locked",
        status: "pending",
        payload: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: runId,
        stackId,
        parentId: groupId,
        recordType: "stack-deployment-runs",
        name: "locked",
        status: "planning",
        payload: { configurationId, componentIndex: 0, cycle: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: stepId,
        stackId,
        parentId: runId,
        recordType: "stack-deployment-steps",
        name: "a",
        status: "queued",
        payload: { phase: "plan", "operation-type": "plan", componentIndex: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ]);
    process.env["SIMULATED_STACK_PLAN_CHANGES"] = "false";
    process.env["SIMULATED_STACK_DEFERRED"] = "true";
    await runStackDeploymentJob(job(runId), context);
    await db.update(stackRecords).set({ status: "approved" }).where(eq(stackRecords.id, runId));
    await runStackDeploymentJob(job(runId), context);
    expect((await db.query.stackStateLocks.findFirst({ where: eq(stackStateLocks.runId, runId) }))?.runId).toBe(runId);
    process.env["SIMULATED_STACK_DEFERRED"] = "false";
    await runStackDeploymentJob(job(runId), context);
    await runStackDeploymentJob(job(runId), context);
    const run = await db.query.stackRecords.findFirst({ where: eq(stackRecords.id, runId) });
    expect(run?.status).toBe("succeeded");
    expect(
      (
        await db.query.stackRecords.findMany({
          where: and(
            eq(stackRecords.stackId, stackId),
            eq(stackRecords.recordType, "stack-states"),
            eq(stackRecords.parentId, runId),
          ),
        })
      ).length,
    ).toBe(1);
    expect(await db.query.stackStateLocks.findFirst({ where: eq(stackStateLocks.runId, runId) })).toBeUndefined();
  });

  async function queueAgentRun(deployment: string, phase: "plan" | "apply" = "plan") {
    const poolId = `stack-pool-${crypto.randomUUID()}`;
    const agentId = `stack-agent-${crypto.randomUUID()}`;
    const configurationId = `stack-config-${crypto.randomUUID()}`;
    const groupId = `stack-group-${crypto.randomUUID()}`;
    const runId = `stack-run-${crypto.randomUUID()}`;
    const stepId = `stack-step-${crypto.randomUUID()}`;
    await db.insert(agentPools).values({ id: poolId, orgId, name: poolId, organizationScoped: true });
    const [agent] = await db
      .insert(agents)
      .values({ id: agentId, agentPoolId: poolId, name: agentId, iacBinaries: ["terraform"] })
      .returning();
    if (agent === undefined) throw new Error("Stack test agent was not created");
    await db.update(stacks).set({ executionMode: "agent", agentPoolId: poolId }).where(eq(stacks.id, stackId));
    await db.insert(stackRecords).values([
      {
        id: configurationId,
        stackId,
        recordType: "stack-configurations",
        status: "completed",
        payload: { archivePath, components: [{ name: "a", directory: "a", source: null, dependsOn: [] }] },
      },
      { id: groupId, stackId, parentId: configurationId, recordType: "stack-deployment-groups", name: deployment },
      {
        id: runId,
        stackId,
        parentId: groupId,
        recordType: "stack-deployment-runs",
        name: deployment,
        status: phase === "apply" ? "applying" : "planning",
        payload: { configurationId, componentIndex: 0, cycle: 0 },
      },
      {
        id: stepId,
        stackId,
        parentId: runId,
        recordType: "stack-deployment-steps",
        name: "a",
        status: "queued",
        payload: { phase, "operation-type": phase, componentIndex: 0, "requires-state-lock": phase === "apply" },
      },
    ]);
    await runStackDeploymentJob(job(runId), context);
    return { poolId, agentId, agent, configurationId, groupId, runId, stepId };
  }

  test("routes an agent Stack step through the durable agent queue", async () => {
    const { agent, agentId, stepId, runId } = await queueAgentRun("agent");
    const firstPoll = await db.query.stackRecords.findFirst({ where: eq(stackRecords.id, stepId) });
    const startedAt = firstPoll?.payload["plan-started-at"];
    expect(typeof startedAt).toBe("number");
    await runStackDeploymentJob(job(runId), context);
    const secondPoll = await db.query.stackRecords.findFirst({ where: eq(stackRecords.id, stepId) });
    expect(secondPoll?.payload["plan-started-at"]).toBe(startedAt);
    const claimed = await claimStackAgentJob(agent);
    expect(claimed?.job.phase).toBe("plan");
    expect(claimed?.job.fencingToken).toBeGreaterThan(0);
    expect(
      await completeStackAgentJob(
        agentId,
        claimed!.job.id,
        { status: "completed", errorMessage: null, result: { hasChanges: false } },
        claimed!.job.fencingToken - 1,
      ),
    ).toBeUndefined();
    expect((await db.query.stackAgentJobs.findFirst({ where: eq(stackAgentJobs.id, claimed!.job.id) }))?.status).toBe(
      "claimed",
    );
    await completeStackAgentJob(
      agentId,
      claimed!.job.id,
      { status: "completed", errorMessage: null, result: { hasChanges: false } },
      claimed!.job.fencingToken,
    );
    expect((await db.query.stackAgentJobs.findFirst({ where: eq(stackAgentJobs.id, claimed!.job.id) }))?.status).toBe(
      "completed",
    );
    await db.update(stacks).set({ executionMode: "remote", agentPoolId: null }).where(eq(stacks.id, stackId));
  });

  // Regression: 14f8e4d 4f074de e78e78b
  test("deleting any queue dependency cascades the job but preserves independent stack records", async () => {
    for (const parent of ["pool", "run", "step"]) {
      const { poolId, stepId, runId, groupId } = await queueAgentRun(`delete-${parent}`);
      const queued = () => db.query.stackAgentJobs.findFirst({ where: eq(stackAgentJobs.stepId, stepId) });
      expect((await queued())?.status).toBe("queued");
      if (parent === "pool") await db.delete(agentPools).where(eq(agentPools.id, poolId));
      else await db.delete(stackRecords).where(eq(stackRecords.id, parent === "step" ? stepId : runId));
      expect(await queued()).toBeUndefined();
      const stack = await db.query.stacks.findFirst({ where: eq(stacks.id, stackId) });
      expect(stack?.agentPoolId).toBe(parent === "pool" ? null : poolId);
      const run = await db.query.stackRecords.findFirst({ where: eq(stackRecords.id, runId) });
      const step = await db.query.stackRecords.findFirst({ where: eq(stackRecords.id, stepId) });
      expect(run?.parentId).toBe(parent === "run" ? undefined : groupId);
      expect(step?.parentId).toBe(parent === "step" ? undefined : parent === "run" ? null : runId);
    }
    await db.update(stacks).set({ executionMode: "remote", agentPoolId: null }).where(eq(stacks.id, stackId));
  });

  // Regression: 876649a 5cb376e 80aa17b
  test("a timed-out plan or apply releases its lock and a group rerun receives a fresh deadline and lease", async () => {
    const token = `stack-owner-${crypto.randomUUID()}`;
    await db.insert(apiTokens).values({ id: crypto.randomUUID(), orgId, token: hashAuthenticationToken(token) });
    for (const phase of ["plan", "apply"] as const) {
      const deployment = `expire-${phase}`;
      const { agent, groupId, runId, stepId } = await queueAgentRun(deployment, phase);
      const claimed = await claimStackAgentJob(agent);
      if (claimed === undefined) throw new Error("Stack test job was not claimed");
      const step = () => db.query.stackRecords.findFirst({ where: eq(stackRecords.id, stepId) });
      const startedAt = `${phase}-started-at`;
      await db
        .update(stackRecords)
        .set({
          payload: { ...claimed.step.payload, [startedAt]: Date.now() - 86_400_001 },
        })
        .where(eq(stackRecords.id, stepId));
      await runStackDeploymentJob(job(runId), context);
      expect((await step())?.status).toBe("failed");
      expect((await step())?.payload["error"]).toContain("timed out");
      expect(await db.query.stackStateLocks.findFirst({ where: eq(stackStateLocks.runId, runId) })).toBeUndefined();

      const rerun = () =>
        app.handle(
          new Request(`http://terrence.test/api/v2/stack-deployment-groups/${groupId}/rerun`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
          }),
        );
      const retryAt = Date.now();
      expect((await rerun()).status).toBe(204);
      expect((await step())?.status).toBe("queued");
      await runStackDeploymentJob(job(runId), context);
      const retried = await step();
      expect(retried?.status).toBe("running");
      expect(retried?.payload[startedAt]).toBeGreaterThanOrEqual(retryAt);
      expect(await heartbeatStackAgentJob(agent.id, claimed.job.id, claimed.job.fencingToken)).toBeFalse();
      const next = await claimStackAgentJob(agent);
      expect(next?.job.fencingToken).toBeGreaterThan(claimed.job.fencingToken);
      expect(next?.job.phase).toBe(phase);
      expect((await rerun()).status).toBe(204);
      expect(await step()).toEqual(retried);
    }
    await db.update(stacks).set({ executionMode: "remote", agentPoolId: null }).where(eq(stacks.id, stackId));
  });

  // Regression: bb36b32 7664c57
  test("only the polling pool recovers dead claims and live claims remain exclusive", async () => {
    const { poolId, agentId, agent, configurationId, groupId, runId, stepId } = await queueAgentRun("heartbeat");
    const replacementAgentId = `stack-agent-${crypto.randomUUID()}`;
    const foreignPoolId = `stack-pool-${crypto.randomUUID()}`;
    await db.insert(agentPools).values({ id: foreignPoolId, orgId, name: foreignPoolId });
    const [replacement, foreign] = await db
      .insert(agents)
      .values([
        { id: replacementAgentId, agentPoolId: poolId, name: replacementAgentId, iacBinaries: ["terraform"] },
        { id: crypto.randomUUID(), agentPoolId: foreignPoolId, name: "foreign", iacBinaries: ["terraform"] },
      ])
      .returning();
    if (replacement === undefined || foreign === undefined) throw new Error("Missing stack test agents");
    const claimed = await claimStackAgentJob(agent);
    if (claimed === undefined) throw new Error("Stack test job was not claimed");
    const heartbeatToken = `agent-stack-heartbeat-${crypto.randomUUID()}`;
    await db.insert(agentPoolTokens).values({
      id: `stack-heartbeat-token-row-${crypto.randomUUID()}`,
      agentPoolId: poolId,
      token: createHash("sha256").update(heartbeatToken).digest("hex"),
      createdAt: Date.now(),
    });
    const staleClaimedAt = Date.now() - 16 * 60_000;
    await db.update(stackAgentJobs).set({ claimedAt: staleClaimedAt }).where(eq(stackAgentJobs.id, claimed.job.id));
    const statusResponse = await app.handle(
      new Request("http://localhost/api/agent/status", {
        method: "PUT",
        headers: {
          authorization: `Bearer ${heartbeatToken}`,
          "tfc-agent-id": agentId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "busy" }),
      }),
    );
    expect(statusResponse.status).toBe(200);
    const statusRenewed = await db.query.stackAgentJobs.findFirst({ where: eq(stackAgentJobs.id, claimed.job.id) });
    expect(statusRenewed?.claimedAt).toBeGreaterThan(staleClaimedAt);

    const directHeartbeatAt = statusRenewed?.claimedAt ?? staleClaimedAt;
    await db.update(stackAgentJobs).set({ claimedAt: directHeartbeatAt }).where(eq(stackAgentJobs.id, claimed.job.id));
    expect(await heartbeatStackAgentJob(agentId, claimed.job.id)).toBe(true);
    const renewed = await db.query.stackAgentJobs.findFirst({ where: eq(stackAgentJobs.id, claimed.job.id) });
    expect(renewed?.claimedAt).toBeGreaterThanOrEqual(directHeartbeatAt);
    expect(await claimStackAgentJob(replacement)).toBeUndefined();

    for (const ageMinutes of [1, 16]) {
      const claimedAt = Date.now() - ageMinutes * 60_000;
      await db.update(stackAgentJobs).set({ claimedAt }).where(eq(stackAgentJobs.id, claimed.job.id));
      expect(await heartbeatStackAgentJob(agentId, claimed.job.id, claimed.job.fencingToken - 1)).toBeFalse();
      expect(await claimStackAgentJob(foreign)).toBeUndefined();
      const untouched = await db.query.stackAgentJobs.findFirst({ where: eq(stackAgentJobs.id, claimed.job.id) });
      expect(untouched).toMatchObject({
        status: "claimed",
        agentId,
        claimedAt,
        fencingToken: claimed.job.fencingToken,
      });
    }
    const recovered = await claimStackAgentJob(replacement);
    expect(recovered?.job.id).toBe(claimed.job.id);
    expect(recovered?.job.agentId).toBe(replacementAgentId);
    expect(recovered?.job.fencingToken).toBeGreaterThan(claimed.job.fencingToken);

    await db.delete(stackAgentJobs).where(eq(stackAgentJobs.id, claimed.job.id));
    await db.delete(stackRecords).where(inArray(stackRecords.id, [configurationId, groupId, runId, stepId]));
    await db.delete(agents).where(inArray(agents.id, [agentId, replacementAgentId]));
    await db.delete(agentPools).where(inArray(agentPools.id, [poolId, foreignPoolId]));
    await db.update(stacks).set({ executionMode: "remote", agentPoolId: null }).where(eq(stacks.id, stackId));
  });

  // Regression: 03339ce
  test("every generation remains readable after replacement and destruction", async () => {
    const deployment = `history-${crypto.randomUUID()}`;
    const cases = [1, 2, 10, 1_000].map((serial) => ({
      id: `stack-run-${crypto.randomUUID()}`,
      state: JSON.stringify({
        version: 4,
        terraform_version: "1.9.0",
        serial,
        lineage: "stack-history",
        outputs: {},
        resources: [],
      }),
    }));
    await db.insert(stackRecords).values(
      cases.map(({ id }) => ({
        id,
        stackId,
        recordType: "stack-deployment-runs",
        name: deployment,
        status: "succeeded",
      })),
    );
    const history = () =>
      db.query.stackRecords.findMany({
        where: and(
          eq(stackRecords.stackId, stackId),
          eq(stackRecords.recordType, "stack-states"),
          eq(stackRecords.name, deployment),
        ),
      });
    const snapshots = new Map<string, string>();
    let workingPath = "";
    try {
      for (const { id, state } of cases) {
        const path = await saveStackState(stackId, deployment, id, state);
        if (workingPath !== "") expect(path).toBe(workingPath);
        workingPath = path;
        expect(await Bun.file(path).text()).toBe(state);
        const rows = await history();
        expect(rows).toHaveLength(snapshots.size + 1);
        for (const row of rows) {
          const current = row.parentId === id;
          expect(row.status).toBe(current ? "current" : "superseded");
          expect(row.payload["is-current"]).toBe(current);
          const snapshot = row.payload["descriptionPath"];
          if (typeof snapshot !== "string") throw new Error("Missing snapshot path");
          if (current) {
            expect(snapshot).not.toBe(workingPath);
            expect(snapshots.has(snapshot)).toBeFalse();
            snapshots.set(snapshot, state);
          }
          expect(snapshots.get(snapshot)).toBe(await Bun.file(snapshot).text());
        }
        expect(snapshots.size).toBe(rows.length);
      }
      const latest = cases.at(-1)!.id;
      await removeStackState(stackId, deployment, latest);
      const destroyed = await history();
      expect(destroyed).toHaveLength(cases.length);
      for (const row of destroyed) expect(row.status).toBe(row.parentId === latest ? "destroyed" : "superseded");
      for (const [path, state] of snapshots) expect(await Bun.file(path).text()).toBe(state);
      expect(await Bun.file(workingPath).exists()).toBeFalse();
    } finally {
      await db.delete(stackRecords).where(and(eq(stackRecords.stackId, stackId), eq(stackRecords.name, deployment)));
      for (const path of snapshots.keys()) await rm(path, { force: true });
      if (workingPath !== "") await rm(workingPath, { force: true });
    }
  });

  test("rejects a stale fencing token before creating a state snapshot", async () => {
    const deployment = `fenced-${crypto.randomUUID()}`;
    const oldRunId = `stack-run-${crypto.randomUUID()}`;
    const newRunId = `stack-run-${crypto.randomUUID()}`;
    const lockId = `stack-lock-${crypto.randomUUID()}`;
    await db.insert(stackRecords).values({
      id: oldRunId,
      stackId,
      parentId: null,
      recordType: "stack-deployment-runs",
      name: deployment,
      status: "applying",
      payload: {},
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await db.insert(stackStateLocks).values({
      id: lockId,
      stackId,
      deployment,
      runId: oldRunId,
      fencingToken: 1,
      acquiredAt: Date.now(),
      leaseExpiresAt: Date.now() + 60_000,
      releasedAt: null,
      updatedAt: Date.now(),
    });
    try {
      await db
        .update(stackStateLocks)
        .set({ runId: newRunId, fencingToken: 2, updatedAt: Date.now() })
        .where(eq(stackStateLocks.id, lockId));
      let rejection: unknown;
      try {
        await saveStackState(stackId, deployment, oldRunId, JSON.stringify({ serial: 1 }), 1);
      } catch (error: unknown) {
        rejection = error;
      }
      expect(String(rejection)).toContain("ownership");
      expect(
        await db.query.stackRecords.findMany({
          where: and(
            eq(stackRecords.stackId, stackId),
            eq(stackRecords.recordType, "stack-states"),
            eq(stackRecords.name, deployment),
          ),
        }),
      ).toHaveLength(0);
    } finally {
      await db.delete(stackStateLocks).where(eq(stackStateLocks.id, lockId));
      await db.delete(stackRecords).where(eq(stackRecords.id, oldRunId));
    }
  });

  test("recovers an agent apply when only a historical state exists", async () => {
    const deployment = `recovery-${crypto.randomUUID()}`;
    const poolId = `stack-pool-${crypto.randomUUID()}`;
    const configurationId = `stack-config-${crypto.randomUUID()}`;
    const groupId = `stack-group-${crypto.randomUUID()}`;
    const runId = `stack-run-${crypto.randomUUID()}`;
    const stepId = `stack-step-${crypto.randomUUID()}`;
    const component = { name: "a", directory: "a", source: null, dependsOn: [] };
    let snapshotPath = "";
    const originalStack = await db.query.stacks.findFirst({
      where: eq(stacks.id, stackId),
      columns: { executionMode: true, agentPoolId: true },
    });
    if (originalStack === undefined) throw new Error("Stack test fixture was not created");
    await db
      .insert(agentPools)
      .values({ id: poolId, orgId, name: poolId, organizationScoped: true, createdAt: Date.now() });
    await db.update(stacks).set({ executionMode: "agent", agentPoolId: poolId }).where(eq(stacks.id, stackId));
    await db.insert(stackRecords).values([
      {
        id: configurationId,
        stackId,
        parentId: null,
        recordType: "stack-configurations",
        name: null,
        status: "completed",
        payload: { components: [component] },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: groupId,
        stackId,
        parentId: configurationId,
        recordType: "stack-deployment-groups",
        name: deployment,
        status: "succeeded",
        payload: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: runId,
        stackId,
        parentId: groupId,
        recordType: "stack-deployment-runs",
        name: deployment,
        status: "applying",
        payload: { configurationId, components: [component], componentIndex: 0, cycle: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: stepId,
        stackId,
        parentId: runId,
        recordType: "stack-deployment-steps",
        name: "a",
        status: "completed",
        payload: {
          phase: "apply",
          "operation-type": "apply",
          state: JSON.stringify({ version: 4, serial: 7, lineage: "recovered-lineage", outputs: {}, resources: [] }),
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: `sst-historical-${crypto.randomUUID()}`,
        stackId,
        parentId: null,
        recordType: "stack-states",
        name: deployment,
        status: "superseded",
        payload: {
          generation: 1,
          "is-current": false,
          descriptionPath: join(tmpdir(), "historical-stack-state.tfstate"),
          components: [],
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ]);
    try {
      await runStackDeploymentJob(job(runId), context);
      const records = await db.query.stackRecords.findMany({
        where: and(
          eq(stackRecords.stackId, stackId),
          eq(stackRecords.recordType, "stack-states"),
          eq(stackRecords.name, deployment),
        ),
      });
      const recovered = records.find((record) => record.status === "current");
      if (recovered === undefined) throw new Error("Recovered Stack state was not published");
      const path = recovered.payload["descriptionPath"];
      if (typeof path !== "string") throw new Error("Recovered Stack state has no description path");
      snapshotPath = path;
      expect(records).toHaveLength(2);
      expect(recovered.payload["generation"]).toBe(2);
      expect(JSON.parse(await Bun.file(path).text()).serial).toBe(7);
      expect(records.find((record) => record.payload["generation"] === 1)?.status).toBe("superseded");
    } finally {
      await db.delete(stackAgentJobs).where(eq(stackAgentJobs.deploymentRunId, runId));
      await db.delete(durableJobs).where(eq(durableJobs.dedupeKey, `stack-run:${runId}`));
      await db
        .delete(stackStateLocks)
        .where(and(eq(stackStateLocks.stackId, stackId), eq(stackStateLocks.deployment, deployment)));
      const generatedRecords = await db.query.stackRecords.findMany({
        where: and(eq(stackRecords.stackId, stackId), eq(stackRecords.parentId, runId)),
      });
      const recordIds = [configurationId, groupId, runId, stepId, ...generatedRecords.map((record) => record.id)];
      await db
        .delete(stackRecords)
        .where(
          and(
            eq(stackRecords.stackId, stackId),
            eq(stackRecords.recordType, "stack-states"),
            eq(stackRecords.name, deployment),
          ),
        );
      if (recordIds.length > 0) await db.delete(stackRecords).where(inArray(stackRecords.id, recordIds));
      await db.delete(agentPools).where(eq(agentPools.id, poolId));
      await db
        .update(stacks)
        .set({ executionMode: originalStack.executionMode, agentPoolId: originalStack.agentPoolId })
        .where(eq(stacks.id, stackId));
      if (snapshotPath !== "") {
        const directory = dirname(snapshotPath);
        await rm(directory, { recursive: true, force: true });
        await rm(join(dirname(directory), `${basename(directory)}.tfstate`), { force: true });
      }
    }
  });
});
