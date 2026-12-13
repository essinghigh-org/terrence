import { afterAll, beforeAll, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import {
  apiTokens,
  organizationMemberships,
  projects,
  stacks,
  teamMemberships,
  teams,
  users,
  variableSets,
  variableSetVariables,
  workspaces,
} from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { cleanupSeed, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";

const seed = seedOrg("project-varsets");
const { orgId, orgName, suffix } = seed;
const projectId = `prj-a-${suffix}`;
const otherId = `prj-b-${suffix}`;
const workspaceId = `ws-a-${suffix}`;
const owned = `varset-a-${suffix}`;
const unrelated = `varset-b-${suffix}`;
const shared = `varset-org-${suffix}`;
const collection = `/api/v2/organizations/${orgName}/varsets`;
const projectList = `/api/v2/projects/${projectId}/varsets`;
const workspaceList = `/api/v2/workspaces/${workspaceId}/varsets?include=vars`;
const endpoint = (id: string) => `/api/v2/varsets/${id}`;
const call = (auth: string, url: string, method = "GET", body?: unknown) =>
  request(url, { method, headers: jsonHeaders(auth), body: body === undefined ? null : JSON.stringify(body) });
const create = (auth: string, owner?: string) =>
  call(auth, collection, "POST", {
    data: {
      type: "varsets",
      attributes: { name: "New" },
      relationships: owner === undefined ? {} : { parent: { data: { type: "projects", id: owner } } },
    },
  });
const rename = { data: { type: "varsets", attributes: { name: "Renamed" } } };

beforeAll(async () => {
  await persistSeed(seed);
  await db.insert(projects).values([
    { id: projectId, orgId, name: "A" },
    { id: otherId, orgId, name: "B" },
  ]);
  await db.insert(workspaces).values([
    { id: workspaceId, orgId, projectId, name: "own" },
    { id: `ws-b-${suffix}`, orgId, projectId: otherId, name: "other" },
  ]);
  await db.insert(stacks).values({ id: `stack-b-${suffix}`, orgId, projectId: otherId, name: "other" });
  await db.insert(variableSets).values([
    { id: owned, orgId, parentProjectId: projectId, name: "Owned" },
    { id: unrelated, orgId, parentProjectId: otherId, name: "Other" },
    { id: shared, orgId, global: true, name: "Global" },
  ]);
  await db.insert(variableSetVariables).values(
    [owned, unrelated, shared].map((id) => ({
      id: `var-${id}`,
      variableSetId: id,
      key: "REGION",
      value: `value-${id}`,
    })),
  );
});

afterAll(async () => {
  await cleanupSeed(seed);
  await db.delete(users).where(eq(users.id, `member-${suffix}`));
});

async function grant(access: string, variableSets?: string) {
  const teamId = `team-${crypto.randomUUID()}`;
  const auth = crypto.randomUUID();
  await db.insert(teams).values({ id: teamId, orgId, name: teamId, organizationAccess: {} });
  await db.insert(apiTokens).values({ id: crypto.randomUUID(), teamId, token: hashAuthenticationToken(auth) });
  const attributes =
    access === "custom"
      ? { access, "project-access": { "variable-sets": variableSets }, "workspace-access": { variables: "read" } }
      : { access };
  const response = await call(seed.token, "/api/v2/team-projects", "POST", {
    data: {
      type: "team-projects",
      attributes,
      relationships: {
        team: { data: { type: "teams", id: teamId } },
        project: { data: { type: "projects", id: projectId } },
      },
    },
  });
  expect(response.status).toBe(200);
  const { data } = await response.json();
  return {
    auth,
    teamId,
    grantId: data.id as string,
    permission: data.attributes["project-access"]["variable-sets"] as string,
  };
}

it("limits team reads to owned sets before pagination and expands only readable values in mixed workspace lists", async () => {
  const { auth } = await grant("custom", "read");
  for (const url of [collection, projectList]) {
    const response = await call(auth, `${url}?include=vars&page[size]=1`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      meta: { pagination: { "total-count": 1 } },
      data: [{ id: owned, relationships: { vars: { data: [{ attributes: { value: `value-${owned}` } }] } } }],
    });
  }
  const page = await (await call(auth, workspaceList)).json();
  expect(page.data).toMatchObject([
    { id: shared, relationships: { vars: { meta: { "can-read-values": false } } } },
    { id: owned, relationships: { vars: { data: [{ attributes: { value: `value-${owned}` } }] } } },
  ]);
  expect(JSON.stringify(page)).not.toContain(`value-${shared}`);
  expect((await create(auth, projectId)).status).toBe(404);
  expect((await call(auth, endpoint(owned), "PATCH", rename)).status).toBe(404);
  for (const id of [shared, unrelated, owned]) {
    const url = endpoint(id);
    const status = id === owned ? 200 : 404;
    expect((await call(auth, url)).status).toBe(status);
    expect((await call(auth, `${url}/relationships/vars/var-${id}`)).status).toBe(status);
    expect((await call(auth, `${url}/relationships/vars`, "DELETE", { data: [] })).status).toBe(404);
  }
});

it("applies the project role matrix without promoting workspace variable permissions", async () => {
  for (const access of ["read", "write", "maintain", "custom", "admin"]) {
    const { auth, permission } = await grant(access);
    expect(permission).toBe(access === "admin" ? "write" : "none");
    const response = await create(auth, projectId);
    if (access === "admin") {
      expect(response.status).toBe(201);
      expect((await call(auth, endpoint((await response.json()).data.id), "DELETE")).status).toBe(204);
    } else {
      expect(response.status).toBe(404);
      expect((await call(auth, endpoint(owned))).status).toBe(404);
      const applied = await call(auth, workspaceList);
      expect(applied.status).toBe(200);
      const page = await applied.json();
      expect(page.data.map((r: { id: string }) => r.id)).toEqual([shared, owned]);
      expect(JSON.stringify(page)).not.toContain("value-");
    }
  }
});

it("manages project-owned variables and assignments without extending access to other owners", async () => {
  const { auth, grantId } = await grant("custom", "write");
  expect((await create(auth)).status).toBe(404);
  expect((await create(auth, otherId)).status).toBe(404);
  for (const id of [shared, unrelated]) {
    expect((await call(auth, endpoint(id), "PATCH", rename)).status).toBe(404);
    expect(
      (
        await call(auth, `${endpoint(id)}/relationships/projects`, "POST", {
          data: [{ type: "projects", id: projectId }],
        })
      ).status,
    ).toBe(404);
  }
  const created = await create(auth, projectId);
  expect(created.status).toBe(201);
  const url = endpoint((await created.json()).data.id);
  expect((await call(auth, url, "PATCH", rename)).status).toBe(200);
  const vars = `${url}/relationships/vars`;
  const variable = await call(auth, vars, "POST", {
    data: { type: "vars", attributes: { key: "FRESH", value: "ok" } },
  });
  expect(variable.status).toBe(201);
  expect((await call(auth, `${vars}/${(await variable.json()).data.id}`, "DELETE")).status).toBe(204);
  const link = { data: [{ type: "workspaces", id: workspaceId }] };
  expect((await call(auth, `${url}/relationships/workspaces`, "POST", link)).status).toBe(204);
  expect((await call(auth, url, "PATCH", { data: { type: "varsets", attributes: { global: true } } })).status).toBe(
    422,
  );
  for (const [type, id] of [
    ["workspaces", `ws-b-${suffix}`],
    ["projects", otherId],
    ["stacks", `stack-b-${suffix}`],
  ] as const) {
    const invalid = { data: [{ type, id }] };
    expect((await call(auth, `${url}/relationships/${type}`, "POST", invalid)).status).toBe(422);
    const replace = { data: { type: "varsets", relationships: { workspaces: { data: [] }, [type]: invalid } } };
    expect((await call(auth, url, "PATCH", replace)).status).toBe(422);
  }
  expect(await (await call(auth, `${url}/relationships/workspaces`)).json()).toEqual(link);
  const downgrade = {
    data: { type: "team-projects", attributes: { access: "custom", "project-access": { "variable-sets": "read" } } },
  };
  expect((await call(seed.token, `/api/v2/team-projects/${grantId}`, "PATCH", downgrade)).status).toBe(200);
  expect((await call(auth, url, "DELETE")).status).toBe(404);
  expect((await call(auth, url)).status).toBe(200);
  expect((await call(seed.token, url, "DELETE")).status).toBe(204);
});

async function scopedToken(userId: string, permission: string, selector: Record<string, string[]> = {}) {
  const auth = crypto.randomUUID();
  const scopes = { version: 1, orgs: [orgId], permissions: { [permission]: true }, ...selector };
  await db.insert(apiTokens).values({
    id: crypto.randomUUID(),
    userId,
    token: hashAuthenticationToken(auth),
    scopes: JSON.stringify(scopes),
  });
  return auth;
}

it("intersects a member's project grants with the token's operations and selectors", async () => {
  const { teamId } = await grant("custom", "write");
  const userId = `member-${suffix}`;
  await db.insert(users).values({ id: userId, username: userId, passwordHash: "unused" });
  await db.insert(organizationMemberships).values({ id: crypto.randomUUID(), orgId, userId, role: "member" });
  await db.insert(teamMemberships).values({ id: crypto.randomUUID(), teamId, userId, createdAt: Date.now() });
  const inProject = { projects: [projectId] };
  const noVarsets = await scopedToken(userId, "projects:write", inProject);
  const read = await scopedToken(userId, "varsets:read", inProject);
  const writer = await scopedToken(userId, "varsets:write", inProject);
  const narrow = await scopedToken(userId, "varsets:write", { workspaces: [workspaceId] });
  const outside = await scopedToken(userId, "varsets:write", { projects: [otherId] });
  for (const auth of [noVarsets, outside]) expect((await call(auth, endpoint(owned))).status).toBe(404);
  for (const auth of [read, writer, narrow]) expect((await call(auth, endpoint(owned))).status).toBe(200);
  for (const auth of [noVarsets, read, narrow, outside]) {
    expect((await create(auth, projectId)).status).toBe(404);
    expect((await call(auth, endpoint(owned), "PATCH", rename)).status).toBe(404);
  }
  expect((await call(writer, projectList)).status).toBe(404);
  const response = await create(writer, projectId);
  expect(response.status).toBe(201);
  expect((await call(writer, endpoint((await response.json()).data.id), "DELETE")).status).toBe(204);
});

it("lets a selected workspace read an assigned organization set until detached, while only the organization can edit it", async () => {
  const writer = await scopedToken(seed.userId, "varsets:write");
  const workspace = await scopedToken(seed.userId, "varsets:write", { workspaces: [workspaceId] });
  const project = await scopedToken(seed.userId, "varsets:write", { projects: [projectId] });
  const link = { data: [{ type: "workspaces", id: workspaceId }] };
  const vars = { data: [{ type: "vars", attributes: { key: "REGION", value: "original" } }] };
  const payload = {
    data: { type: "varsets", attributes: { name: "Organization" }, relationships: { workspaces: link, vars } },
  };
  const created = await call(writer, collection, "POST", payload);
  expect(created.status).toBe(201);
  const { data } = await created.json();
  const url = endpoint(data.id);
  const variable = `${url}/relationships/vars/${data.relationships.vars.data[0].id}`;
  const update = { data: { type: "vars", attributes: { value: "changed" } } };
  for (const token of [workspace, project]) {
    expect((await call(token, variable)).status).toBe(200);
    expect((await call(token, collection, "POST", payload)).status).toBe(404);
    expect((await call(token, variable, "PATCH", update)).status).toBe(404);
    expect((await call(token, `${url}/relationships/workspaces`, "DELETE", link)).status).toBe(404);
    expect((await call(token, endpoint(shared), "DELETE")).status).toBe(404);
  }
  expect((await (await call(writer, variable)).json()).data.attributes.value).toBe("original");
  expect((await call(writer, `${url}/relationships/workspaces`, "DELETE", link)).status).toBe(204);
  expect((await call(workspace, variable)).status).toBe(404);
  expect((await call(writer, variable, "PATCH", update)).status).toBe(200);
  expect((await call(seed.token, url, "DELETE")).status).toBe(204);
});
