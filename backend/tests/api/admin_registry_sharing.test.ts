import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { validTarGzip } from "./test-archives";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import {
  apiTokens,
  organizationMemberships,
  organizations,
  registryModules,
  registryModuleVersions,
  registryProviders,
  registryProviderPlatforms,
  registryProviderVersions,
  runs,
  teams,
  users,
  workspaces,
} from "../../src/db/schema";
import { mintRunToken, revokeRunTokenValue } from "../../src/lib/run-token";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import {
  cleanupSeed,
  expectErrorResponse,
  expectNoContent,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("Admin registry sharing", () => {
  const consumer = seedOrg("consumer");
  const outsider = seedOrg("outsider");
  const { suffix, orgId: consumerId, orgName: consumerName } = consumer;
  const adminId = `sharing-admin-${suffix}`;
  const adminToken = `sharing-admin-token-${suffix}`;
  const producerId = `org-producer-${suffix}`;
  // This private namespace also sorts before the visible consumer in searches.
  const producerName = `author-${suffix}`;
  const moduleId = `sharing-module-${suffix}`;
  const moduleVersionId = `sharing-module-version-${suffix}`;
  const providerId = `sharing-provider-${suffix}`;
  const providerVersionId = `sharing-provider-version-${suffix}`;

  const archivePath = join(process.env["STORAGE_DIR"]!, `${moduleVersionId}.tgz`);
  const sharing = "/api/v2/admin/module-sharing";
  const producer = `/api/v2/admin/organizations/${producerName}`;
  const modules = `/api/v2/organizations/${producerName}/registry-modules`;
  const moduleVersions = `/api/v2/registry-modules/${moduleId}/versions`;
  const moduleRegistry = `/api/registry/v1/modules/${producerName}/network/aws/versions`;
  const providerRegistry = `/api/registry/v1/providers/${producerName}/custom/versions`;
  const admin = (path: string, method: string, data?: object) =>
    request(path, {
      method,
      headers: jsonHeaders(adminToken),
      body: data === undefined ? null : JSON.stringify({ data }),
    });
  const read = async (path: string, token = adminToken) => {
    const response = await request(path, { headers: jsonHeaders(token) });
    expect(response.status).toBe(200);
    return response.json();
  };
  const startRun = async (orgId: string) => {
    const workspaceId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    await db.insert(workspaces).values({ id: workspaceId, orgId, name: "network" });
    await db.insert(runs).values({ id: runId, workspaceId, status: "planning", createdAt: Date.now() });
    return mintRunToken(runId, workspaceId, orgId);
  };

  beforeEach(async () => {
    await Bun.write(archivePath, validTarGzip('output "version" { value = "1.0.0" }'));
    await db.insert(users).values({ id: adminId, username: adminId, passwordHash: "unused", isSiteAdmin: true });
    await db
      .insert(apiTokens)
      .values({ id: crypto.randomUUID(), token: hashAuthenticationToken(adminToken), userId: adminId });
    await persistSeed(consumer);
    await persistSeed(outsider);
    await db.insert(organizations).values({ id: producerId, name: producerName });
    await db.insert(registryModules).values({
      id: moduleId,
      orgId: producerId,
      namespace: producerName,
      name: "network",
      provider: "aws",
      createdAt: Date.now(),
    });
    await db.insert(registryModuleVersions).values({
      id: moduleVersionId,
      archivePath,
      moduleId,
      version: "1.0.0",
      status: "ok",
      createdAt: Date.now(),
    });
    await db.insert(registryProviders).values({
      id: providerId,
      orgId: producerId,
      namespace: producerName,
      type: "custom",
      createdAt: Date.now(),
    });
    await db.insert(registryProviderVersions).values({
      id: providerVersionId,
      providerId,
      version: "1.0.0",
      createdAt: Date.now(),
    });
  });

  afterEach(async () => {
    await rm(archivePath, { force: true });
    await db.delete(organizations).where(eq(organizations.id, producerId));
    await cleanupSeed(consumer);
    await cleanupSeed(outsider);
    await db.delete(users).where(eq(users.id, adminId));
  });

  it("grants module access to one consumer and withdraws it on deletion", async () => {
    const run = await startRun(consumerId);
    const hidden = async (token: string) => {
      for (const path of [modules, moduleVersions, moduleRegistry]) {
        expect((await request(path, { headers: jsonHeaders(token) })).status).toBe(404);
      }
    };
    await hidden(outsider.token);
    await hidden(consumer.token);
    const attributes = { "producing-organization-id": producerId, "consuming-organization-id": consumerId };
    const share = await expectSuccessResponse(
      await admin(sharing, "POST", { type: "module-partnerships", attributes }),
      201,
      "module-partnerships",
    );
    expect(share.attributes).toMatchObject({
      ...attributes,
      "producing-organization-name": producerName,
      "consuming-organization-name": consumerName,
    });
    expect((await read(sharing)).data).toContainEqual(share);
    expect((await read(modules, consumer.token)).data).toMatchObject([
      { id: moduleId, attributes: { name: "network" } },
    ]);
    expect((await read(moduleVersions, consumer.token)).data).toMatchObject([
      { id: moduleVersionId, attributes: { version: "1.0.0" } },
    ]);
    expect((await read(moduleRegistry, consumer.token)).modules).toMatchObject([{ versions: [{ version: "1.0.0" }] }]);
    expect((await read(moduleRegistry, run)).modules).toMatchObject([{ versions: [{ version: "1.0.0" }] }]);
    const download = moduleRegistry.replace("/versions", "/1.0.0/download");
    const redirect = await request(download, { headers: jsonHeaders(run) });
    expect(redirect.status).toBe(204);
    const signed = new URL(redirect.headers.get("X-Terraform-Get")!, "http://terrence.test");
    expect((await request(signed.pathname)).status).toBe(404);
    const archive = await request(signed.href);
    expect(archive.status).toBe(200);
    expect(await archive.bytes()).toEqual(await Bun.file(archivePath).bytes());
    expect((await request(modules, { headers: jsonHeaders(run) })).status).toBe(404);
    expect((await read(providerRegistry, run)).versions).toEqual([]);
    await db
      .update(organizationMemberships)
      .set({ status: "invited" })
      .where(eq(organizationMemberships.id, consumer.membershipId));
    await hidden(consumer.token);
    await hidden(outsider.token);
    await expectNoContent(await admin(`${sharing}/${share.id}`, "DELETE"));
    expect((await read(sharing)).data).not.toContainEqual(share);
    await hidden(run);
    expect((await request(download, { headers: jsonHeaders(run) })).status).toBe(404);
    // Revoking the release must also stop a previously issued download.
    await db
      .update(registryModuleVersions)
      .set({ isRevoked: true })
      .where(eq(registryModuleVersions.id, moduleVersionId));
    expect((await request(signed.href)).status).toBe(404);
  });

  it("keeps providers private to their named consumer when module sharing becomes global", async () => {
    const consumers = async (kind: string) => (await read(`${producer}/relationships/${kind}-consumers`)).data;
    await expectNoContent(
      await admin(`${producer}/registry-partnerships`, "PUT", {
        type: "registry-partnerships",
        attributes: { module_consumers: [consumerName], provider_consumers: [consumerName] },
      }),
    );
    for (const kind of ["module", "provider"]) {
      expect(await consumers(kind)).toMatchObject([{ id: consumerName, type: "organizations" }]);
    }
    const providers = await read(`/api/v2/organizations/${producerName}/registry-providers`, consumer.token);
    expect(providers.data).toMatchObject([{ id: providerId }]);
    expect((await read(providerRegistry, consumer.token)).versions).toMatchObject([{ version: "1.0.0" }]);
    expect((await request(modules, { headers: jsonHeaders(outsider.token) })).status).toBe(404);
    const global = await admin(producer, "PATCH", {
      type: "organizations",
      attributes: { "global-module-sharing": true },
    });
    expect(global.status).toBe(200);
    expect((await global.json()).data.attributes["global-module-sharing"]).toBe(true);
    expect((await read(modules, outsider.token)).data).toMatchObject([{ id: moduleId }]);
    expect((await request(moduleRegistry)).status).toBe(404);
    await db
      .update(organizationMemberships)
      .set({ status: "invited" })
      .where(eq(organizationMemberships.id, outsider.membershipId));
    expect((await request(moduleRegistry, { headers: jsonHeaders(outsider.token) })).status).toBe(404);
    expect(await consumers("module")).toEqual([]);
    expect(await consumers("provider")).toMatchObject([{ id: consumerName }]);
    expect((await read(providerRegistry, outsider.token)).versions).toEqual([]);
  });

  it("allows installs by a consumer team without granting publishing rights or widening user token scopes", async () => {
    await expectNoContent(
      await admin(`${producer}/registry-partnerships`, "PUT", {
        type: "registry-partnerships",
        attributes: { module_consumers: [consumerName], provider_consumers: [] },
      }),
    );
    const teamId = crypto.randomUUID();
    const teamToken = crypto.randomUUID();
    await db.insert(teams).values({ id: teamId, name: "runners", orgId: consumerId });
    await db.insert(apiTokens).values({ id: crypto.randomUUID(), token: hashAuthenticationToken(teamToken), teamId });
    expect((await read(moduleRegistry, teamToken)).modules).toMatchObject([{ versions: [{ version: "1.0.0" }] }]);
    expect(
      (await request(`/api/v2/registry-modules/${moduleId}`, { method: "DELETE", headers: jsonHeaders(teamToken) }))
        .status,
    ).toBe(404);
    const scoped = async (orgId: string, grant: string) => {
      const value = crypto.randomUUID();
      await db.insert(apiTokens).values({
        id: crypto.randomUUID(),
        token: hashAuthenticationToken(value),
        userId: consumer.userId,
        scopes: JSON.stringify({ version: 1, orgs: [orgId], permissions: { [grant]: true } }),
      });
      return jsonHeaders(value);
    };
    const target = await scoped(producerId, "registry:read");
    expect((await request(moduleRegistry, { headers: target })).status).toBe(200);
    for (const headers of [await scoped(consumerId, "registry:read"), await scoped(producerId, "workspaces:read")]) {
      expect((await request(moduleRegistry, { headers })).status).toBe(404);
      const page = await request(`/api/registry/v1/modules?q=${producerName}`, { headers });
      expect((await page.json()).modules).toEqual([]);
    }
  });

  it("resolves provider platforms for a local or paired run and stops at revocation", async () => {
    const local = await startRun(producerId);
    const paired = await startRun(consumerId);
    const download = providerRegistry.replace("/versions", "/1.0.0/download/linux/amd64");
    const mirror = `/api/registry/v1/provider-mirror/terrence.test/${producerName}/custom`;
    const url = "https://example.test/custom.zip";
    const sha = "a".repeat(64);
    await db.insert(registryProviderPlatforms).values({
      id: crypto.randomUUID(),
      versionId: providerVersionId,
      os: "linux",
      arch: "amd64",
      filename: "custom.zip",
      downloadUrl: url,
      shasum: sha,
    });
    const install = async (token: string) => {
      expect((await read(providerRegistry, token)).versions).toMatchObject([
        { version: "1.0.0", platforms: [{ os: "linux", arch: "amd64" }] },
      ]);
      expect(await read(download, token)).toMatchObject({ download_url: url, shasum: sha });
      expect((await read(mirror + "/index.json", token)).versions).toEqual({ "1.0.0": {} });
      expect((await read(mirror + "/1.0.0.json", token)).archives).toEqual({
        linux_amd64: { url, hashes: ["zh:" + sha] },
      });
    };
    await install(local);
    expect((await read(providerRegistry, paired)).versions).toEqual([]);
    await expectNoContent(
      await admin(`${producer}/registry-partnerships`, "PUT", {
        type: "registry-partnerships",
        attributes: { module_consumers: [], provider_consumers: [consumerName] },
      }),
    );
    await install(paired);
    expect((await request(moduleRegistry, { headers: jsonHeaders(paired) })).status).toBe(404);
    await revokeRunTokenValue(paired);
    expect((await read(providerRegistry, paired)).versions).toEqual([]);
    expect((await request(download, { headers: jsonHeaders(paired) })).status).toBe(404);
  });

  it("finds readable modules and providers even after 50 private search matches", async () => {
    const names = Array.from({ length: 51 }, (_, i) => ({
      id: `${suffix}-${i}`,
      orgId: i === 50 ? consumerId : producerId,
      namespace: i === 50 ? consumerName : producerName,
      name: `search-${suffix}-${i}`,
    }));
    await db.insert(registryModules).values(names.map((row) => ({ ...row, provider: "aws" })));
    await db.insert(registryProviders).values(names.map(({ name, ...row }) => ({ ...row, type: name })));
    const query = `?q=search-${suffix}`;
    const expected = `${consumerName}/search-${suffix}-50`;
    expect((await read("/api/registry/v1/modules" + query, consumer.token)).modules).toMatchObject([
      { id: expected + "/aws" },
    ]);
    expect((await read("/api/registry/v1/providers/-/versions" + query, consumer.token)).versions).toMatchObject([
      { id: expected },
    ]);
  });

  it("rejects malformed sharing payloads, self-sharing and non-admin callers", async () => {
    await expectErrorResponse(await request(sharing, { headers: jsonHeaders(consumer.token) }), 404);
    await expectErrorResponse(await admin(sharing, "POST", {}), 422);
    await expectErrorResponse(
      await admin(`${producer}/registry-partnerships`, "PUT", {
        type: "registry-partnerships",
        attributes: { module_consumers: [producerName], provider_consumers: [] },
      }),
      422,
    );
    expect((await read(`${producer}/relationships/module-consumers`)).data).toEqual([]);
  });
});
