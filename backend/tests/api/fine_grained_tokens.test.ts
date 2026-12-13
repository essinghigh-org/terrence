import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db, getQueryCount, getQueryLog, isPostgres, resetQueryCount, setQueryLogging } from "../../src/db";
import {
  agentJobs,
  agents,
  agentPools,
  apiTokens,
  auditLogs,
  configurationVersions,
  organizationMemberships,
  policies,
  policySetParameters,
  policySets,
  projects,
  runs,
  stateVersions,
  teams,
  teamMemberships,
  users,
  workspaceVariables,
  workspaces,
  workspaceTags,
} from "../../src/db/schema";
import { envFlag } from "../../src/lib/env";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { MAX_TAG_RULE_DEPTH } from "../../src/lib/token-scopes";
import { variableValueForRead } from "../../src/lib/variable-crypto";
import {
  cleanupSeed,
  expectErrorResponse,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

function seed() {
  const org = seedOrg("scoped");
  const { suffix } = org;
  return {
    ...org,
    orgPath: `/api/v2/organizations/${org.orgName}`,
    tokensPath: `/api/v2/users/${org.userId}/authentication-tokens`,
    projectA: `prj-a-${suffix}`,
    projectB: `prj-b-${suffix}`,
    wsA1: `ws-a1-${suffix}`,
    wsA2: `ws-a2-${suffix}`,
    wsB1: `ws-b1-${suffix}`,
    tagWsId: `ws-tag-${suffix}`,
    halfMatch: `ws-half-${suffix}`,
  };
}

// Fresh owners keep normal per-principal rate limits in effect and isolate changes to grants and memberships.
let s: ReturnType<typeof seed>;
beforeEach(async () => {
  s = seed();
  await persistSeed(s);
  await db.insert(projects).values([
    { id: s.projectA, orgId: s.orgId, name: "Network" },
    { id: s.projectB, orgId: s.orgId, name: "Applications" },
  ]);
  await db.insert(workspaces).values([
    { id: s.wsA1, orgId: s.orgId, projectId: s.projectA, name: "ws-a1" },
    { id: s.wsA2, orgId: s.orgId, projectId: s.projectA, name: "ws-a2" },
    { id: s.wsB1, orgId: s.orgId, projectId: s.projectB, name: "ws-b1" },
    { id: s.tagWsId, orgId: s.orgId, projectId: s.projectB, name: "ws-tag" },
    { id: s.halfMatch, orgId: s.orgId, projectId: s.projectB, name: "ws-and-half" },
  ]);
  await db.insert(workspaceTags).values([
    { id: crypto.randomUUID(), workspaceId: s.tagWsId, key: "environment", value: "prod" },
    { id: crypto.randomUUID(), workspaceId: s.wsA1, key: "region", value: "west" },
    { id: crypto.randomUUID(), workspaceId: s.wsA1, key: "team", value: "network" },
    { id: crypto.randomUUID(), workspaceId: s.wsA2, key: "tier", value: "shared" },
    { id: crypto.randomUUID(), workspaceId: s.halfMatch, key: "region", value: "west" },
  ]);
});
afterEach(() => cleanupSeed(s));

const get = (path: string, token: string) => request(path, { headers: jsonHeaders(token) });
const post = (path: string, token: string, data?: unknown) =>
  request(path, {
    method: "POST",
    headers: jsonHeaders(token),
    body: data === undefined ? null : JSON.stringify({ data }),
  });
const ids = (items: { id: string }[]) => items.map(({ id }) => id);
const read = async (path: string, token: string) => {
  const response = await get(path, token);
  expect(response.status, path).toBe(200);
  return response.json();
};
const createToken = (scopes: unknown) =>
  post(s.tokensPath, s.token, { type: "authentication-tokens", attributes: { description: "Automation", scopes } });

async function issue(permissions: Record<string, boolean>, selectors: Record<string, unknown> = {}) {
  const response = await createToken({ version: 1, orgs: [s.orgId], ...selectors, permissions });
  const created = await expectSuccessResponse(response, 201, "authentication-tokens");
  const secret = created.attributes["token"];
  if (typeof secret !== "string" || !secret) throw new Error("Missing scoped token");
  return { id: created.id, secret };
}

const rpc = (token: string, method: string, params: Record<string, unknown>) =>
  request("/mcp", {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
async function listTools(token: string): Promise<string[]> {
  const response = await rpc(token, "tools/list", {});
  expect(response.status).toBe(200);
  return (await response.json()).result.tools.map((tool: { name: string }) => tool.name);
}
async function call(token: string, name: string, args: Record<string, unknown>) {
  const response = await rpc(token, "tools/call", { name, arguments: args });
  expect(response.status, name).toBe(200);
  return response.json();
}
async function tool(token: string, name: string, args: Record<string, unknown>) {
  const document = await call(token, name, args);
  expect(document.result?.isError, name).toBe(false);
  const { content, structuredContent } = document.result;
  expect(JSON.parse(content[0].text)).toEqual(structuredContent);
  return structuredContent;
}

describe("fine-grained user tokens", () => {
  it("rejects invalid scopes at issuance and fails closed on malformed stored scopes for REST and MCP", async () => {
    await expectErrorResponse(await createToken({ version: 1, orgs: [], permissions: {} }), 422);
    const token = await issue({ "workspaces:read": true });
    const path = `/api/v2/workspaces/${s.wsA1}`;
    expect((await get(path, token.secret)).status).toBe(200);
    await db.update(apiTokens).set({ scopes: "{not-valid-json" }).where(eq(apiTokens.id, token.id));
    expect((await get(path, token.secret)).status).toBe(401);
    expect((await rpc(token.secret, "tools/list", {})).status).toBe(401);
    expect((await get("/mcp", token.secret)).status).toBe(401);
  });

  it("restricts even a site administrator's global variable list to selected organizations", async () => {
    const other = seedOrg("foreign");
    try {
      await persistSeed(other);
      await db.update(users).set({ isSiteAdmin: true }).where(eq(users.id, s.userId));
      const foreignWorkspace = `ws-${other.suffix}`;
      await db.insert(workspaces).values({ id: foreignWorkspace, orgId: other.orgId, name: "outside" });
      const allowed = `var-${s.suffix}`;
      const denied = `var-${other.suffix}`;
      await db.insert(workspaceVariables).values([
        { id: allowed, workspaceId: s.wsA1, key: "REGION", value: "west", category: "terraform" },
        { id: denied, workspaceId: foreignWorkspace, key: "REGION", value: "east", category: "terraform" },
      ]);
      const token = await issue({ "variables:read": true });
      const global = await read("/api/v2/vars", s.token);
      expect(ids(global.data)).toContain(denied);
      const scoped = await read("/api/v2/vars", token.secret);
      expect(ids(scoped.data)).toEqual([allowed]);
    } finally {
      await cleanupSeed(other);
    }
  });

  it("filters workspace lists, totals and direct reads by workspace, project or tag", async () => {
    for (const [selectors, visible] of [
      [{ workspaces: [s.wsA1] }, [s.wsA1]],
      [{ projects: [s.projectA] }, [s.wsA1, s.wsA2]],
      [{ tags: [{ key: "environment", value: "prod" }] }, [s.tagWsId]],
    ] as const) {
      const { secret } = await issue({ "workspaces:read": true }, selectors);
      const list = await read(`${s.orgPath}/workspaces`, secret);
      expect(ids(list.data)).toEqual([...visible]);
      expect(list.meta.pagination["total-count"]).toBe(visible.length);
      expect((await read(`/api/v2/workspaces/${visible[0]}`, secret)).data.id).toBe(visible[0]);
      await expectErrorResponse(await get(`/api/v2/workspaces/${s.wsB1}`, secret), 404);
    }
  });

  it("requires state:read and a matching workspace to return a finalized state version", async () => {
    const stateId = `sv-${s.suffix}`;
    const statePayload = JSON.stringify({ version: 4, serial: 7, resources: [], outputs: {} });
    await db.insert(stateVersions).values([
      { id: stateId, workspaceId: s.wsA1, serial: 7, status: "finalized", statePayload },
      { id: `other-${stateId}`, workspaceId: s.wsA2, serial: 7, status: "finalized", statePayload },
    ]);
    const selection = { workspaces: [s.wsA1] };
    const workspace = await issue({ "workspaces:read": true }, selection);
    const state = await issue({ "workspaces:read": true, "state:read": true }, selection);
    const path = (id: string) => `/api/v2/workspaces/${id}/current-state-version`;
    await expectErrorResponse(await get(path(s.wsA1), workspace.secret), 404);
    await expectErrorResponse(await get(path(s.wsA2), state.secret), 404);
    const current = await expectSuccessResponse(await get(path(s.wsA1), state.secret), 200, "state-versions");
    expect(current.id).toBe(stateId);
    expect(current.attributes["serial"]).toBe(7);
    expect(current.attributes["hosted-state-download-url"]).toBeString();
  });

  it("rejects project moves and out-of-scope creates before revealing name conflicts or creating a default", async () => {
    const { secret } = await issue({ "workspaces:write": true }, { projects: [s.projectA] });
    const move = await post(`/api/v2/projects/${s.projectB}/relationships/workspaces`, secret, [
      { type: "workspaces", id: s.wsA1 },
    ]);
    await expectErrorResponse(move, 404);
    expect((await read(`/api/v2/workspaces/${s.wsA1}`, secret)).data.relationships.project.data.id).toBe(s.projectA);
    const create = (name: string, project?: string) =>
      post(`${s.orgPath}/workspaces`, secret, {
        type: "workspaces",
        attributes: { name },
        ...(project && { relationships: { project: { data: { type: "projects", id: project } } } }),
      });
    await expectErrorResponse(await create("ws-b1", s.projectB), 403);
    const hasDefault = async () =>
      (await db.query.projects.findMany({ where: eq(projects.orgId, s.orgId) })).some((project) => project.isDefault);
    expect(await hasDefault()).toBe(false);
    await expectErrorResponse(await create("new-workspace"), 403);
    expect(await hasDefault()).toBe(false);
    const created = await expectSuccessResponse(await create("new-workspace", s.projectA), 201, "workspaces");
    expect(created.relationships?.["project"]).toMatchObject({ data: { id: s.projectA } });
  });

  it("checks settings:read separately from ownership and organization selection", async () => {
    const other = seedOrg("other-settings");
    try {
      await persistSeed(other);
      await db
        .insert(organizationMemberships)
        .values({ id: crypto.randomUUID(), orgId: other.orgId, userId: s.userId, role: "owner" });
      const without = await issue({ "workspaces:read": true });
      const settings = await issue({ "settings:read": true });
      for (const suffix of ["", "/reserved-tag-keys", "/entitlement-set"]) {
        const path = s.orgPath + suffix;
        await expectErrorResponse(await get(path, without.secret), 404);
        expect((await get(path, settings.secret)).status, path).toBe(200);
      }
      const foreign = `/api/v2/organizations/${other.orgName}`;
      expect((await get(foreign, s.token)).status).toBe(200);
      await expectErrorResponse(await get(foreign, settings.secret), 404);
    } finally {
      await cleanupSeed(other);
    }
  });

  it("cannot mint an unrestricted token through either user endpoint", async () => {
    const scoped = await issue({ "workspaces:read": true }, { workspaces: [s.wsA1] });
    for (const path of [s.tokensPath, "/api/v2/tokens"]) {
      await expectErrorResponse(
        await post(path, scoped.secret, {
          type: "authentication-tokens",
          attributes: { description: "escalation" },
        }),
        403,
      );
    }
    const tokens = await read(s.tokensPath, s.token);
    expect(ids(tokens.data).sort()).toEqual([s.tokenId, scoped.id].sort());
  });

  it("separates run and workspace access on detail and history, including signed URL includes", async () => {
    const runId = `run-${s.suffix}`;
    await db.insert(runs).values({ id: runId, workspaceId: s.wsA1, status: "planned", createdAt: Date.now() });
    const selectors = { workspaces: [s.wsA1] };
    const runsOnly = await issue({ "runs:read": true }, selectors);
    const workspaceOnly = await issue({ "workspaces:read": true }, selectors);
    const both = await issue({ "runs:read": true, "workspaces:read": true }, selectors);
    const workspacePath = `/api/v2/workspaces/${s.wsA1}`;
    const runPath = `/api/v2/runs/${runId}`;
    expect((await read(runPath, runsOnly.secret)).data.id).toBe(runId);
    await expectErrorResponse(await get(workspacePath, runsOnly.secret), 404);
    await expectErrorResponse(await get(runPath, workspaceOnly.secret), 404);
    expect((await read(runPath, both.secret)).data.id).toBe(runId);
    expect((await read(workspacePath, both.secret)).data.id).toBe(s.wsA1);
    const note = await expectSuccessResponse(
      await post(runPath + "/comments", s.token, { type: "comments", attributes: { body: "Check the plan" } }),
      201,
      "comments",
    );
    const event = `/api/v2/run-events/re-${note.id}`;
    const elsewhere = await issue({ "runs:read": true }, { workspaces: [s.wsA2] });
    for (const path of [runPath + "/run-events", event]) {
      await expectErrorResponse(await get(path, workspaceOnly.secret), 404);
      await expectErrorResponse(await get(path, elsewhere.secret), 404);
    }
    expect((await read(runPath + "/run-events", runsOnly.secret)).data).toContainEqual(
      (await read(event, runsOnly.secret)).data,
    );
    for (const query of ["", "?include=plan", "?include=apply,workspace"]) {
      const history = `${workspacePath}/runs${query}`;
      await expectErrorResponse(await get(history, workspaceOnly.secret), 404);
      expect(ids((await read(history, runsOnly.secret)).data)).toEqual([runId]);
      await expectErrorResponse(await get(`/api/v2/workspaces/${s.wsA2}/runs${query}`, runsOnly.secret), 404);
    }
  });

  it("persists normalized scopes issued through the frontend and applies them to the returned credential", async () => {
    const scopes = {
      version: 1,
      orgs: [s.orgId],
      workspaces: [s.wsA1],
      permissions: { "workspaces:read": true, "state:read": true },
    };
    const response = await post("/api/v2/tokens", s.token, {
      type: "tokens",
      attributes: { description: "frontend-scoped", scopes },
    });
    expect(response.status).toBe(201);
    const { data } = await response.json();
    const normalized = { ...scopes, projects: null, tags: null };
    expect(data.attributes.scopes).toEqual(normalized);
    const token = data.attributes.token;
    expect((await get(`/api/v2/workspaces/${s.wsA1}`, token)).status).toBe(200);
    expect((await get(`/api/v2/workspaces/${s.wsB1}`, token)).status).toBe(404);
    const saved = await read(s.tokensPath, s.token);
    expect(saved.data).toContainEqual(
      expect.objectContaining({
        id: data.id,
        attributes: expect.objectContaining({ scopes: normalized, token: null }),
      }),
    );
  });
});

describe("scoped MCP tools", () => {
  it("intersects selected organizations with actual membership and enforces named workspace access", async () => {
    const other = seedOrg("other-mcp");
    try {
      await persistSeed(other);
      const { secret } = await issue(
        { "workspaces:read": true },
        { orgs: [s.orgId, other.orgId], workspaces: [s.wsA1] },
      );
      expect(ids(await tool(secret, "list_organizations", {}))).toEqual([s.orgId]);
      expect((await tool(secret, "get_workspace", { org: s.orgName, name: "ws-a1" })).id).toBe(s.wsA1);
      const denied = await call(secret, "get_workspace", { org: s.orgName, name: "ws-b1" });
      expect(denied.result.isError).toBe(true);
      expect(denied.result.structuredContent.error.category).toBe("forbidden");
      expect(denied.result.content[0].text).toContain("Not authorized");

      await db
        .insert(organizationMemberships)
        .values({ id: crypto.randomUUID(), orgId: other.orgId, userId: s.userId, role: "owner" });
      const orgOnly = await issue({ "workspaces:read": true });
      expect(ids(await tool(orgOnly.secret, "list_organizations", {}))).toEqual([s.orgId]);
      expect(ids(await tool(secret, "list_organizations", {})).sort()).toEqual([s.orgId, other.orgId].sort());
    } finally {
      await cleanupSeed(other);
    }
  });

  it("applies organization, selection and literal search before paginating discovery", async () => {
    const foreign = seedOrg("foreign-mcp");
    try {
      await persistSeed(foreign);
      await db.insert(workspaces).values({ id: `ws-${foreign.suffix}`, orgId: foreign.orgId, name: "ws-a1" });
      for (const selection of [null, [s.wsA2], []]) {
        const { secret } = await issue({ "workspaces:read": true }, { workspaces: selection });
        const list = async (args: Record<string, unknown>) =>
          ids(await tool(secret, "get_workspace", { org: s.orgName, ...args }));
        const matching = selection ?? [s.wsA1, s.wsA2, s.halfMatch];
        expect(await list({})).toEqual(selection ?? [...matching, s.wsB1, s.tagWsId]);
        for (let offset = 0; offset <= matching.length; offset++) {
          expect(await list({ search: "ws-a", limit: 1, offset })).toEqual(matching.slice(offset, offset + 1));
        }
        expect(await list({ search: "%" })).toEqual([]);
      }
    } finally {
      await cleanupSeed(foreign);
    }
  });

  it("filters tools/list and rejects direct calls without the required grant", async () => {
    const scoped = { workspaces: [s.wsA1] };
    const basic = await issue({ "workspaces:read": true }, scoped);
    const broad = await issue(
      {
        "workspaces:read": true,
        "settings:read": true,
        "state:read": true,
        "runs:read": true,
        "variables:read": true,
      },
      scoped,
    );
    const workspace = await listTools(basic.secret);
    const all = await listTools(broad.secret);
    for (const name of ["list_organizations", "get_workspace"]) {
      expect(workspace).toContain(name);
      expect(all).toContain(name);
    }
    for (const name of ["get_workspace_state", "get_run", "get_workspace_vars", "get_org_settings"]) {
      expect(workspace).not.toContain(name);
      expect(all).toContain(name);
    }
    for (const name of [
      "create_workspace_variable",
      "lock_workspace",
      "unlock_workspace",
      "create_project",
      "create_workspace",
    ]) {
      expect(workspace).not.toContain(name);
      expect(all).not.toContain(name);
    }
    const ws = { workspace_id: s.wsA1 };
    for (const [name, args] of [
      ["get_workspace_state", ws],
      ["create_workspace_variable", { ...ws, key: "K", value: "v" }],
      ["lock_workspace", ws],
      ["create_workspace", { org: s.orgName, name: "new" }],
    ] as const) {
      expect((await call(basic.secret, name, args)).error.code, name).toBe(-32001);
    }
  });

  it("masks sensitive writes and reads, rotates ciphertext only for value changes", async () => {
    const { secret } = await issue(
      { "workspaces:read": true, "variables:read": true, "variables:write": true },
      { workspaces: [s.wsA1] },
    );
    const ws = { workspace_id: s.wsA1 };
    const plain = await tool(secret, "create_workspace_variable", { ...ws, key: "MCP_KEY", value: "ordinary" });
    expect(plain).toMatchObject({ key: "MCP_KEY", id: expect.any(String) });
    const hidden = await tool(secret, "create_workspace_variable", {
      ...ws,
      key: "MCP_SECRET",
      value: "initial-value",
      sensitive: true,
    });
    expect(hidden.value).toBeNull();
    const listed = await tool(secret, "get_workspace_vars", ws);
    expect(listed).toContainEqual(expect.objectContaining({ id: hidden.id, sensitive: true, value: null }));
    expect(listed).toContainEqual(expect.objectContaining({ id: plain.id, sensitive: false, value: "ordinary" }));

    const ciphertext = async (expected: string) => {
      const row = await db.query.workspaceVariables.findFirst({ where: eq(workspaceVariables.id, hidden.id) });
      if (!row) throw new Error("Missing sensitive variable");
      expect(row.value).toBe("");
      expect(row.valueEncrypted).toBeTruthy();
      expect(await variableValueForRead(row)).toBe(expected);
      return row.valueEncrypted;
    };
    const before = await ciphertext("initial-value");
    const update = (changes: Record<string, string>) =>
      tool(secret, "update_workspace_variable", { ...ws, variable_id: hidden.id, ...changes });
    expect((await update({ value: "rotated-value" })).value).toBeNull();
    const rotated = await ciphertext("rotated-value");
    expect(rotated).not.toBe(before);
    expect((await update({ description: "rotated" })).value).toBeNull();
    expect(await ciphertext("rotated-value")).toBe(rotated);
  });

  it("checks workspace lock and create grants independently and persists the changes", async () => {
    const locker = await issue({ "workspaces:read": true, "workspaces:lock": true }, { workspaces: [s.wsA1] });
    const writer = await issue({ "workspaces:write": true });
    const ws = { workspace_id: s.wsA1 };
    const currentLock = async () => (await db.query.workspaces.findFirst({ where: eq(workspaces.id, s.wsA1) }))?.locked;
    expect((await tool(locker.secret, "lock_workspace", { ...ws, reason: "mcp" })).locked).toBe(true);
    expect(await currentLock()).toBe(true);
    await tool(locker.secret, "unlock_workspace", ws);
    expect(await currentLock()).toBe(false);
    const create = { org: s.orgName, name: "new" };
    expect((await call(locker.secret, "create_workspace", create)).error.code).toBe(-32001);
    const created = await tool(writer.secret, "create_workspace", create);
    expect(await db.query.workspaces.findFirst({ where: eq(workspaces.id, created.id) })).toMatchObject({
      name: "new",
      orgId: s.orgId,
    });
  });
});

describe("fine-grained tag expressions", () => {
  // Regression: 49432b0
  it("keeps tag-scoped pages and totals accurate across a large organization without per-workspace queries", async () => {
    const { secret } = await issue({ "workspaces:read": true }, { tags: [{ key: "environment", value: "prod" }] });
    const previous = process.env["TERRENCE_QUERY_COUNT"];
    process.env["TERRENCE_QUERY_COUNT"] = "1";
    const page = async (number: number) => {
      resetQueryCount();
      const body = await read(
        `${s.orgPath}/workspaces?fields[workspaces]=name&page[size]=100&page[number]=${number}`,
        secret,
      );
      if (!isPostgres) {
        // Exercise the request against a 999-parameter budget even on SQLite builds with higher limits.
        const bindings = getQueryLog().map((sql) => sql.match(/\?/g)?.length ?? 0);
        expect(Math.max(...bindings)).toBeGreaterThan(0);
        expect(Math.max(...bindings)).toBeLessThanOrEqual(999);
      }
      return { rows: ids(body.data), total: body.meta.pagination["total-count"], queries: getQueryCount() };
    };
    try {
      if (!isPostgres) setQueryLogging(true);
      const baseline = await page(1);
      expect(baseline.rows).toEqual([s.tagWsId]);
      expect(baseline.queries).toBeGreaterThan(0);

      // Span multiple tag lookup batches, with allowed and denied rows
      // interleaved in the alphabetical order seen by API clients.
      const expected: string[] = [];
      for (let offset = 0; offset < 1001; offset += 100) {
        const batch = Array.from({ length: Math.min(100, 1001 - offset) }, (_, index) => ({
          id: `ws-${s.suffix}-${offset + index}`,
          name: `fleet-${String(offset + index).padStart(4, "0")}`,
          orgId: s.orgId,
        }));
        await db.insert(workspaces).values(batch);
        const tags = batch.map(({ id }, index) => ({
          id: crypto.randomUUID(),
          workspaceId: id,
          key: "environment",
          value: index % 4 === 0 ? "prod" : "dev",
        }));
        await db.insert(workspaceTags).values(tags);
        expected.push(...tags.filter((tag) => tag.value === "prod").map((tag) => tag.workspaceId));
      }
      expected.push(s.tagWsId);
      const visible: string[] = [];
      for (const number of [1, 2, 3]) {
        const result = await page(number);
        expect(result.total).toBe(expected.length);
        expect(result.queries).toBeGreaterThan(0);
        expect(result.queries).toBeLessThanOrEqual(baseline.queries + 2);
        visible.push(...result.rows);
      }
      expect(visible).toEqual(expected);
    } finally {
      if (!isPostgres) setQueryLogging(envFlag("TERRENCE_QUERY_LOG"));
      if (previous === undefined) delete process.env["TERRENCE_QUERY_COUNT"];
      else process.env["TERRENCE_QUERY_COUNT"] = previous;
    }
  });

  it("requires both conditions in the AND branch, accepts the alternative and round-trips the expression", async () => {
    const tags = {
      combinator: "OR",
      rules: [
        {
          combinator: "AND",
          rules: [
            { key: "region", value: "west" },
            { key: "team", value: "network" },
          ],
        },
        { key: "tier", value: "shared" },
      ],
    };
    const permissions = { "workspaces:read": true };
    const { secret, id } = await issue(permissions, { tags });
    const list = await read(`${s.orgPath}/workspaces`, secret);
    expect(ids(list.data)).toEqual([s.wsA1, s.wsA2]);
    await expectErrorResponse(await get(`/api/v2/workspaces/${s.halfMatch}`, secret), 404);
    const tokens = await read(s.tokensPath, s.token);
    const saved = tokens.data.find((entry: { id: string }) => entry.id === id);
    expect(saved.attributes.scopes).toEqual({
      version: 1,
      orgs: [s.orgId],
      projects: null,
      workspaces: null,
      tags,
      permissions,
    });
  });

  it("keeps legacy empty tag arrays unrestricted and rejects ambiguous or excessively deep expressions", async () => {
    const permissions = { "workspaces:read": true };
    const legacy = await issue(permissions, { tags: [] });
    expect(ids((await read(`${s.orgPath}/workspaces`, legacy.secret)).data).sort()).toEqual(
      [s.wsA1, s.wsA2, s.halfMatch, s.wsB1, s.tagWsId].sort(),
    );
    const create = (tags: unknown) => createToken({ version: 1, orgs: [s.orgId], tags, permissions });
    const leaf = { key: "region", value: "west" };
    await expectErrorResponse(await create({ combinator: "XOR", rules: [leaf] }), 422);
    for (const tags of [
      { combinator: "OR", rules: [] },
      { combinator: "AND", rules: [] },
      { combinator: "OR", rules: [{ combinator: "AND", rules: [] }] },
    ]) {
      const response = await create(tags);
      expect(response.status).toBe(422);
      expect((await response.json()).errors[0].detail).toContain("at least one rule");
    }
    let rule: unknown = leaf;
    for (let i = 0; i < MAX_TAG_RULE_DEPTH; i++) rule = { combinator: "AND", rules: [rule] };
    const atLimit = { combinator: "OR", rules: [rule] };
    expect((await create(atLimit)).status).toBe(201);
    const tooDeep = await create({ combinator: "OR", rules: [atLimit] });
    expect(tooDeep.status).toBe(422);
    expect((await tooDeep.json()).errors[0].detail).toContain("nesting depth");
  });
});

describe("fine-grained run actions", () => {
  beforeEach(async () => {
    await db.insert(configurationVersions).values({ id: `cv-${s.suffix}`, workspaceId: s.wsA1, status: "uploaded" });
  });
  const create = (token: string) =>
    post(`/api/v2/workspaces/${s.wsA1}/runs`, token, { type: "runs", attributes: { message: "scoped run" } });
  const pending = async (token = s.token) => {
    const run = await expectSuccessResponse(await create(token), 201, "runs");
    expect(run.attributes["status"]).toBe("pending");
    return run.id;
  };
  const current = async (id: string) => (await db.query.runs.findFirst({ where: eq(runs.id, id) }))?.status;
  const grant = (...actions: string[]) =>
    issue(
      {
        "workspaces:read": true,
        "runs:read": true,
        ...Object.fromEntries(actions.map((action) => [`runs:${action}`, true])),
      },
      { workspaces: [s.wsA1] },
    );
  const act = (token: string, id: string, action: string) => post(`/api/v2/runs/${id}/actions/${action}`, token);

  it("allows planning without applying or terminating a run, and applying without creating or terminating", async () => {
    const pool = `pool-${s.suffix}`;
    await db.insert(agentPools).values({ id: pool, orgId: s.orgId, name: "Review", organizationScoped: true });
    await db.update(workspaces).set({ executionMode: "agent", agentPoolId: pool }).where(eq(workspaces.id, s.wsA1));
    const planner = await grant("plan");
    const approver = await grant("apply");
    await expectErrorResponse(await create(approver.secret), 403);
    const id = await pending(planner.secret);
    for (const { secret } of [planner, approver]) {
      const { attributes } = (await read(`/api/v2/runs/${id}`, secret)).data;
      expect(attributes.permissions).toMatchObject({
        "can-comment": secret === planner.secret,
        "can-cancel": false,
        "can-discard": false,
        "can-force-execute": false,
      });
    }
    for (const action of ["discard", "cancel"]) {
      await expectErrorResponse(await act(planner.secret, id, action), 403);
      await expectErrorResponse(await act(approver.secret, id, action), 403);
    }
    await expectErrorResponse(await act(planner.secret, id, "apply"), 403);
    expect(await current(id)).toBe("pending");
    // Once the agent has returned a plan, only the approver may release an
    // apply job. No agent consumes the queued work in this isolated database.
    await db.update(runs).set({ status: "planned" }).where(eq(runs.id, id));
    for (const [token, allowed] of [
      [planner.secret, false],
      [approver.secret, true],
    ] as const) {
      const { attributes } = (await read(`/api/v2/runs/${id}`, token)).data;
      expect(attributes.actions["is-confirmable"]).toBe(allowed);
      expect(attributes.permissions["can-apply"]).toBe(allowed);
    }
    const jobs = () => db.query.agentJobs.findMany({ where: eq(agentJobs.runId, id) });
    await expectErrorResponse(await act(planner.secret, id, "apply"), 403);
    expect(await current(id)).toBe("planned");
    expect(await jobs()).toEqual([]);
    expect((await act(approver.secret, id, "apply")).status).toBe(202);
    expect(await current(id)).toBe("apply_queued");
    expect(await jobs()).toMatchObject([{ phase: "apply", agentPoolId: pool }]);
  });

  for (const [action, denied, status] of [
    ["discard", "cancel", "discarded"],
    ["cancel", "discard", "canceled"],
  ] as const) {
    it(`permits ${action} independently of ${denied} on a pending run`, async () => {
      const { secret } = await grant(action);
      const id = await pending();
      const detail = (await read(`/api/v2/runs/${id}`, secret)).data;
      const workspace = (await read(`/api/v2/workspaces/${s.wsA1}/runs`, secret)).data;
      const organization = (await read(`${s.orgPath}/runs`, secret)).data;
      const queue = (await read(`${s.orgPath}/runs/queue`, secret)).data;
      for (const run of [detail, workspace[0], organization[0], queue[0]]) {
        expect(run).toMatchObject({
          id,
          attributes: {
            permissions: {
              "can-cancel": action === "cancel",
              "can-discard": action === "discard",
              "can-force-execute": false,
              "can-force-cancel": false,
            },
            actions: { "is-cancelable": action === "cancel", "is-discardable": action === "discard" },
          },
        });
      }
      await expectErrorResponse(await act(secret, id, denied), 403);
      expect(await current(id)).toBe("pending");
      expect((await act(secret, id, action)).status).toBe(202);
      expect(await current(id)).toBe(status);
    });
  }

  it("enforces the advertised MCP action grants on the same pending run", async () => {
    const plan = await grant("plan");
    const discard = await grant("discard");
    const runTools = ["create_run", "apply_run", "discard_run", "cancel_run", "get_run"];
    expect((await listTools(plan.secret)).filter((name) => runTools.includes(name)).sort()).toEqual([
      "create_run",
      "get_run",
    ]);
    expect((await listTools(discard.secret)).filter((name) => runTools.includes(name)).sort()).toEqual([
      "discard_run",
      "get_run",
    ]);
    const run_id = await pending();
    expect((await call(plan.secret, "discard_run", { run_id })).error.code).toBe(-32001);
    expect(await current(run_id)).toBe("pending");
    await tool(discard.secret, "discard_run", { run_id });
    expect(await current(run_id)).toBe("discarded");
  });

  it("forwards the organization identity for scoped MCP actions with no user", async () => {
    const token = crypto.randomUUID();
    const permissions = { "workspaces:read": true, "runs:read": true, "runs:discard": true, "runs:cancel": true };
    await db.insert(apiTokens).values({
      id: crypto.randomUUID(),
      token: hashAuthenticationToken(token),
      userId: null,
      orgId: s.orgId,
      scopes: JSON.stringify({ version: 1, orgs: [s.orgId], workspaces: [s.wsA1], permissions }),
    });
    const names = await listTools(token);
    for (const [name, status] of [
      ["discard_run", "discarded"],
      ["cancel_run", "canceled"],
    ] as const) {
      expect(names).toContain(name);
      const run_id = await pending();
      await tool(token, name, { run_id });
      expect(await current(run_id)).toBe(status);
    }
  });

  it("implies reads from run planning and workspace writes without granting organization settings", async () => {
    const reader = await issue({ "workspaces:read": true });
    const writer = await issue({ "workspaces:write": true });
    const planner = await issue({ "workspaces:write": true, "runs:plan": true });
    const path = `${s.orgPath}/workspaces`;
    const body = { type: "workspaces", attributes: { name: "owner-created" } };
    await expectErrorResponse(await post(path, reader.secret, body), 403);
    const created = await expectSuccessResponse(await post(path, writer.secret, body), 201, "workspaces");
    expect(ids((await read(path, writer.secret)).data)).toContain(created.id);
    await expectErrorResponse(await get(`${s.orgPath}/entitlement-set`, writer.secret), 404);
    const run = await pending();
    expect((await read(`/api/v2/runs/${run}`, planner.secret)).data.id).toBe(run);
    const tokens = await read(s.tokensPath, s.token);
    expect(tokens.data.find((entry: { id: string }) => entry.id === reader.id).attributes.scopes).toEqual({
      version: 1,
      orgs: [s.orgId],
      projects: null,
      workspaces: null,
      tags: null,
      permissions: { "workspaces:read": true },
    });
  });
});

describe("scoped organization reads", () => {
  for (const [resource, grant] of [
    ["agent-pools", "agent-pools:read"],
    ["policy-sets", "policies:read"],
    ["teams", "teams:read"],
    ["users", "members:read"],
    ["audit-logs", "audit-logs:read"],
    ["varsets", "varsets:read"],
    ["ssh-keys", "vcs:read"],
  ] as const) {
    it(`requires ${grant} to list ${resource}`, async () => {
      const without = await issue({ "workspaces:read": true });
      const withGrant = await issue({ [grant]: true });
      const path = `${s.orgPath}/${resource}`;
      await expectErrorResponse(await get(path, without.secret), 404);
      expect((await read(path, withGrant.secret)).data).toBeArray();
    });
  }

  it("limits both audit aliases to the selected organization and requires audit-logs:read", async () => {
    const other = seedOrg("other-audit");
    try {
      await persistSeed(other);
      await db
        .insert(organizationMemberships)
        .values({ id: crypto.randomUUID(), orgId: other.orgId, userId: s.userId, role: "owner" });
      const without = await issue({ "workspaces:read": true });
      const audit = await issue({ "audit-logs:read": true });
      await db.insert(auditLogs).values(
        [s, other].map(({ orgId, suffix }) => ({
          id: `audit-${suffix}`,
          orgId,
          userId: s.userId,
          action: "test-event",
          resourceType: "users",
          resourceId: s.userId,
          createdAt: Date.now(),
        })),
      );
      for (const path of ["/api/v2/organization-audit-trailers", "/api/v2/audit-trails"]) {
        const all = ids((await read(path, s.token)).data);
        expect(all).toContain(`audit-${other.suffix}`);
        expect((await read(path, without.secret)).data).toEqual([]);
        const allowed = ids((await read(path, audit.secret)).data);
        expect(allowed).toContain(`audit-${s.suffix}`);
        expect(allowed).not.toContain(`audit-${other.suffix}`);
      }
    } finally {
      await db.delete(auditLogs).where(eq(auditLogs.userId, s.userId));
      await cleanupSeed(other);
    }
  });

  it("keeps policy and agent details and child collections separate", async () => {
    const policySetId = `ps-${s.suffix}`;
    const policyId = `pol-${s.suffix}`;
    const parameterId = `param-${s.suffix}`;
    const poolId = `pool-${s.suffix}`;
    const agentId = `agent-${s.suffix}`;
    await db.insert(policySets).values({ id: policySetId, orgId: s.orgId, name: "Policies" });
    await db.insert(policies).values({ id: policyId, policySetId, name: "First" });
    await db.insert(policySetParameters).values({ id: parameterId, policySetId, key: "region", value: "west" });
    await db.insert(agentPools).values({ id: poolId, orgId: s.orgId, name: "Agents" });
    await db.insert(agents).values({ id: agentId, agentPoolId: poolId, name: "Worker" });
    const policy = await issue({ "policies:read": true });
    const agent = await issue({ "agent-pools:read": true });
    for (const [path, id, granted, denied] of [
      [`policy-sets/${policySetId}`, policySetId, policy, agent],
      [`policy-sets/${policySetId}/policies`, policyId, policy, agent],
      [`policy-sets/${policySetId}/parameters`, parameterId, policy, agent],
      [`policies/${policyId}`, policyId, policy, agent],
      [`agent-pools/${poolId}/agents`, agentId, agent, policy],
      [`agents/${agentId}`, agentId, agent, policy],
    ] as const) {
      const url = `/api/v2/${path}`;
      await expectErrorResponse(await get(url, denied.secret), 404);
      const { data } = await read(url, granted.secret);
      expect(ids(Array.isArray(data) ? data : [data])).toEqual([id]);
    }
  });

  it("hides memberships, roster includes and counts until members:read is granted", async () => {
    const teamId = `team-${s.suffix}`;
    await db.insert(teams).values({ id: teamId, orgId: s.orgId, name: "Engineers" });
    await db.insert(teamMemberships).values({ id: crypto.randomUUID(), teamId, userId: s.userId });
    const teamsOnly = await issue({ "teams:read": true });
    const members = await issue({ "members:read": true });
    const both = await issue({ "teams:read": true, "members:read": true });
    for (const path of [
      `${s.orgPath}/organization-memberships`,
      `/api/v2/organization-memberships/${s.membershipId}`,
    ]) {
      await expectErrorResponse(await get(path, teamsOnly.secret), 404);
      const { data } = await read(path, members.secret);
      expect(ids(Array.isArray(data) ? data : [data])).toEqual([s.membershipId]);
    }
    const team = async (token: string) => {
      const list = await read(`${s.orgPath}/teams`, token);
      expect(ids(list.data)).toContain(teamId);
      return list.data.find((row: { id: string }) => row.id === teamId);
    };
    expect((await team(teamsOnly.secret)).relationships.users?.data ?? []).toEqual([]);
    expect(ids((await team(both.secret)).relationships.users.data)).toEqual([s.userId]);
    const path = `/api/v2/teams/${teamId}?include=users`;
    const hidden = await read(path, teamsOnly.secret);
    expect(hidden.included).toBeUndefined();
    expect(hidden.data.relationships.users).toBeUndefined();
    expect(hidden.data.attributes["users-count"]).toBe(0);
    const full = await read(path, both.secret);
    expect(full.data.attributes["users-count"]).toBe(1);
    expect(ids(full.included)).toEqual([s.userId]);
  });
});
