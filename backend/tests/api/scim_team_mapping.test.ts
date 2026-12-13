import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { users, apiTokens, organizations, teams, scimSettings, scimGroups } from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";

test("an administrator can map a SCIM group to a team, read it back and remove it", async () => {
  const suffix = crypto.randomUUID();
  const userId = `usr-${suffix}`;
  const token = `test-token-${suffix}`;
  const orgId = `org-${suffix}`;
  const teamId = `team-${suffix}`;
  const groupId = `scimgroup-${suffix}`;
  const groupName = `Identity-Devs-${suffix}`;
  const request = (method: string, data?: unknown) =>
    app.handle(
      new Request(`http://localhost/api/v2/admin/teams/${teamId}/scim-group-mapping`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/vnd.api+json" },
        body: data === undefined ? null : JSON.stringify({ data }),
      }),
    );

  const where = eq(scimSettings.id, "scim");
  const prior = await db.query.scimSettings.findFirst({ where });
  try {
    await db
      .insert(users)
      .values({ id: userId, username: `admin_${suffix}`, passwordHash: "unused", isSiteAdmin: true });
    await db.insert(apiTokens).values({ id: `tok-${suffix}`, token: hashAuthenticationToken(token), userId });
    await db.insert(organizations).values({ id: orgId, name: orgId });
    await db.insert(teams).values({ id: teamId, orgId, name: "devs" });
    await db
      .insert(scimSettings)
      .values({ id: "scim", enabled: true, paused: false })
      .onConflictDoUpdate({ target: scimSettings.id, set: { enabled: true, paused: false } });
    await db.insert(scimGroups).values({ id: groupId, name: groupName });

    const created = await request("POST", {
      type: "scim-group-mapping",
      attributes: { "scim-group-id": groupId },
    });
    expect(created.status).toBe(204);
    const read = await request("GET");
    expect(read.status).toBe(200);
    expect((await read.json()).data).toMatchObject({
      id: teamId,
      type: "scim-group-mapping",
      attributes: { "scim-group-id": groupId, "scim-group-name": groupName },
    });
    expect((await request("DELETE")).status).toBe(204);
    expect((await request("GET")).status).toBe(404);
  } finally {
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(scimGroups).where(eq(scimGroups.id, groupId));
    await db.delete(users).where(eq(users.id, userId));
    if (prior) await db.update(scimSettings).set({ enabled: prior.enabled, paused: prior.paused }).where(where);
    else await db.delete(scimSettings).where(where);
  }
});
