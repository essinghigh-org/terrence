import { expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { asc, eq } from "drizzle-orm";
import { db } from "../../src/db";
import { storageDir } from "../../src/db/driver";
import { agentJobs, agentPools, agents, organizations, runs, stateVersions, workspaces } from "../../src/db/schema";
import { type AgentJobCompletion, cancelAgentJobsForRun, completeAgentJob } from "../../src/lib/agent-jobs";
import { deleteOrganization } from "../../src/lib/lifecycle";
import { recoveryDirFor, recoveryMarkerPathFor, recoveryStatePathFor } from "../../src/lib/recovery-files";
import { decodeStatePayload } from "../../src/lib/validation";

for (const scenario of ["failed", "canceled", "canceled with recovery retry"] as const) {
  test(`remote apply ${scenario} preserves returned state before releasing the lock (#930)`, async () => {
    const suffix = crypto.randomUUID();
    const orgId = `org-${suffix}`;
    const workspaceId = `ws-${suffix}`;
    const runId = `run-${suffix}`;
    const agentPoolId = `pool-${suffix}`;
    const agentId = `agent-${suffix}`;
    const jobId = `job-${suffix}`;
    const now = Date.now();
    const recovery = recoveryDirFor(storageDir, runId);
    const workspace = () => db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    const agent = () => db.query.agents.findFirst({ where: eq(agents.id, agentId) });
    const canceled = scenario !== "failed";
    const raw = JSON.stringify({
      version: 4,
      serial: 2,
      lineage: suffix,
      resources: [{ type: "terraform_data", name: "partial" }],
    });
    const completion: AgentJobCompletion = {
      status: "errored",
      errorMessage: canceled ? "canceled after mutation" : "provider failed after mutation",
      resourceAdditions: null,
      resourceChanges: null,
      resourceDestructions: null,
      resourceImports: null,
      planJson: null,
      statePayload: raw,
      jsonState: scenario === "canceled with recovery retry" ? null : raw,
      jsonStateOutputs: null,
      result: {},
    };

    await db.insert(organizations).values({ id: orgId, name: orgId });
    try {
      await db.insert(agentPools).values({ id: agentPoolId, orgId, name: "pool", organizationScoped: true });
      await db.insert(agents).values({ id: agentId, agentPoolId, name: "agent", status: "busy", lastPingAt: now });
      await db.insert(workspaces).values({
        id: workspaceId,
        orgId,
        name: "workspace",
        executionMode: "agent",
        agentPoolId,
        locked: true,
        lockOwnerType: "agent-run",
        lockOwnerId: runId,
      });
      await db.insert(stateVersions).values({
        id: `state-${suffix}`,
        workspaceId,
        serial: 1,
        status: "finalized",
        statePayload: JSON.stringify({ version: 4, serial: 1, lineage: suffix, resources: [] }),
      });
      await db
        .insert(runs)
        .values({ id: runId, workspaceId, agentPoolId, agentId, status: "applying", createdAt: now });
      await db.insert(agentJobs).values({
        id: jobId,
        runId,
        agentPoolId,
        agentId,
        phase: "apply",
        status: "claimed",
        fencingToken: 4,
        claimedAt: now,
        createdAt: now,
      });
      if (canceled) {
        await db.update(runs).set({ status: "canceled" }).where(eq(runs.id, runId));
        await cancelAgentJobsForRun(runId);
        expect(await workspace()).toMatchObject({ locked: true, lockOwnerId: runId });
      }
      if (scenario === "canceled with recovery retry") {
        // Block only this run's capture directory. Other recoveries can still proceed.
        await mkdir(dirname(recovery), { recursive: true });
        await writeFile(recovery, "blocked", { flag: "wx" });
        const failure = await completeAgentJob(agentId, jobId, 4, completion).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        expect(failure).toMatchObject({ name: "CanceledApplyRecoveryCaptureError" });
        expect(await workspace()).toMatchObject({ locked: true, lockOwnerId: runId });
        expect((await agent())?.status).toBe("busy");
        await rm(recovery);
      }

      const result = await completeAgentJob(agentId, jobId, 4, completion);
      const status = canceled ? "canceled" : "errored";
      expect(result?.runStatus).toBe(status);
      expect((await db.query.runs.findFirst({ where: eq(runs.id, runId) }))?.status).toBe(status);
      expect(await workspace()).toMatchObject({ locked: false, lockOwnerId: null });
      expect((await agent())?.status).toBe("idle");
      const history = await db.query.stateVersions.findMany({
        where: eq(stateVersions.workspaceId, workspaceId),
        orderBy: [asc(stateVersions.serial)],
      });
      if (canceled) {
        expect(history.map((state) => state.serial)).toEqual([1]);
        const captured = await readFile(recoveryStatePathFor(storageDir, runId), "utf8");
        expect(decodeStatePayload(captured)).toBe(raw);
        expect((await readFile(recoveryMarkerPathFor(storageDir, runId))).length).toBeGreaterThan(0);
      } else {
        expect(history.map((state) => state.serial)).toEqual([1, 2]);
        expect(decodeStatePayload(history[1]!.statePayload!)).toBe(raw);
      }
    } finally {
      await rm(recovery, { recursive: true, force: true });
      await deleteOrganization(orgId);
    }
  });
}
