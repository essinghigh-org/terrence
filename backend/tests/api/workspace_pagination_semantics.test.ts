import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { db } from "../../src/db";
import { workspaces } from "../../src/db/schema";
import { cleanupSeed, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";

describe("workspace list pagination", () => {
  const seed = seedOrg("pages");
  const collection = `/api/v2/organizations/${seed.orgName}/workspaces`;
  const rows = Array.from({ length: 101 }, (_, index) => ({
    id: crypto.randomUUID(),
    name: `workspace-${String(index).padStart(3, "0")}`,
    orgId: seed.orgId,
  }));
  const names = rows.map(({ name }) => name);

  const page = async (path: string) => {
    const response = await request(path, { headers: jsonHeaders(seed.token) });
    expect(response.status).toBe(200);
    const { data, meta, links } = await response.json();
    return {
      names: data.map((item: { attributes: { name: string } }) => item.attributes.name),
      pagination: meta.pagination,
      links,
    };
  };

  beforeAll(async () => {
    await persistSeed(seed);
    // Insert out of order to distinguish name sorting from insertion order.
    await db.insert(workspaces).values([...rows].reverse());
  });
  afterAll(() => cleanupSeed(seed));

  it("defaults missing or invalid pagination parameters to the first 20 rows", async () => {
    for (const query of ["", "?page[number]=0&page[size]=-5", "?page[number]=abc&page[size]=xyz"]) {
      const first = await page(collection + query);
      expect(first.names).toEqual(names.slice(0, 20));
      expect(first.pagination).toMatchObject({
        "current-page": 1,
        "page-size": 20,
        "total-count": 101,
        "total-pages": 6,
        "next-page": 2,
        "prev-page": null,
      });
    }
  });

  it("follows next and previous links with a custom page size and returns no rows past the last page", async () => {
    const first = await page(`${collection}?page%5Bsize%5D=10`);
    expect(first.names).toEqual(names.slice(0, 10));
    const second = await page(first.links.next);
    expect(second.names).toEqual(names.slice(10, 20));
    expect(second.pagination).toMatchObject({ "page-size": 10, "current-page": 2, "total-pages": 11 });
    expect((await page(second.links.prev)).names).toEqual(first.names);
    const past = await page(`${collection}?page[number]=12&page[size]=10`);
    expect(past.names).toEqual([]);
    expect(past.pagination).toMatchObject({ "current-page": 12, "total-pages": 11, "next-page": null });
  });

  it("caps oversized pages at 100 and serves the remaining workspace on the next page", async () => {
    const first = await page(`${collection}?page[size]=500`);
    expect(first.pagination).toMatchObject({ "page-size": 100, "total-pages": 2, "total-count": 101 });
    expect(first.names).toEqual(names.slice(0, 100));
    const last = await page(first.links.next);
    expect(last.names).toEqual(names.slice(100));
    expect(last.links.next).toBeNull();
  });
});
