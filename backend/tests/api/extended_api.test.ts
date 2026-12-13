import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../src/db";
import { organizations, users } from "../../src/db/schema";
import { deleteOrganization } from "../../src/lib/lifecycle";
import { probeCgroupRoot, resetCgroupRootCache } from "../../src/lib/run-cgroup";
import { executeRun } from "../../src/worker";
import { jsonHeaders, request } from "./compat_contract_helpers";
import { validTarGzip } from "./test-archives";

describe("API v2 workspace workflows", () => {
  const suffix = crypto.randomUUID();
  const username = `ext-${suffix}`;
  const org = `ext-org-${suffix}`;
  const isolated = `isolated-${suffix}`;
  let headers: Record<string, string> = { "Content-Type": "application/vnd.api+json" };

  const call = async (path: string, method = "GET", data?: unknown, status = 200) => {
    const response = await request(`/api/v2${path}`, {
      method,
      headers,
      ...(data === undefined ? {} : { body: JSON.stringify({ data }) }),
    });
    expect(response.status, response.status === status ? undefined : await response.clone().text()).toBe(status);
    return response;
  };
  const createOrg = (name: string) =>
    call("/organizations", "POST", { type: "organizations", attributes: { name } }, 201);
  const createWorkspace = async (name: string): Promise<string> => {
    const response = await call(
      `/organizations/${org}/workspaces`,
      "POST",
      {
        type: "workspaces",
        attributes: { name, "auto-apply": false },
      },
      201,
    );
    return (await response.json()).data.id;
  };

  beforeAll(async () => {
    const credentials = { username, password: "extpassword" };
    await call("/users", "POST", { type: "users", attributes: credentials }, 201);
    const login = await call("/users/login", "POST", { attributes: credentials });
    headers = jsonHeaders((await login.json()).data.attributes.token);
    await createOrg(org);
  }, 30_000);

  afterAll(async () => {
    const owned = await db.query.organizations.findMany({
      where: inArray(organizations.name, [org, isolated, `${isolated}-updated`]),
    });
    for (const row of owned) await deleteOrganization(row.id);
    await db.delete(users).where(eq(users.username, username));
  });

  it("persists execution settings and both workspace tags", async () => {
    const path = `/workspaces/${await createWorkspace("settings")}`;
    const attributes = { "auto-apply": true, "terraform-version": "1.6.0" };
    const patched = await call(path, "PATCH", { attributes });
    expect((await patched.json()).data.attributes).toMatchObject(attributes);
    const keys = ["env:production", "team:platform"];
    const tags = `${path}/relationships/tags`;
    await call(
      tags,
      "POST",
      keys.map((key) => ({ type: "tags", attributes: { key } })),
      201,
    );
    const listed = (await (await call(tags)).json()).data;
    expect(listed.map((tag: { attributes: { name: string } }) => tag.attributes.name).sort()).toEqual(keys);
  });

  it("reads edited environment variables and stops returning deleted ones", async () => {
    const collection = `/workspaces/${await createWorkspace("variables")}/vars`;
    const attributes = { key: "DB_HOST", value: "postgres.internal", category: "env", sensitive: false };
    const created = await call(collection, "POST", { type: "vars", attributes }, 201);
    const path = `${collection}/${(await created.json()).data.id}`;
    expect((await (await call(path)).json()).data.attributes).toMatchObject(attributes);
    const value = "postgres-cluster.internal";
    await call(path, "PATCH", { type: "vars", attributes: { value } });
    expect((await (await call(path)).json()).data.attributes).toMatchObject({ ...attributes, value });
    await call(path, "DELETE", undefined, 204);
    await call(path, "GET", undefined, 404);
  });

  it("runs the uploaded configuration and serves its completed plan log", async () => {
    const workspaceId = await createWorkspace("plan");
    const path = `/workspaces/${workspaceId}`;
    const version = await call(
      `${path}/configuration-versions`,
      "POST",
      {
        type: "configuration-versions",
        attributes: { "auto-queue-runs": false },
      },
      201,
    );
    const versionId = (await version.json()).data.id;
    const config = `/configuration-versions/${versionId}`;
    const archive = validTarGzip("extended");
    const upload = await request(`/api/v2${config}/upload`, {
      method: "PUT",
      headers: { Authorization: headers["Authorization"]! },
      body: archive,
    });
    expect(upload.status).toBe(200);
    expect((await (await call(config)).json()).data.attributes.status).toBe("uploaded");
    expect(new Uint8Array(await (await call(`${config}/download`)).arrayBuffer())).toEqual(archive);

    const created = await call(
      "/runs",
      "POST",
      {
        type: "runs",
        attributes: { message: "Review uploaded configuration", "plan-only": true },
        relationships: {
          workspace: { data: { id: workspaceId, type: "workspaces" } },
          "configuration-version": { data: { id: versionId, type: "configuration-versions" } },
        },
      },
      201,
    );
    const runId = (await created.json()).data.id;
    const listed = (await (await call(`${path}/runs`)).json()).data;
    expect(listed).toMatchObject([
      { id: runId, relationships: { "configuration-version": { data: { id: versionId } } } },
    ]);

    // The test worker simulates plans. Disable host cgroup discovery for this invocation.
    expect(process.env.NODE_ENV).toBe("test");
    resetCgroupRootCache();
    try {
      expect(probeCgroupRoot({ TERRENCE_RUN_CGROUPS_DISABLED: "true" })).toBeNull();
      await executeRun(runId);
    } finally {
      resetCgroupRootCache();
    }
    const run = await call(`/runs/${runId}`);
    expect((await run.json()).data.attributes.status).toBe("planned_and_finished");
    const log = await call(`/runs/${runId}/plan/log`);
    expect(await log.text()).toContain("Simulated plan completed successfully");
  }, 30_000);

  it("lists and downloads the state uploaded under an explicit workspace lock", async () => {
    const path = `/workspaces/${await createWorkspace("state")}`;
    await call(`${path}/actions/lock`, "POST");
    const state = JSON.stringify({ version: 4, serial: 1, lineage: "test-lineage", resources: [] });
    const collection = `${path}/state-versions`;
    const created = await call(
      collection,
      "POST",
      {
        type: "state-versions",
        attributes: { serial: 1, state, md5: createHash("md5").update(state).digest("base64") },
      },
      201,
    );
    const id = (await created.json()).data.id;
    expect((await (await call(collection)).json()).data).toMatchObject([{ id, attributes: { serial: 1 } }]);
    expect(await (await call(`/state-versions/${id}/download`)).text()).toBe(state);
    await call(`${path}/actions/unlock`, "POST");
  });

  it("renames and deletes a separate organization", async () => {
    await createOrg(isolated);
    const name = `${isolated}-updated`;
    await call(`/organizations/${isolated}`, "PATCH", { attributes: { name } });
    await call(`/organizations/${name}`, "DELETE", undefined, 204);
    await call(`/organizations/${name}`, "GET", undefined, 404);
  });
});
