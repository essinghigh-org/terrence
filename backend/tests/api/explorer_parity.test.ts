import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import fc from "fast-check";
import { db } from "../../src/db";
import {
  apiTokens,
  explorerCatalogMemberships,
  explorerSavedQueries,
  explorerWorkspaceInventory,
  projects,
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
  afterAll(async () => cleanupSeed(seed));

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

  // Regression: 0afafd6 65c9219
  test("create and update enforce the same name, type and data bounds without modifying valid views", async () => {
    const name = "x".repeat(255);
    const created = await explore("/views", "POST", { ...view, name: ` ${name} ` });
    expect(created.status).toBe(201);
    const path = `/views/${(await created.json()).data.id}`;
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.oneof(
            fc.constantFrom(
              null,
              [],
              "view",
              1,
              false,
              { ...view, name: " " },
              { ...view, query: [], query_type: "workspaces" },
            ),
            fc.integer({ min: 256, max: 512 }).map((n) => ({ ...view, name: "x".repeat(n) })),
            fc.string().map((type) => ({ ...view, type: `wrong-${type}` })),
          ),
          async (invalid) => {
            const created = await explore("/views", "POST", invalid);
            if (invalid === null || typeof invalid !== "object" || Array.isArray(invalid)) {
              expect((await created.clone().json()).errors[0].detail).toContain("required");
            }
            await expectErrorResponse(created, 422);
            await expectErrorResponse(await explore(path, "PATCH", invalid), 422);
          },
        ),
        {
          seed: 0x494,
          numRuns: 12,
          examples: [
            [null],
            [[]],
            ["view"],
            [1],
            [{ ...view, name: name + "x" }],
            [{ ...view, type: "wrong" }],
            [{ ...view, query: [], query_type: "workspaces" }],
          ],
        },
      );
      expect((await (await explore("/views")).json()).data).toMatchObject([{ attributes: { name } }]);
      const updated = await explore(path, "PATCH", {
        type: "explorer-saved-queries",
        name,
        query: { fields: ["name"] },
      });
      expect(updated.status).toBe(200);
      expect((await updated.json()).data.attributes.query.type).toBe("workspaces");
    } finally {
      await db.delete(explorerSavedQueries).where(eq(explorerSavedQueries.orgId, orgId));
    }
  });

  // Regression: cf140e0
  test("workspace readers can inspect a saved view but cannot change it by any write method", async () => {
    const saved = await explore("/views", "POST", view);
    expect(saved.status).toBe(201);
    const path = `/views/${(await saved.json()).data.id}`;
    for (const read of ["/views", path, path + "/results", path + "/csv"]) {
      const response = await inspect(read);
      expect(response.status).toBe(200);
      await response.text();
    }
    // Even a valid owner token and view ID cannot bypass the named organization.
    for (const method of ["GET", "DELETE"]) {
      await expectErrorResponse(
        await request(`/api/v2/organizations/other-${suffix}/explorer${path}`, { method, headers: jsonHeaders(token) }),
        404,
      );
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

  // Regression: c0d8c99 02ff877
  test("equal timestamps paginate deterministically and corrupt queries affect only their own page", async () => {
    const ids = ["a", "b", "c", "d"].map((id) => `sq-${id}-${suffix}`);
    const badId = `sq-z-${suffix}`;
    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray(ids, { minLength: ids.length }),
        fc.constantFrom({ type: "invalid" }, { fields: ["unknown"] }, { sort: "-unknown" }),
        async (order, invalid) => {
          await db.insert(explorerSavedQueries).values(
            [badId, ...order].map((id) => ({
              id,
              orgId,
              name: id,
              queryType: "workspaces",
              query: id === badId ? invalid : view.query,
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
          } finally {
            await db.delete(explorerSavedQueries).where(eq(explorerSavedQueries.orgId, orgId));
          }
        },
      ),
      { seed: 0x511, numRuns: 4 },
    );
  });

  // Regression: cb055db 3c21836
  test("catalog filters see sorted names and inventory text filters see boolean words on either dialect", async () => {
    const names = ["alpha", "delta", "zulu"];
    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray(names, { minLength: names.length }),
        fc.boolean(),
        async (order, drifted) => {
          const rows = order.map((name) => ({ id: `ws-${name}-${suffix}`, orgId, name }));
          const refs = rows.map(({ id, name }) => ({ orgId, workspaceId: id, workspaceName: name }));
          await db.insert(workspaces).values(rows);
          try {
            await db.insert(explorerWorkspaceInventory).values(
              refs.map((ref) => ({
                ...ref,
                workspaceCreatedAt: 1,
                workspaceUpdatedAt: 1,
                drifted: ref.workspaceName === "alpha" ? drifted : !drifted,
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
            const inventory = await explore(
              `?type=workspaces&filter[0][drifted][contains][0]=${drifted ? "TRU" : "ALS"}&filter[1][name][not-is][0]=explorer-ws`,
            );
            expect((await inventory.json()).data).toMatchObject([{ attributes: { name: "alpha", drifted } }]);
          } finally {
            await db.delete(workspaces).where(
              inArray(
                workspaces.id,
                rows.map(({ id }) => id),
              ),
            );
          }
        },
      ),
      { seed: 0x487, numRuns: 5 },
    );
  });
});
