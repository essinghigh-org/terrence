import { expect, test } from "bun:test";
import { db } from "../../src/db";
import { githubAppInstallations, oauthClients, oauthTokens } from "../../src/db/schema";
import {
  cleanupSeed,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

test("workspace VCS settings accept an organization installation and reject foreign credentials", async () => {
  const seed = seedOrg("vcs");
  const other = seedOrg("vcs-other");
  const installation = `ghain-${seed.suffix}`;
  const foreign = `ghain-${other.suffix}`;
  const foreignClient = `oc-${other.suffix}`;
  const foreignToken = `ot-${other.suffix}`;
  const headers = jsonHeaders(seed.token);
  const collection = `/api/v2/organizations/${seed.orgName}/workspaces`;
  const identifier = "acme/infrastructure";
  const repo = { identifier, branch: "main", "github-app-installation-id": installation };
  const create = (vcs: Record<string, unknown>) =>
    request(collection, {
      method: "POST",
      headers,
      body: JSON.stringify({ data: { type: "workspaces", attributes: { name: "network", "vcs-repo": vcs } } }),
    });

  try {
    await persistSeed(seed);
    await persistSeed(other);
    await db.insert(githubAppInstallations).values([
      { id: installation, orgId: seed.orgId, name: "Main", installationId: 1 },
      { id: foreign, orgId: other.orgId, name: "External", installationId: 2 },
    ]);
    await db.insert(oauthClients).values({
      id: foreignClient,
      orgId: other.orgId,
      name: "External",
      serviceProvider: "github",
      createdAt: Date.now(),
    });
    await db.insert(oauthTokens).values({
      id: foreignToken,
      oauthClientId: foreignClient,
      token: "example-token",
      createdAt: Date.now(),
    });

    for (const [vcs, detail] of [
      [{ "github-app-installation-id": installation }, "Repository identifier is required"],
      [{ identifier }, "A GitHub App installation or OAuth token is required"],
      [
        { identifier, "github-app-installation-id": foreign },
        "GitHub App installation is not registered in this organization",
      ],
      [{ identifier, "oauth-token-id": foreignToken }, "OAuth token is not registered in this organization"],
      [{ ...repo, "tags-regex": "(a+)+$" }, "tags-regex must be a valid, non-pathological regular expression"],
    ] as const) {
      const response = await create(vcs);
      expect(response.status).toBe(422);
      expect((await response.json()).errors[0].detail).toBe(detail);
    }

    const created = await expectSuccessResponse(await create(repo), 201, "workspaces");
    expect(created.attributes["vcs-repo"]).toMatchObject(repo);
    const path = `/api/v2/workspaces/${created.id}`;
    const update = await request(path, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ data: { type: "workspaces", attributes: { "vcs-repo": { branch: "release" } } } }),
    });
    expect(update.status).toBe(200);
    const read = await expectSuccessResponse(await request(path, { headers }), 200, "workspaces");
    expect(read.attributes["vcs-repo"]).toMatchObject({ ...repo, branch: "release" });
  } finally {
    await cleanupSeed(seed);
    await cleanupSeed(other);
  }
});
