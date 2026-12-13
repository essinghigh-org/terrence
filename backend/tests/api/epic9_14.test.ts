import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { auditLogs, logs, runComments, runs, runTaskResults, runTasks, teams, workspaces } from "../../src/db/schema";
import { archiveRunLogs, deleteRunLogArchive } from "../../src/lib/run-logs";
import {
  cleanupSeed,
  expectErrorResponse,
  expectNoContent,
  expectSuccessResponse,
  jsonHeaders,
  type JsonApiResource,
  type OrgSeed,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

it("hides instance entitlements from anonymous clients", async () => {
  await expectErrorResponse(await request("/api/v2/entitlements"), 401);
});

describe("Run comments, tasks and organization API", () => {
  let seed: OrgSeed;
  let workspaceId: string;
  let runId: string;
  let headers: Record<string, string>;
  beforeEach(async () => {
    seed = seedOrg("run-api");
    workspaceId = `ws-${seed.suffix}`;
    runId = `run-${seed.suffix}`;
    headers = jsonHeaders(seed.token);
    await persistSeed(seed);
  });
  afterEach(() => cleanupSeed(seed));

  const api = (path: string, method = "GET", data?: object) =>
    request(`/api/v2/${path}`, {
      method,
      headers,
      body: data === undefined ? null : JSON.stringify({ data }),
    });
  const create = async (path: string, type: string, attributes: object) =>
    expectSuccessResponse(await api(path, "POST", { type, attributes }), 201, type);
  const read = async (path: string) => {
    const response = await api(path);
    expect(response.status).toBe(200);
    return response.json();
  };

  // Follow the API links a client uses. Explicit page boundaries also check
  // what happens when two writers commit in the same millisecond.
  const pages = async (path: string, ...expected: [string[], ...string[][]]) => {
    const size = expected[0].length;
    const count = expected.flat().length;
    let next = `/api/v2/${path}?page[size]=${size}`;
    const items: JsonApiResource[] = [];
    for (const [index, ids] of expected.entries()) {
      const response = await request(next, { headers });
      expect(response.status, next).toBe(200);
      const { data, links, meta } = await response.json();
      expect(data.map((row: { id: string }) => row.id)).toEqual(ids);
      expect(meta.pagination).toMatchObject({
        "current-page": index + 1,
        "page-size": size,
        "total-count": count,
        "total-pages": expected.length,
        "prev-page": index || null,
        "next-page": index + 1 < expected.length ? index + 2 : null,
      });
      items.push(...data);
      next = links.next;
    }
    expect(next).toBeNull();
    return items;
  };

  const workspace = (agentPoolId?: string) =>
    db.insert(workspaces).values({
      id: workspaceId,
      name: "cluster-core",
      orgId: seed.orgId,
      ...(agentPoolId ? { executionMode: "agent", agentPoolId } : {}),
    });

  it("resolves an approval and follow-up comment to the same events as the authorized timeline", async () => {
    const pools = `organizations/${seed.orgName}/agent-pools`;
    const pool = await create(pools, "agent-pools", { name: "homelab" });
    expect((await read(pools)).data).toMatchObject([{ id: pool.id, attributes: { name: "homelab" } }]);
    await workspace(pool.id);
    await db.insert(runs).values({ id: runId, workspaceId, status: "planned", createdAt: Date.now() });
    const other = seedOrg("observer");
    await persistSeed(other);
    try {
      const approval = await request(`/api/v2/runs/${runId}/actions/apply`, {
        method: "POST",
        headers,
        body: JSON.stringify({ comment: "Approved by SRE on call" }),
      });
      expect(approval.status).toBe(202);
      const path = `runs/${runId}/comments`;
      const followup = await create(path, "comments", { body: "Ready to continue" });
      const { data: comments } = await read(path);
      expect(comments.map((c: JsonApiResource) => c.attributes["body"]).sort()).toEqual([
        "Approved by SRE on call",
        "Ready to continue",
      ]);
      const { data: events } = await read(`runs/${runId}/run-events`);
      expect(events.map((event: JsonApiResource) => event.attributes["action"]).sort()).toEqual([
        "apply",
        "comment",
        "comment",
      ]);
      const follow = async (linked: string) => {
        const event = await expectSuccessResponse(await request(linked, { headers }), 200, "run-events");
        expect(events).toContainEqual(event);
        await expectErrorResponse(await request(linked, { headers: jsonHeaders(other.token) }), 404);
        return event;
      };
      const apply = events.find((event: JsonApiResource) => event.attributes["action"] === "apply");
      expect(await follow(`/api/v2/run-events/${apply.id}`)).toEqual(apply);
      for (const comment of comments) {
        const relation = comment.relationships["run-event"];
        expect(relation.data).toEqual({ id: `re-${comment.id}`, type: "run-events" });
        expect(JSON.stringify(events)).not.toContain(comment.attributes.body);
        expect(await follow(relation.links.related)).toMatchObject({
          ...relation.data,
          attributes: { action: "comment", "actor-username": seed.username },
          relationships: { comment: { data: { id: comment.id, type: "comments" } } },
        });
      }
      await expectNoContent(await api(`comments/${followup.id}`, "DELETE"));
      await expectErrorResponse(await api(`run-events/re-${followup.id}`), 404);
    } finally {
      await cleanupSeed(other);
    }
  });

  it("keeps event and comment pagination stable when an approval and its comment coincide", async () => {
    await workspace();
    const at = Date.now() - 5_000;
    await db.insert(runs).values({ id: runId, workspaceId, status: "applied", createdAt: at });
    const { orgId, userId } = seed;
    const event = { orgId, userId, resourceType: "runs", resourceId: runId };
    const start = crypto.randomUUID();
    const apply = crypto.randomUUID();
    const note = `rc-${crypto.randomUUID()}`;
    const check = `rc-1${seed.suffix.slice(1)}`;
    const finish = `rc-2${seed.suffix.slice(1)}`;
    const explanation = crypto.randomUUID();
    await db.insert(auditLogs).values([
      { ...event, id: start, action: "create", createdAt: at },
      // Explanation egress audits use the run's ID too, but aren't timeline events.
      { ...event, id: explanation, resourceType: "plan-explanation", action: "request", createdAt: at + 1000 },
      { ...event, id: apply, action: "apply", createdAt: at + 2000 },
    ]);
    await db.insert(runComments).values([
      { id: note, runId, userId, body: "Approved", createdAt: at + 2000 },
      { id: finish, runId, userId, body: "Closed", createdAt: at + 3000 },
      { id: check, runId, userId, body: "Verified", createdAt: at + 3000 },
    ]);
    await pages(`runs/${runId}/run-events`, [start, apply], [`re-${note}`, `re-${check}`], [`re-${finish}`]);
    await expectErrorResponse(await api(`run-events/${explanation}`), 404);
    await pages(`runs/${runId}/comments`, [note, check], [finish]);
  });

  it("keeps the plan and apply log pages intact after archival", async () => {
    await workspace();
    const at = Date.now() - 5_000;
    await db.insert(runs).values({ id: runId, workspaceId, status: "applied", createdAt: at });
    const id = `log-${seed.suffix}`;
    await db.insert(logs).values(
      ["Refreshing", "Plan complete", "Creating", "Apply complete"].map((outputText, i) => ({
        id: `${id}-${i}`,
        runId,
        phase: i < 2 ? "plan" : "apply",
        outputText,
        createdAt: at + i * 1000,
      })),
    );
    const readLogs = () => pages(`runs/${runId}/logs`, [`${id}-0`, `${id}-1`], [`${id}-2`, `${id}-3`]);
    const live = await readLogs();
    try {
      expect(await archiveRunLogs(runId)).toBe(true);
      await db.delete(logs).where(eq(logs.runId, runId));
      expect(await readLogs()).toEqual(live);
    } finally {
      await deleteRunLogArchive(runId);
    }
  });

  it("records who issued and revoked each token without copying it to the audit log", async () => {
    const teamId = `team-${seed.suffix}`;
    await db.insert(teams).values({ id: teamId, orgId: seed.orgId, name: "Operators" });
    for (const [scope, type] of [
      [`teams/${teamId}`, "team-authentication-token"],
      [`organizations/${seed.orgName}`, "organization-authentication-token"],
    ] as const) {
      const path = `${scope}/authentication-token`;
      const { id, attributes } = await expectSuccessResponse(await api(path, "POST"), 201, "authentication-tokens");
      const secret = attributes["token"];
      if (typeof secret !== "string" || !secret) throw new Error("Missing credential");
      await expectNoContent(await api(path, "DELETE"));
      const audit = await read(`organizations/${seed.orgName}/audit-logs`);
      const actions = audit.data.filter((entry: JsonApiResource) => entry.attributes["resource-id"] === id);
      expect(actions.map((row: JsonApiResource) => row.attributes["action"]).sort()).toEqual(["create", "delete"]);
      for (const row of actions)
        expect(row).toMatchObject({
          type: "audit-logs",
          attributes: { "resource-type": type, "actor-username": seed.username },
        });
      expect(JSON.stringify(audit)).not.toContain(secret);
    }
  });

  it("round-trips ordered workspace task stages across provider and legacy routes", async () => {
    await workspace();
    const taskId = `task-${seed.suffix}`;
    await db.insert(runTasks).values({ id: taskId, orgId: seed.orgId, name: "scan", url: "https://scanner.test/scan" });
    const path = `workspaces/${workspaceId}/tasks`;
    const task = { data: { id: taskId, type: "tasks" } };
    const attach = (attributes: object) =>
      api(path, "POST", { type: "workspace-tasks", attributes, relationships: { task } });
    const invalid = [
      { stages: [] },
      { stages: ["pre_plan", "pre_plan"] },
      { stages: ["post_plan", "unknown"] },
      { stages: null },
      { stage: "post_plan", stages: ["pre_apply"] },
    ];
    for (const attributes of invalid) await expectErrorResponse(await attach(attributes), 422);

    const plan = { stages: ["post_plan", "pre_plan"], "enforcement-level": "advisory" };
    const binding = await expectSuccessResponse(await attach(plan), 201, "workspace-tasks");
    expect(binding).toMatchObject({
      attributes: { ...plan, stage: "post_plan" },
      relationships: { task, workspace: { data: { id: workspaceId, type: "workspaces" } } },
    });
    const { id } = binding;
    const detail = `${path}/${id}`;
    const patch = (attributes: object) => api(detail, "PATCH", { type: "workspace-tasks", id, attributes });
    const apply = { stages: ["pre_apply", "post_apply"], "enforcement-level": "mandatory" };
    const updated = await expectSuccessResponse(await patch(apply), 200, "workspace-tasks");
    expect(updated).toMatchObject({ id, attributes: { ...apply, stage: "pre_apply" } });
    for (const attributes of [
      { stage: "invalid" },
      { stages: "pre_plan" },
      { stages: ["post_plan", 1] },
      { stages: ["pre_apply", "pre_apply"] },
    ])
      await expectErrorResponse(await patch({ ...attributes, "enforcement-level": "advisory" }), 422);
    expect((await read(detail)).data.attributes).toMatchObject({ ...apply, stage: "pre_apply" });
    const level = await expectSuccessResponse(await patch({ "enforcement-level": "advisory" }), 200, "workspace-tasks");
    expect(level.attributes).toMatchObject({ stages: apply.stages, "enforcement-level": "advisory" });

    const legacy = `workspaces/${workspaceId}/run-tasks/${id}`;
    const single = await api(legacy, "PATCH", { attributes: { stage: "pre_plan" } });
    await expectSuccessResponse(single, 200, "workspace-tasks");
    expect((await read(path)).data).toMatchObject([{ id, attributes: { stage: "pre_plan", stages: ["pre_plan"] } }]);
    await expectSuccessResponse(await patch({ stages: ["post_apply"] }), 200, "workspace-tasks");
    expect((await read(legacy)).data.attributes).toMatchObject({ stage: "post_apply", stages: ["post_apply"] });
    await expectNoContent(await api(detail, "DELETE"));
    await expectErrorResponse(await api(detail), 404);
    const defaults = await expectSuccessResponse(await attach({}), 201, "workspace-tasks");
    expect(defaults.attributes).toMatchObject({
      stage: "post_plan",
      stages: ["post_plan"],
      "enforcement-level": "advisory",
    });
  });

  it("lists results for just the requested run or task after attaching local and global checks", async () => {
    await workspace();
    const createTask = (attributes: object) =>
      api(`organizations/${seed.orgName}/run-tasks`, "POST", { type: "run-tasks", attributes });
    const name = "Image scan";
    const scan = { name, url: "https://security.internal/scan" };
    const task = await expectSuccessResponse(await createTask(scan), 201, "tasks");
    const insecure = {
      name: "Insecure global task",
      url: "http://scanner.internal/run",
      "global-configuration": { enabled: true, stages: ["pre_apply"], "enforcement-level": "mandatory" },
    };
    await expectErrorResponse(await createTask(insecure), 422);
    const disabled = await expectSuccessResponse(await createTask({ ...insecure, enabled: false }), 201, "tasks");
    const enable = (url?: string) => api(`run-tasks/${disabled.id}`, "PATCH", { attributes: { enabled: true, url } });
    await expectErrorResponse(await enable(), 422);
    const enabled = await expectSuccessResponse(await enable("https://scanner.internal/run"), 200, "tasks");
    expect(enabled.attributes["global-configuration"]).toEqual(insecure["global-configuration"]);

    const path = `workspaces/${workspaceId}/run-tasks`;
    const attach = (stage: string, level: string) =>
      api(path, "POST", {
        type: "workspace-run-tasks",
        attributes: { stage, "enforcement-level": level },
        relationships: { "run-task": { data: { id: task.id, type: "run-tasks" } } },
      });
    const binding = await expectSuccessResponse(await attach("post_plan", "advisory"), 201, "workspace-tasks");
    await expectErrorResponse(await attach("pre_apply", "mandatory"), 409);
    const attributes = {
      "run-task-name": name,
      "run-task-enabled": true,
      stage: "post_plan",
      "enforcement-level": "advisory",
    };
    expect((await read(path)).data).toMatchObject([{ id: binding.id, attributes }]);
    // The same workspace ran the scan twice. Only the newer run reached the global pre-apply gate.
    const at = Date.now() - 5000;
    const prior = `prior-${runId}`;
    await db.insert(runs).values([
      { id: prior, workspaceId, status: "discarded", createdAt: at },
      { id: runId, workspaceId, status: "applied", createdAt: at + 3000 },
    ]);
    const id = `taskrs-${seed.suffix}`;
    await db.insert(runTaskResults).values([
      { id: `${id}-old`, runId: prior, runTaskId: task.id, status: "failed", createdAt: at + 1000 },
      { id, runId, runTaskId: task.id, status: "passed", message: "Scan complete", createdAt: at + 3500 },
      { id: `${id}-gate`, runId, runTaskId: enabled.id, status: "passed", createdAt: at + 4000 },
    ]);
    const runResults = await pages(`runs/${runId}/run-tasks`, [id], [`${id}-gate`]);
    const taskResults = await pages(`run-tasks/${task.id}/task-results`, [`${id}-old`], [id]);
    expect(runResults[0]).toEqual(taskResults[1]);
    expect(runResults[0]).toMatchObject({
      type: "task-results",
      attributes: { status: "passed", message: "Scan complete" },
      relationships: { run: { data: { id: runId } }, task: { data: { id: task.id } } },
    });
  });
});
