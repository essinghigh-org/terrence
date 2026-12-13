import { afterAll, beforeAll, describe, expect, it } from "bun:test";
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
  const collection = `/api/v2/organizations/${seed.orgName}/projects`;
  const create = async (name: string) =>
    expectSuccessResponse(
      await request(collection, {
        method: "POST",
        headers,
        body: JSON.stringify({ data: { type: "projects", attributes: { name } } }),
      }),
      201,
      "projects",
    );

  beforeAll(() => persistSeed(seed));
  afterAll(() => cleanupSeed(seed));

  it("creates, lists, updates and deletes the same project by its provider ID", async () => {
    const name = "Infrastructure";
    const resource = await create(name);
    const path = `/api/v2/projects/${resource.id}`;
    expect(resource.id).toStartWith("prj-");
    expect(resource.attributes).toMatchObject({
      name,
      "workspace-count": 0,
      "team-count": 0,
      "default-execution-mode": "remote",
      "setting-overwrites": { "execution-mode": false },
      permissions: { "can-update": true, "can-destroy": true, "can-create-workspace": true },
    });
    expect(resource.attributes["description"] === "" || resource.attributes["description"] === null).toBe(true);
    expect(resource.relationships?.["organization"]).toMatchObject({
      data: { id: seed.orgName, type: "organizations" },
    });
    expectSelfLink(resource, "/api/v2/projects/");

    const response = await request(`${collection}?page[number]=1&page[size]=10`, { headers });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(expectCollection(body, "projects").map((item) => item.id)).toContain(resource.id);
    expectPaginationMeta(body);

    const description = "Core infrastructure";
    const updated = await expectSuccessResponse(
      await request(path, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ data: { type: "projects", id: resource.id, attributes: { description } } }),
      }),
      200,
      "projects",
    );
    expect(updated.attributes).toMatchObject({ name, description });
    const read = await expectSuccessResponse(await request(path, { headers }), 200, "projects");
    expect(read).toEqual(updated);
    expect(read.relationships?.["organization"]).toEqual(resource.relationships?.["organization"]);
    await expectNoContent(await request(path, { method: "DELETE", headers }));
    await expectErrorResponse(await request(path, { headers }), 404);
  });

  // Regression: 19d7edb
  it("rejects mismatched resource types and blank names without a partial edit", async () => {
    const project = await create("Network");
    const path = `/api/v2/projects/${project.id}`;
    for (const [type, name] of [
      ["workspaces", "invalid-rename"],
      ["projects", ""],
      ["projects", " \t"],
    ]) {
      const body = JSON.stringify({ data: { type, attributes: { name, description: "unauthorized change" } } });
      await expectErrorResponse(await request(path, { method: "PATCH", headers, body }), 422);
    }
    const read = await expectSuccessResponse(await request(path, { headers }), 200, "projects");
    expect(read.attributes).toMatchObject({ name: "Network", description: project.attributes["description"] });
  });

  // Regression: aafead7
  it("rejects malformed or duplicate bindings without saving the valid part of the request", async () => {
    const project = await create("Applications");
    const path = `/api/v2/projects/${project.id}/tag-bindings`;
    const valid = { type: "tag-bindings", attributes: { key: "region", value: "west" } };
    for (const method of ["POST", "PATCH"]) {
      for (const invalid of [
        valid,
        { key: "environment", value: "prod" },
        { type: "tag-bindings", attributes: { key: "", value: "v" } },
        { type: "tag-bindings", attributes: { key: "name", value: null } },
      ]) {
        await expectErrorResponse(
          await request(path, { method, headers, body: JSON.stringify({ data: [valid, invalid] }) }),
          422,
        );
      }
      expect((await (await request(path, { headers })).json()).data).toEqual([]);
    }
    const created = await request(path, { method: "POST", headers, body: JSON.stringify({ data: valid }) });
    expect(created.status).toBe(201);
    expect((await created.json()).data).toMatchObject([valid]);
  });
});
