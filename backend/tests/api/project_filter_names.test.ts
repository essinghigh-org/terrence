import { expect, test } from "bun:test";
import { db } from "../../src/db";
import { projects } from "../../src/db/schema";
import { cleanupSeed, expectCollection, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";

test("project search applies exact names and case-insensitive queries before pagination", async () => {
  const seed = seedOrg("project-filter");
  const base = `/api/v2/organizations/${seed.orgName}/projects`;
  try {
    await persistSeed(seed);
    await db.insert(projects).values(
      ["alpha", "beta", "gamma", "betamax"].map((name) => ({
        id: crypto.randomUUID(),
        orgId: seed.orgId,
        name,
      })),
    );
    for (const [query, names, total] of [
      ["filter[names]=beta", ["beta"], 1],
      ["filter[names]=alpha,gamma", ["alpha", "gamma"], 2],
      ["filter[names]=alpha&filter[names]=gamma", ["alpha", "gamma"], 2],
      ["filter[names]=missing", [], 0],
      ["q=ET&page[size]=1&page[number]=2", ["betamax"], 2],
      ["q=ET&filter[names]=gamma", ["gamma"], 1],
    ] as const) {
      const response = await request(`${base}?${query}`, { headers: jsonHeaders(seed.token) });
      expect(response.status, query).toBe(200);
      const body = await response.json();
      expect(
        expectCollection(body, "projects").map((item) => item.attributes["name"]),
        query,
      ).toEqual([...names]);
      expect(body.meta.pagination["total-count"], query).toBe(total);
    }
  } finally {
    await cleanupSeed(seed);
  }
});
