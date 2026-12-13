import { expect, test } from "bun:test";
import fc from "fast-check";
import { db } from "../../src/db";
import { workspaces, workspaceTags } from "../../src/db/schema";
import { cleanupSeed, expectCollection, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";

test("organization tags count distinct workspaces per key and paginate literal search results", async () => {
  const seed = seedOrg("tags");
  const other = seedOrg("outside");
  const path = `/api/v2/organizations/${seed.orgName}/tags`;
  const headers = jsonHeaders(seed.token);
  const list = async (query = "") => {
    const response = await request(path + query, { headers });
    expect(response.status).toBe(200);
    return response.json();
  };
  const first = `ws-a-${seed.suffix}`;
  const second = `ws-b-${seed.suffix}`;
  const hidden = `ws-c-${seed.suffix}`;
  try {
    await persistSeed(seed);
    await persistSeed(other);
    // Empty organizations still have one addressable first page.
    // Regression: 00bc383
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 100 }), async (size) => {
        const empty = await list(`?page[size]=${size}`);
        expect(empty.data).toEqual([]);
        expect(empty.meta.pagination).toEqual({
          "current-page": 1,
          "page-size": size,
          "total-count": 0,
          "total-pages": 1,
          "prev-page": null,
          "next-page": null,
        });
        expect(empty.links.first).toEqual(expect.any(String));
        expect(empty.links.last).toBe(empty.links.first);
        expect(empty.links).toMatchObject({ prev: null, next: null });
      }),
      { seed: 0xbc383, numRuns: 12, examples: [[1], [20], [100]] },
    );
    await db.insert(workspaces).values([
      { id: first, orgId: seed.orgId, name: "first" },
      { id: second, orgId: seed.orgId, name: "second" },
      { id: hidden, orgId: other.orgId, name: "hidden" },
    ]);
    await db.insert(workspaceTags).values([
      { id: crypto.randomUUID(), workspaceId: first, key: "env-z", value: "prod" },
      { id: crypto.randomUUID(), workspaceId: second, key: "env-z", value: "dev" },
      { id: crypto.randomUUID(), workspaceId: second, key: "env-a", value: null },
      { id: crypto.randomUUID(), workspaceId: first, key: "région_%" },
      { id: crypto.randomUUID(), workspaceId: hidden, key: "env-z" },
      { id: crypto.randomUUID(), workspaceId: hidden, key: "env-private" },
    ]);
    expect((await request(path, { headers: jsonHeaders(other.token) })).status).toBe(404);
    expect((await list()).meta.pagination["total-count"]).toBe(3);
    const page = await list("?q=ENV&page[size]=1&page[number]=2");
    expect(page.meta.pagination).toMatchObject({ "total-count": 2, "total-pages": 2, "next-page": null });
    expect(expectCollection(page, "tags")).toMatchObject([
      {
        id: `tag-${seed.orgName}-env-z`,
        attributes: { name: "env-z", "instance-count": 2, "created-at": expect.any(String) },
        relationships: { organization: { data: { id: seed.orgName, type: "organizations" } } },
      },
    ]);
    expect((await list("?q=RÉGION_%25")).data).toMatchObject([{ attributes: { name: "région_%" } }]);
    expect((await list("?q=ENV_%25")).data).toEqual([]);
  } finally {
    await cleanupSeed(other);
    await cleanupSeed(seed);
  }
});
