import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db, getQueryLog, isPostgres, resetQueryCount, setQueryLogging } from "../../src/db";
import { envFlag } from "../../src/lib/env";
import { apiTokens, users } from "../../src/db/schema";
import { clearLoginFailures, LOGIN_FAILURE_WINDOW_MS, recordFailedLogin } from "../../src/lib/login-lockout";
import { hashAuthenticationToken, legacyHashAuthenticationToken } from "../../src/lib/token-service";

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

// Regression: 032746da 55732e8
it("upgrades only valid API digests and never treats run or system credentials as user tokens", async () => {
  const id = crypto.randomUUID();
  try {
    for (const prefix of ["user-", "legacy-dashed-", "trun_", "tfe-system-"]) {
      const reserved = prefix === "trun_" || prefix === "tfe-system-";
      for (const format of ["plaintext", "legacy", "current"]) {
        const value = prefix + crypto.randomUUID();
        const current = hashAuthenticationToken(value);
        const stored =
          format === "plaintext" ? value : format === "legacy" ? legacyHashAuthenticationToken(value) : current;
        await db.insert(apiTokens).values({ id, token: stored, userId });
        const response = await app.handle(
          new Request("http://localhost/api/v2/account/details", { headers: { Authorization: `Bearer ${value}` } }),
        );
        const accepted = !reserved && format !== "plaintext";
        expect(response.status).toBe(accepted ? 200 : 401);
        const row = await db.query.apiTokens.findFirst({ where: eq(apiTokens.id, id) });
        expect(row?.token).toBe(accepted ? current : stored);
        expect(row?.lastUsedAt === null).toBe(!accepted);
        await db.delete(apiTokens).where(eq(apiTokens.id, id));
      }
    }
  } finally {
    await db.delete(apiTokens).where(eq(apiTokens.id, id));
  }
});

it("rejects an oversized bearer before looking up credentials", async () => {
  // Capture on SQLite, where query instrumentation can be enabled per test.
  const old = process.env["TERRENCE_QUERY_COUNT"];
  if (!isPostgres) {
    process.env["TERRENCE_QUERY_COUNT"] = "1";
    setQueryLogging(true);
  }
  try {
    for (const token of [crypto.randomUUID(), "x".repeat(513), "x".repeat(4096)]) {
      resetQueryCount();
      const response = await app.handle(
        new Request("http://localhost/api/v2/account/details", {
          headers: { Authorization: "Bearer " + token },
        }),
      );
      expect(response.status).toBe(401);
      if (!isPostgres) expect(getQueryLog().some((sql) => sql.includes("api_tokens"))).toBe(token.length === 36);
    }
  } finally {
    if (old === undefined) delete process.env["TERRENCE_QUERY_COUNT"];
    else process.env["TERRENCE_QUERY_COUNT"] = old;
    if (!isPostgres) setQueryLogging(envFlag("TERRENCE_QUERY_LOG"));
  }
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
