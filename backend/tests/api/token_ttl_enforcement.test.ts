import { afterAll, expect, it } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq, inArray } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, organizationMemberships, organizations, orgTokenTTLPolicies, users } from "../../src/db/schema";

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

  const patchPolicies = (policies: { "token-type": string; "max-ttl-ms": number }[]) =>
    request(policyPath, "PATCH", {
      data: { type: "organization-token-ttl-policies", attributes: { "token-ttl-policies": policies } },
    });
  const setPolicy = async (type: string, max: number) => {
    const response = await patchPolicies([{ "token-type": type, "max-ttl-ms": max }]);
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject([
      { attributes: { "token-type": type || "organization", "max-ttl-ms": max } },
    ]);
  };

  return { request, setPolicy, patchPolicies, orgId, orgName, userId, policyPath };
}

it("keeps agent and legacy team limits through provider policy updates and the two-year reset", async () => {
  const { request, patchPolicies, policyPath, orgName, orgId } = await createOwner();
  const orgPath = `/api/v2/organizations/${orgName}`;
  const initial = await patchPolicies([
    { "token-type": "agent_pool", "max-ttl-ms": 0 },
    { "token-type": "team-legacy", "max-ttl-ms": 0 },
  ]);
  expect(initial.status).toBe(200);
  const retained = (await initial.json()).data;
  expect(retained).toHaveLength(2);
  // Existing rows can use wire names instead of the canonical storage names.
  await db.insert(orgTokenTTLPolicies).values([
    { id: crypto.randomUUID(), orgId, tokenType: "organization", maxTtlMs: 0 },
    { id: crypto.randomUUID(), orgId, tokenType: "audit_trails", maxTtlMs: 0 },
  ]);

  const limits = [
    { "token-type": "organization", "max-ttl-ms": hour / 2 },
    { "token-type": "team", "max-ttl-ms": 21 * 24 * hour },
    { "token-type": "audit_trails", "max-ttl-ms": 180 * 24 * hour },
    { "token-type": "user", "max-ttl-ms": 5.5 * 365 * 24 * hour },
  ];
  // Destroying the provider resource sends another PATCH with two-year limits.
  const defaults = limits.map((limit) => ({ ...limit, "max-ttl-ms": 2 * 365 * 24 * hour }));
  for (const policies of [limits, defaults]) {
    const update = await patchPolicies(policies);
    expect(update.status).toBe(200);
    const saved = (await update.json()).data;
    expect(saved).toHaveLength(6);
    expect(saved).toEqual(expect.arrayContaining(retained));
    for (const attributes of policies) {
      expect(saved).toContainEqual(expect.objectContaining({ attributes: expect.objectContaining(attributes) }));
    }
    const read = await request(policyPath);
    expect(read.status).toBe(200);
    const listed = (await read.json()).data;
    expect(listed).toHaveLength(6);
    expect(listed).toEqual(expect.arrayContaining(saved));
  }

  const team = await request(`${orgPath}/teams`, "POST", { data: { attributes: { name: "ttlp-team" } } });
  expect(team.status).toBe(201);
  const legacyPath = `/api/v2/teams/${(await team.json()).data.id}/authentication-token`;
  const pool = await request(`${orgPath}/agent-pools`, "POST", { data: { attributes: { name: "ttlp-pool" } } });
  expect(pool.status).toBe(201);
  const agentPath = `/api/v2/agent-pools/${(await pool.json()).data.id}/authentication-tokens`;
  const mintAgent = () => request(agentPath, "POST", { data: { attributes: { description: "ttlp-agent" } } });
  expect((await request(legacyPath, "POST")).status).toBe(403);
  expect((await mintAgent()).status).toBe(403);

  const cleared = await patchPolicies([]);
  expect(cleared.status).toBe(200);
  expect((await cleared.json()).data).toEqual([]);
  expect((await request(legacyPath, "POST")).status).toBe(201);
  expect((await mintAgent()).status).toBe(201);
});

it("still replaces the whole set for a mixed request with four token types", async () => {
  const { setPolicy, patchPolicies } = await createOwner();
  await setPolicy("team-legacy", 0);
  const replaced = await patchPolicies([
    { "token-type": "organization", "max-ttl-ms": hour },
    { "token-type": "user", "max-ttl-ms": hour },
    { "token-type": "team", "max-ttl-ms": hour },
    { "token-type": "agent", "max-ttl-ms": hour },
  ]);
  expect(replaced.status).toBe(200);
  expect((await replaced.json()).data).toHaveLength(4);
});

it.each([
  ["organization", ""],
  ["audit-trails", "audit_trails"],
  ["agent_pool", "agent-pool"],
  ["team", "team"],
])('rejects duplicate TTL policies for "%s" and "%s" without replacing the existing set', async (first, second) => {
  const { request, patchPolicies, setPolicy, policyPath } = await createOwner();
  await setPolicy("user", hour);
  const before = await (await request(policyPath)).json();
  const response = await patchPolicies([
    { "token-type": first, "max-ttl-ms": hour },
    { "token-type": second, "max-ttl-ms": 0 },
  ]);
  expect(response.status).toBe(422);
  expect((await response.json()).errors[0].detail).toContain("duplicate");
  expect(await (await request(policyPath)).json()).toEqual(before);
});

it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER])(
  "rejects invalid or unrepresentable TTL %d without replacing the existing set",
  async (invalid) => {
    const { request, patchPolicies, setPolicy, policyPath } = await createOwner();
    await setPolicy("team", 0);
    const before = await (await request(policyPath)).json();
    const response = await patchPolicies([
      { "token-type": "team", "max-ttl-ms": hour },
      { "token-type": "organization", "max-ttl-ms": invalid },
    ]);
    expect(response.status).toBe(422);
    expect(await (await request(policyPath)).json()).toEqual(before);
  },
);

it("can still issue an organization token under a previously stored limit beyond the date range", async () => {
  const { request, orgId } = await createOwner();
  await db.insert(orgTokenTTLPolicies).values({
    id: crypto.randomUUID(),
    orgId,
    tokenType: "",
    maxTtlMs: Number.MAX_SAFE_INTEGER,
  });
  const minted = await request("/api/v2/tokens", "POST", {
    data: {
      type: "authentication-tokens",
      attributes: { description: "organization automation" },
      relationships: { organization: { data: { type: "organizations", id: orgId } } },
    },
  });
  expect(minted.status).toBe(201);
  expect((await minted.json()).data.attributes["expired-at"]).toBe("+275760-09-13T00:00:00.000Z");
});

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
