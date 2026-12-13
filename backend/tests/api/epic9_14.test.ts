import { describe, expect, it, beforeEach } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { eq } from "drizzle-orm";
import {
  users,
  organizations,
  organizationMemberships,
  teams,
  projects,
  workspaces,
  runs,
  logs,
  runComments,
  runTasks,
  runTaskResults,
  workspaceRunTasks,
  apiTokens,
  auditLogs,
} from "../../src/db/schema";
import { archiveRunLogs, deleteRunLogArchive } from "../../src/lib/run-logs";
import { writePlanJsonArtifact } from "../../src/lib/plan-json";
describe("Epics 9-14: Runs Comments, Tasks, Tokens, Entitlements & Audit Logs", () => {
  let userToken: string;
  let userId: string;
  let orgName: string;
  let orgId: string;
  let teamId: string;
  let workspaceId: string;
  let runId: string;

  beforeEach(async () => {
    await db.delete(apiTokens);
    await db.delete(auditLogs);
    await db.delete(runTaskResults);
    await db.delete(workspaceRunTasks);
    await db.delete(runTasks);
    await db.delete(runComments);
    await db.delete(runs);
    await db.delete(workspaces);
    await db.delete(projects);
    await db.delete(teams);
    await db.delete(organizationMemberships);
    await db.delete(organizations);
    await db.delete(users);

    userId = `usr-${crypto.randomUUID()}`;
    userToken = `test-user-token-${crypto.randomUUID()}`;
    orgName = `epic914-org-${crypto.randomUUID().substring(0, 8)}`;
    orgId = `org-${crypto.randomUUID()}`;
    teamId = `team-${crypto.randomUUID()}`;
    workspaceId = `ws-${crypto.randomUUID()}`;
    runId = `run-${crypto.randomUUID()}`;

    await db.insert(users).values({
      id: userId,
      username: "epic914_owner",
      email: "owner@epic914.local",
      passwordHash: "hashed",
      isSiteAdmin: true,
    });

    await db.insert(apiTokens).values({
      id: `tok-${crypto.randomUUID()}`,
      token: hashAuthenticationToken(userToken),
      userId,
      createdAt: Date.now(),
    });

    await db.insert(organizations).values({
      id: orgId,
      name: orgName,
    });

    await db.insert(organizationMemberships).values({
      id: `orgmem-owner`,
      orgId,
      userId,
      role: "owner",
      status: "active",
    });

    await db.insert(teams).values({
      id: teamId,
      orgId,
      name: "DevOps Team",
    });

    await db.insert(workspaces).values({
      id: workspaceId,
      name: "cluster-core",
      orgId,
      autoApply: false,
      terraformVersion: "latest",
    });

    await db.insert(runs).values({
      id: runId,
      workspaceId,
      status: "planned",
      message: "Deploy cluster core",
      createdAt: Date.now(),
    });
    await writePlanJsonArtifact(runId, {
      format_version: "1.2",
      terraform_version: "1.9.8",
      resource_changes: [{ address: "terraform_data.example" }],
    });
  });

  it("manages run apply comments, comments API, and plan JSON output", async () => {
    // Post comment on run apply action
    const applyRes = await app.handle(
      new Request(`http://localhost/api/v2/runs/${runId}/actions/apply`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userToken}`,
          "Content-Type": "application/vnd.api+json",
        },
        body: JSON.stringify({
          comment: "Approved by SRE on call",
        }),
      }),
    );
    expect(applyRes.status).toBe(202);

    // List run comments
    const listRes = await app.handle(
      new Request(`http://localhost/api/v2/runs/${runId}/comments`, {
        headers: { Authorization: `Bearer ${userToken}` },
      }),
    );
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.data.length).toBe(1);
    expect(listBody.data[0].attributes.body).toBe("Approved by SRE on call");
    // Comment resources carry body + a run-event relationship (the reference format contract);
    // actor attribution lives on the run-event resource, not the comment.
    expect(listBody.data[0].relationships["run-event"]).toBeDefined();

    const commentRes = await app.handle(
      new Request(`http://localhost/api/v2/runs/${runId}/comments`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userToken}`,
          "Content-Type": "application/vnd.api+json",
        },
        body: JSON.stringify({
          data: { type: "comments", attributes: { body: "Ready to continue" } },
        }),
      }),
    );
    expect(commentRes.status).toBe(201);
    expect((await commentRes.json()).data.attributes).toMatchObject({
      body: "Ready to continue",
    });

    // Fetch plan JSON output
    const planRes = await app.handle(
      new Request(`http://localhost/api/v2/plans/${runId}/json-output`, {
        headers: { Authorization: `Bearer ${userToken}` },
      }),
    );
    expect(planRes.status).toBe(200);
    const planBody = await planRes.json();
    expect(planBody).toMatchObject({
      format_version: "1.2",
      terraform_version: "1.9.8",
      resource_changes: [{ address: "terraform_data.example" }],
    });
  });

  it("paginates merged run events, comments, and logs", async () => {
    await db.insert(auditLogs).values([
      {
        id: "event-1",
        orgId,
        userId,
        action: "queued",
        resourceType: "runs",
        resourceId: runId,
        details: { source: "test" },
        createdAt: 1_000,
      },
      {
        id: "event-2",
        orgId,
        userId,
        action: "planned",
        resourceType: "runs",
        resourceId: runId,
        details: { source: "test" },
        createdAt: 3_000,
      },
      {
        id: "event-3",
        orgId,
        userId,
        action: "applied",
        resourceType: "runs",
        resourceId: runId,
        details: { source: "test" },
        createdAt: 5_000,
      },
      {
        id: "event-4",
        orgId,
        userId,
        action: "completed",
        resourceType: "runs",
        resourceId: runId,
        details: { source: "test" },
        createdAt: 7_000,
      },
    ]);
    await db.insert(runComments).values([
      { id: "comment-1", runId, userId, body: "first", createdAt: 2_000 },
      { id: "comment-2", runId, userId, body: "second", createdAt: 4_000 },
      { id: "comment-3", runId, userId, body: "third", createdAt: 6_000 },
    ]);
    await db.insert(logs).values([
      { id: "log-1", runId, phase: "plan", outputText: "one", createdAt: 1_000 },
      { id: "log-2", runId, phase: "plan", outputText: "two", createdAt: 2_000 },
      { id: "log-3", runId, phase: "plan", outputText: "three", createdAt: 3_000 },
      { id: "log-4", runId, phase: "apply", outputText: "four", createdAt: 4_000 },
      { id: "log-5", runId, phase: "apply", outputText: "five", createdAt: 5_000 },
      { id: "log-6", runId, phase: "apply", outputText: "six", createdAt: 6_000 },
    ]);

    const get = (path: string): Promise<Response> =>
      app.handle(
        new Request(`http://localhost${path}`, {
          headers: { Authorization: `Bearer ${userToken}` },
        }),
      );

    const eventsPageOne = await get(`/api/v2/runs/${runId}/run-events?page[number]=1&page[size]=3`);
    expect(eventsPageOne.status).toBe(200);
    const eventsOneBody = await eventsPageOne.json();
    expect(eventsOneBody.data.map((item: { id: string }): string => item.id)).toEqual([
      "event-1",
      "re-comment-1",
      "event-2",
    ]);
    expect(eventsOneBody.meta.pagination).toMatchObject({
      "current-page": 1,
      "page-size": 3,
      "next-page": 2,
      "total-pages": 3,
      "total-count": 7,
    });

    const eventsPageTwo = await get(`/api/v2/runs/${runId}/run-events?page[number]=2&page[size]=3`);
    const eventsTwoBody = await eventsPageTwo.json();
    expect(eventsTwoBody.data.map((item: { id: string }): string => item.id)).toEqual([
      "re-comment-2",
      "event-3",
      "re-comment-3",
    ]);

    const commentsPage = await get(`/api/v2/runs/${runId}/comments?page[number]=2&page[size]=2`);
    expect(commentsPage.status).toBe(200);
    const commentsBody = await commentsPage.json();
    expect(commentsBody.data.map((item: { id: string }): string => item.id)).toEqual(["comment-3"]);
    expect(commentsBody.meta.pagination).toMatchObject({
      "current-page": 2,
      "page-size": 2,
      "prev-page": 1,
      "next-page": null,
      "total-pages": 2,
      "total-count": 3,
    });

    const logsPage = await get(`/api/v2/runs/${runId}/logs?page[number]=3&page[size]=2`);
    expect(logsPage.status).toBe(200);
    const logsBody = await logsPage.json();
    expect(logsBody.data.map((item: { id: string }): string => item.id)).toEqual(["log-5", "log-6"]);
    expect(logsBody.meta.pagination).toMatchObject({
      "current-page": 3,
      "page-size": 2,
      "total-pages": 3,
      "total-count": 6,
    });

    expect(await archiveRunLogs(runId)).toBe(true);
    await db.delete(logs).where(eq(logs.runId, runId));
    const archivedLogsPage = await get(`/api/v2/runs/${runId}/logs?page[number]=1&page[size]=2`);
    expect(archivedLogsPage.status).toBe(200);
    const archivedLogsBody = await archivedLogsPage.json();
    expect(archivedLogsBody.data.map((item: { id: string }): string => item.id)).toEqual(["log-1", "log-2"]);
    expect(archivedLogsBody.meta.pagination["total-count"]).toBe(6);
    await deleteRunLogArchive(runId);
  });

  it("manages Team and Organization Authentication Tokens", async () => {
    const postTeamTok = await app.handle(
      new Request(`http://localhost/api/v2/teams/${teamId}/authentication-token`, {
        method: "POST",
        headers: { Authorization: `Bearer ${userToken}` },
      }),
    );
    expect(postTeamTok.status).toBe(201);
    const teamTokBody = await postTeamTok.json();
    expect(teamTokBody.data.attributes.token).toContain("team-tok-");
    expect(
      (
        await app.handle(
          new Request(`http://localhost/api/v2/organizations/${orgName}/authentication-token`, {
            headers: { Authorization: `Bearer ${userToken}` },
          }),
        )
      ).status,
    ).toBe(404);

    const postOrgTok = await app.handle(
      new Request(`http://localhost/api/v2/organizations/${orgName}/authentication-token`, {
        method: "POST",
        headers: { Authorization: `Bearer ${userToken}` },
      }),
    );
    expect(postOrgTok.status).toBe(201);
    const orgTokBody = await postOrgTok.json();
    expect(orgTokBody.data.attributes.token).toContain("org-");
    expect(
      (
        await app.handle(
          new Request(`http://localhost/api/v2/teams/${teamId}/authentication-token`, {
            headers: { Authorization: `Bearer ${userToken}` },
          }),
        )
      ).status,
    ).toBe(200);
  });

  it("round-trips ordered workspace task stages across provider and legacy routes", async () => {
    const taskId = `task-${crypto.randomUUID()}`;
    await db.insert(runTasks).values({ id: taskId, orgId, name: "scan", url: "https://scanner.test/scan" });
    const workspaceUrl = `http://localhost/api/v2/workspaces/${workspaceId}`;
    const request = (path: string, method = "GET", data?: object) =>
      app.handle(
        new Request(`${workspaceUrl}/${path}`, {
          method,
          headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/vnd.api+json" },
          ...(data === undefined ? {} : { body: JSON.stringify({ data }) }),
        }),
      );
    const task = { data: { id: taskId, type: "tasks" } };
    const attach = (attributes: object) =>
      request("tasks", "POST", { type: "workspace-tasks", attributes, relationships: { task } });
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
    const patch = (attributes: object) => request(`tasks/${id}`, "PATCH", { type: "workspace-tasks", id, attributes });
    const apply = { stages: ["pre_apply", "post_apply"], "enforcement-level": "mandatory" };
    const updated = await patch(apply);
    expect(updated.status).toBe(200);
    expect((await updated.json()).data).toMatchObject({ id, attributes: { ...apply, stage: "pre_apply" } });
    for (const attributes of invalid)
      expect((await patch({ ...attributes, "enforcement-level": "advisory" })).status).toBe(422);
    const read = await request(`tasks/${id}`);
    expect((await read.json()).data.attributes).toMatchObject({ ...apply, stage: "pre_apply" });
    const listed = await request("tasks");
    expect((await listed.json()).data).toMatchObject([{ id, attributes: { ...apply, stage: "pre_apply" } }]);
    const levelOnly = await patch({ "enforcement-level": "advisory" });
    expect((await levelOnly.json()).data.attributes).toMatchObject({
      stages: apply.stages,
      "enforcement-level": "advisory",
    });

    const single = await request(`run-tasks/${id}`, "PATCH", { attributes: { stage: "pre_plan" } });
    expect((await single.json()).data.attributes).toMatchObject({ stage: "pre_plan", stages: ["pre_plan"] });
    expect((await db.query.workspaceRunTasks.findFirst({ where: eq(workspaceRunTasks.id, id) }))?.stages).toBeNull();
    const singleList = await patch({ stages: ["post_apply"] });
    expect((await singleList.json()).data.attributes).toMatchObject({ stage: "post_apply", stages: ["post_apply"] });
    expect((await db.query.workspaceRunTasks.findFirst({ where: eq(workspaceRunTasks.id, id) }))?.stages).toBeNull();
    expect((await request(`tasks/${id}`, "DELETE")).status).toBe(204);
    expect((await request(`tasks/${id}`)).status).toBe(404);
    const defaultBinding = await attach({});
    expect((await defaultBinding.json()).data.attributes).toMatchObject({
      stage: "post_plan",
      stages: ["post_plan"],
      "enforcement-level": "advisory",
    });
  });

  it("manages Run Tasks and Workspace Task Bindings", async () => {
    const createTask = await app.handle(
      new Request(`http://localhost/api/v2/organizations/${orgName}/run-tasks`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userToken}`,
          "Content-Type": "application/vnd.api+json",
        },
        body: JSON.stringify({
          data: {
            type: "run-tasks",
            attributes: {
              name: "Security Vulnerability Scanner",
              url: "https://security.internal/scan",
            },
          },
        }),
      }),
    );
    expect(createTask.status).toBe(201);
    const taskBody = await createTask.json();
    const taskId = taskBody.data.id;

    const insecureGlobal = await app.handle(
      new Request(`http://localhost/api/v2/organizations/${orgName}/run-tasks`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userToken}`,
          "Content-Type": "application/vnd.api+json",
        },
        body: JSON.stringify({
          data: {
            type: "run-tasks",
            attributes: {
              name: "Insecure global task",
              url: "http://scanner.internal/run",
              "global-configuration": { enabled: true, stages: ["pre_apply"], "enforcement-level": "mandatory" },
            },
          },
        }),
      }),
    );
    expect(insecureGlobal.status).toBe(422);

    const disabledGlobal = await app.handle(
      new Request(`http://localhost/api/v2/organizations/${orgName}/run-tasks`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userToken}`,
          "Content-Type": "application/vnd.api+json",
        },
        body: JSON.stringify({
          data: {
            type: "run-tasks",
            attributes: {
              name: "Disabled global task",
              url: "http://scanner.internal/run",
              enabled: false,
              "global-configuration": { enabled: true, stages: ["pre_apply"], "enforcement-level": "mandatory" },
            },
          },
        }),
      }),
    );
    expect(disabledGlobal.status).toBe(201);
    const disabledGlobalId = (await disabledGlobal.json()).data.id;
    const reenableDisabledGlobal = await app.handle(
      new Request(`http://localhost/api/v2/run-tasks/${disabledGlobalId}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${userToken}`,
          "Content-Type": "application/vnd.api+json",
        },
        body: JSON.stringify({ data: { attributes: { enabled: true } } }),
      }),
    );
    expect(reenableDisabledGlobal.status).toBe(422);

    const bindTask = await app.handle(
      new Request(`http://localhost/api/v2/workspaces/${workspaceId}/run-tasks`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userToken}`,
          "Content-Type": "application/vnd.api+json",
        },
        body: JSON.stringify({
          data: {
            type: "workspace-run-tasks",
            attributes: {
              stage: "post_plan",
              "enforcement-level": "advisory",
            },
            relationships: {
              "run-task": { data: { id: taskId, type: "run-tasks" } },
            },
          },
        }),
      }),
    );
    expect(bindTask.status).toBe(201);
    const reattachTask = await app.handle(
      new Request(`http://localhost/api/v2/workspaces/${workspaceId}/run-tasks`, {
        method: "POST",
        headers: {
          Authorization: ["Bearer", userToken].join(" "),
          "Content-Type": "application/vnd.api+json",
        },
        body: JSON.stringify({
          data: {
            type: "workspace-run-tasks",
            attributes: {
              stage: "pre_apply",
              "enforcement-level": "mandatory",
            },
            relationships: {
              "run-task": { data: { id: taskId, type: "run-tasks" } },
            },
          },
        }),
      }),
    );
    expect(reattachTask.status).toBe(409);
    expect((await reattachTask.json()).errors[0]).toMatchObject({ status: "409", title: "Conflict" });
    const bindingsResponse = await app.handle(
      new Request(`http://localhost/api/v2/workspaces/${workspaceId}/run-tasks`, {
        headers: { Authorization: ["Bearer", userToken].join(" ") },
      }),
    );
    expect(bindingsResponse.status).toBe(200);
    expect((await bindingsResponse.json()).data[0].attributes).toMatchObject({
      "run-task-name": "Security Vulnerability Scanner",
      "run-task-enabled": true,
      stage: "post_plan",
      "enforcement-level": "advisory",
    });

    await db.insert(runTaskResults).values({
      id: `taskrs-${crypto.randomUUID()}`,
      runId,
      runTaskId: taskId,
      status: "passed",
      message: "Scan complete",
    });
    const headers = { Authorization: `Bearer ${userToken}` };
    const [runResults, taskResults] = await Promise.all([
      app.handle(new Request(`http://localhost/api/v2/runs/${runId}/run-tasks?page%5Bsize%5D=1`, { headers })),
      app.handle(new Request(`http://localhost/api/v2/run-tasks/${taskId}/task-results?page%5Bsize%5D=1`, { headers })),
    ]);
    expect(runResults.status).toBe(200);
    expect(taskResults.status).toBe(200);
    expect((await runResults.json()).data[0].attributes).toMatchObject({
      status: "passed",
      message: "Scan complete",
    });
    const taskResultsBody = await taskResults.json();
    expect(taskResultsBody.data).toHaveLength(1);
    expect(taskResultsBody.meta.pagination).toMatchObject({ "page-size": 1, "total-count": 1, "total-pages": 1 });
  });

  it("returns Entitlements and Organization Audit Logs", async () => {
    const entRes = await app.handle(
      new Request("http://localhost/api/v2/entitlements", {
        headers: { Authorization: `Bearer ${userToken}` },
      }),
    );
    expect(entRes.status).toBe(200);
    const entBody = await entRes.json();
    expect(entBody.data.attributes.state_storage).toBe(true);

    const auditRes = await app.handle(
      new Request(`http://localhost/api/v2/organizations/${orgName}/audit-logs`, {
        headers: { Authorization: `Bearer ${userToken}` },
      }),
    );
    expect(auditRes.status).toBe(200);
  });

  it("manages Agent Pools and receives Webhook events", async () => {
    const createPool = await app.handle(
      new Request(`http://localhost/api/v2/organizations/${orgName}/agent-pools`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userToken}`,
          "Content-Type": "application/vnd.api+json",
        },
        body: JSON.stringify({
          data: { type: "agent-pools", attributes: { name: "homelab-k8s-agents" } },
        }),
      }),
    );
    expect(createPool.status).toBe(201);

    const ghWebhook = await app.handle(
      new Request("http://localhost/api/webhooks/github", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref: "refs/heads/main" }),
      }),
    );
    expect(ghWebhook.status).toBe(401); // fail closed without configured secret
  });
});
