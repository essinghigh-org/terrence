import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { validTarGzip } from "./test-archives";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import {
  apiTokens,
  organizations,
  registryModules,
  registryModuleVersions,
  registryProviders,
  registryProviderVersions,
  users,
} from "../../src/db/schema";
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
  const producerName = `producer-${suffix}`;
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
    await hidden(outsider.token);
    await expectNoContent(await admin(`${sharing}/${share.id}`, "DELETE"));
    expect((await read(sharing)).data).not.toContainEqual(share);
    await hidden(consumer.token);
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
    expect(await consumers("module")).toEqual([]);
    expect(await consumers("provider")).toMatchObject([{ id: consumerName }]);
    expect((await read(providerRegistry, outsider.token)).versions).toEqual([]);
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
