import { expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, refreshSessions, user2FA, users } from "../../src/db/schema";
import { hashPassword, passwordMatches } from "../../src/lib/password-hashing";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { consumeMfaChallenge } from "../../src/lib/mfa-challenge";
import { generateTotpSecret } from "../../src/lib/totp";

const suffix = crypto.randomUUID();
const adminId = `reset-admin-${suffix}`;
const memberId = `reset-member-${suffix}`;
const ssoId = `reset-sso-${suffix}`;
const deletedId = `reset-deleted-${suffix}`;
const adminToken = `reset-admin-token-${suffix}`;
const oldPassword = "Old-Lab-Password-832!";
const newPassword = "Temporary-Lab-Password-946!";
const memberLogin = () =>
  app.handle(
    new Request("http://terrence.test/api/v2/users/login", {
      method: "POST",
      headers: { "Content-Type": "application/vnd.api+json" },
      body: JSON.stringify({
        data: { attributes: { username: memberId, password: oldPassword, "browser-session": true } },
      }),
    }),
  );
const request = (
  id: string,
  token = adminToken,
  attributes: unknown = { password: newPassword, "password-confirmation": newPassword },
) =>
  app.handle(
    new Request(`http://terrence.test/api/v2/admin/users/${id}/actions/reset_password`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/vnd.api+json" },
      body: JSON.stringify({ data: { type: "users", attributes } }),
    }),
  );

test("only an administrator can reset a local member and revoke existing access while preserving MFA", async () => {
  const passwordHash = await hashPassword(oldPassword);
  await db.insert(users).values([
    { id: adminId, username: adminId, passwordHash, isSiteAdmin: true },
    { id: memberId, username: memberId, passwordHash },
    { id: ssoId, username: ssoId, passwordHash: "$disabled$sso", ssoProvider: "oidc", ssoSubject: suffix },
    { id: deletedId, username: deletedId, passwordHash, deletedAt: Date.now() },
  ]);
  try {
    await db
      .insert(apiTokens)
      .values({ id: `reset-at-${suffix}`, userId: adminId, token: hashAuthenticationToken(adminToken) });
    const signedIn = await memberLogin();
    expect(signedIn.status).toBe(200);
    const memberToken = (await signedIn.json()).data.attributes.token as string;
    expect(memberToken).toBeTruthy();
    const cookie = signedIn.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    expect(cookie).toStartWith("terrence_refresh=");
    await db.insert(user2FA).values({ userId: memberId, secret: generateTotpSecret(), enabled: true });

    expect((await request(adminId, memberToken)).status).toBe(404);
    expect((await request(memberId, "unknown-token")).status).toBe(404);
    expect((await request(adminId)).status).toBe(422);
    expect((await request(ssoId)).status).toBe(422);
    expect((await request(deletedId)).status).toBe(404);
    expect((await request("missing-user")).status).toBe(404);

    // Invalid requests leave the original password and session intact.
    expect((await request(memberId, adminToken, { password: "short", "password-confirmation": "short" })).status).toBe(
      422,
    );
    expect(
      (await request(memberId, adminToken, { password: newPassword, "password-confirmation": "different" })).status,
    ).toBe(422);
    expect((await request(memberId, adminToken, null)).status).toBe(422);
    const unchanged = await db.query.users.findFirst({ where: eq(users.id, memberId) });
    expect(await passwordMatches(oldPassword, unchanged?.passwordHash)).toBe(true);
    expect(await db.query.apiTokens.findMany({ where: eq(apiTokens.userId, memberId) })).toHaveLength(1);
    expect(
      (await db.query.refreshSessions.findFirst({ where: eq(refreshSessions.userId, memberId) }))?.revokedAt,
    ).toBeNull();

    const pending = await memberLogin();
    expect(pending.status).toBe(200);
    const challenge = (await pending.json()).data.attributes["mfa-challenge-token"] as string;
    expect(challenge).toMatch(/^mfa-/);
    const res = await request(memberId);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.attributes["must-change-password"]).toBe(true);
    expect(JSON.stringify(body)).not.toContain(newPassword);
    const updated = await db.query.users.findFirst({ where: eq(users.id, memberId) });
    expect(await passwordMatches(newPassword, updated?.passwordHash)).toBe(true);
    expect(await passwordMatches(oldPassword, updated?.passwordHash)).toBe(false);
    expect(await db.query.apiTokens.findMany({ where: eq(apiTokens.userId, memberId) })).toHaveLength(0);
    expect(
      (await db.query.refreshSessions.findFirst({ where: eq(refreshSessions.userId, memberId) }))?.revokedAt,
    ).toBeNumber();
    expect((await db.query.user2FA.findFirst({ where: eq(user2FA.userId, memberId) }))?.enabled).toBe(true);
    expect(await consumeMfaChallenge(challenge)).toBeNull();
    expect((await request(adminId, memberToken)).status).toBe(404);
    const refresh = await app.handle(
      new Request("http://terrence.test/api/v2/users/refresh", { method: "POST", headers: { Cookie: cookie } }),
    );
    expect(refresh.status).toBe(401);
  } finally {
    await db.delete(users).where(inArray(users.id, [adminId, memberId, ssoId, deletedId]));
  }
});
