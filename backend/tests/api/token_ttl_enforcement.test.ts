import { afterAll, expect, it } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq, inArray } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, organizationMemberships, organizations, users } from "../../src/db/schema";

const hour = 60 * 60 * 1000;
const userIds: string[] = [];
const orgIds: string[] = [];

afterAll(async () => {
  await db.delete(organizations).where(inArray(organizations.id, orgIds));
  await db.delete(users).where(inArray(users.id, userIds));
});

async function createOwner() {
  const suffix = crypto.randomUUID();
  const userId = `user-${suffix}`;
  const orgId = `org-${suffix}`;
  const orgName = `ttlp-org-${suffix}`;
  const auth = `user-token-${suffix}`;

  const request = (path: string, method = "GET", body?: unknown) =>
    app.handle(
      new Request(`http://terrence.test${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${auth}`,
          ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
        },
        body: body === undefined ? null : JSON.stringify(body),
      }),
    );

  userIds.push(userId);
  orgIds.push(orgId);
  await db.insert(users).values({ id: userId, username: userId, passwordHash: "unused" });
  await db.insert(organizations).values({ id: orgId, name: orgName });
  await db.insert(organizationMemberships).values({ id: crypto.randomUUID(), userId, orgId, role: "owner" });
  await db.insert(apiTokens).values({ id: crypto.randomUUID(), token: hashAuthenticationToken(auth), userId });
  const policyPath = `/api/v2/organizations/${orgName}/token-ttl-policies`;

  const setPolicy = async (type: string, max: number) => {
    const response = await request(policyPath, "PATCH", {
      data: { attributes: { "token-ttl-policies": [{ "token-type": type, "max-ttl-ms": max }] } },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject([
      { attributes: { "token-type": type || "organization", "max-ttl-ms": max } },
    ]);
  };

  return { request, setPolicy, orgId, orgName, userId, policyPath };
}

it("caps default organization token lifetimes and preserves the current token if rotation is forbidden", async () => {
  const { request, setPolicy, orgId, orgName, policyPath } = await createOwner();
  const orgTokenPath = `/api/v2/organizations/${orgName}/authentication-token`;
  const twoYears = 2 * 365 * 24 * hour;
  let currentId = "";
  for (const cap of [twoYears * 2, hour]) {
    await setPolicy("", cap);
    const lifetime = Math.min(cap, twoYears);
    const issuedAfter = Date.now();
    const rotated = await request(orgTokenPath, "POST");
    expect(rotated.status).toBe(201);
    const { data } = await rotated.json();
    expect(data.id).not.toBe(currentId);
    currentId = data.id;
    const expiry = Date.parse(data.attributes["expired-at"]);
    expect(expiry).toBeGreaterThanOrEqual(issuedAfter + lifetime);
    expect(expiry).toBeLessThanOrEqual(Date.now() + lifetime);
    // Team tokens share the organization ID, so look up the specific credential issued here.
    const stored = await db.query.apiTokens.findFirst({ where: eq(apiTokens.id, currentId) });
    expect(stored).toMatchObject({ orgId, teamId: null, expiresAt: expiry });
  }

  await setPolicy("", 0);
  const invalid = await request(policyPath, "PATCH", {
    data: { attributes: { "token-ttl-policies": [{ "token-type": "arbitrary-namespace", "max-ttl-ms": hour }] } },
  });
  expect(invalid.status).toBe(422);
  const denied = await request(orgTokenPath, "POST");
  expect(denied.status).toBe(403);
  expect((await denied.json()).errors[0].detail).toContain("forbids");
  const existing = await request(orgTokenPath);
  expect(existing.status).toBe(200);
  expect((await existing.json()).data.id).toBe(currentId);
});

it("caps team tokens and keeps legacy rotation independent when new team tokens are forbidden", async () => {
  const { request, setPolicy, orgName } = await createOwner();
  const teamRes = await request(`/api/v2/organizations/${orgName}/teams`, "POST", {
    data: { attributes: { name: "ttlp-team" } },
  });
  expect(teamRes.status).toBe(201);
  const teamId = ((await teamRes.json()) as { data: { id: string } }).data.id;

  const mint = () =>
    request(`/api/v2/teams/${teamId}/authentication-tokens`, "POST", {
      data: { attributes: { description: "ttlp-team-token" } },
    });
  await setPolicy("team", hour);
  const issuedAfter = Date.now();
  const minted = await mint();
  expect(minted.status).toBe(201);
  const expiry = Date.parse((await minted.json()).data.attributes["expired-at"]);
  expect(expiry).toBeGreaterThanOrEqual(issuedAfter + hour);
  expect(expiry).toBeLessThanOrEqual(Date.now() + hour);

  await setPolicy("team", 0);
  expect((await mint()).status).toBe(403);
  const legacy = await request(`/api/v2/teams/${teamId}/authentication-token`, "POST");
  expect(legacy.status).toBe(201);
});

it("keeps personal token creation outside the organization policy", async () => {
  const { request, setPolicy, userId } = await createOwner();
  await setPolicy("user", 0);
  const res = await request(`/api/v2/users/${userId}/authentication-tokens`, "POST", {
    data: { attributes: { description: "ttlp-user-token" } },
  });
  expect(res.status).toBe(201);
});
