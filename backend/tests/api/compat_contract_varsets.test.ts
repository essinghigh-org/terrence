import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fc from "fast-check";
import { db } from "../../src/db";
import { workspaces } from "../../src/db/schema";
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

describe("remote-workflow variable sets contract", () => {
  const seed = seedOrg("varset");
  const headers = jsonHeaders(seed.token);
  const workspaceId = `workspace-${seed.suffix}`;

  const collection = `/api/v2/organizations/${seed.orgName}/varsets`;
  const name = `contract-varset-${seed.suffix}`;
  const save = async (path: string, method: "POST" | "PATCH", fields: object) =>
    expectSuccessResponse(
      await request(path, {
        method,
        headers,
        body: JSON.stringify({ data: { type: "varsets", ...fields } }),
      }),
      method === "POST" ? 201 : 200,
      "varsets",
    );
  const create = () =>
    save(collection, "POST", {
      attributes: { name, description: "contract test varset", global: false, priority: false },
    });

  beforeEach(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: `varsets-${seed.suffix}`, orgId: seed.orgId });
  });

  afterEach(async () => {
    await cleanupSeed(seed);
  });

  it("creates and lists a variable set, retains its workspace on update and removes the set", async () => {
    const created = await create();
    expect(created.id).toMatch(/^varset-/);
    const path = `/api/v2/varsets/${created.id}`;
    const show = async () => expectSuccessResponse(await request(path, { headers }), 200, "varsets");
    const parent = { data: { id: seed.orgName, type: "organizations" } };
    for (const resource of [created, await show()]) {
      expect(resource).toMatchObject({
        id: created.id,
        attributes: { name, description: "contract test varset", global: false, priority: false, "workspace-count": 0 },
        relationships: { parent, workspaces: { data: [] } },
      });
      expectSelfLink(resource, path);
    }
    const response = await request(`${collection}?page[number]=1&page[size]=10`, { headers });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(expectCollection(body, "varsets")).toMatchObject([{ id: created.id, attributes: { name } }]);
    expectPaginationMeta(body);
    expect(body.meta.pagination).toMatchObject({ "page-size": 10, "total-count": 1 });
    const assignments = { data: [{ type: "workspaces", id: workspaceId }] };
    await expectNoContent(
      await request(`${path}/relationships/workspaces`, {
        method: "POST",
        headers,
        body: JSON.stringify(assignments),
      }),
    );
    expect((await show()).relationships?.["workspaces"]).toEqual(assignments);
    const updated = await save(path, "PATCH", { attributes: { description: "updated", priority: true } });
    for (const resource of [updated, await show()]) {
      expect(resource).toMatchObject({
        id: created.id,
        attributes: { name, description: "updated", priority: true, "workspace-count": 1 },
        relationships: { parent, workspaces: assignments },
      });
    }
    await expectNoContent(await request(path, { method: "DELETE", headers }));
    await expectErrorResponse(await request(path, { headers }), 404);
  });

  it("persists repeated workspace replacements, including duplicates and clears", async () => {
    const secondId = `ws-second-${seed.suffix}`;
    await db.insert(workspaces).values({ id: secondId, name: "second", orgId: seed.orgId });
    const { id } = await create();
    const path = `/api/v2/varsets/${id}`;
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom(workspaceId, secondId), { maxLength: 6 }), async (ids) => {
        const data = ids.map((id) => ({ id, type: "workspaces" }));
        const expected = [...new Set(ids)].sort();
        for (let i = 0; i < 2; i++) {
          const updated = await save(`${path}?include=workspaces`, "PATCH", {
            relationships: { workspaces: { data } },
          });
          expect(updated.id).toBe(id);
          expect(updated.attributes["workspace-count"]).toBe(expected.length);
          const links = updated.relationships?.["workspaces"] as { data: { id: string }[] };
          expect(links.data.map((link) => link.id).sort()).toEqual(expected);
        }
        const read = await request(`${path}/relationships/workspaces`, { headers });
        expect(read.status).toBe(200);
        expect((await read.json()).data).toEqual(expected.map((id) => ({ type: "workspaces", id })));
      }),
      { numRuns: 16, seed: 8400, examples: [[[workspaceId, secondId]], [[secondId, secondId]], [[]]] },
    );
  });
});
