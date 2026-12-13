import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, organizations, teams, testVariables } from "../../src/db/schema";
import { decryptSecret, isEncryptedSecret } from "../../src/lib/secrets";
import { makeRegistryModuleArchive } from "../registry-module-helpers";

describe("private registry organization permissions", () => {
  const suffix = crypto.randomUUID();
  const orgId = `registry-permissions-org-${suffix}`;
  const orgName = `registry-permissions-${suffix}`;
  const teamIds = {
    modules: `registry-modules-team-${suffix}`,
    providers: `registry-providers-team-${suffix}`,
    none: `registry-none-team-${suffix}`,
  };
  const tokens = {
    modules: `registry-modules-token-${suffix}`,
    providers: `registry-providers-token-${suffix}`,
    none: `registry-none-token-${suffix}`,
  };
  let fixtureDirectory = "";
  let moduleArchive = "";

  const request = (path: string, token: string, method = "GET", body?: unknown): Promise<Response> =>
    app.handle(
      new Request(`http://terrence.test${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
        },
        body: body === undefined ? null : JSON.stringify(body),
      }),
    );

  const data = async <T>(response: Readonly<Response>): Promise<T> =>
    ((await response.json()) as Readonly<{ data: T }>).data;

  const upload = async (versionId: string, token: string): Promise<Response> =>
    app.handle(
      new Request(`http://terrence.test/api/v2/registry-module-versions/${versionId}/upload`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
        },
        body: await Bun.file(moduleArchive).arrayBuffer(),
      }),
    );

  beforeAll(async () => {
    fixtureDirectory = await mkdtemp(join(tmpdir(), "terrence-registry-permissions-"));
    moduleArchive = join(fixtureDirectory, "module.tar.gz");
    await makeRegistryModuleArchive(moduleArchive);
    await db.insert(organizations).values({ id: orgId, name: orgName });
    await db.insert(teams).values([
      {
        id: teamIds.modules,
        orgId,
        name: `module-managers-${suffix}`,
        organizationAccess: { "manage-modules": true },
      },
      {
        id: teamIds.providers,
        orgId,
        name: `provider-managers-${suffix}`,
        organizationAccess: { "manage-providers": true },
      },
      { id: teamIds.none, orgId, name: `no-registry-access-${suffix}` },
    ]);
    await db.insert(apiTokens).values(
      Object.entries(tokens).map(([kind, token]) => ({
        id: `registry-permissions-token-${kind}-${suffix}`,
        token: createHash("sha256").update(token).digest("hex"),
        teamId: teamIds[kind as keyof typeof teamIds],
      })),
    );
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await rm(fixtureDirectory, { recursive: true, force: true });
  });

  it("keeps sensitive module test variables write-only across refresh, edits and deletion", async () => {
    const root = `/api/v2/organizations/${orgName}`;
    const address = `registry-modules/private/${orgName}/example/aws`;
    const modulePath = `${root}/${address}`;
    const variables = `${root}/tests/${address}/vars`;
    const payload = (attributes: Record<string, unknown>) => ({ data: { type: "vars", attributes } });
    const created = await request(`${root}/registry-modules`, tokens.modules, "POST", {
      data: { type: "registry-modules", attributes: { name: "example", provider: "aws" } },
    });
    expect(created.status).toBe(201);
    const module = await created.json();
    expect(module.data.relationships["no-code-modules"]).toBeUndefined();
    for (const method of ["GET", "DELETE"]) {
      expect((await request(modulePath.replace("/private/", "/public/"), tokens.modules, method)).status).toBe(404);
      expect((await request(modulePath, tokens.providers, method)).status).toBe(404);
    }
    expect((await (await request(modulePath, tokens.modules)).json()).data).toEqual(module.data);
    const secret = `hidden-${suffix}`;
    expect(
      (await request(variables, tokens.modules, "POST", payload({ key: "TOKEN", sensitive: "true", value: secret })))
        .status,
    ).toBe(422);
    const variable = await request(
      variables,
      tokens.modules,
      "POST",
      payload({ key: "TOKEN", category: "env", sensitive: true, value: secret }),
    );
    expect(variable.status).toBe(201);
    const { data: sensitive } = await variable.json();
    expect(sensitive.attributes).toMatchObject({ value: null, sensitive: true });
    const stored = () => db.query.testVariables.findFirst({ where: eq(testVariables.id, sensitive.id) });
    const expectProtected = async (expected: string): Promise<string> => {
      const value = (await stored())?.value ?? "";
      expect(isEncryptedSecret(value)).toBe(true);
      expect(value !== expected && (await decryptSecret(value)) === expected).toBe(true);
      return value;
    };
    const initialValue = await expectProtected(secret);
    const path = `${variables}/${sensitive.id}`;
    for (const method of ["GET", "PATCH", "DELETE"]) {
      const body = method === "PATCH" ? payload({ sensitive: false }) : undefined;
      expect((await request(path, tokens.providers, method, body)).status).toBe(404);
      expect((await request(path.replace("/private/", "/public/"), tokens.modules, method, body)).status).toBe(404);
    }
    const patch = await request(path, tokens.modules, "PATCH", payload({ sensitive: true, description: "changed" }));
    expect(patch.status).toBe(200);
    for (const response of [patch, await request(path, tokens.modules)]) {
      expect((await response.json()).data.attributes).toMatchObject({
        value: null,
        sensitive: true,
        category: "env",
        description: "changed",
      });
    }
    for (const value of [undefined, null]) {
      expect((await request(path, tokens.modules, "PATCH", payload({ value, sensitive: false }))).status).toBe(422);
    }
    expect((await stored())?.value === initialValue).toBe(true);
    // An application can store an encrypted string as its own credential.
    // Both this and an explicit clear are new values, not metadata edits.
    for (const value of [initialValue, ""]) {
      const rotated = await request(path, tokens.modules, "PATCH", payload({ value }));
      expect((await rotated.json()).data.attributes.value).toBeNull();
      await expectProtected(value);
    }
    // A pre-encryption row stays write-only and is protected on its next edit.
    await db.update(testVariables).set({ value: secret }).where(eq(testVariables.id, sensitive.id));
    expect((await (await request(path, tokens.modules)).json()).data.attributes.value).toBeNull();
    expect((await request(path, tokens.modules, "PATCH", payload({ description: "legacy" }))).status).toBe(200);
    await expectProtected(secret);
    const plain = await request(variables, tokens.modules, "POST", payload({ key: "PLAIN", value: "visible" }));
    expect(plain.status).toBe(201);
    const visible = await plain.json();
    expect((await request(variables, tokens.modules, "POST", payload({ key: "PLAIN" }))).status).toBe(422);
    expect((await request(path, tokens.modules, "PATCH", payload({ key: "PLAIN" }))).status).toBe(422);
    const keys = [];
    for (const number of [1, 2]) {
      const page = await (await request(`${variables}?page[size]=1&page[number]=${number}`, tokens.modules)).json();
      expect(page.meta.pagination).toMatchObject({ "current-page": number, "total-count": 2 });
      expect(page.data).toHaveLength(1);
      keys.push(page.data[0].attributes.value);
    }
    expect(keys).toContain("visible");
    expect(keys).toContain(null);
    const replaced = await request(path, tokens.modules, "PATCH", payload({ sensitive: false, value: "replacement" }));
    expect((await replaced.json()).data.attributes).toMatchObject({ sensitive: false, value: "replacement" });
    const promoted = await request(path, tokens.modules, "PATCH", payload({ sensitive: true }));
    expect((await promoted.json()).data.attributes).toMatchObject({ sensitive: true, value: null });
    await expectProtected("replacement");
    expect((await request(path, tokens.modules, "DELETE")).status).toBe(204);
    expect((await request(path, tokens.modules)).status).toBe(404);
    expect((await request(modulePath, tokens.modules, "DELETE")).status).toBe(204);
    expect(await db.query.testVariables.findFirst({ where: eq(testVariables.id, visible.data.id) })).toBeUndefined();
  });

  it("separates module and provider management across every mutation tier", async () => {
    const moduleCreatePath = `/api/v2/organizations/${orgName}/registry-modules`;
    const modulePayload = {
      data: {
        type: "registry-modules",
        attributes: { name: `network-${suffix}`, provider: "aws", namespace: orgName },
      },
    };
    expect((await request(moduleCreatePath, tokens.providers, "POST", modulePayload)).status).toBe(404);
    expect((await request(moduleCreatePath, tokens.none, "POST", modulePayload)).status).toBe(404);
    const moduleResponse = await request(moduleCreatePath, tokens.modules, "POST", modulePayload);
    expect(moduleResponse.status).toBe(201);
    const moduleId = (await data<{ id: string }>(moduleResponse)).id;
    expect((await request(`/api/v2/organizations/${orgName}/registry-modules`, tokens.modules)).status).toBe(200);
    expect((await request(`/api/v2/organizations/${orgName}/registry-modules`, tokens.none)).status).toBe(404);

    const moduleVersionPath = `/api/v2/registry-modules/${moduleId}/versions`;
    const moduleVersionPayload = {
      data: { type: "registry-module-versions", attributes: { version: "1.0.0" } },
    };
    expect((await request(moduleVersionPath, tokens.providers, "POST", moduleVersionPayload)).status).toBe(404);
    const moduleVersionResponse = await request(moduleVersionPath, tokens.modules, "POST", moduleVersionPayload);
    expect(moduleVersionResponse.status).toBe(201);
    const moduleVersionId = (await data<{ id: string }>(moduleVersionResponse)).id;
    expect(
      (
        await request(`/api/v2/registry-module-versions/${moduleVersionId}`, tokens.providers, "PATCH", {
          data: { type: "registry-module-versions", attributes: { deprecated: true } },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await request(`/api/v2/registry-module-versions/${moduleVersionId}`, tokens.modules, "PATCH", {
          data: { type: "registry-module-versions", attributes: { deprecated: true } },
        })
      ).status,
    ).toBe(200);
    expect((await upload(moduleVersionId, tokens.providers)).status).toBe(404);
    const allowedUpload = await upload(moduleVersionId, tokens.modules);
    expect(allowedUpload.status).toBe(200);
    expect(
      (await request(`/api/v2/registry-module-versions/${moduleVersionId}`, tokens.providers, "DELETE")).status,
    ).toBe(404);
    expect(
      (await request(`/api/v2/registry-module-versions/${moduleVersionId}`, tokens.modules, "DELETE")).status,
    ).toBe(204);
    expect((await request(`/api/v2/registry-modules/${moduleId}`, tokens.providers, "DELETE")).status).toBe(404);
    expect((await request(`/api/v2/registry-modules/${moduleId}`, tokens.modules, "DELETE")).status).toBe(204);

    const providerCreatePath = `/api/v2/organizations/${orgName}/registry-providers`;
    const providerPayload = {
      data: {
        type: "registry-providers",
        attributes: { name: `cloud-${suffix}`, namespace: orgName, "registry-name": "private" },
      },
    };
    expect((await request(providerCreatePath, tokens.modules, "POST", providerPayload)).status).toBe(404);
    expect((await request(providerCreatePath, tokens.none, "POST", providerPayload)).status).toBe(404);
    const providerResponse = await request(providerCreatePath, tokens.providers, "POST", providerPayload);
    expect(providerResponse.status).toBe(201);
    const providerId = (await data<{ id: string }>(providerResponse)).id;
    expect((await request(`/api/v2/organizations/${orgName}/registry-providers`, tokens.providers)).status).toBe(200);
    expect((await request(`/api/v2/organizations/${orgName}/registry-providers`, tokens.none)).status).toBe(404);

    const providerVersionPath = `/api/v2/registry-providers/${providerId}/versions`;
    const providerVersionPayload = {
      data: {
        type: "registry-provider-versions",
        attributes: { version: "2.0.0", protocols: ["5.0"] },
      },
    };
    expect((await request(providerVersionPath, tokens.modules, "POST", providerVersionPayload)).status).toBe(404);
    const providerVersionResponse = await request(
      providerVersionPath,
      tokens.providers,
      "POST",
      providerVersionPayload,
    );
    expect(providerVersionResponse.status).toBe(201);
    const providerVersionId = (await data<{ id: string }>(providerVersionResponse)).id;

    const platformPath = `/api/v2/registry-provider-versions/${providerVersionId}/platforms`;
    const platformPayload = {
      data: {
        type: "registry-provider-platforms",
        attributes: {
          os: "linux",
          arch: "amd64",
          filename: "terraform-provider-cloud_linux_amd64.zip",
          "download-url": "https://example.invalid/provider.zip",
          shasum: "a".repeat(64),
        },
      },
    };
    expect((await request(platformPath, tokens.modules, "POST", platformPayload)).status).toBe(404);
    const platformResponse = await request(platformPath, tokens.providers, "POST", platformPayload);
    expect(platformResponse.status).toBe(201);
    const platformId = (await data<{ id: string }>(platformResponse)).id;
    expect((await request(platformPath, tokens.providers)).status).toBe(200);
    expect((await request(`/api/v2/registry-provider-platforms/${platformId}`, tokens.modules, "DELETE")).status).toBe(
      404,
    );
    expect(
      (await request(`/api/v2/registry-provider-platforms/${platformId}`, tokens.providers, "DELETE")).status,
    ).toBe(204);
    expect(
      (await request(`/api/v2/registry-provider-versions/${providerVersionId}`, tokens.modules, "DELETE")).status,
    ).toBe(404);
    expect(
      (await request(`/api/v2/registry-provider-versions/${providerVersionId}`, tokens.providers, "DELETE")).status,
    ).toBe(204);
    expect((await request(`/api/v2/registry-providers/${providerId}`, tokens.modules, "DELETE")).status).toBe(404);
    expect((await request(`/api/v2/registry-providers/${providerId}`, tokens.providers, "DELETE")).status).toBe(204);
  });
});
