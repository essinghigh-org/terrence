import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import * as fc from "fast-check";
import { eq, inArray } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { DURABLE_MAX_ATTEMPTS, claimDurableJob, runDurableJobForTests } from "../../src/lib/durable-jobs";
import { runPlanExplanationJob } from "../../src/lib/plan-explainer-worker";
import {
  adminSettings,
  agentJobs,
  agentPools,
  apiTokens,
  auditLogs,
  policySets,
  policySetWorkspaces,
  runComments,
  durableJobs,
  logs,
  runExplanations,
  runs,
  users,
  workspaces,
} from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { cleanupSeed, persistSeed, seedOrg, request as contractRequest, jsonHeaders } from "./compat_contract_helpers";
import {
  getSettings,
  invalidateSettingsCache,
  normalizePlanExplainerBaseUrl,
  resolvePlanExplainerSettings,
} from "../../src/lib/settings";
import {
  inMaintenanceWindow,
  maintenanceSchedule,
  maintenanceWindowsBlockApply,
  type MaintenanceWindow,
} from "../../src/lib/operations";
import { deletePlanJsonArtifact, writePlanJsonArtifact } from "../../src/lib/plan-json";
import { resetModelCatalogCache, parseModelCatalog } from "../../src/lib/model-catalog";
import { decryptSecret, isEncryptedSecret } from "../../src/lib/secrets";

// Seed for the explainer provider/model catalog endpoints (keeps the API
// tests hermetic: no live models.dev fetch, deterministic openrouter entry).
const CATALOG_SEED = JSON.stringify({
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    api: "https://openrouter.ai/api/v1",
    models: {
      "anthropic/claude-sonnet-4.5": {
        id: "anthropic/claude-sonnet-4.5",
        name: "Claude Sonnet 4.5",
        reasoning: true,
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 200000, output: 64000 },
      },
      "openai/gpt-5": {
        id: "openai/gpt-5",
        name: "GPT-5",
        modalities: { input: ["text"], output: ["text"] },
        limit: { context: 400000 },
      },
      "some/image-only": {
        id: "some/image-only",
        name: "Image Only",
        modalities: { input: ["text"], output: ["image"] },
      },
    },
  },
  groq: {
    id: "groq",
    name: "Groq",
    models: {
      "llama-3.3-70b-versatile": {
        id: "llama-3.3-70b-versatile",
        name: "Llama 3.3 70B Versatile",
        modalities: { input: ["text"], output: ["text"] },
        limit: { context: 131072 },
      },
    },
  },
});

const seed = seedOrg("ops");
const { suffix, token, orgId, orgName } = seed;
const adminUserId = `ops-admin-${suffix}`;
const adminToken = `ops-admin-token-${suffix}`;
const workspaceId = `ws-ops-${suffix}`;
const planRunId = `ops-plan-run-${suffix}`;
const webhookRunId = `ops-webhook-run-${suffix}`;
const explainerRunId = `ops-explainer-run-${suffix}`;
const agentPoolId = `pool-ops-${suffix}`;

function request(
  path: string,
  method = "GET",
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return app.handle(
    new Request(`http://terrence.test${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

async function applyThroughMcp(id: string, comment?: string) {
  const response = await contractRequest("/mcp", {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "apply_run", arguments: { run_id: id, comment } },
    }),
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.error).toBeUndefined();
  return body.result.structuredContent;
}

async function setSettings(group: string, values: Record<string, unknown>): Promise<void> {
  await db
    .insert(adminSettings)
    .values({ id: group, values, updatedAt: Date.now() })
    .onConflictDoUpdate({ target: adminSettings.id, set: { values, updatedAt: Date.now() } });
  invalidateSettingsCache();
}

beforeAll(async () => {
  // Seed the explainer provider catalog so endpoint tests never touch the network.
  resetModelCatalogCache({ fetchedAt: Date.now(), providers: parseModelCatalog(CATALOG_SEED) });

  await persistSeed(seed);
  await db.insert(users).values({ id: adminUserId, username: adminUserId, passwordHash: "unused", isSiteAdmin: true });
  await db.insert(apiTokens).values({
    id: `ops-admin-token-id-${suffix}`,
    token: hashAuthenticationToken(adminToken),
    userId: adminUserId,
  });

  // Confirmations enqueue an agent job, so no local apply can start.
  await db.insert(agentPools).values({ id: agentPoolId, orgId, name: "operations", organizationScoped: true });
  const planWorkspace = `ws-plan-${suffix}`;
  const webhookWorkspace = `ws-webhook-${suffix}`;
  await db.insert(workspaces).values([
    { id: planWorkspace, orgId, name: "scheduled", executionMode: "agent", agentPoolId },
    { id: webhookWorkspace, orgId, name: "approval", executionMode: "agent", agentPoolId },
    { id: workspaceId, orgId, name: "explanations" },
  ]);
  await db.insert(runs).values([
    { id: webhookRunId, workspaceId: webhookWorkspace, status: "planned", createdAt: Date.now() },
    { id: planRunId, workspaceId: planWorkspace, status: "planned", createdAt: Date.now() },
    { id: explainerRunId, workspaceId, status: "planned", createdAt: Date.now() },
  ]);
});

afterAll(async () => {
  await db
    .delete(adminSettings)
    .where(inArray(adminSettings.id, ["approval-webhook", "maintenance-windows", "plan-explainer", "logging"]));
  invalidateSettingsCache();
  await cleanupSeed(seed);
  await db.delete(apiTokens).where(eq(apiTokens.userId, adminUserId));
  await db.delete(users).where(eq(users.id, adminUserId));
});

it("paginates simultaneous timeline events in execution order without treating the state serial as a date", async () => {
  const id = `run-timeline-${suffix}`;
  const plan = "2026-08-24T20:40:00.000Z";
  const apply = "2026-08-24T20:41:00.000Z";
  await db.insert(runs).values({
    id,
    workspaceId,
    status: "applied",
    createdAt: Date.parse(plan),
    statusTimestamps: {
      "applied-at": apply,
      "planned-at": plan,
      "applying-at": apply,
      "planning-at": plan,
      "input-state-serial": "1346",
    },
  });
  const events = [];
  for (const number of [1, 2]) {
    const response = await request(`/api/v2/runs/${id}/timeline?page[number]=${number}&page[size]=2`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: { attributes: { status: string } }[];
      meta: { "event-count": number };
    };
    events.push(...body.data.map((event) => event.attributes.status));
    expect(body.meta["event-count"]).toBe(4);
  }
  expect(events).toEqual(["planning", "planned", "applying", "applied"]);
});

describe("maintenance windows (21.6)", () => {
  it("matches same-day windows and respects time boundaries", () => {
    const window: MaintenanceWindow = {
      days: [1, 2, 3], // Mon-Wed
      "start-time": "09:00",
      "end-time": "17:00",
      timezone: "UTC",
    };
    // 2026-08-11 is a Tuesday, 12:00 UTC.
    const inside = new Date("2026-08-11T12:00:00Z");
    expect(inMaintenanceWindow(window, inside)).toBe(true);
    // 08:59 is just before the window.
    expect(inMaintenanceWindow(window, new Date("2026-08-11T08:59:00Z"))).toBe(false);
    // 17:00 is the exclusive end.
    expect(inMaintenanceWindow(window, new Date("2026-08-11T17:00:00Z"))).toBe(false);
    // Sunday is not in the day list.
    expect(inMaintenanceWindow(window, new Date("2026-08-09T12:00:00Z"))).toBe(false);
  });

  it("handles overnight windows spanning midnight", () => {
    const window: MaintenanceWindow = {
      days: [3], // Wednesday
      "start-time": "22:00",
      "end-time": "02:00",
      timezone: "UTC",
    };
    // Wednesday 23:00 is inside the Wednesday slice.
    expect(inMaintenanceWindow(window, new Date("2026-08-12T23:00:00Z"))).toBe(true);
    // Thursday 01:00 is inside the spillover slice (Thursday is the day after Wednesday).
    expect(inMaintenanceWindow(window, new Date("2026-08-13T01:00:00Z"))).toBe(true);
    // Thursday 03:00 is past the end.
    expect(inMaintenanceWindow(window, new Date("2026-08-13T03:00:00Z"))).toBe(false);
    // Tuesday 23:00: Wednesday's window has not started yet.
    expect(inMaintenanceWindow(window, new Date("2026-08-11T23:00:00Z"))).toBe(false);
  });

  it("blocks only when enabled and outside every configured window", () => {
    const now = new Date("2026-08-11T12:00:00Z"); // Tuesday noon
    const window: MaintenanceWindow = { days: [2], "start-time": "09:00", "end-time": "17:00", timezone: "UTC" };
    expect(maintenanceWindowsBlockApply({ enabled: false, windows: [window] }, now)).toBe(false);
    expect(maintenanceWindowsBlockApply({ enabled: true, windows: [] }, now)).toBe(false);
    expect(maintenanceWindowsBlockApply({ enabled: true, windows: [window] }, now)).toBe(false);
    const otherDay = { days: [0], "start-time": "09:00", "end-time": "17:00", timezone: "UTC" };
    expect(maintenanceWindowsBlockApply({ enabled: true, windows: [otherDay] }, now)).toBe(true);
  });

  it.each([
    // The scan starts on the next whole UTC minute. A skipped interval
    // can open at the transition, disappear for the week, or hit the bound.
    ["America/New_York", "2026-03-08T06:59:43Z", "02:10", "03:01", "2026-03-08T07:00:00.000Z"],
    ["America/New_York", "2026-03-08T06:59:43Z", "02:10", "03:00", "2026-03-15T06:10:00.000Z"],
    ["America/New_York", "2026-03-03T06:59:43Z", "02:10", "03:00", null],
    ["America/New_York", "2026-11-01T05:50:00Z", "01:15", "01:20", "2026-11-01T06:15:00.000Z"],
    ["Australia/Lord_Howe", "2026-04-04T14:46:05Z", "01:35", "01:45", "2026-04-04T15:05:00.000Z"],
    ["Asia/Kathmandu", "2026-08-08T18:14:59Z", "00:00", "00:00", "2026-08-08T18:15:00.000Z"],
    ["Invalid/Timezone", "2026-08-08T23:59:59Z", "00:00", "00:01", "2026-08-09T00:00:00.000Z"],
  ] as const)(
    "previews %s from %s with a Sunday start at %s and end at %s",
    (timezone, instant, start, end, expected) => {
      const window = { days: [0], "start-time": start, "end-time": end, timezone };
      const settings = { enabled: true, windows: [window] };
      expect(maintenanceSchedule(settings, new Date(instant))).toEqual({
        active: false,
        nextEligibleAt: expected,
        timezone,
      });
      if (expected !== null) expect(maintenanceWindowsBlockApply(settings, new Date(expected))).toBe(false);
    },
  );

  it("previews the first minute accepted by the apply gate across competing windows", () => {
    const clock = (date: Date): string => date.toISOString().slice(11, 16);
    const minute = 60_000;
    fc.assert(
      fc.property(
        fc.constantFrom("2026-03-08T07:00:00Z", "2026-11-01T06:00:00Z", "2026-12-13T00:00:00Z"),
        fc.integer({ min: 1, max: 90 * minute }),
        fc.integer({ min: 1, max: 90 }),
        fc.integer({ min: 1, max: 180 }),
        (boundary, beforeMs, delay, start) => {
          const now = new Date(Date.parse(boundary) - beforeMs);
          const opening = new Date(now.getTime() + delay * minute);
          const localStart = new Date(start * minute);
          const windows = [
            {
              days: [0, 6],
              "start-time": clock(localStart),
              "end-time": clock(new Date((start + 15) * minute)),
              timezone: "America/New_York",
            },
            {
              days: [opening.getUTCDay()],
              "start-time": clock(opening),
              "end-time": clock(new Date(opening.getTime() + minute)),
              timezone: "UTC",
            },
          ];
          const settings = { enabled: true, windows };
          const preview = maintenanceSchedule(settings, now);
          expect(preview.active).toBe(!maintenanceWindowsBlockApply(settings, now));
          // The UTC window guarantees a match within 90 minutes. Probe the
          // real gate at every earlier minute to catch any skipped opening.
          let candidate = now;
          while (candidate <= opening && maintenanceWindowsBlockApply(settings, candidate)) {
            candidate = new Date((Math.floor(candidate.getTime() / minute) + 1) * minute);
          }
          expect(candidate.getTime()).toBeLessThanOrEqual(opening.getTime());
          expect(preview.nextEligibleAt).toBe(candidate.toISOString());
          expect(maintenanceSchedule({ enabled: true, windows: windows.reverse() }, now).nextEligibleAt).toBe(
            preview.nextEligibleAt,
          );
        },
      ),
      { seed: 216 },
    );
  });

  it("does not invent an opening from a disabled, empty or malformed schedule", () => {
    const now = new Date("2026-08-11T12:00:00Z");
    const valid = { days: [2], "start-time": "10:00", "end-time": "14:00" };
    for (const settings of [
      { enabled: false, windows: [valid] },
      { enabled: true, windows: [] },
      { enabled: true, windows: [null, {}, { ...valid, days: [7] }, { ...valid, "start-time": "24:00" }] },
    ]) {
      expect(maintenanceSchedule(settings, now)).toEqual({ active: false, nextEligibleAt: null, timezone: null });
    }
  });

  it("queues the apply only after the maintenance restriction is lifted", async () => {
    await setSettings("approval-webhook", { enabled: false });
    // Several days away so a UTC date change during the test cannot open the gate.
    const later = (new Date().getUTCDay() + 3) % 7;
    await setSettings("maintenance-windows", {
      enabled: true,
      windows: [{ days: [later], "start-time": "00:00", "end-time": "23:59", timezone: "UTC" }],
    });
    const apply = () =>
      request(`/api/v2/runs/${planRunId}/actions/apply`, "POST", {
        data: { type: "runs", attributes: {} },
      });
    const blocked = await apply();
    expect(blocked.status).toBe(409);
    const detail = (await blocked.json()).errors[0].detail;
    expect(detail).toContain("maintenance");
    expect(await applyThroughMcp(planRunId)).toEqual({ error: { category: "invalid_request", message: detail } });
    expect(await db.query.runs.findFirst({ where: eq(runs.id, planRunId) })).toMatchObject({ status: "planned" });
    expect(await db.query.agentJobs.findFirst({ where: eq(agentJobs.runId, planRunId) })).toBeUndefined();

    await setSettings("maintenance-windows", { enabled: false, windows: [] });
    expect((await apply()).status).toBe(202);
    expect(await db.query.agentJobs.findMany({ where: eq(agentJobs.runId, planRunId) })).toMatchObject([
      { phase: "apply", status: "queued", agentPoolId },
    ]);
  });
});

describe("external approval webhook", () => {
  const secret = "test-secret";
  const webhook = (action: string, key?: string) => {
    const payload = JSON.stringify({ run: webhookRunId, action });
    const headers = new Headers({ "Content-Type": "application/json" });
    if (key) headers.set("X-Terrence-Signature", createHmac("sha256", key).update(payload).digest("hex"));
    return app.handle(
      new Request("http://terrence.test/api/v2/webhooks/run-approval", {
        method: "POST",
        headers,
        body: payload,
      }),
    );
  };

  it("rejects direct applies, invalid signatures and invalid actions, then queues a signed confirmation once", async () => {
    await setSettings("maintenance-windows", { enabled: false, windows: [] });
    await setSettings("approval-webhook", { enabled: true, secret, url: null });
    const response = await request(`/api/v2/runs/${webhookRunId}/actions/apply`, "POST", {
      data: { type: "runs", attributes: {} },
    });
    expect(response.status).toBe(409);
    const detail = (await response.json()).errors[0].detail;
    expect(detail).toContain("external");
    expect(await applyThroughMcp(webhookRunId)).toEqual({ error: { category: "invalid_request", message: detail } });
    expect((await webhook("confirm")).status).toBe(401);
    expect((await webhook("confirm", "another-secret")).status).toBe(401);
    expect((await webhook("approve", secret)).status).toBe(422);
    const jobs = () => db.query.agentJobs.findMany({ where: eq(agentJobs.runId, webhookRunId) });
    expect(await jobs()).toEqual([]);

    const target = eq(workspaces.id, `ws-webhook-${suffix}`);
    await db.update(workspaces).set({ locked: true, lockedReason: "Maintenance" }).where(target);
    const locked = await webhook("confirm", secret);
    expect(locked.status).toBe(409);
    expect((await locked.json()).errors[0].detail).toContain("locked");
    expect(await jobs()).toEqual([]);
    await db.update(workspaces).set({ locked: false, lockedReason: null }).where(target);
    const confirmed = await webhook("confirm", secret);
    expect(confirmed.status).toBe(200);
    expect((await confirmed.json()).data).toMatchObject({ id: webhookRunId, attributes: { status: "apply_queued" } });
    expect((await webhook("confirm", secret)).status).toBe(409);
    expect(await jobs()).toMatchObject([{ phase: "apply", status: "queued", agentPoolId }]);
    expect(await db.query.runs.findFirst({ where: eq(runs.id, webhookRunId) })).toMatchObject({
      status: "apply_queued",
    });
  });
});

it("checks the same policy generation and agent pool on MCP and API confirmation, then records one decision", async () => {
  await setSettings("approval-webhook", { enabled: false });
  await setSettings("maintenance-windows", { enabled: false, windows: [] });
  const id = `review-${suffix}`;
  const ws = `ws-review-${suffix}`;
  const pool = `pool-review-${suffix}`;
  const policy = `set-review-${suffix}`;
  await db.insert(agentPools).values({ id: pool, orgId, name: pool, organizationScoped: false });
  await db.insert(workspaces).values({ id: ws, orgId, name: ws, executionMode: "agent", agentPoolId: pool });
  await db
    .insert(runs)
    .values({ id, workspaceId: ws, status: "planned_and_saved", savePlan: true, createdAt: Date.now() });
  const jobs = () => db.query.agentJobs.findMany({ where: eq(agentJobs.runId, id) });
  const verifyBlocked = async (reason: string) => {
    const blocked = await request(`/api/v2/runs/${id}/actions/apply`, "POST");
    expect(blocked.status).toBe(409);
    const message = (await blocked.json()).errors[0].detail;
    expect(message).toContain(reason);
    expect(await applyThroughMcp(id, "Do not record a rejected approval")).toEqual({
      error: { category: "invalid_request", message },
    });
    expect(await jobs()).toEqual([]);
    expect(await db.query.runs.findFirst({ where: eq(runs.id, id) })).toMatchObject({ status: "planned_and_saved" });
  };
  await verifyBlocked("agent pool");
  await db.update(agentPools).set({ organizationScoped: true }).where(eq(agentPools.id, pool));
  await db.insert(policySets).values({ id: policy, orgId, name: policy, kind: "sentinel" });
  await db.insert(policySetWorkspaces).values({ id: policy, policySetId: policy, workspaceId: ws });
  await verifyBlocked("policy");
  await db.delete(policySets).where(eq(policySets.id, policy));
  expect(await applyThroughMcp(id, " Approved after review ")).toEqual({ id, status: "apply_queued" });
  expect((await request(`/api/v2/runs/${id}/actions/apply`, "POST")).status).toBe(409);
  expect(await jobs()).toMatchObject([{ phase: "apply", status: "queued", agentPoolId: pool }]);
  expect(await db.query.runComments.findMany({ where: eq(runComments.runId, id) })).toMatchObject([
    { body: "Approved after review", userId: seed.userId },
  ]);
  const audit = await db.query.auditLogs.findMany({ where: eq(auditLogs.resourceId, id) });
  expect(audit.filter((entry) => entry.action === "apply")).toMatchObject([
    { userId: seed.userId, details: { source: "mcp", fromStatus: "planned_and_saved", toStatus: "apply_queued" } },
  ]);
});

describe("AI plan explainer (21.2)", () => {
  it("normalizes a full completion endpoint into an optional base URL", async () => {
    expect(normalizePlanExplainerBaseUrl("https://api.example.com/v1/chat/completions")).toBe(
      "https://api.example.com/v1",
    );
    expect(normalizePlanExplainerBaseUrl("file:///etc/passwd")).toBeNull();
    const resolved = await resolvePlanExplainerSettings({
      enabled: true,
      provider: "openrouter",
      "base-url": null,
      model: "openai/gpt-5",
    });
    expect(resolved?.["base-url"]).toBe("https://openrouter.ai/api/v1");
  });

  it("exposes capabilities.plan-explainer=false on the org resource when disabled", async () => {
    await setSettings("plan-explainer", { enabled: false, "endpoint-url": null, "api-key": null, model: null });
    const response = await request(`/api/v2/organizations/${orgName}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { attributes: { capabilities: Record<string, boolean> } } };
    expect(body.data.attributes.capabilities["plan-explainer"]).toBe(false);
  });

  it("exposes capabilities.plan-explainer=true on the org resource when configured", async () => {
    await setSettings("plan-explainer", {
      enabled: true,
      "endpoint-url": "http://127.0.0.1:1/v1/chat/completions",
      "api-key": null,
      model: "test-model",
    });
    const response = await request(`/api/v2/organizations/${orgName}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { attributes: { capabilities: Record<string, boolean> } } };
    expect(body.data.attributes.capabilities["plan-explainer"]).toBe(true);
  });

  it("returns 404 when the feature is disabled", async () => {
    await setSettings("plan-explainer", { enabled: false, "endpoint-url": null, "api-key": null, model: null });
    const response = await request(`/api/v2/runs/${explainerRunId}/explain`, "POST", {});
    expect(response.status).toBe(404);
  });

  it("returns 409 when no plan JSON artifact exists", async () => {
    await setSettings("plan-explainer", {
      enabled: true,
      "endpoint-url": "http://127.0.0.1:1/v1/chat/completions",
      "api-key": null,
      model: "test-model",
    });
    const response = await request(`/api/v2/runs/${explainerRunId}/explain`, "POST", {});
    expect(response.status).toBe(409);
    const body = (await response.json()) as { errors: { detail: string }[] };
    expect(body.errors[0]?.detail ?? "").toContain("plan JSON");
  });
});

describe("AI run explainer caching, kinds, and streaming (21.2)", () => {
  const cacheRunId = `ops-explain-cache-${suffix}`;
  const applyRunId = `ops-explain-apply-${suffix}`;
  let upstream: ReturnType<typeof Bun.serve> | undefined;
  let upstreamMode: "json" | "sse" | "failure" = "json";
  const upstreamBodies: {
    stream: boolean;
    model: string;
    messages: { content: string }[];
  }[] = [];
  const jobIds = new Set<string>();
  const planAnswer = "The plan adds one instance and leaves existing resources untouched.";
  const applyAnswer = "Choose an instance type supported in the selected region.";

  async function configureExplainer(model = "test-model", effort = "xhigh") {
    await setSettings("plan-explainer", {
      enabled: true,
      provider: "openrouter",
      "base-url": new URL("/v1", upstream!.url).href,
      model,
      "reasoning-effort": effort,
    });
  }

  beforeAll(async () => {
    await db.insert(runs).values([
      {
        id: cacheRunId,
        workspaceId,
        status: "planned",
        createdAt: Date.now() - 8_000,
      },
      {
        id: applyRunId,
        workspaceId,
        status: "errored",
        createdAt: Date.now() - 6_000,
        statusTimestamps: { "applying-at": new Date(Date.now() - 5_000).toISOString() },
      },
    ]);
    await db.insert(logs).values({
      id: `ops-explain-apply-log-${suffix}`,
      runId: applyRunId,
      phase: "apply",
      outputText: "aws_instance.web: Error creating instance: InvalidParameterValue: unsupported instance type",
      createdAt: Date.now() - 4_000,
    });
    await writePlanJsonArtifact(cacheRunId, {
      format_version: "1.2",
      resource_changes: [
        { address: "aws_instance.web", mode: "managed", change: { actions: ["create"], after: { ami: "ami-123" } } },
      ],
    });
    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request: Request): Promise<Response> {
        const body = await request.json();
        upstreamBodies.push(body);
        if (upstreamMode === "failure") return new Response("private provider details", { status: 503 });
        if (upstreamMode === "sse") {
          const encoder = new TextEncoder();
          const chunks = [
            { choices: [{ delta: { role: "assistant" } }] },
            { choices: [{ delta: { reasoning_content: "First I inspect the diff." } }] },
            { choices: [{ delta: { reasoning_content: " Then I check counts." } }] },
            { choices: [{ delta: { content: "The plan adds one instance. " } }] },
            { choices: [{ delta: { content: "No existing resources change." } }] },
          ];
          const stream = new ReadableStream<Uint8Array>({
            start(controller: ReadableStreamDefaultController<Uint8Array>) {
              for (const chunk of chunks) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
              }
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream" } });
        }
        const content =
          body.model === "replacement-model"
            ? "Review the updated instance settings."
            : body.messages[0].content.includes("InvalidParameterValue")
              ? applyAnswer
              : planAnswer;
        return Response.json({
          choices: [{ message: { reasoning_content: "Private reasoning", content } }],
        });
      },
    });
  });

  beforeEach(async () => {
    upstreamBodies.length = 0;
    upstreamMode = "json";
    await configureExplainer();
  });

  afterEach(async () => {
    if (jobIds.size > 0) await db.delete(durableJobs).where(inArray(durableJobs.id, [...jobIds]));
    jobIds.clear();
    await db.delete(runExplanations).where(inArray(runExplanations.runId, [cacheRunId, applyRunId]));
  });

  afterAll(async () => {
    await upstream?.stop(true);
    await deletePlanJsonArtifact(cacheRunId);
    await setSettings("plan-explainer", { enabled: false, "endpoint-url": null, "api-key": null, model: null });
  });

  async function queue(runId: string, kind: "plan" | "apply", refresh = false): Promise<string> {
    const response = await request(`/api/v2/runs/${runId}/explain`, "POST", {
      data: { type: "plan-explanations", attributes: { kind, refresh } },
    });
    expect(response.status).toBe(202);
    const { data } = await response.json();
    expect(data).toMatchObject({ id: runId, type: "plan-explanations", attributes: { kind, status: "queued" } });
    const jobId = data.attributes["job-id"] as string;
    expect(jobId).toBeString();
    jobIds.add(jobId);
    return jobId;
  }

  // Drive the production handler at its scheduled time. Background polling is disabled in tests.
  async function processExplanation(jobId: string) {
    const queued = await db.query.durableJobs.findFirst({ where: eq(durableJobs.id, jobId) });
    expect(queued?.status).toBe("queued");
    const job = await claimDurableJob("explainer-worker", ["plan-explanation"], queued!.runAfter);
    expect(job?.id).toBe(jobId);
    await runDurableJobForTests(job!, runPlanExplanationJob);
  }

  it("deduplicates repeated plan requests, then replays the worker's answer as JSON and SSE", async () => {
    const path = `/api/v2/runs/${cacheRunId}/explain`;
    const jobId = await queue(cacheRunId, "plan");
    expect(await queue(cacheRunId, "plan")).toBe(jobId);
    const pending = await request(path);
    expect(pending.status).toBe(200);
    expect((await pending.json()).data.attributes).toMatchObject({ status: "queued", "job-id": jobId });
    expect(upstreamBodies).toHaveLength(0);
    await processExplanation(jobId);
    expect(upstreamBodies[0]).toMatchObject({
      stream: false,
      model: "test-model",
      reasoning: { effort: "xhigh" },
    });
    expect(upstreamBodies[0]).not.toHaveProperty("reasoning_effort");
    expect(upstreamBodies[0]).not.toHaveProperty("max_tokens");
    expect(upstreamBodies[0]?.messages[0]?.content).toContain("aws_instance.web");

    const cached = await request(path, "POST", {});
    expect(cached.status).toBe(200);
    expect((await cached.json()).data.attributes).toMatchObject({
      kind: "plan",
      cached: true,
      model: "test-model",
      "reasoning-effort": "xhigh",
      explanation: planAnswer,
    });
    const stream = await request(path, "POST", {
      data: { type: "plan-explanations", attributes: { stream: true } },
    });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const text = await stream.text();
    expect(text).toContain("event: content");
    expect(text).toContain(planAnswer);
    expect(text).toContain('"cached":true');
    expect(text).not.toContain("Private reasoning");
    expect(upstreamBodies).toHaveLength(1);
  });

  it("keeps the original apply answer across model changes until a refresh completes", async () => {
    const path = `/api/v2/runs/${applyRunId}/explain?kind=apply`;
    const missing = await request(path);
    expect(missing.status).toBe(404);
    expect((await missing.json()).errors[0].detail).toContain("POST");
    await processExplanation(await queue(applyRunId, "apply"));
    expect(upstreamBodies[0]?.messages[0]?.content).toContain("InvalidParameterValue");
    await configureExplainer("replacement-model", "low");
    const cached = await request(path, "POST", {
      data: { type: "plan-explanations", attributes: { kind: "apply" } },
    });
    expect(cached.status).toBe(200);
    expect((await cached.json()).data.attributes).toMatchObject({
      kind: "apply",
      cached: true,
      model: "test-model",
      explanation: applyAnswer,
    });
    expect(upstreamBodies).toHaveLength(1);
    await processExplanation(await queue(applyRunId, "apply", true));
    const updated = await request(path);
    expect(updated.status).toBe(200);
    expect((await updated.json()).data.attributes).toMatchObject({
      kind: "apply",
      cached: true,
      model: "replacement-model",
      explanation: "Review the updated instance settings.",
    });
    expect(upstreamBodies).toHaveLength(2);
    expect(upstreamBodies[1]).toMatchObject({ model: "replacement-model", reasoning: { effort: "low" } });
    const stored = await db.query.runExplanations.findMany({ where: eq(runExplanations.runId, applyRunId) });
    expect(stored).toHaveLength(1);
    expect(stored[0]?.thinking).toBeNull();
  });

  it("reports provider failure after the worker exhausts retries without changing the planned run", async () => {
    upstreamMode = "failure";
    const jobId = await queue(cacheRunId, "plan");
    for (let attempt = 0; attempt < DURABLE_MAX_ATTEMPTS; attempt++) await processExplanation(jobId);
    expect(upstreamBodies).toHaveLength(DURABLE_MAX_ATTEMPTS);
    const failed = await request(`/api/v2/runs/${cacheRunId}/explain`);
    expect(failed.status).toBe(502);
    const body = await failed.json();
    expect(body.errors[0].detail).toContain("503");
    expect(JSON.stringify(body)).not.toContain("private provider details");
    const run = await db.query.runs.findFirst({ where: eq(runs.id, cacheRunId), columns: { status: true } });
    expect(run?.status).toBe("planned");
  });

  it("rejects an invalid kind with 422", async () => {
    const response = await request(`/api/v2/runs/${cacheRunId}/explain`, "POST", {
      data: { type: "plan-explanations", attributes: { kind: "destroy" } },
    });
    expect(response.status).toBe(422);
  });

  it("returns 409 for an apply explanation when the run has no apply log", async () => {
    const response = await request(`/api/v2/runs/${cacheRunId}/explain`, "POST", {
      data: { type: "plan-explanations", attributes: { kind: "apply" } },
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { errors: { detail: string }[] };
    expect(body.errors[0]?.detail ?? "").toContain("apply log");
  });

  it("streams transient thinking and persists only the answer", async () => {
    upstreamMode = "sse";
    const response = await request(`/api/v2/runs/${applyRunId}/explain`, "POST", {
      data: { type: "plan-explanations", attributes: { kind: "apply", stream: true, refresh: true } },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    expect(text).toContain("event: meta");
    expect(text).toContain("event: thinking");
    expect(text).toContain("First I inspect the diff.");
    expect(text).toContain('"reasoning-effort":"xhigh"');
    expect(text).toContain("event: content");
    const streamedContent = text
      .split("event: content\ndata: ")
      .slice(1)
      .map((event) => (JSON.parse(event.split("\n\n", 1)[0] ?? "{}") as { text?: string }).text ?? "")
      .join("");
    expect(streamedContent).toContain("The plan adds one instance.");
    expect(text).toContain("event: done");
    expect(text).not.toContain("event: error");
    expect(upstreamBodies).toHaveLength(1);
    // Streaming requests carry stream: true, the configured model, and a
    // prompt over the stored apply log tail.
    expect(upstreamBodies[0]?.stream).toBe(true);
    expect(upstreamBodies[0]?.model).toBe("test-model");
    expect(upstreamBodies[0]).not.toHaveProperty("max_tokens");
    expect(upstreamBodies[0]).toMatchObject({ reasoning: { effort: "xhigh" } });
    expect(upstreamBodies[0]).not.toHaveProperty("reasoning_effort");
    expect(upstreamBodies[0]?.messages[0]?.content).toContain("apply failed");
    expect(upstreamBodies[0]?.messages[0]?.content).toContain("troubleshooting steps");
    expect(upstreamBodies[0]?.messages[0]?.content).toContain("InvalidParameterValue");

    // Reasoning was streamed to the caller but is intentionally not cached.
    const cached = await request(`/api/v2/runs/${applyRunId}/explain?kind=apply`, "GET");
    const cachedBody = (await cached.json()) as { data: { attributes: { explanation: string } } };
    expect(cachedBody.data.attributes.explanation).toContain("No existing resources change.");
    const [stored] = await db
      .select({ thinking: runExplanations.thinking })
      .from(runExplanations)
      .where(eq(runExplanations.runId, applyRunId));
    expect(stored?.thinking).toBeNull();
  });
});

describe("admin operations settings surface", () => {
  it("rejects non-admins with 404", async () => {
    const response = await request("/api/v2/admin/operations-settings");
    expect(response.status).toBe(404);
  });

  it("lets a site admin read and update the three groups", async () => {
    await setSettings("approval-webhook", { enabled: false, url: null, secret: null });
    await setSettings("maintenance-windows", { enabled: false, windows: [] });
    await setSettings("plan-explainer", { enabled: false, "endpoint-url": null, "api-key": null, model: null });
    const read = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings", {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
    );
    expect(read.status).toBe(200);
    const body = (await read.json()) as {
      data: {
        attributes: {
          "approval-webhook": { enabled: boolean };
          "maintenance-windows": { enabled: boolean };
          "plan-explainer": { enabled: boolean };
        };
      };
    };
    expect(body.data.attributes["approval-webhook"].enabled).toBe(false);
    expect(body.data.attributes["maintenance-windows"].enabled).toBe(false);
    expect(body.data.attributes["plan-explainer"].enabled).toBe(false);

    const patch = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({
          data: {
            type: "operations-settings",
            attributes: {
              "approval-webhook": { enabled: true, secret: "new-secret", url: "https://service-now.example.com/tf" },
              "maintenance-windows": {
                enabled: true,
                windows: [{ days: [1, 2, 3], "start-time": "22:00", "end-time": "02:00", timezone: "UTC" }],
              },
            },
          },
        }),
      }),
    );
    expect(patch.status).toBe(200);
    const patched = (await patch.json()) as {
      data: {
        attributes: {
          "approval-webhook": { enabled: boolean; "secret-set"?: boolean; secret?: string };
          "maintenance-windows": { enabled: boolean; windows: unknown[] };
        };
      };
    };
    expect(patched.data.attributes["approval-webhook"].enabled).toBe(true);
    expect(patched.data.attributes["approval-webhook"]["secret-set"]).toBe(true);
    expect(patched.data.attributes["approval-webhook"].secret).toBeUndefined();
    expect(patched.data.attributes["maintenance-windows"].enabled).toBe(true);
    expect(patched.data.attributes["maintenance-windows"].windows).toHaveLength(1);
    const storedApproval = await db.query.adminSettings.findFirst({ where: eq(adminSettings.id, "approval-webhook") });
    const storedApprovalSecret = storedApproval?.values["secret"];
    expect(typeof storedApprovalSecret).toBe("string");
    expect(isEncryptedSecret(storedApprovalSecret as string)).toBeTrue();
    expect(await decryptSecret(storedApprovalSecret as string)).toBe("new-secret");
  });

  it("reads legacy plaintext settings and upgrades them on the next write", async () => {
    const original = await db.query.adminSettings.findFirst({ where: eq(adminSettings.id, "approval-webhook") });
    try {
      await setSettings("approval-webhook", {
        enabled: true,
        url: "https://legacy.example.com/approval",
        secret: "legacy-approval-secret",
      });
      expect((await getSettings("approval-webhook"))["secret"]).toBe("legacy-approval-secret");
      const rawBeforeWrite = await db.query.adminSettings.findFirst({
        where: eq(adminSettings.id, "approval-webhook"),
      });
      expect(rawBeforeWrite?.values["secret"]).toBe("legacy-approval-secret");

      const response = await app.handle(
        new Request("http://terrence.test/api/v2/admin/operations-settings", {
          method: "PATCH",
          headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
          body: JSON.stringify({
            data: { type: "operations-settings", attributes: { "approval-webhook": { enabled: true } } },
          }),
        }),
      );
      expect(response.status).toBe(200);
      const rawAfterWrite = await db.query.adminSettings.findFirst({ where: eq(adminSettings.id, "approval-webhook") });
      const storedSecret = rawAfterWrite?.values["secret"];
      expect(typeof storedSecret).toBe("string");
      expect(isEncryptedSecret(storedSecret as string)).toBeTrue();
      expect(await decryptSecret(storedSecret as string)).toBe("legacy-approval-secret");
    } finally {
      if (original === undefined) await db.delete(adminSettings).where(eq(adminSettings.id, "approval-webhook"));
      else
        await db
          .update(adminSettings)
          .set({ values: original.values, updatedAt: original.updatedAt })
          .where(eq(adminSettings.id, "approval-webhook"));
      invalidateSettingsCache();
    }
  });

  it("redacts stored secrets from the read surface", async () => {
    await setSettings("approval-webhook", { enabled: true, secret: "hunter2", url: null });
    await setSettings("plan-explainer", { enabled: true, "endpoint-url": null, "api-key": "sk-test", model: "m" });
    const read = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings", {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
    );
    expect(read.status).toBe(200);
    const body = (await read.json()) as {
      data: { attributes: { "approval-webhook": Record<string, unknown>; "plan-explainer": Record<string, unknown> } };
    };
    expect(body.data.attributes["approval-webhook"]["secret"]).toBeUndefined();
    expect(body.data.attributes["approval-webhook"]["secret-set"]).toBe(true);
    expect(body.data.attributes["plan-explainer"]["api-key"]).toBeUndefined();
    expect(body.data.attributes["plan-explainer"]["api-key-set"]).toBe(true);
  });

  it("stores and returns only the optional base URL", async () => {
    const patch = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({
          data: {
            type: "operations-settings",
            attributes: { "plan-explainer": { "base-url": "https://api.example.com/v1/chat/completions" } },
          },
        }),
      }),
    );
    expect(patch.status).toBe(200);
    const body = (await patch.json()) as { data: { attributes: { "plan-explainer": Record<string, unknown> } } };
    expect(body.data.attributes["plan-explainer"]["base-url"]).toBe("https://api.example.com/v1");
    expect(body.data.attributes["plan-explainer"]["endpoint-url"]).toBeUndefined();
    expect((await getSettings("plan-explainer"))["endpoint-url"]).toBeNull();
  });

  it("rejects non-http(s) URLs for webhook and explainer endpoints", async () => {
    for (const [group, key, value] of [
      ["approval-webhook", "url", "ftp://example.com/tf"],
      ["plan-explainer", "endpoint-url", "file:///etc/passwd"],
    ] as const) {
      const patch = await app.handle(
        new Request("http://terrence.test/api/v2/admin/operations-settings", {
          method: "PATCH",
          headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
          body: JSON.stringify({
            data: { type: "operations-settings", attributes: { [group]: { [key]: value } } },
          }),
        }),
      );
      expect(patch.status).toBe(422);
    }
    // http(s) URLs (including loopback, e.g. a self-hosted Ollama) remain valid.
    const ok = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({
          data: {
            type: "operations-settings",
            attributes: { "plan-explainer": { "endpoint-url": "http://127.0.0.1:11434/v1" } },
          },
        }),
      }),
    );
    expect(ok.status).toBe(200);
  });

  it("rejects malformed maintenance windows with 422", async () => {
    const patch = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({
          data: {
            type: "operations-settings",
            attributes: {
              "maintenance-windows": {
                enabled: true,
                windows: [{ days: [9], "start-time": "25:00", "end-time": "02:00" }],
              },
            },
          },
        }),
      }),
    );
    expect(patch.status).toBe(422);
  });

  it("accepts a plan-explainer provider field (additive)", async () => {
    const patch = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({
          data: {
            type: "operations-settings",
            attributes: { "plan-explainer": { provider: "openrouter", enabled: true, "reasoning-effort": "xhigh" } },
          },
        }),
      }),
    );
    expect(patch.status).toBe(200);
    const body = (await patch.json()) as { data: { attributes: { "plan-explainer": Record<string, unknown> } } };
    expect(body.data.attributes["plan-explainer"]["provider"]).toBe("openrouter");
    expect(body.data.attributes["plan-explainer"]["reasoning-effort"]).toBe("xhigh");

    // Clearing it back to null also validates.
    const clear = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({
          data: {
            type: "operations-settings",
            attributes: { "plan-explainer": { provider: null, enabled: false, "reasoning-effort": null } },
          },
        }),
      }),
    );
    expect(clear.status).toBe(200);
  });

  it("rejects a non-string plan-explainer provider with 422", async () => {
    const patch = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({
          data: { type: "operations-settings", attributes: { "plan-explainer": { provider: 42 } } },
        }),
      }),
    );
    expect(patch.status).toBe(422);
  });

  it("rejects an unsupported plan-explainer reasoning effort", async () => {
    const patch = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({
          data: { type: "operations-settings", attributes: { "plan-explainer": { "reasoning-effort": "extreme" } } },
        }),
      }),
    );
    expect(patch.status).toBe(422);
  });

  it("validates and hot-reloads Site Admin logging settings", async () => {
    expect((await request("/api/v2/admin/logging-settings")).status).toBe(404);
    const invalid = await app.handle(
      new Request("http://terrence.test/api/v2/admin/logging-settings", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({ data: { attributes: { "syslog-targets": ["ftp://bad.example:514"] } } }),
      }),
    );
    expect(invalid.status).toBe(422);
    const invalidHeader = await app.handle(
      new Request("http://terrence.test/api/v2/admin/logging-settings", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({ data: { attributes: { "syslog-app": "bad app" } } }),
      }),
    );
    expect(invalidHeader.status).toBe(422);
    const invalidFormat = await app.handle(
      new Request("http://terrence.test/api/v2/admin/logging-settings", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({ data: { attributes: { "syslog-format": "xml" } } }),
      }),
    );
    expect(invalidFormat.status).toBe(422);

    const patch = await app.handle(
      new Request("http://terrence.test/api/v2/admin/logging-settings", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({
          data: {
            attributes: {
              "log-level": "debug",
              "syslog-level": "warn",
              enabled: false,
              "syslog-targets": ["udp://collector-a.example:514", "tcp://collector-b.example:601"],
              "syslog-hostname": " ops-host ",
              "syslog-app": " terrence-test ",
              "syslog-format": " JSON ",
            },
          },
        }),
      }),
    );
    expect(patch.status).toBe(200);
    const body = (await patch.json()) as { data: { attributes: Record<string, unknown> } };
    expect(body.data.attributes["log-level"]).toBe("debug");
    expect(body.data.attributes["enabled"]).toBe(false);
    expect(body.data.attributes["syslog-hostname"]).toBe("ops-host");
    expect(body.data.attributes["syslog-app"]).toBe("terrence-test");
    expect(body.data.attributes["syslog-format"]).toBe("json");
    expect(body.data.attributes["syslog-targets"]).toEqual([
      "udp://collector-a.example:514",
      "tcp://collector-b.example:601",
    ]);
    const persisted = await db.query.adminSettings.findFirst({ where: eq(adminSettings.id, "logging") });
    expect(persisted?.values["syslog-targets"]).toEqual([
      "udp://collector-a.example:514",
      "tcp://collector-b.example:601",
    ]);
  });

  it("serves the provider catalog and per-provider models to admins only", async () => {
    // Non-admin is forbidden from both endpoints.
    const forbidden = await request("/api/v2/admin/operations-settings/explainer/providers");
    expect(forbidden.status).toBe(404);
    const forbiddenModels = await request("/api/v2/admin/operations-settings/explainer/models?provider=openrouter");
    expect(forbiddenModels.status).toBe(404);

    const providers = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings/explainer/providers", {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
    );
    expect(providers.status).toBe(200);
    const providersBody = (await providers.json()) as {
      data: { id: string; attributes: { name: string; "model-count": number } }[];
    };
    expect(providersBody.data.length).toBeGreaterThan(0);
    const ids = providersBody.data.map((p) => p.id);
    expect(ids).toContain("openrouter");
    // Synthetic "OpenAI Compatible (Custom)" is pinned first.
    expect(ids[0]).toBe("custom");
    const customEntry = providersBody.data[0];
    expect(customEntry).toBeDefined();
    expect(customEntry?.attributes.name).toBe("OpenAI Compatible (Custom)");
    expect(customEntry?.attributes["model-count"]).toBe(0);

    // The synthetic custom provider resolves with zero catalog models
    // (the admin types the model id), never a 404.
    const customModels = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings/explainer/models?provider=custom", {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
    );
    expect(customModels.status).toBe(200);
    const customBody = (await customModels.json()) as { data: unknown[]; meta: { "model-count": number } };
    expect(customBody.data).toEqual([]);
    expect(customBody.meta["model-count"]).toBe(0);

    const models = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings/explainer/models?provider=openrouter", {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
    );
    expect(models.status).toBe(200);
    const modelsBody = (await models.json()) as {
      data: { id: string; attributes: { name: string } }[];
      meta: { "model-count": number };
    };
    expect(modelsBody.meta["model-count"]).toBeGreaterThan(0);
    expect(modelsBody.data.every((m) => typeof m.id === "string" && m.id !== "")).toBe(true);

    // Unknown provider -> 404; missing param -> 422.
    const unknown = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings/explainer/models?provider=does-not-exist", {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
    );
    expect(unknown.status).toBe(404);
    const missing = await app.handle(
      new Request("http://terrence.test/api/v2/admin/operations-settings/explainer/models", {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
    );
    expect(missing.status).toBe(422);
  });
});
