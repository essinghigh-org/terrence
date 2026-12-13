import { afterEach, beforeEach, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import fc from "fast-check";
import { db } from "../../src/db";
import { projects, stateVersions, workspaceVariables, workspaces } from "../../src/db/schema";
import {
  cleanupSeed,
  expectErrorResponse,
  expectNoContent,
  expectSuccessResponse,
  type JsonApiResource,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

const seed = seedOrg("legacy");
const { orgId, orgName, suffix } = seed;
const workspaceId = `ws-${suffix}`;
const workspace = `/api/v2/workspaces/${workspaceId}`;
const headers = jsonHeaders(seed.token);
const api = (path: string, method = "GET", data?: object) =>
  request(path, { method, headers, body: data ? JSON.stringify({ data }) : null });
const createVariable = (key: string, value: string) =>
  api("/api/v2/vars", "POST", {
    type: "vars",
    attributes: { key, value, category: "terraform" },
    relationships: { workspace: { data: { id: workspaceId, type: "workspaces" } } },
  });

beforeEach(async () => {
  await persistSeed(seed);
  await db.insert(workspaces).values({ id: workspaceId, name: "prod-db", orgId });
});
afterEach(() => cleanupSeed(seed));

it("edits and removes the same workspace variable through the legacy global API", async () => {
  const created = await expectSuccessResponse(await createVariable("DB_HOST", "db.internal"), 201, "vars");
  const path = `/api/v2/vars/${created.id}`;
  const modern = `${workspace}/vars/${created.id}`;
  expect(created).toMatchObject({
    links: { self: path },
    relationships: { configurable: { data: { id: workspaceId, type: "workspaces" } } },
  });
  const attributes = { value: "cluster.internal" };
  await expectSuccessResponse(await api(path, "PATCH", { attributes }), 200, "vars");
  expect((await expectSuccessResponse(await api(modern), 200, "vars")).attributes).toMatchObject(attributes);
  await expectNoContent(await api(path, "DELETE"));
  await expectErrorResponse(await api(modern), 404);
});

it("rejects conflicting keys on both create and rename without replacing either value", async () => {
  const first = await expectSuccessResponse(await createVariable("DB_HOST", "db.internal"), 201, "vars");
  const other = await expectSuccessResponse(await createVariable("STANDBY", "spare.internal"), 201, "vars");
  await expectErrorResponse(await createVariable("DB_HOST", "replacement"), 409);
  await expectErrorResponse(await api(`/api/v2/vars/${other.id}`, "PATCH", { attributes: { key: "DB_HOST" } }), 409);
  for (const item of [first, other]) {
    const saved = await expectSuccessResponse(await api(`${workspace}/vars/${item.id}`), 200, "vars");
    expect(saved.attributes).toEqual(item.attributes);
  }
});

// Regression: 1d2eda8
it("paginates global variables in stable order before and after selecting a workspace", async () => {
  const sibling = `ws-other-${suffix}`;
  await db.insert(workspaces).values({ id: sibling, orgId, name: "stage-db" });
  const rows = Array.from({ length: 21 }, (_, index) => ({
    id: `var-${suffix}-${String(index).padStart(2, "0")}`,
    workspaceId: index % 2 ? sibling : workspaceId,
    key: `KEY_${index}`,
    value: String(index),
  }));
  await db.insert(workspaceVariables).values([...rows].reverse());
  const org = `filter[organization][name]=${orgName}`;
  const selected = "filter[workspace][name]=prod-db";
  for (const partial of [org, selected]) await expectErrorResponse(await api(`/api/v2/vars?${partial}`), 422);
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.integer({ min: 1, max: 24 }),
      fc.integer({ min: 1, max: 5 }),
      async (filtered, size, page) => {
        const visible = filtered ? rows.filter((row) => row.workspaceId === workspaceId) : rows;
        const filter = filtered ? `&${org}&${selected}` : "";
        const response = await api(`/api/v2/vars?page[size]=${size}&page[number]=${page}${filter}`);
        expect(response.status).toBe(200);
        const { data, meta } = await response.json();
        expect(data.map(({ id, attributes }: JsonApiResource) => [id, attributes["key"]])).toEqual(
          visible.slice((page - 1) * size, page * size).map(({ id, key }) => [id, key]),
        );
        const pages = Math.ceil(visible.length / size);
        expect(meta.pagination).toEqual({
          "current-page": page,
          "page-size": size,
          "prev-page": page === 1 ? null : page - 1,
          "next-page": page >= pages ? null : page + 1,
          "total-pages": pages,
          "total-count": visible.length,
        });
      },
    ),
    {
      seed: 446,
      numRuns: 10,
      examples: [
        [false, 5, 2],
        [true, 5, 3],
        [false, 20, 2],
      ],
    },
  );
});

it("overrides a workspace variable only while its project has a priority set", async () => {
  const projectId = `prj-${suffix}`;
  await db.insert(projects).values({ id: projectId, orgId, name: "Database" });
  await db.update(workspaces).set({ projectId }).where(eq(workspaces.id, workspaceId));
  await expectSuccessResponse(await createVariable("DB_HOST", "db.internal"), 201, "vars");
  const created = await api(`/api/v2/organizations/${orgName}/varsets`, "POST", {
    type: "varsets",
    attributes: { name: "Failover", priority: true },
    relationships: { vars: { data: [{ type: "vars", attributes: { key: "DB_HOST", value: "spare.internal" } }] } },
  });
  const { id } = await expectSuccessResponse(created, 201, "varsets");
  const path = `/api/v2/varsets/${id}`;
  const targets = [{ id: projectId, type: "projects" }];
  for (const method of ["POST", "DELETE"]) {
    await expectNoContent(await api(`${path}/relationships/projects`, method, targets));
    const attached = method === "POST";
    expect(await expectSuccessResponse(await api(path), 200, "varsets")).toMatchObject({
      attributes: { priority: true, "project-count": attached ? 1 : 0 },
      relationships: { projects: { data: attached ? targets : [] } },
    });
    const effective = await api(`${workspace}/all-vars`);
    expect(effective.status).toBe(200);
    expect((await effective.json()).data).toMatchObject([
      { attributes: { key: "DB_HOST", value: attached ? "spare.internal" : "db.internal" } },
    ]);
  }
});

it("discarding a finalized state retires its JSON and previously issued download URL", async () => {
  expect((await api(`${workspace}/actions/lock`, "POST")).status).toBe(200);
  const state = JSON.stringify({ version: 4, serial: 1, lineage: suffix, resources: [] });
  const json = { format_version: "1.0", values: {} };
  const created = await api(`${workspace}/state-versions`, "POST", {
    type: "state-versions",
    attributes: {
      serial: 1,
      state,
      md5: createHash("md5").update(state).digest("hex"),
      "json-state": JSON.stringify(json),
    },
  });
  const { id, attributes } = await expectSuccessResponse(created, 201, "state-versions");
  expect(attributes["status"]).toBe("finalized");
  const path = `/api/v2/state-versions/${id}`;
  const signed = String(attributes["hosted-state-download-url"]);
  expect(await (await request(signed)).text()).toBe(state);
  expect(await (await api(`${path}/json-download`)).json()).toEqual(json);
  await expectNoContent(await api(path, "DELETE"));
  expect((await request(signed)).status).toBe(404);
  expect((await api(`${path}/json-download`)).status).toBe(404);
  expect(await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, id) })).toMatchObject({
    status: "discarded",
  });
});
