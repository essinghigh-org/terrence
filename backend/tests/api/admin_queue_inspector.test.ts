import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { count, eq } from "drizzle-orm";
import fc from "fast-check";
import { db, getQueryCount, resetQueryCount } from "../../src/db";
import {
  agentJobs,
  agentPoolAllowedProjects,
  agentPoolAllowedWorkspaces,
  agentPools,
  agents,
  projects,
  runs,
  users,
  workspaces,
} from "../../src/db/schema";
import { cleanupSeed, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";

const admin = seedOrg("queue-admin");
const member = seedOrg("queue-member");
const { orgId } = admin;
const id = (key: string): string => `${key}-${admin.suffix}`;
const list = (token = admin.token) => request("/api/v2/admin/runs", { headers: jsonHeaders(token) });

beforeAll(async () => {
  await persistSeed(admin);
  await persistSeed(member);
  await db.update(users).set({ isSiteAdmin: true }).where(eq(users.id, admin.userId));
});

afterEach(async () => {
  await db.delete(workspaces).where(eq(workspaces.orgId, orgId));
});

afterAll(async () => {
  await cleanupSeed(admin);
  await cleanupSeed(member);
});

type QueueRow = { id: string; attributes: { "queue-inspection": Record<string, unknown> } };
async function snapshot() {
  const response = await list();
  expect(response.status).toBe(200);
  const body = await response.json();
  const rows = body.data as QueueRow[];
  const byId = new Map(rows.map((row) => [row.id, row.attributes["queue-inspection"]]));
  return {
    rows,
    inspection: (key: string) => byId.get(id(key)),
    capacity: body.meta["queue-inspector"].capacity.pools,
  };
}

async function boundedSnapshot() {
  await snapshot();
  const previous = process.env["TERRENCE_QUERY_COUNT"];
  try {
    process.env["TERRENCE_QUERY_COUNT"] = "1";
    resetQueryCount();
    const result = await snapshot();
    const queries = getQueryCount();
    expect(queries).toBeGreaterThan(0);
    expect(queries).toBeLessThan(22);
    return result;
  } finally {
    if (previous === undefined) delete process.env["TERRENCE_QUERY_COUNT"];
    else process.env["TERRENCE_QUERY_COUNT"] = previous;
  }
}

test("a regular organization owner cannot inspect the site queue", async () => {
  expect((await list(member.token)).status).toBe(404);
});

test("pending positions and blockers include rows outside the newest 200, without fetching each run separately", async () => {
  const now = Date.now() + 60_000;
  const isolated = id("solo");
  const primary = id("primary");
  const batch = Array.from({ length: 50 }, (_, i) => ({ id: id(`batch-${i}`), orgId, name: `service-${i}` }));
  const [prior] = await db.select({ total: count() }).from(runs).where(eq(runs.status, "pending"));
  await db
    .insert(workspaces)
    .values([{ id: primary, orgId, name: "app" }, { id: isolated, orgId, name: "solo" }, ...batch]);
  await db.insert(runs).values([
    { id: id("outside"), workspaceId: primary, status: "pending", createdAt: now },
    { id: id("blocker"), workspaceId: primary, status: "planning", createdAt: now + 1 },
    ...Array.from({ length: 195 }, (_, i) => ({
      id: id(`fill-${i}`),
      workspaceId: batch[i % batch.length]!.id,
      status: "pending",
      createdAt: now + 2,
    })),
    // Deliberately insert opposite to the ID tiebreak. Queuing has a
    // position in the pending sequence, but does not itself advance it.
    { id: id("c"), workspaceId: primary, status: "pending", createdAt: now + 3 },
    { id: id("b"), workspaceId: isolated, status: "queuing", createdAt: now + 3 },
    { id: id("a"), workspaceId: primary, status: "pending", createdAt: now + 3, planOnly: true },
    { id: id("saved"), workspaceId: primary, status: "pending", createdAt: now + 4, savePlan: true },
    {
      id: id("isolated"),
      workspaceId: isolated,
      status: "pending",
      createdAt: now + 5,
      variables: [{ key: "secret", value: "never-include-this-value", sensitive: true }],
    },
  ]);
  const { rows, inspection } = await boundedSnapshot();
  expect(rows).toHaveLength(200);
  expect(inspection("outside")).toBeUndefined();
  expect(inspection("blocker")).toBeUndefined();
  const first = (prior?.total ?? 0) + 1 + 195 + 1;
  expect(inspection("a")).toMatchObject({
    position: first,
    "position-qualified": true,
    workspace: { "serialization-blocked": false },
  });
  expect(inspection("b")).toMatchObject({
    position: first + 1,
    workspace: { name: "solo", "serialization-blocked": false },
  });
  expect(inspection("c")).toMatchObject({
    position: first + 1,
    "reason-code": "workspace-serialization",
    workspace: { name: "app", "serialization-blocked": true },
  });
  expect(inspection("saved")).toMatchObject({ position: first + 2, workspace: { "serialization-blocked": false } });
  expect(inspection("isolated")).toMatchObject({ "reason-code": "workspace-serialization" });
  expect(JSON.stringify(rows)).not.toContain("never-include-this-value");

  // Once this run itself is the first blocker, the next one still counts.
  await db
    .update(runs)
    .set({ status: "planning" })
    .where(eq(runs.id, id("isolated")));
  expect((await snapshot()).inspection("b")).toMatchObject({
    "reason-code": "workspace-serialization",
    workspace: { "serialization-blocked": true },
  });
});

test("agent snapshots respect project and workspace grants, claimed agents and binary-specific job order", async () => {
  const poolId = id("pool");
  const projectId = id("project");
  const now = Date.now();
  await db.insert(agentPools).values({ id: poolId, name: "pool", orgId, organizationScoped: false });
  await db.insert(projects).values({ id: projectId, name: "allowed", orgId });
  await db.insert(workspaces).values(
    ["direct", "project", "denied"].map((key) => ({
      id: id(key),
      orgId,
      name: key,
      executionMode: "agent",
      agentPoolId: poolId,
      projectId: key === "project" ? projectId : null,
    })),
  );
  await db
    .insert(agentPoolAllowedWorkspaces)
    .values({ id: id("allow"), agentPoolId: poolId, workspaceId: id("direct") });
  await db.insert(agentPoolAllowedProjects).values({ id: id("allow-project"), agentPoolId: poolId, projectId });
  await db.insert(agents).values([
    { id: id("busy"), name: "busy", agentPoolId: poolId, lastPingAt: now, iacBinaries: ["terraform"] },
    { id: id("free"), name: "free", agentPoolId: poolId, lastPingAt: now, iacBinaries: ["tofu"] },
    { id: id("stale"), name: "stale", agentPoolId: poolId, lastPingAt: null, iacBinaries: ["terraform"] },
  ]);
  const jobs = [
    { key: "claimed", workspace: "direct", binary: "terraform" },
    { key: "a", workspace: "project", binary: "terraform" },
    { key: "b", workspace: "direct", binary: "tofu" },
    { key: "c", workspace: "denied", binary: "terraform" },
    ...Array.from({ length: 46 }, (_, i) => ({
      key: `later-${String(i).padStart(2, "0")}`,
      workspace: "project",
      binary: "terraform",
    })),
  ];
  await db.insert(runs).values(
    jobs.map(({ key, workspace }) => ({
      id: id(key),
      workspaceId: id(workspace),
      status: key === "claimed" ? "planning" : "plan_queued",
      createdAt: now,
    })),
  );
  await db.insert(agentJobs).values(
    jobs.map(({ key, binary }) => ({
      id: id(`job-${key}`),
      runId: id(key),
      agentPoolId: poolId,
      phase: "plan",
      createdAt: now,
      iacBinary: binary,
      agentId: key === "claimed" ? id("busy") : null,
      status: key === "claimed" ? "claimed" : "queued",
    })),
  );
  const { inspection, capacity } = await boundedSnapshot();
  expect(inspection("a")).toMatchObject({
    position: 1,
    "reason-code": "all-eligible-agents-busy",
    "agent-pool": { "matching-agents": 1, "busy-agents": 1, "stale-agents": 1 },
  });
  expect(inspection("b")).toMatchObject({
    position: 1,
    "reason-code": "agent-capacity-available",
    "required-capabilities": ["tofu"],
  });
  expect(inspection("c")).toMatchObject({ position: 2, "reason-code": "agent-pool-scope" });
  expect(inspection("later-45")).toMatchObject({ position: 48, "reason-code": "all-eligible-agents-busy" });
  expect(capacity).toContainEqual(
    expect.objectContaining({
      id: poolId,
      "available-agents": 1,
      "live-agents": 2,
      "queued-jobs": 49,
      "claimed-jobs": 1,
    }),
  );
});

// Perturb an unrelated workspace's queue. Only a pending run can take a
// position from later pending runs. Locks and serialization are local.
test("inserting older work changes only the global pending rank across workspace boundaries", async () => {
  const target = id("position-target");
  const other = id("position-other");
  const now = Date.now() + 60000;
  await db.insert(workspaces).values([
    { id: target, orgId, name: "target" },
    { id: other, orgId, name: "other", locked: true },
  ]);
  await db.insert(runs).values({ id: id("target"), workspaceId: target, status: "pending", createdAt: now });
  const initial = (await snapshot()).inspection("target");
  expect(initial?.["position"]).toBeNumber();
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom("pending", "queuing", "planning", "planned", "confirmed", "applied"), {
        minLength: 1,
        maxLength: 16,
      }),
      async (statuses) => {
        await db.delete(runs).where(eq(runs.workspaceId, other));
        await db.insert(runs).values(
          statuses.map((status, index) => ({
            id: id(`perturb-${index}`),
            workspaceId: other,
            status,
            createdAt: now - index - 1,
          })),
        );
        const current = (await snapshot()).inspection("target");
        expect(current?.["workspace"]).toEqual(initial?.["workspace"]);
        expect(current?.["position"]).toBe(
          Number(initial?.["position"]) + statuses.filter((s) => s === "pending").length,
        );
      },
    ),
    { numRuns: 12, seed: 20261213 },
  );
});
