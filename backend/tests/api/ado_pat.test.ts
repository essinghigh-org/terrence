import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { oauthClients, oauthTokens, workspaces } from "../../src/db/schema";
import { decryptSecret, isEncryptedSecret } from "../../src/lib/secrets";
import { setExternalUrlTransportForTests } from "../../src/lib/url-safety";
import {
  cleanupSeed,
  expectErrorResponse,
  expectSuccessResponse,
  jsonHeaders,
  type OrgSeed,
  persistSeed,
  request as send,
  seedOrg,
} from "./compat_contract_helpers";

describe("Azure DevOps Services PAT integration", () => {
  let seed: OrgSeed;
  beforeEach(async () => {
    seed = seedOrg("ado");
    await persistSeed(seed);
  });
  afterEach(async () => {
    setExternalUrlTransportForTests(undefined);
    await db.delete(workspaces).where(eq(workspaces.orgId, seed.orgId));
    await cleanupSeed(seed);
  });

  const request = (method: string, path: string, body?: unknown, auth = seed.token) =>
    send(`/api/v2${path}`, {
      method,
      headers: jsonHeaders(auth),
      body: body === undefined ? null : JSON.stringify(body),
    });
  const settings = {
    name: "Azure",
    "service-provider": "ado_services",
    "ado-org-name": "fabrikam",
    "http-url": "https://dev.azure.com",
    "api-url": "https://dev.azure.com",
    secret: "test-webhook-secret",
  };
  const initial = "test-pat-one";
  const rotated = "test-pat-two";
  const create = (values: Record<string, unknown>) =>
    request("POST", `/organizations/${seed.orgName}/oauth-clients`, {
      data: { attributes: { ...settings, ...values } },
    });
  const update = (id: string, attributes: Record<string, unknown>, auth = seed.token) =>
    request("PATCH", `/oauth-clients/${id}`, { data: { attributes } }, auth);
  const repositories = (patId: string) =>
    request("GET", `/organizations/${seed.orgName}/vcs-connections/oauth-token:${patId}/repositories`);
  const aliases = ["oauth-token", "oauth-token-string"] as const;
  const connect = async (alias: (typeof aliases)[number] = "oauth-token") => {
    const response = await create({ [alias]: initial });
    const body = await expectSuccessResponse(response, 201, "oauth-clients");
    const link = body.relationships?.["oauth-tokens"] as { data: { id: string; type: string }[] };
    expect(link.data).toEqual([{ id: expect.stringMatching(/^ot-/), type: "oauth-tokens" }]);
    return { clientId: body.id, patId: link.data[0]!.id, body };
  };
  const storedTokens = (id: string) => db.query.oauthTokens.findMany({ where: eq(oauthTokens.oauthClientId, id) });
  async function checkCredential(clientId: string, patId: string, expected: string) {
    const rows = await storedTokens(clientId);
    expect(rows.map((row) => row.id)).toEqual([patId]);
    const sealed = rows[0]!.token;
    expect(isEncryptedSecret(sealed)).toBe(true);
    expect(await decryptSecret(sealed)).toBe(expected);
    const client = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, clientId) });
    if (!client?.secret) throw new Error("Missing webhook secret");
    expect(isEncryptedSecret(client.secret)).toBe(true);
    expect(await decryptSecret(client.secret)).toBe(settings.secret);
  }

  for (const alias of aliases) {
    test(`encrypts and rotates ${alias} in place without changing webhook or token references`, async () => {
      const { clientId, patId, body } = await connect(alias);
      await checkCredential(clientId, patId, initial);
      const patched = await expectSuccessResponse(await update(clientId, { [alias]: rotated }), 200, "oauth-clients");
      await checkCredential(clientId, patId, rotated);
      const renamed = await expectSuccessResponse(
        await update(clientId, { "ado-org-name": "FABRIKAM" }),
        200,
        "oauth-clients",
      );
      await checkCredential(clientId, patId, rotated);
      const listed = await request("GET", `/oauth-clients/${clientId}/oauth-tokens`);
      expect(listed.status).toBe(200);
      const tokens = await listed.json();
      expect(tokens.data).toMatchObject([{ id: patId, type: "oauth-tokens" }]);
      for (const resource of [body, patched, renamed]) {
        expect(resource.relationships?.["oauth-tokens"]).toMatchObject({ data: [{ id: patId, type: "oauth-tokens" }] });
      }
      const serialized = JSON.stringify([body, patched, renamed, tokens]);
      for (const secret of [initial, rotated, settings.secret]) expect(serialized).not.toContain(secret);
    });
  }

  test("rejects conflicting or malformed PAT aliases without changing the stored credential", async () => {
    const { clientId, patId } = await connect("oauth-token-string");
    for (const invalid of [
      { "oauth-token": "one", "oauth-token-string": "two" },
      ...aliases.flatMap((key) => [null, 42, "", "bad\r\nheader"].map((value) => ({ [key]: value }))),
    ]) {
      await expectErrorResponse(await create(invalid), 422);
      await expectErrorResponse(await update(clientId, invalid), 422);
    }
    await checkCredential(clientId, patId, initial);
    expect((await update(clientId, { "oauth-token": rotated, "oauth-token-string": rotated })).status).toBe(200);
    await checkCredential(clientId, patId, rotated);
  });

  test("rejects unsafe organizations and endpoints and denies unauthorized rotation", async () => {
    const { clientId, patId } = await connect();
    for (const patch of [
      { "ado-org-name": null },
      { "ado-org-name": "../elsewhere" },
      { "api-url": "https://evil.test" },
      { "http-url": "https://dev.azure.com/other" },
      { "api-url": "https://dev.azure.com@evil.test" },
    ]) {
      await expectErrorResponse(await create({ ...patch, "oauth-token": initial }), 422);
    }
    await expectErrorResponse(await update(clientId, { "api-url": "https://evil.test", "oauth-token": rotated }), 422);
    await expectErrorResponse(await update(clientId, { "oauth-token": rotated }, "invalid"), 404);
    await checkCredential(clientId, patId, initial);
  });

  for (const alias of aliases) {
    // Regression: 65d9739
    test(`rejects stale ${alias} rotations after a concurrent scope change`, async () => {
      const endpoint = "https://dev.azure.com/fabrikam";
      for (const [attributes, field, value, preserve] of [
        [{ "ado-org-name": "contoso" }, "adoOrgName", "contoso", false],
        [{ "service-provider": "github" }, "serviceProvider", "github", false],
        [{ "api-url": endpoint }, "apiUrl", endpoint, true],
        [{ "http-url": endpoint }, "httpUrl", endpoint, true],
      ] as const) {
        const { clientId, patId } = await connect();
        const asyncDb = db as unknown as {
          transaction: (callback: (tx: typeof db) => Promise<unknown>, options?: unknown) => Promise<unknown>;
        };
        const transaction = asyncDb.transaction.bind(db);
        let changed = false;
        const rotation = spyOn(asyncDb, "transaction").mockImplementation(async (callback, ...options) => {
          if (!changed) {
            changed = true;
            // Commit another request after validation but before the rotation transaction.
            expect((await update(clientId, attributes)).status, field).toBe(200);
          }
          return transaction(callback, ...options);
        });
        try {
          const response = await update(clientId, { [alias]: rotated });
          expect(changed, field).toBe(true);
          expect(response.status, field).toBe(409);
        } finally {
          rotation.mockRestore();
        }
        const client = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, clientId) });
        expect(client?.[field]).toBe(value);
        if (preserve) await checkCredential(clientId, patId, initial);
        else expect(await storedTokens(clientId)).toEqual([]);
      }
    });
  }

  test("discovers only active, safe repositories using the rotated Basic credential", async () => {
    const { clientId, patId } = await connect();
    expect((await update(clientId, { "oauth-token": rotated })).status).toBe(200);
    const calls: string[] = [];
    setExternalUrlTransportForTests(async (target, init) => {
      calls.push(target.url);
      expect(new Headers(init.headers).get("authorization")).toBe(
        `Basic ${Buffer.from(":" + rotated).toString("base64")}`,
      );
      return Response.json({
        value: [
          { name: "infra", project: { name: "Cloud Team" }, remoteUrl: "https://evil.test/not-used" },
          { name: "../bad", project: { name: "Cloud Team" } },
          { name: "disabled", project: { name: "Cloud Team" }, isDisabled: true },
        ],
      });
    });
    const response = await repositories(patId);
    expect(response.status).toBe(200);
    expect(
      (await response.json()).data.map((entry: { attributes: { identifier: string } }) => entry.attributes.identifier),
    ).toEqual(["fabrikam/Cloud Team/_git/infra"]);
    expect(calls).toEqual(["https://dev.azure.com/fabrikam/_apis/git/repositories?api-version=7.1"]);
  });

  test("reports expired PATs without exposing provider bodies or credentials", async () => {
    const { patId } = await connect();
    setExternalUrlTransportForTests(async () => new Response(`private provider details ${initial}`, { status: 401 }));
    const response = await repositories(patId);
    expect(response.status).toBe(502);
    const body = await response.text();
    expect(body).toContain("PAT expiration");
    expect(body).not.toContain(initial);
    expect(body).not.toContain("private provider details");
  });

  test("registers Azure modules with canonical encoded links and rejects another Azure organization", async () => {
    const { patId } = await connect();
    const { orgName } = seed;
    const calls: string[] = [];
    setExternalUrlTransportForTests(async (target) => {
      calls.push(target.url);
      return Response.json({ id: "repo-id", value: [] });
    });
    const payload = (organization: string) => ({
      data: {
        type: "registry-modules",
        attributes: {
          "module-name": "ado-network",
          "module-provider": "azurerm",
          "vcs-repo": {
            identifier: `${organization}/Cloud Team/_git/terraform-azurerm-network`,
            "oauth-token-id": patId,
            "repository-url": "https://evil.test/misleading",
          },
        },
      },
    });
    const path = `/organizations/${orgName}/registry-modules/vcs`;
    const rejected = await request("POST", path, payload("other-tenant"));
    expect(rejected.status).toBe(422);
    expect(calls).toHaveLength(0);
    const created = await request("POST", path, payload("fabrikam"));
    expect(created.status).toBe(201);
    const body = await created.json();
    expect(body.data.attributes["vcs-repo"]["repository-url"]).toBe(
      "https://dev.azure.com/fabrikam/Cloud%20Team/_git/terraform-azurerm-network",
    );
    const modulePath = `/organizations/${orgName}/registry-modules/private/${orgName}/ado-network/azurerm`;
    const enabled = await request("PATCH", modulePath, {
      data: { type: "registry-modules", attributes: { "vcs-repo": { "ingress-submodules": true } } },
    });
    expect(enabled.status).toBe(200);
    expect((await enabled.json()).data.attributes["vcs-repo"]["ingress-submodules"]).toBe(true);
    const malformed = await request("PATCH", modulePath, {
      data: { type: "registry-modules", attributes: { "vcs-repo": { "ingress-submodules": "true" } } },
    });
    expect(malformed.status).toBe(422);
    const disabled = await request("PATCH", modulePath, {
      data: { type: "registry-modules", attributes: { "vcs-repo": { "ingress-submodules": false } } },
    });
    expect(disabled.status).toBe(200);
    expect((await disabled.json()).data.attributes["vcs-repo"]["ingress-submodules"]).toBe(false);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((url) => url.startsWith("https://dev.azure.com/fabrikam/"))).toBe(true);
  });

  test("permits workspace submodule ingress only for a repository in the configured tenant", async () => {
    const { patId } = await connect();
    const workspace = (tenant: string) =>
      request("POST", `/organizations/${seed.orgName}/workspaces`, {
        data: {
          type: "workspaces",
          attributes: {
            name: "ado-submodules",
            "vcs-repo": {
              "oauth-token-id": patId,
              identifier: `${tenant}/Cloud Team/_git/infra`,
              "ingress-submodules": true,
            },
          },
        },
      });
    await expectErrorResponse(await workspace("another"), 422);
    const created = await expectSuccessResponse(await workspace("fabrikam"), 201, "workspaces");
    expect(created.attributes["vcs-repo"]).toMatchObject({ "ingress-submodules": true, "oauth-token-id": patId });
  });
});
