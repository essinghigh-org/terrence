import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { apiTokens, configurationVersions, projects, runs, teamProjects, teams, workspaces } from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { cleanupSeed, persistSeed, request, seedOrg } from "./compat_contract_helpers";

const seed = seedOrg("mcp-team");
const { orgId, orgName: org } = seed;
const id = (prefix: string) => `${prefix}-${seed.suffix}`;
const teamId = id("team");
const team = id("team-secret");
const organization = id("org-secret");
const scoped = id("scoped-secret");
const assigned = id("prj-assigned");
const other = id("prj-other");
const workspaceId = id("ws");

beforeAll(async () => {
  await persistSeed(seed);
  await db.insert(projects).values([
    { id: other, orgId, name: "a-default", isDefault: true },
    { id: assigned, orgId, name: "b-assigned" },
  ]);
  await db.insert(teams).values({ id: teamId, orgId, name: "maintainers", organizationAccess: {} });
  await db.insert(teamProjects).values({
    id: id("tprj"),
    teamId,
    projectId: assigned,
    organizationId: orgId,
    access: "maintain",
  });
  await db.insert(apiTokens).values([
    { id: id("team-token"), teamId, token: hashAuthenticationToken(team) },
    { id: id("org-token"), orgId, token: hashAuthenticationToken(organization) },
    {
      id: id("scoped-token"),
      userId: seed.userId,
      token: hashAuthenticationToken(scoped),
      scopes: JSON.stringify({
        version: 1,
        orgs: [orgId],
        projects: [assigned],
        permissions: { "projects:read": true, "workspaces:write": true },
      }),
    },
  ]);
  await db.insert(workspaces).values({ id: workspaceId, orgId, name: "network", projectId: assigned });
  await db.insert(configurationVersions).values({
    id: id("cv"),
    workspaceId,
    status: "uploaded",
    archivePath: "test-only/mcp-team.tar.gz",
  });
});

afterAll(async () => {
  await cleanupSeed(seed);
});

async function call(secret: string, name: string, args: Record<string, unknown>) {
  const response = await request("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status, name).toBe(200);
  const body = await response.json();
  expect(body.error, name).toBeUndefined();
  return body.result;
}

const forbidden = { isError: true, structuredContent: { error: { category: "forbidden" } } };

test("team and project-scoped credentials list and read only assigned projects before pagination", async () => {
  for (const secret of [team, scoped]) {
    expect((await call(secret, "list_organizations", {})).structuredContent).toEqual([{ id: orgId, name: org }]);
    expect((await call(secret, "get_projects", { org, limit: 1 })).structuredContent).toMatchObject([{ id: assigned }]);
    expect((await call(secret, "get_projects", { org, offset: 1 })).structuredContent).toEqual([]);
    expect((await call(secret, "get_project", { project_id: assigned })).structuredContent).toMatchObject({
      id: assigned,
    });
    expect(await call(secret, "get_project", { project_id: other })).toMatchObject(forbidden);
  }
});

test("team project creation follows current organization grants on each request", async () => {
  const input = { org, name: "new-project" };
  expect(await call(team, "create_project", input)).toMatchObject(forbidden);
  try {
    await db
      .update(teams)
      .set({ organizationAccess: { "manage-projects": true } })
      .where(eq(teams.id, teamId));
    expect((await call(team, "create_project", { org, name: "team-managed" })).isError).toBe(false);
  } finally {
    await db.update(teams).set({ organizationAccess: {} }).where(eq(teams.id, teamId));
  }
  expect(await call(team, "create_project", input)).toMatchObject(forbidden);
  expect((await call(organization, "create_project", input)).structuredContent).toMatchObject({
    orgId,
    name: input.name,
  });
});

test("workspace creation checks the resolved project including the default", async () => {
  for (const [secret, name] of [
    [team, "team-workspace"],
    [scoped, "scoped-workspace"],
  ] as const) {
    expect(await call(secret, "create_workspace", { org, name })).toMatchObject(forbidden);
    expect(await call(secret, "create_workspace", { org, name, project_id: other })).toMatchObject(forbidden);
    expect(
      (await call(secret, "create_workspace", { org, name, project_id: assigned })).structuredContent,
    ).toMatchObject({ orgId, name, projectId: assigned });
  }
});

test("the assigned team can plan and cancel while organization credentials cannot create runs", async () => {
  const input = { workspace_id: workspaceId };
  expect(await call(organization, "create_run", input)).toMatchObject(forbidden);
  const created = await call(team, "create_run", input);
  expect(created.isError).toBe(false);
  const run_id = created.structuredContent.id;
  expect((await call(team, "cancel_run", { run_id })).structuredContent).toEqual({ id: run_id, status: "canceled" });
  expect((await db.query.runs.findFirst({ where: eq(runs.id, run_id) }))?.status).toBe("canceled");
});
