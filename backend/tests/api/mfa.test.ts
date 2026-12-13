import { expect, test, setSystemTime } from "bun:test";
import * as fc from "fast-check";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, refreshSessions, ssoChallenges, user2FA, users } from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { issueMfaChallenge } from "../../src/lib/mfa-challenge";
import { generateTotpCode, generateTotpSecret, otpauthUrl, verifyTotp } from "../../src/lib/totp";

function invalidCode(secret: string): string {
  // Exclude the current window and the next step in case the request crosses a boundary.
  const now = Date.now();
  const valid = [-1, 0, 1, 2].map((offset) => generateTotpCode(secret, now, offset));
  return ["000000", "111111", "222222", "333333", "444444"].find((code) => !valid.includes(code))!;
}

test("MFA failures persist across password challenges and lock pending challenges account-wide", async () => {
  const id = `mfa-lock-${crypto.randomUUID()}`;
  const secret = generateTotpSecret();
  await db.insert(users).values({
    id,
    username: id,
    passwordHash: await Bun.password.hash("test-password"),
    loginFailedAttempts: 4,
    loginFailureWindowStartedAt: Date.now(),
  });
  await db.insert(user2FA).values({ userId: id, secret, enabled: true });
  try {
    const pending = await issueMfaChallenge(id);
    const login = await api("POST", "/api/v2/users/login", {
      data: { attributes: { username: id, password: "test-password" } },
    });
    expect(login.status).toBe(200);
    expect((await db.query.users.findFirst({ where: eq(users.id, id) }))?.loginFailedAttempts).toBe(4);
    const wrong = invalidCode(secret);
    const failed = await api("POST", "/api/v2/users/login/mfa", {
      data: {
        attributes: {
          "challenge-token": login.json.data?.attributes?.["mfa-challenge-token"],
          code: wrong,
        },
      },
    });
    expect(failed.status).toBe(401);
    expect((await db.query.users.findFirst({ where: eq(users.id, id) }))?.loginLockedUntil).toBeGreaterThan(Date.now());
    const locked = await api("POST", "/api/v2/users/login/mfa", {
      data: {
        attributes: {
          "challenge-token": pending,
          code: generateTotpCode(secret),
        },
      },
    });
    expect(locked.status).toBe(401);
    expect(await db.query.apiTokens.findMany({ where: eq(apiTokens.userId, id) })).toEqual([]);
  } finally {
    await db.delete(users).where(eq(users.id, id));
  }
});

test("successful MFA completion clears accumulated login failures", async () => {
  const id = `mfa-success-${crypto.randomUUID()}`;
  const secret = generateTotpSecret();
  await db.insert(users).values({
    id,
    username: id,
    passwordHash: "fixture",
    loginFailedAttempts: 2,
    loginFailureWindowStartedAt: Date.now(),
  });
  await db.insert(user2FA).values({ userId: id, secret, enabled: true });
  try {
    const result = await api("POST", "/api/v2/users/login/mfa", {
      data: {
        attributes: {
          "challenge-token": await issueMfaChallenge(id),
          code: generateTotpCode(secret),
        },
      },
    });
    expect(result.status).toBe(200);
    expect((await db.query.users.findFirst({ where: eq(users.id, id) }))?.loginFailedAttempts).toBe(0);
  } finally {
    await db.delete(users).where(eq(users.id, id));
  }
});

async function api(
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<{
  status: number;
  json: {
    data?: { attributes?: Record<string, unknown> };
    errors?: { status: string; title: string; detail?: string }[];
  };
}> {
  const headers: Record<string, string> = {};
  if (token !== undefined && token !== "") headers["Authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/vnd.api+json";
  const res = await app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: res.status, json: await res.json() };
}

// Regression: 383ff6b 1c29559
test("MFA verification accepts a counter once and only marks active browser sessions", async () => {
  await fc.assert(
    fc.asyncProperty(fc.subarray(["expired", "revoked", "rotated"]), async (invalid) => {
      const id = `mfa-session-${crypto.randomUUID()}`;
      const token = `user-${crypto.randomUUID()}`;
      const refreshToken = `refresh-${crypto.randomUUID()}`;
      const secret = generateTotpSecret();
      const now = Date.now();
      await db.insert(users).values({ id, username: id, passwordHash: "fixture" });
      try {
        await db.insert(apiTokens).values({ id, token: hashAuthenticationToken(token), userId: id });
        await db.insert(user2FA).values({ userId: id, secret, enabled: false });
        await db.insert(refreshSessions).values({
          id,
          userId: id,
          familyId: id,
          accessTokenId: id,
          tokenHash: hashAuthenticationToken(refreshToken),
          createdAt: now,
          expiresAt: invalid.includes("expired") ? now - 1 : now + 60_000,
          revokedAt: invalid.includes("revoked") ? now : null,
          rotatedAt: invalid.includes("rotated") ? now : null,
          mfaVerified: false,
        });
        const code = generateTotpCode(secret);
        const response = await app.handle(
          new Request("http://localhost/api/v2/account/mfa/verify", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              Cookie: `terrence_refresh=${refreshToken}`,
              "Content-Type": "application/vnd.api+json",
            },
            body: JSON.stringify({ data: { attributes: { code } } }),
          }),
        );
        expect(response.status).toBe(200);
        const replay = await api("POST", "/api/v2/account/mfa/verify", { data: { attributes: { code } } }, token);
        expect(replay.status).toBe(401);
        expect((await db.query.refreshSessions.findFirst({ where: eq(refreshSessions.id, id) }))?.mfaVerified).toBe(
          invalid.length === 0,
        );
      } finally {
        await db.delete(users).where(eq(users.id, id));
      }
    }),
    { seed: 0x383ff6b, numRuns: 10, examples: [[[]], [["expired"]], [["revoked"]], [["rotated"]]] },
  );
});

test("authenticator setup publishes the generated secret and accepts only valid codes in the clock window", () => {
  const secret = generateTotpSecret();
  expect(secret).toMatch(/^[A-Z2-7]{32}$/);
  const url = new URL(otpauthUrl(secret, "member@example.test"));
  expect(url.protocol).toBe("otpauth:");
  expect(url.hostname).toBe("totp");
  expect(url.pathname).toContain("member%40example.test");
  expect(url.searchParams.get("secret")).toBe(secret);
  expect(url.searchParams.get("issuer")).toBe("Terrence");

  const now = Date.now();
  setSystemTime(now);
  try {
    for (const offset of [-1, 0, 1]) expect(verifyTotp(secret, generateTotpCode(secret, now, offset))).toBe(true);
    for (const code of [invalidCode(secret), "12345", "abcdef"]) expect(verifyTotp(secret, code)).toBe(false);
  } finally {
    setSystemTime();
  }
});

test("a local account can enroll, sign in with a single-use challenge and disable MFA", async () => {
  const username = `mfauser_${crypto.randomUUID()}`;
  const password = "securepassword";
  const login = () => api("POST", "/api/v2/users/login", { data: { attributes: { username, password } } });
  const complete = (challenge: string, code: string) =>
    api("POST", "/api/v2/users/login/mfa", { data: { attributes: { "challenge-token": challenge, code } } });

  const registration = await api("POST", "/api/v2/users", {
    data: { type: "users", attributes: { username, password } },
  });
  expect(registration.status).toBe(201);
  try {
    const session = await login();
    expect(session.status).toBe(200);
    const token = session.json.data?.attributes?.["token"] as string;
    expect(token).toBeTruthy();
    const status = await api("GET", "/api/v2/account/mfa", undefined, token);
    expect(status.status).toBe(200);
    expect(status.json.data?.attributes?.["enabled"]).toBe(false);
    expect((await api("POST", "/api/v2/account/mfa/enroll", undefined, token)).status).toBe(422);
    const enrollment = await api(
      "POST",
      "/api/v2/account/mfa/enroll",
      { data: { attributes: { "current-password": password } } },
      token,
    );
    expect(enrollment.status).toBe(200);
    const secret = enrollment.json.data?.attributes?.["secret"] as string;
    expect(secret).toMatch(/^[A-Z2-7]+$/);
    expect(enrollment.json.data?.attributes?.["otpauth-url"]).toContain("otpauth://totp/");

    // Advance one authenticator period per action without sleeping or racing a clock boundary.
    const start = Date.now();
    setSystemTime(start);
    const verify = (code: string) =>
      api("POST", "/api/v2/account/mfa/verify", { data: { attributes: { code } } }, token);
    const code = generateTotpCode(secret);
    expect(verifyTotp(secret, code)).toBe(true);
    const enabled = await verify(code);
    expect(enabled.status).toBe(200);
    expect(enabled.json.data?.attributes?.["enabled"]).toBe(true);
    expect((await verify(code)).status).toBe(401);
    expect((await verify(invalidCode(secret))).status).toBe(401);

    setSystemTime(start + 30_000);
    const challenge = async () => {
      const response = await login();
      expect(response.status).toBe(200);
      const attrs = response.json.data?.attributes;
      expect(attrs?.["mfa-required"]).toBe(true);
      expect(attrs?.["token"]).toBeUndefined();
      const challengeToken = attrs?.["mfa-challenge-token"] as string;
      expect(challengeToken).toMatch(/^mfa-/);
      return challengeToken;
    };
    expect((await complete(await challenge(), invalidCode(secret))).status).toBe(401);
    const pending = await challenge();
    const lookup = () => db.query.ssoChallenges.findFirst({ where: eq(ssoChallenges.id, pending) });
    const row = await lookup();
    const account = await db.query.users.findFirst({ where: eq(users.username, username) });
    expect(row?.kind).toBe("mfa-login");
    expect(account).toBeDefined();
    expect(row?.payload["userId"]).toBe(account?.id);
    const verified = await complete(pending, generateTotpCode(secret));
    expect(verified.status).toBe(200);
    expect(verified.json.data?.attributes?.["token"]).toBeTruthy();
    expect(await lookup()).toBeUndefined();

    setSystemTime(start + 60_000);
    const disable = (currentPassword?: string) =>
      api(
        "DELETE",
        "/api/v2/account/mfa",
        {
          data: { attributes: { code: generateTotpCode(secret), "current-password": currentPassword } },
        },
        token,
      );
    expect((await disable()).status).toBe(422);
    const disabled = await disable(password);
    expect(disabled.status).toBe(200);
    expect(disabled.json.data?.attributes?.["enabled"]).toBe(false);
    const passwordOnly = await login();
    expect(passwordOnly.status).toBe(200);
    expect(passwordOnly.json.data?.attributes?.["mfa-required"]).toBeUndefined();
    expect(passwordOnly.json.data?.attributes?.["token"]).toBeTruthy();
  } finally {
    setSystemTime();
    await db.delete(users).where(eq(users.username, username));
  }
});
