import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fc from "fast-check";
import { app } from "../../src/app";
import { db } from "../../src/db";
import {
  identityLinks,
  scimGroupMemberships,
  scimGroups,
  scimSettings,
  scimTokens,
  scimUserIdentities,
  users,
} from "../../src/db/schema";
import { eq, inArray, sql } from "drizzle-orm";
import { hashAuthenticationToken } from "../../src/lib/token-service";

const suffix = crypto.randomUUID();
const tokenId = `scim-security-token-${suffix}`;
const scimToken = `scim-security-${suffix}`;
const mixedUserId = `scim-mixed-user-${suffix}`;
const omittedActiveUserId = `scim-omitted-active-user-${suffix}`;
const directoryRows = Array.from({ length: 205 }, (_, index) => {
  const number = String(index).padStart(3, "0");
  return {
    userId: `scim-directory-user-${suffix}-${number}`,
    identityId: `scim-directory-identity-${suffix}-${number}`,
    username: `scim-directory-${suffix}-${number}`,
    email: `scim-directory-${suffix}-${number}@example.com`,
  };
});
const groupRows = Array.from({ length: 3 }, (_, index) => ({
  id: `scim-security-group-${suffix}-${index}`,
  name: `SCIM Security Group ${suffix} ${index}`,
}));
const allUserIds = [mixedUserId, omittedActiveUserId, ...directoryRows.map((row) => row.userId)];
const allGroupIds = groupRows.map((row) => row.id);
let previousScimSettings: typeof scimSettings.$inferSelect | undefined;

function request(method: string, path: string, body?: unknown): Promise<Response> {
  return app.handle(
    new Request(`http://terrence.test${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${scimToken}`,
        ...(body === undefined ? {} : { "Content-Type": "application/scim+json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

beforeAll(async () => {
  await db.delete(scimTokens).where(eq(scimTokens.description, "SCIM security regression tests"));
  previousScimSettings = await db.query.scimSettings.findFirst({ where: eq(scimSettings.id, "scim") });
  const now = Date.now();
  await db
    .insert(scimSettings)
    .values({
      id: "scim",
      enabled: true,
      paused: false,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: scimSettings.id,
      set: { enabled: true, paused: false, updatedAt: now },
    });
  await db.insert(scimTokens).values({
    id: tokenId,
    tokenHash: hashAuthenticationToken(scimToken),
    description: "SCIM security regression tests",
    createdAt: now,
    expiresAt: now + 86_400_000,
  });
  await db.insert(users).values([
    {
      id: mixedUserId,
      username: `scim-mixed-account-${suffix}`,
      email: `MiXeD-${suffix}@Example.COM`,
      passwordHash: "unused",
    },
    {
      id: omittedActiveUserId,
      username: `scim-omitted-active-account-${suffix}`,
      email: `scim-omitted-active-${suffix}@example.com`,
      passwordHash: "unused",
      isSuspended: true,
    },
    ...directoryRows.map((row) => ({
      id: row.userId,
      username: row.username,
      email: row.email,
      passwordHash: "unused",
    })),
  ]);
  await db.insert(scimUserIdentities).values([
    ...directoryRows.map((row) => ({
      id: row.identityId,
      userId: row.userId,
      username: row.username,
      externalId: `external-${row.userId}`,
      createdAt: now,
      updatedAt: now,
    })),
  ]);
  await db.insert(scimGroups).values(
    groupRows.map((group) => ({
      ...group,
      createdAt: now,
      updatedAt: now,
    })),
  );
});

afterAll(async () => {
  await db.delete(scimGroupMemberships).where(inArray(scimGroupMemberships.groupId, allGroupIds));
  await db.delete(scimGroups).where(inArray(scimGroups.id, allGroupIds));
  await db.delete(identityLinks).where(inArray(identityLinks.userId, allUserIds));
  await db.delete(scimUserIdentities).where(inArray(scimUserIdentities.userId, allUserIds));
  await db.delete(scimTokens).where(eq(scimTokens.id, tokenId));
  await db.delete(users).where(inArray(users.id, allUserIds));
  if (previousScimSettings === undefined) {
    await db.delete(scimSettings).where(eq(scimSettings.id, "scim"));
  } else {
    await db
      .update(scimSettings)
      .set({
        enabled: previousScimSettings.enabled,
        paused: previousScimSettings.paused,
        siteAdminGroupScimId: previousScimSettings.siteAdminGroupScimId,
        updatedAt: previousScimSettings.updatedAt,
      })
      .where(eq(scimSettings.id, previousScimSettings.id));
  }
});

// Regression: d5f5a38
test("SCIM reuses mixed-case email identities and persists active across encodings (#546)", async () => {
  const created = await request("POST", "/scim/v2/Users", {
    userName: `scim-managed-${suffix}`,
    emails: [{ value: `MIXED-${suffix}@EXAMPLE.com`, primary: true }],
    active: "False",
  });
  expect(created.status).toBe(201);
  const createdResource = await created.json();
  expect(createdResource.active).toBeFalse();
  expect(createdResource.id).toStartWith("scimuser-");

  const matchingUsers = await db
    .select()
    .from(users)
    .where(sql`lower(${users.email}) = lower(${`MiXeD-${suffix}@Example.COM`})`);
  expect(matchingUsers).toHaveLength(1);
  expect(matchingUsers[0]?.id).toBe(mixedUserId);
  expect(matchingUsers[0]?.isSuspended).toBeTrue();

  const identityId = createdResource.id as string;
  const reactivated = await request("PUT", `/scim/v2/Users/${identityId}`, {
    userName: `scim-managed-${suffix}`,
    emails: [{ value: `mixed-${suffix}@example.com`, primary: true }],
    active: "True",
  });
  expect(reactivated.status).toBe(200);
  expect((await reactivated.json()).active).toBeTrue();

  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.constantFrom("boolean", "text", "padded"), async (active, encoding) => {
      const text = active ? "True" : "False";
      const value = encoding === "boolean" ? active : encoding === "text" ? text : ` ${text.toUpperCase()}\t`;
      const patched = await request("PATCH", `/scim/v2/Users/${identityId}`, {
        schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
        Operations: [{ op: "replace", path: "active", value }],
      });
      expect(patched.status).toBe(200);
      expect((await patched.json()).active).toBe(active);
      expect((await db.query.users.findFirst({ where: eq(users.id, mixedUserId) }))?.isSuspended).toBe(!active);
    }),
    { seed: 546, numRuns: 10, examples: [[false, "text"]] },
  );
});

test("preserves an existing suspension when create omits active", async () => {
  const created = await request("POST", "/scim/v2/Users", {
    userName: `scim-omitted-active-${suffix}`,
    emails: [{ value: `SCIM-OMITTED-ACTIVE-${suffix}@EXAMPLE.COM`, primary: true }],
  });
  expect(created.status).toBe(201);
  expect((await created.json()).active).toBeFalse();
  expect((await db.query.users.findFirst({ where: eq(users.id, omittedActiveUserId) }))?.isSuspended).toBeTrue();
});

// Regression: d5f5a38
test("SCIM filters both resources before counting and paging (#546)", async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(...directoryRows), fc.constantFrom(...groupRows), async (user, group) => {
      for (const [path, filter, expected] of [
        ["Users", `userName eq "${user.username.toUpperCase()}"`, { id: user.identityId, userName: user.username }],
        ["Groups", `displayName eq "${group.name.toLowerCase()}"`, { id: group.id, displayName: group.name }],
      ] as const) {
        const response = await request("GET", `/scim/v2/${path}?filter=${encodeURIComponent(filter)}&count=1`);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          totalResults: 1,
          startIndex: 1,
          itemsPerPage: 1,
          Resources: [expected],
        });
      }
    }),
    { seed: 546, numRuns: 10 },
  );
  const invalidFilter = await request("GET", `/scim/v2/Users?filter=${encodeURIComponent('userName ne "someone"')}`);
  expect(invalidFilter.status).toBe(400);
  expect((await invalidFilter.json()).status).toBe("400");
});

// Regression: d5f5a38
test("SCIM pages preserve order and total, including empty and capped pages (#546)", async () => {
  const usersById = await db
    .select({ id: scimUserIdentities.id })
    .from(scimUserIdentities)
    .orderBy(scimUserIdentities.id);
  const groupsById = await db.select({ id: scimGroups.id }).from(scimGroups).orderBy(scimGroups.id);
  for (const [path, rows] of [
    ["Users", usersById],
    ["Groups", groupsById],
  ] as const) {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: rows.length + 1 }), fc.nat(250), async (startIndex, count) => {
        const response = await request("GET", `/scim/v2/${path}?startIndex=${startIndex}&count=${count}`);
        expect(response.status).toBe(200);
        const expected = rows.slice(startIndex - 1).slice(0, Math.min(200, count));
        const body = await response.json();
        expect(body).toMatchObject({ totalResults: rows.length, startIndex, itemsPerPage: expected.length });
        expect(body.Resources.map(({ id }: { id: string }) => id)).toEqual(expected.map((row) => row.id));
      }),
      {
        seed: 546,
        numRuns: 15,
        examples: [
          [1, 10000],
          [1, 0],
          [2, 1],
          [rows.length + 1, 2],
        ],
      },
    );
  }
});

test("SCIM group changes preserve untouched links and reject partial updates", async () => {
  const group = groupRows[0]!;
  const path = `/scim/v2/Groups/${group.id}`;
  const members = directoryRows.slice(0, 20).map((user) => ({ value: user.identityId }));
  const original = await request("PUT", path, { members });
  expect(original.status).toBe(200);
  const ids = async () =>
    (await db.query.scimGroupMemberships.findMany({ where: eq(scimGroupMemberships.groupId, group.id) }))
      .map((member) => member.id)
      .sort();
  const links = await ids();
  expect(links).toHaveLength(members.length);
  const invalid = await request("PATCH", path, {
    Operations: [
      { op: "replace", path: "displayName", value: "Uncommitted" },
      { op: "replace", path: "members", value: [{ value: "missing" }] },
    ],
  });
  expect(invalid.status).toBe(404);
  expect(await ids()).toEqual(links);

  await fc.assert(
    fc.asyncProperty(fc.shuffledSubarray(members), async (subset) => {
      const response = await request("PATCH", path, {
        Operations: [
          { op: "remove", path: "members", value: subset },
          { op: "add", path: "members", value: [...subset, ...subset] },
        ],
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.displayName).toBe(group.name);
      expect(body.members).toHaveLength(members.length);
      expect(await ids()).toEqual(links);
    }),
    { seed: 0x5c1, numRuns: 12, examples: [[members], [[]]] },
  );

  const responses = await Promise.all(
    members
      .slice(0, 2)
      .map((member) => request("PATCH", path, { Operations: [{ op: "remove", path: "members", value: [member] }] })),
  );
  for (const res of responses) expect(res.status).toBe(200);
  const expected = directoryRows.slice(2, 20).map((row) => ({ value: row.identityId, display: row.username }));
  const shown = await request("GET", path);
  const actual = (await shown.json()).members;
  expect(actual).toHaveLength(expected.length);
  expect(actual).toEqual(expect.arrayContaining(expected));
  const listed = await request("GET", `/scim/v2/Groups?filter=${encodeURIComponent(`id eq "${group.id}"`)}`);
  expect((await listed.json()).Resources[0].members).toEqual(actual);
});
