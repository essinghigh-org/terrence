import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { db } from "../../src/db";
import { githubAppInstallations, workspaces } from "../../src/db/schema";
import {
  cleanupSeed,
  expectErrorResponse,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("Organization rename and downstream links (ORG-012)", () => {
  const seed = seedOrg("rename-from");
  const { orgId, suffix } = seed;
  const headers = jsonHeaders(seed.token);
  const ghInstallationId = `ghain-${suffix}`;
  const newName = `rename-to-${suffix}`;
  const oldPath = `/api/v2/organizations/${seed.orgName}`;
  const newPath = `/api/v2/organizations/${newName}`;

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(githubAppInstallations).values({ id: ghInstallationId, orgId, name: "App", installationId: 1 });
    await db.insert(workspaces).values([
      { id: `ws-plain-${suffix}`, orgId, name: "plain-ws", executionMode: "remote" },
      {
        id: `ws-vcs-${suffix}`,
        orgId,
        name: "vcs-ws",
        executionMode: "remote",
        vcsRepo: { identifier: "hashicorp/terraform", githubAppInstallationId: ghInstallationId },
      },
    ]);
  });
  afterAll(() => cleanupSeed(seed));

  it("invalidates cached organization names and preserves both workspaces and the GitHub installation", async () => {
    const before = await expectSuccessResponse(await request(oldPath, { headers }), 200, "organizations");
    expect(before.attributes).toMatchObject({ name: seed.orgName, "external-id": orgId });
    const updated = await expectSuccessResponse(
      await request(oldPath, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ data: { type: "organizations", id: seed.orgName, attributes: { name: newName } } }),
      }),
      200,
      "organizations",
    );
    await expectErrorResponse(await request(oldPath, { headers }), 404);
    const after = await expectSuccessResponse(await request(newPath, { headers }), 200, "organizations");
    for (const resource of [updated, after]) {
      expect(resource).toMatchObject({
        id: newName,
        attributes: { name: newName, "external-id": orgId },
        links: { self: newPath },
      });
    }

    const response = await request(`${newPath}/workspaces`, { headers });
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data).toHaveLength(2);
    for (const name of ["plain", "vcs"]) {
      const row = data.find((item: { id: string }) => item.id === `ws-${name}-${suffix}`);
      expect(row).toMatchObject({
        attributes: { name: `${name}-ws` },
        relationships: { organization: { data: { id: newName, type: "organizations" } } },
      });
    }
    const vcs = await expectSuccessResponse(
      await request(`${newPath}/workspaces/vcs-ws`, { headers }),
      200,
      "workspaces",
    );
    expect(vcs.id).toBe(`ws-vcs-${suffix}`);
    expect(vcs.attributes["vcs-repo"]).toMatchObject({
      identifier: "hashicorp/terraform",
      "github-app-installation-id": ghInstallationId,
    });
  });
});
