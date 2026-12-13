import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq } from "drizzle-orm";
import fc from "fast-check";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, organizationMemberships, organizations, projects, users } from "../../src/db/schema";

describe("projects API contract", () => {
  const suffix = crypto.randomUUID();
  const userId = `user-${suffix}`;
  const orgId = `org-${suffix}`;
  const orgName = `projects-org-${suffix}`;
  const token = `user-token-${suffix}`;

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
    await db.insert(projects).values([
      {
        id: `default-${suffix}`,
        orgId,
        name: "Default Project",
        description: "Default Project for Organization",
        defaultExecutionMode: "remote",
        settingOverwrites: { "execution-mode": false },
        isDefault: true,
      },
    ]);
    await db.insert(organizationMemberships).values([{ id: crypto.randomUUID(), userId, orgId, role: "owner" }]);
    await db.insert(apiTokens).values([{ id: crypto.randomUUID(), token: hashAuthenticationToken(token), userId }]);
  });

  afterAll(async () => {
    await db.delete(apiTokens).where(eq(apiTokens.userId, userId));
    await db.delete(organizationMemberships).where(eq(organizationMemberships.orgId, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(users).where(eq(users.username, userId));
  });

  it("lists, creates, patches, and deletes projects", async () => {
    // 1. Initial list returns the pre-provisioned Default Project
    const listRes1 = await request(`/api/v2/organizations/${orgName}/projects`);
    expect(listRes1.status).toBe(200);
    const listBody1 = await listRes1.json();
    expect(listBody1.data.length).toBe(1);
    expect(listBody1.data[0].attributes.name).toBe("Default Project");
    expect(listBody1.data[0].attributes["is-default"]).toBe(true);

    // 2. Create custom project
    const createRes = await request(`/api/v2/organizations/${orgName}/projects`, "POST", {
      data: {
        attributes: {
          name: "Infrastructure",
          description: "Core infra resources",
          "default-execution-mode": "remote",
        },
      },
    });
    expect(createRes.status).toBe(201);
    const createBody = await createRes.json();
    const projectId = createBody.data.id;
    expect(createBody.data.attributes.name).toBe("Infrastructure");

    // Duplicate names are a client conflict, not an unhandled database error.
    const duplicateCreate = await request(`/api/v2/organizations/${orgName}/projects`, "POST", {
      data: { attributes: { name: "Infrastructure" } },
    });
    expect(duplicateCreate.status).toBe(409);
    expect((await duplicateCreate.json()).errors[0]).toMatchObject({ status: "409", title: "Conflict" });

    const duplicateRename = await request(`/api/v2/projects/${listBody1.data[0].id}`, "PATCH", {
      data: { attributes: { name: "Infrastructure" } },
    });
    expect(duplicateRename.status).toBe(409);
    expect((await duplicateRename.json()).errors[0]).toMatchObject({ status: "409", title: "Conflict" });
    const defaultAfterConflict = await request(`/api/v2/projects/${listBody1.data[0].id}`);
    expect((await defaultAfterConflict.json()).data.attributes.name).toBe("Default Project");

    // 3. Show project
    const showRes = await request(`/api/v2/projects/${projectId}`);
    expect(showRes.status).toBe(200);
    const showBody = await showRes.json();
    expect(showBody.data.attributes.description).toBe("Core infra resources");

    // 4. Update project
    const patchRes = await request(`/api/v2/projects/${projectId}`, "PATCH", {
      data: { attributes: { description: "Updated infra description" } },
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.data.attributes.description).toBe("Updated infra description");

    // 5. Delete project
    const deleteRes = await request(`/api/v2/projects/${projectId}`, "DELETE");
    expect(deleteRes.status).toBe(204);
  });

  const binding = (key: string, value: string) => ({ type: "tag-bindings", attributes: { key, value } });
  const relationship = (data: readonly unknown[]) => ({ "tag-bindings": { data } });
  const orgProjects = `/api/v2/organizations/${orgName}/projects`;

  it("persists, includes, filters, replaces and clears the provider's project tag bindings", async () => {
    const create = await request(orgProjects, "POST", {
      data: {
        type: "projects",
        attributes: { name: "Lab" },
        relationships: relationship([binding("env", "dev"), binding("region", "west")]),
      },
    });
    expect(create.status).toBe(201);
    const project = (await create.json()).data;
    const path = `/api/v2/projects/${project.id}`;
    const include = "include=effective_tag_bindings";
    const first = await (await request(`${path}?${include}`)).json();
    expect(first.data.attributes["is-default"]).toBe(false);
    expect(first.included).toMatchObject([
      { type: "effective-tag-bindings", attributes: { key: "env", value: "dev" } },
      { type: "effective-tag-bindings", attributes: { key: "region", value: "west" } },
    ]);
    expect(first.data.relationships["effective-tag-bindings"].data).toEqual(
      first.included.map(({ id, type }: { id: string; type: string }) => ({ id, type })),
    );
    const query = `${orgProjects}?${include}&filter[tagged][0][key]=env&filter[tagged][0][value]=dev&filter[tagged][1][value]=west&page[size]=1`;
    const list = await (await request(query)).json();
    expect(list.meta.pagination["total-count"]).toBe(1);
    expect(list.data[0].id).toBe(project.id);
    expect(list.included).toEqual(first.included);
    expect((await (await request(query.replace("west", "east"))).json()).data).toEqual([]);
    expect((await (await request(query.replace("=dev", "=west"))).json()).data).toEqual([]);

    const patch = (relationships?: Record<string, unknown>) =>
      request(path, "PATCH", {
        data: { type: "projects", attributes: { description: "Lab project" }, relationships },
      });
    expect((await patch()).status).toBe(200);
    expect((await (await request(`${path}?${include}`)).json()).included).toEqual(first.included);
    expect((await patch(relationship([binding("env", "prod")]))).status).toBe(200);
    const changed = await (await request(`${path}?${include}`)).json();
    expect(changed.included).toHaveLength(1);
    expect(changed.included[0]).toMatchObject({ id: first.included[0].id, attributes: { key: "env", value: "prod" } });
    expect((await request(path, "PATCH", { data: { type: "projects", relationships: relationship([]) } })).status).toBe(
      200,
    );
    expect((await (await request(`${path}?${include}`)).json()).included).toEqual([]);
    expect((await request(path, "DELETE")).status).toBe(204);
  });

  it("rejects invalid tag changes atomically and caps additive updates across requests", async () => {
    const tags = Array.from({ length: 10 }, (_, index) => binding(`k${index}`, "val"));
    const create = await request(orgProjects, "POST", {
      data: { type: "projects", attributes: { name: "Tagged" }, relationships: relationship(tags) },
    });
    expect(create.status).toBe(201);
    const path = `/api/v2/projects/${(await create.json()).data.id}`;
    const original = await (await request(`${path}/tag-bindings`)).json();
    expect(original.data).toHaveLength(10);
    for (const invalid of [
      [binding("foo", "first"), binding("foo", "second")],
      [{ type: "other", attributes: { key: "x", value: "y" } }],
      [binding("key", "")],
      [...tags, binding("extra", "extra")],
      null,
    ]) {
      const response = await request(path, "PATCH", {
        data: {
          type: "projects",
          attributes: { name: "Should not change" },
          relationships: { "tag-bindings": { data: invalid } },
        },
      });
      expect(response.status).toBe(422);
    }
    expect((await (await request(path)).json()).data.attributes.name).toBe("Tagged");
    for (const method of ["PATCH", "POST"]) {
      expect(
        (await request(`${path}/tag-bindings`, method, { data: [binding("k0", "altered"), binding("extra", "new")] }))
          .status,
      ).toBe(422);
    }
    expect(await (await request(`${path}/tag-bindings`)).json()).toEqual(original);
    expect((await request(`${path}/tag-bindings`, "PATCH", { data: [binding("k0", "updated")] })).status).toBe(200);
    const remove = await request(`${path}/tag-bindings`, "DELETE", { data: [binding("k1", "val")] });
    expect(remove.status).toBe(204);
    const contenders = await Promise.all(
      ["alice", "robin"].map((key) => request(`${path}/tag-bindings`, "PATCH", { data: [binding(key, "new")] })),
    );
    expect(contenders.map((response) => response.status).sort()).toEqual([200, 422]);
    expect((await (await request(`${path}/tag-bindings`)).json()).data).toHaveLength(10);
    expect((await request(path, "DELETE")).status).toBe(204);
  });

  it("preserves idempotence and complete replacement for generated sequences of provider tag updates", async () => {
    const orgToken = `org-token-${suffix}`;
    await db.insert(apiTokens).values({ id: crypto.randomUUID(), token: hashAuthenticationToken(orgToken), orgId });
    const created = await request(orgProjects, "POST", { data: { attributes: { name: "Generated" } } });
    const path = `/api/v2/projects/${(await created.json()).data.id}`;
    const keys = fc.constantFrom("a", "b", "c", "d", "e", "f", "g", "h", "i", "j");
    const tags = fc.uniqueArray(fc.record({ key: keys, value: fc.constantFrom("one", "two", "three") }), {
      selector: (x) => x.key,
      maxLength: 10,
    });
    await fc.assert(
      fc.asyncProperty(tags, async (entries) => {
        const body = {
          data: { type: "projects", relationships: relationship(entries.map(({ key, value }) => binding(key, value))) },
        };
        const apply = async () => {
          expect((await request(path, "PATCH", body, orgToken)).status).toBe(200);
          return (await (await request(`${path}/tag-bindings`, "GET", undefined, orgToken)).json()).data;
        };
        const observed = await apply();
        expect(observed.map((item: { attributes: unknown }) => item.attributes)).toEqual(
          [...entries].sort((a, b) => a.key.localeCompare(b.key)),
        );
        expect(await apply()).toEqual(observed);
      }),
      { numRuns: 12, seed: 840 },
    );
    expect((await request(path, "DELETE")).status).toBe(204);
  });
});
