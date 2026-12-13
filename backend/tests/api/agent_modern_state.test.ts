import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { storageDir } from "../../src/db/driver";
import {
  agentJobs,
  agentPoolTokens,
  agentPools,
  agents,
  organizations,
  runs,
  stateVersions,
  workspaces,
} from "../../src/db/schema";
import {
  cancelAgentJobsForRun,
  claimAgentJob,
  isLiveRunLock,
  markAgentJobPayloadDelivered,
  recoverStaleAgentJobs,
} from "../../src/lib/agent-jobs";
import { deleteOrganization } from "../../src/lib/lifecycle";
import { recoveryMarkerPathFor } from "../../src/lib/recovery-files";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { decodeStatePayload } from "../../src/lib/validation";
import { request } from "./compat_contract_helpers";

test("only the current agent lease can publish apply state, release its lock and finish the run", async () => {
  const suffix = crypto.randomUUID();
  const orgId = `org-${suffix}`;
  const workspaceId = `ws-${suffix}`;
  const runId = `run-${suffix}`;
  const agentPoolId = `pool-${suffix}`;
  const agentId = `agent-${suffix}`;
  const token = `agent-state-${suffix}`;
  const now = Date.now();
  const outputs = { answer: { value: 42, type: "number", sensitive: false } };
  const state = JSON.stringify({ version: 4, serial: 1, lineage: suffix, outputs, resources: [] });
  const jsonState = JSON.stringify({ format_version: "1.0", values: { outputs } });
  const complete = (fence: number, payload: string) =>
    request("/api/agent/status", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "tfc-agent-id": agentId,
        "tfc-agent-fencing-token": String(fence),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        status: "idle",
        job: {
          status: "finished",
          data: {
            run_id: runId,
            operation: "apply",
            resource_additions: 1,
            resource_changes: 0,
            resource_destructions: 0,
            resource_imports: 0,
            state: payload,
            json_state: jsonState,
            json_state_outputs: JSON.stringify(outputs),
          },
        },
      }),
    });
  const versions = () => db.query.stateVersions.findMany({ where: eq(stateVersions.workspaceId, workspaceId) });
  const workspace = () => db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });

  await db.insert(organizations).values({ id: orgId, name: orgId });
  try {
    await db.insert(agentPools).values({ id: agentPoolId, orgId, name: "pool", organizationScoped: true });
    await db.insert(agentPoolTokens).values({ id: suffix, agentPoolId, token: hashAuthenticationToken(token) });
    await db.insert(agents).values({ id: agentId, agentPoolId, name: "agent", status: "busy", lastPingAt: now });
    await db.insert(workspaces).values({
      id: workspaceId,
      name: "ws",
      orgId,
      executionMode: "agent",
      agentPoolId,
      locked: true,
      lockOwnerType: "agent-run",
      lockOwnerId: runId,
    });
    await db.insert(runs).values({ id: runId, workspaceId, agentPoolId, agentId, status: "applying", createdAt: now });
    await db.insert(agentJobs).values({
      id: `job-${suffix}`,
      runId,
      agentPoolId,
      agentId,
      phase: "apply",
      status: "claimed",
      claimedAt: now,
      fencingToken: 2,
    });

    const stale = await complete(1, state);
    expect(stale.status).toBe(409);
    expect((await stale.json()).errors[0].code).toBe("stale-agent-lease");
    expect(await versions()).toEqual([]);
    expect(await workspace()).toMatchObject({ locked: true, lockOwnerId: runId });

    expect((await complete(2, state)).status).toBe(200);
    expect((await complete(2, state + " ")).status).toBe(409);
    expect(await db.query.runs.findFirst({ where: eq(runs.id, runId) })).toMatchObject({
      status: "applied",
      applyResourceAdditions: 1,
    });
    expect(await workspace()).toMatchObject({ locked: false, lockOwnerId: null });
    const rows = await versions();
    expect(rows).toHaveLength(1);
    const saved = rows[0]!;
    expect(saved).toMatchObject({ runId, serial: 1, status: "finalized" });
    expect(decodeStatePayload(saved.statePayload!)).toBe(state);
    expect(decodeStatePayload(saved.jsonState!)).toBe(jsonState);
    expect(decodeStatePayload(saved.jsonStateOutputs!)).toBe(JSON.stringify(outputs));
  } finally {
    await deleteOrganization(orgId);
  }
});

for (const scenario of [
  "interrupted",
  "canceled",
  "canceled verified",
  "canceled immediate",
  "canceled no-op",
  "cancel race immediate",
  "cancel race verified",
  "cancel race",
  "cancel preflight",
  "uncertain inline state",
  "expired",
  "expired no-op",
  "legacy restart",
  "expired legacy restart",
  "canceled legacy restart",
  "legacy error",
  "undelivered",
  "preflight",
  "late preflight",
  "relocked",
]) {
  test(`standard apply recovery: ${scenario}`, async () => {
    const id = crypto.randomUUID();
    const token = `agent-${id}`;
    const workspace = () => db.query.workspaces.findFirst({ where: eq(workspaces.id, id) });
    const run = () => db.query.runs.findFirst({ where: eq(runs.id, id) });
    const versions = () => db.query.stateVersions.findMany({ where: eq(stateVersions.runId, id) });
    await db.insert(organizations).values({ id, name: id });
    try {
      await db.insert(agentPools).values({ id, orgId: id, name: "pool", organizationScoped: true });
      await db.insert(agentPoolTokens).values({ id, agentPoolId: id, token: hashAuthenticationToken(token) });
      const [agent] = await db
        .insert(agents)
        .values({
          id,
          agentPoolId: id,
          name: "agent",
          status: "idle",
          lastPingAt: Date.now(),
        })
        .returning();
      await db.insert(workspaces).values({ id, name: "ws", orgId: id, executionMode: "agent", agentPoolId: id });
      const state = (serial: number, lineage: string = id) =>
        JSON.stringify({ version: 4, serial, lineage, resources: [] });
      await db.insert(stateVersions).values({ id, workspaceId: id, serial: 1, statePayload: state(1) });
      await db
        .insert(runs)
        .values({ id, workspaceId: id, agentPoolId: id, status: "apply_queued", createdAt: Date.now() });
      await db.insert(agentJobs).values({ id, runId: id, agentPoolId: id, phase: "apply", status: "queued" });
      const claim = await claimAgentJob(agent!);
      expect(claim?.job.id).toBe(id);
      const job = claim!.job;
      const expire = async () => {
        await db.update(agents).set({ lastPingAt: 1 }).where(eq(agents.id, id));
        await recoverStaleAgentJobs();
      };
      if (scenario === "undelivered") {
        await expire();
        expect((await run())?.status).toBe("apply_queued");
        expect(await workspace()).toMatchObject({ locked: false });
        return;
      }
      await markAgentJobPayloadDelivered(job, false);
      const report = async (data: Record<string, unknown>, fence = job.fencingToken, status = "errored") => {
        const response = await request("/api/agent/status", {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "tfc-agent-id": id, "content-type": "application/json" },
          body: JSON.stringify({
            status: "idle",
            job: {
              status,
              error: data["lifecycle"] === "agent_restarted" ? "agent restarted before durable completion" : null,
              data: { run_id: id, operation: "apply", fencing_token: fence, ...data },
            },
          }),
        });
        return response.status;
      };
      const interrupted = {
        state_recovered: false,
        state_recovery_required: true,
        ...(scenario === "uncertain inline state"
          ? { lifecycle: "applied_state_recovery_required", state: state(2) }
          : { lifecycle: "agent_restarted" }),
      };
      const preflight = { lifecycle: "apply_not_started", state_recovered: false, state_recovery_required: false };
      const recovered = { state_recovered: true, state_recovery_required: false, state: state(2) };
      const canceled = scenario.startsWith("cancel");
      if (canceled) {
        await db.update(runs).set({ status: "force_canceled" }).where(eq(runs.id, id));
        expect(await isLiveRunLock((await workspace())!)).toBeTrue();
      }
      if (scenario.startsWith("canceled")) await cancelAgentJobsForRun(id);
      if (scenario.startsWith("expired") || scenario === "late preflight" || scenario.startsWith("canceled")) {
        await expire();
        expect(await workspace()).toMatchObject({ locked: true, lockOwnerId: id });
        expect((await run())?.status).toBe(canceled ? "force_canceled" : "errored");
      }
      if (scenario.endsWith("immediate")) {
        expect(await report(recovered)).toBe(200);
        expect(await report(recovered)).toBe(200);
        expect((await run())?.status).toBe("force_canceled");
        expect(await workspace()).toMatchObject({ locked: false });
        expect(await versions()).toHaveLength(1);
        expect(await Bun.file(recoveryMarkerPathFor(storageDir, id)).exists()).toBeFalse();
        return;
      }
      if (scenario.endsWith("no-op")) {
        expect(await report({ ...recovered, state: state(1) }, job.fencingToken, "finished")).toBe(200);
        expect((await run())?.status).toBe(canceled ? "force_canceled" : "errored");
        expect(await workspace()).toMatchObject({ locked: false });
        expect(await versions()).toEqual([]);
        return;
      }
      if (scenario.endsWith("preflight")) {
        expect(await report(preflight)).toBe(200);
        expect((await run())?.status).toBe(canceled ? "force_canceled" : "errored");
        expect(await workspace()).toMatchObject({ locked: false });
        expect(await versions()).toEqual([]);
        return;
      }
      if (scenario.includes("legacy")) {
        // Older agents and their pending journals sent both flags false
        // even on restarts after dispatch. Never authorize their cleanup.
        const legacy = {
          has_changes: false,
          generated_configuration: false,
          resource_additions: null,
          resource_changes: null,
          resource_destructions: null,
          resource_imports: null,
          action_failures: 1,
          action_invocations: 0,
          state_recovered: false,
          state_recovery_required: false,
          ...(scenario.endsWith("restart") ? { lifecycle: "agent_restarted" } : {}),
        };
        expect(await report(legacy)).toBe(409);
        expect(await report(legacy)).toBe(409);
      } else if (!scenario.endsWith("verified")) {
        expect(await report(interrupted)).toBe(200);
        if (scenario === "cancel race") await cancelAgentJobsForRun(id);
        expect(await report(interrupted)).toBe(200);
      }
      if (!scenario.endsWith("verified")) {
        await expire();
        expect(await report(preflight)).toBe(409);
        expect(await report({ ...recovered, state: state(1) }, job.fencingToken, "finished")).toBe(409);
      }
      expect(await report(recovered, job.fencingToken + 1)).toBe(409);
      expect(await report({ ...recovered, state: "{}" })).toBe(409);
      expect(await report({ ...recovered, state: state(2, "other") })).toBe(409);
      expect(await report({ ...recovered, state: state(0) })).toBe(409);
      expect(await report({ ...recovered, state: null })).toBe(409);
      expect(await workspace()).toMatchObject({ locked: true, lockOwnerType: "agent-run", lockOwnerId: id });
      expect(await isLiveRunLock((await workspace())!)).toBeTrue();
      expect(await versions()).toEqual([]);
      if (scenario === "relocked") {
        await db.update(workspaces).set({ lockOwnerId: "new-run" }).where(eq(workspaces.id, id));
        expect(await report(recovered)).toBe(409);
        expect(await versions()).toEqual([]);
        expect(await workspace()).toMatchObject({ locked: true, lockOwnerId: "new-run" });
        return;
      }
      expect(await Promise.all([report(recovered), report(recovered)])).toEqual([200, 200]);
      expect((await run())?.status).toBe(canceled ? "force_canceled" : "errored");
      expect(await workspace()).toMatchObject({ locked: false, lockOwnerId: null });
      const rows = await versions();
      expect(rows).toHaveLength(1);
      expect(decodeStatePayload(rows[0]!.statePayload!)).toBe(recovered.state);
      expect(await Bun.file(recoveryMarkerPathFor(storageDir, id)).exists()).toBeFalse();
    } finally {
      await deleteOrganization(id);
    }
  });
}
