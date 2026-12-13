import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { organizations, runs, workspaces } from "../../src/db/schema";
import { cleanupSeed, jsonHeaders, persistSeed, request as http, seedOrg } from "./compat_contract_helpers";

describe("native Terraform organization run queue", () => {
  const seed = seedOrg("queue");
  const { suffix, orgId, orgName } = seed;
  const otherOrgId = `other-org-${suffix}`;
  const workspaceIds = [`workspace-a-${suffix}`, `workspace-b-${suffix}`] as const;
  const queue = `/api/v2/organizations/${orgName}/runs/queue`;
  const request = (path: string) => http(path, { headers: jsonHeaders(seed.token) });
  const runIds = {
    planning: `run-planning-${suffix}`,
    applying: `run-applying-${suffix}`,
    firstPending: `run-pending-a-${suffix}`,
    secondPending: `run-pending-b-${suffix}`,
  };

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(organizations).values({ id: otherOrgId, name: `private-${suffix}` });
    await db.insert(workspaces).values([
      { id: workspaceIds[0], name: "alpha", orgId, locked: true },
      { id: workspaceIds[1], name: "beta", orgId, locked: true },
      { id: `private-workspace-${suffix}`, name: "private", orgId: otherOrgId, locked: true },
    ]);
    await db.insert(runs).values([
      { id: runIds.planning, workspaceId: workspaceIds[0], status: "planning", createdAt: 100 },
      { id: runIds.applying, workspaceId: workspaceIds[1], status: "applying", createdAt: 200 },
      // A timestamp tie must be resolved by ID even if insertion order is reversed.
      { id: runIds.secondPending, workspaceId: workspaceIds[1], status: "pending", createdAt: 300 },
      { id: runIds.firstPending, workspaceId: workspaceIds[0], status: "pending", createdAt: 300 },
      { id: `run-planned-${suffix}`, workspaceId: workspaceIds[0], status: "planned", createdAt: 500 },
      {
        id: `run-private-${suffix}`,
        workspaceId: `private-workspace-${suffix}`,
        status: "pending",
        createdAt: 50,
      },
    ]);
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, otherOrgId));
    await cleanupSeed(seed);
  });

  // Regression: aad5ca7
  it("keeps queue positions stable across every page boundary, including timestamp ties", async () => {
    const order = [runIds.planning, runIds.applying, runIds.firstPending, runIds.secondPending];
    for (let size = 1; size <= order.length; size++) {
      const pages = Math.ceil(order.length / size);
      for (let page = 1; page <= pages; page++) {
        const response = await request(`${queue}?page[number]=${page}&page[size]=${size}`);
        expect(response.status).toBe(200);
        const body = await response.json();
        const start = (page - 1) * size;
        expect(body.data.map((run: { id: string }) => run.id)).toEqual(order.slice(start, start + size));
        expect(
          body.data.map((run: { attributes: Record<string, number> }) => run.attributes["position-in-queue"]),
        ).toEqual([0, 0, 3, 4].slice(start, start + size));
        expect(body.meta.pagination).toMatchObject({
          "current-page": page,
          "page-size": size,
          "total-pages": pages,
          "total-count": order.length,
        });
      }
    }
  });

  it("follows a queue cursor across a timestamp tie without skipping or repeating pending runs", async () => {
    const cursor = Buffer.from(JSON.stringify({ createdAt: 100, id: runIds.planning })).toString("base64url");
    const response = await request(`${queue}?page[cursor]=${cursor}&page[size]=2`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toMatchObject([
      { id: runIds.applying, attributes: { "position-in-queue": 0 } },
      { id: runIds.firstPending, attributes: { "position-in-queue": 3 } },
    ]);
    expect(body.meta.pagination["page-size"]).toBe(2);
    const next = new URL(body.links.next);
    expect(next.pathname).toBe(queue);
    expect(next.searchParams.get("page[cursor]")).toBe(body.meta.pagination["next-cursor"]);
    expect(next.searchParams.get("page[size]")).toBe("2");
    const last = await request(next.href);
    expect(last.status).toBe(200);
    expect(await last.json()).toMatchObject({
      data: [{ id: runIds.secondPending, attributes: { "position-in-queue": 4 } }],
      links: { next: null },
      meta: { pagination: { "page-size": 2, "next-cursor": null } },
    });
  });

  it("rejects a malformed queue cursor", async () => {
    const response = await request(`${queue}?page[cursor]=not-a-cursor`);
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.errors[0].detail).toBe("page[cursor] is invalid");
  });

  it("reports pending and running organization capacity", async () => {
    const response = await request(`/api/v2/organizations/${orgName}/capacity`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        id: orgName,
        type: "organization-capacity",
        attributes: { pending: 2, running: 2 },
      },
    });
  });

  it("hides organizations outside the token scope", async () => {
    expect((await request(`/api/v2/organizations/private-${suffix}/runs/queue`)).status).toBe(404);
    expect((await request(`/api/v2/organizations/private-${suffix}/capacity`)).status).toBe(404);
  });
});
