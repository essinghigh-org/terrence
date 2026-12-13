import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { agentPools, oauthClients, organizations } from "../../src/db/schema";
import {
  cleanupSeed,
  expectErrorResponse,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("OAuth client agent-pool relationship", () => {
  const seed = seedOrg("oauth-pool");
  const { suffix, orgId, orgName } = seed;
  const headers = jsonHeaders(seed.token);
  const otherOrgId = `org-oauth-pool-other-${suffix}`;
  const firstPoolId = `apool-oauth-first-${suffix}`;
  const secondPoolId = `apool-oauth-second-${suffix}`;
  const otherPoolId = `apool-oauth-other-${suffix}`;
  const collection = `/api/v2/organizations/${orgName}/oauth-clients`;
  const save = (path: string, method: string, fields: object) =>
    request(path, {
      method,
      headers,
      body: JSON.stringify({ data: { type: "oauth-clients", ...fields } }),
    });
  const pool = (id: string | null) => ({ "agent-pool": { data: id === null ? null : { id, type: "agent-pools" } } });
  const create = async (poolId: string | null) =>
    expectSuccessResponse(
      await save(collection, "POST", {
        attributes: { name: "Private GitLab", "service-provider": "gitlab_ee", "organization-scoped": true },
        relationships: pool(poolId),
      }),
      201,
      "oauth-clients",
    );
  const show = async (path: string) => expectSuccessResponse(await request(path, { headers }), 200, "oauth-clients");

  beforeEach(async () => {
    await persistSeed(seed);
    await db.insert(organizations).values({ id: otherOrgId, name: `other-${orgName}` });
    await db.insert(agentPools).values([
      { id: firstPoolId, orgId, name: "Private VCS pool" },
      { id: secondPoolId, orgId, name: "Replacement pool" },
      { id: otherPoolId, orgId: otherOrgId, name: "Other organization pool" },
    ]);
  });
  afterEach(async () => {
    await cleanupSeed(seed);
    await db.delete(organizations).where(eq(organizations.id, otherOrgId));
  });

  test("retains the pool through scope changes, then replaces and clears it", async () => {
    const created = await create(firstPoolId);
    const { id } = created;
    const path = `/api/v2/oauth-clients/${id}`;
    expect(created.attributes["organization-scoped"]).toBe(true);
    const original = {
      data: { id: firstPoolId, type: "agent-pools" },
      links: { related: `/api/v2/agent-pools/${firstPoolId}` },
    };
    expect(created.relationships?.["agent-pool"]).toEqual(original);
    for (const scoped of [false, true]) {
      const patched = await request(path, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ data: { attributes: { "organization-scoped": scoped } } }),
      });
      expect(patched.status).toBe(200);
      const refreshed = await show(path);
      expect(refreshed.attributes["organization-scoped"]).toBe(scoped);
      expect(refreshed.relationships?.["agent-pool"]).toEqual(original);
    }
    const stored = () =>
      db.query.oauthClients.findFirst({ where: eq(oauthClients.id, id), columns: { agentPoolId: true } });
    expect(await stored()).toEqual({ agentPoolId: firstPoolId });
    for (const poolId of [secondPoolId, null]) {
      const updated = await expectSuccessResponse(
        await save(path, "PATCH", { id, relationships: pool(poolId) }),
        200,
        "oauth-clients",
      );
      for (const resource of [updated, await show(path)]) {
        expect(resource.relationships?.["agent-pool"]).toEqual({
          data: poolId ? { id: poolId, type: "agent-pools" } : null,
          links: poolId ? { related: `/api/v2/agent-pools/${poolId}` } : {},
        });
      }
      expect(await stored()).toEqual({ agentPoolId: poolId });
    }
  });

  test("rejects malformed and cross-organization agent-pool references without partial updates", async () => {
    const malformed = await save(collection, "POST", {
      attributes: { name: "Malformed relationship", "service-provider": "gitlab_ee" },
      relationships: { "agent-pool": { data: { id: firstPoolId, type: "workspaces" } } },
    });
    await expectErrorResponse(malformed, 422);
    expect(
      await db.query.oauthClients.findMany({ where: eq(oauthClients.orgId, orgId), columns: { id: true } }),
    ).toEqual([]);

    const { id } = await create(null);
    const path = `/api/v2/oauth-clients/${id}`;
    const invalid = await save(path, "PATCH", {
      id,
      attributes: { name: "Must not be persisted" },
      relationships: pool(otherPoolId),
    });
    await expectErrorResponse(invalid, 422);
    expect(await show(path)).toMatchObject({
      attributes: { name: "Private GitLab" },
      relationships: { "agent-pool": { data: null } },
    });
    expect(
      await db.query.oauthClients.findFirst({
        where: eq(oauthClients.id, id),
        columns: { name: true, agentPoolId: true },
      }),
    ).toEqual({ name: "Private GitLab", agentPoolId: null });
  });
});
