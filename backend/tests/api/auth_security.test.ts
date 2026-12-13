import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { users } from "../../src/db/schema";
import { clearLoginFailures, LOGIN_FAILURE_WINDOW_MS, recordFailedLogin } from "../../src/lib/login-lockout";

const userId = `lockout-user-${crypto.randomUUID()}`;
const username = `lockout-user-${crypto.randomUUID()}`;
const guardedUserId = `lockout-guarded-user-${crypto.randomUUID()}`;
const password = "lockout-password";

function loginRequest(passwordValue: string, ip: string): Request {
  return new Request("http://localhost/api/v2/users/login", {
    method: "POST",
    headers: {
      "Content-Type": "application/vnd.api+json",
      "X-Forwarded-For": ip,
    },
    body: JSON.stringify({
      data: { attributes: { username, password: passwordValue } },
    }),
  });
}

beforeAll(async () => {
  const passwordHash = await Bun.password.hash(password, { algorithm: "bcrypt", cost: 4 });
  await db.insert(users).values({
    id: userId,
    username,
    passwordHash,
  });
  await db.insert(users).values({
    id: guardedUserId,
    username: `${username}-guarded`,
    passwordHash,
  });
});

afterAll(async () => {
  await db.delete(users).where(eq(users.id, userId));
  await db.delete(users).where(eq(users.id, guardedUserId));
});

describe("account login lockout", () => {
  // Regression: 17d682e
  it("preserves active locks through delayed failures and only clears them at expiry", async () => {
    const now = 1_700_000_000_000;
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: LOGIN_FAILURE_WINDOW_MS }),
        fc.nat(LOGIN_FAILURE_WINDOW_MS),
        async (remaining, delay) => {
          const loginLockedUntil = now + remaining;
          await db
            .update(users)
            .set({
              loginFailedAttempts: 5,
              loginFailureWindowStartedAt: now - LOGIN_FAILURE_WINDOW_MS - delay,
              loginLockedUntil,
            })
            .where(eq(users.id, guardedUserId));
          expect(await clearLoginFailures(guardedUserId, now)).toBeFalse();
          const read = () => db.query.users.findFirst({ where: eq(users.id, guardedUserId) });
          expect(await read()).toMatchObject({ loginFailedAttempts: 5, loginLockedUntil });
          expect((await recordFailedLogin(guardedUserId, now)).lockedUntil).toBe(loginLockedUntil);
          expect((await read())?.loginLockedUntil).toBe(loginLockedUntil);
          expect(await clearLoginFailures(guardedUserId, loginLockedUntil)).toBeTrue();
          expect(await read()).toMatchObject({
            loginFailedAttempts: 0,
            loginFailureWindowStartedAt: null,
            loginLockedUntil: null,
          });
        },
      ),
      {
        seed: 0x17d682e,
        numRuns: 16,
        examples: [
          [1, 0],
          [60_000, 1],
        ],
      },
    );
  });

  it("tracks failures per account across client IPs and blocks the valid password", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await app.handle(loginRequest("wrong-password", `198.51.100.${String(attempt + 1)}`));
      expect(response.status).toBe(401);
    }

    const locked = await db.query.users.findFirst({ where: eq(users.id, userId) });
    expect(locked?.loginFailedAttempts).toBe(5);
    expect(locked?.loginFailureWindowStartedAt).toBeGreaterThan(0);
    expect(locked?.loginLockedUntil).toBeGreaterThan(Date.now());

    const blockedValidLogin = await app.handle(loginRequest(password, "203.0.113.99"));
    expect(blockedValidLogin.status).toBe(401);
  });
});
