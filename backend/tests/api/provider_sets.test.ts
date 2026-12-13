import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db, getQueryCount, resetQueryCount } from "../../src/db";
import {
  apiTokens,
  projects,
  providerSetProjects,
  providerSets,
  providerSetWorkspaces,
  teams,
  workspaces,
} from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import {
  cleanupSeed,
  expectErrorResponse,
  expectNoContent,
  expectPaginationMeta,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request as send,
  seedOrg,
} from "./compat_contract_helpers";

describe("provider sets", () => {
  const seed = seedOrg("provider-sets");
  const other = seedOrg("other-provider-sets");
  const { orgId, orgName, suffix, token } = seed;
  const workspace = `ws-a-${suffix}`;
  const second = `ws-b-${suffix}`;
  const project = `prj-${suffix}`;
  const foreignWorkspace = `ws-other-${suffix}`;
  const foreignProject = `prj-other-${suffix}`;
  const collection = `/api/v2/organizations/${orgName}/provider-sets`;
  const path = (id: string) => `/api/v2/provider-sets/${id}`;
  const type = "provider-sets";
  const attributes = {
    name: "aws",
    description: "AWS provider",
    "provider-source": "registry.terraform.io/hashicorp/aws",
    "configuration-hcl": 'provider "aws" {\n  region = "us-east-1"\n}\n',
    global: false,
    priority: true,
  };
  const workspaceRefs = (...ids: string[]) => ({ data: ids.map((id) => ({ type: "workspaces", id })) });
  const projectRefs = (...ids: string[]) => ({ data: ids.map((id) => ({ type: "projects", id })) });
  const relationships = {
    organization: { data: { type: "organizations", id: orgName } },
    workspaces: workspaceRefs(workspace),
    projects: projectRefs(project),
  };
  const payload = { data: { type, attributes, relationships } };
  const request = (url: string, method = "GET", body?: unknown, auth = token) =>
    send(url, { method, headers: jsonHeaders(auth), body: body === undefined ? null : JSON.stringify(body) });
  const create = async (body: unknown = payload, auth = token) =>
    expectSuccessResponse(await request(collection, "POST", body, auth), 201, type);
  const read = async (url: string, auth = token) =>
    expectSuccessResponse(await request(url, "GET", undefined, auth), 200, type);
  const patch = async (id: string, changes: Record<string, unknown>, auth = token) =>
    expectSuccessResponse(await request(path(id), "PATCH", { data: { type, ...changes } }, auth), 200, type);
  const scoped = async (selection: Record<string, string[]>) => {
    const auth = crypto.randomUUID();
    await db.insert(apiTokens).values({
      id: crypto.randomUUID(),
      token: hashAuthenticationToken(auth),
      userId: seed.userId,
      scopes: JSON.stringify({ version: 1, orgs: [orgId], permissions: { "registry:write": true }, ...selection }),
    });
    return auth;
  };

  beforeAll(async () => {
    await persistSeed(seed);
    await persistSeed(other);
    await db.insert(projects).values([
      { id: project, orgId, name: "local" },
      { id: foreignProject, orgId: other.orgId, name: "foreign" },
    ]);
    await db.insert(workspaces).values([
      { id: workspace, orgId, name: "primary", projectId: project },
      { id: second, orgId, name: "secondary" },
      { id: foreignWorkspace, orgId: other.orgId, name: "foreign" },
    ]);
  });
  afterEach(async () => {
    await db.delete(providerSets).where(eq(providerSets.orgId, orgId));
  });
  afterAll(async () => {
    await cleanupSeed(seed);
    await cleanupSeed(other);
  });

  it("round-trips v2 attributes and assignments through create, ID, name, PATCH, list and delete", async () => {
    const item = await create();
    expect(item).toMatchObject({ type, attributes, relationships });
    expect(await read(path(item.id))).toEqual(item);
    expect(await read(`${collection}/aws`)).toEqual(item);

    const google = {
      ...attributes,
      name: "google",
      description: "",
      "provider-source": "registry.terraform.io/hashicorp/google",
      "configuration-hcl": 'provider "google" {}\n',
      priority: false,
      global: true,
    };
    const cleared = { projects: projectRefs(), workspaces: workspaceRefs() };
    const updated = await patch(item.id, { id: item.id, attributes: google, relationships: cleared });
    expect(updated).toMatchObject({ id: item.id, attributes: google, relationships: cleared });
    expect(await read(`${collection}/google`)).toEqual(updated);
    await expectErrorResponse(await request(`${collection}/aws`), 404);
    const restored = await patch(item.id, { attributes, relationships });
    expect(restored).toEqual(item);
    const list = await request(collection);
    expect(await list.json()).toMatchObject({ data: [item] });
    await expectNoContent(await request(path(item.id), "DELETE"));
    for (const links of [providerSetWorkspaces, providerSetProjects]) {
      expect(await db.select().from(links).where(eq(links.providerSetId, item.id))).toEqual([]);
    }
    await expectErrorResponse(await request(path(item.id)), 404);
    await expectErrorResponse(await request(path(item.id), "DELETE"), 404);
  });

  it("distinguishes omitted, empty and replaced relationships in go-tfe v1 partial PATCH", async () => {
    const item = await create({
      data: {
        type,
        attributes: {
          name: "aws",
          "provider-source": "hashicorp/aws",
          "configuration-hcl": attributes["configuration-hcl"],
        },
        relationships: {
          projects: projectRefs(project, project),
          workspaces: workspaceRefs(second, workspace, second),
        },
      },
    });
    expect(item).toMatchObject({
      attributes: { global: false, priority: false, "provider-source": attributes["provider-source"] },
      relationships: { ...relationships, workspaces: workspaceRefs(workspace, second) },
    });
    const first = await patch(item.id, { relationships: { workspaces: workspaceRefs(second) } });
    expect(first.relationships).toEqual({ ...relationships, workspaces: workspaceRefs(second) });
    const source = "registry.terraform.io/hashicorp/google";
    const hcl = 'provider "google" {}';
    const changed = await patch(item.id, {
      attributes: { provider_source: source, configuration_hcl: hcl },
      relationships: { projects: projectRefs() },
    });
    expect(changed).toMatchObject({
      attributes: { "provider-source": source, "configuration-hcl": hcl },
      relationships: { projects: projectRefs(), workspaces: workspaceRefs(second) },
    });
    const cleared = await patch(item.id, { attributes: {}, relationships: { workspaces: workspaceRefs() } });
    expect(cleared).toMatchObject({
      attributes: { global: false, "configuration-hcl": hcl },
      relationships: { projects: projectRefs(), workspaces: workspaceRefs() },
    });
    expect(await read(path(item.id))).toEqual(cleared);
  });

  it("allows a legacy name to survive PATCH and clears HCL only on explicit null", async () => {
    const auth = crypto.randomUUID();
    await db.insert(apiTokens).values({ id: crypto.randomUUID(), orgId, token: hashAuthenticationToken(auth) });
    const { id } = await create(payload, auth);
    const name = "Legacy AWS";
    await db.update(providerSets).set({ name }).where(eq(providerSets.id, id));
    const edited = await patch(id, { attributes: { description: "Updated" } }, auth);
    expect(edited.attributes).toMatchObject({ ...attributes, name, description: "Updated" });
    for (const key of ["configuration-hcl", "configuration_hcl"]) {
      await patch(id, { attributes: { name, [key]: null } }, auth);
      expect((await read(path(id), auth)).attributes).toMatchObject({ name, "configuration-hcl": null });
      await patch(id, { attributes: { [key]: attributes["configuration-hcl"] } }, auth);
    }
    for (const invalid of [
      { name: "Another legacy name" },
      { "configuration-hcl": " " },
      { "configuration-hcl": null, configuration_hcl: "conflict" },
    ]) {
      await expectErrorResponse(await request(path(id), "PATCH", { data: { type, attributes: invalid } }, auth), 422);
    }
    expect(await read(path(id), auth)).toEqual(edited);
  });

  it("rejects malformed, conflicting or foreign input without creating partial rows or mutating a set", async () => {
    const orgToken = crypto.randomUUID();
    await db.insert(apiTokens).values({ id: crypto.randomUUID(), orgId, token: hashAuthenticationToken(orgToken) });
    const rejectCreate = async (data: unknown) =>
      expectErrorResponse(await request(collection, "POST", { data }, orgToken), 422);
    for (const attrs of [
      { name: undefined },
      { name: "bad/name" },
      { name: "" },
      { global: "true" },
      { priority: 1 },
      { description: 2 },
      { "provider-source": "aws" },
      { "provider-source": undefined },
      { "configuration-hcl": undefined },
      { "configuration-hcl": null },
      { "configuration-hcl": "" },
      { provider_source: "hashicorp/other" },
      { configuration_hcl: "other" },
    ]) {
      await rejectCreate({ type, attributes: { ...attributes, ...attrs } });
    }
    const badRelationships = [
      { organization: { data: { type: "organizations", id: other.orgName } } },
      { workspaces: projectRefs(project) },
      { workspaces: workspaceRefs(workspace, foreignWorkspace) },
      { projects: projectRefs(project, foreignProject) },
      { workspaces: workspaceRefs(second), projects: projectRefs("missing") },
      { projects: { data: null } },
      { projects: { data: [null] } },
      { workspaces: { data: [{ type: "workspaces", id: "" }] } },
      { stacks: { data: [] } },
    ];
    for (const invalid of badRelationships) {
      await rejectCreate({ type, attributes, relationships: invalid });
    }
    await rejectCreate({ ...payload.data, attributes: { ...attributes, global: true } });
    expect((await (await request(collection)).json()).data).toEqual([]);
    const item = await create(payload, orgToken);
    await rejectCreate(payload.data);
    await create({ data: { type, attributes: { ...attributes, name: "taken" } } }, orgToken);
    for (const invalid of [
      { type: "workspaces" },
      { id: "different" },
      { attributes: { name: "taken" }, relationships: { workspaces: workspaceRefs() } },
      { attributes: { global: true } },
      { attributes: { global: true }, relationships: { projects: projectRefs() } },
      ...badRelationships.map((rel) => ({ attributes: { name: "changed" }, relationships: rel })),
    ]) {
      await expectErrorResponse(await request(path(item.id), "PATCH", { data: { type, ...invalid } }, orgToken), 422);
    }
    expect(await read(path(item.id))).toEqual(item);
  });

  it("requires provider management for every route and confines reads and writes to the owning organization", async () => {
    const manager = crypto.randomUUID();
    const denied = crypto.randomUUID();
    await db.insert(teams).values([
      { id: manager, orgId, name: "providers", organizationAccess: { "manage-providers": true } },
      { id: denied, orgId, name: "modules", organizationAccess: { "manage-modules": true } },
    ]);
    await db.insert(apiTokens).values(
      [manager, denied].map((teamId) => ({
        id: crypto.randomUUID(),
        teamId,
        token: hashAuthenticationToken(teamId),
      })),
    );
    const item = await create(payload, manager);
    for (const auth of [denied, other.token]) {
      for (const url of [collection, `${collection}/aws`, path(item.id)]) {
        await expectErrorResponse(await request(url, "GET", undefined, auth), 404);
      }
      await expectErrorResponse(await request(collection, "POST", payload, auth), 404);
      await expectErrorResponse(await request(path(item.id), "PATCH", payload, auth), 404);
      await expectErrorResponse(await request(path(item.id), "DELETE", undefined, auth), 404);
    }
    expect(await read(path(item.id), manager)).toEqual(item);
  });

  it("restricts fine-grained management to complete sets inside the token's selectors", async () => {
    const projectToken = await scoped({ projects: [project] });
    const workspaceToken = await scoped({ workspaces: [workspace] });
    const both = await create(payload, projectToken);
    const single = await create(
      {
        data: {
          type,
          attributes: { ...attributes, name: "one" },
          relationships: { workspaces: workspaceRefs(workspace) },
        },
      },
      workspaceToken,
    );
    await create({ data: { type, attributes: { ...attributes, name: "global", global: true } } });
    await create({ data: { type, attributes: { ...attributes, name: "unassigned" } } });
    const page = await request(collection, "GET", undefined, workspaceToken);
    expect(await page.json()).toMatchObject({ data: [single], meta: { pagination: { "total-count": 1 } } });
    expect(await read(path(both.id), projectToken)).toEqual(both);
    for (const url of [`${collection}/aws`, path(both.id)]) {
      await expectErrorResponse(await request(url, "GET", undefined, workspaceToken), 404);
    }
    await expectErrorResponse(await request(path(both.id), "DELETE", undefined, workspaceToken), 404);
    await expectErrorResponse(
      await request(
        path(both.id),
        "PATCH",
        { data: { type, relationships: { projects: projectRefs() } } },
        workspaceToken,
      ),
      404,
    );
    await expectErrorResponse(
      await request(
        path(single.id),
        "PATCH",
        { data: { type, relationships: { workspaces: workspaceRefs(second) } } },
        workspaceToken,
      ),
      404,
    );
    expect(await read(path(single.id))).toEqual(single);
    await expectNoContent(await request(path(single.id), "DELETE", undefined, workspaceToken));
  });

  it("rechecks the scope of a competing PATCH or DELETE when an owner reassigns the set", async () => {
    const restricted = await scoped({ workspaces: [workspace] });
    const original = { workspaces: workspaceRefs(workspace), projects: projectRefs() };
    const item = await create({ data: { type, attributes, relationships: original } });
    const url = path(item.id);
    const reassign = () =>
      request(url, "PATCH", {
        data: {
          type,
          attributes: { "configuration-hcl": "replacement" },
          relationships: { workspaces: workspaceRefs(second) },
        },
      });
    const [owner, edit] = await Promise.all([
      reassign(),
      request(url, "PATCH", { data: { type, relationships: original } }, restricted),
    ]);
    expect(owner.status).toBe(200);
    // If the restricted edit acquired the lock first it saw only the old
    // configuration. Otherwise it must no longer be able to edit the set.
    if (edit.status === 200) expect((await edit.json()).data.attributes).toMatchObject(attributes);
    else await expectErrorResponse(edit, 404);
    const moved = await read(url);
    expect(moved.attributes["configuration-hcl"]).toBe("replacement");
    expect(moved.relationships?.["workspaces"]).toEqual(workspaceRefs(second));
    await expectErrorResponse(await request(url, "GET", undefined, restricted), 404);
    await patch(item.id, { relationships: original });
    const [move, remove] = await Promise.all([reassign(), request(url, "DELETE", undefined, restricted)]);
    if (move.status === 200) {
      await expectErrorResponse(remove, 404);
      expect((await read(url)).relationships?.["workspaces"]).toEqual(workspaceRefs(second));
    } else {
      await expectErrorResponse(move, 404);
      await expectNoContent(remove);
      await expectErrorResponse(await request(url), 404);
    }
  });

  it("keeps independent concurrent edits and never combines global and explicit scope", async () => {
    const item = await create({ data: { type, attributes } });
    const change = (changes: Record<string, unknown>) =>
      request(path(item.id), "PATCH", { data: { type, ...changes } });
    const edits = await Promise.all([
      change({ attributes: { description: "renamed" } }),
      change({ attributes: { priority: false } }),
    ]);
    expect(edits.map((response) => response.status)).toEqual([200, 200]);
    expect((await read(path(item.id))).attributes).toMatchObject({ priority: false, description: "renamed" });
    const competing = await Promise.all([
      change({ attributes: { global: true } }),
      change({ relationships: { projects: projectRefs(project) } }),
    ]);
    expect(competing.map((response) => response.status).sort()).toEqual([200, 422]);
    const stored = await read(path(item.id));
    const globalWon = competing[0].status === 200;
    expect(stored.attributes["global"]).toBe(globalWon);
    expect(stored.relationships?.["projects"]).toEqual(globalWon ? projectRefs() : projectRefs(project));
  });

  it("paginates by name and batches both relationship queries across a page", async () => {
    const rows = Array.from({ length: 24 }, (_, i) => ({
      id: crypto.randomUUID(),
      orgId,
      name: `set-${String(i).padStart(2, "0")}`,
      providerSource: attributes["provider-source"],
      configurationHcl: attributes["configuration-hcl"],
    }));
    await db.insert(providerSets).values([...rows].reverse());
    await db
      .insert(providerSetProjects)
      .values(rows.map(({ id }) => ({ id: crypto.randomUUID(), providerSetId: id, projectId: project })));
    await db
      .insert(providerSetWorkspaces)
      .values(rows.map(({ id }) => ({ id: crypto.randomUUID(), providerSetId: id, workspaceId: workspace })));
    const previous = process.env["TERRENCE_QUERY_COUNT"];
    process.env["TERRENCE_QUERY_COUNT"] = "1";
    try {
      resetQueryCount();
      const response = await request(`${collection}?page[size]=20&page[number]=1`);
      const queries = getQueryCount();
      expect(response.status).toBe(200);
      const first = await response.json();
      expectPaginationMeta(first);
      expect(first.meta.pagination).toMatchObject({ "next-page": 2, "total-count": 24 });
      expect(first.data).toHaveLength(20);
      for (const [index, item] of first.data.entries()) {
        expect(item).toMatchObject({ id: rows[index]?.id, relationships });
      }
      expect(queries).toBeGreaterThan(0);
      expect(queries).toBeLessThan(20);
      const next = await request(first.links.next);
      const last = await next.json();
      expect(last.meta.pagination).toMatchObject({ "prev-page": 1, "next-page": null });
      expect(last.data.map((row: { id: string }) => row.id)).toEqual(rows.slice(20).map(({ id }) => id));
    } finally {
      if (previous === undefined) delete process.env["TERRENCE_QUERY_COUNT"];
      else process.env["TERRENCE_QUERY_COUNT"] = previous;
    }
  });

  it("validates large replacements before changing any existing relationships", async () => {
    const rows = Array.from({ length: 305 }, (_, i) => ({ id: `prj-batch-${i}-${suffix}`, orgId, name: `batch-${i}` }));
    await db.insert(projects).values(rows);
    const ids = rows.map(({ id }) => id).sort();
    const item = await create();
    const bad = {
      data: { type, attributes: { priority: false }, relationships: { projects: projectRefs(...ids, "zz-missing") } },
    };
    await expectErrorResponse(await request(path(item.id), "PATCH", bad), 422);
    expect(await read(path(item.id))).toEqual(item);
    const changed = await patch(item.id, { relationships: { projects: projectRefs(...ids) } });
    expect(changed.relationships?.["projects"]).toEqual(projectRefs(...ids));
    expect(await read(path(item.id))).toEqual(changed);
  });

  it("drops deleted targets and hides links after a workspace leaves its organization", async () => {
    const moved = `ws-moved-${suffix}`;
    const removed = `ws-removed-${suffix}`;
    const retired = `prj-retired-${suffix}`;
    await db.insert(workspaces).values([moved, removed].map((id) => ({ id, orgId, name: id })));
    await db.insert(projects).values({ id: retired, orgId, name: "retired" });
    const item = await create({
      data: {
        type,
        attributes,
        relationships: { workspaces: workspaceRefs(moved, removed), projects: projectRefs(retired) },
      },
    });
    await db.update(workspaces).set({ orgId: other.orgId }).where(eq(workspaces.id, moved));
    await db.delete(workspaces).where(eq(workspaces.id, removed));
    await db.delete(projects).where(eq(projects.id, retired));
    expect((await read(path(item.id))).relationships).toEqual({
      ...relationships,
      workspaces: workspaceRefs(),
      projects: projectRefs(),
    });
    expect(await db.select().from(providerSetProjects).where(eq(providerSetProjects.providerSetId, item.id))).toEqual(
      [],
    );
    expect(await db.select().from(providerSetWorkspaces).where(eq(providerSetWorkspaces.workspaceId, removed))).toEqual(
      [],
    );
    await patch(item.id, { attributes: { global: true } });
    await db.update(workspaces).set({ orgId }).where(eq(workspaces.id, moved));
    expect((await read(path(item.id))).relationships?.["workspaces"]).toEqual(workspaceRefs());
  });
});
