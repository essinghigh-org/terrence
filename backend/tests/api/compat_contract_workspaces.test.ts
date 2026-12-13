import { afterEach, beforeEach, describe, expect, it } from "bun:test";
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

describe("remote-workflow workspaces contract", () => {
  let seed: ReturnType<typeof seedOrg>;
  let headers: ReturnType<typeof jsonHeaders>;
  let collection: string;
  const create = async (name: string) =>
    expectSuccessResponse(
      await request(collection, {
        method: "POST",
        headers,
        body: JSON.stringify({ data: { type: "workspaces", attributes: { name } } }),
      }),
      201,
      "workspaces",
    );

  beforeEach(async () => {
    seed = seedOrg("ws");
    headers = jsonHeaders(seed.token);
    collection = `/api/v2/organizations/${seed.orgName}/workspaces`;
    await persistSeed(seed);
  });
  afterEach(() => cleanupSeed(seed));

  it("exposes the same workspace by ID, name and filtered list until deletion", async () => {
    const name = "network-prod";
    const resource = await create(name);
    const byId = `/api/v2/workspaces/${resource.id}`;
    const byName = `${collection}/${name}`;
    expect(resource.attributes).toMatchObject({
      name,
      "auto-apply": false,
      locked: false,
      operations: true,
      "execution-mode": "remote",
      "created-at": expect.any(String),
      permissions: { "can-queue-run": true, "can-update": true, "can-lock": true },
    });
    expect(resource.relationships?.["organization"]).toMatchObject({
      data: { id: seed.orgName, type: "organizations" },
    });
    expectSelfLink(resource, "/api/v2/workspaces/");
    for (const path of [byName, byId]) {
      const read = await expectSuccessResponse(await request(path, { headers }), 200, "workspaces");
      expect(read.id).toBe(resource.id);
      expect(read.attributes).toMatchObject({ name, "auto-apply": false });
      expect(read.relationships?.["organization"]).toEqual(resource.relationships?.["organization"]);
    }

    await create("network-dev");
    const response = await request(`${collection}?search[name]=prod&page[number]=1&page[size]=1`, { headers });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(expectCollection(body, "workspaces")).toMatchObject([{ id: resource.id, attributes: { name } }]);
    expectPaginationMeta(body);
    expect(body.meta.pagination["total-count"]).toBe(1);
    await expectNoContent(await request(byId, { method: "DELETE", headers }));
    await expectErrorResponse(await request(byName, { headers }), 404);
    const replacement = await create(name);
    expect(replacement.id).not.toBe(resource.id);
    expect((await expectSuccessResponse(await request(byName, { headers }), 200, "workspaces")).id).toBe(
      replacement.id,
    );
    await expectErrorResponse(await request(byId, { headers }), 404);
  });

  it("hides a real workspace from another organization's owner by ID, name and list", async () => {
    const other = seedOrg("other-workspaces");
    try {
      await persistSeed(other);
      const workspace = await create("private-network");
      await expectErrorResponse(await request(collection, { headers: jsonHeaders(other.token) }), 403);
      const paths = [`${collection}/private-network`, `/api/v2/workspaces/${workspace.id}`];
      for (const path of paths)
        await expectErrorResponse(await request(path, { headers: jsonHeaders(other.token) }), 404);
    } finally {
      await cleanupSeed(other);
    }
  });

  // Regression: 6f399a4
  it("rejects stale updates through either workspace alias without changing the accepted edit", async () => {
    const initial = await create("concurrent");
    const named = `${collection}/concurrent`;
    for (const path of [named, `/api/v2/workspaces/${initial.id}`]) {
      const patch = (match: string, description: string) =>
        request(path, {
          method: "PATCH",
          headers: { ...headers, "If-Match": match },
          body: JSON.stringify({ data: { type: "workspaces", attributes: { "auto-apply": true, description } } }),
        });
      const etag = (await request(path, { headers })).headers.get("etag");
      expect(etag).toBeTruthy();
      const updated = await expectSuccessResponse(await patch(etag ?? "", path), 200, "workspaces");
      expect(updated.attributes["auto-apply"]).toBe(true);
      await expectErrorResponse(await patch(etag ?? "", "stale"), 412);
      expect((await (await request(named, { headers })).json()).data.attributes.description).toBe(path);
    }
  });

  // Regression: 1ccea37
  it("returns created once per retention scope and keeps the ID stable on replacement", async () => {
    const org = `/api/v2/organizations/${seed.orgName}`;
    const workspace = await create("retention");
    for (const parent of [org, `/api/v2/workspaces/${workspace.id}`]) {
      const path = parent + "/relationships/data-retention-policy";
      const type = "data-retention-policy-delete-olders";
      const save = (attributes: object) => {
        const data = "delete-older-than-n-days" in attributes ? { type, attributes } : { attributes };
        return request(path, { method: "POST", headers, body: JSON.stringify({ data }) });
      };
      const initial = { "delete-older-than-n-days": 30, "state-versions-count": 10 };
      const [left, right] = await Promise.all([save(initial), save(initial)]);
      const first = await expectSuccessResponse(left.status === 201 ? left : right, 201, type);
      const retry = await expectSuccessResponse(left.status === 201 ? right : left, 200, type);
      expect(first.id).toBe(retry.id);
      for (const bad of [-1, 0.5, "2", Number.MAX_SAFE_INTEGER + 1]) {
        for (const key of Object.keys(initial)) await expectErrorResponse(await save({ ...initial, [key]: bad }), 422);
      }
      const read = () => request(path, { headers }).then((response) => expectSuccessResponse(response, 200, type));
      expect((await read()).attributes).toMatchObject(initial);
      const ageOnly = { "delete-older-than-n-days": 7, "state-versions-count": null };
      // Independent clients may change one rule each. Neither may roll the other back.
      const updates = await Promise.all([
        save({ "delete-older-than-n-days": 7 }),
        save({ "state-versions-count": null }),
      ]);
      for (const response of updates) expect((await expectSuccessResponse(response, 200, type)).id).toBe(first.id);
      expect((await read()).attributes).toMatchObject(ageOnly);
    }
  });

  it("persists provider HYOK metadata and forbids reversing enablement", async () => {
    const name = `hyok-${seed.suffix}`;
    const created = await create(name);
    const byId = `/api/v2/workspaces/${created.id}`;
    const byName = `/api/v2/organizations/${seed.orgName}/workspaces/${name}`;
    const patch = (path: string, attributes: Readonly<Record<string, unknown>>): Promise<Response> =>
      request(path, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ data: { type: "workspaces", attributes } }),
      });
    expect(created.attributes["hyok-enabled"]).toBe(false);
    for (const value of ["true", 1, null]) await expectErrorResponse(await patch(byId, { "hyok-enabled": value }), 422);
    await expectErrorResponse(
      await request(byId, {
        method: "PATCH",
        headers: { "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({ data: { type: "workspaces", attributes: { "hyok-enabled": true } } }),
      }),
      404,
    );
    const [settingsResponse, enabledResponse] = await Promise.all([
      patch(byName, { "global-remote-state": true }),
      patch(byId, { "hyok-enabled": true }),
    ]);
    expect(settingsResponse.status).toBe(200);
    const enabled = await expectSuccessResponse(enabledResponse, 200, "workspaces");
    expect(enabled.attributes["hyok-enabled"]).toBe(true);
    const responses = await Promise.all([
      patch(byName, { description: "retained enablement" }),
      patch(byId, { "hyok-enabled": true }),
      patch(byName, { "hyok-enabled": false, description: "must not save" }),
    ]);
    expect(responses.map((response): number => response.status)).toEqual([200, 200, 422]);
    for (const path of [byId, byName]) {
      const resource = await expectSuccessResponse(await request(path, { headers }), 200, "workspaces");
      expect(resource.attributes).toMatchObject({
        "hyok-enabled": true,
        "global-remote-state": true,
        description: "retained enablement",
      });
    }
  });

  // Regression: 2d03c97
  it("validates go-tfe lock reasons and rejects repeated releases", async () => {
    const workspace = await create("lock");
    const act = (action: string, reason?: string) =>
      request(`/api/v2/workspaces/${workspace.id}/actions/${action}`, {
        method: "POST",
        headers,
        ...(reason === undefined ? {} : { body: JSON.stringify({ reason }) }),
      });
    await expectErrorResponse(await act("lock", "x".repeat(301)), 422);
    for (const release of ["unlock", "force-unlock"]) {
      const locked = await expectSuccessResponse(await act("lock", "Migrating state"), 200, "workspaces");
      expect(locked.attributes).toMatchObject({ locked: true, "locked-reason": "Migrating state" });
      const unlocked = await expectSuccessResponse(await act(release), 200, "workspaces");
      expect(unlocked.attributes).toMatchObject({ locked: false, "locked-reason": null });
      await expectErrorResponse(await act(release), 409);
    }
  });
});
