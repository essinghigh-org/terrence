import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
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
import { deleteOrganization } from "../../src/lib/lifecycle";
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
