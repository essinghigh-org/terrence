import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { refreshSessions, users } from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { jsonHeaders, request } from "./compat_contract_helpers";

// Two tabs can present the same cookie before either receives its successor.
describe("refresh token two-tab concurrency grace", () => {
  let userId: string;
  const password = "grace-password-123";
  const login = async (browser = true) => {
    const response = await request("/api/v2/users/login", {
      method: "POST",
      headers: { "Content-Type": "application/vnd.api+json" },
      body: JSON.stringify({
        data: { attributes: { username: userId, password, ...(browser ? { "browser-session": true } : {}) } },
      }),
    });
    expect(response.status).toBe(200);
    return response;
  };
  const refresh = (cookie: string) => request("/api/v2/users/refresh", { method: "POST", headers: { Cookie: cookie } });
  const account = (token: string) => request("/api/v2/account/details", { headers: jsonHeaders(token) });
  const cookieFrom = (res: Response) => /terrence_refresh=[^;]+/.exec(res.headers.get("set-cookie") ?? "")?.[0];
  const browserCookie = async () => {
    const cookie = cookieFrom(await login());
    if (!cookie) throw new Error("Missing browser refresh cookie");
    return cookie;
  };
  const sessions = () =>
    db.query.refreshSessions.findMany({
      where: eq(refreshSessions.userId, userId),
      columns: { familyId: true, rotatedAt: true, revokedAt: true },
    });
  const twoTabs = async () => {
    const cookie = await browserCookie();
    const tabs = await Promise.all([refresh(cookie), refresh(cookie)]);
    expect(tabs.map((tab) => tab.status)).toEqual([200, 200]);
    const tokens = await Promise.all(tabs.map(async (tab) => (await tab.json()).data.attributes.token as string));
    expect(new Set(tokens).size).toBe(2);
    for (const token of tokens) expect((await account(token)).status).toBe(200);
    return { cookie, tokens, tabs };
  };

  beforeEach(async () => {
    userId = `user-${crypto.randomUUID()}`;
    await db.insert(users).values({
      id: userId,
      username: userId,
      passwordHash: await Bun.password.hash(password, { algorithm: "bcrypt", cost: 4 }),
    });
  });
  afterEach(async () => {
    await db.delete(users).where(eq(users.id, userId));
  });

  it("rotates once for concurrent tabs and accepts the winning tab's successor cookie", async () => {
    const { tabs } = await twoTabs();
    const family = await sessions();
    expect(family).toHaveLength(2);
    expect(new Set(family.map((row) => row.familyId)).size).toBe(1);
    expect(family.filter((row) => row.revokedAt !== null)).toHaveLength(0);
    expect(family.filter((row) => row.rotatedAt === null)).toHaveLength(1);
    const successors = tabs.map(cookieFrom).filter((cookie): cookie is string => cookie !== undefined);
    expect(successors.length).toBe(1);
    expect((await refresh(successors[0]!)).status).toBe(200);
  });

  it("revokes the family on reuse after the grace window", async () => {
    const original = await browserCookie();
    const first = await refresh(original);
    expect(first.status).toBe(200);
    const successor = cookieFrom(first);
    if (!successor) throw new Error("Missing successor cookie");
    const presentedHash = hashAuthenticationToken(original.slice(original.indexOf("=") + 1));
    await db
      .update(refreshSessions)
      .set({ rotatedAtMs: Date.now() - 10 * 60 * 1000 })
      .where(eq(refreshSessions.tokenHash, presentedHash));
    expect((await refresh(original)).status).toBe(401);
    const family = await sessions();
    expect(family).toHaveLength(2);
    expect(family.filter((row) => row.revokedAt === null)).toHaveLength(0);
    expect((await refresh(successor)).status).toBe(401);
  });

  it("logout revokes both concurrent access tokens and preserves unrelated API tokens", async () => {
    const personalToken = (await (await login(false)).json()).data.attributes.token;
    const { cookie, tokens } = await twoTabs();
    const logout = await request("/api/v2/users/logout", { method: "POST", headers: { Cookie: cookie } });
    expect(logout.status).toBe(204);
    for (const token of tokens) expect((await account(token)).status).toBe(401);
    expect((await account(personalToken)).status).toBe(200);
  });
});
