import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db, getQueryCount, resetQueryCount } from "../../src/db";
import {
  apiTokens,
  projects,
  projectTags,
  reservedTagKeys,
  runs,
  stateVersions,
  workspaces,
  workspaceTags,
} from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { cleanupSeed, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";

const named = (name: string) => ({ type: "tags", attributes: { name } });
const effective = "effective-tag-bindings";

test("go-tfe named tags survive create, add, list, and remove alongside explicit bindings", async () => {
  const seed = seedOrg("named-tags");
  const projectId = `prj-${seed.suffix}`;
  const root = `/api/v2/organizations/${seed.orgName}/workspaces`;
  const call = (path: string, method = "GET", data?: unknown) =>
    request(path, {
      method,
      headers: jsonHeaders(seed.token),
      ...(data === undefined ? {} : { body: JSON.stringify({ data }) }),
    });
  const create = (name: string, tags: unknown[]) =>
    call(root, "POST", {
      type: "workspaces",
      attributes: { name },
      relationships: {
        project: { data: { type: "projects", id: projectId } },
        tags: { data: tags },
        "tag-bindings": { data: [{ type: "tag-bindings", attributes: { key: "team", value: "web" } }] },
      },
    });
  try {
    await persistSeed(seed);
    await db.insert(projects).values({ id: projectId, orgId: seed.orgId, name: "Platform" });
    await db.insert(projectTags).values({ id: crypto.randomUUID(), projectId, key: "env", value: "dev" });
    await db
      .insert(reservedTagKeys)
      .values({ id: crypto.randomUUID(), orgId: seed.orgId, key: "env", disableOverrides: true });
    expect((await create("reserved", [named("env")])).status).toBe(422);
    expect((await create("malformed", [named("valid"), named("")])).status).toBe(422);
    const response = await create("main", [named("existing"), named("team"), named("existing")]);
    expect(response.status).toBe(201);
    const { data } = await response.json();
    expect(data.attributes["tag-names"]).toEqual(["existing"]);
    const workspace = `/api/v2/workspaces/${data.id}`;
    const path = `${workspace}/relationships/tags`;
    expect((await call(path, "POST", [named("blocked"), named("env")])).status).toBe(422);
    expect((await call(path, "POST", [named("added"), named("team")])).status).toBe(201);
    const list = await (await call(`${path}?page[size]=1&page[number]=2`)).json();
    expect(list.data).toEqual([{ id: "existing", ...named("existing") }]);
    expect(list.meta.pagination["total-count"]).toBe(2);
    expect((await (await call(`${path}?name=ADD`)).json()).data).toEqual([{ id: "added", ...named("added") }]);
    const read = async () => await (await call(`${workspace}?include=effective_tag_bindings`)).json();
    const replace = (bindings: unknown[]) =>
      call(workspace, "PATCH", { type: "workspaces", relationships: { "tag-bindings": { data: bindings } } });
    const before = await read();
    expect(before.data.attributes["tag-names"]).toEqual(["added", "existing"]);
    expect(before.included).toMatchObject([
      { attributes: { key: "env", value: "dev" } },
      { attributes: { key: "team", value: "web" } },
    ]);
    const directPath = `${workspace}/tag-bindings`;
    const invalid = { type: "tag-bindings", attributes: { key: "team", value: false } };
    expect((await call(directPath, "PATCH", [])).status).toBe(422);
    expect((await call(directPath, "PATCH", [invalid])).status).toBe(422);
    expect((await replace([invalid])).status).toBe(422);
    expect((await (await call(directPath)).json()).data).toMatchObject([{ attributes: { key: "team", value: "web" } }]);
    expect((await replace([{ type: "tag-bindings", attributes: { key: "team" } }])).status).toBe(200);
    const updated = await read();
    expect(updated.included[1]).toEqual({ ...before.included[1], attributes: { key: "team", value: "" } });
    const emptyValue = `${root}?filter[tagged][0][key]=team&filter[tag-value-default-null]=true`;
    expect((await (await call(emptyValue)).json()).data).toHaveLength(1);
    expect((await replace([])).status).toBe(200);
    const cleared = await read();
    expect(cleared.data.attributes["tag-names"]).toEqual(["added", "existing"]);
    expect(cleared.included).toEqual([before.included[0]]);
    expect((await (await call(emptyValue)).json()).data).toEqual([]);
    expect((await (await call(directPath)).json()).data).toEqual([]);
    expect((await call(path, "DELETE", [named("existing"), { type: "tags", id: "added" }])).status).toBe(204);
    expect((await read()).data.attributes["tag-names"]).toEqual([]);
    expect((await (await call(root)).json()).meta.pagination["total-count"]).toBe(1);
  } finally {
    await cleanupSeed(seed);
  }
});

test("effective bindings preserve project provenance, overrides, linked includes, and workspace scope", async () => {
  const seed = seedOrg("effective-tags");
  const id = (key: string) => `${key}-${seed.suffix}`;
  const projectId = id("prj");
  const root = `/api/v2/organizations/${seed.orgName}/workspaces`;
  const path = `/api/v2/workspaces/${id("alpha")}`;
  const previous = process.env["TERRENCE_QUERY_COUNT"];
  process.env["TERRENCE_QUERY_COUNT"] = "1";
  const get = async (url: string, token = seed.token) => {
    const response = await request(url, { headers: jsonHeaders(token) });
    expect(response.status).toBe(200);
    return response.json();
  };
  const refs = (...names: string[]) => names.map((name) => ({ id: id(name), type: effective }));
  const include = "include=effective_tag_bindings,current_run";
  try {
    await persistSeed(seed);
    await db.insert(projects).values({ id: projectId, orgId: seed.orgId, name: "Platform" });
    await db.insert(projectTags).values([
      { id: id("env"), projectId, key: "env", value: "dev" },
      { id: id("region"), projectId, key: "region", value: "west" },
    ]);
    await db.insert(workspaces).values([
      { id: id("alpha"), orgId: seed.orgId, projectId, name: "alpha" },
      { id: id("beta"), orgId: seed.orgId, projectId, name: "beta" },
      { id: id("empty"), orgId: seed.orgId, name: "empty" },
    ]);
    await db.insert(workspaceTags).values([
      { id: id("override"), workspaceId: id("alpha"), key: "env", value: "prod" },
      { id: id("extra"), workspaceId: id("beta"), key: "secret", value: "private" },
    ]);
    await db.insert(runs).values({ id: id("run"), workspaceId: id("alpha"), status: "applied", createdAt: 1 });
    await db.insert(stateVersions).values({
      id: id("sv"),
      workspaceId: id("alpha"),
      serial: 1,
      status: "finalized",
      createdAt: 1,
      statePayload: JSON.stringify({ outputs: { host: { value: "app", type: "string" } } }),
    });
    const bindings = (await get(`${path}/${effective}`)).data;
    expect(bindings).toEqual([
      { id: id("override"), type: effective, attributes: { key: "env", value: "prod" } },
      {
        id: id("region"),
        type: effective,
        attributes: { key: "region", value: "west" },
        links: { "inherited-from": `/api/v2/projects/${projectId}` },
        relationships: { "inherited-from": { data: { id: projectId, type: "projects" } } },
      },
    ]);
    expect((await get(path)).data.relationships[effective].data).toBeUndefined();
    for (const detail of [path, `${root}/alpha`]) {
      const body = await get(`${detail}?${include}&include=outputs`);
      expect(body.data.attributes["tag-names"]).toEqual(["env"]);
      expect(body.data.relationships[effective].data).toEqual(refs("override", "region"));
      expect(body.data.relationships["current-run"].data.id).toBe(id("run"));
      expect(body.included[0].type).toBe("workspace-outputs");
      expect(body.included.slice(1)).toEqual(bindings);
    }
    resetQueryCount();
    const first = await get(`${root}?${include}&page[size]=1`);
    const onePageCost = getQueryCount();
    expect(onePageCost).toBeGreaterThan(0);
    expect(first.included.slice(1)).toEqual(bindings);
    resetQueryCount();
    const page = await get(`${root}?${include}`);
    expect(getQueryCount()).toBeLessThanOrEqual(onePageCost);
    expect(page.included.map((row: { id: string }) => row.id)).toEqual(
      ["run", "override", "region", "env", "extra"].map(id),
    );
    expect(page.data[1].relationships[effective].data).toEqual(refs("env", "region", "extra"));
    expect(page.data[2].relationships[effective].data).toEqual([]);
    const filter = "filter[tagged][0][key]=env&filter[tagged][0][value]=dev";
    const match = await get(`${root}?${include}&${filter}&page[size]=1`);
    expect(match.meta.pagination["total-count"]).toBe(1);
    expect(match.data[0].id).toBe(id("beta"));
    expect((await get(`${root}?filter[tagged][0][key]=region&filter[tagged][0][value]=`)).data).toHaveLength(2);
    expect((await get(`${root}?filter[tagged][0][key]=region&filter[tag-value-default-null]=true`)).data).toEqual([]);
    const pair = `${filter}&filter[tagged][1][key]=env&filter[tagged][1][value]=prod`;
    expect((await get(`${root}?${pair}`)).data).toEqual([]);
    expect((await get(`${root}?${pair}&filter[tag-union]=true`)).data).toHaveLength(2);
    const token = crypto.randomUUID();
    await db
      .update(apiTokens)
      .set({
        token: hashAuthenticationToken(token),
        scopes: JSON.stringify({
          version: 1,
          orgs: [seed.orgId],
          workspaces: [id("alpha")],
          permissions: { "workspaces:read": true },
        }),
      })
      .where(eq(apiTokens.id, seed.tokenId));
    const scoped = await get(`${root}?${include}`, token);
    expect(scoped.data).toHaveLength(1);
    expect(scoped.included).toEqual(bindings);
    expect((await get(`${path}?${include},outputs`, token)).included).toEqual(bindings);
    expect((await get(`${root}?${include}&${filter}`, token)).included).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env["TERRENCE_QUERY_COUNT"];
    else process.env["TERRENCE_QUERY_COUNT"] = previous;
    await cleanupSeed(seed);
  }
});
