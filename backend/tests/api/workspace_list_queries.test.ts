import { expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { db, getQueryCount, resetQueryCount } from "../../src/db";
import {
  apiTokens,
  dataRetentionPolicies,
  projects,
  runs,
  stateVersions,
  teams,
  teamWorkspaces,
  workspaces,
  workspaceTags,
} from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { buildStateSummary } from "../../src/lib/state-summary";
import { cleanupSeed, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";

test("workspace pages filter before slicing and aggregate only authorized organization rows", async () => {
  const seed = seedOrg("list-query");
  const other = seedOrg("list-other");
  const id = (name: string): string => `${name}-${seed.suffix}`;
  const headers = jsonHeaders(seed.token);
  const list = async (query: string, credential = headers) => {
    const response = await request(`/api/v2/organizations/${seed.orgName}/workspaces?${query}`, {
      headers: credential,
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    await persistSeed(seed);
    await persistSeed(other);
    await db.insert(projects).values({ id: id("project"), orgId: seed.orgId, name: "Platform" });
    await db.insert(workspaces).values([
      { id: id("alpha"), name: "alpha", orgId: seed.orgId, projectId: id("project"), locked: true },
      { id: id("beta"), name: "beta", orgId: seed.orgId },
      { id: id("gamma"), name: "gamma", orgId: seed.orgId },
      { id: id("hidden"), name: "alpha-secret", orgId: other.orgId, locked: true },
    ]);
    await db.insert(workspaceTags).values({ id: id("tag"), workspaceId: id("gamma"), key: "prod_%", value: "true" });
    await db.insert(dataRetentionPolicies).values([
      { id: id("older"), workspaceId: id("alpha"), deleteOlderThanNDays: 42 },
      { id: id("keep"), workspaceId: id("gamma"), deleteOlderThanNDays: null },
    ]);
    await db.insert(runs).values([
      { id: id("old"), workspaceId: id("alpha"), status: "errored", createdAt: 1 },
      { id: id("new-a"), workspaceId: id("alpha"), status: "applying", createdAt: 2 },
      { id: id("new-b"), workspaceId: id("alpha"), status: "errored", createdAt: 2 },
      { id: id("beta-run"), workspaceId: id("beta"), status: "errored", createdAt: 3 },
      { id: id("other-run"), workspaceId: id("hidden"), status: "errored", createdAt: 3 },
    ]);
    const expectedSummary = { total: 3, locked: 1, "run-statuses": { applying: 1, errored: 1 } };
    const all = await list("include=current_run");
    expect(
      all.data.map(
        (row: { relationships: { "data-retention-policy": { data: unknown } } }) =>
          row.relationships["data-retention-policy"].data,
      ),
    ).toEqual([
      { id: id("older"), type: "data-retention-policy-delete-olders" },
      null,
      { id: id("keep"), type: "data-retention-policy-dont-deletes" },
    ]);
    for (const row of all.data) {
      const detail = await request(`/api/v2/workspaces/${row.id}?include=current_run`, { headers });
      expect((await detail.json()).data).toEqual(row);
    }
    const first = await list("page[size]=1&include=current_run,workspace_summary");
    expect(first.data.map((row: { id: string }) => row.id)).toEqual([id("alpha")]);
    expect(first.included.map((row: { id: string }) => row.id)).toEqual([id("new-a")]);
    expect(first.meta.pagination["total-count"]).toBe(3);
    expect(first.meta["workspace-summary"]).toEqual(expectedSummary);
    const sparse = await list(
      "page[size]=1&include=current_run,workspace_summary&fields[workspaces]=name,current-run,unknown,orgId&fields[runs]=status",
    );
    expect(sparse.data).toEqual([
      {
        id: id("alpha"),
        type: "workspaces",
        links: first.data[0].links,
        attributes: { name: "alpha" },
        relationships: { "current-run": { data: { id: id("new-a"), type: "runs" } } },
      },
    ]);
    expect(sparse.included).toEqual([{ id: id("new-a"), type: "runs", attributes: { status: "applying" } }]);
    expect(sparse.meta).toEqual(first.meta);
    expect(new URL(sparse.links.next).searchParams.get("fields[runs]")).toBe("status");
    expect((await list("page[size]=1&fields[workspaces]=")).data).toEqual([
      { id: id("alpha"), type: "workspaces", links: first.data[0].links },
    ]);
    const picker = await list("fields[workspaces]=name&page[size]=1&page[number]=2&sort=-name&filter[locked]=false");
    expect(picker.data).toEqual([
      { id: id("beta"), type: "workspaces", attributes: { name: "beta" }, links: all.data[1].links },
    ]);
    expect(picker.meta.pagination["total-count"]).toBe(2);
    const last = await list("page[size]=1&sort=-name&include=workspace_summary");
    expect(last.data[0].id).toBe(id("gamma"));
    const filtered = await list("page[size]=1&filter[current-run][status]=errored&include=workspace_summary");
    expect(filtered.data.map((row: { id: string }) => row.id)).toEqual([id("beta")]);
    expect(filtered.meta.pagination["total-count"]).toBe(1);
    expect(filtered.meta["workspace-summary"]).toEqual(expectedSummary);
    expect((await list("filter[locked]=true&filter[project][id]=" + id("project"))).data[0].id).toBe(id("alpha"));
    expect((await list("search[query]=PROD_%25")).data[0].id).toBe(id("gamma"));
    expect((await list("search[query]=a&filter[locked]=false")).data.map((row: { id: string }) => row.id)).toEqual([
      id("beta"),
      id("gamma"),
    ]);
    expect((await list("search[query]=absent&include=workspace_summary")).meta["workspace-summary"]).toEqual(
      expectedSummary,
    );
    for (const invalid of ["sort=unsupported", "filter[locked]=perhaps"]) {
      expect((await request(`/api/v2/organizations/${seed.orgName}/workspaces?${invalid}`, { headers })).status).toBe(
        400,
      );
    }
    // A team credential sees the same permission boundary in rows AND totals.
    const teamToken = `team-token-${seed.suffix}`;
    await db.insert(teams).values({ id: id("team"), orgId: seed.orgId, name: "Readers" });
    await db
      .insert(teamWorkspaces)
      .values({ id: id("grant"), teamId: id("team"), workspaceId: id("beta"), access: "read" });
    await db
      .insert(apiTokens)
      .values({ id: id("token"), token: hashAuthenticationToken(teamToken), teamId: id("team"), orgId: seed.orgId });
    const restricted = await list("include=current_run,workspace_summary", jsonHeaders(teamToken));
    expect(restricted.data.map((row: { id: string }) => row.id)).toEqual([id("beta")]);
    expect(restricted.meta["workspace-summary"]).toEqual({ total: 1, locked: 0, "run-statuses": { errored: 1 } });
    await db.delete(teamWorkspaces).where(eq(teamWorkspaces.id, id("grant")));
    const revoked = await list("include=workspace_summary", jsonHeaders(teamToken));
    expect(revoked.data).toEqual([]);
    expect((await list("fields[workspaces]=name", jsonHeaders(teamToken))).data).toEqual([]);
    expect(revoked.meta["workspace-summary"]).toEqual({ total: 0, locked: 0, "run-statuses": {} });
  } finally {
    await db.delete(apiTokens).where(eq(apiTokens.id, id("token")));
    await db.delete(teamWorkspaces).where(eq(teamWorkspaces.teamId, id("team")));
    await db.delete(teams).where(eq(teams.id, id("team")));
    await db.delete(runs).where(inArray(runs.workspaceId, [id("alpha"), id("beta"), id("hidden")]));
    await db.delete(workspaces).where(inArray(workspaces.orgId, [seed.orgId, other.orgId]));
    await db.delete(projects).where(eq(projects.id, id("project")));
    await cleanupSeed(seed);
    await cleanupSeed(other);
  }
});

test("workspace filters compose before pagination and page size has constant SQL cost", async () => {
  const seed = seedOrg("list-tags");
  const previous = process.env["TERRENCE_QUERY_COUNT"];
  process.env["TERRENCE_QUERY_COUNT"] = "1";
  const list = async (query: string) => {
    resetQueryCount();
    const res = await request(
      `/api/v2/organizations/${seed.orgName}/workspaces?include=current_run,workspace_summary&${query}`,
      {
        headers: jsonHeaders(seed.token),
      },
    );
    expect(res.status).toBe(200);
    return res.json();
  };
  try {
    await persistSeed(seed);
    // Every combination of presence and value, including an unbound tag.
    const rows = ["prod", "dev", null].flatMap((env) =>
      ["eu", "us", null].map((region) => ({
        name: `${env ?? "none"}-${region ?? "none"}`,
        env,
        region,
        id: crypto.randomUUID(),
        orgId: seed.orgId,
      })),
    );
    await db.insert(workspaces).values(rows.map(({ id, name, orgId }) => ({ id, name, orgId })));
    await db
      .insert(workspaceTags)
      .values(
        rows.flatMap(({ id, env, region }) => [
          { id: crypto.randomUUID(), workspaceId: id, key: "lab", value: null },
          ...(env === null ? [] : [{ id: crypto.randomUUID(), workspaceId: id, key: "env", value: env }]),
          ...(region === null ? [] : [{ id: crypto.randomUUID(), workspaceId: id, key: "region", value: region }]),
        ]),
      );
    // The tag-bindings endpoint serializes legacy null values as an empty string.
    expect((await list("filter[tagged][0][key]=lab&filter[tagged][0][value]=")).data).toHaveLength(rows.length);
    await list("page[size]=1");
    const single = getQueryCount();
    expect(single).toBeGreaterThan(0);
    const all = await list("page[size]=100");
    expect(getQueryCount()).toBeLessThanOrEqual(single);
    expect(all.data).toHaveLength(rows.length);
    const prod = "filter[tagged][0][key]=env&filter[tagged][0][value]=prod";
    const eu = "filter[tagged][1][key]=region&filter[tagged][1][value]=eu";
    for (const [query, expected, total] of [
      ["search[tags]=lab,env,env&page[size]=2&page[number]=2", ["dev-us", "prod-eu"], 6],
      ["search[tags]=lab,env&search[exclude-tags]=archived,region", ["dev-none", "prod-none"], 2],
      [`${prod}&page[size]=2&page[number]=2`, ["prod-us"], 3],
      [`${prod}&${eu}`, ["prod-eu"], 1],
      [`search[tags]=env&${eu}`, ["dev-eu", "prod-eu"], 2],
      [`search[exclude-tags]=region&${eu}`, [], 0],
    ] as const) {
      const result = await list(query);
      const names = result.data.map((item: { attributes: { name: string } }) => item.attributes.name);
      expect(names, query).toEqual([...expected]);
      expect(result.meta.pagination["total-count"], query).toBe(total);
      expect(result.meta["workspace-summary"].total, query).toBe(rows.length);
    }
  } finally {
    if (previous === undefined) delete process.env["TERRENCE_QUERY_COUNT"];
    else process.env["TERRENCE_QUERY_COUNT"] = previous;
    await cleanupSeed(seed);
  }
});

test("workspace reads enforce token grants on run and output includes, filters, and totals", async () => {
  const seed = seedOrg("list-scoped");
  const ws = `ws-${seed.suffix}`;
  const path = `/api/v2/organizations/${seed.orgName}/workspaces`;
  const read = async (url: string, token: string) => {
    const response = await request(url, { headers: jsonHeaders(token) });
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: ws, orgId: seed.orgId, name: "scoped" });
    await db.insert(runs).values({ id: `run-${ws}`, workspaceId: ws, status: "applied", createdAt: 1 });
    const statePayload = JSON.stringify({
      version: 4,
      resources: [{ mode: "managed", instances: [{}] }],
      outputs: { host: { value: "server", type: "string" } },
    });
    const summary = buildStateSummary(statePayload);
    await db.insert(stateVersions).values({
      id: `sv-${ws}`,
      workspaceId: ws,
      serial: 1,
      status: "finalized",
      createdAt: 1,
      statePayload,
      stateSummary: JSON.stringify(summary),
      uploadSha256: summary.digest,
    });
    for (const [canReadRuns, canReadState] of [
      [false, false],
      [true, false],
      [false, true],
      [true, true],
    ] as const) {
      const token = crypto.randomUUID();
      await db
        .update(apiTokens)
        .set({
          token: hashAuthenticationToken(token),
          scopes: JSON.stringify({
            version: 1,
            orgs: [seed.orgId],
            workspaces: [ws],
            permissions: { "workspaces:read": true, "runs:read": canReadRuns, "state:read": canReadState },
          }),
        })
        .where(eq(apiTokens.id, seed.tokenId));
      const page = await read(`${path}?include=current_run,workspace_summary`, token);
      expect(page.data.map((row: { id: string }) => row.id)).toEqual([ws]);
      expect(page.data[0].attributes["resource-count"]).toBe(canReadState ? 1 : undefined);
      expect(page.included).toHaveLength(canReadRuns ? 1 : 0);
      expect(page.meta["workspace-summary"]["run-statuses"]).toEqual(canReadRuns ? { applied: 1 } : {});
      expect(page.data[0].relationships["current-run"]?.data?.id).toBe(canReadRuns ? `run-${ws}` : undefined);
      const filtered = await read(`${path}?filter[current-run][status]=applied`, token);
      expect(filtered.meta.pagination["total-count"]).toBe(canReadRuns ? 1 : 0);
      for (const detail of [`${path}/scoped`, `/api/v2/workspaces/${ws}`]) {
        const body = await read(`${detail}?include=current_run,outputs`, token);
        expect(body.data.attributes["resource-count"]).toBe(canReadState ? 1 : undefined);
        expect(body.data.relationships["current-run"]?.data?.id).toBe(canReadRuns ? `run-${ws}` : undefined);
        if (canReadState)
          expect(body.included).toContainEqual(
            expect.objectContaining({ attributes: expect.objectContaining({ value: "server" }) }),
          );
        else expect(JSON.stringify(body)).not.toContain('"server"');
      }
    }
  } finally {
    await cleanupSeed(seed);
  }
});
