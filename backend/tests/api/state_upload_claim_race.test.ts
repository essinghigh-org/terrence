import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { stateOutputIndex, stateVersions, workspaces } from "../../src/db/schema";
import { decodeStatePayload } from "../../src/lib/validation";
import {
  cleanupSeed,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

// Issue #578. Only the winning state upload and its matching output index may become visible.
describe("state-version deferred-upload claim race", () => {
  const seed = seedOrg("svrace");
  const { suffix, orgId } = seed;
  const workspaceId = `ws-svrace-${suffix}`;
  const workspace = `/api/v2/workspaces/${workspaceId}`;
  const headers = jsonHeaders(seed.token);
  const createPending = async (serial: number) => {
    const pending = await expectSuccessResponse(
      await request(`${workspace}/state-versions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ data: { type: "state-versions", attributes: { serial } } }),
      }),
      201,
      "state-versions",
    );
    expect(pending.attributes["status"]).toBe("pending");
    return pending.id;
  };
  const put = (id: string, endpoint: string, body: string) =>
    request(`/api/v2/state-versions/${id}/${endpoint}`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body,
    });
  const statePayload = (tag: string, serial: number): string =>
    JSON.stringify({
      version: 4,
      terraform_version: "1.9.0",
      serial,
      lineage: `lineage-${suffix}`,
      outputs: { [`out_${tag}`]: { value: tag, type: "string" } },
      resources: [],
    });

  beforeEach(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: `svrace-${suffix}`, orgId });
    const lock = await request(`${workspace}/actions/lock`, { method: "POST", headers });
    expect(lock.status).toBe(200);
  });
  afterEach(() => cleanupSeed(seed));

  // Regression: bd71bb0
  it("keeps exactly the winning bytes and output names across competing uploads and retries", async () => {
    for (const tags of [
      ["a", "b"],
      ["b", "a", "c"],
      ["d", "b", "a", "c"],
    ]) {
      const serial = 7 + tags.length;
      const svId = await createPending(serial);
      const upload = (tag: string) => put(svId, "upload", statePayload(tag, serial));
      await db
        .insert(stateOutputIndex)
        .values({ outputId: `stale-${svId}`, stateVersionId: svId, workspaceId, name: "stale" });
      const attempts = await Promise.all(tags.map(upload));
      const statuses = attempts.map((response) => response.status);

      expect([...statuses].sort()).toEqual([200, ...Array(tags.length - 1).fill(409)]);
      const winner = tags[statuses.indexOf(200)]!;
      for (const tag of tags) expect((await upload(tag)).status).toBe(tag === winner ? 200 : 409);
      const row = await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, svId) });
      expect(row?.status).toBe("finalized");
      expect(decodeStatePayload(row!.statePayload!)).toBe(statePayload(winner, serial));
      const indexRows = await db.query.stateOutputIndex.findMany({ where: eq(stateOutputIndex.stateVersionId, svId) });
      expect(indexRows.map((indexRow) => indexRow.name)).toEqual([`out_${winner}`]);

      const download = await request(`/api/v2/state-versions/${svId}/download`, { headers });
      expect(download.status).toBe(200);
      expect(await download.text()).toBe(statePayload(winner, serial));
    }
  });

  it("stores exactly the JSON sent by the winning upload", async () => {
    const id = await createPending(1);
    const bodies = [JSON.stringify({ json: "a" }), JSON.stringify({ json: "b" })];
    const attempts = await Promise.all(bodies.map((body) => put(id, "json-upload", body)));
    const statuses = attempts.map((response) => response.status);
    expect([...statuses].sort()).toEqual([200, 409]);
    const winner = bodies[statuses.indexOf(200)]!;
    const row = await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, id) });
    expect(decodeStatePayload(row!.jsonState!)).toBe(winner);
  });

  it("preserves the first outputs upload when a second conflicts", async () => {
    const id = await createPending(1);
    const first = JSON.stringify({ x: 1 });
    expect((await put(id, "json-outputs-upload", first)).status).toBe(200);
    expect((await put(id, "json-outputs-upload", JSON.stringify({ x: 2 }))).status).toBe(409);
    const row = await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, id) });
    expect(decodeStatePayload(row!.jsonStateOutputs!)).toBe(first);
  });

  it("rejects outputs uploaded after finalization", async () => {
    const id = await createPending(1);
    expect((await put(id, "upload", statePayload("final", 1))).status).toBe(200);
    expect((await put(id, "json-outputs-upload", JSON.stringify({ x: 1 }))).status).toBe(409);
    const row = await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, id) });
    expect(row).toMatchObject({ status: "finalized", jsonStateOutputs: null });
  });
});
