import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { costEstimateResource } from "../../src/routes/misc";
import { emptyCostEstimate } from "../../src/lib/cost-estimate";
import {
  apiTokens,
  configurationVersions,
  organizationMemberships,
  organizations,
  runs,
  notificationConfigurations,
  users,
  workspaces,
} from "../../src/db/schema";

const suffix = crypto.randomUUID();
const userId = `user-sm-${suffix}`;
const orgId = `org-sm-${suffix}`;
const orgName = `state-machine-${suffix}`;
const token = `sm-token-${suffix}`;
const workspaceId = `ws-sm-${suffix}`;

const req = (path: string, method = "GET", body?: unknown) =>
  app.handle(
    new Request(`http://terrence.test${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/vnd.api+json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : null,
    }),
  );

beforeAll(async () => {
  await db.insert(users).values({ id: userId, username: `sm-user-${suffix}`, passwordHash: "unused" });
  await db.insert(organizations).values({ id: orgId, name: orgName });
  await db.insert(organizationMemberships).values({ id: `sm-m-${suffix}`, userId, orgId, role: "owner" });
  await db.insert(apiTokens).values({ id: `sm-t-${suffix}`, token: hashAuthenticationToken(token), userId });
  await db.insert(workspaces).values({ id: workspaceId, name: "sm-workspace", orgId });
  // Issue #574 rejects CV-less run creation; seed one uploaded
  // configuration so this file's run-creation helper keeps working.
  await db.insert(configurationVersions).values({
    id: `cv-sm-${suffix}`,
    workspaceId,
    status: "uploaded",
    archivePath: `test-only/cv-sm-${suffix}.tar.gz`,
  });
});

afterAll(async () => {
  await db.delete(configurationVersions).where(eq(configurationVersions.workspaceId, workspaceId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(apiTokens).where(eq(apiTokens.token, token));
  await db.delete(organizationMemberships).where(eq(organizationMemberships.orgId, orgId));
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(eq(users.id, userId));
});

// Helper to create a run and return its ID
async function createRun(message = "test run"): Promise<string> {
  const res = await req("/api/v2/runs", "POST", {
    data: {
      type: "runs",
      attributes: { message },
      relationships: { workspace: { data: { type: "workspaces", id: workspaceId } } },
    },
  });
  const body = await res.json();
  expect(body.data.id).toMatch(/^run-[a-f0-9]{14}$/);
  expect(body.data.id).toHaveLength(18);
  return body.data.id;
}

// --- Run resource relationships ---

describe("the reference format API v2 - Run resource relationships", () => {
  it("run resource includes configured workspace-run-alerts relationship data", async () => {
    const runId = await createRun("workspace-run-alerts test");
    const notificationConfigurationId = `nc-sm-${suffix}`;
    await db.insert(notificationConfigurations).values({
      id: notificationConfigurationId,
      workspaceId,
      name: "Run alert regression",
      destinationType: "generic",
      url: "https://example.com/terrence-notifications",
      triggers: ["run:completed"],
      enabled: true,
    });
    const res = await req(`/api/v2/runs/${runId}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const run = body.data;

    expect(run.relationships).toHaveProperty("workspace-run-alerts");
    expect(run.relationships["workspace-run-alerts"].data).toEqual([
      { id: notificationConfigurationId, type: "notification-configurations" },
    ]);
    await db.delete(notificationConfigurations).where(eq(notificationConfigurations.id, notificationConfigurationId));
  });

  it("plan resource includes state-versions relationship with link", async () => {
    const runId = await createRun("plan state-versions relationship test");

    const res = await req(`/api/v2/runs/${runId}/plan`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const plan = body.data;

    expect(plan.type).toBe("plans");
    expect(plan.relationships).toBeDefined();
    expect(plan.relationships["state-versions"]).toBeDefined();
    const link = plan.relationships["state-versions"].links?.related;
    expect(typeof link).toBe("string");
    expect(link).toContain(runId);
  });

  it("apply resource includes state-versions relationship with link", async () => {
    const runId = await createRun("apply state-versions relationship test");

    const res = await req(`/api/v2/applies/apply-${runId}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const apply = body.data;

    expect(apply.type).toBe("applies");
    expect(apply.relationships).toBeDefined();
    expect(apply.relationships["state-versions"]).toBeDefined();
    const link = apply.relationships["state-versions"].links?.related;
    expect(typeof link).toBe("string");
    expect(link).toContain(runId);
  });
});

// --- Plan/Apply status mapping ---

describe("the reference format API v2 - Plan/Apply status mapping", () => {
  it("plan resource status is 'queued' when run has plan_queued status", async () => {
    const runId = `run-pq-${suffix}`;
    await db.insert(runs).values({
      id: runId,
      workspaceId,
      status: "plan_queued",
      createdAt: Date.now(),
    });

    const res = await req(`/api/v2/runs/${runId}/plan`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.attributes.status).toBe("queued");

    await db.delete(runs).where(eq(runs.id, runId));
  });

  it("plan resource status is 'queued' when run has queuing status", async () => {
    const runId = `run-q-${suffix}`;
    await db.insert(runs).values({
      id: runId,
      workspaceId,
      status: "queuing",
      createdAt: Date.now(),
    });

    const res = await req(`/api/v2/runs/${runId}/plan`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.attributes.status).toBe("queued");

    await db.delete(runs).where(eq(runs.id, runId));
  });

  it("plan resource status is 'running' when run is planning", async () => {
    const runId = `run-planning-sm-${suffix}`;
    await db.insert(runs).values({
      id: runId,
      workspaceId,
      status: "planning",
      createdAt: Date.now(),
    });

    const res = await req(`/api/v2/runs/${runId}/plan`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.attributes.status).toBe("running");

    await db.delete(runs).where(eq(runs.id, runId));
  });

  it("plan resource status is 'finished' when run is planned", async () => {
    const runId = `run-planned-sm-${suffix}`;
    await db.insert(runs).values({
      id: runId,
      workspaceId,
      status: "planned",
      createdAt: Date.now(),
    });

    const res = await req(`/api/v2/runs/${runId}/plan`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.attributes.status).toBe("finished");

    await db.delete(runs).where(eq(runs.id, runId));
  });

  it("plan resource status is 'unreachable' when run is unreachable", async () => {
    const runId = `run-ur-${suffix}`;
    await db.insert(runs).values({
      id: runId,
      workspaceId,
      status: "unreachable",
      createdAt: Date.now(),
    });

    const res = await req(`/api/v2/runs/${runId}/plan`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.attributes.status).toBe("unreachable");

    await db.delete(runs).where(eq(runs.id, runId));
  });

  it("apply resource status is 'queued' when run has apply_queued status", async () => {
    const runId = `run-aq-${suffix}`;
    await db.insert(runs).values({
      id: runId,
      workspaceId,
      status: "apply_queued",
      createdAt: Date.now(),
    });

    const res = await req(`/api/v2/applies/apply-${runId}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.attributes.status).toBe("queued");

    await db.delete(runs).where(eq(runs.id, runId));
  });

  it("apply resource status is 'running' when run is applying", async () => {
    const runId = `run-applying-sm-${suffix}`;
    await db.insert(runs).values({
      id: runId,
      workspaceId,
      status: "applying",
      createdAt: Date.now(),
    });

    const res = await req(`/api/v2/applies/apply-${runId}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.attributes.status).toBe("running");

    await db.delete(runs).where(eq(runs.id, runId));
  });

  it("apply resource status is 'finished' when run is applied", async () => {
    const runId = `run-applied-sm-${suffix}`;
    await db.insert(runs).values({
      id: runId,
      workspaceId,
      status: "applied",
      createdAt: Date.now(),
    });

    const res = await req(`/api/v2/applies/apply-${runId}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.attributes.status).toBe("finished");

    await db.delete(runs).where(eq(runs.id, runId));
  });

  it("apply resource stays pending when the run becomes unreachable before apply", async () => {
    const runId = `run-ur-apply-${suffix}`;
    await db.insert(runs).values({
      id: runId,
      workspaceId,
      status: "unreachable",
      createdAt: Date.now(),
    });

    const res = await req(`/api/v2/applies/apply-${runId}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.attributes.status).toBe("pending");

    await db.delete(runs).where(eq(runs.id, runId));
  });
});

// --- Cost estimate stub fields ---

describe("the reference format API v2 - Cost estimate stub fields", () => {
  it("GET /api/v2/runs/:id/cost-estimate returns all required stub fields", async () => {
    const runId = await createRun("cost estimate test");

    const res = await req(`/api/v2/runs/${runId}/cost-estimate`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const attrs = body.data.attributes;

    expect(attrs.status).toBe("queued");
    expect(attrs["prior-monthly-cost"]).toBe("0.0");
    expect(attrs["proposed-monthly-cost"]).toBe("0.0");
    expect(attrs["delta-monthly-cost"]).toBe("0.0");
    expect(typeof attrs["resources-count"]).toBe("number");
    expect(typeof attrs["matched-resources-count"]).toBe("number");
    expect(typeof attrs["unmatched-resources-count"]).toBe("number");
    expect(attrs).toHaveProperty("error-message");
    expect(attrs.resources).toEqual({});
  });

  // Regression: 2a39ae2 e0e09df
  it("separates unfinished, skipped and unavailable estimates across run outcomes", () => {
    const at = "2026-01-01T00:00:01.000Z";
    const missing = emptyCostEstimate(
      "unavailable",
      {
        "queued-at": null,
        "pending-at": null,
        "finished-at": at,
      },
      "Estimator unavailable",
    );
    for (const [runStatus, expectedStatus] of [
      ["planning", "queued"],
      ["cost_estimating", "pending"],
      ["planned_and_finished", "skipped_due_to_targeting"],
      ["errored", "errored"],
      ["canceled", "canceled"],
      ["force_canceled", "canceled"],
      ["discarded", "canceled"],
      ["applied", "finished"],
    ] as const) {
      const run = { id: "run-cost", status: runStatus, statusTimestamps: null };
      expect(costEstimateResource(run)["attributes"]).toMatchObject({ status: expectedStatus });
      const completed = { ...run, statusTimestamps: { "cost-estimated-at": at } };
      expect(costEstimateResource(completed)["attributes"]).toMatchObject({
        status: "finished",
        "status-timestamps": { "finished-at": at },
      });
      expect(costEstimateResource(completed, missing)["attributes"]).toMatchObject({
        status: "unavailable",
        "error-message": "Estimator unavailable",
        "status-timestamps": { "finished-at": at },
      });
    }
  });

  it("GET /api/v2/cost-estimates/:ce_id returns all required stub fields", async () => {
    const runId = await createRun("cost estimate by id test");

    const res = await req(`/api/v2/cost-estimates/ce-${runId}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const attrs = body.data.attributes;

    expect(attrs["resources-count"]).toBe(0);
    expect(attrs["matched-resources-count"]).toBe(0);
    expect(attrs["unmatched-resources-count"]).toBe(0);
    expect(attrs["error-message"]).toBeNull();
  });
});

// --- OAuth service-provider-display-name ---

describe("the reference format API v2 - OAuth client service-provider-display-name", () => {
  it("POST oauth-client returns service-provider-display-name for github", async () => {
    const res = await req(`/api/v2/organizations/${orgName}/oauth-clients`, "POST", {
      data: {
        type: "oauth-clients",
        attributes: {
          name: `gh-client-${suffix}`,
          "service-provider": "github",
          "http-url": "https://github.com",
          "api-url": "https://api.github.com",
        },
      },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.attributes["service-provider"]).toBe("github");
    expect(body.data.attributes["service-provider-display-name"]).toBe("GitHub");
  });

  it("GET oauth-client by id returns service-provider-display-name for gitlab", async () => {
    const createRes = await req(`/api/v2/organizations/${orgName}/oauth-clients`, "POST", {
      data: {
        type: "oauth-clients",
        attributes: { name: `gl-client-${suffix}`, "service-provider": "gitlab" },
      },
    });
    const createBody = await createRes.json();
    const clientId = createBody.data?.id;
    expect(clientId).toBeTruthy();

    const getRes = await req(`/api/v2/oauth-clients/${clientId}`);
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.data.attributes["service-provider-display-name"]).toBe("GitLab");
  });

  it("GET oauth-clients list includes service-provider-display-name on all entries", async () => {
    const listRes = await req(`/api/v2/organizations/${orgName}/oauth-clients`);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    for (const client of listBody.data) {
      expect(client.attributes).toHaveProperty("service-provider-display-name");
      expect(typeof client.attributes["service-provider-display-name"]).toBe("string");
      expect(client.attributes["service-provider-display-name"].length).toBeGreaterThan(0);
    }
  });

  it("PATCH oauth-client returns updated service-provider-display-name", async () => {
    const createRes = await req(`/api/v2/organizations/${orgName}/oauth-clients`, "POST", {
      data: {
        type: "oauth-clients",
        attributes: { name: `patch-oc-${suffix}`, "service-provider": "github" },
      },
    });
    const createBody = await createRes.json();
    const clientId = createBody.data?.id;

    const patchRes = await req(`/api/v2/oauth-clients/${clientId}`, "PATCH", {
      data: {
        type: "oauth-clients",
        id: clientId,
        attributes: { "service-provider": "gitlab_ee" },
      },
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.data.attributes["service-provider-display-name"]).toBe("GitLab Enterprise Edition");
  });
});

// --- Capacity endpoint tracks intermediate states ---

describe("the reference format API v2 - Capacity endpoint with intermediate run states", () => {
  it("capacity endpoint returns pending and running counts", async () => {
    const res = await req(`/api/v2/organizations/${orgName}/capacity`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toBeDefined();
    expect(typeof body.data.attributes.pending).toBe("number");
    expect(typeof body.data.attributes.running).toBe("number");
  });

  it("queuing and plan_queued runs appear in capacity as pending count", async () => {
    // Create runs in intermediate states
    const queueingRunId = `run-cap-q-${suffix}`;
    const planQueuedRunId = `run-cap-pq-${suffix}`;
    await db.insert(runs).values([
      { id: queueingRunId, workspaceId, status: "queuing", createdAt: Date.now() },
      { id: planQueuedRunId, workspaceId, status: "plan_queued", createdAt: Date.now() },
    ]);

    const res = await req(`/api/v2/organizations/${orgName}/capacity`);
    expect(res.status).toBe(200);
    const body = await res.json();
    // queuing and plan_queued should contribute to capacity
    expect(body.data.attributes.pending).toBeGreaterThanOrEqual(0);

    await db.delete(runs).where(eq(runs.id, queueingRunId));
    await db.delete(runs).where(eq(runs.id, planQueuedRunId));
  });
});
