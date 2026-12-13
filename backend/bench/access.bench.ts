// TERRENCE_QUERY_COUNT=1 bun --no-env-file test ./bench/access.bench.ts
import "../tests/setup";
import { expect, test } from "bun:test";
import { db, getQueryCount, resetQueryCount } from "../src/db";
import {
  teams,
  teamMemberships,
  organizationMemberships,
  users,
  teamProjects,
  projects,
  workspaces,
  workspaceTags,
  apiTokens,
} from "../src/db/schema";
import { hashAuthenticationToken } from "../src/lib/token-service";
import { jsonHeaders, persistSeed, request, seedOrg } from "../tests/api/compat_contract_helpers";
const owner = seedOrg("access");
const orgId = owner.orgId;
const userId = "user-m",
  teamId = "team-m",
  projectId = "prj-m";
const total = Number(process.env["ACCESS_BENCH_WORKSPACES"] ?? 5000);
const id = "ws-0";

async function measure(name: string, token: string, url: string, body?: string) {
  for (let i = 0; i < 10; i++) {
    resetQueryCount();
    const start = performance.now(),
      previous = process.cpuUsage();
    const response = await request(url, {
      headers: jsonHeaders(token),
      method: body !== undefined ? "POST" : "GET",
      body,
    });
    const data = (await response.json()) as unknown;
    const elapsed = performance.now() - start;
    const cpu = process.cpuUsage(previous);
    expect(response.status).toBe(200);
    if (body !== undefined) expect(data).toMatchObject({ result: { structuredContent: { id } } });
    else if (url.includes("/organizations/")) {
      expect((data as { data: unknown[] }).data).toHaveLength(50);
      expect(data).toMatchObject({ meta: { pagination: { "total-count": total } } });
    } else expect(data).toMatchObject({ data: { id } });
    if (i > 0)
      console.log(
        JSON.stringify({ name, ms: elapsed, cpuMs: (cpu.user + cpu.system) / 1000, statements: getQueryCount() }),
      );
  }
}
test("team and token access across a shared project", async () => {
  await persistSeed(owner);
  await db.insert(users).values({ id: userId, username: userId, passwordHash: "unused" });
  await db.insert(organizationMemberships).values({ id: "om-member", orgId, userId, role: "member" });
  await db.insert(teams).values({ id: teamId, orgId, name: "operators", organizationAccess: {} });
  await db.insert(teamMemberships).values({ id: "tm-member", userId, teamId });
  await db.insert(projects).values({ id: projectId, orgId, name: "production" });
  await db
    .insert(teamProjects)
    .values({ id: "tp-access", teamId, projectId, organizationId: orgId, access: "maintain" });
  const scopes = JSON.stringify({
    version: 1,
    orgs: [orgId],
    tags: [{ key: "env", value: "prod" }],
    permissions: { "workspaces:read": true },
  });
  await db.insert(apiTokens).values([
    { id: "tok-team", teamId, token: hashAuthenticationToken("team-read") },
    { id: "tok-user", userId, token: hashAuthenticationToken("member-read") },
    { id: "tok-tag", userId: owner.userId, token: hashAuthenticationToken("tag-read"), scopes },
  ]);
  for (let start = 0; start < total; start += 100) {
    const rows = Array.from({ length: Math.min(100, total - start) }, (_, i) => ({
      id: `ws-${start + i}`,
      name: `site-${start + i}`,
      orgId,
      projectId,
    }));
    await db.insert(workspaces).values(rows);
    await db.insert(workspaceTags).values(
      rows.map(({ id: workspaceId }, i) => ({
        id: "tag-" + workspaceId,
        workspaceId,
        key: "env",
        value: i % 4 === 0 ? "prod" : "test",
      })),
    );
  }
  await measure("team-detail", "team-read", "/api/v2/workspaces/" + id);
  await measure("member-page", "member-read", "/api/v2/organizations/" + owner.orgName + "/workspaces?page[size]=50");
  await measure("tag-detail", "tag-read", "/api/v2/workspaces/" + id);
  await measure(
    "mcp-exact",
    "team-read",
    "/mcp",
    JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "get_workspace", arguments: { org: owner.orgName, name: "site-0" } },
    }),
  );
}, 120_000);
