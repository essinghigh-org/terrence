import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { db } from "../../src/db";
import { workspaces } from "../../src/db/schema";
import {
  cleanupSeed,
  expectCollection,
  expectErrorResponse,
  expectNoContent,
  expectPaginationMeta,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("remote-workflow teams contract", () => {
  const seed = seedOrg("team");
  const headers = jsonHeaders(seed.token);
  const workspaceId = `workspace-${seed.suffix}`;

  const collection = `/api/v2/organizations/${seed.orgName}/teams`;
  const name = `contract-team-${seed.suffix}`;
  const post = (path: string, data?: object) =>
    request(path, { method: "POST", headers, body: data === undefined ? null : JSON.stringify({ data }) });
  const createTeam = async () =>
    expectSuccessResponse(await post(collection, { type: "teams", attributes: { name } }), 201, "teams");
  const remove = async (path: string) => {
    await expectNoContent(await request(path, { method: "DELETE", headers }));
    await expectErrorResponse(await request(path, { headers }), 404);
  };

  beforeEach(async () => {
    await persistSeed(seed);
  });
  afterEach(async () => {
    await cleanupSeed(seed);
  });

  it("shows a new team, adds its first member and removes the team", async () => {
    const created = await createTeam();
    expect(created.id).toMatch(/^team-/);
    expect(created.attributes).toMatchObject({
      name,
      visibility: "organization",
      "users-count": 0,
      "sso-team-id": null,
      "organization-access": {
        "manage-policies": false,
        "manage-policy-overrides": false,
        "manage-run-tasks": false,
        "manage-workspaces": false,
        "manage-vcs-settings": false,
      },
      permissions: { "can-update": true, "can-destroy": true },
    });
    expect(created.relationships?.["users"]).toEqual({ data: [] });
    const path = `/api/v2/teams/${created.id}`;
    const shown = await expectSuccessResponse(await request(path, { headers }), 200, "teams");
    expect(shown).toMatchObject({ id: created.id, attributes: { name, "users-count": 0 } });
    const user = { type: "users", id: seed.userId };
    await expectNoContent(await post(`${path}/relationships/users`, [user]));
    const team = await expectSuccessResponse(await request(`${path}?include=users`, { headers }), 200, "teams");
    expect(team).toMatchObject({
      id: created.id,
      attributes: { "users-count": 1 },
      relationships: { users: { data: [user] } },
    });

    const response = await request(`${collection}?page[number]=1&page[size]=10`, { headers });
    expect(response.status).toBe(200);
    const body = await response.json();
    expectPaginationMeta(body);
    const teams = expectCollection(body, "teams");
    expect(teams.find((row) => row.id === created.id)).toMatchObject({ attributes: { name, "users-count": 1 } });
    await remove(path);
  });

  it("grants workspace access and revokes the team token without revealing it on reads", async () => {
    await db.insert(workspaces).values({ id: workspaceId, name: `teams-${seed.suffix}`, orgId: seed.orgId });
    const team = await createTeam();
    const path = `/api/v2/teams/${team.id}`;
    const tokenPath = `${path}/authentication-token`;
    const created = await expectSuccessResponse(await post(tokenPath), 201, "authentication-tokens");
    expect(created.attributes["token"]).toMatch(/^team-tok-.+/);
    const token = created.attributes["token"] as string;
    const shown = await expectSuccessResponse(await request(tokenPath, { headers }), 200, "authentication-tokens");
    expect(shown.id).toBe(created.id);
    expect(shown.attributes["created-at"]).toBeTypeOf("string");
    expect(shown.attributes["token"] ?? null).toBeNull();
    expect(JSON.stringify(shown)).not.toContain(token);
    const workspace = () => request(`/api/v2/workspaces/${workspaceId}`, { headers: jsonHeaders(token) });
    await expectErrorResponse(await workspace(), 404);

    const relationships = {
      team: { data: { type: "teams", id: team.id } },
      workspace: { data: { type: "workspaces", id: workspaceId } },
    };
    const grants = "/api/v2/team-workspaces";
    const grant = await expectSuccessResponse(
      await post(grants, { type: "team-workspaces", attributes: { access: "write" }, relationships }),
      201,
      "team-workspaces",
    );
    const detail = await expectSuccessResponse(
      await request(`${grants}/${grant.id}`, { headers }),
      200,
      "team-workspaces",
    );
    const response = await request(`${grants}?filter[workspace][id]=${workspaceId}`, { headers });
    expect(response.status).toBe(200);
    const body = await response.json();
    const items = expectCollection(body, "team-workspaces");
    expect(items).toHaveLength(1);
    for (const resource of [grant, detail, ...items]) {
      expect(resource).toMatchObject({
        id: grant.id,
        attributes: { access: "write", runs: "apply", variables: "write" },
        relationships,
      });
    }
    const visible = await expectSuccessResponse(await workspace(), 200, "workspaces");
    expect(visible.id).toBe(workspaceId);
    expect(visible.attributes["permissions"]).toMatchObject({
      "can-queue-apply": true,
      "can-update-variable": true,
      "can-update": false,
    });
    await remove(tokenPath);
    await expectErrorResponse(await workspace(), 404);
    await remove(path);
    await expectErrorResponse(await request(`${grants}/${grant.id}`, { headers }), 404);
  });
});
