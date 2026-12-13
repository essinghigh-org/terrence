import { seedOverridablePolicyCheck } from "./policy_override_fixture";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq, inArray } from "drizzle-orm";
import { cleanupSeed, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";
import { db } from "../../src/db";
import {
  apiTokens,
  githubAppInstallations,
  oauthClients,
  oauthTokens,
  organizations,
  policyChecks,
  projects,
  runs,
  teams,
  teamWorkspaces,
  users,
  workspaces,
} from "../../src/db/schema";

const permissionByRole = {
  none: {},
  membership: { "manage-membership": true },
  teams: { "manage-teams": true },
  organizationAccess: { "manage-organization-access": true },
  readProjects: { "read-projects": true },
  readWorkspaces: { "read-workspaces": true },
  manageProjects: { "manage-projects": true },
  manageWorkspaces: { "manage-workspaces": true },
  vcs: { "manage-vcs-settings": true },
  policies: { "manage-policies": true },
  overrides: { "manage-policy-overrides": true },
  delegateOverrides: { "delegate-policy-overrides": true },
  runTasks: { "manage-run-tasks": true },
  agentPools: { "manage-agent-pools": true },
  providers: { "manage-providers": true },
  modules: { "manage-modules": true },
} satisfies Record<string, Record<string, boolean>>;

type Role = keyof typeof permissionByRole;

describe("granular organization permissions", () => {
  const owner = seedOrg("permissions");
  const { suffix, orgId, orgName } = owner;
  const org = `/api/v2/organizations/${orgName}`;
  const otherOrgId = `org-permissions-other-${suffix}`;
  const projectId = `prj-permissions-${suffix}`;
  const workspaceId = `ws-permissions-${suffix}`;
  const otherWorkspaceId = `ws-permissions-other-${suffix}`;
  const memberId = `usr-permissions-member-${suffix}`;
  const organizationToken = `organization-permissions-${suffix}`;
  const vcsInstallationId = `ghain-permissions-${suffix}`;
  const otherVcsInstallationId = `ghain-permissions-other-${suffix}`;
  const oauthClientId = `oc-permissions-${suffix}`;
  const otherOauthClientId = `oc-permissions-other-${suffix}`;
  const oauthTokenId = `ot-permissions-${suffix}`;
  const otherOauthTokenId = `ot-permissions-other-${suffix}`;
  const teamIds = Object.fromEntries(
    Object.keys(permissionByRole).map((role): [string, string] => [role, `team-permissions-${role}-${suffix}`]),
  ) as Record<Role, string>;
  const tokens = Object.fromEntries(
    Object.keys(permissionByRole).map((role): [string, string] => [role, `token-permissions-${role}-${suffix}`]),
  ) as Record<Role, string>;
  const runIds = {
    global: `run-permissions-global-${suffix}`,
    direct: `run-permissions-direct-${suffix}`,
    soft: `run-permissions-soft-${suffix}`,
    unassigned: `run-permissions-unassigned-${suffix}`,
  };
  const checkIds = {
    global: `check-permissions-global-${suffix}`,
    direct: `check-permissions-direct-${suffix}`,
    soft: `check-permissions-soft-${suffix}`,
    unassigned: `check-permissions-unassigned-${suffix}`,
  };

  const call = (token: string, path: string, method = "GET", body?: unknown) =>
    request(path, { method, headers: jsonHeaders(token), body: body === undefined ? null : JSON.stringify(body) });
  const resource = (type: string, attributes: Record<string, unknown>) => ({ data: { type, attributes } });
  const create = (token: string, type: string, attributes: Record<string, unknown>) =>
    call(token, `${org}/${type}`, "POST", resource(type, attributes));
  const variable = (token: string, key: string) =>
    call(token, "/api/v2/vars", "POST", {
      data: {
        type: "vars",
        attributes: { key, value: "value", category: "terraform" },
        relationships: { workspace: { data: { id: workspaceId, type: "workspaces" } } },
      },
    });
  const triggers = (token: string) =>
    call(token, `/api/v2/workspaces/${workspaceId}/relationships/run-triggers`, "POST", { data: [] });
  const override = (token: string, checkId: string) =>
    call(token, `/api/v2/policy-checks/${checkId}/actions/override`, "POST");
  const read = async (token: string, path: string) => {
    const response = await call(token, path);
    expect(response.status, path).toBe(200);
    return (await response.json()).data;
  };

  beforeAll(async () => {
    await persistSeed(owner);
    await db
      .insert(users)
      .values({ id: memberId, username: memberId, email: `${memberId}@example.test`, passwordHash: "unused" });
    await db.insert(organizations).values({ id: otherOrgId, name: `other-${orgName}` });
    await db.insert(projects).values({ id: projectId, orgId, name: `seed-${suffix}` });
    await db.insert(githubAppInstallations).values([
      { id: vcsInstallationId, orgId, name: `installation-${suffix}`, installationId: 101 },
      { id: otherVcsInstallationId, orgId: otherOrgId, name: `other-installation-${suffix}`, installationId: 202 },
    ]);
    await db.insert(oauthClients).values([
      { id: oauthClientId, orgId, name: `oauth-${suffix}`, serviceProvider: "github" },
      { id: otherOauthClientId, orgId: otherOrgId, name: `other-oauth-${suffix}`, serviceProvider: "github" },
    ]);
    await db.insert(oauthTokens).values([
      { id: oauthTokenId, oauthClientId, token: `oauth-secret-${suffix}` },
      { id: otherOauthTokenId, oauthClientId: otherOauthClientId, token: `other-oauth-secret-${suffix}` },
    ]);
    await db.insert(workspaces).values([
      { id: workspaceId, orgId, projectId, name: `assigned-${suffix}` },
      { id: otherWorkspaceId, orgId, projectId, name: `unassigned-${suffix}` },
    ]);
    await db.insert(teams).values(
      Object.entries(permissionByRole).map(([role, organizationAccess]) => ({
        id: teamIds[role as Role],
        orgId,
        name: `permissions-${role}-${suffix}`,
        organizationAccess,
      })),
    );
    await db.insert(teamWorkspaces).values(
      [teamIds.none, teamIds.delegateOverrides].map((teamId) => ({
        id: crypto.randomUUID(),
        teamId,
        workspaceId,
        access: "custom",
        permissions: { runs: "read", "policy-overrides": true },
      })),
    );
    const cases = Object.keys(runIds) as (keyof typeof runIds)[];
    await db.insert(runs).values(
      cases.map((key, index) => ({
        id: runIds[key],
        workspaceId: key === "unassigned" ? otherWorkspaceId : workspaceId,
        status: key === "soft" ? "policy_soft_failed" : "policy_override",
        createdAt: Date.now() + index,
      })),
    );
    await db
      .insert(policyChecks)
      .values(cases.map((key) => ({ id: checkIds[key], runId: runIds[key], status: "soft_failed" })));
    await db.insert(apiTokens).values([
      ...Object.entries(tokens).map(([role, token]) => ({
        id: crypto.randomUUID(),
        token: hashAuthenticationToken(token),
        teamId: teamIds[role as Role],
      })),
      { id: crypto.randomUUID(), token: hashAuthenticationToken(organizationToken), orgId },
    ]);
  });

  afterAll(async () => {
    // The VCS reference trigger checks workspace JSON before permitting an installation deletion.
    await db.delete(workspaces).where(inArray(workspaces.orgId, [orgId, otherOrgId]));
    await db.delete(organizations).where(eq(organizations.id, otherOrgId));
    await cleanupSeed(owner);
    await db.delete(users).where(eq(users.id, memberId));
  });

  it("denies management requests from an unprivileged team", async () => {
    const token = tokens.none;
    for (const [type, attributes] of [
      ["teams", { name: "denied-team" }],
      ["organization-memberships", { username: memberId }],
      ["projects", { name: "denied-project" }],
      ["ssh-keys", { name: "denied-key", value: "secret" }],
      ["policy-sets", { name: "denied-policies" }],
      ["run-tasks", { name: "denied-task", url: "https://example.test/task" }],
      ["varsets", { name: "denied-varset" }],
      ["agent-pools", { name: "denied-pool" }],
      ["registry-providers", { name: "denied-provider", namespace: orgName }],
      ["registry-modules", { name: "denied-module", provider: "aws", namespace: orgName }],
    ] as const) {
      expect((await create(token, type, attributes)).status, type).toBe(404);
    }
    for (const path of ["varsets", "agent-pools"]) {
      expect((await call(token, `${org}/${path}`)).status, path).toBe(404);
    }
    expect((await variable(token, "DENIED")).status).toBe(404);
    expect((await triggers(token)).status).toBe(404);
    expect((await override(token, checkIds.global)).status).toBe(404);
    expect((await create(token, "workspaces", { name: "denied-workspace" })).status).toBe(403);
  });

  it("exposes every organization permission flag with only the intended grants enabled", async () => {
    const flags = [
      "can-update",
      "can-destroy",
      "can-create-team",
      "can-manage-users",
      "can-update-organization-access",
      "can-manage-workspaces",
      "can-read-projects",
      "can-manage-projects",
      "can-manage-vcs-settings",
      "can-manage-agent-pools",
      "can-manage-policies",
      "can-read-policies",
      "can-manage-auditing",
      "can-manage-modules",
      "can-manage-providers",
      "can-manage-organization-access",
    ] as const;
    const grants: Record<Role | "owner", readonly (typeof flags)[number][]> = {
      none: [],
      membership: ["can-manage-users"],
      teams: ["can-create-team", "can-manage-users"],
      organizationAccess: [
        "can-create-team",
        "can-manage-users",
        "can-update-organization-access",
        "can-manage-organization-access",
      ],
      readProjects: ["can-read-projects"],
      readWorkspaces: [],
      manageProjects: ["can-manage-workspaces", "can-read-projects", "can-manage-projects"],
      manageWorkspaces: ["can-manage-workspaces"],
      vcs: ["can-manage-vcs-settings"],
      policies: ["can-manage-policies", "can-read-policies"],
      overrides: [],
      delegateOverrides: [],
      runTasks: [],
      agentPools: ["can-manage-agent-pools", "can-read-projects"],
      providers: ["can-manage-providers"],
      modules: ["can-manage-modules"],
      owner: flags,
    };
    for (const [role, token] of Object.entries({ ...tokens, owner: owner.token })) {
      const enabled = grants[role as keyof typeof grants];
      const expected = Object.fromEntries(flags.map((flag) => [flag, enabled.includes(flag)]));
      expect((await read(token, org)).attributes.permissions, role).toEqual(expected);
    }
  });

  it("lets workspace managers choose local VCS credentials without granting management or cross-organization use", async () => {
    const token = tokens.manageWorkspaces;
    const installations = `${org}/github-app/installations`;
    const clients = `${org}/oauth-clients`;
    const client = `/api/v2/oauth-clients/${oauthClientId}`;
    const credentials = `/api/v2/oauth-tokens/${oauthTokenId}`;
    for (const [path, onlyId] of [
      [installations, vcsInstallationId],
      [clients, oauthClientId],
      [`${client}/oauth-tokens`, oauthTokenId],
    ] as const) {
      const data = await read(token, path);
      expect(
        data.map(({ id }: { id: string }) => id),
        path,
      ).toEqual([onlyId]);
      expect(JSON.stringify(data)).not.toContain(`oauth-secret-${suffix}`);
    }
    expect((await read(token, client)).id).toBe(oauthClientId);
    for (const [method, path, body] of [
      ["POST", installations, resource("github-app-installations", { name: "denied", "installation-id": 303 })],
      ["GET", `${installations}/setup`],
      ["POST", clients, resource("oauth-clients", { name: "denied", "service-provider": "github" })],
      ["PATCH", client, resource("oauth-clients", { name: "denied" })],
      ["GET", credentials],
      ["DELETE", credentials],
    ] as const) {
      expect((await call(token, path, method, body)).status, `${method} ${path}`).toBe(404);
    }
    const link = (name: string, reference: Record<string, string>) =>
      create(token, "workspaces", { name, "vcs-repo": { identifier: "acme/infrastructure", ...reference } });
    expect((await link("local-installation", { "github-app-installation-id": vcsInstallationId })).status).toBe(201);
    expect((await link("foreign-installation", { "github-app-installation-id": otherVcsInstallationId })).status).toBe(
      422,
    );
    expect((await link("foreign-token", { "oauth-token-id": otherOauthTokenId })).status).toBe(422);
    const saved = await db.query.workspaces.findMany({ where: eq(workspaces.orgId, orgId) });
    const names = saved.map(({ name }) => name);
    expect(names).toContain("local-installation");
    expect(names).not.toContain("foreign-installation");
    expect(names).not.toContain("foreign-token");

    expect((await create(tokens.vcs, "ssh-keys", { name: "managed-key", value: "private-key" })).status).toBe(201);
    expect(
      (await create(tokens.vcs, "oauth-clients", { name: "managed-vcs", "service-provider": "github" })).status,
    ).toBe(201);
  });

  it("separates membership management, team creation and delegation of organization access", async () => {
    const addMember = (token: string, teamId: string) =>
      call(token, `/api/v2/teams/${teamId}/relationships/users`, "POST", { data: [{ id: memberId, type: "users" }] });
    expect((await create(tokens.membership, "organization-memberships", { username: memberId })).status).toBe(201);
    expect((await addMember(tokens.membership, teamIds.none)).status).toBe(204);
    expect((await create(tokens.membership, "teams", { name: "not-permitted" })).status).toBe(404);

    const team = await create(tokens.teams, "teams", { name: "managed-team" });
    expect(team.status).toBe(201);
    const teamId = (await team.json()).data.id;
    expect((await addMember(tokens.teams, teamId)).status).toBe(204);
    const delegated = { name: "delegated-team", "organization-access": { "manage-run-tasks": true } };
    expect((await create(tokens.teams, "teams", delegated)).status).toBe(404);
    expect((await create(tokens.organizationAccess, "teams", delegated)).status).toBe(201);
    const access = resource("teams", { "organization-access": { "manage-vcs-settings": true } });
    const path = `/api/v2/teams/${teamId}`;
    expect((await call(tokens.teams, path, "PATCH", access)).status).toBe(404);
    expect((await call(tokens.organizationAccess, path, "PATCH", access)).status).toBe(200);
    expect((await read(owner.token, path)).attributes["organization-access"]["manage-vcs-settings"]).toBe(true);
  });

  it("applies project and workspace permission cascades", async () => {
    const workspace = `/api/v2/workspaces/${workspaceId}`;
    const project = `/api/v2/projects/${projectId}`;
    expect((await read(tokens.readProjects, `${org}/projects`)).map(({ id }: { id: string }) => id)).toContain(
      projectId,
    );
    expect((await read(tokens.readProjects, workspace)).id).toBe(workspaceId);
    expect(await read(tokens.readWorkspaces, `${org}/varsets`)).toBeArray();
    expect((await create(tokens.readProjects, "projects", { name: "read-only" })).status).toBe(404);
    expect((await create(tokens.manageProjects, "projects", { name: "managed" })).status).toBe(201);
    for (const role of ["manageProjects", "manageWorkspaces"] as const) {
      for (const type of ["workspaces", "varsets"]) {
        expect((await create(tokens[role], type, { name: `created-by-${role}` })).status, `${role} ${type}`).toBe(201);
      }
    }
    expect((await variable(tokens.manageWorkspaces, "MANAGED")).status).toBe(201);
    expect((await triggers(tokens.manageWorkspaces)).status).toBe(204);
    expect((await call(tokens.manageWorkspaces, project)).status).toBe(404);
    expect((await read(tokens.agentPools, project)).id).toBe(projectId);
    expect((await read(tokens.agentPools, workspace)).id).toBe(workspaceId);
  });

  it("separates policy, run-task and policy-override authority", async () => {
    expect((await create(tokens.policies, "policy-sets", { name: "managed-policies" })).status).toBe(201);
    expect(await read(tokens.policies, `/api/v2/workspaces/${otherWorkspaceId}/policy-sets`)).toBeArray();
    expect(
      (await create(tokens.runTasks, "run-tasks", { name: "task", url: "https://example.test/run-task" })).status,
    ).toBe(201);

    await seedOverridablePolicyCheck(runIds.global, checkIds.global);
    expect((await override(tokens.policies, checkIds.global)).status).toBe(404);
    expect((await override(tokens.overrides, checkIds.global)).status).toBe(200);
    await seedOverridablePolicyCheck(runIds.direct, checkIds.direct);
    expect((await override(tokens.none, checkIds.direct)).status).toBe(404);
    expect((await override(tokens.delegateOverrides, checkIds.direct)).status).toBe(200);
    await seedOverridablePolicyCheck(runIds.unassigned, checkIds.unassigned);
    expect((await override(tokens.delegateOverrides, checkIds.unassigned)).status).toBe(404);
    expect((await override(tokens.overrides, checkIds.unassigned)).status).toBe(200);
  });

  it("requires an explicit authorized policy override before apply", async () => {
    const path = `/api/v2/runs/${runIds.soft}`;
    const delegated = await read(tokens.delegateOverrides, path);
    expect(delegated.attributes.actions["is-confirmable"]).toBe(false);
    expect(delegated.attributes.permissions).toMatchObject({
      "can-apply": false,
      "can-comment": false,
      "can-override-policy-check": true,
    });
    expect((await read(tokens.none, path)).attributes.permissions["can-override-policy-check"]).toBe(false);
    expect((await call(owner.token, `${path}/actions/apply`, "POST")).status).toBe(409);

    await seedOverridablePolicyCheck(runIds.soft, checkIds.soft);
    const justification = resource("runs", { comment: "Accepted because the finding does not apply to this module." });
    const route = `${path}/actions/override-policy`;
    expect((await call(tokens.none, route, "POST", justification)).status).toBe(403);
    const response = await call(tokens.delegateOverrides, route, "POST", justification);
    expect(response.status).toBe(200);
    expect((await response.json()).data.attributes.status).toBe("planned");
    const unlocked = await read(owner.token, path);
    expect(unlocked.attributes.actions["is-confirmable"]).toBe(true);
    expect(unlocked.attributes.permissions["can-apply"]).toBe(true);
  });

  it("keeps agent pool and registry authorities distinct while preserving privileged access", async () => {
    expect(await read(tokens.agentPools, `${org}/agent-pools`)).toBeArray();
    expect((await create(tokens.agentPools, "agent-pools", { name: "managed-pool" })).status).toBe(201);
    const provider = { name: "managed-provider", namespace: orgName };
    const module = { name: "managed-module", provider: "aws", namespace: orgName };
    expect((await create(tokens.modules, "registry-providers", provider)).status).toBe(404);
    expect((await create(tokens.providers, "registry-providers", provider)).status).toBe(201);
    expect((await create(tokens.providers, "registry-modules", module)).status).toBe(404);
    expect((await create(tokens.modules, "registry-modules", module)).status).toBe(201);
    expect(
      (await create(owner.token, "run-tasks", { name: "owner-task", url: "https://example.test/owner" })).status,
    ).toBe(201);
    expect((await create(organizationToken, "projects", { name: "organization-project" })).status).toBe(201);
  });
});
