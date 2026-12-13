import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq, inArray } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, organizationMemberships, organizations, teamMemberships, teams, users } from "../../src/db/schema";

/**
 * PATCH /api/v2/organization-memberships/:id — the activation path for
 * provisioned members and the owner promotion/demotion path. Before this
 * endpoint existed, an "invited" membership could never become active (no
 * accept flow, no update route), so invited users had a permanent dead-end.
 */
describe("organization membership PATCH", () => {
  const suffix = crypto.randomUUID();
  const orgId = `org-mempatch-${suffix}`;
  const orgName = `mempatch-${suffix}`;
  const ownerId = `usr-mempatch-owner-${suffix}`;
  const ownerToken = `token-mempatch-owner-${suffix}`;
  const ownerMemId = `orgmem-mempatch-owner-${suffix}`;
  const memberId = `usr-mempatch-member-${suffix}`;
  const memberToken = `token-mempatch-member-${suffix}`;
  const memberMemId = `orgmem-mempatch-member-${suffix}`;
  const managerId = `usr-mempatch-manager-${suffix}`;
  const managerToken = `token-mempatch-manager-${suffix}`;
  const managerMemId = `orgmem-mempatch-manager-${suffix}`;
  const managerTeamId = `team-mempatch-manager-${suffix}`;

  beforeEach(async () => {
    await db.insert(users).values([
      { id: ownerId, username: ownerId, passwordHash: "unused" },
      { id: memberId, username: memberId, passwordHash: "$disabled$unused", isProvisional: true },
      { id: managerId, username: managerId, passwordHash: "unused" },
    ]);
    await db.insert(organizations).values({ id: orgId, name: orgName });
    await db.insert(organizationMemberships).values([
      { id: ownerMemId, userId: ownerId, orgId, role: "owner" },
      // The exact shape the old invite form produced: existing user stuck invited.
      { id: memberMemId, userId: memberId, orgId, role: "member", status: "invited" },
      { id: managerMemId, userId: managerId, orgId, role: "member" },
    ]);
    await db.insert(teams).values({
      id: managerTeamId,
      orgId,
      name: `membership-managers-${suffix}`,
      organizationAccess: { "manage-membership": true },
    });
    await db
      .insert(teamMemberships)
      .values({ id: `teammem-mempatch-manager-${suffix}`, teamId: managerTeamId, userId: managerId });
    await db.insert(apiTokens).values([
      { id: `token-row-o-${suffix}`, token: hashAuthenticationToken(ownerToken), userId: ownerId },
      { id: `token-row-m-${suffix}`, token: hashAuthenticationToken(memberToken), userId: memberId },
      {
        id: `token-row-manager-${suffix}`,
        token: hashAuthenticationToken(managerToken),
        userId: managerId,
      },
    ]);
  });

  afterEach(async () => {
    await db
      .delete(apiTokens)
      .where(inArray(apiTokens.id, [`token-row-o-${suffix}`, `token-row-m-${suffix}`, `token-row-manager-${suffix}`]));
    await db.delete(users).where(inArray(users.id, [ownerId, memberId, managerId]));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  });

  const patch = (id: string, token: string, attributes: Record<string, string>) =>
    app.handle(
      new Request(`http://terrence.test/api/v2/organization-memberships/${id}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({ data: { type: "organization-memberships", attributes } }),
      }),
    );

  it("activates an invite, transfers ownership and protects the last active owner", async () => {
    const activated = await patch(memberMemId, ownerToken, { status: "active" });
    expect(activated.status).toBe(200);
    expect((await activated.json()).data.attributes.status).toBe("active");

    // An active member still cannot promote themselves.
    expect((await patch(memberMemId, memberToken, { role: "owner" })).status).toBe(404);
    expect((await patch(memberMemId, ownerToken, { role: "owner" })).status).toBe(200);
    expect((await patch(memberMemId, ownerToken, { role: "member" })).status).toBe(200);

    expect((await patch(memberMemId, ownerToken, { role: "owner" })).status).toBe(200);
    expect((await patch(ownerMemId, memberToken, { role: "member" })).status).toBe(200);

    // Regression: ab80696
    // Changing role, status, or both must leave an active owner.
    for (const attributes of [{ role: "member" }, { status: "invited" }, { role: "member", status: "invited" }]) {
      const denied = await patch(memberMemId, memberToken, attributes);
      expect(denied.status).toBe(422);
      expect((await denied.json()).errors[0].detail).toContain("last active owner");
      expect(
        await db.query.organizationMemberships.findFirst({ where: eq(organizationMemberships.id, memberMemId) }),
      ).toMatchObject({ role: "owner", status: "active" });
    }

    // Stepping down becomes possible once a second active owner exists.
    expect((await patch(ownerMemId, memberToken, { role: "owner" })).status).toBe(200);
    expect((await patch(memberMemId, memberToken, { role: "member" })).status).toBe(200);
  });

  it("rejects invalid status, invalid role and empty updates", async () => {
    for (const attributes of [{ status: "bogus" }, { role: "superadmin" }, {}]) {
      expect((await patch(memberMemId, ownerToken, attributes)).status).toBe(422);
    }
  });

  it("lets delegated managers update membership status but not ownership", async () => {
    expect((await patch(memberMemId, ownerToken, { status: "active" })).status).toBe(200);
    const statusUpdate = await patch(memberMemId, managerToken, { status: "invited" });
    expect(statusUpdate.status).toBe(200);
    expect((await statusUpdate.json()).data.attributes.status).toBe("invited");

    // Regression: 43b0367
    for (const [target, role] of [
      [managerMemId, "owner"],
      [memberMemId, "owner"],
      [ownerMemId, "member"],
    ] as const) {
      const where = eq(organizationMemberships.id, target);
      const before = await db.query.organizationMemberships.findFirst({ where });
      const denied = await patch(target, managerToken, { role });
      expect(denied.status).toBe(404);
      expect(await db.query.organizationMemberships.findFirst({ where })).toEqual(before);
    }
  });
});
