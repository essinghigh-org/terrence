import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq, inArray } from "drizzle-orm";
import { app } from "../../src/app";
import { db, getQueryCount, resetQueryCount } from "../../src/db";
import {
  apiTokens,
  organizationMemberships,
  organizations,
  projects,
  stacks,
  users,
  variableSets,
  variableSetVariables,
  variableSetWorkspaces,
  workspaces,
} from "../../src/db/schema";

describe("organization variable set API contract", () => {
  const suffix = crypto.randomUUID();
  const userId = `user-${suffix}`;
  const unrelatedUserId = `other-user-${suffix}`;
  const orgId = `org-${suffix}`;
  const unrelatedOrgId = `other-org-${suffix}`;
  const orgName = `varsets-${suffix}`;
  const token = `user-token-${suffix}`;
  const unrelatedToken = `other-token-${suffix}`;
  const orgToken = `org-token-${suffix}`;
  const workspaceIds = [`workspace-a-${suffix}`, `workspace-b-${suffix}`];
  const unrelatedWorkspaceId = `other-workspace-${suffix}`;
  const detachedWorkspaceId = `detached-workspace-${suffix}`;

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
    await db.insert(users).values([
      { id: userId, username: userId, passwordHash: "unused" },
      { id: unrelatedUserId, username: unrelatedUserId, passwordHash: "unused" },
    ]);
    await db.insert(organizations).values([
      { id: orgId, name: orgName },
      { id: unrelatedOrgId, name: `other-${suffix}` },
    ]);
    await db.insert(organizationMemberships).values([
      { id: crypto.randomUUID(), userId, orgId, role: "owner" },
      { id: crypto.randomUUID(), userId: unrelatedUserId, orgId: unrelatedOrgId, role: "owner" },
    ]);
    await db.insert(apiTokens).values([
      { id: crypto.randomUUID(), token: hashAuthenticationToken(token), userId },
      { id: crypto.randomUUID(), token: hashAuthenticationToken(unrelatedToken), userId: unrelatedUserId },
      { id: crypto.randomUUID(), token: hashAuthenticationToken(orgToken), orgId },
    ]);
    await db.insert(workspaces).values([
      { id: workspaceIds[0]!, name: `alpha-${suffix}`, orgId },
      { id: workspaceIds[1]!, name: `beta-${suffix}`, orgId },
      { id: detachedWorkspaceId, name: `gamma-${suffix}`, orgId },
      { id: unrelatedWorkspaceId, name: `other-${suffix}`, orgId: unrelatedOrgId },
    ]);
  });

  afterAll(async () => {
    await db.delete(organizations).where(inArray(organizations.id, [orgId, unrelatedOrgId]));
    await db.delete(users).where(inArray(users.id, [userId, unrelatedUserId]));
  });

  it("creates, manages, scopes, and deletes organization variable sets", async () => {
    expect(
      (
        await request(`/api/v2/organizations/${orgName}/varsets`, "POST", {
          data: { type: "varsets", attributes: { name: "unsupported", foobar: true } },
        })
      ).status,
    ).toBe(422);

    const created = await request(`/api/v2/organizations/${orgName}/varsets`, "POST", {
      data: {
        type: "varsets",
        attributes: { name: "shared-config", description: "shared values", global: true },
      },
    });
    expect(created.status).toBe(201);
    const createdData = (await created.json()).data;
    const variableSetId = createdData.id as string;
    expect(createdData.attributes).toMatchObject({
      name: "shared-config",
      description: "shared values",
      global: true,
      "var-count": 0,
      "workspace-count": 0,
    });
    expect(createdData.relationships.organization.data).toEqual({ id: orgName, type: "organizations" });
    expect(createdData.relationships.parent.data).toEqual({ id: orgName, type: "organizations" });

    const listed = await request(`/api/v2/organizations/${orgName}/varsets?q=shared&page[size]=1`);
    expect(listed.status).toBe(200);
    const listData = await listed.json();
    expect(listData.data.map((item: any) => item.id)).toEqual([variableSetId]);
    expect(listData.meta.pagination["total-count"]).toBe(1);

    expect((await request(`/api/v2/varsets/${variableSetId}`, "GET", undefined, orgToken)).status).toBe(200);
    expect((await request(`/api/v2/varsets/${variableSetId}`, "GET", undefined, unrelatedToken)).status).toBe(404);

    const updated = await request(`/api/v2/varsets/${variableSetId}`, "PATCH", {
      data: {
        type: "varsets",
        attributes: { name: "shared-renamed", description: null, global: false },
      },
    });
    expect(updated.status).toBe(200);
    expect((await updated.json()).data.attributes).toMatchObject({
      name: "shared-renamed",
      description: null,
      global: false,
    });

    const workspaceRelationships = {
      data: workspaceIds.map((id) => ({ id, type: "workspaces" })),
    };
    expect(
      (await request(`/api/v2/varsets/${variableSetId}/relationships/workspaces`, "POST", workspaceRelationships))
        .status,
    ).toBe(204);
    expect(
      (
        await request(`/api/v2/varsets/${variableSetId}/relationships/workspaces`, "POST", {
          data: [{ id: workspaceIds[0], type: "workspaces" }],
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await request(`/api/v2/varsets/${variableSetId}/relationships/workspaces`, "POST", {
          data: [{ id: unrelatedWorkspaceId, type: "workspaces" }],
        })
      ).status,
    ).toBe(422);
    expect(
      await db.query.variableSetWorkspaces.findMany({
        where: eq(variableSetWorkspaces.variableSetId, variableSetId),
      }),
    ).toHaveLength(2);

    const related = await request(`/api/v2/varsets/${variableSetId}/relationships/workspaces`, "GET");
    expect(related.status).toBe(200);
    expect((await related.json()).data as { id: string; type: string }[]).toEqual(
      [...workspaceIds].sort().map((id) => ({ id, type: "workspaces" })),
    );
    expect(
      (await request(`/api/v2/varsets/${variableSetId}/relationships/workspaces`, "GET", undefined, unrelatedToken))
        .status,
    ).toBe(404);

    // Workspace side: attached variable sets are listed per workspace. Inherited
    // variables are never flattened into the workspace-variable collection.
    const workspaceSets = await request(`/api/v2/workspaces/${workspaceIds[0]}/varsets`);
    expect(workspaceSets.status).toBe(200);
    const workspaceSetsData = (await workspaceSets.json()).data as { id: string }[];
    expect(workspaceSetsData).toHaveLength(1);
    expect(workspaceSetsData[0]!.id).toBe(variableSetId);
    expect(
      (await request(`/api/v2/workspaces/${workspaceIds[0]}/varsets`, "GET", undefined, unrelatedToken)).status,
    ).toBe(404);
    expect((await request(`/api/v2/workspaces/${unrelatedWorkspaceId}/varsets`)).status).toBe(404);
    const noSetWorkspace = await request(`/api/v2/workspaces/${detachedWorkspaceId}/varsets`);
    expect(noSetWorkspace.status).toBe(200);
    expect((await noSetWorkspace.json()).data as unknown[]).toEqual([]);

    const shown = await request(`/api/v2/varsets/${variableSetId}`);
    const shownData = (await shown.json()).data;
    expect(shownData.attributes["workspace-count"]).toBe(2);
    expect(shownData.relationships.workspaces.data.map((item: any) => item.id).sort()).toEqual(
      [...workspaceIds].sort(),
    );

    const addedVariable = await request(`/api/v2/varsets/${variableSetId}/relationships/vars`, "POST", {
      data: {
        type: "vars",
        attributes: {
          key: "TF_TOKEN",
          value: "do-not-leak",
          category: "env",
          sensitive: true,
          hcl: false,
          description: "API token",
        },
      },
    });
    expect(addedVariable.status).toBe(201);
    const variableData = (await addedVariable.json()).data;
    const variableId = variableData.id as string;
    expect(variableData.attributes.value).toBeNull();
    expect(variableData.attributes.sensitive).toBe(true);
    expect(
      (
        await db.query.variableSetVariables.findFirst({
          where: eq(variableSetVariables.id, variableId),
        })
      )?.valueEncrypted,
    ).not.toBeNull();
    const listedVariables = await request(`/api/v2/varsets/${variableSetId}/relationships/vars?page[size]=1`);
    expect(listedVariables.status).toBe(200);
    expect((await listedVariables.json()).data[0].attributes.value).toBeNull();
    expect((await request(`/api/v2/varsets/${variableSetId}/relationships/vars/${variableId}`)).status).toBe(200);
    expect(
      (
        await request(
          `/api/v2/varsets/${variableSetId}/relationships/vars/${variableId}`,
          "GET",
          undefined,
          unrelatedToken,
        )
      ).status,
    ).toBe(404);

    const hclVariable = await request(`/api/v2/varsets/${variableSetId}/relationships/vars`, "POST", {
      data: { type: "vars", attributes: { key: "HCL", value: "true", hcl: true } },
    });
    expect(hclVariable.status).toBe(201);
    const hclData = (await hclVariable.json()).data;
    expect(hclData.attributes.hcl).toBe(true);

    // Regression: PATCH must persist hcl (previously dropped by variableSetVariableUpdate).
    const hclToggle = await request(`/api/v2/varsets/${variableSetId}/relationships/vars`, "PATCH", {
      data: { id: hclData.id, type: "vars", attributes: { hcl: false } },
    });
    expect(hclToggle.status).toBe(200);
    expect((await hclToggle.json()).data.attributes.hcl).toBe(false);

    const stillSensitive = await request(`/api/v2/varsets/${variableSetId}/relationships/vars`, "PATCH", {
      data: { id: variableId, type: "vars", attributes: { sensitive: false, description: "renamed" } },
    });
    expect(stillSensitive.status).toBe(200);
    expect((await stillSensitive.json()).data.attributes).toMatchObject({
      value: null,
      sensitive: true,
      description: "renamed",
    });

    const revealed = await request(`/api/v2/varsets/${variableSetId}/relationships/vars`, "PATCH", {
      data: [{ id: variableId, type: "vars", attributes: { value: "replacement", sensitive: false } }],
    });
    expect(revealed.status).toBe(200);
    expect((await revealed.json()).data[0].attributes).toMatchObject({
      value: "replacement",
      sensitive: false,
    });

    const duplicate = await request(`/api/v2/varsets/${variableSetId}/relationships/vars`, "POST", {
      data: { type: "vars", attributes: { key: "TF_TOKEN", value: "duplicate" } },
    });
    expect(duplicate.status, await duplicate.clone().text()).toBe(422);
    expect(
      (
        await request(
          `/api/v2/varsets/${variableSetId}/relationships/vars`,
          "PATCH",
          { data: { id: variableId, type: "vars", attributes: { value: "cross-org" } } },
          unrelatedToken,
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await request(`/api/v2/varsets/${variableSetId}/relationships/workspaces`, "DELETE", {
          data: [{ id: workspaceIds[1], type: "workspaces" }],
        })
      ).status,
    ).toBe(204);
    expect(
      await db.query.variableSetWorkspaces.findMany({
        where: eq(variableSetWorkspaces.variableSetId, variableSetId),
      }),
    ).toHaveLength(1);

    expect(
      (
        await request(`/api/v2/varsets/${variableSetId}/relationships/vars`, "DELETE", {
          data: [{ id: variableId, type: "vars" }],
        })
      ).status,
    ).toBe(204);
    expect(
      await db.query.variableSetVariables.findFirst({
        where: eq(variableSetVariables.id, variableId),
      }),
    ).toBeUndefined();

    expect(
      (
        await request(`/api/v2/varsets/${variableSetId}/relationships/vars`, "POST", {
          data: { type: "vars", attributes: { key: "CASCADE", value: "yes" } },
        })
      ).status,
    ).toBe(201);

    // VAR-007: JSON:API empty bulk relationship arrays are no-ops, not 422s
    // (the reference format parity). Only endpoints that exist for each relation type are
    // exercised; the property under test is the empty-array handling.
    const emptyWorkspacePost = await request(`/api/v2/varsets/${variableSetId}/relationships/workspaces`, "POST", {
      data: [],
    });
    expect(emptyWorkspacePost.status, await emptyWorkspacePost.clone().text()).toBe(204);
    const emptyDeleteVars = await request(`/api/v2/varsets/${variableSetId}/relationships/vars`, "DELETE", {
      data: [],
    });
    expect(emptyDeleteVars.status, await emptyDeleteVars.clone().text()).toBe(204);
    const emptyDeleteProjects = await request(`/api/v2/varsets/${variableSetId}/relationships/projects`, "DELETE", {
      data: [],
    });
    expect(emptyDeleteProjects.status, await emptyDeleteProjects.clone().text()).toBe(204);
    const emptyDeleteStacks = await request(`/api/v2/varsets/${variableSetId}/relationships/stacks`, "DELETE", {
      data: [],
    });
    expect(emptyDeleteStacks.status, await emptyDeleteStacks.clone().text()).toBe(204);

    // Missing data field (not an empty array) is still rejected.
    const missingData = await request(`/api/v2/varsets/${variableSetId}/relationships/workspaces`, "POST", {});
    expect(missingData.status).toBe(422);

    // VAR-007: duplicate resource ids in a bulk PATCH body are rejected (422).
    const duplicateBulk = await request(`/api/v2/varsets/${variableSetId}/relationships/vars`, "PATCH", {
      data: [
        { id: variableId, type: "vars", attributes: { value: "first" } },
        { id: variableId, type: "vars", attributes: { value: "second" } },
      ],
    });
    expect(duplicateBulk.status).toBe(422);

    expect((await request(`/api/v2/varsets/${variableSetId}`, "DELETE")).status).toBe(204);
    expect(await db.query.variableSets.findFirst({ where: eq(variableSets.id, variableSetId) })).toBeUndefined();
    expect(
      await db.query.variableSetVariables.findMany({
        where: eq(variableSetVariables.variableSetId, variableSetId),
      }),
    ).toHaveLength(0);
    expect(
      await db.query.variableSetWorkspaces.findMany({
        where: eq(variableSetWorkspaces.variableSetId, variableSetId),
      }),
    ).toHaveLength(0);
  });
  it("accepts the provider's parent relation, keeping project ownership immutable", async () => {
    const projectId = `prj-owner-${suffix}`;
    const foreignProjectId = `prj-other-${suffix}`;
    await db.insert(projects).values([
      { id: projectId, name: "owner", orgId },
      { id: foreignProjectId, name: "foreign", orgId: unrelatedOrgId },
    ]);
    const endpoint = `/api/v2/organizations/${orgName}/varsets`;
    const project = { data: { type: "projects", id: projectId } };
    const attributes = { global: false, name: "owned", priority: false };
    const created = await request(endpoint, "POST", {
      data: { type: "varsets", attributes, relationships: { parent: project } },
    });
    expect(created.status).toBe(201);
    const item = (await created.json()).data;
    expect(item.relationships.parent).toEqual(project);
    expect(item.attributes["parent-project-id"]).toBe(projectId);
    const url = `/api/v2/varsets/${item.id}`;
    const changed = await request(url, "PATCH", {
      data: {
        type: "varsets",
        attributes: { name: "mutated" },
        relationships: { parent: { data: { type: "organizations", id: orgName } } },
      },
    });
    expect(changed.status).toBe(422);
    expect((await db.query.variableSets.findFirst({ where: eq(variableSets.id, item.id) }))?.name).toBe("owned");
    for (const [attrs, parent] of [
      [{ ...attributes, global: true }, project],
      [{ ...attributes, "parent-project-id": null }, project],
      [attributes, { data: { type: "projects", id: foreignProjectId } }],
      [attributes, { data: { type: "organizations", id: "wrong" } }],
      [attributes, { data: { type: "workspaces", id: projectId } }],
    ]) {
      expect(
        (await request(endpoint, "POST", { data: { type: "varsets", attributes: attrs, relationships: { parent } } }))
          .status,
      ).toBe(422);
    }
    await db.delete(variableSets).where(eq(variableSets.id, item.id));
  });

  it("applies, replaces and clears provider assignments atomically and resolves import names", async () => {
    const projectId = `prj-import-${suffix}`;
    const stackId = `st-import-${suffix}`;
    await db.insert(projects).values({ id: projectId, orgId, name: "import" });
    await db.insert(stacks).values({ id: stackId, orgId, name: "import" });
    const endpoint = `/api/v2/organizations/${orgName}/varsets`;
    const project = { data: [{ type: "projects", id: projectId }] };
    const assignedStack = { data: [{ type: "stacks", id: stackId }] };
    const created = await request(endpoint, "POST", {
      data: {
        type: "varsets",
        attributes: { name: "shared/import" },
        relationships: { projects: project, parent: { data: { type: "organizations", id: orgName } } },
      },
    });
    expect(created.status).toBe(201);
    const item = (await created.json()).data;
    expect(item.relationships.projects).toEqual(project);
    const url = `/api/v2/varsets/${item.id}`;
    const patch = (kind: string, ids: readonly string[]) =>
      request(`${url}?include=${kind}`, "PATCH", {
        data: {
          type: "varsets",
          attributes: { global: false },
          relationships: { [kind]: { data: ids.map((id) => ({ type: kind, id })) } },
        },
      });
    expect((await patch("workspaces", workspaceIds)).status).toBe(200);
    expect((await patch("stacks", [stackId])).status).toBe(200);
    const projectList = `/api/v2/projects/${projectId}/varsets?include=`;
    expect((await request(projectList, "GET", undefined, unrelatedToken)).status).toBe(404);
    const projectPage = await request(projectList);
    expect(projectPage.status).toBe(200);
    expect((await projectPage.json()).data).toMatchObject([{ id: item.id, attributes: { name: "shared/import" } }]);

    const bad = await request(url, "PATCH", {
      data: {
        type: "varsets",
        attributes: { name: "not persisted" },
        relationships: {
          stacks: { data: [] },
          workspaces: { data: [{ type: "workspaces", id: unrelatedWorkspaceId }] },
        },
      },
    });
    expect(bad.status).toBe(422);
    const after = (await (await request(url)).json()).data;
    expect(after.attributes).toMatchObject({ name: "shared/import", "workspace-count": 2 });
    expect(after.relationships.stacks).toEqual(assignedStack);
    expect(after.relationships.projects).toEqual(project);
    expect((await patch("workspaces", [workspaceIds[0]!])).status).toBe(200);
    const list = await request(`${endpoint}?include=workspaces`);
    expect((await list.json()).included).toMatchObject([
      { id: workspaceIds[0], type: "workspaces", attributes: { name: `alpha-${suffix}` } },
    ]);
    expect((await patch("workspaces", [])).status).toBe(200);
    expect((await patch("stacks", [])).status).toBe(200);
    expect((await (await request(url)).json()).data.relationships).toMatchObject({
      workspaces: { data: [] },
      stacks: { data: [] },
      projects: project,
    });
    await db.delete(variableSets).where(eq(variableSets.id, item.id));
  });

  it("expands inherited rows only with variable-set access and rolls back conflicting inline variables", async () => {
    const projectId = `prj-inherit-${suffix}`;
    await db.insert(projects).values({ id: projectId, orgId, name: "inherit" });
    await db.update(workspaces).set({ projectId }).where(eq(workspaces.id, detachedWorkspaceId));
    const endpoint = `/api/v2/organizations/${orgName}/varsets`;
    const variables = {
      data: [
        { type: "vars", attributes: { key: "REGION", value: "lab-west" } },
        { type: "vars", attributes: { key: "SECRET", value: "never-exposed", sensitive: true } },
      ],
    };
    const create = async (
      attributes: Record<string, unknown>,
      relationships: Record<string, unknown>,
    ): Promise<string> => {
      const result = await request(endpoint, "POST", { data: { type: "varsets", attributes, relationships } });
      expect(result.status).toBe(201);
      return (await result.json()).data.id as string;
    };
    const project = { data: [{ type: "projects", id: projectId }] };
    const attached = await create({ name: "project" }, { vars: variables, projects: project });
    const global = await create({ name: "global", global: true }, {});
    const foreign = await create(
      { name: "other" },
      { workspaces: { data: [{ type: "workspaces", id: workspaceIds[1] }] } },
    );
    const path = `/api/v2/workspaces/${detachedWorkspaceId}/varsets?include=vars`;
    const response = await request(path);
    const page = await response.json();
    expect(page.data.map((row: { id: string }) => row.id)).toEqual([global, attached]);
    expect(page.data[1].relationships.vars.data).toMatchObject([
      { attributes: { key: "REGION", value: "lab-west" } },
      { attributes: { key: "SECRET", value: null, sensitive: true } },
    ]);
    expect(JSON.stringify(page)).not.toContain("never-exposed");
    const restricted = `workspace-read-${suffix}`;
    await db.insert(apiTokens).values({
      id: crypto.randomUUID(),
      token: hashAuthenticationToken(restricted),
      userId,
      scopes: JSON.stringify({ version: 1, orgs: [orgId], permissions: { "variables:read": true } }),
    });
    const restrictedList = await request(path, "GET", undefined, restricted);
    expect(restrictedList.status).toBe(200);
    const restrictedPage = await restrictedList.json();
    expect(restrictedPage.data[1].relationships.vars.meta["can-read-values"]).toBe(false);
    expect(JSON.stringify(restrictedPage)).not.toContain("lab-west");
    const projectList = await request(`/api/v2/projects/${projectId}/varsets?page[size]=1&page[number]=2`);
    const projectPage = await projectList.json();
    expect(projectPage.meta.pagination["total-count"]).toBe(2);
    expect(projectPage.data.map((row: { id: string }) => row.id)).toEqual([attached]);
    const failed = await request(`/api/v2/varsets/${attached}`, "PATCH", {
      data: {
        type: "varsets",
        attributes: { name: "bad" },
        relationships: { vars: variables, projects: { data: [] } },
      },
    });
    expect(failed.status).toBe(422);
    const refreshed = await request(`/api/v2/varsets/${attached}`);
    expect((await refreshed.json()).data).toMatchObject({
      attributes: { name: "project", "var-count": 2 },
      relationships: { projects: project },
    });
    await db.delete(variableSets).where(inArray(variableSets.id, [global, attached, foreign]));
  });

  it("loads a page of assignments with bounded query count and without variable payloads", async () => {
    const rows = Array.from({ length: 24 }, (_, i) => ({
      id: `varset-page-${i}-${suffix}`,
      orgId,
      name: `page-${i}`,
    }));
    await db.insert(variableSets).values(rows);
    await db.insert(variableSetWorkspaces).values(
      rows.map((row) => ({
        id: `link-${row.id}`,
        variableSetId: row.id,
        workspaceId: detachedWorkspaceId,
      })),
    );
    await db.insert(variableSetVariables).values(
      rows.map((row) => ({
        id: `var-${row.id}`,
        variableSetId: row.id,
        key: "shared",
        value: "not-in-summary",
      })),
    );
    const previous = process.env["TERRENCE_QUERY_COUNT"];
    process.env["TERRENCE_QUERY_COUNT"] = "1";
    try {
      for (const path of [`organizations/${orgName}`, `workspaces/${detachedWorkspaceId}`]) {
        resetQueryCount();
        const response = await request(`/api/v2/${path}/varsets?page[size]=100`);
        const queryCount = getQueryCount();
        const body = await response.json();
        expect(body.data).toHaveLength(rows.length);
        expect(body.data[0].relationships.vars.data).toEqual([{ type: "vars", id: `var-${body.data[0].id}` }]);
        expect(JSON.stringify(body)).not.toContain("not-in-summary");
        expect(queryCount).toBeGreaterThan(0);
        expect(queryCount).toBeLessThan(20);
      }
    } finally {
      if (previous === undefined) delete process.env["TERRENCE_QUERY_COUNT"];
      else process.env["TERRENCE_QUERY_COUNT"] = previous;
      await db.delete(variableSets).where(
        inArray(
          variableSets.id,
          rows.map((row) => row.id),
        ),
      );
    }
  });
});
