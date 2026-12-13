import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../src/db";
import { organizations, users } from "../../src/db/schema";
import {
  cleanupSeed,
  expectCollection,
  expectErrorResponse,
  expectNoContent,
  expectPaginationMeta,
  expectSelfLink,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("remote-workflow organizations and users contract", () => {
  const seed = seedOrg("org");
  const headers = jsonHeaders(seed.token);
  const extraOrgName = `extra-${seed.suffix}`;
  const memberUsername = `member-${seed.suffix}`;
  const memberId = `member-user-${seed.suffix}`;
  const noEmailMemberId = `no-email-member-${seed.suffix}`;

  const orgs = "/api/v2/organizations";
  const org = `${orgs}/${seed.orgName}`;
  const memberships = `${org}/organization-memberships`;
  const save = (method: string, path: string, type: string, attributes: object) =>
    request(path, {
      method,
      headers,
      body: JSON.stringify({ data: { type, attributes } }),
    });
  const list = async (path: string, type: string) => {
    const response = await request(`${path}?page[number]=1&page[size]=10`, { headers });
    expect(response.status).toBe(200);
    const body = await response.json();
    const items = expectCollection(body, type);
    expectPaginationMeta(body);
    expect(body.meta.pagination).toMatchObject({ "current-page": 1, "page-size": 10, "total-count": items.length });
    return items.map((item) => item.id).sort();
  };

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(users).values([
      { id: memberId, username: memberUsername, email: `${memberUsername}@example.com`, passwordHash: "unused" },
      { id: noEmailMemberId, username: noEmailMemberId, passwordHash: "unused" },
    ]);
  });

  afterAll(async () => {
    await db.delete(users).where(inArray(users.id, [memberId, noEmailMemberId]));
    await db.delete(organizations).where(eq(organizations.name, extraOrgName));
    await cleanupSeed(seed);
  });

  it("creates, lists and deletes an organization without affecting the owner's other organization", async () => {
    const path = `${orgs}/${extraOrgName}`;
    const created = await expectSuccessResponse(
      await save("POST", orgs, "organizations", {
        name: extraOrgName,
        email: "owner@example.com",
      }),
      201,
      "organizations",
    );
    expect(created.id).toBe(extraOrgName);
    expect(created.attributes).toMatchObject({
      name: extraOrgName,
      email: "owner@example.com",
      "external-id": expect.stringMatching(/.+/),
      "collaborator-auth-policy": "password",
      "cost-estimation-enabled": false,
      "default-execution-mode": "remote",
      "user-tokens-enabled": true,
      permissions: {
        "can-update": true,
        "can-destroy": true,
        "can-manage-workspaces": true,
        "can-update-organization-access": true,
      },
    });
    expect(created.relationships?.["entitlement-set"]).toMatchObject({ links: { related: `${path}/entitlement-set` } });
    expectSelfLink(created, path);
    expect(await list(orgs, "organizations")).toEqual([seed.orgName, extraOrgName].sort());
    await expectNoContent(await request(path, { method: "DELETE", headers }));
    await expectErrorResponse(await request(path, { headers }), 404);
    expect(await list(orgs, "organizations")).toEqual([seed.orgName]);
  });

  it("persists a contact email change without changing the organization ID", async () => {
    const email = "new-owner@example.com";
    const updated = await expectSuccessResponse(
      await save("PATCH", org, "organizations", { email }),
      200,
      "organizations",
    );
    const shown = await expectSuccessResponse(await request(org, { headers }), 200, "organizations");
    for (const resource of [updated, shown]) {
      expect(resource).toMatchObject({
        id: seed.orgName,
        attributes: { name: seed.orgName, email, "external-id": seed.orgId, permissions: { "can-update": true } },
      });
      expectSelfLink(resource, org);
    }
  });

  it("adds an existing user by email and removes the membership from both organization lists", async () => {
    const email = `${memberUsername}@example.com`;
    const created = await expectSuccessResponse(
      await save("POST", memberships, "organization-memberships", { email }),
      201,
      "organization-memberships",
    );
    expect(created).toMatchObject({
      attributes: { status: "active", role: "member", username: memberUsername },
      relationships: {
        user: { data: { id: memberId, type: "users" } },
        organization: { data: { id: seed.orgName, type: "organizations" } },
      },
    });
    expect(await list(memberships, "organization-memberships")).toEqual([seed.membershipId, created.id].sort());
    expect(await list(`${org}/users`, "users")).toEqual([seed.userId, memberId].sort());
    const path = `/api/v2/organization-memberships/${created.id}`;
    await expectNoContent(await request(path, { method: "DELETE", headers }));
    await expectErrorResponse(await request(path, { headers }), 404);
    expect(await list(memberships, "organization-memberships")).toEqual([seed.membershipId]);
    expect(await list(`${org}/users`, "users")).toEqual([seed.userId]);
  });

  it("rejects a missing membership target and an account without an email", async () => {
    for (const attrs of [{ username: noEmailMemberId }, {}]) {
      await expectErrorResponse(await save("POST", memberships, "organization-memberships", attrs), 422);
    }
    expect(await list(memberships, "organization-memberships")).toEqual([seed.membershipId]);
  });

  it("shows the current user", async () => {
    const resource = await expectSuccessResponse(
      await request(`/api/v2/users/${seed.userId}`, { headers }),
      200,
      "users",
    );
    expect(resource.id).toBe(seed.userId);
    expect(resource.attributes["username"]).toBe(seed.username);
    expect(resource.attributes["is-service-account"]).toBe(false);
    expect(resource.attributes["auth-method"]).toBe("password");
    expect(resource.attributes["avatar-url"]).toBeTypeOf("string");
    expect(resource.attributes["permissions"]).toMatchObject({
      "can-create-organizations": true,
      "can-change-email": true,
    });
    expectSelfLink(resource, `/api/v2/users/${seed.userId}`);
  });
});
