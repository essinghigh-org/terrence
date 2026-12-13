import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { asc, eq, inArray } from "drizzle-orm";
import { db } from "../../src/db";
import {
  apiIdempotencyKeys,
  apiTokens,
  configurationVersions,
  organizationMemberships,
  stateVersions,
  users,
  workspaces,
} from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import {
  cleanupSeed,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("remote write idempotency contract", () => {
  const seed = seedOrg("idempotency");
  const workspaceId = `ws-${seed.suffix}`;
  const workspace = `/api/v2/workspaces/${workspaceId}`;
  const other = seedOrg("idempotency-other");

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(users).values({ id: other.userId, username: other.username, passwordHash: "unused" });
    await db
      .insert(apiTokens)
      .values({ id: other.tokenId, token: hashAuthenticationToken(other.token), userId: other.userId });
    await db.insert(organizationMemberships).values({
      id: other.membershipId,
      userId: other.userId,
      orgId: seed.orgId,
      role: "owner",
    });
    await db.insert(workspaces).values({ id: workspaceId, name: "idempotency", orgId: seed.orgId });
    const lock = await request(`${workspace}/actions/lock`, { method: "POST", headers: jsonHeaders(seed.token) });
    expect(lock.status).toBe(200);
  });

  afterAll(async () => {
    const scopes = ["configuration-versions", "state-versions", "state-versions-upload"];
    await db.delete(apiIdempotencyKeys).where(
      inArray(
        apiIdempotencyKeys.scope,
        scopes.map((scope) => `${scope}:${workspaceId}`),
      ),
    );
    await db.delete(apiTokens).where(eq(apiTokens.id, other.tokenId));
    await cleanupSeed(seed);
    await db.delete(users).where(eq(users.id, other.userId));
  });

  function post(path: string, key: string, body: unknown, token = seed.token) {
    return request(`${workspace}/${path}`, {
      method: "POST",
      headers: {
        ...jsonHeaders(token),
        "Idempotency-Key": key,
        ...(path.endsWith("/upload") ? { "Content-Type": "application/json" } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async function expectReplay(response: Response, original: { id: string; type: string }) {
    const replay = await expectSuccessResponse(response, 201, original.type);
    expect(replay.id).toBe(original.id);
    expect(response.headers.get("Idempotency-Replayed")).toBe("true");
  }

  test("replays equivalent configuration writes but refuses changes to the body or caller", async () => {
    const path = "configuration-versions";
    const key = `create-cv-${seed.suffix}`;
    const body = { data: { type: path, attributes: { source: "tfe-api", speculative: false } } };
    const reordered = { data: { attributes: { speculative: false, source: "tfe-api" }, type: path } };
    const changed = { data: { type: path, attributes: { ...body.data.attributes, source: "github" } } };

    const first = await expectSuccessResponse(await post(path, key, body), 201, path);
    await expectReplay(await post(path, key, body), first);
    await expectReplay(await post(path, key, reordered), first);
    for (const conflict of [await post(path, key, changed), await post(path, key, body, other.token)]) {
      expect(conflict.status).toBe(409);
      expect((await conflict.json()).errors[0].detail).toContain("Idempotency-Key");
    }
    expect(
      await db
        .select({ id: configurationVersions.id })
        .from(configurationVersions)
        .where(eq(configurationVersions.workspaceId, workspaceId)),
    ).toEqual([{ id: first.id }]);

    const next = await expectSuccessResponse(await post(path, `new-${key}`, body), 201, path);
    expect(next.id).not.toBe(first.id);
  });

  test("replays inline writes and raw imports even after a later serial commits", async () => {
    const path = "state-versions";
    const original = { version: 4, serial: 1, lineage: `lineage-${seed.suffix}`, resources: [] };
    const state = JSON.stringify(original);
    const inline = () =>
      post(path, `state-${seed.suffix}`, {
        data: { type: path, attributes: { serial: 1, state, md5: createHash("md5").update(state).digest("hex") } },
      });
    const upload = () => post(`${path}/upload`, `raw-state-${seed.suffix}`, { ...original, serial: 2 });

    const first = await expectSuccessResponse(await inline(), 201, path);
    await expectReplay(await inline(), first);
    const second = await expectSuccessResponse(await upload(), 201, path);
    await expectReplay(await upload(), second);
    await expectReplay(await inline(), first);
    const committed = await db
      .select({ id: stateVersions.id, serial: stateVersions.serial })
      .from(stateVersions)
      .where(eq(stateVersions.workspaceId, workspaceId))
      .orderBy(asc(stateVersions.serial));
    expect(committed).toEqual([
      { id: first.id, serial: 1 },
      { id: second.id, serial: 2 },
    ]);
  });
});
