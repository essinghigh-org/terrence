import { afterAll, beforeAll, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { apiTokens, projects, workspaces } from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { cleanupSeed, jsonHeaders, persistSeed, request as send, seedOrg } from "./compat_contract_helpers";

const seed = seedOrg("scoped-varset");
const { orgId, orgName, token, userId, suffix } = seed;
beforeAll(async () => persistSeed(seed));
afterAll(async () => cleanupSeed(seed));

const request = (path: string, method = "GET", body?: unknown, auth = token) =>
  send(path, { method, headers: jsonHeaders(auth), body: body === undefined ? null : JSON.stringify(body) });

it("distinguishes project ownership from assignments and checks scoped direct reads after moves", async () => {
  const projectId = `prj-assign-${suffix}`;
  const workspaceId = `ws-assign-${suffix}`;
  const siblingId = `ws-sibling-${suffix}`;
  await db.insert(projects).values({ id: projectId, orgId, name: "assign" });
  await db.insert(workspaces).values([
    { id: workspaceId, orgId, projectId, name: "assigned" },
    { id: siblingId, orgId, projectId, name: "sibling" },
  ]);
  const scopedToken = async (selection: Record<string, string[]>): Promise<string> => {
    const auth = crypto.randomUUID();
    const permissions = { "variables:read": true, "varsets:read": true, "projects:read": true };
    await db.insert(apiTokens).values({
      id: crypto.randomUUID(),
      token: hashAuthenticationToken(auth),
      userId,
      scopes: JSON.stringify({ version: 1, orgs: [orgId], permissions, ...selection }),
    });
    return auth;
  };
  const assigned = await scopedToken({ workspaces: [workspaceId] });
  const sibling = await scopedToken({ workspaces: [siblingId] });
  const project = await scopedToken({ projects: [projectId] });
  const endpoint = `/api/v2/organizations/${orgName}/varsets`;
  const projectEndpoint = `/api/v2/projects/${projectId}/varsets`;
  const workspace = (id: string) => `/api/v2/workspaces/${id}/varsets`;
  const list = async (path: string, auth = token) => {
    const response = await request(`${path}?include=vars`, "GET", undefined, auth);
    expect(response.status).toBe(200);
    return (await response.json()).data.map((row: { id: string }) => row.id);
  };
  const parent = { data: { type: "projects", id: projectId } };
  const vars = { data: [{ type: "vars", attributes: { key: "SCOPE", value: "only-here" } }] };
  const created = await request(endpoint, "POST", {
    data: {
      type: "varsets",
      attributes: { name: "owned", "parent-project-id": projectId },
      relationships: { parent, vars },
    },
  });
  expect(created.status).toBe(201);
  const item = (await created.json()).data;
  const id = item.id as string;
  const path = `/api/v2/varsets/${id}`;
  const readPaths = [
    path,
    `${path}/relationships/workspaces`,
    `${path}/relationships/vars`,
    `${path}/relationships/vars/${item.relationships.vars.data[0].id}`,
  ];
  const access = async (auth: string, status: number) => {
    for (const url of readPaths) expect((await request(url, "GET", undefined, auth)).status).toBe(status);
  };
  expect(await list(endpoint, project)).toEqual([id]);
  expect(await list(projectEndpoint, project)).toEqual([id]);
  expect(await list(projectEndpoint, assigned)).toEqual([]);
  expect(await list(workspace(workspaceId))).toEqual([]);
  await access(assigned, 404);
  await access(project, 200);
  const target = { data: [{ type: "workspaces", id: workspaceId }] };
  expect((await request(`${path}/relationships/workspaces`, "POST", target)).status).toBe(204);
  expect(await list(workspace(workspaceId), assigned)).toEqual([id]);
  expect(await list(workspace(siblingId))).toEqual([]);
  expect(await list(endpoint, assigned)).toEqual([id]);
  expect(await list(endpoint, sibling)).toEqual([]);
  await access(assigned, 200);
  await access(sibling, 404);
  const all = { data: [parent.data] };
  expect((await request(`${path}/relationships/projects`, "POST", all)).status).toBe(204);
  expect(await list(workspace(siblingId))).toEqual([id]);
  await access(sibling, 200);
  expect((await request(`${path}/relationships/projects`, "DELETE", all)).status).toBe(204);
  await access(sibling, 404);
  await db.update(workspaces).set({ projectId: null }).where(eq(workspaces.id, workspaceId));
  expect(await list(workspace(workspaceId))).toEqual([]);
  expect(await list(endpoint, assigned)).toEqual([]);
  await access(assigned, 404);
  const prior = await request(endpoint, "POST", {
    data: { type: "varsets", attributes: { name: "legacy", "parent-project-id": projectId } },
  });
  expect(prior.status).toBe(201);
  const legacyId = (await prior.json()).data.id as string;
  expect(await list(workspace(siblingId), sibling)).toEqual([legacyId]);
  expect(await list(endpoint, sibling)).toEqual([legacyId]);
});
