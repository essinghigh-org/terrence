import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import fc from "fast-check";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, organizationMemberships, organizations, projects, users, workspaces } from "../../src/db/schema";

describe("teams and team access API contract", () => {
  const suffix = crypto.randomUUID();
  const userId = `user-${suffix}`;
  const memberUserId = `member-user-${suffix}`;
  const memberUsername = `dev-${suffix}`;
  const memberEmail = `dev+${suffix}@example.test`;
  const membershipId = `orgmem-${suffix}`;
  const orgId = `org-${suffix}`;
  const orgName = `teams-org-${suffix}`;
  const token = `user-token-${suffix}`;
  const memberToken = `member-token-${suffix}`;
  const workspaceId = `ws-teams-${suffix}`;
  const projectId = `prj-${suffix}`;
  const teamPath = `/api/v2/organizations/${orgName}/teams`;

  const request = (path: string, method = "GET", body?: unknown, auth = token) =>
    app.handle(
      new Request(`http://terrence.test${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${auth}`,
          ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
        },
        body: body === undefined ? null : JSON.stringify(body),
      }),
    );

  beforeAll(async () => {
    await db.insert(users).values([
      { id: userId, username: userId, email: `other-${memberEmail}`, passwordHash: "unused" },
      { id: memberUserId, username: memberUsername, email: memberEmail, passwordHash: "unused" },
    ]);
    await db.insert(organizations).values([{ id: orgId, name: orgName }]);
    await db.insert(organizationMemberships).values([
      { id: crypto.randomUUID(), userId, orgId, role: "owner" },
      { id: membershipId, userId: memberUserId, orgId, role: "member" },
    ]);
    await db.insert(apiTokens).values([
      { id: crypto.randomUUID(), token: createHash("sha256").update(token).digest("hex"), userId },
      { id: crypto.randomUUID(), token: createHash("sha256").update(memberToken).digest("hex"), userId: memberUserId },
    ]);
    await db.insert(projects).values({ id: projectId, name: "team-access", orgId });
    await db.insert(workspaces).values({ id: workspaceId, name: `ws-${suffix}`, orgId, projectId });
  });

  afterAll(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(apiTokens).where(inArray(apiTokens.userId, [userId, memberUserId]));
    await db.delete(organizationMemberships).where(eq(organizationMemberships.orgId, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(users).where(inArray(users.id, [userId, memberUserId]));
  });

  const createTeam = async (name: string, visibility = "organization"): Promise<string> => {
    const created = await request(teamPath, "POST", { data: { type: "teams", attributes: { name, visibility } } });
    expect(created.status).toBe(201);
    const teamId: string = (await created.json()).data.id;
    expect(teamId).toMatch(/^team-[1-9A-HJ-NP-Za-km-z]{16}$/);
    return teamId;
  };

  it("imports by exact team name and email, preserving secret visibility through member add and removal", async () => {
    const otherId = await createTeam("delivery-extra");
    const teamId = await createTeam("delivery", "secret");
    const path = `/api/v2/teams/${teamId}`;
    const roster = `${path}/relationships/organization-memberships`;
    const filter = `${teamPath}?filter%5Bnames%5D=delivery&page%5Bsize%5D=1`;
    const members = `/api/v2/organizations/${orgName}/organization-memberships`;
    const match = await request(`${members}?filter[email]=${encodeURIComponent(memberEmail)}&include=user`);
    expect(await match.json()).toMatchObject({
      data: [{ id: membershipId, relationships: { user: { data: { id: memberUserId } } } }],
      included: [{ id: memberUserId, attributes: { email: memberEmail, username: memberUsername } }],
      meta: { pagination: { "total-count": 1 } },
    });
    expect(await (await request(filter)).json()).toMatchObject({
      data: [{ id: teamId }],
      meta: { pagination: { "total-count": 1 } },
    });
    const asMember = (url: string) => request(url, "GET", undefined, memberToken);
    const expectHidden = async () => {
      expect((await (await asMember(filter)).json()).data).toEqual([]);
      expect((await asMember(`${path}?include=users`)).status).toBe(404);
      expect((await asMember(roster)).status).toBe(404);
    };
    await expectHidden();
    const byName = { data: [{ id: memberUsername, type: "users" }] };
    const byMembership = { data: [{ id: membershipId, type: "organization-memberships" }] };
    for (const addByName of [true, false]) {
      const usersPath = `${path}/relationships/users`;
      const add = addByName ? usersPath : roster;
      const remove = addByName ? roster : usersPath;
      for (let i = 0; i < 2; i++) {
        expect((await request(add, "POST", addByName ? byName : byMembership)).status).toBe(204);
      }
      expect(await (await asMember(`${path}?include=users`)).json()).toMatchObject({
        data: { attributes: { "users-count": 1 }, relationships: { users: { data: [{ id: memberUserId }] } } },
        included: [{ id: memberUserId, attributes: { username: memberUsername } }],
      });
      expect((await (await asMember(roster)).json()).data).toMatchObject([{ id: membershipId }]);
      expect((await request(remove, "DELETE", addByName ? byMembership : byName)).status).toBe(204);
      expect((await (await request(roster)).json()).data).toEqual([]);
      expect((await request(`/api/v2/organization-memberships/${membershipId}?include=user`)).status).toBe(200);
      await expectHidden();
    }
    expect((await request(path, "DELETE")).status).toBe(204);
    expect((await request(`/api/v2/teams/${otherId}`, "DELETE")).status).toBe(204);
  });

  it("round-trips generated provider permissions and sparse updates through both access APIs", async () => {
    const teamId = await createTeam("infra");
    const otherId = await createTeam("support");
    const runs = fc.constantFrom("read", "plan", "apply");
    const variables = fc.constantFrom("none", "read", "write");
    const permissions = fc.record({
      runs,
      variables,
      "state-versions": fc.constantFrom("none", "read-outputs", "read", "write"),
      "sentinel-mocks": fc.constantFrom("none", "read"),
      "run-tasks": fc.boolean(),
      "policy-overrides": fc.boolean(),
    });
    const orgToken = `org-token-${suffix}`;
    await db.insert(apiTokens).values({
      id: crypto.randomUUID(),
      orgId,
      token: createHash("sha256").update(orgToken).digest("hex"),
    });
    const asOrg = (path: string, method = "GET", body?: unknown) => request(path, method, body, orgToken);
    for (const target of ["project", "workspace"] as const) {
      const isProject = target === "project";
      const targetId = isProject ? projectId : workspaceId;
      const type = `team-${target}s`;
      const collection = `/api/v2/${type}`;
      const list = `${collection}?filter[${target}][id]=${targetId}&page[size]=1`;
      const create = async (id: string) => {
        const response = await asOrg(collection, "POST", {
          data: {
            type,
            attributes: { access: "write" },
            relationships: {
              team: { data: { type: "teams", id } },
              [target]: { data: { type: `${target}s`, id: targetId } },
            },
          },
        });
        expect(response.status).toBe(isProject ? 200 : 201);
        return (await response.json()).data;
      };
      const other = await create(otherId);
      const grant = await create(teamId);
      const path = `${collection}/${grant.id}`;
      const patch = async (attributes: Record<string, unknown>) => {
        const response = await asOrg(path, "PATCH", { data: { id: grant.id, type, attributes } });
        expect(response.status).toBe(200);
        return (await response.json()).data.attributes;
      };
      const first = await (await asOrg(list)).json();
      const second = await (await asOrg(`${list}&page[number]=2`)).json();
      expect(first.meta.pagination).toMatchObject({ "total-count": 2, "next-page": 2 });
      expect(second.meta.pagination["next-page"]).toBeNull();
      expect([first.data[0].id, second.data[0].id].sort()).toEqual([grant.id, other.id].sort());
      expect((await request(path, "GET", undefined, memberToken)).status).toBe(404);
      const membershipPath = `/api/v2/teams/${teamId}/relationships/organization-memberships`;
      const member = { data: [{ id: membershipId, type: "organization-memberships" }] };
      expect((await request(membershipPath, "POST", member)).status).toBe(204);
      const workspaceAsMember = () => request(`/api/v2/workspaces/${workspaceId}`, "GET", undefined, memberToken);
      const fixed = { runs: "apply", variables: "write", "state-versions": "write", "run-tasks": false };
      expect(isProject ? grant.attributes["workspace-access"] : grant.attributes).toMatchObject(fixed);
      const lock = isProject ? "locking" : "workspace-locking";
      await fc.assert(
        fc.asyncProperty(permissions, variables, async (access, variableSets) => {
          const project = { settings: "update", teams: "manage", "variable-sets": variableSets };
          const workspace = { ...access, [lock]: true };
          await patch({
            access: "custom",
            ...(isProject ? { "project-access": project, "workspace-access": workspace } : workspace),
          });
          const delta = { [lock]: false, "run-tasks": false };
          const updated = await patch({
            access: "custom",
            ...(isProject ? { "project-access": {}, "workspace-access": delta } : delta),
          });
          const expected = { ...workspace, ...delta };
          expect(isProject ? updated["workspace-access"] : updated).toMatchObject(expected);
          if (isProject) expect(updated["project-access"]).toEqual(project);
          else expect(updated.permissions).toMatchObject(expected);
          expect((await (await workspaceAsMember()).json()).data.attributes.permissions).toMatchObject({
            "can-lock": false,
            "can-manage-run-tasks": false,
            "can-queue-apply": access.runs === "apply",
            "can-update-variable": access.variables === "write",
            "can-write-state-versions": access["state-versions"] === "write",
          });
        }),
        { numRuns: 8, seed: 840, endOnFailure: true },
      );
      const filtered = await (await asOrg(`${list}&filter[team][id]=${teamId}`)).json();
      expect(filtered.meta.pagination["total-count"]).toBe(1);
      expect(filtered.data).toEqual([(await (await asOrg(path)).json()).data]);
      const reset = await patch({ access: "write" });
      expect(reset).toEqual(grant.attributes);
      expect((await asOrg(path, "DELETE")).status).toBe(204);
      expect((await asOrg(path)).status).toBe(404);
      expect((await workspaceAsMember()).status).toBe(404);
      expect((await request(membershipPath, "DELETE", member)).status).toBe(204);
      expect((await asOrg(`${collection}/${other.id}`, "DELETE")).status).toBe(204);
    }
    for (const id of [teamId, otherId]) expect((await request(`/api/v2/teams/${id}`, "DELETE")).status).toBe(204);
  });

  it("creates, lists, updates, and deletes teams", async () => {
    // 1. Create team
    const createRes = await request(`/api/v2/organizations/${orgName}/teams`, "POST", {
      data: {
        attributes: {
          name: "developers",
          description: "Engineering team",
          visibility: "organization",
          "allow-member-token-management": true,
        },
      },
    });
    expect(createRes.status).toBe(201);
    const createBody = await createRes.json();
    const teamId = createBody.data.id;
    expect(createBody.data.attributes.name).toBe("developers");
    expect(createBody.data.attributes["allow-member-token-management"]).toBe(true);
    for (const enabled of [false, true]) {
      const updated = await request(`/api/v2/teams/${teamId}`, "PATCH", {
        data: { attributes: { "allow-member-token-management": enabled } },
      });
      expect(updated.status).toBe(200);
      const refreshed = await request(`/api/v2/teams/${teamId}`);
      expect((await refreshed.json()).data.attributes["allow-member-token-management"]).toBe(enabled);
    }

    // 2. List teams
    const listRes = await request(`/api/v2/organizations/${orgName}/teams`);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.data.some((t: any) => t.id === teamId)).toBeTrue();

    // 3. Add team member
    const addMemberRes = await request(`/api/v2/teams/${teamId}/relationships/users`, "POST", {
      data: [{ id: memberUserId, type: "users" }],
    });
    expect(addMemberRes.status).toBe(204);

    // 4. Get team with included users
    const getRes = await request(`/api/v2/teams/${teamId}?include=users`);
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.data.attributes["users-count"]).toBe(1);
    expect(getBody.included?.[0]?.id).toBe(memberUserId);
    expect(
      (await request(`/api/v2/teams/${teamId}/relationships/users`, "POST", { data: [{ id: userId, type: "users" }] }))
        .status,
    ).toBe(204);
    const membershipPath = `/api/v2/teams/${teamId}/relationships/organization-memberships?page[size]=1`;
    const firstPage = await request(membershipPath);
    expect(firstPage.status).toBe(200);
    const first = await firstPage.json();
    const second = await (await request(`${membershipPath}&page[number]=2`)).json();
    expect(first.data).toHaveLength(1);
    expect(second.data).toHaveLength(1);
    expect(first.data[0].id).not.toBe(second.data[0].id);
    expect(first.meta.pagination["total-count"]).toBe(2);
    expect(second.links.next).toBeNull();
    expect((await request(membershipPath, "GET", undefined, "invalid-token")).status).toBe(404);
    try {
      for (const canRead of [false, true]) {
        await db
          .update(apiTokens)
          .set({
            scopes: JSON.stringify({
              version: 1,
              orgs: [orgId],
              permissions: { "teams:read": true, "members:read": canRead },
            }),
          })
          .where(eq(apiTokens.userId, userId));
        expect((await request(membershipPath)).status).toBe(canRead ? 200 : 404);
      }
    } finally {
      await db.update(apiTokens).set({ scopes: null }).where(eq(apiTokens.userId, userId));
    }

    const memberTeamDetail = await request(`/api/v2/teams/${teamId}`, "GET", undefined, memberToken);
    expect(memberTeamDetail.status).toBe(200);
    expect((await memberTeamDetail.json()).data.attributes.permissions["can-manage-tokens"]).toBe(true);

    const memberCreatedToken = await request(
      `/api/v2/teams/${teamId}/authentication-tokens`,
      "POST",
      { data: { attributes: { description: "Member-managed token" } } },
      memberToken,
    );
    expect(memberCreatedToken.status).toBe(201);
    const memberCreatedTokenId = (await memberCreatedToken.json()).data.id as string;
    expect(
      (
        (await (await request(`/api/v2/teams/${teamId}/authentication-tokens`, "GET", undefined, memberToken)).json())
          .data as { id: string }[]
      ).some((entry) => entry.id === memberCreatedTokenId),
    ).toBeTrue();
    expect(
      (
        await request(
          `/api/v2/teams/${teamId}/authentication-tokens/${memberCreatedTokenId}`,
          "DELETE",
          undefined,
          memberToken,
        )
      ).status,
    ).toBe(204);

    expect(
      (
        await request(`/api/v2/teams/${teamId}`, "PATCH", {
          data: { attributes: { "allow-member-token-management": false } },
        })
      ).status,
    ).toBe(200);
    expect((await request(`/api/v2/teams/${teamId}/authentication-tokens`, "GET", undefined, memberToken)).status).toBe(
      404,
    );
    expect(
      (
        await request(`/api/v2/teams/${teamId}`, "PATCH", {
          data: { attributes: { "allow-member-token-management": true } },
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await request(`/api/v2/teams/${teamId}`, "PATCH", {
          data: { attributes: { "organization-access": { "manage-teams": true } } },
        })
      ).status,
    ).toBe(200);
    expect(
      (await request(`/api/v2/teams/${teamId}`, "PATCH", { data: { attributes: { name: "developers" } } }, memberToken))
        .status,
    ).toBe(200);
    const policy = { data: { attributes: { name: "forbidden-policy", "allow-member-token-management": false } } };
    expect((await request(`/api/v2/teams/${teamId}`, "PATCH", policy, memberToken)).status).toBe(404);
    expect((await request(`/api/v2/organizations/${orgName}/teams`, "POST", policy, memberToken)).status).toBe(404);

    // 5. Create team authentication token
    const createTokenRes = await request(`/api/v2/teams/${teamId}/authentication-tokens`, "POST", {
      data: { attributes: { description: "CI/CD Token" } },
    });
    expect(createTokenRes.status).toBe(201);
    const createTokenBody = await createTokenRes.json();
    const teamTokenSecret = createTokenBody.data.attributes.token;
    expect(teamTokenSecret).toBeDefined();

    // 6. List team tokens
    const listTokensRes = await request(`/api/v2/teams/${teamId}/authentication-tokens`);
    expect(listTokensRes.status).toBe(200);
    const listTokensBody = await listTokensRes.json();
    expect(listTokensBody.data.length).toBe(1);

    // 7. Create team workspace access
    const twRes = await request("/api/v2/team-workspaces", "POST", {
      data: {
        attributes: { access: "write" },
        relationships: {
          team: { data: { id: teamId, type: "teams" } },
          workspace: { data: { id: workspaceId, type: "workspaces" } },
        },
      },
    });
    expect(twRes.status).toBe(201);
    const twBody = await twRes.json();
    const twId = twBody.data.id;

    // 8. Filter team-workspaces by workspace ID
    const filterTwRes = await request(`/api/v2/team-workspaces?filter[workspace][id]=${workspaceId}`);
    expect(filterTwRes.status).toBe(200);
    const filterTwBody = await filterTwRes.json();
    expect(filterTwBody.data.some((tw: any) => tw.id === twId)).toBeTrue();

    // No team privilege or credentials may survive deletion.
    const identity = () => request("/api/v2/account/details", "GET", undefined, teamTokenSecret);
    expect((await identity()).status).toBe(200);
    const deleteTwRes = await request(`/api/v2/team-workspaces/${twId}`, "DELETE");
    expect(deleteTwRes.status).toBe(204);

    const deleteTeamRes = await request(`/api/v2/teams/${teamId}`, "DELETE");
    expect(deleteTeamRes.status).toBe(204);
    expect((await request(`/api/v2/teams/${teamId}`)).status).toBe(404);
    expect((await request(membershipPath)).status).toBe(404);
    expect((await identity()).status).toBe(401);
  });
});
