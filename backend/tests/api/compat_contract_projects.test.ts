import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { projects } from "../../src/db/schema";
import {
  cleanupSeed,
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

describe("remote-workflow projects contract", () => {
  const seed = seedOrg("prj");
  const headers = jsonHeaders(seed.token);
  let projectId = "";

  beforeAll(async () => {
    await persistSeed(seed);
  });

  afterAll(async () => {
    await db.delete(projects).where(eq(projects.id, projectId));
    await cleanupSeed(seed);
  });

  it("creates a project with the documented shape", async () => {
    const resource = await expectSuccessResponse(
      await request(`/api/v2/organizations/${seed.orgName}/projects`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          data: {
            type: "projects",
            attributes: { name: `contract-project-${seed.suffix}` },
          },
        }),
      }),
      201,
      "projects",
    );
    projectId = resource.id;
    expect(projectId.startsWith("prj-")).toBe(true);
    expect(resource.attributes["name"]).toBe(`contract-project-${seed.suffix}`);
    expect(resource.attributes["description"] === "" || resource.attributes["description"] === null).toBe(true);
    expect(resource.attributes["workspace-count"]).toBe(0);
    expect(resource.attributes["team-count"]).toBe(0);
    expect(resource.attributes["default-execution-mode"]).toBe("remote");
    expect(resource.attributes["setting-overwrites"]).toMatchObject({
      "execution-mode": false,
    });
    expect(resource.attributes["permissions"]).toMatchObject({
      "can-update": true,
      "can-destroy": true,
      "can-create-workspace": true,
    });
    expect(resource.relationships?.["organization"]).toMatchObject({
      data: { id: seed.orgName, type: "organizations" },
    });
    expectSelfLink(resource, "/api/v2/projects/");
  });

  it("shows a project", async () => {
    const resource = await expectSuccessResponse(
      await request(`/api/v2/projects/${projectId}`, { headers }),
      200,
      "projects",
    );
    expect(resource.attributes["name"]).toBe(`contract-project-${seed.suffix}`);
    expect(resource.relationships?.["organization"]).toMatchObject({
      data: { id: seed.orgName, type: "organizations" },
    });
  });

  it("lists projects with pagination metadata", async () => {
    const response = await request(`/api/v2/organizations/${seed.orgName}/projects?page[number]=1&page[size]=10`, {
      headers,
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    const items = expectCollection(body, "projects");
    expect(items.map((p) => p.id)).toContain(projectId);
    expectPaginationMeta(body);
  });

  // Regression: 19d7edb
  it("rejects mismatched resource types and blank project names without a partial rename", async () => {
    const path = `/api/v2/projects/${projectId}`;
    for (const [type, name] of [
      ["workspaces", "invalid-rename"],
      ["projects", ""],
      ["projects", " \t"],
    ]) {
      const body = JSON.stringify({ data: { type, attributes: { name } } });
      await expectErrorResponse(await request(path, { method: "PATCH", headers, body }), 422);
    }
    expect((await (await request(path, { headers })).json()).data.attributes.name).toBe(
      `contract-project-${seed.suffix}`,
    );
  });

  // Regression: aafead7
  it("applies the same validation to POST and PATCH without saving partial tag lists", async () => {
    const path = `/api/v2/projects/${projectId}/tag-bindings`;
    const valid = { type: "tag-bindings", attributes: { key: "region", value: "west" } };
    for (const method of ["POST", "PATCH"]) {
      for (const invalid of [
        valid,
        valid.attributes,
        { attributes: { key: "", value: "v" } },
        { attributes: { key: "name", value: null } },
      ]) {
        await expectErrorResponse(
          await request(path, { method, headers, body: JSON.stringify({ data: [valid, invalid] }) }),
          422,
        );
      }
      expect((await (await request(path, { headers })).json()).data).toEqual([]);
    }
  });

  it("updates a project", async () => {
    const resource = await expectSuccessResponse(
      await request(`/api/v2/projects/${projectId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          data: {
            type: "projects",
            attributes: { description: "updated description" },
          },
        }),
      }),
      200,
      "projects",
    );
    expect(resource.attributes["description"]).toBe("updated description");
  });

  it("destroys a project", async () => {
    await expectNoContent(await request(`/api/v2/projects/${projectId}`, { method: "DELETE", headers }));
    await expectErrorResponse(await request(`/api/v2/projects/${projectId}`, { headers }), 404);
  });
});
