import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { db } from "../../src/db";
import { organizationMemberships, projects } from "../../src/db/schema";
import {
  cleanupSeed,
  expectCollection,
  expectErrorResponse,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("project-owned variable sets", () => {
  const seed = seedOrg("varsets");
  const other = seedOrg("foreign-varsets");
  const project = `prj-${seed.suffix}`;
  const sibling = `prj-2-${seed.suffix}`;
  const foreign = `prj-${other.suffix}`;
  const headers = jsonHeaders(seed.token);
  const collection = `/api/v2/organizations/${seed.orgName}/varsets`;
  const save = (attributes: Record<string, unknown>, id?: string) =>
    request(id ? `/api/v2/varsets/${id}` : collection, {
      method: id ? "PATCH" : "POST",
      headers,
      body: JSON.stringify({ data: { type: "varsets", attributes } }),
    });

  beforeAll(async () => {
    await persistSeed(seed);
    await persistSeed(other);
    await db
      .insert(organizationMemberships)
      .values({ id: crypto.randomUUID(), userId: seed.userId, orgId: other.orgId, role: "owner" });
    await db.insert(projects).values([
      { id: project, orgId: seed.orgId, name: "Primary" },
      { id: sibling, orgId: seed.orgId, name: "Sibling" },
      { id: foreign, orgId: other.orgId, name: "Foreign" },
    ]);
  });
  afterAll(async () => {
    await cleanupSeed(other);
    await cleanupSeed(seed);
  });

  it("filters global and project-owned sets by project and keeps their ownership immutable", async () => {
    const global = await expectSuccessResponse(await save({ name: "Global", global: true }), 201, "varsets");
    const owned = await expectSuccessResponse(
      await save({ name: "Owned", "parent-project-id": project }),
      201,
      "varsets",
    );
    const adjacent = await expectSuccessResponse(
      await save({ name: "Adjacent", "parent-project-id": sibling }),
      201,
      "varsets",
    );
    expect(global.attributes).toMatchObject({ "parent-project-id": null, global: true });
    expect(owned.attributes).toMatchObject({ "parent-project-id": project, global: false });
    const list = async (filter?: string) => {
      const query = filter ? "?" + new URLSearchParams({ "filter[project][id]": filter }) : "";
      const response = await request(collection + query, { headers });
      expect(response.status).toBe(200);
      return expectCollection(await response.json(), "varsets");
    };
    const all = await list();
    expect(all).toHaveLength(3);
    for (const item of [global, owned, adjacent]) {
      expect(item.id).toStartWith("varset-");
      expect(all.find(({ id }) => id === item.id)?.attributes).toEqual(item.attributes);
    }
    expect((await list(project)).map(({ id }) => id)).toEqual([owned.id]);
    expect((await list(sibling)).map(({ id }) => id)).toEqual([adjacent.id]);

    for (const patch of [{ "parent-project-id": null }, { "parent-project-id": sibling }, { global: true }]) {
      await expectErrorResponse(await save(patch, owned.id), 422);
    }
    const shown = await expectSuccessResponse(
      await request(`/api/v2/varsets/${owned.id}`, { headers }),
      200,
      "varsets",
    );
    expect(shown.attributes).toMatchObject({ "parent-project-id": project, global: false });
  });

  it("rejects global project ownership and parents from another organization even for an owner of both", async () => {
    await expectErrorResponse(await save({ name: "Global project", global: true, "parent-project-id": project }), 422);
    await expectErrorResponse(await save({ name: "Cross-org", "parent-project-id": foreign }), 422);
  });
});
