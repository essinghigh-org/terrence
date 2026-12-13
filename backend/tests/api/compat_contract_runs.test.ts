import { seedOverridablePolicyCheck } from "./policy_override_fixture";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { apiTokens, runs, workspaces, configurationVersions } from "../../src/db/schema";
import {
  cleanupSeed,
  type JsonApiResource,
  expectCollection,
  expectErrorResponse,
  expectNoContent,
  expectPaginationMeta,
  expectSelfLink,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("remote-workflow runs contract", () => {
  const seed = seedOrg("run");
  const headers = jsonHeaders(seed.token);
  const orgToken = `org-token-${seed.suffix}`;
  const orgHeaders = jsonHeaders(orgToken);
  const workspaceId = `workspace-${seed.suffix}`;
  const includedRunId = `run-included-${seed.suffix}`;
  const configurationVersionId = `cv-${seed.suffix}`;

  const workspaceRuns = `/api/v2/workspaces/${workspaceId}/runs`;
  const orgRuns = `/api/v2/organizations/${seed.orgName}/runs`;
  const runPath = (id: string) => `/api/v2/runs/${id}`;
  const read = async (path: string) => {
    const response = await request(path, { headers });
    expect(response.status).toBe(200);
    return response.json();
  };
  const post = (path: string, body?: object) =>
    request(path, {
      method: "POST",
      headers,
      body: body === undefined ? null : JSON.stringify(body),
    });
  const show = async (id: string) => expectSuccessResponse(await request(runPath(id), { headers }), 200, "runs");
  const create = async () =>
    expectSuccessResponse(
      await post(workspaceRuns, {
        data: { type: "runs", attributes: { message: "contract test run" } },
      }),
      201,
      "runs",
    );
  const expectRun = (resource: JsonApiResource, id: string, status: string) => {
    expect(resource).toMatchObject({
      id,
      attributes: { status },
      relationships: {
        workspace: { data: { id: workspaceId, type: "workspaces" } },
        plan: { data: { id: `plan-${id}`, type: "plans" } },
        apply: { data: { id: `apply-${id}`, type: "applies" } },
      },
    });
    expectSelfLink(resource, runPath(id));
  };

  beforeEach(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: `runs-${seed.suffix}`, orgId: seed.orgId });
    await db.insert(apiTokens).values({
      id: `token-org-${seed.suffix}`,
      token: hashAuthenticationToken(orgToken),
      orgId: seed.orgId,
    });
    await db.insert(configurationVersions).values({
      id: configurationVersionId,
      workspaceId,
      status: "uploaded",
      ingressAttributes: {
        commitSha: "abc123",
        branch: "main",
        senderUsername: "contract-user",
      },
    });
    await db.insert(runs).values({
      id: includedRunId,
      workspaceId,
      configurationVersionId,
      createdBy: seed.userId,
      status: "planned",
      createdAt: Date.now() - 1_000,
    });
  });

  afterEach(async () => {
    await cleanupSeed(seed);
  });

  it("creates a pending run and returns its full resource on detail reads", async () => {
    const created = await create();
    expect(created.id).toMatch(/^run-[a-f0-9]{14}$/);
    for (const resource of [created, await show(created.id)]) {
      expectRun(resource, created.id, "pending");
      expect(resource.attributes).toMatchObject({
        message: "contract test run",
        "auto-apply": false,
        "is-destroy": false,
        "has-changes": false,
        source: "tfe-api",
        "trigger-reason": "manual",
        "plan-only": false,
        "position-in-queue": 0,
        "allow-empty-apply": false,
        "allow-config-generation": false,
        "status-timestamps": expect.any(Object),
        "created-at": expect.any(String),
        actions: {
          "is-cancelable": true,
          "is-confirmable": false,
          "is-discardable": true,
          "is-force-cancelable": false,
        },
        permissions: {
          "can-apply": false,
          "can-cancel": true,
          "can-force-execute": true,
          "can-force-cancel": false,
          "can-discard": true,
          "can-comment": true,
        },
      });
      expect(resource.relationships?.["created-by"]).toMatchObject({ data: { id: seed.userId, type: "users" } });
    }
  });

  it("preserves the redacted run provenance across a configuration change and download", async () => {
    const { id } = await create();
    const path = `${runPath(id)}/provenance`;
    const first = await expectSuccessResponse(await request(path, { headers }), 200, "run-provenance");
    const { manifest, sha256 } = first.attributes;
    expect(manifest).toMatchObject({
      runId: id,
      schemaVersion: 1,
      configuration: { versionId: configurationVersionId, commitSha: "abc123", branch: "main" },
    });
    expect(sha256).toMatch(/^[a-f0-9]{64}$/);
    await db
      .update(configurationVersions)
      .set({ ingressAttributes: { commitSha: "changed-after-run", branch: "rewritten" } })
      .where(eq(configurationVersions.id, configurationVersionId));
    const after = (await read(path)).data.attributes;
    expect(after.sha256).toBe(sha256);
    expect(after.manifest).toEqual(manifest);
    const download = await request(`${path}/download`, { headers });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toContain("provenance.json");
    expect(sha256).toBe(download.headers.get("x-content-sha256"));
    const text = await download.text();
    expect(text).not.toContain("executionMaterial");
    expect(JSON.parse(text)).toEqual(manifest);
  });

  it("reruns with the new commit or the originally captured execution material", async () => {
    const { id } = await create();
    const latest = `cv-latest-${seed.suffix}`;
    await db.insert(configurationVersions).values({
      id: latest,
      workspaceId,
      status: "uploaded",
      createdAt: Date.now() + 1,
      ingressAttributes: { commitSha: "new-after-run", branch: "feature" },
    });
    for (const [mode, versionId, commitSha, branch] of [
      ["current", latest, "new-after-run", "feature"],
      ["original", configurationVersionId, "abc123", "main"],
    ] as const) {
      const rerun = await expectSuccessResponse(await post(`${runPath(id)}/actions/rerun`, { mode }), 201, "runs");
      expect(rerun.id).not.toBe(id);
      expect(rerun.attributes["rerun"]).toMatchObject({ mode, sourceRunId: id });
      if (mode === "current")
        expect(rerun.attributes["rerun"]).toMatchObject({
          changedSinceSource: expect.arrayContaining(["configuration"]),
        });
      const provenance = await read(`${runPath(rerun.id)}/provenance`);
      expect(provenance.data.attributes.manifest.configuration).toMatchObject({ versionId, commitSha, branch });
    }
  });

  it("rejects organization-token run creation with an actionable 403 (issue #606)", async () => {
    const response = await request(`/api/v2/workspaces/${workspaceId}/runs`, {
      method: "POST",
      headers: orgHeaders,
      body: JSON.stringify({ data: { type: "runs", attributes: { message: "org token run" } } }),
    });
    expect(response.status).toBe(403);
    const body = (await response.json()) as { errors: { detail?: string }[] };
    expect(body.errors[0]?.detail).toBe("Organization tokens cannot create runs. Use a team token or user token.");
  });

  it("lists exactly the runs the discard action accepts (issue #616)", async () => {
    const accepted = ["pending", "planned", "planned_and_saved", "policy_soft_failed", "unreachable"];
    const rejected = ["planning", "applying", "applied", "discarded"];
    const idFor = (status: string) => (status === "planned" ? includedRunId : `run-${status}-${seed.suffix}`);
    await db.insert(runs).values(
      [...accepted, ...rejected]
        .filter((status) => status !== "planned")
        .map((status) => ({
          id: idFor(status),
          workspaceId,
          status,
          createdAt: Date.now(),
        })),
    );
    const body = await read(`${workspaceRuns}?filter[status_group]=discardable&page[size]=50`);
    const entries = expectCollection(body, "runs");
    expect(entries.map((row) => row.id).sort()).toEqual(accepted.map(idFor).sort());
    expect(body.meta.pagination["total-count"]).toBe(accepted.length);
    for (const { id, attributes } of entries) {
      expect(attributes).toMatchObject({ actions: { "is-discardable": true }, permissions: { "can-discard": true } });
      expect((await post(`${runPath(id)}/actions/discard`)).status).toBe(202);
      expect((await show(id)).attributes).toMatchObject({
        status: "discarded",
        actions: { "is-discardable": false },
        permissions: { "can-discard": false },
      });
    }
    for (const status of rejected) {
      const id = idFor(status);
      await expectErrorResponse(await post(`${runPath(id)}/actions/discard`), 409);
      expect((await show(id)).attributes).toMatchObject({
        status,
        actions: { "is-discardable": false },
        permissions: { "can-discard": false },
      });
    }
  });

  it("includes every requested run resource on detail reads", async () => {
    const include = encodeURIComponent(
      "plan,apply,workspace,cost_estimate,configuration_version,configuration_version.ingress_attributes",
    );
    const response = await request(`/api/v2/runs/${includedRunId}?include=${include}`, { headers });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      included?: { id: string; type: string; attributes?: Record<string, unknown> }[];
    };
    expect(body.included).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: `plan-${includedRunId}`,
          type: "plans",
          attributes: expect.objectContaining({ status: "finished" }),
        }),
        expect.objectContaining({
          id: `apply-${includedRunId}`,
          type: "applies",
          attributes: expect.objectContaining({ status: "pending" }),
        }),
        expect.objectContaining({
          id: workspaceId,
          type: "workspaces",
          attributes: expect.objectContaining({ name: `runs-${seed.suffix}`, locked: false }),
        }),
        expect.objectContaining({
          id: `ce-${includedRunId}`,
          type: "cost-estimates",
          attributes: expect.objectContaining({ status: "finished", "terrence:infracost-enabled": false }),
        }),
        expect.objectContaining({
          id: configurationVersionId,
          type: "configuration-versions",
          attributes: expect.objectContaining({ status: "uploaded" }),
        }),
        expect.objectContaining({
          id: configurationVersionId,
          type: "ingress-attributes",
          attributes: expect.objectContaining({ "commit-sha": "abc123", branch: "main" }),
        }),
      ]),
    );
    expect(body.included?.some((resource): boolean => resource.type === "users")).toBe(false);
  });

  it("intersects commit and actor searches before counting organization runs", async () => {
    const otherId = `run-other-${seed.suffix}`;
    await db.insert(runs).values([
      { id: otherId, workspaceId, configurationVersionId, status: "applied", createdAt: Date.now() },
      { id: `run-no-cv-${seed.suffix}`, workspaceId, createdBy: seed.userId, status: "applied", createdAt: Date.now() },
    ]);
    for (const [commit, user, expected] of [
      ["abc", seed.username, [includedRunId]],
      ["missing", seed.username, []],
      ["abc", "no-such-user", []],
    ] as const) {
      const body = await read(`${orgRuns}?search[commit]=${commit}&search[user]=${user}&page[number]=1&page[size]=10`);
      expect(expectCollection(body, "runs").map((row) => row.id)).toEqual([...expected]);
      expect(body.meta.pagination["total-count"]).toBe(expected.length);
    }
  });

  it("returns full run resources from queue and policy override actions", async () => {
    const id = `run-queued-${seed.suffix}`;
    await db.insert(runs).values({ id, workspaceId, status: "plan_queued", createdAt: Date.now() });
    const queued = await expectSuccessResponse(await post(`${runPath(id)}/actions/queue`), 200, "runs");
    expectRun(queued, id, "pending");
    expect((await show(id)).attributes["status"]).toBe("pending");

    await seedOverridablePolicyCheck(includedRunId);
    const override = `${runPath(includedRunId)}/actions/override-policy`;
    await expectErrorResponse(await post(override), 422);
    const overridden = await expectSuccessResponse(
      await post(override, {
        data: { type: "runs", attributes: { comment: "Accepted risk for this workspace." } },
      }),
      200,
      "runs",
    );
    expectRun(overridden, includedRunId, "planned");
    expect((await show(includedRunId)).attributes["status"]).toBe("planned");
  });

  it("paginates workspace, organization and queue runs with their requested plans and applies", async () => {
    const { id } = await create();
    const queue = `${orgRuns}/queue`;
    for (const path of [workspaceRuns, orgRuns, queue]) {
      const body = await read(`${path}?include=plan%2Capply&page[number]=1&page[size]=10`);
      const items = expectCollection(body, "runs");
      const ids = path === queue ? [id] : [id, includedRunId];
      expect(items.map((row) => row.id)).toEqual(ids);
      expectPaginationMeta(body);
      expect(body.meta.pagination["total-count"]).toBe(ids.length);
      const keys = body.included.map((row: { type: string; id: string }) => `${row.type}:${row.id}`);
      expect(keys.sort()).toEqual(ids.flatMap((runId) => [`plans:plan-${runId}`, `applies:apply-${runId}`]).sort());
    }
  });

  it("shows pending plan and apply resources for the run", async () => {
    const { id } = await create();
    const plan = await expectSuccessResponse(await request(`${runPath(id)}/plan`, { headers }), 200, "plans");
    expect(plan.id).toBe(`plan-${id}`);
    expect(plan.attributes["status"]).toBe("pending");
    expectSelfLink(plan, `/api/v2/plans/plan-${id}`);
    const apply = await expectSuccessResponse(
      await request(`/api/v2/applies/apply-${id}`, { headers }),
      200,
      "applies",
    );
    expect(apply.id).toBe(`apply-${id}`);
    expect(apply.attributes["status"]).toBe("pending");
    expect(apply.attributes["status-timestamps"]).toBeTypeOf("object");
    expectSelfLink(apply, `/api/v2/applies/apply-${id}`);
  });

  it("schedules a future apply and rejects past and repeated requests (21.4)", async () => {
    const schedule = (time: string) =>
      post(`${runPath(includedRunId)}/actions/schedule-apply`, {
        data: { type: "runs", attributes: { "apply-at": time } },
      });
    await expectErrorResponse(await schedule(new Date(Date.now() - 60_000).toISOString()), 422);
    const future = new Date(Date.now() + 7_200_000).toISOString();
    const scheduled = await expectSuccessResponse(await schedule(future), 200, "runs");
    expect(scheduled.attributes).toMatchObject({ status: "confirmed", "scheduled-at": future });
    await expectErrorResponse(await schedule(new Date(Date.now() + 3_600_000).toISOString()), 409);
    const row = await db.query.runs.findFirst({ where: eq(runs.id, includedRunId) });
    expect(row).toMatchObject({ scheduledAt: Date.parse(future), status: "confirmed" });
  });

  it("acknowledges the module callback only for its matching run token (COMP-14)", async () => {
    const { mintRunToken } = await import("../../src/lib/run-token");
    const { id } = await create();
    const token = await mintRunToken(id, workspaceId, seed.orgId);
    const callback = (target: string, auth: string) =>
      request(`${runPath(target)}/modules`, {
        method: "POST",
        headers: jsonHeaders(auth),
        body: JSON.stringify({ modules: [{ source: "registry.terraform.io/hashicorp/aws" }] }),
      });
    const response = await callback(id, token);
    expect(response.status).toBe(201);
    expect((await response.json()).data.modules).toEqual([]);
    expect((await callback(includedRunId, token)).status).toBe(404);
    expect((await callback(id, "invalid-token")).status).toBe(404);
  });

  it("records a discard comment and event before deleting the run", async () => {
    const { id } = await create();
    const path = runPath(id);
    const comment = "Discarded after review";
    expect((await post(`${path}/actions/discard`, { data: { type: "runs", attributes: { comment } } })).status).toBe(
      202,
    );
    const comments = expectCollection(await read(`${path}/comments`), "comments");
    expect(comments).toMatchObject([{ attributes: { body: comment } }]);
    const events = expectCollection(await read(`${path}/run-events`), "run-events");
    expect(events.map((event) => event.attributes["action"])).toContain("discard");
    expect(events.find((event) => event.id === `re-${comments[0]!.id}`)).toMatchObject({
      attributes: { action: "comment", "actor-username": seed.username },
      relationships: { comment: { data: { id: comments[0]!.id, type: "comments" } } },
    });
    await expectNoContent(await request(path, { method: "DELETE", headers }));
    await expectErrorResponse(await request(path, { headers }), 404);
  });
});
