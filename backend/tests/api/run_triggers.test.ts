import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, organizationMemberships, organizations, runs, users, workspaces } from "../../src/db/schema";

describe("Workspace Run Triggers & Cost Estimates API contract", () => {
  const suffix = crypto.randomUUID();
  const userId = `user-${suffix}`;
  const orgId = `org-${suffix}`;
  const orgName = `rt-org-${suffix}`;
  const token = `user-token-${suffix}`;
  const targetWsId = `ws-target-${suffix}`;
  const sourceWsId = `ws-source-${suffix}`;

  const request = (path: string, method = "GET", body?: unknown, auth = token) =>
    app.handle(
      new Request(`http://terrence.test${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${auth}`,
          ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
        },
        body: body === undefined ? null : JSON.stringify(body),
      }),
    );

  beforeAll(async () => {
    await db.insert(users).values([{ id: userId, username: userId, passwordHash: "unused" }]);
    await db.insert(organizations).values([{ id: orgId, name: orgName }]);
    await db.insert(organizationMemberships).values([{ id: crypto.randomUUID(), userId, orgId, role: "owner" }]);
    await db.insert(apiTokens).values([{ id: crypto.randomUUID(), token: hashAuthenticationToken(token), userId }]);
    await db.insert(workspaces).values([
      { id: targetWsId, name: `target-${suffix}`, orgId },
      { id: sourceWsId, name: `source-${suffix}`, orgId },
    ]);
  });

  afterAll(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, targetWsId));
    await db.delete(workspaces).where(eq(workspaces.id, sourceWsId));
    await db.delete(apiTokens).where(eq(apiTokens.token, hashAuthenticationToken(token)));
    await db.delete(organizationMemberships).where(eq(organizationMemberships.orgId, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(users).where(eq(users.username, userId));
  });

  // Regression: beab468b
  it("lists a trigger only on its inbound target and outbound source until detached", async () => {
    // 1. Attach run trigger
    const attachRes = await request(`/api/v2/workspaces/${targetWsId}/relationships/run-triggers`, "POST", {
      data: [{ id: sourceWsId, type: "workspaces" }],
    });
    expect(attachRes.status).toBe(204);

    for (const workspace of [targetWsId, sourceWsId]) {
      const path = `/api/v2/workspaces/${workspace}/run-triggers`;
      for (const direction of [undefined, "", "inbound", "outbound"]) {
        const query = direction === undefined ? "" : `?filter[run-trigger][type]=${direction}`;
        const response = await request(path + query);
        expect(response.status).toBe(200);
        const { data } = await response.json();
        const visible = direction === "outbound" ? workspace === sourceWsId : workspace === targetWsId;
        expect(data).toHaveLength(visible ? 1 : 0);
        if (visible) {
          expect(data[0].relationships).toMatchObject({
            "sourceable-workspace": { data: { id: sourceWsId } },
            workspace: { data: { id: targetWsId } },
          });
        }
      }
      for (const invalid of ["INBOUND", " outbound", "both"]) {
        const response = await request(`${path}?filter[run-trigger][type]=${encodeURIComponent(invalid)}`);
        expect(response.status).toBe(422);
        expect((await response.json()).errors[0].detail).toContain("filter[run-trigger][type]");
      }
    }

    // 3. Detach run trigger
    const detachRes = await request(`/api/v2/workspaces/${targetWsId}/relationships/run-triggers`, "DELETE", {
      data: [{ id: sourceWsId, type: "workspaces" }],
    });
    expect(detachRes.status).toBe(204);

    const listAfterRes = await request(`/api/v2/workspaces/${targetWsId}/run-triggers`);
    const listAfterBody = await listAfterRes.json();
    expect(listAfterBody.data.length).toBe(0);
  });

  it("returns cost estimates for a run", async () => {
    const runId = `run-ce-${suffix}`;
    await db.insert(runs).values({
      id: runId,
      workspaceId: targetWsId,
      status: "applied",
      createdAt: Date.now(),
    });

    const ceRes = await request(`/api/v2/runs/${runId}/cost-estimate`);
    expect(ceRes.status).toBe(200);
    const ceBody = await ceRes.json();
    expect(ceBody.data.attributes.status).toBe("finished");

    await db.delete(runs).where(eq(runs.id, runId));
  });
});
