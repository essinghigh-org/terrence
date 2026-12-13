import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { organizations, users } from "../../src/db/schema";

describe("organization names", () => {
  const username = `org_owner_${crypto.randomUUID()}`;
  const orgName = `my_homelab_${crypto.randomUUID()}`;
  let userToken: string;
  let orgId: string;

  const request = (path: string, method = "GET", data?: unknown) =>
    app.handle(
      new Request(`http://localhost/api/v2/${path}`, {
        method,
        headers: {
          ...(userToken ? { Authorization: `Bearer ${userToken}` } : {}),
          "Content-Type": "application/vnd.api+json",
        },
        body: data === undefined ? null : JSON.stringify({ data }),
      }),
    );

  beforeAll(async () => {
    const attributes = { username, password: "securepassword" };
    expect((await request("users", "POST", { type: "users", attributes })).status).toBe(201);
    const login = await request("users/login", "POST", { attributes });
    expect(login.status).toBe(200);
    userToken = (await login.json()).data.attributes.token;

    const created = await request("organizations", "POST", {
      type: "organizations",
      attributes: { name: orgName, email: "admin@homelab.local" },
    });
    expect(created.status).toBe(201);
    const resource = (await created.json()).data;
    expect(resource.attributes.name).toBe(orgName);
    orgId = resource.attributes["external-id"];
    expect(await db.query.organizations.findFirst({ where: eq(organizations.id, orgId) })).toMatchObject({
      name: orgName,
    });
  });

  afterAll(async () => {
    if (orgId) await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(users).where(eq(users.username, username));
  });

  it("shows the new owner's organization by name and in the list", async () => {
    const shown = await request(`organizations/${orgName}`);
    expect(shown.status).toBe(200);
    expect((await shown.json()).data.attributes.name).toBe(orgName);
    const listed = await request("organizations");
    expect(listed.status).toBe(200);
    expect((await listed.json()).data).toContainEqual(
      expect.objectContaining({ attributes: expect.objectContaining({ name: orgName }) }),
    );
  });

  it("keeps legacy reserved-name organizations editable", async () => {
    await db.update(organizations).set({ name: "docs" }).where(eq(organizations.id, orgId));
    try {
      const res = await request("organizations/docs", "PATCH", {
        attributes: { name: "docs", email: "updated@example.com" },
      });
      expect(res.status).toBe(200);
      expect((await res.json()).data.attributes.email).toBe("updated@example.com");
    } finally {
      await db.update(organizations).set({ name: orgName }).where(eq(organizations.id, orgId));
    }
  });

  it("rejects reserved and path-unsafe organization names on create and rename", async () => {
    for (const name of ["account", "ADMIN", "docs", "DOCS", "nested/name", "contains space", "contains.dot"]) {
      const data = { type: "organizations", attributes: { name } };
      expect((await request("organizations", "POST", data)).status).toBe(422);
      expect((await request(`organizations/${orgName}`, "PATCH", data)).status).toBe(422);
    }
    expect(await db.query.organizations.findFirst({ where: eq(organizations.id, orgId) })).toMatchObject({
      name: orgName,
    });
  });
});
