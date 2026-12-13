import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { apiTokens, organizationMemberships, teams, users } from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import {
  cleanupSeed,
  expectErrorResponse,
  expectNoContent,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("account and organization access", () => {
  const seed = seedOrg("access");
  const headers = jsonHeaders(seed.token);
  const org = `/api/v2/organizations/${seed.orgName}`;
  const memberships = "organization-memberships";
  const read = async (path: string, auth = headers) => {
    const response = await request(path, { headers: auth });
    expect(response.status, path).toBe(200);
    return response.json();
  };
  const save = (path: string, method: "POST" | "PATCH", type: string, attributes: object) =>
    request(path, { method, headers, body: JSON.stringify({ data: { type, attributes } }) });

  beforeEach(() => persistSeed(seed));
  afterEach(() => cleanupSeed(seed));

  it("filters a new account's own username literally and keeps pending organizations private", async () => {
    const id = `user-new-${seed.suffix}`;
    const username = `ops_runner-${seed.suffix}`;
    const token = crypto.randomUUID();
    const guest = jsonHeaders(token);
    const list = async (query: string) => (await read(`/api/v2/users?${query}`, guest)).data;
    await db.insert(users).values({ id, username, passwordHash: "unused" });
    try {
      await db.insert(apiTokens).values({ id: crypto.randomUUID(), userId: id, token: hashAuthenticationToken(token) });
      expect(await list("")).toMatchObject([{ id }]);
      expect(await list("filter[username]=OPS_RUN")).toMatchObject([{ id, attributes: { username } }]);
      for (const query of ["filter[username]=other", "q=%25", "q=ops!"]) expect(await list(query)).toEqual([]);
      await db.insert(organizationMemberships).values({
        id: `orgmem-new-${seed.suffix}`,
        userId: id,
        orgId: seed.orgId,
        role: "member",
        status: "invited",
      });
      const owner = `/api/v2/users/${seed.userId}`;
      expect(await list("q=access")).toEqual([]);
      expect(await list("")).toMatchObject([{ id }]);
      await expectErrorResponse(await request(owner, { headers: guest }), 404);
      expect((await read("/api/v2/users?filter[username]=_")).data).toEqual([]);

      await db.update(users).set({ isSiteAdmin: true }).where(eq(users.id, id));
      expect(await list(`q=${seed.username}`)).toEqual([(await read(owner, guest)).data]);
      expect((await read(`/api/v2/users/${id}`, guest)).data.attributes["is-site-admin"]).toBe(true);
    } finally {
      await db.delete(users).where(eq(users.id, id));
    }
  });

  it("links a new invite to its user and only exposes that user in search during active membership", async () => {
    const email = `teammate-${seed.suffix}@example.test`;
    const roster = `${org}/${memberships}`;
    const search = () => read("/api/v2/users?filter[username]=TEAMMATE");
    try {
      const invited = await expectSuccessResponse(await save(roster, "POST", memberships, { email }), 201, memberships);
      expect(invited.attributes).toMatchObject({ email, status: "invited" });
      const path = `/api/v2/${memberships}/${invited.id}`;
      const detail = await read(`${path}?include=user`);
      expect(detail.data.id).toBe(invited.id);
      const user = detail.data.relationships.user.data;
      expect(detail.included).toMatchObject([{ id: user.id, type: "users", attributes: { email } }]);
      const listing = await read(`${roster}?filter[status]=invited&include=user`);
      expect(listing.data).toEqual([detail.data]);
      expect(listing.included).toEqual(detail.included);
      expect(listing.meta["status-counts"]).toMatchObject({ total: 2, active: 1, invited: 1 });
      expect((await search()).data).toEqual([]);
      const profile = `/api/v2/users/${user.id}`;
      await expectErrorResponse(await request(profile, { headers }), 404);

      await expectSuccessResponse(await save(path, "PATCH", memberships, { status: "active" }), 200, memberships);
      expect((await search()).data).toEqual(detail.included);
      expect((await read(profile)).data).toEqual(detail.included[0]);
      const directory = await read("/api/v2/users");
      expect(directory.data.map((entry: { id: string }) => entry.id).sort()).toEqual([seed.userId, user.id].sort());

      await expectNoContent(await request(path, { headers, method: "DELETE" }));
      expect((await search()).data).toEqual([]);
      await expectErrorResponse(await request(profile, { headers }), 404);
    } finally {
      await db.delete(users).where(eq(users.email, email));
    }
  });

  it("preserves the last owner's access until handover, then anonymizes the account and revokes its token", async () => {
    const path = `/api/v2/users/${seed.userId}`;
    const email = `new-${seed.suffix}@example.test`;
    const successor = seedOrg("successor");
    await persistSeed(successor);
    try {
      const next = jsonHeaders(successor.token);
      await expectErrorResponse(await request(org, { headers: next }), 404);
      await expectErrorResponse(await request(path, { headers: next }), 404);
      expect((await read(`/api/v2/users?q=${seed.username}`, next)).data).toEqual([]);
      const membership = `orgmem-successor-${seed.suffix}`;
      await db.insert(organizationMemberships).values({
        id: membership,
        orgId: seed.orgId,
        userId: successor.userId,
        role: "member",
        status: "active",
      });
      const updated = await expectSuccessResponse(await save(path, "PATCH", "users", { email }), 200, "users");
      expect(updated.attributes["email"]).toBe(email);

      const remove = () => request(path, { method: "DELETE", headers });
      await expectErrorResponse(await remove(), 422);
      expect((await read(path)).data.attributes.email).toBe(email);
      await expectSuccessResponse(
        await save(`/api/v2/${memberships}/${membership}`, "PATCH", memberships, { role: "owner" }),
        200,
        memberships,
      );

      await expectNoContent(await remove());
      await expectErrorResponse(await request("/api/v2/account/details", { headers }), 401);
      const remaining = await request(`${org}/${memberships}`, { headers: next });
      expect(remaining.status).toBe(200);
      expect((await remaining.json()).data).toMatchObject([{ id: membership, attributes: { role: "owner" } }]);
      const deleted = await db.query.users.findFirst({ where: eq(users.id, seed.userId) });
      expect(deleted).toMatchObject({ email: null, deletedAt: expect.any(Number), isSuspended: true });
      expect(deleted?.username).not.toBe(seed.username);
      expect(await db.query.apiTokens.findFirst({ where: eq(apiTokens.userId, seed.userId) })).toBeUndefined();

      // The tombstone must stay out of directory searches even for a site admin.
      await db.update(users).set({ isSiteAdmin: true }).where(eq(users.id, successor.userId));
      await expectErrorResponse(await request(path, { headers: next }), 404);
      expect((await read(`/api/v2/users?q=${deleted?.username}`, next)).data).toEqual([]);
    } finally {
      await cleanupSeed(successor);
    }
  });

  it("honors an issued team token until its requested expiry and rejects it at the boundary", async () => {
    const teamId = `team-${seed.suffix}`;
    await db.insert(teams).values({ id: teamId, orgId: seed.orgId, name: "Build" });
    const now = Date.now();
    const expires = now + 1_000;
    try {
      setSystemTime(now);
      const issued = await expectSuccessResponse(
        await save(`/api/v2/teams/${teamId}/authentication-tokens`, "POST", "authentication-tokens", {
          description: "Temporary build",
          "expired-at": new Date(expires).toISOString(),
        }),
        201,
        "authentication-tokens",
      );
      const identity = () =>
        request("/api/v2/account/details", { headers: jsonHeaders(String(issued.attributes["token"])) });
      setSystemTime(expires - 1);
      const account = await expectSuccessResponse(await identity(), 200, "users");
      expect(account.relationships?.["authenticated-resource"]).toMatchObject({ data: { id: teamId, type: "teams" } });
      setSystemTime(expires);
      await expectErrorResponse(await identity(), 401);
    } finally {
      setSystemTime();
    }
  });
});
