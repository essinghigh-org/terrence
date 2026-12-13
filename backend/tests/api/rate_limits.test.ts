import { authenticatedRateLimitKey } from "../../src/auth";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { inArray } from "drizzle-orm";
import { app, fixedWindowContext } from "../../src/app";
import { sensitivePath } from "../../src/lib/endpoint-policy";
import { COMPATIBILITY_VERSION } from "../../src/lib/constants";
import { db, isPostgres } from "../../src/db";
import { distributedFixedWindowContext } from "../../src/lib/distributed-rate-limit";
import { apiTokens, users, organizations, teams } from "../../src/db/schema";

type SeededUser = Readonly<{
  id: string;
  password: string;
  tokens: readonly string[];
  username: string;
}>;

const seededUsers: SeededUser[] = [];

async function seedUser(tokenCount: number): Promise<SeededUser> {
  const id = `rate-user-${crypto.randomUUID()}`;
  const username = `rate-user-${crypto.randomUUID()}`;
  const password = "rate-limit-password";
  const tokens = Array.from({ length: tokenCount }, (): string => `user-${crypto.randomUUID()}`);
  await db.insert(users).values({
    id,
    username,
    passwordHash: await Bun.password.hash(password, { algorithm: "bcrypt", cost: 4 }),
  });
  if (tokens.length > 0) {
    await db.insert(apiTokens).values(
      tokens.map((token: string, index: number) => ({
        id: `rate-token-${crypto.randomUUID()}`,
        token: hashAuthenticationToken(token),
        userId: id,
        description: `Rate limit token ${String(index + 1)}`,
        createdAt: Date.now(),
      })),
    );
  }
  const seeded = { id, password, tokens, username };
  seededUsers.push(seeded);
  return seeded;
}

function authenticatedRequest(path: string, token: string, method = "GET"): Request {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/vnd.api+json",
  };
  if (method !== "POST") return new Request(`http://localhost${path}`, { method, headers });
  return new Request(`http://localhost${path}`, {
    method,
    headers,
    body: JSON.stringify({ data: { type: "tokens", attributes: { description: "rate-limit-test" } } }),
  });
}

beforeAll(async () => {
  await seedUser(2);
  await seedUser(2);
  await seedUser(0);
});

afterAll(async () => {
  const userIds = seededUsers.map(({ id }): string => id);
  if (userIds.length === 0) return;
  await db.delete(apiTokens).where(inArray(apiTokens.userId, userIds));
  await db.delete(users).where(inArray(users.id, userIds));
});

describe("rate limiting", () => {
  // Regression: 032746da
  (isPostgres ? it : it.skip)(
    "shares one fixed window across replicas and resets exactly at the boundary",
    async () => {
      const prefix = `replica-${crypto.randomUUID()}`;
      const first = distributedFixedWindowContext(prefix);
      const second = distributedFixedWindowContext(prefix);
      try {
        for (const duration of [1_000, 60_000]) {
          const start = 1_800_000_000_000;
          const key = `client-${duration}`;
          const hits = await Promise.all(
            [first, second, first, second].map((replica) =>
              Promise.resolve(replica.increment(key, duration, start + duration - 1)),
            ),
          );
          expect(hits.map(({ count }) => count).sort()).toEqual([1, 2, 3, 4]);
          expect((await second.increment(key, duration, start + duration)).count).toBe(1);
          expect((await first.increment(key, duration, start + duration)).count).toBe(2);
        }
      } finally {
        await first.kill();
      }
    },
  );

  (isPostgres ? it : it.skip)("prunes only its own distributed limiter namespace", async () => {
    const prefix = `rate-fixture-${crypto.randomUUID()}`;
    const longWindow = distributedFixedWindowContext(`${prefix}-long`);
    const shortWindow = distributedFixedWindowContext(`${prefix}-short`);
    const windowStart = 1_700_000_000_000 - (1_700_000_000_000 % 60_000);
    try {
      expect((await longWindow.increment("client", 60_000, windowStart)).count).toBe(1);
      expect((await shortWindow.increment("client", 1_000, windowStart + 20_000)).count).toBe(1);
      expect((await longWindow.increment("client", 60_000, windowStart + 20_000)).count).toBe(2);
    } finally {
      await longWindow.kill();
      await shortWindow.kill();
    }
  });
  it("keeps local counts isolated when one context receives mixed durations", async () => {
    const context = fixedWindowContext();
    const requestTime = 1_700_000_000_000;
    expect((await context.increment("client", 1_000, requestTime)).count).toBe(1);
    expect((await context.increment("client", 60_000, requestTime)).count).toBe(1);
    expect((await context.increment("client", 1_000, requestTime)).count).toBe(2);
    await context.decrement("client");
    // The context cannot identify the failed request's duration because the
    // rate-limit plugin only passes the key. It must not refund the arbitrary
    // most-recent window.
    expect((await context.increment("client", 1_000, requestTime)).count).toBe(3);
  });

  it("refunds the unique matching window when only one duration is active", async () => {
    const context = fixedWindowContext();
    const requestTime = 1_700_000_000_000;
    expect((await context.increment("client", 1_000, requestTime)).count).toBe(1);
    expect((await context.increment("client", 1_000, requestTime)).count).toBe(2);
    await context.decrement("client");
    expect((await context.increment("client", 1_000, requestTime)).count).toBe(2);
  });

  it("does not count static asset or SPA shell requests against the API bucket", async () => {
    // A page load fetches 30-40 hashed chunks in parallel; those requests must
    // never consume the per-IP API bucket or every cold cache trips a 429.
    // Same client IP for the asset burst and the ping, so the ping would 429
    // if assets were counted (40 > 30/s sliding window).
    const client = (path: string): Request =>
      new Request(`http://localhost${path}`, {
        headers: { "X-Forwarded-For": "192.0.2.77" },
      });
    for (let index = 0; index < 40; index += 1) {
      const response = await app.handle(client(`/assets/chunk-${String(index)}.js`));
      // 404 when frontend/dist is absent from the unit env, 200 in prod;
      // the assertion that matters is that the burst is never throttled.
      expect(response.status).not.toBe(429);
    }
    // ping requires auth (401 when unauthenticated); the property under test
    // is that the asset burst never throttles it.
    expect((await app.handle(client("/api/v1/ping"))).status).not.toBe(429);
  });

  it("separates organization and team requests behind the same IP", async () => {
    const id = crypto.randomUUID();
    const orgToken = crypto.randomUUID();
    const teamToken = crypto.randomUUID();
    await db.insert(organizations).values({ id, name: id });
    try {
      await db.insert(teams).values({ id, orgId: id, name: "runners" });
      await db.insert(apiTokens).values([
        { id: crypto.randomUUID(), orgId: id, token: hashAuthenticationToken(orgToken) },
        { id: crypto.randomUUID(), teamId: id, token: hashAuthenticationToken(teamToken) },
      ]);
      const requests = [teamToken, orgToken, "expired"].map((token) => authenticatedRequest("/api/v2/ping", token));
      await Promise.all(requests.map((req) => app.handle(req)));
      expect(requests.map(authenticatedRateLimitKey)).toEqual([`team:${id}`, `organization:${id}`, undefined]);
    } finally {
      await db.delete(organizations).where(inArray(organizations.id, [id]));
    }
  });

  it("shares the 60 requests/second bucket across a user's tokens", async () => {
    const user = seededUsers[0];
    expect(user).toBeDefined();
    for (let index = 0; index < 60; index += 1) {
      const response = await app.handle(authenticatedRequest("/api/v2/account/details", user!.tokens[index % 2]!));
      expect(response.status).toBe(200);
      expect(response.headers.get("x-ratelimit-limit")).toBe("60");
    }

    const throttled = await app.handle(authenticatedRequest("/api/v2/account/details", user!.tokens[0]!));
    expect(throttled.status).toBe(429);

    const discovery = await app.handle(authenticatedRequest("/api/v2/ping", user!.tokens[0]!));
    expect(discovery.status).toBe(200);
    expect(discovery.headers.get("X-TFE-Current-Version")).toBe(COMPATIBILITY_VERSION);
  });

  it("applies a lower shared-principal limit to token creation", async () => {
    const user = seededUsers[1];
    expect(user).toBeDefined();
    for (let index = 0; index < 5; index += 1) {
      const response = await app.handle(authenticatedRequest("/api/v2/tokens", user!.tokens[index % 2]!, "POST"));
      expect(response.status).toBe(201);
      expect(response.headers.get("x-ratelimit-limit")).toBe("5");
    }

    const throttled = await app.handle(authenticatedRequest("/api/v2/tokens", user!.tokens[0]!, "POST"));
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("x-ratelimit-limit")).toBe("5");
    expect((await throttled.json()).errors[0].title).toBe("Too Many Requests");
  });

  it("applies the lower unauthenticated limit to login and bootstrap independently", async () => {
    const user = seededUsers[2];
    expect(user).toBeDefined();
    const loginRequest = (): Request =>
      new Request("http://localhost/api/v2/users/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/vnd.api+json",
          "X-Forwarded-For": "192.0.2.10",
        },
        body: JSON.stringify({
          data: { attributes: { username: user!.username, password: user!.password } },
        }),
      });
    // Window boundaries are shared process-global state: a 60s boundary
    // falling mid-burst restarts the streak (reproduced locally by anchoring
    // the bucket, sleeping 59s, then bursting: all six logins return 200).
    // Poll for the throttle point instead of assuming a fresh bucket. The
    // first `limit` hits must pass through (proving the limit is not lower)
    // and the 429 must land within 2×limit+1 (a second boundary cannot fall
    // inside a burst far shorter than the window).
    const pollToThrottle = async (
      limit: number,
      passStatus: number,
      attempt: () => Promise<Response>,
    ): Promise<Response> => {
      let throttled: Response | undefined;
      for (let index = 0; index < 2 * limit + 1 && throttled === undefined; index += 1) {
        const response = await attempt();
        if (index < limit) expect(response.status).toBe(passStatus);
        if (response.status === 429) throttled = response;
      }
      if (throttled === undefined) throw new Error(`never throttled within ${String(2 * limit + 1)} attempts`);
      return throttled;
    };
    const throttledLogin = await pollToThrottle(5, 200, (): Promise<Response> => app.handle(loginRequest()));
    expect(throttledLogin.status).toBe(429);
    expect(throttledLogin.headers.get("x-ratelimit-limit")).toBe("5");

    const bootstrapRequest = (): Request =>
      new Request("http://localhost/admin/initial-admin-user?token=invalid", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "192.0.2.10",
        },
        body: "{}",
      });
    expect((await pollToThrottle(5, 404, (): Promise<Response> => app.handle(bootstrapRequest()))).status).toBe(429);
  });

  // Regression: c698d53
  it("keeps OAuth and MFA in their own sensitive buckets across query variants", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (state, next) => {
        const query = new URLSearchParams({ state, next });
        for (const [method, path] of [
          ["GET", "/oauth/authorization"],
          ["GET", "/oauth/authorization/complete"],
          ["POST", "/api/v2/account/mfa/verify"],
          ["DELETE", "/api/v2/account/mfa"],
        ] as const) {
          expect(sensitivePath({ method, url: `http://localhost${path}?${query}` })).toBe(path);
        }
      }),
      { seed: 0xc698d53, numRuns: 32 },
    );
  });

  it("applies the sensitive bucket to OAuth GET and MFA verification/removal endpoints", async () => {
    for (const [index, path] of ["/oauth/authorization", "/oauth/authorization/complete"].entries()) {
      const request = (): Request =>
        new Request(`http://localhost${path}`, {
          headers: { "X-Forwarded-For": `198.51.100.${String(index + 10)}` },
        });
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect((await app.handle(request())).status).toBe(400);
      }
      const throttled = await app.handle(request());
      expect(throttled.status).toBe(429);
      expect(throttled.headers.get("ratelimit-limit")).toBe("5");
    }

    const user = await seedUser(1);
    const token = user.tokens[0];
    expect(token).toBeDefined();
    const mfaRequest = (method: "POST" | "DELETE", path: string): Request =>
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/vnd.api+json",
        },
        body: JSON.stringify({ data: { type: "mfa", attributes: { code: "000000" } } }),
      });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await app.handle(mfaRequest("POST", "/api/v2/account/mfa/verify"))).status).toBe(401);
    }
    const throttledVerify = await app.handle(mfaRequest("POST", "/api/v2/account/mfa/verify"));
    expect(throttledVerify.status).toBe(429);
    expect(throttledVerify.headers.get("ratelimit-limit")).toBe("5");

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await app.handle(mfaRequest("DELETE", "/api/v2/account/mfa"))).status).toBe(404);
    }
    const throttledRemove = await app.handle(mfaRequest("DELETE", "/api/v2/account/mfa"));
    expect(throttledRemove.status).toBe(429);
    expect(throttledRemove.headers.get("ratelimit-limit")).toBe("5");
  });
});
