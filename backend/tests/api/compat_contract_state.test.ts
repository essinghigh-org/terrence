import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { stateVersions, workspaces } from "../../src/db/schema";
import {
  cleanupSeed,
  expectCollection,
  expectErrorResponse,
  expectPaginationMeta,
  expectSelfLink,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("remote-workflow state versions contract", () => {
  const seed = seedOrg("sv");
  const headers = jsonHeaders(seed.token);
  const workspaceId = `workspace-${seed.suffix}`;

  const workspace = `/api/v2/workspaces/${workspaceId}`;
  const state = (serial: number) => ({
    version: 4,
    serial,
    lineage: "test-lineage",
    resources: [],
    outputs: { release: { type: "string", sensitive: false, value: `release-${serial}` } },
  });
  const create = async (serial: number) => {
    const payload = JSON.stringify(state(serial));
    return expectSuccessResponse(
      await request(`${workspace}/state-versions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          data: {
            type: "state-versions",
            attributes: {
              serial,
              lineage: "test-lineage",
              md5: createHash("md5").update(payload).digest("base64"),
              state: payload,
              "json-state-outputs": JSON.stringify({ outputs: state(serial).outputs }),
            },
          },
        }),
      }),
      201,
      "state-versions",
    );
  };
  const show = async (path: string) => expectSuccessResponse(await request(path, { headers }), 200, "state-versions");

  beforeEach(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: `state-${seed.suffix}`, orgId: seed.orgId });
    const lock = await request(`${workspace}/actions/lock`, { method: "POST", headers });
    expect(lock.status).toBe(200);
  });

  afterEach(async () => {
    await db.delete(stateVersions).where(eq(stateVersions.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await cleanupSeed(seed);
  });

  it("finalizes inline state and serves the same version in detail, history and downloads", async () => {
    const created = await create(1);
    const path = `/api/v2/state-versions/${created.id}`;
    const payload = JSON.stringify(state(1));
    expect(created.attributes).toMatchObject({
      serial: 1,
      md5: createHash("md5").update(payload).digest("hex"),
      lineage: "test-lineage",
      status: "finalized",
      "created-at": expect.any(String),
      "hosted-state-download-url": expect.any(String),
    });
    expect(created.relationships).toMatchObject({
      workspace: { data: { id: workspaceId, type: "workspaces" } },
      "created-by": { data: { id: seed.userId, type: "users" } },
    });
    expectSelfLink(created, path);
    const shown = await show(path);
    expect(shown).toMatchObject({
      id: created.id,
      attributes: { serial: 1, status: "finalized", "created-at": created.attributes["created-at"] },
    });
    expectSelfLink(shown, path);
    const history = await request(`${workspace}/state-versions?page[number]=1&page[size]=10`, { headers });
    expect(history.status).toBe(200);
    const body = await history.json();
    expect(expectCollection(body, "state-versions")).toMatchObject([{ id: created.id, attributes: { serial: 1 } }]);
    expectPaginationMeta(body);
    expect(body.meta.pagination).toMatchObject({ "total-count": 1, "page-size": 10 });
    const download = await request(`${path}/json-download`, { headers });
    expect(download.status).toBe(200);
    expect(await download.text()).toBe(payload);
  });

  it("keeps version outputs distinct from the workspace's latest outputs", async () => {
    const first = await create(1);
    const second = await create(2);
    expect(await show(`${workspace}/current-state-version`)).toMatchObject({
      id: second.id,
      attributes: { serial: 2 },
    });
    for (const [path, value] of [
      [`/api/v2/state-versions/${first.id}/outputs`, "release-1"],
      [`${workspace}/current-state-version-outputs`, "release-2"],
    ] as const) {
      const response = await request(path, { headers });
      expect(response.status).toBe(200);
      const items = expectCollection(await response.json(), "state-version-outputs");
      expect(items).toMatchObject([{ attributes: { name: "release", type: "string", sensitive: false, value } }]);
    }
  });

  it("soft deletes, restores, and permanently deletes an older version without replacing current state", async () => {
    const first = await create(1);
    const second = await create(2);
    expect(second.attributes["serial"]).toBe(2);
    const path = `/api/v2/state-versions/${first.id}`;
    const action = async (name: string, status: string, attributes?: object) => {
      const result = await expectSuccessResponse(
        await request(`${path}/actions/${name}_backing_data`, {
          method: "POST",
          headers,
          body: attributes === undefined ? null : JSON.stringify({ data: { type: "state-versions", attributes } }),
        }),
        200,
        "state-versions",
      );
      expect(result).toMatchObject({ id: first.id, attributes: { status } });
    };
    await action("soft_delete", "backing_data_soft_deleted", { "delete-older-than-n-days": 23 });
    await expectErrorResponse(await request(path, { headers }), 404);
    await action("restore", "finalized");
    expect((await show(path)).attributes["state"]).toBe(JSON.stringify(state(1)));
    await action("soft_delete", "backing_data_soft_deleted");
    await action("permanently_delete", "backing_data_permanently_deleted");
    await expectErrorResponse(await request(path, { headers }), 404);
    expect((await show(`${workspace}/current-state-version`)).id).toBe(second.id);
  });
});
