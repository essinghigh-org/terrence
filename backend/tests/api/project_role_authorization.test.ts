import { afterAll, afterEach, beforeEach, beforeAll, describe, expect, it } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { db, isPostgres } from "../../src/db";
import {
  apiTokens,
  runs,
  organizationMembershipRoles,
  organizationMemberships,
  organizationRoles,
  organizations,
  projects,
  teamMemberships,
  teamProjects,
  teamWorkspaces,
  teams,
  users,
  workspaces,
} from "../../src/db/schema";
import { checkProjectPermission, checkWorkspacePermission, checkProjectWorkspaceOperation } from "../../src/lib/utils";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { jsonHeaders, request } from "./compat_contract_helpers";
import { deleteOrganization } from "../../src/lib/lifecycle";

describe("project and direct-role authorization", () => {
  const suffix = crypto.randomUUID();
  const orgId = `auth-org-${suffix}`;
  const roleUserId = `auth-role-user-${suffix}`;
  const projectUserId = `auth-project-user-${suffix}`;
  const roleMembershipId = `auth-role-membership-${suffix}`;
  const projectMembershipId = `auth-project-membership-${suffix}`;
  const roleId = `auth-role-${suffix}`;
  const teamId = `auth-team-${suffix}`;
  const teamMembershipId = `auth-team-membership-${suffix}`;
  const projectId = `auth-project-${suffix}`;
  const unrelatedProjectId = `auth-project-other-${suffix}`;
  const workspaceId = `auth-workspace-${suffix}`;
  const unrelatedWorkspaceId = `auth-workspace-other-${suffix}`;
  const teamProjectId = `auth-team-project-${suffix}`;
  const org = `/api/v2/organizations/auth-${suffix}`;
  const teamToken = "team-" + suffix;
  const scoped = "scoped-" + suffix;
  const orgToken = "org-token-" + suffix;
  const read = async (path: string, token = projectUserId) => {
    const response = await request(path, { headers: jsonHeaders(token) });
    expect(response.status, path).toBe(200);
    return response.json();
  };

  beforeAll(async () => {
    await db.insert(users).values([
      { id: roleUserId, username: roleUserId, passwordHash: "unused" },
      { id: projectUserId, username: projectUserId, passwordHash: "unused" },
    ]);
    await db.insert(organizations).values({ id: orgId, name: `auth-${suffix}` });
    await db.insert(organizationMemberships).values([
      { id: roleMembershipId, userId: roleUserId, orgId, role: "member" },
      { id: projectMembershipId, userId: projectUserId, orgId, role: "member" },
    ]);
    await db.insert(organizationRoles).values({
      id: roleId,
      orgId,
      name: "Workspace operator",
      permissions: { "manage-workspaces": true },
    });
    await db.insert(organizationMembershipRoles).values({ membershipId: roleMembershipId, roleId });
    await db.insert(projects).values([
      { id: projectId, orgId, name: `project-${suffix}` },
      { id: unrelatedProjectId, orgId, name: `other-${suffix}` },
    ]);
    await db.insert(workspaces).values([
      { id: workspaceId, orgId, projectId, name: `workspace-${suffix}` },
      { id: unrelatedWorkspaceId, orgId, projectId: unrelatedProjectId, name: `other-workspace-${suffix}` },
    ]);
    await db.insert(teams).values({
      id: teamId,
      orgId,
      name: `project-team-${suffix}`,
      organizationAccess: {},
    });
    await db.insert(teamMemberships).values({
      id: teamMembershipId,
      teamId,
      userId: projectUserId,
      createdAt: Date.now(),
    });
    await db.insert(apiTokens).values([
      ...[roleUserId, projectUserId].map((userId) => ({
        id: "tok-" + userId,
        userId,
        token: hashAuthenticationToken(userId),
      })),
      { id: "tok-" + orgToken, orgId, token: hashAuthenticationToken(orgToken) },
      { id: "tok-" + teamToken, teamId, token: hashAuthenticationToken(teamToken) },
      {
        id: "tok-" + scoped,
        userId: projectUserId,
        token: hashAuthenticationToken(scoped),
        scopes: JSON.stringify({
          version: 1,
          orgs: [orgId],
          workspaces: [unrelatedWorkspaceId],
          permissions: { "workspaces:read": true, "runs:read": true },
        }),
      },
    ]);
  });
  beforeEach(async () => {
    await db.insert(teamProjects).values({
      id: teamProjectId,
      teamId,
      projectId,
      organizationId: orgId,
      access: "maintain",
    });
  });

  afterEach(async () => {
    await db.delete(teamProjects).where(eq(teamProjects.id, teamProjectId));
    await db.delete(teamWorkspaces).where(eq(teamWorkspaces.teamId, teamId));
  });

  afterAll(async () => {
    await deleteOrganization(orgId);
    await db.delete(users).where(inArray(users.id, [roleUserId, projectUserId]));
  });

  it("reads the current organization role on workspace pages and detail after a downgrade or removal", async () => {
    const detail = "/api/v2/workspaces/" + workspaceId;
    const page = org + "/workspaces";
    for (const update of [true, false]) {
      const permissions = { "can-update": update };
      expect((await read(detail, roleUserId)).data.attributes.permissions).toMatchObject(permissions);
      const rows = (await read(page, roleUserId)).data;
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row.attributes.permissions).toMatchObject(permissions);
      if (update)
        await db
          .update(organizationRoles)
          .set({ permissions: { "read-workspaces": true } })
          .where(eq(organizationRoles.id, roleId));
    }
    await db.delete(organizationMembershipRoles).where(eq(organizationMembershipRoles.membershipId, roleMembershipId));
    expect((await read(page, roleUserId)).data).toEqual([]);
    expect((await request(detail, { headers: jsonHeaders(roleUserId) })).status).toBe(404);
  });

  it("reports fixed and custom team-project roles consistently for members and team tokens", async () => {
    const workspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    if (!workspace) throw new Error("Missing project workspace");

    const setAccess = async (
      access: string,
      projectAccess: Record<string, string> | null = null,
      workspaceAccess: Record<string, unknown> | null = null,
    ): Promise<void> => {
      await db
        .update(teamProjects)
        .set({ access, projectAccess, workspaceAccess })
        .where(eq(teamProjects.id, teamProjectId));
    };

    for (const [level, update, apply, admin, move] of [
      ["read", false, false, false, false],
      ["write", false, true, false, false],
      ["maintain", false, true, true, false],
      ["admin", true, true, true, true],
    ] as const) {
      await setAccess(level);
      const expected = {
        "can-queue-apply": apply,
        "can-update": admin,
        "can-lock": apply,
        "can-write-state-versions": apply,
      };
      expect((await read(org + "/workspaces")).data, level).toMatchObject([
        { id: workspaceId, attributes: { permissions: expected } },
      ]);
      expect(
        (await read("/api/v2/workspaces/" + workspaceId, teamToken)).data.attributes.permissions,
        level,
      ).toMatchObject(expected);
      for (const permission of ["read", "update", "delete", "manage-teams"] as const) {
        expect(
          await checkProjectPermission(projectId, orgId, projectUserId, null, null, permission),
          level + " " + permission,
        ).toBe(permission === "read" || update);
      }
      for (const action of ["create", "move", "delete"] as const) {
        expect(
          await checkProjectWorkspaceOperation(projectId, orgId, projectUserId, null, null, action),
          level + " " + action,
        ).toBe(action === "move" ? move : admin);
      }
    }

    // Destination-project admin is not ownership of an unrelated source
    // workspace. A direct source-admin grant is required before the move can
    // be authorized.
    expect(
      await checkProjectWorkspaceOperation(projectId, orgId, projectUserId, null, null, "move", [unrelatedWorkspaceId]),
    ).toBe(false);
    const moveSourceGrantId = `auth-move-source-${suffix}`;
    await db.insert(teamWorkspaces).values({
      id: moveSourceGrantId,
      teamId,
      workspaceId: unrelatedWorkspaceId,
      access: "admin",
      permissions: null,
    });
    expect(
      await checkProjectWorkspaceOperation(projectId, orgId, projectUserId, null, null, "move", [unrelatedWorkspaceId]),
    ).toBe(true);
    await db.delete(teamWorkspaces).where(eq(teamWorkspaces.id, moveSourceGrantId));

    await setAccess(
      "custom",
      { settings: "update", teams: "manage" },
      {
        create: true,
        move: false,
        locking: true,
        delete: false,
        runs: "plan",
        variables: "read",
        "state-versions": "read-outputs",
        "sentinel-mocks": "none",
        "run-tasks": false,
        "policy-overrides": false,
      },
    );
    const permissions = (await read("/api/v2/workspaces/" + workspaceId, teamToken)).data.attributes.permissions;
    expect(permissions).toMatchObject({
      "can-queue-run": true,
      "can-queue-apply": false,
      "can-lock": true,
      "can-read-variable": true,
      "can-update-variable": false,
      "can-read-state-versions": false,
      "can-update": false,
    });
    expect(await checkWorkspacePermission(workspace, projectUserId, null, null, "state-outputs")).toBe(true);
    expect(await checkProjectPermission(projectId, orgId, undefined, null, teamId, "update")).toBe(true);
    expect(await checkProjectPermission(projectId, orgId, projectUserId, null, null, "manage-teams")).toBe(true);
    expect(await checkProjectPermission(projectId, orgId, projectUserId, null, null, "delete")).toBe(false);
    for (const action of ["create", "move", "delete"] as const)
      expect(await checkProjectWorkspaceOperation(projectId, orgId, projectUserId, null, null, action)).toBe(
        action === "create",
      );
  });

  it("keeps run history, queues, capacity and actions consistent with direct, project and scoped grants", async () => {
    const directGrantId = `auth-direct-workspace-${suffix}`;
    const selectedRun = "run-" + workspaceId;
    const directRun = "run-" + unrelatedWorkspaceId;
    await db.insert(runs).values([
      { id: selectedRun, workspaceId, status: "pending", createdAt: 1 },
      { id: directRun, workspaceId: unrelatedWorkspaceId, status: "pending", createdAt: 2 },
    ]);
    const ids = (data: { id: string }[]) => data.map((row) => row.id).sort();
    const visible = async (token: string, visibleIds: string[]) => {
      const page = await read(org + "/workspaces?include=current_run,workspace_summary", token);
      expect(ids(page.data)).toEqual([...visibleIds].sort());
      expect(page.meta.pagination["total-count"]).toBe(visibleIds.length);
      expect(page.meta["workspace-summary"]["run-statuses"]).toEqual(
        visibleIds.length ? { pending: visibleIds.length } : {},
      );
      const expected = visibleIds.map((id) => "run-" + id).sort();
      expect((await read(org + "/capacity", token)).data.attributes).toMatchObject({
        pending: expected.length,
        running: 0,
      });
      for (const path of ["/runs", "/runs/queue"]) {
        const { data } = await read(org + path, token);
        expect(ids(data), path).toEqual(expected);
        for (const [index, run] of data.entries()) {
          if (path === "/runs/queue") expect(run.attributes["position-in-queue"]).toBe(index + 1);
          expect(run.attributes.permissions["can-comment"]).toBe(run.id === selectedRun);
          const detail = await read("/api/v2/runs/" + run.id, token);
          expect(detail.data.attributes.permissions).toEqual(run.attributes.permissions);
        }
      }
    };
    await visible(scoped, []);
    for (const denied of [workspaceId, unrelatedWorkspaceId])
      expect((await request("/api/v2/workspaces/" + denied, { headers: jsonHeaders(scoped) })).status).toBe(404);
    await db
      .insert(teamWorkspaces)
      .values({ id: directGrantId, teamId, workspaceId: unrelatedWorkspaceId, access: "read" });
    for (const credential of [teamToken, projectUserId]) await visible(credential, [workspaceId, unrelatedWorkspaceId]);
    await visible(scoped, [unrelatedWorkspaceId]);
    await db.delete(teamProjects).where(eq(teamProjects.id, teamProjectId));
    await visible(projectUserId, [unrelatedWorkspaceId]);
    expect(await checkProjectPermission(projectId, orgId, projectUserId, null, null, "read")).toBe(false);
    // SQLite still accepts rows from before team-project grants recorded the
    // organization. PostgreSQL enforces a composite foreign key.
    if (!isPostgres) {
      await db
        .insert(teamProjects)
        .values({ id: teamProjectId, teamId, projectId, organizationId: null, access: "read" });
      expect(await checkProjectPermission(projectId, orgId, projectUserId, null, null, "read")).toBe(true);
      expect((await read("/api/v2/workspaces/" + workspaceId)).data.id).toBe(workspaceId);
    }
  });

  it("reports a team token's project grant on its own access review", async () => {
    const review = (await read("/api/v2/workspaces/" + workspaceId + "/access-review", teamToken)).data.attributes;
    expect(review.permissions).toMatchObject({ read: true, plan: true, apply: true, admin: true });
    expect(review.grants).toContainEqual(
      expect.objectContaining({
        source: "team-project",
        id: teamProjectId,
        "team-id": teamId,
        "project-id": projectId,
        access: "maintain",
      }),
    );
  });

  it("predicts remaining access from another team without changing either grant", async () => {
    const reader = "readers-" + suffix;
    await db.insert(teams).values({ id: reader, orgId, name: "readers" });
    await db.insert(teamMemberships).values({ id: "member-" + reader, userId: projectUserId, teamId: reader });
    await db.insert(teamWorkspaces).values({ id: "grant-" + reader, teamId: reader, workspaceId, access: "read" });
    const path = "/api/v2/workspaces/" + workspaceId + "/access-review";
    const review = async () => (await read(path)).data.attributes.permissions;
    const before = await review();
    try {
      const result = await request(path + "/preview", {
        method: "POST",
        headers: jsonHeaders(orgToken),
        body: JSON.stringify({ data: { attributes: { "user-id": projectUserId, "remove-team-id": teamId } } }),
      });
      expect(result.status).toBe(200);
      const attrs = (await result.json()).data.attributes;
      expect(attrs["current-permissions"]).toEqual(before);
      expect(await review()).toEqual(before);
      expect(before).toMatchObject({ read: true, apply: true });
      await db.delete(teamMemberships).where(eq(teamMemberships.id, teamMembershipId));
      const actual = await review();
      expect(actual).toMatchObject({ read: true, apply: false });
      expect(attrs["after-removal-permissions"]).toEqual(actual);
      expect(attrs["affected-grants"]).toContainEqual(expect.objectContaining({ id: teamProjectId }));
    } finally {
      await db.delete(teams).where(eq(teams.id, reader));
      await db
        .insert(teamMemberships)
        .values({ id: teamMembershipId, teamId, userId: projectUserId })
        .onConflictDoNothing();
    }
  });
});
