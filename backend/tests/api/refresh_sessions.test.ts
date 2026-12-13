import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../src/db";
import { apiTokens, refreshSessions, ssoChallenges, user2FA, users } from "../../src/db/schema";
import { hashPassword } from "../../src/lib/password-hashing";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { generateTotpCode, generateTotpSecret } from "../../src/lib/totp";
import { jsonHeaders, request } from "./compat_contract_helpers";

const password = "correct horse battery staple";
let passwordHash: string;
let userId: string;
const accounts: string[] = [];
const handoffs: string[] = [];

beforeAll(async () => {
  passwordHash = await hashPassword(password);
});

async function newAccount() {
  const id = `refresh-${crypto.randomUUID()}`;
  accounts.push(id);
  await db.insert(users).values({ id, username: id, passwordHash });
  return id;
}

beforeEach(async () => {
  userId = await newAccount();
});

afterEach(async () => {
  // User deletion cascades to tokens, refresh sessions and MFA enrollment.
  // An expired handoff is not consumed and has no user foreign key.
  try {
    if (handoffs.length) await db.delete(ssoChallenges).where(inArray(ssoChallenges.id, handoffs.splice(0)));
  } finally {
    await db.delete(users).where(inArray(users.id, accounts.splice(0)));
  }
});

const post = (path: string, attributes?: Record<string, unknown>, headers: Record<string, string> = {}) =>
  request(`/api/v2/users/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/vnd.api+json", ...headers },
    body: attributes === undefined ? null : JSON.stringify({ data: { type: "users", attributes } }),
  });
const authorized = (token: string, path: string, method = "GET") =>
  request(`/api/v2/${path}`, { method, headers: jsonHeaders(token) });
const accountStatus = async (token: string) => (await authorized(token, "account/details")).status;
const refresh = (cookie: string) => post("refresh", undefined, { Cookie: cookie });
const family = (id: string) => db.query.refreshSessions.findMany({ where: eq(refreshSessions.familyId, id) });

async function browserSession(response: Response) {
  expect(response.status).toBe(200);
  const header = response.headers.getSetCookie().find((value) => value.startsWith("terrence_refresh="));
  if (!header) throw new Error("Missing refresh cookie");
  const cookie = header.split(";", 1)[0]!;
  const { data } = await response.json();
  const row = await db.query.refreshSessions.findFirst({ where: eq(refreshSessions.accessTokenId, data.id) });
  if (!row) throw new Error("Missing browser session for the issued access token");
  expect(row.tokenHash).toBe(hashAuthenticationToken(cookie.slice("terrence_refresh=".length)));
  expect(row).toMatchObject({ rotatedAt: null, revokedAt: null });
  return { cookie, header, row, token: data.attributes.token as string, attributes: data.attributes };
}

const login = async (username = userId, headers: Record<string, string> = {}) =>
  browserSession(await post("login", { username, password, "browser-session": true }, headers));

async function stagedLogin(secret?: string) {
  const headers = { "X-Terrence-Session-Mode": "staged" };
  let response = await post("login", { username: userId, password, "browser-session": true }, headers);
  if (secret) {
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    const challenge = (await response.json()).data.attributes["mfa-challenge-token"];
    response = await post(
      "login/mfa",
      {
        "challenge-token": challenge,
        code: generateTotpCode(secret),
        "browser-session": true,
      },
      headers,
    );
  }
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("set-cookie")).toBeNull();
  const { attributes } = (await response.json()).data;
  expect(attributes.token).toBeUndefined();
  const token = attributes["session-commit-token"] as string;
  expect(token).toBeString();
  handoffs.push(hashAuthenticationToken(token));
  return { "session-commit-token": token };
}

describe("staged browser login", () => {
  for (const mfa of [false, true]) {
    test(`concurrent ${mfa ? "MFA" : "password"} login completions issue only one session`, async () => {
      const secret = mfa ? generateTotpSecret() : undefined;
      if (secret) await db.insert(user2FA).values({ userId, secret, enabled: true });
      const handoff = await stagedLogin(secret);
      expect(await accountStatus(handoff["session-commit-token"])).toBe(401);
      const form = await request("/api/v2/users/login/complete", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(handoff).toString(),
      });
      expect(form.status).toBe(415);
      expect(form.headers.get("set-cookie")).toBeNull();

      const results = await Promise.all([post("login/complete", handoff), post("login/complete", handoff)]);
      expect(results.map((response) => response.status).sort()).toEqual([200, 401]);
      const accepted = await browserSession(results.find((response) => response.ok)!);
      expect(accepted.header).toContain("HttpOnly");
      expect(accepted.row).toMatchObject({ userId, mfaVerified: mfa });
      expect(results.find((response) => !response.ok)!.headers.get("set-cookie")).toBeNull();
      const replay = await post("login/complete", handoff, { Cookie: accepted.cookie });
      expect(replay.status).toBe(401);
      expect(replay.headers.get("set-cookie")).toBeNull();
      expect(await accountStatus(accepted.token)).toBe(200);
      expect(await db.query.refreshSessions.findMany({ where: eq(refreshSessions.userId, userId) })).toHaveLength(1);
    });
  }

  test.each(["expiry", "password change", "suspension", "MFA enrollment"])(
    "%s invalidates a pending login without overwriting the browser cookie",
    async (reason) => {
      const current = await login();
      const handoff = await stagedLogin();
      if (reason === "expiry") {
        await db
          .update(ssoChallenges)
          .set({ expiresAt: Date.now() - 1 })
          .where(eq(ssoChallenges.id, hashAuthenticationToken(handoff["session-commit-token"])));
      } else if (reason === "password change") {
        await db
          .update(users)
          .set({ passwordHash: await hashPassword("different password") })
          .where(eq(users.id, userId));
      } else if (reason === "suspension") {
        await db.update(users).set({ isSuspended: true }).where(eq(users.id, userId));
      } else {
        await db.insert(user2FA).values({ userId, secret: generateTotpSecret(), enabled: true });
      }
      const rejected = await post("login/complete", handoff, { Cookie: current.cookie });
      expect(rejected.status).toBe(401);
      expect(rejected.headers.get("set-cookie")).toBeNull();
      expect(await db.query.refreshSessions.findMany({ where: eq(refreshSessions.userId, userId) })).toEqual([
        current.row,
      ]);
    },
  );
});

async function expireGrace(sessionId: string) {
  const rotated = Date.now() - 60_000;
  await db
    .update(refreshSessions)
    .set({ rotatedAtMs: rotated, rotatedAt: rotated })
    .where(eq(refreshSessions.id, sessionId));
}

describe("browser refresh sessions", () => {
  // Regression: 142bae1 1c29559
  // Older browsers can send a stale path-scoped cookie alongside the current
  // root cookie. Cookie order must not hide a replay from another family.
  test.each([
    ["same family", "old first"],
    ["same family", "live first"],
    ["independent families", "old first"],
    ["independent families", "live first"],
  ] as const)("legacy and live cookies from %s, %s", async (relationship, order) => {
    const original = await login();
    const successor = await browserSession(await refresh(original.cookie));
    await expireGrace(original.row.id);
    const live = relationship === "same family" ? successor : await login();
    const header =
      order === "old first"
        ? `${original.cookie}; ${live.cookie}`
        : `theme=light; terrence_refresh=; ${live.cookie}; terrence_refresh=unknown; ${original.cookie}; ${live.cookie}`;
    const result = await refresh(header);
    if (relationship === "same family") {
      const next = await browserSession(result);
      expect(next.row.familyId).toBe(original.row.familyId);
      expect(next.cookie).not.toBe(successor.cookie);
      const rows = await family(original.row.familyId);
      expect(rows).toHaveLength(3);
      expect(rows.filter((row) => row.rotatedAt === null)).toEqual([next.row]);
      expect(rows.filter((row) => row.revokedAt !== null)).toEqual([]);
      expect(await accountStatus(next.token)).toBe(200);
    } else {
      expect(result.status).toBe(401);
      expect((await result.json()).errors[0].detail).toBe("Refresh token reuse detected");
      expect(await family(original.row.familyId)).toMatchObject([
        { revokedAt: expect.any(Number) },
        { revokedAt: expect.any(Number) },
      ]);
      expect(await accountStatus(successor.token)).toBe(401);
      expect(await family(live.row.familyId)).toEqual([live.row]);
      expect(await accountStatus(live.token)).toBe(200);
    }
  });

  test("rotates the cookie and invalidates both the successor and grace access tokens on later reuse", async () => {
    const first = await login();
    expect(first.header).toContain("HttpOnly");
    expect(first.header).toContain("SameSite=Lax");
    expect(first.header).toContain("Path=/;");
    expect(first.row.userId).toBe(userId);
    expect(first.row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.attributes.refreshable).toBeTrue();
    expect(Date.parse(first.attributes["expired-at"])).toBe(first.row.createdAt + 15 * 60_000);
    expect(first.row.expiresAt).toBe(first.row.createdAt + 30 * 86_400_000);
    expect(await accountStatus(first.token)).toBe(200);

    const second = await browserSession(await refresh(first.cookie));
    expect(second.cookie).not.toBe(first.cookie);
    expect(second.token).not.toBe(first.token);
    expect(second.row.familyId).toBe(first.row.familyId);
    expect(second.row.expiresAt).toBe(first.row.expiresAt);
    expect(await accountStatus(first.token)).toBe(401);
    expect(await accountStatus(second.token)).toBe(200);

    const grace = await refresh(first.cookie);
    expect(grace.status).toBe(200);
    expect(grace.headers.get("set-cookie")).toBeNull();
    const graceToken = (await grace.json()).data.attributes.token;
    expect(graceToken).not.toBe(second.token);
    expect(await accountStatus(graceToken)).toBe(200);
    expect(await family(first.row.familyId)).toHaveLength(2);

    await expireGrace(first.row.id);
    const replay = await refresh(first.cookie);
    expect(replay.status).toBe(401);
    expect(replay.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await replay.json()).toEqual({
      errors: [{ status: "401", title: "Unauthorized", detail: "Refresh token reuse detected" }],
    });
    expect(await accountStatus(second.token)).toBe(401);
    expect(await accountStatus(graceToken)).toBe(401);
  });

  test("keeps personal tokens separate from browser credentials through logout", async () => {
    const api = await post("login", { username: userId, password });
    expect(api.status).toBe(200);
    expect(api.headers.get("set-cookie")).toBeNull();
    const { data } = await api.json();
    expect(data.attributes["expired-at"]).toBeUndefined();
    const token = await db.query.apiTokens.findFirst({ where: eq(apiTokens.id, data.id) });
    expect(token).toMatchObject({
      token: hashAuthenticationToken(data.attributes.token),
      expiresAt: null,
      refreshFamilyId: null,
    });
    // Legacy personal tokens can have a null description. Browser access
    // tokens must stay out of the personal-token list.
    await db.update(apiTokens).set({ description: null }).where(eq(apiTokens.id, data.id));
    const browser = await login();
    const response = await authorized(browser.token, `users/${userId}/authentication-tokens`);
    expect(response.status).toBe(200);
    const list = await response.json();
    expect(list.data).toMatchObject([{ id: data.id, attributes: { description: null } }]);
    expect(list.meta.pagination["total-count"]).toBe(1);

    const logout = await post("logout", undefined, { Cookie: browser.cookie });
    expect(logout.status).toBe(204);
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await accountStatus(browser.token)).toBe(401);
    expect((await refresh(browser.cookie)).status).toBe(401);
    expect(await accountStatus(data.attributes.token)).toBe(200);
  });

  test("lists only safe own-session metadata and revokes whole families", async () => {
    const agent = "Mozilla/5.0 (X11; Linux x86_64) Chrome/126.0.0.0";
    const first = await login(userId, { "User-Agent": agent, "X-Forwarded-For": "203.0.113.42, 10.0.0.1" });
    const second = await login();
    const other = await login(await newAccount());
    const current = await browserSession(await refresh(first.cookie));
    const list = await authorized(current.token, "account/sessions");
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("no-store");
    // Exact response shape excludes access-token IDs, refresh hashes, and
    // individual session IDs, including those from previous rotations.
    expect(await list.json()).toEqual({
      data: [
        {
          id: first.row.familyId,
          type: "browser-sessions",
          attributes: {
            current: true,
            "created-at": new Date(first.row.createdAt).toISOString(),
            "last-rotated-at": new Date(current.row.createdAt).toISOString(),
            "expires-at": new Date(first.row.expiresAt).toISOString(),
            "ip-address": null,
            "user-agent": agent,
          },
        },
        {
          id: second.row.familyId,
          type: "browser-sessions",
          attributes: {
            current: false,
            "created-at": new Date(second.row.createdAt).toISOString(),
            "last-rotated-at": null,
            "expires-at": new Date(second.row.expiresAt).toISOString(),
            "ip-address": null,
            "user-agent": null,
          },
        },
      ],
    });
    const revoke = (id: string) => authorized(current.token, `account/sessions/${id}`, "DELETE");
    expect((await revoke(other.row.familyId)).status).toBe(404);
    expect(await family(other.row.familyId)).toEqual([other.row]);

    const remote = await revoke(second.row.familyId);
    expect(remote.status).toBe(204);
    expect(remote.headers.get("set-cookie")).toBeNull();
    expect(await accountStatus(second.token)).toBe(401);
    expect(await family(second.row.familyId)).toMatchObject([{ revokedAt: expect.any(Number) }]);
    const remaining = await authorized(current.token, "account/sessions");
    expect((await remaining.json()).data).toMatchObject([{ id: first.row.familyId }]);

    const local = await revoke(first.row.familyId);
    expect(local.status).toBe(204);
    expect(local.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await accountStatus(current.token)).toBe(401);
    expect(await family(first.row.familyId)).toMatchObject([
      { revokedAt: expect.any(Number) },
      { revokedAt: expect.any(Number) },
    ]);
    expect(await db.query.apiTokens.findMany({ where: eq(apiTokens.userId, userId) })).toEqual([]);
    expect(await accountStatus(other.token)).toBe(200);
  });

  test("suspension revokes refresh credentials even after the account is reinstated", async () => {
    const session = await login();
    await db.update(users).set({ isSuspended: true }).where(eq(users.id, userId));
    expect((await refresh(session.cookie)).status).toBe(401);
    await db.update(users).set({ isSuspended: false }).where(eq(users.id, userId));
    expect(await family(session.row.familyId)).toMatchObject([{ revokedAt: expect.any(Number) }]);
    expect(await accountStatus(session.token)).toBe(401);
    expect((await refresh(session.cookie)).status).toBe(401);
  });
});
