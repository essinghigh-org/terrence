import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { db } from "../../src/db";
import { auditLogs, stateVersions, workspaces } from "../../src/db/schema";
import {
  cleanupSeed,
  expectSuccessResponse,
  jsonHeaders,
  type OrgSeed,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

// Issues #690 (COR-03) and #703 (COR-04): the deferred-upload reservation
// lifecycle. Reservations bind serial, lineage and checksum at reserve time,
// record a SHA-256 artifact identity at finalize time, stay out of history
// listings while pending, and always leave the workspace recoverable through
// expiry, unlock or discard with an audit tombstone.
describe("state upload reservation lifecycle", () => {
  let seed: OrgSeed;
  let workspaceId: string;
  let headers: Record<string, string>;
  const lineage = "reservation-lineage";

  const stateForSerial = (serial: number, body = "resource"): string =>
    JSON.stringify({
      version: 4,
      terraform_version: "1.5.0",
      serial,
      lineage,
      outputs: { sample: { value: body, type: "string" } },
      resources: [],
    });
  const sha256 = (raw: string): string => createHash("sha256").update(raw).digest("hex");

  const reserve = async (serial: number, raw?: string): Promise<Response> => {
    const attributes: Record<string, unknown> = { serial, lineage };
    if (raw !== undefined) {
      attributes["state"] = raw;
      attributes["md5"] = createHash("md5").update(raw).digest("hex");
    }
    return request(`/api/v2/workspaces/${workspaceId}/state-versions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ data: { type: "state-versions", attributes } }),
    });
  };
  const put = async (id: string, body: string): Promise<Response> =>
    request(`/api/v2/state-versions/${id}/upload`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body,
    });

  beforeEach(async () => {
    seed = seedOrg("state-reservation");
    workspaceId = `workspace-${seed.suffix}`;
    headers = jsonHeaders(seed.token);
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: "state-reservation", orgId: seed.orgId });
    expect((await request(`/api/v2/workspaces/${workspaceId}/actions/lock`, { method: "POST", headers })).status).toBe(
      200,
    );
  });

  afterEach(async () => {
    await cleanupSeed(seed);
  });

  it("records the SHA-256 of inline, deferred and imported state and accepts only identical retries", async () => {
    const inlineRaw = stateForSerial(1);
    const inline = await expectSuccessResponse(await reserve(1, inlineRaw), 201, "state-versions");
    expect((await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, inline.id) }))?.uploadSha256).toBe(
      sha256(inlineRaw),
    );

    const deferredRaw = stateForSerial(2);
    const deferred = await expectSuccessResponse(await reserve(2), 201, "state-versions");
    expect(
      (await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, deferred.id) }))?.uploadSha256,
    ).toBeNull();
    expect((await put(deferred.id, deferredRaw)).status).toBe(200);
    expect((await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, deferred.id) }))?.uploadSha256).toBe(
      sha256(deferredRaw),
    );

    const importedRaw = stateForSerial(3);
    const imported = await request(`/api/v2/workspaces/${workspaceId}/state-versions/upload`, {
      method: "POST",
      headers,
      body: importedRaw,
    });
    expect(imported.status).toBe(201);
    const importedId = (await imported.json()).data.id as string;
    expect((await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, importedId) }))?.uploadSha256).toBe(
      sha256(importedRaw),
    );

    expect((await put(deferred.id, deferredRaw)).status).toBe(200);
    // Legacy row simulation: the digest column did not exist at finalize time.
    await db.update(stateVersions).set({ uploadSha256: null }).where(eq(stateVersions.id, deferred.id));
    expect((await put(deferred.id, deferredRaw)).status).toBe(200);
    expect((await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, deferred.id) }))?.uploadSha256).toBe(
      sha256(deferredRaw),
    );

    expect((await put(deferred.id, `${deferredRaw} `)).status).toBe(409);
    expect((await put(deferred.id, stateForSerial(2, "different"))).status).toBe(409);
    const download = await request(`/api/v2/state-versions/${deferred.id}/download`, { headers });
    expect(await download.text()).toBe(deferredRaw);
    const serialTwo = (
      await db.query.stateVersions.findMany({ where: eq(stateVersions.workspaceId, workspaceId) })
    ).filter((row) => row.serial === 2 && row.status === "finalized");
    expect(serialTwo).toHaveLength(1);
  });

  it("lists legacy and finalized states while keeping pending uploads private to their direct URL", async () => {
    const legacyId = `sv-legacy-${seed.suffix}`;
    await db.insert(stateVersions).values({
      id: legacyId,
      workspaceId,
      serial: 1,
      status: null,
      statePayload: null,
      createdAt: Date.now(),
    });
    const reserved = await expectSuccessResponse(await reserve(2), 201, "state-versions");
    const expectHistory = async (ids: string[]) => {
      for (const path of [
        `/api/v2/workspaces/${workspaceId}/state-versions`,
        `/api/v2/state-versions?filter[workspace][id]=${workspaceId}`,
      ]) {
        const listed = await request(path, { headers });
        expect(listed.status).toBe(200);
        const body = await listed.json();
        expect(body.data.map((entry: { id: string }) => entry.id)).toEqual(ids);
        expect(body.meta.pagination["total-count"]).toBe(ids.length);
      }
    };
    await expectHistory([legacyId]);
    const pending = await expectSuccessResponse(
      await request(`/api/v2/state-versions/${reserved.id}`, { headers }),
      200,
      "state-versions",
    );
    expect(pending.attributes).toMatchObject({ md5: null, size: null });
    expect((await put(reserved.id, stateForSerial(2))).status).toBe(200);
    await expectHistory([reserved.id, legacyId]);
  });

  it("recovers a killed client through unlock and re-reserve without moving the current serial", async () => {
    const original = await expectSuccessResponse(await reserve(1, stateForSerial(1)), 201, "state-versions");
    const raw = stateForSerial(2);
    const abandoned = await expectSuccessResponse(await reserve(2), 201, "state-versions");
    // The client dies here: no PUT ever arrives for the reservation.
    expect(
      (await request(`/api/v2/workspaces/${workspaceId}/actions/unlock`, { method: "POST", headers })).status,
    ).toBe(200);
    expect((await request(`/api/v2/workspaces/${workspaceId}/actions/lock`, { method: "POST", headers })).status).toBe(
      200,
    );
    const tombstone = await db.query.auditLogs.findFirst({
      where: eq(auditLogs.resourceId, abandoned.id),
      orderBy: [desc(auditLogs.createdAt), desc(auditLogs.id)],
    });
    expect(tombstone?.details).toMatchObject({ workspaceId, serial: 2, reason: "lock-changed" });

    const unchanged = await request(`/api/v2/workspaces/${workspaceId}/current-state-version`, { headers });
    expect((await expectSuccessResponse(unchanged, 200, "state-versions")).id).toBe(original.id);

    const retry = await expectSuccessResponse(await reserve(2), 201, "state-versions");
    expect(retry.id).not.toBe(abandoned.id);
    expect((await put(retry.id, raw)).status).toBe(200);
    const finalized = await db.query.stateVersions.findMany({ where: eq(stateVersions.workspaceId, workspaceId) });
    expect(finalized.filter((row) => row.serial === 2 && row.status === "finalized")).toHaveLength(1);
    const current = await request(`/api/v2/workspaces/${workspaceId}/current-state-version`, { headers });
    expect(
      ((await current.json()) as { data: { attributes: Record<string, unknown> } }).data.attributes["serial"],
    ).toBe(2);
  });

  it("rejects a PUT that arrives after expiry and lets the serial be reserved fresh", async () => {
    const raw = stateForSerial(1);
    const stale = await expectSuccessResponse(await reserve(1), 201, "state-versions");
    await db
      .update(stateVersions)
      .set({ uploadExpiresAt: Date.now() - 1 })
      .where(eq(stateVersions.id, stale.id));
    expect((await put(stale.id, raw)).status).toBe(409);
    const fresh = await expectSuccessResponse(await reserve(1), 201, "state-versions");
    expect((await put(fresh.id, raw)).status).toBe(200);
    expect((await put(stale.id, raw)).status).toBe(404);
    const latest = await db.query.stateVersions.findFirst({
      where: eq(stateVersions.workspaceId, workspaceId),
      orderBy: [desc(stateVersions.serial)],
    });
    expect(latest?.serial).toBe(1);
    expect(latest?.status).toBe("finalized");
  });
});
