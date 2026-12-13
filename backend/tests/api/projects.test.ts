import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { db } from "../../src/db";
import { apiTokens } from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { cleanupSeed, jsonHeaders, persistSeed, request as send, seedOrg } from "./compat_contract_helpers";

describe("project conflicts and provider tag bindings", () => {
  const seed = seedOrg("projects");
  const orgProjects = `/api/v2/organizations/${seed.orgName}/projects`;
  const request = (path: string, method = "GET", body?: unknown, auth = seed.token) =>
    send(path, { method, headers: jsonHeaders(auth), body: body === undefined ? null : JSON.stringify(body) });

  beforeAll(() => persistSeed(seed));
  afterAll(() => cleanupSeed(seed));

  it("reports name conflicts on create and rename without changing the default project", async () => {
    const data = { type: "projects", attributes: { name: "Infrastructure" } };
    const created = await request(orgProjects, "POST", { data });
    expect(created.status).toBe(201);
    const projects = await request(orgProjects);
    expect(projects.status).toBe(200);
    const initial = (await projects.json()).data;
    const defaults = initial.filter(
      (project: { attributes: Record<string, unknown> }) => project.attributes["is-default"] === true,
    );
    expect(defaults).toMatchObject([{ attributes: { name: "Default Project" } }]);
    const defaultPath = `/api/v2/projects/${defaults[0].id}`;
    for (const [path, method] of [
      [orgProjects, "POST"],
      [defaultPath, "PATCH"],
    ] as const) {
      const conflict = await request(path, method, { data });
      expect(conflict.status).toBe(409);
      expect((await conflict.json()).errors[0]).toMatchObject({ status: "409", title: "Conflict" });
    }
    const current = await request(defaultPath);
    expect((await current.json()).data.attributes).toMatchObject({ name: "Default Project", "is-default": true });
    expect((await request(`/api/v2/projects/${(await created.json()).data.id}`, "DELETE")).status).toBe(204);
  });

  const binding = (key: string, value: string) => ({ type: "tag-bindings", attributes: { key, value } });
  const relationship = (data: readonly unknown[]) => ({ "tag-bindings": { data } });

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

    const orgToken = crypto.randomUUID();
    await db
      .insert(apiTokens)
      .values({ id: crypto.randomUUID(), token: hashAuthenticationToken(orgToken), orgId: seed.orgId });
    const patch = (relationships?: Record<string, unknown>) =>
      request(
        path,
        "PATCH",
        {
          data: { type: "projects", id: project.id, attributes: { description: "Lab project" }, relationships },
        },
        orgToken,
      );
    expect((await patch()).status).toBe(200);
    expect((await (await request(`${path}?${include}`)).json()).included).toEqual(first.included);
    const production = relationship([binding("env", "prod")]);
    expect((await patch(production)).status).toBe(200);
    const changed = await (await request(`${path}?${include}`)).json();
    expect(changed.included).toHaveLength(1);
    expect(changed.included[0]).toMatchObject({ id: first.included[0].id, attributes: { key: "env", value: "prod" } });
    const bindings = async () => {
      const response = await request(`${path}/tag-bindings`, "GET", undefined, orgToken);
      expect(response.status).toBe(200);
      return (await response.json()).data;
    };
    const beforeReplay = await bindings();
    expect(beforeReplay).toMatchObject([binding("env", "prod")]);
    expect((await patch(production)).status).toBe(200);
    expect(await bindings()).toEqual(beforeReplay);
    expect((await patch(relationship([]))).status).toBe(200);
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
    const final = (await (await request(`${path}/tag-bindings`)).json()).data;
    const winner = contenders[0]?.status === 200 ? "alice" : "robin";
    expect(final).toHaveLength(10);
    expect(final).toContainEqual(expect.objectContaining(binding(winner, "new")));
    expect(final).toContainEqual(expect.objectContaining(binding("k0", "updated")));
    expect((await request(path, "DELETE")).status).toBe(204);
  });
});
