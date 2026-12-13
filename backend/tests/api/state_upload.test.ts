import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { stateVersions, workspaces } from "../../src/db/schema";
import {
  cleanupSeed,
  expectErrorResponse,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("Terraform/OpenTofu state import", () => {
  const seed = seedOrg("state-upload");
  const workspaceId = `workspace-${seed.suffix}`;
  const headers = jsonHeaders(seed.token);

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: "state-import", orgId: seed.orgId });
    const lock = await request(`/api/v2/workspaces/${workspaceId}/actions/lock`, { method: "POST", headers });
    expect(lock.status).toBe(200);
  });

  afterAll(async () => {
    await db.delete(stateVersions).where(eq(stateVersions.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await cleanupSeed(seed);
  });

  const versionsPath = `/api/v2/workspaces/${workspaceId}/state-versions`;
  const upload = (body: string) => request(`${versionsPath}/upload`, { method: "POST", headers, body });
  const pendingVersion = async (serial: number) => {
    const response = await request(versionsPath, {
      method: "POST",
      headers,
      body: JSON.stringify({ data: { type: "state-versions", attributes: { serial } } }),
    });
    expect(response.status).toBe(201);
    return (await response.json()).data.id as string;
  };
  const complete = (id: string, serial: number, lineage: string) =>
    request(`/api/v2/state-versions/${id}/upload`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ version: 4, serial, lineage, resources: [] }),
    });

  // Regression: d503fef
  it("preserves an imported state through invalid replacements and permits a retry with the original lineage", async () => {
    const original = "migration-lineage";
    const state = JSON.stringify({
      version: 4,
      serial: 1,
      lineage: original,
      resources: [
        {
          mode: "managed",
          type: "null_resource",
          name: "example",
          provider: 'provider["registry.terraform.io/hashicorp/null"]',
          instances: [{ schema_version: 0, attributes: { id: "example" }, sensitive_attributes: [], dependencies: [] }],
        },
      ],
    });
    const resource = await expectSuccessResponse(await upload(state), 201, "state-versions");
    expect(resource.attributes).toMatchObject({ serial: 1, "state-version": 4, lineage: original });

    // Each attempted replacement otherwise has the right serial and lineage.
    for (const change of [{ resources: [{}] }, { resources: "not-an-array" }, { version: 3, resources: [] }]) {
      await expectErrorResponse(
        await upload(JSON.stringify({ version: 4, serial: 2, lineage: original, ...change })),
        400,
      );
    }
    expect(
      await db.select({ id: stateVersions.id }).from(stateVersions).where(eq(stateVersions.workspaceId, workspaceId)),
    ).toEqual([{ id: resource.id }]);
    const downloaded = await request(`/api/v2/state-versions/${resource.id}/download`, { headers });
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toBe(state);

    const pendingId = await pendingVersion(2);
    for (let i = 0; i < original.length; i++) {
      const lineage = original.slice(0, i) + "X" + original.slice(i + 1);
      const rejected = await complete(pendingId, 2, lineage);
      expect(rejected.status).toBe(422);
      const row = await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, pendingId) });
      expect(row?.status).toBe("pending");
    }
    expect((await complete(pendingId, 2, original)).status).toBe(200);

    // An unreadable predecessor must not silently start a new lineage.
    const nextId = await pendingVersion(3);
    await db.update(stateVersions).set({ statePayload: "not-a-json-state" }).where(eq(stateVersions.id, pendingId));
    expect((await complete(nextId, 3, original)).status).toBe(422);
    const readNext = () => db.query.stateVersions.findFirst({ where: eq(stateVersions.id, nextId) });
    expect((await readNext())?.status).toBe("pending");
    const deleted = await request(`/api/v2/state-versions/${nextId}`, { method: "DELETE", headers });
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe("");
    expect(await readNext()).toBeUndefined();
  });
});
