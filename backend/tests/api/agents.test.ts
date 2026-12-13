import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import {
  agentJobs,
  apiTokens,
  organizationMemberships,
  organizations,
  runs,
  stackAgentJobs,
  stackRecords,
  stackStateLocks,
  stacks,
  users,
} from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";

type Input = Readonly<{ attributes?: Record<string, unknown>; type?: string; token?: string }>;
type Resource = { id: string; attributes: Record<string, unknown> };

describe("Agent pools and registration", () => {
  const userId = `agent-user-${crypto.randomUUID()}`;
  const userToken = `user-${crypto.randomUUID()}`;
  const orgId = `org-${crypto.randomUUID()}`;
  const orgName = `agent-org-${crypto.randomUUID()}`;
  const organization = `/organizations/${orgName}`;

  beforeAll(async () => {
    await db.insert(users).values({ id: userId, username: userId, passwordHash: "unused" });
    await db.insert(apiTokens).values({ id: crypto.randomUUID(), userId, token: hashAuthenticationToken(userToken) });
    await db.insert(organizations).values({ id: orgId, name: orgName });
    await db.insert(organizationMemberships).values({ id: crypto.randomUUID(), orgId, userId, role: "owner" });
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(users).where(eq(users.id, userId));
  });

  function request(
    method: string,
    path: string,
    { token = userToken, attributes, type }: Input = {},
  ): Promise<Response> {
    return app.handle(
      new Request(`http://terrence.test/api/v2${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(attributes ? { "Content-Type": "application/vnd.api+json" } : {}),
        },
        body: attributes ? JSON.stringify({ data: { type, attributes } }) : null,
      }),
    );
  }

  async function resource(method: "POST" | "GET", path: string, input?: Input): Promise<Resource> {
    const response = await request(method, path, input);
    expect(response.status, `${method} ${path}`).toBe(method === "POST" ? 201 : 200);
    const { data } = await response.json();
    expect(data.id).toBeString();
    return data as Resource;
  }

  async function list(path: string): Promise<Resource[]> {
    const response = await request("GET", path);
    expect(response.status, path).toBe(200);
    return (await response.json()).data as Resource[];
  }

  async function createPool(name: string) {
    const pool = await resource("POST", `${organization}/agent-pools`, {
      type: "agent-pools",
      attributes: { name, "organization-scoped": true },
    });
    const path = `/agent-pools/${pool.id}`;
    const credential = await resource("POST", `${path}/authentication-tokens`, {
      attributes: { description: "worker registration" },
    });
    const token = credential.attributes["token"];
    if (typeof token !== "string" || !token) throw new Error("Missing agent registration token");
    return { pool, path, token, credential };
  }

  test("assigns a workspace, registers a worker and retires it only after its claim completes", async () => {
    const { pool, path, token, credential } = await createPool("homelab-agents");
    expect(pool).toMatchObject({
      attributes: { name: "homelab-agents", "agent-count": 0 },
      relationships: {
        organization: { data: { id: orgName, type: "organizations" } },
        workspaces: { data: [] },
        "authentication-tokens": { links: { related: `/api/v2${path}/authentication-tokens` } },
      },
    });
    const workspace = await resource("POST", `${organization}/workspaces`, {
      type: "workspaces",
      attributes: { name: "dns", "execution-mode": "agent", "agent-pool-id": pool.id },
    });
    const attributes = {
      name: "worker-node-1",
      status: "idle",
      "ip-address": "192.168.1.50",
      version: "1.4.0",
      architecture: "linux-amd64",
    };
    const agent = await resource("POST", `${path}/agents`, { token, attributes });
    const agentPath = `/agents/${agent.id}`;
    // Existing agents that omit capability negotiation run Terraform only.
    expect(agent.attributes).toMatchObject({ ...attributes, "iac-binaries": ["terraform"] });
    expect(await list(`${path}/agents`)).toMatchObject([{ id: agent.id }]);
    expect(await resource("GET", agentPath)).toMatchObject({ id: agent.id, attributes });
    expect(await resource("GET", path)).toMatchObject({
      attributes: { "agent-count": 1 },
      relationships: {
        workspaces: { data: [{ id: workspace.id, type: "workspaces" }] },
        agents: { links: { related: `/api/v2${path}/agents` } },
      },
      links: { self: `/api/v2${path}` },
    });
    const tokens = await list(`${path}/authentication-tokens`);
    expect(tokens).toMatchObject([{ id: credential.id, attributes: { "last-used-at": expect.any(String) } }]);
    expect(tokens[0]?.attributes).not.toHaveProperty("token");

    // Seed the worker-owned transition without starting a real scheduler.
    const now = Date.now();
    const runId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    await db.insert(runs).values({
      id: runId,
      workspaceId: workspace.id,
      agentPoolId: pool.id,
      agentId: agent.id,
      status: "planning",
      createdAt: now,
    });
    await db.insert(agentJobs).values({
      id: jobId,
      runId,
      agentPoolId: pool.id,
      agentId: agent.id,
      phase: "plan",
      status: "claimed",
      fencingToken: 1,
      claimedAt: now,
      createdAt: now,
    });
    expect((await request("DELETE", agentPath)).status).toBe(409);
    expect(await db.query.agentJobs.findFirst({ where: eq(agentJobs.id, jobId) })).toMatchObject({
      status: "claimed",
      agentId: agent.id,
      fencingToken: 1,
    });
    await db.update(agentJobs).set({ status: "completed", completedAt: Date.now() }).where(eq(agentJobs.id, jobId));
    await db.update(runs).set({ status: "planned" }).where(eq(runs.id, runId));
    expect((await request("DELETE", agentPath)).status).toBe(204);
    expect((await request("GET", agentPath)).status).toBe(404);
    expect((await resource("GET", path)).attributes["agent-count"]).toBe(0);
  });

  test("revocation through the generic token API prevents registration and retains redacted metadata", async () => {
    const { pool, path, credential, token } = await createPool("rotating");
    const tokenPath = `/authentication-tokens/${credential.id}`;
    const shown = await resource("GET", tokenPath);
    expect(shown).toMatchObject({
      id: credential.id,
      attributes: { description: "worker registration" },
      relationships: { "agent-pool": { data: { id: pool.id } } },
    });
    expect(shown.attributes).not.toHaveProperty("token");
    expect((await request("DELETE", tokenPath)).status).toBe(204);
    const revoked = await resource("GET", tokenPath);
    expect(revoked.attributes["revoked-at"]).toBeString();
    expect(revoked.attributes).not.toHaveProperty("token");
    expect(await list(`${path}/authentication-tokens`)).toEqual([]);
    const denied = await request("POST", `${path}/agents`, { token, attributes: { name: "retired" } });
    expect(denied.status).toBe(404);
    expect(await list(`${path}/agents`)).toEqual([]);
  });

  test("a team token can manage pools only while its organization grants permission", async () => {
    const team = await resource("POST", `${organization}/teams`, { type: "teams", attributes: { name: "operators" } });
    const credential = await resource("POST", `/teams/${team.id}/authentication-tokens`, {
      attributes: { description: "agent pool manager" },
    });
    const token = credential.attributes["token"];
    if (typeof token !== "string" || !token) throw new Error("Missing team token");
    const collection = `${organization}/agent-pools`;
    const input = { token, type: "agent-pools", attributes: { name: "scoped" } };
    const setPermission = async (allowed: boolean) => {
      const response = await request("PATCH", `/teams/${team.id}`, {
        type: "teams",
        attributes: { "organization-access": { "manage-agent-pools": allowed } },
      });
      expect(response.status).toBe(200);
    };
    expect((await request("POST", collection, input)).status).toBe(404);
    await setPermission(true);
    const pool = await resource("POST", collection, input);
    await setPermission(false);
    const path = `/agent-pools/${pool.id}`;
    expect((await request("DELETE", path, { token })).status).toBe(404);
    await setPermission(true);
    expect((await request("DELETE", path, { token })).status).toBe(204);
  });

  test("preserves declared engines on each agent and rejects invalid capabilities without creating an agent", async () => {
    const { path, token } = await createPool("capabilities");
    const agentsPath = `${path}/agents`;
    for (const binaries of [["golang"], ["tofu", "golang"], [], "tofu"]) {
      const result = await request("POST", agentsPath, {
        token,
        attributes: { name: "invalid", "iac-binaries": binaries },
      });
      expect(result.status).toBe(422);
    }
    expect(await list(agentsPath)).toEqual([]);
    for (const binaries of [["tofu", "terraform"], ["tofu"]]) {
      const attributes = { name: binaries.join("-"), "iac-binaries": binaries };
      const registered = await resource("POST", agentsPath, { token, attributes });
      expect(registered.attributes).toMatchObject(attributes);
      expect(await resource("GET", `/agents/${registered.id}`)).toMatchObject({ id: registered.id, attributes });
      expect(await list(agentsPath)).toContainEqual(
        expect.objectContaining({
          id: registered.id,
          attributes: expect.objectContaining(attributes),
        }),
      );
    }
    expect(await list(agentsPath)).toHaveLength(2);
  });

  test("pool deletion fails active stack runs and releases their state locks", async () => {
    const { pool, path, token } = await createPool("deployments");
    const agent = await resource("POST", `${path}/agents`, { token, attributes: { name: "stack-runner" } });
    const stackPoolId = pool.id;
    const stackRecordId = `stack-delete-stack-${crypto.randomUUID()}`;
    const deploymentRunId = `stack-delete-run-${crypto.randomUUID()}`;
    const stepId = `stack-delete-step-${crypto.randomUUID()}`;
    const stackJobId = `stack-delete-job-${crypto.randomUUID()}`;
    const lockId = `stack-delete-lock-${crypto.randomUUID()}`;
    const now = Date.now();
    await db.insert(stacks).values({
      id: stackRecordId,
      orgId,
      agentPoolId: stackPoolId,
      executionMode: "agent",
      name: stackRecordId,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(stackRecords).values([
      {
        id: deploymentRunId,
        stackId: stackRecordId,
        parentId: null,
        recordType: "stack-deployment-runs",
        name: "active",
        status: "applying",
        payload: {},
        createdAt: now,
        updatedAt: now,
      },
      {
        id: stepId,
        stackId: stackRecordId,
        parentId: deploymentRunId,
        recordType: "stack-deployment-steps",
        name: "component",
        status: "running",
        payload: {},
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(stackAgentJobs).values({
      id: stackJobId,
      stackId: stackRecordId,
      deploymentRunId,
      stepId,
      agentPoolId: stackPoolId,
      agentId: agent.id,
      claimedAt: now,
      fencingToken: 1,
      phase: "apply",
      status: "claimed",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(stackStateLocks).values({
      id: lockId,
      stackId: stackRecordId,
      deployment: "default",
      runId: deploymentRunId,
      fencingToken: 1,
      acquiredAt: now,
      leaseExpiresAt: now + 60_000,
      updatedAt: now,
    });

    expect((await request("DELETE", `/agents/${agent.id}`)).status).toBe(409);
    expect((await request("DELETE", path)).status).toBe(204);
    for (const id of [deploymentRunId, stepId]) {
      expect(await db.query.stackRecords.findFirst({ where: eq(stackRecords.id, id) })).toMatchObject({
        status: "failed",
        payload: { error: "Agent pool was deleted" },
      });
    }
    expect(await db.query.stackStateLocks.findFirst({ where: eq(stackStateLocks.id, lockId) })).toMatchObject({
      runId: null,
      leaseExpiresAt: null,
      releasedAt: expect.any(Number),
    });
    expect(await db.query.stacks.findFirst({ where: eq(stacks.id, stackRecordId) })).toMatchObject({
      agentPoolId: null,
      executionMode: "remote",
    });
    expect(await db.query.stackAgentJobs.findFirst({ where: eq(stackAgentJobs.id, stackJobId) })).toBeUndefined();
  });
});
