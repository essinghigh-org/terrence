import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import * as fc from "fast-check";
import { app } from "../../src/app";
import { db, isPostgres } from "../../src/db";
import {
  apiTokens,
  organizationMemberships,
  organizations,
  samlSettings,
  scimGroupMemberships,
  scimGroups,
  scimSettings,
  scimTokens,
  scimUserIdentities,
  teamMemberships,
  teamScimGroupMappings,
  teams,
  users,
} from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { lockScimSiteRoleReconciliation, reconcileScimSiteAdmins } from "../../src/routes/scim-admin";

const DAY_MS = 86_400_000;
const postgresTest = isPostgres ? test : test.skip;
const suffix = crypto.randomUUID();
const adminId = `usr-scim-admin-${suffix}`;
const ownerId = `usr-scim-owner-${suffix}`;
const groupUserId = `usr-scim-member-${suffix}`;
const replacedUserId = `usr-scim-replaced-${suffix}`;
const orgId = `org-scim-${suffix}`;
const teamId = `team-scim-${suffix}`;
const ownersTeamId = `team-scim-owners-${suffix}`;
const engineeringGroupId = `scim-group-engineering-${suffix}`;
const adminGroupId = `scim-group-admin-${suffix}`;
const auditorGroupId = `scim-group-auditor-${suffix}`;
const teamTokenId = `api-scim-team-${suffix}`;
const adminToken = `scim-admin-token-${suffix}`;
const ownerToken = `scim-owner-token-${suffix}`;

function request(method: string, path: string, token?: string, body?: unknown): Promise<Response> {
  return app.handle(
    new Request(`http://terrence.test${path}`, {
      method,
      headers: {
        ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

beforeAll(async () => {
  await db.delete(scimSettings).where(eq(scimSettings.id, "scim"));
  await db.delete(samlSettings).where(eq(samlSettings.id, "saml"));
  await db.insert(users).values([
    { id: adminId, username: adminId, passwordHash: "unused", isSiteAdmin: true },
    { id: ownerId, username: ownerId, passwordHash: "unused" },
    {
      id: groupUserId,
      username: groupUserId,
      email: `scim-before-${suffix}@example.com`,
      emailVerifiedAt: Date.now(),
      passwordHash: "unused",
    },
    { id: replacedUserId, username: replacedUserId, passwordHash: "unused" },
  ]);
  await db.insert(organizations).values({ id: orgId, name: `scim-${suffix}` });
  await db.insert(organizationMemberships).values({
    id: `orgmem-scim-owner-${suffix}`,
    userId: ownerId,
    orgId,
    role: "owner",
    status: "active",
  });
  await db.insert(apiTokens).values([
    {
      id: `api-scim-admin-${suffix}`,
      token: createHash("sha256").update(adminToken).digest("hex"),
      userId: adminId,
    },
    {
      id: `api-scim-owner-${suffix}`,
      token: createHash("sha256").update(ownerToken).digest("hex"),
      userId: ownerId,
    },
  ]);
  await db.insert(teams).values([
    { id: teamId, orgId, name: `engineering-${suffix}`, ssoTeamId: "saml-engineering" },
    { id: ownersTeamId, orgId, name: "owners" },
  ]);
  await db.insert(apiTokens).values({
    id: teamTokenId,
    token: createHash("sha256").update(`scim-team-token-${suffix}`).digest("hex"),
    teamId,
    orgId,
  });
  await db.insert(teamMemberships).values({
    id: `tm-scim-replaced-${suffix}`,
    teamId,
    userId: replacedUserId,
  });
  await db.insert(scimGroups).values([
    { id: engineeringGroupId, name: `Engineering ${suffix}` },
    { id: adminGroupId, name: `Terrence Admins ${suffix}` },
    { id: auditorGroupId, name: `Terrence Auditors ${suffix}` },
  ]);
  await db.insert(scimUserIdentities).values({
    id: `scim-user-${suffix}`,
    userId: groupUserId,
    username: groupUserId,
  });
  await db.insert(scimGroupMemberships).values({
    id: `scim-group-member-${suffix}`,
    groupId: engineeringGroupId,
    scimUserId: `scim-user-${suffix}`,
  });
  await db.insert(samlSettings).values({
    id: "saml",
    enabled: false,
    idpCert: "-----BEGIN CERTIFICATE-----\nSCIM\n-----END CERTIFICATE-----",
    ssoEndpointUrl: "https://idp.example.test/sso",
  });
});

afterAll(async () => {
  await db.delete(teamScimGroupMappings).where(inArray(teamScimGroupMappings.teamId, [teamId, ownersTeamId]));
  await db
    .delete(scimGroupMemberships)
    .where(inArray(scimGroupMemberships.groupId, [engineeringGroupId, adminGroupId, auditorGroupId]));
  await db.delete(scimUserIdentities).where(eq(scimUserIdentities.userId, groupUserId));
  await db.delete(scimGroups).where(inArray(scimGroups.id, [engineeringGroupId, adminGroupId, auditorGroupId]));
  await db.delete(scimTokens);
  await db.delete(scimSettings).where(eq(scimSettings.id, "scim"));
  await db.delete(samlSettings).where(eq(samlSettings.id, "saml"));
  await db.delete(teamMemberships).where(inArray(teamMemberships.teamId, [teamId, ownersTeamId]));
  await db.delete(teams).where(inArray(teams.id, [teamId, ownersTeamId]));
  await db.delete(organizationMemberships).where(eq(organizationMemberships.orgId, orgId));
  await db.delete(apiTokens).where(inArray(apiTokens.userId, [adminId, ownerId]));
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(inArray(users.id, [adminId, ownerId, groupUserId, replacedUserId]));
});

test("implements the documented admin SCIM lifecycle and linked-team restrictions", async () => {
  expect((await request("GET", "/api/v2/admin/scim-groups")).status).toBe(401);
  expect((await request("GET", "/api/v2/admin/scim-settings", ownerToken)).status).toBe(404);

  const initial = await request("GET", "/api/v2/admin/scim-settings", adminToken);
  expect(initial.status).toBe(200);
  expect((await initial.json()).data.attributes).toEqual({
    enabled: false,
    paused: false,
    "site-admin-group-scim-id": null,
    "site-admin-group-display-name": null,
    "site-auditor-group-scim-id": null,
    "site-auditor-group-display-name": null,
  });

  const settingsPayload = {
    data: {
      type: "scim-settings",
      attributes: {
        enabled: true,
        paused: false,
        "site-admin-group-scim-id": adminGroupId,
        "site-auditor-group-scim-id": "",
      },
    },
  };
  expect((await request("PATCH", "/api/v2/admin/scim-settings", adminToken, settingsPayload)).status).toBe(422);
  await db.update(samlSettings).set({ enabled: true }).where(eq(samlSettings.id, "saml"));
  const enabled = await request("PATCH", "/api/v2/admin/scim-settings", adminToken, settingsPayload);
  expect(enabled.status).toBe(200);
  expect((await enabled.json()).data.attributes).toMatchObject({
    enabled: true,
    "site-admin-group-scim-id": adminGroupId,
    "site-admin-group-display-name": `Terrence Admins ${suffix}`,
  });
  await db.insert(scimGroupMemberships).values({
    id: `scim-admin-member-${suffix}`,
    groupId: adminGroupId,
    scimUserId: `scim-user-${suffix}`,
  });
  expect(
    (
      await request("PATCH", "/api/v2/admin/scim-settings", adminToken, {
        data: { type: "scim-settings", attributes: { paused: false } },
      })
    ).status,
  ).toBe(200);
  const grantedScimAdmin = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
  expect(grantedScimAdmin?.isSiteAdmin).toBeTrue();
  expect(grantedScimAdmin?.scimSiteAdmin).toBeTrue();

  // A SAML grant must remain independent when SCIM is removed, and SCIM must
  // be able to add its own provenance to an already SAML-administered user.
  await db.update(users).set({ ssoSiteAdmin: true }).where(eq(users.id, groupUserId));
  expect(
    (
      await request("PATCH", "/api/v2/admin/scim-settings", adminToken, {
        data: { type: "scim-settings", attributes: { "site-admin-group-scim-id": "" } },
      })
    ).status,
  ).toBe(200);
  let mixedAdmin = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
  expect(mixedAdmin?.isSiteAdmin).toBeTrue();
  expect(mixedAdmin?.ssoSiteAdmin).toBeTrue();
  expect(mixedAdmin?.scimSiteAdmin).toBeFalse();

  expect(
    (
      await request("PATCH", "/api/v2/admin/scim-settings", adminToken, {
        data: { type: "scim-settings", attributes: { "site-admin-group-scim-id": adminGroupId } },
      })
    ).status,
  ).toBe(200);
  mixedAdmin = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
  expect(mixedAdmin?.isSiteAdmin).toBeTrue();
  expect(mixedAdmin?.ssoSiteAdmin).toBeTrue();
  expect(mixedAdmin?.scimSiteAdmin).toBeTrue();

  // Restore the fixture to SCIM-only provenance for the remaining lifecycle
  // checks below.
  await db.update(users).set({ ssoSiteAdmin: false }).where(eq(users.id, groupUserId));

  await db.insert(scimGroupMemberships).values({
    id: `scim-auditor-member-${suffix}`,
    groupId: auditorGroupId,
    scimUserId: `scim-user-${suffix}`,
  });
  // Regression: 61143aa
  // Changing the auditor group must leave the admin link intact.
  for (const linked of [true, false, true]) {
    const auditor = await request("PATCH", "/api/v2/admin/scim-settings", adminToken, {
      data: { type: "scim-settings", attributes: { "site-auditor-group-scim-id": linked ? auditorGroupId : "" } },
    });
    expect(auditor.status).toBe(200);
    expect((await auditor.json()).data.attributes).toMatchObject({
      "site-admin-group-scim-id": adminGroupId,
      "site-auditor-group-scim-id": linked ? auditorGroupId : null,
      "site-auditor-group-display-name": linked ? `Terrence Auditors ${suffix}` : null,
    });
    const user = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
    expect(user).toMatchObject({ isSiteAuditor: linked, scimSiteAuditor: linked, scimSiteAdmin: true });
  }
  expect(
    (await request("POST", `/api/v2/admin/users/${groupUserId}/actions/revoke_site_auditor`, adminToken)).status,
  ).toBe(409);

  const clearedAuditor = await request("PATCH", "/api/v2/admin/scim-settings", adminToken, {
    data: {
      type: "scim-settings",
      attributes: { "site-auditor-group-scim-id": "" },
    },
  });
  expect(clearedAuditor.status).toBe(200);
  expect((await clearedAuditor.json()).data.attributes["site-auditor-group-scim-id"]).toBeNull();
  const revokedScimAuditor = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
  expect(revokedScimAuditor?.isSiteAuditor).toBeFalse();
  expect(revokedScimAuditor?.scimSiteAuditor).toBeFalse();

  expect(
    (await request("POST", `/api/v2/admin/users/${groupUserId}/actions/grant_site_auditor`, adminToken)).status,
  ).toBe(200);
  expect(
    (
      await request("PATCH", "/api/v2/admin/scim-settings", adminToken, {
        data: { type: "scim-settings", attributes: { "site-auditor-group-scim-id": auditorGroupId } },
      })
    ).status,
  ).toBe(200);
  const manualAuditorWhileMapped = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
  expect(manualAuditorWhileMapped?.isSiteAuditor).toBeTrue();
  expect(manualAuditorWhileMapped?.scimSiteAuditor).toBeFalse();
  expect(
    (
      await request("PATCH", "/api/v2/admin/scim-settings", adminToken, {
        data: { type: "scim-settings", attributes: { "site-auditor-group-scim-id": "" } },
      })
    ).status,
  ).toBe(200);
  const manualAuditorAfterUnlink = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
  expect(manualAuditorAfterUnlink?.isSiteAuditor).toBeTrue();
  expect(manualAuditorAfterUnlink?.scimSiteAuditor).toBeFalse();
  expect(
    (await request("POST", `/api/v2/admin/users/${groupUserId}/actions/revoke_site_auditor`, adminToken)).status,
  ).toBe(200);

  const clearedAdmin = await request("PATCH", "/api/v2/admin/scim-settings", adminToken, {
    data: { type: "scim-settings", attributes: { "site-admin-group-scim-id": "" } },
  });
  expect(clearedAdmin.status).toBe(200);
  expect((await clearedAdmin.json()).data.attributes["site-admin-group-scim-id"]).toBeNull();
  await db.update(users).set({ isSiteAdmin: true }).where(eq(users.id, groupUserId));
  const restoredManualAdmin = await request("PATCH", "/api/v2/admin/scim-settings", adminToken, {
    data: { type: "scim-settings", attributes: { "site-admin-group-scim-id": adminGroupId } },
  });
  expect(restoredManualAdmin.status).toBe(200);
  let manualAdmin = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
  expect(manualAdmin?.isSiteAdmin).toBeTrue();
  expect(manualAdmin?.scimSiteAdmin).toBeFalse();

  expect(
    (
      await request("PATCH", "/api/v2/admin/scim-settings", adminToken, {
        data: { type: "scim-settings", attributes: { "site-admin-group-scim-id": "" } },
      })
    ).status,
  ).toBe(200);
  manualAdmin = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
  expect(manualAdmin?.isSiteAdmin).toBeTrue();
  expect(manualAdmin?.scimSiteAdmin).toBeFalse();

  await db.update(users).set({ isSiteAdmin: false }).where(eq(users.id, groupUserId));
  const restoredAdmin = await request("PATCH", "/api/v2/admin/scim-settings", adminToken, {
    data: { type: "scim-settings", attributes: { "site-admin-group-scim-id": adminGroupId } },
  });
  expect(restoredAdmin.status).toBe(200);
  const restoredScimAdmin = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
  expect(restoredScimAdmin?.isSiteAdmin).toBeTrue();
  expect(restoredScimAdmin?.scimSiteAdmin).toBeTrue();
  expect(
    (
      await request("PATCH", "/api/v2/admin/scim-settings", adminToken, {
        data: { type: "scim-settings", attributes: { enabled: false } },
      })
    ).status,
  ).toBe(422);

  const listedGroups = await request(
    "GET",
    `/api/v2/admin/scim-groups?q=engineering&page%5Bnumber%5D=1&page%5Bsize%5D=1`,
    adminToken,
  );
  expect(listedGroups.status).toBe(200);
  const listedGroupsBody = await listedGroups.json();
  expect(listedGroupsBody.data).toEqual([
    {
      id: engineeringGroupId,
      type: "scim-groups",
      attributes: { name: `Engineering ${suffix}` },
    },
  ]);
  expect(listedGroupsBody.meta.pagination).toMatchObject({
    "current-page": 1,
    "page-size": 1,
    "total-count": 1,
  });

  const tokenPayload = (description: string) => ({
    data: {
      type: "authentication-tokens",
      attributes: {
        description,
        "expired-at": new Date(Date.now() + 30 * DAY_MS).toISOString(),
      },
    },
  });
  const firstTokenResponse = await request("POST", "/api/v2/admin/scim-tokens", adminToken, tokenPayload("Okta"));
  const secondTokenResponse = await request("POST", "/api/v2/admin/scim-tokens", adminToken, tokenPayload("Entra"));
  expect(firstTokenResponse.status).toBe(201);
  expect(secondTokenResponse.status).toBe(201);
  const firstToken = (await firstTokenResponse.json()).data;
  const secondToken = (await secondTokenResponse.json()).data;
  expect(firstToken.attributes.token).toMatch(/^scim-[A-Za-z0-9_-]{43}$/);
  const storedToken = await db.query.scimTokens.findFirst({ where: eq(scimTokens.id, firstToken.id) });
  expect(storedToken?.tokenHash).toBe(hashAuthenticationToken(firstToken.attributes.token));
  const shownToken = await request("GET", `/api/v2/admin/scim-tokens/${firstToken.id}`, adminToken);
  expect((await shownToken.json()).data.attributes.token).toBeNull();
  const listedTokens = await request("GET", "/api/v2/admin/scim-tokens", adminToken);
  expect((await listedTokens.json()).data).toHaveLength(2);
  expect((await request("DELETE", `/api/v2/admin/scim-tokens/${firstToken.id}`, adminToken)).status).toBe(204);
  expect(
    (
      await request("POST", "/api/v2/admin/scim-tokens", adminToken, {
        data: {
          type: "authentication-tokens",
          attributes: { "expired-at": new Date(Date.now() + 10 * DAY_MS).toISOString() },
        },
      })
    ).status,
  ).toBe(400);

  const mappingPayload = (groupId: string) => ({
    data: {
      type: "scim-group-mapping",
      attributes: { "scim-group-id": groupId },
    },
  });
  const updatedSsoId = await request("PATCH", `/api/v2/teams/${teamId}`, ownerToken, {
    data: { type: "teams", attributes: { "sso-team-id": "saml-engineering-updated" } },
  });
  expect(updatedSsoId.status).toBe(200);
  expect((await updatedSsoId.json()).data.attributes["sso-team-id"]).toBe("saml-engineering-updated");
  expect(
    (
      await request(
        "POST",
        `/api/v2/admin/teams/${teamId}/scim-group-mapping`,
        adminToken,
        mappingPayload(adminGroupId),
      )
    ).status,
  ).toBe(422);
  expect(
    (
      await request(
        "POST",
        `/api/v2/admin/teams/${ownersTeamId}/scim-group-mapping`,
        adminToken,
        mappingPayload(engineeringGroupId),
      )
    ).status,
  ).toBe(422);
  expect(
    (
      await request(
        "POST",
        `/api/v2/admin/teams/${teamId}/scim-group-mapping`,
        adminToken,
        mappingPayload(engineeringGroupId),
      )
    ).status,
  ).toBe(204);

  const syncedMembers = await db.query.teamMemberships.findMany({ where: eq(teamMemberships.teamId, teamId) });
  expect(syncedMembers.map((membership) => membership.userId).sort()).toEqual([groupUserId, replacedUserId].sort());
  expect(
    await db.query.organizationMemberships.findFirst({
      where: and(eq(organizationMemberships.orgId, orgId), eq(organizationMemberships.userId, groupUserId)),
    }),
  ).toBeDefined();

  // Regression: 767876f
  // Legacy rows lack provenance. Only rows created at or after the mapping
  // were directory-managed. Older manual grants must survive a group removal.
  const mapping = await db.query.teamScimGroupMappings.findFirst({ where: eq(teamScimGroupMappings.teamId, teamId) });
  if (!mapping) throw new Error("missing SCIM team mapping");
  const linked = and(eq(teamMemberships.teamId, teamId), eq(teamMemberships.userId, groupUserId));
  const patch = async (operation: unknown) => {
    const response = await request("PATCH", `/scim/v2/Groups/${engineeringGroupId}`, secondToken.attributes.token, {
      Operations: [operation],
    });
    expect(response.status).toBe(200);
  };
  const memberValue = [{ value: `scim-user-${suffix}` }];
  await patch({ op: "add", path: "members", value: memberValue });
  const unchanged = await db.query.teamMemberships.findMany({ where: eq(teamMemberships.teamId, teamId) });
  expect(unchanged).toHaveLength(syncedMembers.length);
  expect(unchanged).toEqual(expect.arrayContaining(syncedMembers));
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: -60_000, max: 60_000 }),
      fc.boolean(),
      fc.boolean(),
      async (offset, byFilter, saml) => {
        await db
          .update(teamMemberships)
          .set({ ssoSource: saml ? "saml" : null, createdAt: mapping.updatedAt + offset })
          .where(linked);
        const value = memberValue;
        await patch(
          byFilter
            ? { op: "remove", path: `members[value eq "scim-user-${suffix}"]` }
            : { op: "remove", path: "members", value },
        );
        const remaining = await db.query.teamMemberships.findMany({ where: eq(teamMemberships.teamId, teamId) });
        expect(remaining.map((member) => member.userId).sort()).toEqual(
          saml || offset < 0 ? [groupUserId, replacedUserId].sort() : [replacedUserId],
        );
        if (saml || offset < 0) await db.delete(teamMemberships).where(linked);
        await patch({ op: "add", path: "members", value });
        expect(await db.query.teamMemberships.findFirst({ where: linked })).toMatchObject({ ssoSource: "scim" });
      },
    ),
    {
      seed: 964,
      numRuns: 8,
      examples: [
        [0, true, false],
        [-1, false, false],
        [1, false, false],
        [1, false, true],
      ],
    },
  );

  let shownTeam = await request("GET", `/api/v2/teams/${teamId}`, ownerToken);
  expect((await shownTeam.json()).data.attributes).toMatchObject({
    "sso-team-id": "saml-engineering-updated",
    "scim-linked": true,
    "scim-group-name": `Engineering ${suffix}`,
    "scim-sync-paused": false,
  });
  // Regression: 3134834
  // Keep the mapping intact while toggling enforcement. The settings DELETE
  // endpoint also removes all mappings, which would hide a stale-link bug.
  const teamFields = () =>
    db.query.teams.findFirst({ where: eq(teams.id, teamId), columns: { name: true, description: true } });
  const original = await teamFields();
  if (!original) throw new Error("missing mapped team");
  try {
    for (const enforced of [true, false]) {
      await db.update(scimSettings).set({ enabled: enforced }).where(eq(scimSettings.id, "scim"));
      for (const rename of [false, true]) {
        const before = await teamFields();
        const name = rename ? `renamed-${suffix}` : original.name;
        const description = `SCIM ${enforced}, rename ${rename}`;
        const response = await request("PATCH", `/api/v2/teams/${teamId}`, ownerToken, {
          data: { type: "teams", attributes: { name, description } },
        });
        const blocked = enforced && rename;
        expect(response.status).toBe(blocked ? 422 : 200);
        expect(await teamFields()).toEqual(blocked ? before : { name, description });
        expect(
          await db.query.teamScimGroupMappings.findFirst({ where: eq(teamScimGroupMappings.teamId, teamId) }),
        ).toEqual(mapping);
      }
    }
  } finally {
    await db.update(scimSettings).set({ enabled: true }).where(eq(scimSettings.id, "scim"));
    await db.update(teams).set(original).where(eq(teams.id, teamId));
  }
  const ignoredSsoChange = await request("PATCH", `/api/v2/teams/${teamId}`, ownerToken, {
    data: { type: "teams", attributes: { "sso-team-id": "ignored", visibility: "secret" } },
  });
  expect(ignoredSsoChange.status).toBe(200);
  expect((await ignoredSsoChange.json()).data.attributes).toMatchObject({
    "sso-team-id": "saml-engineering-updated",
    visibility: "secret",
  });
  expect(
    (
      await request("POST", `/api/v2/teams/${teamId}/relationships/users`, ownerToken, {
        data: [{ id: replacedUserId, type: "users" }],
      })
    ).status,
  ).toBe(403);
  expect((await request("DELETE", `/api/v2/teams/${teamId}`, ownerToken)).status).toBe(404);

  const pausePayload = {
    data: { type: "scim-group-mapping", attributes: { "scim-sync-paused": true } },
  };
  expect(
    (await request("PATCH", `/api/v2/admin/teams/${teamId}/scim-group-mapping`, adminToken, pausePayload)).status,
  ).toBe(204);
  shownTeam = await request("GET", `/api/v2/teams/${teamId}`, ownerToken);
  expect((await shownTeam.json()).data.attributes["scim-sync-paused"]).toBeTrue();
  await db.delete(scimGroupMemberships).where(eq(scimGroupMemberships.groupId, engineeringGroupId));
  expect(
    await db.query.teamMemberships.findFirst({
      where: and(eq(teamMemberships.teamId, teamId), eq(teamMemberships.userId, groupUserId)),
    }),
  ).toBeDefined();
  expect(
    (
      await request("PATCH", `/api/v2/admin/teams/${teamId}/scim-group-mapping`, adminToken, {
        data: { type: "scim-group-mapping", attributes: { "scim-sync-paused": false } },
      })
    ).status,
  ).toBe(204);
  expect(
    await db.query.teamMemberships.findFirst({
      where: and(eq(teamMemberships.teamId, teamId), eq(teamMemberships.userId, replacedUserId)),
    }),
  ).toBeDefined();
  await db.insert(scimGroupMemberships).values({
    id: `scim-group-member-${suffix}`,
    groupId: engineeringGroupId,
    scimUserId: `scim-user-${suffix}`,
  });
  // Regression: 55298ae
  // A destroy may delete the team before the mapping, or replay either request.
  for (const id of [teamId, `team-removed-${suffix}`]) {
    const path = `/api/v2/admin/teams/${id}/scim-group-mapping`;
    expect((await request("DELETE", path, ownerToken)).status).toBe(404);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await request("DELETE", path, adminToken)).status).toBe(204);
      expect(
        await db.query.teamScimGroupMappings.findFirst({ where: eq(teamScimGroupMappings.teamId, id) }),
      ).toBeUndefined();
    }
  }
  expect(
    (
      await request("POST", `/api/v2/teams/${teamId}/relationships/users`, ownerToken, {
        data: [{ id: replacedUserId, type: "users" }],
      })
    ).status,
  ).toBe(204);

  expect(
    (
      await request(
        "POST",
        `/api/v2/admin/teams/${teamId}/scim-group-mapping`,
        adminToken,
        mappingPayload(engineeringGroupId),
      )
    ).status,
  ).toBe(204);
  const scimUserUpdate = await request("PUT", `/scim/v2/Users/scim-user-${suffix}`, secondToken.attributes.token, {
    userName: groupUserId,
    emails: [{ value: `scim-after-${suffix}@example.com`, primary: true }],
  });
  expect(scimUserUpdate.status).toBe(200);
  const changedScimUser = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
  expect(changedScimUser?.email).toBe(`scim-after-${suffix}@example.com`);
  expect(changedScimUser?.emailVerifiedAt).toBeNull();

  expect(
    (
      await request("PATCH", "/api/v2/admin/scim-settings", adminToken, {
        data: { type: "scim-settings", attributes: { "site-auditor-group-scim-id": auditorGroupId } },
      })
    ).status,
  ).toBe(200);
  const auditorBeforeGroupDelete = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
  expect(auditorBeforeGroupDelete?.isSiteAuditor).toBeTrue();
  expect(auditorBeforeGroupDelete?.scimSiteAuditor).toBeTrue();
  expect((await request("DELETE", `/scim/v2/Groups/${auditorGroupId}`, secondToken.attributes.token)).status).toBe(204);
  const settingsAfterAuditorGroupDelete = await request("GET", "/api/v2/admin/scim-settings", adminToken);
  expect((await settingsAfterAuditorGroupDelete.json()).data.attributes).toMatchObject({
    "site-auditor-group-scim-id": null,
    "site-auditor-group-display-name": null,
  });
  const auditorAfterGroupDelete = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
  expect(auditorAfterGroupDelete?.isSiteAuditor).toBeFalse();
  expect(auditorAfterGroupDelete?.scimSiteAuditor).toBeFalse();

  const disabled = await request("DELETE", "/api/v2/admin/scim-settings", adminToken);
  expect(disabled.status).toBe(200);
  expect((await disabled.json()).data.attributes).toEqual({
    enabled: false,
    paused: false,
    "site-admin-group-scim-id": null,
    "site-admin-group-display-name": null,
    "site-auditor-group-scim-id": null,
    "site-auditor-group-display-name": null,
  });
  expect(await db.query.scimGroups.findFirst({ where: eq(scimGroups.id, engineeringGroupId) })).toBeUndefined();
  expect(await db.query.scimTokens.findFirst({ where: eq(scimTokens.id, secondToken.id) })).toBeUndefined();
  expect(
    await db.query.teamScimGroupMappings.findFirst({
      where: eq(teamScimGroupMappings.teamId, teamId),
    }),
  ).toBeUndefined();
  expect(await db.query.teams.findFirst({ where: eq(teams.id, teamId) })).toBeDefined();
  expect(await db.query.users.findFirst({ where: eq(users.id, groupUserId) })).toBeDefined();
  const revokedScimAdmin = await db.query.users.findFirst({ where: eq(users.id, groupUserId) });
  expect(revokedScimAdmin?.isSiteAdmin).toBeFalse();
  expect(revokedScimAdmin?.scimSiteAdmin).toBeFalse();
  expect(await db.query.apiTokens.findFirst({ where: eq(apiTokens.id, teamTokenId) })).toBeDefined();
});

async function expectReconciliationToBlock(contender: typeof reconcileScimSiteAdmins): Promise<void> {
  let releaseFirst!: () => void;
  const holdFirst = new Promise<void>((resolve): void => {
    releaseFirst = resolve;
  });
  let markFirstReady!: () => void;
  const firstReady = new Promise<void>((resolve): void => {
    markFirstReady = resolve;
  });

  const first = db.transaction(async (tx): Promise<void> => {
    await reconcileScimSiteAdmins(tx);
    markFirstReady();
    await holdFirst;
  });
  await firstReady;

  let markSecondStarted!: () => void;
  const secondStarted = new Promise<void>((resolve): void => {
    markSecondStarted = resolve;
  });
  let secondFinished = false;
  const second = db.transaction(async (tx): Promise<void> => {
    markSecondStarted();
    await contender(tx);
    secondFinished = true;
  });
  await secondStarted;

  try {
    await Bun.sleep(100);
    expect(secondFinished).toBeFalse();
  } finally {
    releaseFirst();
  }

  await Promise.all([first, second]);
  expect(secondFinished).toBeTrue();
}

// Regression: 0b114b8
postgresTest("serializes site-role reconciliation and mutation locks across PostgreSQL transactions", async () => {
  await expectReconciliationToBlock(reconcileScimSiteAdmins);
  await expectReconciliationToBlock(lockScimSiteRoleReconciliation);
});
