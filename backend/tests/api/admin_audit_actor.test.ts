import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, auditLogs, organizationMemberships, organizations, users } from "../../src/db/schema";

describe("admin audit actor identity", () => {
  const suffix = crypto.randomUUID();
  const userId = `admin-audit-user-${suffix}`;
  const orgId = `admin-audit-org-${suffix}`;
  const token = `admin-audit-token-${suffix}`;
  const paths = [
    "/api/v2/admin/audit-logs",
    `/api/v2/organizations/${orgId}/audit-logs`,
    "/api/v2/organization-audit-trailers",
    "/api/v2/audit-trails",
  ];
  const ids = [`audit-b-${suffix}`, `audit-a-${suffix}`];

  const request = (path: string, authToken: string | null = token): Promise<Response> =>
    app.handle(
      new Request(new URL(path, "http://terrence.test"), {
        headers: authToken === null ? {} : { Authorization: ["Bearer", authToken].join(" ") },
      }),
    );

  beforeAll(async () => {
    await db.insert(users).values({
      id: userId,
      username: userId,
      email: `${userId}@example.com`,
      passwordHash: "unused",
      isSiteAdmin: true,
    });
    await db.insert(organizations).values({ id: orgId, name: orgId });
    await db.insert(organizationMemberships).values({ id: crypto.randomUUID(), userId, orgId, role: "owner" });
    await db
      .insert(apiTokens)
      .values({ id: crypto.randomUUID(), token: createHash("sha256").update(token).digest("hex"), userId });
    // Two events in the same millisecond must not repeat or disappear on page two.
    const createdAt = Date.now() + 60_000;
    await db.insert(auditLogs).values(
      [...ids].reverse().map((id) => ({
        id,
        orgId,
        userId,
        action: "update",
        resourceType: "users",
        resourceId: userId,
        createdAt,
      })),
    );
  });

  afterAll(async () => {
    await db.delete(auditLogs).where(eq(auditLogs.orgId, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(apiTokens).where(eq(apiTokens.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
  });

  it("returns actor details and distinct records when following each audit collection's next link", async () => {
    for (const path of paths) {
      let page = `${path}?page[number]=1&page[size]=1`;
      for (const [index, id] of ids.entries()) {
        const response = await request(page);
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.data).toMatchObject([
          {
            id,
            type: "audit-logs",
            attributes: { "actor-username": userId, "actor-email": `${userId}@example.com` },
          },
        ]);
        expect(body.meta.pagination).toMatchObject({ "current-page": index + 1, "page-size": 1 });
        expect(body.meta.pagination["total-count"]).toBeGreaterThanOrEqual(2);
        if (index === 0) {
          page = body.links.next;
          expect(new URL(page).pathname).toBe(path);
        }
      }
    }
  });

  it("returns 401 for every collection without credentials", async () => {
    for (const path of paths) expect((await request(path, null)).status).toBe(401);
  });
});
