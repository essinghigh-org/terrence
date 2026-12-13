import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { apiTokens, teams } from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import {
  cleanupSeed,
  expectCollection,
  expectErrorResponse,
  expectNoContent,
  expectSuccessResponse,
  jsonHeaders,
  type OrgSeed,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("TFE legacy and modern team tokens", () => {
  let seed: OrgSeed;
  let teamId: string;
  let legacy: string;
  let modern: string;
  const type = "authentication-tokens";

  beforeEach(async () => {
    seed = seedOrg("team-auth");
    await persistSeed(seed);
    teamId = `team-${seed.suffix}`;
    await db.insert(teams).values({ id: teamId, orgId: seed.orgId, name: "Deployments" });
    legacy = `/api/v2/teams/${teamId}/authentication-token`;
    modern = `${legacy}s`;
  });
  afterEach(() => cleanupSeed(seed));

  const send = (path: string, method = "GET", attributes?: Record<string, unknown>) =>
    request(path, {
      method,
      headers: jsonHeaders(seed.token),
      ...(attributes && { body: JSON.stringify({ data: { type, attributes } }) }),
    });
  const create = async (description?: string) => {
    const response = description ? await send(modern, "POST", { description }) : await send(legacy, "POST");
    const resource = await expectSuccessResponse(response, 201, type);
    const secret = resource.attributes["token"];
    if (typeof secret !== "string" || !secret) throw new Error("Team token response omitted its secret");
    return { id: resource.id, secret };
  };
  const list = async () => {
    const response = await send(modern);
    expect(response.status).toBe(200);
    const items = expectCollection(await response.json(), type);
    for (const item of items) expect(item.attributes["token"]).toBeUndefined();
    return items;
  };
  const identity = async (secret: string, valid: boolean) => {
    const response = await request("/api/v2/account/details", { headers: jsonHeaders(secret) });
    if (!valid) return expectErrorResponse(response, 401);
    const account = await expectSuccessResponse(response, 200, "users");
    expect(account.relationships?.["authenticated-resource"]).toMatchObject({ data: { type: "teams", id: teamId } });
  };

  // Regression: d1c5790
  it("rotates only the legacy credential and independently revokes modern tokens by either ID route", async () => {
    const first = await create();
    const build = await create("Build");
    // Give these credentials distinct creation times even on fast databases.
    await db
      .update(apiTokens)
      .set({ createdAt: Date.now() - 1000 })
      .where(eq(apiTokens.id, build.id));
    const start = Date.now();
    const deploy = await create("Deploy");
    const end = Date.now();
    await identity(first.secret, true);
    const replacement = await create();
    expect(replacement.id).not.toBe(first.id);
    expect(replacement.secret).toStartWith("team-tok-");
    await identity(first.secret, false);
    await identity(replacement.secret, true);
    const current = await expectSuccessResponse(await send(legacy), 200, type);
    expect(current.id).toBe(replacement.id);
    expect(current.attributes["token"]).toBeUndefined();

    const items = await list();
    expect(items.map(({ id }) => id)).toEqual([deploy.id, build.id]);
    for (const item of items) expect(item.attributes["expired-at"]).toBeString();
    const expiration = Date.parse(String(items[0]?.attributes["expired-at"]));
    const twoYears = 730 * 86_400_000;
    expect(expiration).toBeGreaterThanOrEqual(start + twoYears);
    expect(expiration).toBeLessThanOrEqual(end + twoYears);
    for (const token of [build, deploy, replacement]) {
      const metadata = await expectSuccessResponse(await send(`/api/v2/authentication-tokens/${token.id}`), 200, type);
      expect(metadata.id).toBe(token.id);
      expect(metadata.attributes["token"]).toBeNull();
      await identity(token.secret, true);
    }
    await expectErrorResponse(await send(`/api/v2/authentication-tokens/${replacement.id}`, "DELETE"), 404);
    await expectNoContent(await send(`${modern}/${replacement.id}`, "DELETE"));
    await expectNoContent(await send(`${modern}/${build.id}`, "DELETE"));
    await identity(build.secret, false);
    await identity(deploy.secret, true);
    await expectNoContent(await send(`/api/v2/authentication-tokens/${deploy.id}`, "DELETE"));
    await identity(deploy.secret, false);
    expect(await list()).toEqual([]);
    await identity(replacement.secret, true);
    await expectNoContent(await send(legacy, "DELETE"));
    await identity(replacement.secret, false);
    await expectErrorResponse(await send(legacy), 404);
  });

  for (const action of ["rotation", "deletion"]) {
    // Regression: 9c6af93
    it(`recognizes a non-expiring pre-upgrade credential during legacy ${action}`, async () => {
      const legacyToken = await create();
      const modernToken = await create("Deployment");
      // Rows issued before the discriminator was added defaulted to legacy=false.
      const id = crypto.randomUUID();
      const secret = crypto.randomUUID();
      await db.insert(apiTokens).values({
        id,
        teamId,
        orgId: seed.orgId,
        token: hashAuthenticationToken(secret),
        description: "Pre-upgrade team token",
        legacy: false,
        expiresAt: null,
      });
      expect((await list()).map((item) => item.id)).toEqual([modernToken.id]);
      await expectErrorResponse(await send(`/api/v2/authentication-tokens/${id}`, "DELETE"), 404);
      await expectNoContent(await send(`${modern}/${id}`, "DELETE"));
      await identity(secret, true);
      await identity(legacyToken.secret, true);
      if (action === "rotation") {
        const rotated = await create();
        await identity(rotated.secret, true);
      } else {
        await expectNoContent(await send(legacy, "DELETE"));
      }
      await identity(secret, false);
      await identity(legacyToken.secret, false);
      await identity(modernToken.secret, true);
      const remaining = await db.query.apiTokens.findMany({ where: eq(apiTokens.teamId, teamId) });
      expect(remaining.map((item) => item.legacy).sort()).toEqual(action === "rotation" ? [false, true] : [false]);
    });
  }

  it("honors explicit expiry and rejects invalid dates or duplicate descriptions", async () => {
    const expires = new Date(Date.now() + 86_400_000).toISOString();
    const issue = (attributes: Record<string, unknown>) => send(modern, "POST", attributes);
    const issued = await expectSuccessResponse(
      await issue({ description: "Temporary", "expired-at": expires }),
      201,
      type,
    );
    expect(issued.attributes["expired-at"]).toBe(expires);
    await expectErrorResponse(await issue({ description: "Temporary" }), 409);
    await expectErrorResponse(await issue({}), 422);
    for (const invalid of ["not-a-date", new Date(Date.now() - 1000).toISOString()]) {
      await expectErrorResponse(await issue({ description: "Invalid", "expired-at": invalid }), 422);
    }
    expect((await list()).map(({ id }) => id)).toEqual([issued.id]);
  });
});
