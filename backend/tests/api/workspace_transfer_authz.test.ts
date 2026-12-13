import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../src/db";
import {
  apiTokens,
  organizationMemberships,
  projects,
  users,
  workspaces,
  workspaceTransfers,
} from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import {
  cleanupSeed,
  expectErrorResponse,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("workspace transfer authorization", () => {
  const source = seedOrg("transfer-from");
  const destination = seedOrg("transfer-to");
  const workspaceId = `ws-${source.suffix}`;
  const sourceProject = `prj-${source.suffix}`;
  const targetProject = `prj-${destination.suffix}`;
  const collection = "/api/v2/workspace-transfers";
  const principal = (name: string) => ({ id: `${name}-${source.suffix}`, token: crypto.randomUUID() });
  const admin = principal("admin");
  const owner = principal("owner");
  const member = principal("member");
  const outsider = principal("outsider");
  const principals = [admin, owner, member, outsider];

  const get = (token: string, path = collection) => request(path, { headers: jsonHeaders(token) });
  const create = (token?: string, project?: string, workspace = workspaceId, org = destination.orgId) =>
    request(collection, {
      method: "POST",
      headers: token ? jsonHeaders(token) : { "Content-Type": "application/vnd.api+json" },
      body: JSON.stringify({
        data: {
          type: "workspace-transfers",
          attributes: {},
          relationships: {
            "source-workspace": { data: { id: workspace, type: "workspaces" } },
            "destination-organization": { data: { id: org, type: "organizations" } },
            ...(project && { "destination-project": { data: { id: project, type: "projects" } } }),
          },
        },
      }),
    });

  beforeAll(async () => {
    await persistSeed(source);
    await persistSeed(destination);
    await db.insert(users).values(
      principals.map(({ id }) => ({
        id,
        username: id,
        passwordHash: "unused",
        isSiteAdmin: id === admin.id,
      })),
    );
    await db.insert(apiTokens).values(
      principals.map(({ id, token }) => ({
        id: crypto.randomUUID(),
        token: hashAuthenticationToken(token),
        userId: id,
      })),
    );
    await db.insert(organizationMemberships).values(
      [source, destination].flatMap(({ orgId }) => [
        { id: crypto.randomUUID(), orgId, userId: owner.id, role: "owner" },
        { id: crypto.randomUUID(), orgId, userId: member.id, role: "member" },
      ]),
    );
    await db.insert(projects).values([
      { id: sourceProject, orgId: source.orgId, name: "Platform" },
      { id: targetProject, orgId: destination.orgId, name: "Platform" },
    ]);
    await db
      .insert(workspaces)
      .values({ id: workspaceId, name: "network", orgId: source.orgId, projectId: sourceProject });
  });

  afterAll(async () => {
    await db.delete(workspaceTransfers).where(eq(workspaceTransfers.sourceWorkspaceId, workspaceId));
    await cleanupSeed(source);
    await cleanupSeed(destination);
    await db.delete(users).where(
      inArray(
        users.id,
        principals.map(({ id }) => id),
      ),
    );
  });

  it("validates both organizations and the destination project even for a site admin", async () => {
    await expectErrorResponse(await create(admin.token, undefined, "missing"), 404);
    await expectErrorResponse(await create(admin.token, undefined, workspaceId, "missing"), 404);
    await expectErrorResponse(await create(admin.token, sourceProject, workspaceId, source.orgId), 422);
    await expectErrorResponse(await create(admin.token, sourceProject), 422);

    const created = await expectSuccessResponse(await create(admin.token, targetProject), 201, "workspace-transfers");
    expect(created.id).toStartWith("wt-");
    expect(created.relationships).toMatchObject({
      "source-workspace": { data: { type: "workspaces", id: workspaceId } },
      "destination-organization": { data: { type: "organizations", id: destination.orgName } },
      "destination-project": { data: { type: "projects", id: targetProject } },
    });
  });

  // Regression: 7d0d35c
  it("requires authority over both sides to create, cancel or resume a transfer", async () => {
    await expectErrorResponse(await create(), 401);
    const denied = [outsider.token, member.token, source.token, destination.token];
    for (const token of denied) await expectErrorResponse(await create(token), 404);
    const created = await expectSuccessResponse(await create(owner.token), 201, "workspace-transfers");
    const path = `${collection}/${created.id}`;

    for (const token of [source.token, destination.token, member.token, outsider.token]) {
      const list = await get(token);
      expect(list.status).toBe(200);
      const page = await list.json();
      if (token === outsider.token) {
        expect(page.data).toEqual([]);
        expect(page.meta.pagination["total-count"]).toBe(0);
        await expectErrorResponse(await get(token, path), 404);
      } else {
        expect(page.data).toContainEqual(created);
        expect(await expectSuccessResponse(await get(token, path), 200, "workspace-transfers")).toEqual(created);
      }
    }

    await db
      .update(workspaceTransfers)
      .set({ status: "paused", pauseReason: "Awaiting approval" })
      .where(eq(workspaceTransfers.id, created.id));
    for (const [action, before, after] of [
      ["resume", "paused", "running"],
      ["cancel", "running", "canceled"],
    ] as const) {
      const act = (token: string) =>
        request(`${path}/actions/${action}`, { method: "POST", headers: jsonHeaders(token), body: "{}" });
      for (const token of denied) await expectErrorResponse(await act(token), 404);
      const unchanged = await expectSuccessResponse(await get(owner.token, path), 200, "workspace-transfers");
      expect(unchanged.attributes["status"]).toBe(before);
      const updated = await expectSuccessResponse(await act(owner.token), 200, "workspace-transfers");
      expect(updated.attributes).toMatchObject({ status: after, "pause-reason": null });
    }
    const persisted = await expectSuccessResponse(await get(owner.token, path), 200, "workspace-transfers");
    expect(persisted.attributes["status"]).toBe("canceled");
  });
});
