import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import {
  agentPools,
  auditLogs,
  logs,
  runComments,
  runs,
  runTaskResults,
  runTasks,
  teams,
  workspaces,
  workspaceRunTasks,
} from "../../src/db/schema";
import { archiveRunLogs, deleteRunLogArchive } from "../../src/lib/run-logs";
import { deletePlanJsonArtifact, writePlanJsonArtifact } from "../../src/lib/plan-json";
import {
  cleanupSeed,
  expectErrorResponse,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("Run comments, tasks and organization API", () => {
  const seed = seedOrg("run-api");
  const { userId, orgId, orgName, suffix } = seed;
  const teamId = `team-${suffix}`;
  const workspaceId = `ws-${suffix}`;
  const runId = `run-${suffix}`;
  const headers = jsonHeaders(seed.token);
  const api = (path: string, method = "GET", data?: object) =>
    request(`/api/v2/${path}`, {
      method,
      headers,
      body: data === undefined ? null : JSON.stringify({ data }),
    });
  const read = async (path: string) => {
    const response = await api(path);
    expect(response.status).toBe(200);
    return response.json();
  };

  beforeEach(async () => {
    await persistSeed(seed);
    await db.insert(teams).values({ id: teamId, orgId, name: "DevOps Team" });
    await db.insert(workspaces).values({ id: workspaceId, name: "cluster-core", orgId, autoApply: false });
    await db
      .insert(runs)
      .values({ id: runId, workspaceId, status: "planned", message: "Deploy cluster core", createdAt: Date.now() });
  });
  afterEach(async () => {
    await cleanupSeed(seed);
  });

  it("links approval comments to run events and returns the saved plan JSON", async () => {
    const agentPoolId = `apool-${suffix}`;
    await db.insert(agentPools).values({ id: agentPoolId, orgId, name: "comments", organizationScoped: true });
    await db.update(workspaces).set({ executionMode: "agent", agentPoolId }).where(eq(workspaces.id, workspaceId));
    const plan = {
      format_version: "1.2",
      terraform_version: "1.9.8",
      resource_changes: [{ address: "terraform_data.example" }],
    };
    await writePlanJsonArtifact(runId, plan);
    try {
      const approval = await request(`/api/v2/runs/${runId}/actions/apply`, {
        method: "POST",
        headers,
        body: JSON.stringify({ comment: "Approved by SRE on call" }),
      });
      expect(approval.status).toBe(202);
      const path = `runs/${runId}/comments`;
      const { data: comments } = await read(path);
      expect(comments).toMatchObject([
        {
          type: "comments",
          attributes: { body: "Approved by SRE on call" },
          relationships: { "run-event": { data: { type: "run-events", id: `re-${comments[0].id}` } } },
        },
      ]);
      const comment = await expectSuccessResponse(
        await api(path, "POST", { type: "comments", attributes: { body: "Ready to continue" } }),
        201,
        "comments",
      );
      expect(comment.attributes).toMatchObject({ body: "Ready to continue" });
      const { data: events } = await read(`runs/${runId}/run-events`);
      const ids = events.map((event: { id: string }) => event.id);
      expect(ids).toContain(`re-${comments[0].id}`);
      expect(ids).toContain(`re-${comment.id}`);
      expect(await read(`plans/${runId}/json-output`)).toMatchObject(plan);
    } finally {
      await deletePlanJsonArtifact(runId);
    }
  });

  it("paginates merged run events, comments, and live and archived logs", async () => {
    await db.insert(auditLogs).values(
      ["queued", "planned", "applied", "completed"].map((action, i) => ({
        id: `event-${suffix}-${i + 1}`,
        orgId,
        userId,
        action,
        resourceType: "runs",
        resourceId: runId,
        details: { source: "test" },
        createdAt: (2 * i + 1) * 1_000,
      })),
    );
    await db.insert(runComments).values(
      ["first", "second", "third"].map((body, i) => ({
        id: `comment-${suffix}-${i + 1}`,
        runId,
        userId,
        body,
        createdAt: (i + 1) * 2_000,
      })),
    );
    await db.insert(logs).values(
      ["one", "two", "three", "four", "five", "six"].map((outputText, i) => ({
        id: `log-${suffix}-${i + 1}`,
        runId,
        phase: i < 3 ? "plan" : "apply",
        outputText,
        createdAt: (i + 1) * 1_000,
      })),
    );
    const page = async (path: string, number: number, size: number, ids: string[], count: number) => {
      const body = await read(`runs/${runId}/${path}?page[number]=${number}&page[size]=${size}`);
      expect(body.data.map((item: { id: string }) => item.id)).toEqual(ids);
      expect(body.meta.pagination).toMatchObject({
        "current-page": number,
        "page-size": size,
        "total-count": count,
        "total-pages": Math.ceil(count / size),
        "prev-page": number === 1 ? null : number - 1,
        "next-page": number * size < count ? number + 1 : null,
      });
      return body.data;
    };
    await page("run-events", 1, 3, [`event-${suffix}-1`, `re-comment-${suffix}-1`, `event-${suffix}-2`], 7);
    await page("run-events", 2, 3, [`re-comment-${suffix}-2`, `event-${suffix}-3`, `re-comment-${suffix}-3`], 7);
    await page("run-events", 3, 3, [`event-${suffix}-4`], 7);
    await page("comments", 2, 2, [`comment-${suffix}-3`], 3);
    await page("logs", 3, 2, [`log-${suffix}-5`, `log-${suffix}-6`], 6);
    const first = [`log-${suffix}-1`, `log-${suffix}-2`];
    const live = await page("logs", 1, 2, first, 6);
    try {
      expect(await archiveRunLogs(runId)).toBe(true);
      await db.delete(logs).where(eq(logs.runId, runId));
      expect(await page("logs", 1, 2, first, 6)).toEqual(live);
    } finally {
      await deleteRunLogArchive(runId);
    }
  });

  it("reveals team and organization tokens only at creation and records the owner in the audit log", async () => {
    for (const [scope, prefix, type] of [
      [`teams/${teamId}`, "team-tok-", "team-authentication-token"],
      [`organizations/${orgName}`, "org-", "organization-authentication-token"],
    ] as const) {
      const path = `${scope}/authentication-token`;
      await expectErrorResponse(await api(path), 404);
      const created = await expectSuccessResponse(await api(path, "POST"), 201, "authentication-tokens");
      expect(created.attributes["token"]).toContain(prefix);
      const shown = await expectSuccessResponse(await api(path), 200, "authentication-tokens");
      expect(shown.id).toBe(created.id);
      expect(shown.attributes["token"] ?? null).toBeNull();
      const audit = await read(`organizations/${orgName}/audit-logs`);
      expect(audit.data).toContainEqual(
        expect.objectContaining({
          type: "audit-logs",
          attributes: expect.objectContaining({
            action: "create",
            "resource-type": type,
            "resource-id": created.id,
            "actor-username": seed.username,
          }),
        }),
      );
      expect(JSON.stringify(audit)).not.toContain(created.attributes["token"] as string);
    }
  });

  it("round-trips ordered workspace task stages across provider and legacy routes", async () => {
    const taskId = `task-${crypto.randomUUID()}`;
    await db.insert(runTasks).values({ id: taskId, orgId, name: "scan", url: "https://scanner.test/scan" });
    const workspace = (path: string, method = "GET", data?: object) =>
      api(`workspaces/${workspaceId}/${path}`, method, data);
    const task = { data: { id: taskId, type: "tasks" } };
    const attach = (attributes: object) =>
      workspace("tasks", "POST", { type: "workspace-tasks", attributes, relationships: { task } });
    const invalid = [
      { stages: [] },
      { stages: ["pre_plan", "pre_plan"] },
      { stages: ["post_plan", 1] },
      { stages: ["post_plan", "unknown"] },
      { stages: "pre_plan" },
      { stages: null },
      { stage: "invalid" },
      { stage: "post_plan", stages: ["pre_apply"] },
    ];
    for (const attributes of invalid) expect((await attach(attributes)).status).toBe(422);

    const plan = { stages: ["post_plan", "pre_plan"], "enforcement-level": "advisory" };
    const created = await attach(plan);
    expect(created.status).toBe(201);
    const { data: binding } = await created.json();
    expect(binding).toMatchObject({
      type: "workspace-tasks",
      attributes: { ...plan, stage: "post_plan" },
      relationships: { task, workspace: { data: { id: workspaceId, type: "workspaces" } } },
    });
    const id: string = binding.id;
    const patch = (attributes: object) =>
      workspace(`tasks/${id}`, "PATCH", { type: "workspace-tasks", id, attributes });
    const apply = { stages: ["pre_apply", "post_apply"], "enforcement-level": "mandatory" };
    const updated = await patch(apply);
    expect(updated.status).toBe(200);
    expect((await updated.json()).data).toMatchObject({ id, attributes: { ...apply, stage: "pre_apply" } });
    for (const attributes of invalid)
      expect((await patch({ ...attributes, "enforcement-level": "advisory" })).status).toBe(422);
    const read = await workspace(`tasks/${id}`);
    expect(read.status).toBe(200);
    expect((await read.json()).data.attributes).toMatchObject({ ...apply, stage: "pre_apply" });
    const listed = await workspace("tasks");
    expect(listed.status).toBe(200);
    expect((await listed.json()).data).toMatchObject([{ id, attributes: { ...apply, stage: "pre_apply" } }]);
    const levelOnly = await patch({ "enforcement-level": "advisory" });
    expect(levelOnly.status).toBe(200);
    expect((await levelOnly.json()).data.attributes).toMatchObject({
      stages: apply.stages,
      "enforcement-level": "advisory",
    });

    const single = await workspace(`run-tasks/${id}`, "PATCH", { attributes: { stage: "pre_plan" } });
    expect(single.status).toBe(200);
    expect((await single.json()).data.attributes).toMatchObject({ stage: "pre_plan", stages: ["pre_plan"] });
    expect((await db.query.workspaceRunTasks.findFirst({ where: eq(workspaceRunTasks.id, id) }))?.stages).toBeNull();
    const singleList = await patch({ stages: ["post_apply"] });
    expect(singleList.status).toBe(200);
    expect((await singleList.json()).data.attributes).toMatchObject({ stage: "post_apply", stages: ["post_apply"] });
    expect((await db.query.workspaceRunTasks.findFirst({ where: eq(workspaceRunTasks.id, id) }))?.stages).toBeNull();
    expect((await workspace(`tasks/${id}`, "DELETE")).status).toBe(204);
    expect((await workspace(`tasks/${id}`)).status).toBe(404);
    const defaultBinding = await attach({});
    expect(defaultBinding.status).toBe(201);
    expect((await defaultBinding.json()).data.attributes).toMatchObject({
      stage: "post_plan",
      stages: ["post_plan"],
      "enforcement-level": "advisory",
    });
  });

  it("validates global tasks and preserves the initial binding on duplicate attachment", async () => {
    const createTask = (attributes: object) =>
      api(`organizations/${orgName}/run-tasks`, "POST", { type: "run-tasks", attributes });
    const name = "Security Vulnerability Scanner";
    const task = await expectSuccessResponse(
      await createTask({ name, url: "https://security.internal/scan" }),
      201,
      "tasks",
    );
    const insecure = {
      name: "Insecure global task",
      url: "http://scanner.internal/run",
      "global-configuration": { enabled: true, stages: ["pre_apply"], "enforcement-level": "mandatory" },
    };
    await expectErrorResponse(await createTask(insecure), 422);
    const disabled = await expectSuccessResponse(await createTask({ ...insecure, enabled: false }), 201, "tasks");
    await expectErrorResponse(await api(`run-tasks/${disabled.id}`, "PATCH", { attributes: { enabled: true } }), 422);

    const path = `workspaces/${workspaceId}/run-tasks`;
    const attach = (stage: string, level: string) =>
      api(path, "POST", {
        type: "workspace-run-tasks",
        attributes: { stage, "enforcement-level": level },
        relationships: { "run-task": { data: { id: task.id, type: "run-tasks" } } },
      });
    const binding = await expectSuccessResponse(await attach("post_plan", "advisory"), 201, "workspace-tasks");
    const duplicate = await attach("pre_apply", "mandatory");
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).errors[0]).toMatchObject({ status: "409", title: "Conflict" });
    expect((await read(path)).data).toMatchObject([
      {
        id: binding.id,
        attributes: {
          "run-task-name": name,
          "run-task-enabled": true,
          stage: "post_plan",
          "enforcement-level": "advisory",
        },
      },
    ]);

    const id = `taskrs-${suffix}`;
    await db
      .insert(runTaskResults)
      .values({ id, runId, runTaskId: task.id, status: "passed", message: "Scan complete" });
    for (const route of [`runs/${runId}/run-tasks`, `run-tasks/${task.id}/task-results`]) {
      const results = await read(`${route}?page%5Bsize%5D=1`);
      expect(results.data).toMatchObject([
        {
          id,
          type: "task-results",
          attributes: { status: "passed", message: "Scan complete" },
          relationships: { run: { data: { id: runId } }, task: { data: { id: task.id } } },
        },
      ]);
      expect(results.meta.pagination).toMatchObject({ "page-size": 1, "total-count": 1, "total-pages": 1 });
    }
  });

  it("requires authentication for entitlements", async () => {
    await expectErrorResponse(await request("/api/v2/entitlements"), 401);
    const entitlements = await expectSuccessResponse(await api("entitlements"), 200, "entitlements");
    expect(entitlements.attributes["state_storage"]).toBe(true);
  });

  it("lists the new organization agent pool", async () => {
    const path = `organizations/${orgName}/agent-pools`;
    const name = "homelab-k8s-agents";
    const pool = await expectSuccessResponse(
      await api(path, "POST", { type: "agent-pools", attributes: { name } }),
      201,
      "agent-pools",
    );
    expect((await read(path)).data).toMatchObject([{ id: pool.id, type: "agent-pools", attributes: { name } }]);
  });

  it("rejects an unsigned GitHub webhook", async () => {
    const response = await request("/api/webhooks/github", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: "refs/heads/main" }),
    });
    expect(response.status).toBe(401);
  });
});
