import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { db, isPostgres } from "../../src/db";
import {
  apiTokens,
  explorerCatalogMemberships,
  explorerSavedQueries,
  explorerWorkspaceInventory,
  projects,
  organizations,
  organizationMemberships,
  teams,
  workspaces,
} from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import {
  cleanupSeed,
  expectErrorResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("Explorer API", () => {
  const seed = seedOrg("explorer");
  const { orgId, orgName, token, suffix } = seed;
  const other = `other-${suffix}`;
  const reader = `reader-${suffix}`;
  const view = { type: "explorer-views", name: "saved", query: { type: "workspaces" } };
  const explore = (path: string, method = "GET", data?: unknown, auth = token) =>
    request(`/api/v2/organizations/${orgName}/explorer${path}`, {
      method,
      headers: jsonHeaders(auth),
      ...(data === undefined ? {} : { body: JSON.stringify({ data }) }),
    });

  const inspect = (path: string) => explore(path, "GET", undefined, reader);

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(organizations).values({ id: other, name: other });
    await db
      .insert(organizationMemberships)
      .values({ id: `other-membership-${suffix}`, orgId: other, userId: seed.userId, role: "owner" });
    const projectId = `prj-${suffix}`;
    await db.insert(projects).values({ id: projectId, orgId, name: "Default Project" });
    await db.insert(workspaces).values({
      id: `ws-${suffix}`,
      orgId,
      projectId,
      name: "explorer-ws",
      terraformVersion: "1.5.7",
    });
    await db.insert(teams).values({
      id: reader,
      orgId,
      name: "readers",
      organizationAccess: { "read-workspaces": true },
    });
    await db.insert(apiTokens).values({ id: reader, token: hashAuthenticationToken(reader), teamId: reader });
  });
  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, other));
    await cleanupSeed(seed);
  });

  test("returns workspace attributes and rejects unmapped fields before pagination", async () => {
    for (const filter of ["", "&filter[0][current_resource_count][gteq][0]=0&sort=-current_resource_count"]) {
      const res = await explore(`?type=workspaces${filter}`);
      expect(res.status).toBe(200);
      expect((await res.json()).data).toMatchObject([
        { type: "workspaces", attributes: { organization_name: orgName, workspace_name: "explorer-ws" } },
      ]);
    }
    await expectErrorResponse(await explore("?type=workspaces&filter[0][unknown_field][is][0]=value"), 422);
  });

  // Regression: 0afafd6
  test("create and update enforce the same name, type and data bounds without modifying valid views", async () => {
    const name = "x".repeat(255);
    const created = await explore("/views", "POST", { ...view, name: ` ${name} ` });
    expect(created.status).toBe(201);
    const path = `/views/${(await created.json()).data.id}`;
    try {
      for (const invalid of [
        null,
        [],
        { ...view, name: " " },
        { ...view, name: name + "x" },
        { ...view, type: "workspaces" },
        { ...view, query: [], query_type: "workspaces" },
        { ...view, query: { type: "workspaces", fields: ["unknown"] } },
      ]) {
        await expectErrorResponse(await explore("/views", "POST", invalid), 422);
        await expectErrorResponse(await explore(path, "PATCH", invalid), 422);
      }
      expect((await (await explore("/views")).json()).data).toMatchObject([
        { attributes: { name, query: view.query } },
      ]);
      const updated = await explore(path, "PATCH", {
        type: "explorer-saved-queries",
        name,
        query: { fields: ["name"] },
      });
      expect(updated.status).toBe(200);
      expect((await (await explore(path)).json()).data.attributes.query).toMatchObject({
        type: "workspaces",
        fields: ["name"],
      });
    } finally {
      await db.delete(explorerSavedQueries).where(eq(explorerSavedQueries.orgId, orgId));
    }
  });

  // Regression: cf140e0
  test("workspace readers can inspect a saved view but cannot change it by any write method", async () => {
    const saved = await explore("/views", "POST", view);
    expect(saved.status).toBe(201);
    const { id } = (await saved.json()).data;
    const path = `/views/${id}`;
    expect((await (await inspect("/views")).json()).data).toMatchObject([{ id }]);
    expect((await (await inspect(path)).json()).data).toMatchObject({ id, attributes: { name: view.name } });
    expect((await (await inspect(path + "/results")).json()).data).toMatchObject([
      { attributes: { workspace_name: "explorer-ws" } },
    ]);
    const csv = await inspect(path + "/csv");
    expect(csv.status).toBe(200);
    expect(await csv.text()).toContain("explorer-ws");

    // The owner has access to both organizations, but a view belongs to only one.
    const otherPath = `/api/v2/organizations/${other}/explorer`;
    expect((await request(otherPath + "/views", { headers: jsonHeaders(token) })).status).toBe(200);
    for (const method of ["GET", "DELETE"]) {
      await expectErrorResponse(await request(otherPath + path, { method, headers: jsonHeaders(token) }), 404);
    }
    for (const method of ["POST", "PATCH", "DELETE"]) {
      await expectErrorResponse(
        await explore(
          method === "POST" ? "/views" : path,
          method,
          method === "DELETE" ? undefined : { ...view, name: "changed" },
          reader,
        ),
        404,
      );
    }
    expect((await (await explore("/views")).json()).data).toMatchObject([{ attributes: { name: view.name } }]);
    expect((await explore(path, "DELETE")).status).toBe(200);
  });

  // Regression: 02ff877 c0d8c99
  test("equal timestamps paginate deterministically and corrupt queries affect only their own page", async () => {
    const ids = ["a", "b", "c", "d"].map((key) => `sq-${key}-${suffix}`);
    const badId = `sq-z-${suffix}`;
    // Simulate a saved sort on a field that no longer exists. Insert opposite to the ID tiebreak.
    await db.insert(explorerSavedQueries).values(
      [badId, ...ids.toReversed()].map((id) => ({
        id,
        orgId,
        name: id,
        queryType: "workspaces",
        query: id === badId ? { sort: "-removed_field" } : view.query,
        createdAt: 500,
      })),
    );
    try {
      for (const number of [1, 2]) {
        const res = await inspect(`/views?page[size]=2&page[number]=${number}`);
        expect(res.status).toBe(200);
        const page = await res.json();
        expect(page.meta.pagination["total-count"]).toBe(5);
        expect(page.data.map((row: { id: string }) => row.id)).toEqual(ids.slice((number - 1) * 2, number * 2));
      }
      const path = `/views/${badId}`;
      for (const read of ["/views?page[size]=2&page[number]=3", path, path + "/results", path + "/csv"]) {
        await expectErrorResponse(await inspect(read), 500);
      }
      const removed = await explore(path, "DELETE");
      expect(removed.status).toBe(200);
      expect((await removed.json()).data).toMatchObject({ id: badId, type: "explorer-saved-queries" });
      await expectErrorResponse(await inspect(path), 404);

      if (!isPostgres) {
        // SQLite stores JSON as text. Decoding every row before slicing would
        // fail on malformed JSON on either side of the requested page.
        const outside = ids.filter((_, index) => index !== 1);
        await db.update(explorerSavedQueries).set({ query: sql`'{'` }).where(inArray(explorerSavedQueries.id, outside));
        const middle = await inspect("/views?page[size]=1&page[number]=2");
        expect(middle.status).toBe(200);
        expect((await middle.json()).data).toMatchObject([{ id: ids[1] }]);
      }
    } finally {
      await db.delete(explorerSavedQueries).where(eq(explorerSavedQueries.orgId, orgId));
    }
  });

  // Regression: cb055db 3c21836
  test("catalog filters see sorted names and inventory text filters see both boolean words", async () => {
    const rows = ["zulu", "alpha", "delta"].map((name) => ({ id: `ws-${name}-${suffix}`, orgId, name }));
    const refs = rows.map(({ id, name }) => ({ orgId, workspaceId: id, workspaceName: name }));
    await db.insert(workspaces).values(rows);
    try {
      await db.insert(explorerWorkspaceInventory).values(
        refs.map((ref) => ({
          ...ref,
          workspaceCreatedAt: 1,
          workspaceUpdatedAt: 1,
          drifted: ref.workspaceName === "alpha",
        })),
      );
      await db.insert(explorerCatalogMemberships).values(
        refs.map((ref) => ({
          ...ref,
          id: ref.workspaceId,
          kind: "tf_versions",
          name: "1.8.0",
          source: "",
          version: "1.8.0",
        })),
      );
      const catalog = await explore("?type=tf_versions&filter[0][workspaces][is][0]=alpha,%20delta,%20zulu");
      expect((await catalog.json()).data).toMatchObject([
        { attributes: { workspaces: "alpha, delta, zulu", workspace_count: 3 } },
      ]);
      const inventory = async (value: string) => {
        const result = await explore(
          `?type=workspaces&sort=name&filter[0][drifted][contains][0]=${value}&filter[1][name][not-is][0]=explorer-ws`,
        );
        expect(result.status).toBe(200);
        return (await result.json()).data;
      };
      expect(await inventory("TRU")).toMatchObject([{ attributes: { name: "alpha", drifted: true } }]);
      expect(await inventory("ALS")).toMatchObject([
        { attributes: { name: "delta", drifted: false } },
        { attributes: { name: "zulu", drifted: false } },
      ]);
    } finally {
      await db.delete(workspaces).where(
        inArray(
          workspaces.id,
          rows.map(({ id }) => id),
        ),
      );
    }
  });
});
