import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { makeRegistryModuleArchive } from "../registry-module-helpers";
import {
  apiTokens,
  noCodeModules,
  noCodeVariableOptions,
  organizationMemberships,
  organizations,
  registryModules,
  registryModuleVersions,
  registryPartnerships,
  teams,
  users,
} from "../../src/db/schema";

describe("No-code module API contract", () => {
  const suffix = crypto.randomUUID();
  const userId = `user-${suffix}`;
  const otherUserId = `other-user-${suffix}`;
  const orgId = `org-${suffix}`;
  const otherOrgId = `other-org-${suffix}`;
  const orgName = `no-code-${suffix}`;
  const otherOrgName = `other-no-code-${suffix}`;
  const teamId = `team-${suffix}`;
  const moduleId = `mod-${suffix}`;
  const otherModuleId = `other-mod-${suffix}`;
  const versionOneId = `modver-one-${suffix}`;
  const versionTwoId = `modver-two-${suffix}`;
  const versionThreeId = `modver-three-${suffix}`;
  const otherVersionId = `other-modver-${suffix}`;
  const userToken = `user-token-${suffix}`;
  const otherUserToken = `other-user-token-${suffix}`;
  const teamToken = `team-token-${suffix}`;
  const orgToken = `org-token-${suffix}`;
  const testDir = mkdtempSync(join(tmpdir(), "terrence-no-code-"));
  const moduleArchivePath = join(testDir, "module.tar.gz");

  const hash = (token: string): string => createHash("sha256").update(token).digest("hex");
  const request = (path: string, method = "GET", body?: unknown, auth = userToken): Promise<Response> =>
    app.handle(
      new Request(`http://terrence.test${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${auth}`,
          ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  const collection = `/api/v2/organizations/${orgName}/no-code-modules`;
  const option = (name: string, type: string, options: readonly (number | string)[] | null, id?: string) => ({
    id,
    type: "variable-options",
    attributes: { "variable-name": name, "variable-type": type, options },
  });
  const enablePayload = (
    module: string,
    version?: string,
    enabled = true,
    variableOptions?: readonly Record<string, unknown>[],
  ): Record<string, unknown> => ({
    data: {
      type: "no-code-modules",
      attributes: {
        enabled,
        ...(version === undefined ? {} : { "version-pin": version }),
      },
      relationships: {
        "registry-module": {
          data: { id: module, type: "registry-module" },
        },
        ...(variableOptions === undefined
          ? {}
          : {
              "variable-options": { data: variableOptions },
            }),
      },
    },
  });

  beforeAll(async () => {
    await makeRegistryModuleArchive(moduleArchivePath);
    await db.insert(users).values([
      { id: userId, username: userId, passwordHash: "unused" },
      { id: otherUserId, username: otherUserId, passwordHash: "unused" },
    ]);
    await db.insert(organizations).values([
      { id: orgId, name: orgName },
      { id: otherOrgId, name: otherOrgName },
    ]);
    await db.insert(organizationMemberships).values([
      { id: crypto.randomUUID(), userId, orgId, role: "owner" },
      { id: crypto.randomUUID(), userId: otherUserId, orgId: otherOrgId, role: "owner" },
    ]);
    await db.insert(teams).values({
      id: teamId,
      orgId,
      name: `no-code-team-${suffix}`,
      organizationAccess: { "manage-modules": true, "manage-workspaces": true },
    });
    await db.insert(apiTokens).values([
      { id: crypto.randomUUID(), token: hash(userToken), userId },
      { id: crypto.randomUUID(), token: hash(otherUserToken), userId: otherUserId },
      { id: crypto.randomUUID(), token: hash(teamToken), teamId },
      { id: crypto.randomUUID(), token: hash(orgToken), orgId },
    ]);
    await db.insert(registryModules).values([
      { id: moduleId, orgId, namespace: orgName, name: "network", provider: "aws" },
      { id: otherModuleId, orgId: otherOrgId, namespace: otherOrgName, name: "network", provider: "aws" },
    ]);
    await db.insert(registryModuleVersions).values([
      { id: versionOneId, moduleId, version: "1.0.0", status: "ok", createdAt: Date.now() - 100 },
      {
        id: versionTwoId,
        moduleId,
        version: "2.0.0",
        status: "ok",
        archivePath: moduleArchivePath,
        metadata: { description: "Preserved metadata" },
        createdAt: Date.now(),
      },
      // Higher SemVer but older creation time: unpinned selection must use
      // release precedence, not insertion order.
      {
        id: versionThreeId,
        moduleId,
        version: "3.0.0",
        status: "ok",
        archivePath: moduleArchivePath,
        createdAt: Date.now() - 1_000,
      },
      { id: otherVersionId, moduleId: otherModuleId, version: "9.9.9", status: "ok", createdAt: Date.now() },
    ]);
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(organizations).where(eq(organizations.id, otherOrgId));
    await db.delete(users).where(eq(users.id, userId));
    await db.delete(users).where(eq(users.id, otherUserId));
    await rm(testDir, { recursive: true, force: true });
  });

  it("rejects invalid module and version relationships without enabling a module", async () => {
    for (const [data, status, auth] of [
      [{ data: { type: "registry-modules" } }, 422, userToken],
      [enablePayload(otherModuleId, "9.9.9"), 404, userToken],
      [enablePayload(moduleId, "9.9.9"), 422, userToken],
      [enablePayload(moduleId, "1.0.0"), 404, orgToken],
    ] as const) {
      expect((await request(collection, "POST", data, auth)).status).toBe(status);
    }
    expect((await (await request(collection)).json()).data).toEqual([]);
  });

  it("round-trips the provider's string choices, edits by name and keeps a pin across partial changes", async () => {
    // go-tfe sends typed choices as strings. On update it sends the registry
    // module and all options by name, without the server's option IDs.
    const reply = async (path: string, method = "GET", body?: unknown, status = 200) => {
      const response = await request(path, method, body, otherUserToken);
      expect(response.status).toBe(status);
      return response.json();
    };
    const providerInput = (choices: string[] | null) => ({
      data: {
        type: "no-code-modules",
        attributes: { "version-pin": "9.9.9" },
        relationships: {
          "registry-module": { data: { id: otherModuleId, type: "registry-modules" } },
          "variable-options": { data: [option("replicas", "number", choices)] },
        },
      },
    });
    const created = await reply(
      `/api/v2/organizations/${otherOrgName}/no-code-modules`,
      "POST",
      providerInput(["1", "2"]),
    );
    expect(created.data.attributes.enabled).toBe(true);
    const path = `/api/v2/no-code-modules/${created.data.id}`;
    const read = async (choices: string[]) => {
      const { data, included } = await reply(path + "?include=variable-options");
      expect(data.attributes).toEqual({ "version-pin": "9.9.9", enabled: true });
      expect(included).toContainEqual({
        id: otherModuleId,
        type: "registry-modules",
        attributes: { namespace: otherOrgName },
      });
      expect(included).toContainEqual(
        expect.objectContaining({ ...option("replicas", "number", choices), id: expect.any(String) }),
      );
    };
    await read(["1", "2"]);
    await reply(path, "PATCH", providerInput(["3", "4"]));
    await read(["3", "4"]);
    await reply(path, "PATCH", providerInput(null));
    await read([]);
    await reply(path, "PATCH", providerInput(["invalid"]), 422);
    await reply(path, "PATCH", { data: { type: "no-code-modules", attributes: { enabled: true } } });
    await read([]);
    expect((await request(path, "DELETE", undefined, otherUserToken)).status).toBe(204);
  });

  it("enables a registry module once, selects the latest release, edits options and restricts deletion", async () => {
    const created = await request(
      collection,
      "POST",
      enablePayload(moduleId, "1.0.0", true, [option("environment", "string", ["development", "production"])]),
      teamToken,
    );
    expect(created.status).toBe(200);
    const createdBody = await created.json();
    expect(createdBody.data).toMatchObject({
      type: "no-code-modules",
      attributes: { enabled: true, "version-pin": "1.0.0" },
      relationships: {
        organization: { data: { id: orgName, type: "organizations" } },
        "registry-module": { data: { id: moduleId, type: "registry-modules" } },
        "variable-options": { data: [expect.objectContaining({ type: "variable-options" })] },
      },
    });
    const noCodeId = createdBody.data.id as string;
    const modulePath = `/api/v2/organizations/${orgName}/registry-modules`;
    const moduleAddress = `${modulePath}/private/${orgName}/network/aws`;
    const moduleDocument = (await (await request(moduleAddress)).json()).data;
    expect(moduleDocument).toMatchObject({
      attributes: { "no-code": true },
      relationships: { "no-code-modules": { data: [{ id: noCodeId, type: "no-code-modules" }] } },
    });
    expect((await (await request(`${modulePath}?include=no-code-modules`)).json()).data).toEqual([moduleDocument]);
    const partnershipId = crypto.randomUUID();
    await db.insert(registryPartnerships).values({
      id: partnershipId,
      producerOrgId: orgId,
      consumerOrgId: otherOrgId,
      modules: true,
    });
    try {
      for (const path of [modulePath, moduleAddress, `/api/v2/registry-modules/${moduleId}`]) {
        const shared = await request(path, "GET", undefined, otherUserToken);
        expect(shared.status).toBe(200);
        expect(await shared.text()).not.toContain(noCodeId);
      }
    } finally {
      await db.delete(registryPartnerships).where(eq(registryPartnerships.id, partnershipId));
    }

    const listed = await request(collection, "GET", undefined, orgToken);
    expect(listed.status).toBe(200);
    expect((await listed.json()).data.map((resource: { id: string }): string => resource.id)).toEqual([noCodeId]);

    const updated = await request(collection, "POST", enablePayload(moduleId, undefined, false));
    expect(updated.status).toBe(200);
    const updatedBody = await updated.json();
    expect(updatedBody.data.id).toBe(noCodeId);
    expect(updatedBody.data.attributes).toEqual({ enabled: false, "version-pin": "3.0.0" });
    expect((await (await request(moduleAddress)).json()).data.attributes["no-code"]).toBe(false);
    const storedModule = await db.query.noCodeModules.findFirst({ where: eq(noCodeModules.id, noCodeId) });
    expect(storedModule?.versionId).toBe(versionThreeId);

    expect((await request(`/api/v2/organizations/${otherOrgName}/no-code-modules`)).status).toBe(404);

    const path = `/api/v2/no-code-modules/${noCodeId}`;
    const patchOptions = (options: ReturnType<typeof option>[], attributes?: { enabled: boolean }) =>
      request(path, "PATCH", {
        data: {
          type: "no-code-modules",
          attributes,
          relationships: { "variable-options": { data: options } },
        },
      });
    const region = option("region", "string", ["eu-west-1", "us-east-1"]);
    const replicas = option("replicas", "number", [1, 2, 3]);
    const patched = await patchOptions([region, replicas], { enabled: true });
    expect(patched.status).toBe(200);
    const patchedBody = await patched.json();
    expect(patchedBody.data.attributes.enabled).toBe(true);
    expect(patchedBody.data.relationships["variable-options"].data).toHaveLength(3);

    const stored = await db.query.noCodeVariableOptions.findMany({
      where: eq(noCodeVariableOptions.noCodeModuleId, noCodeId),
    });
    expect(stored).toHaveLength(3);
    const regionOption = stored.find((entry) => entry.variableName === "region");
    if (!regionOption) throw new Error("Missing region option");

    const read = await request(`${path}?include=variable_options`);
    expect(read.status).toBe(200);
    const { included } = await read.json();
    expect(included).toContainEqual({ id: moduleId, type: "registry-modules", attributes: { namespace: orgName } });
    expect(included.filter((item: { type: string }) => item.type === "variable-options")).toHaveLength(3);
    expect(included).toContainEqual(expect.objectContaining({ ...region, id: regionOption.id }));
    expect(included).toContainEqual(expect.objectContaining({ ...replicas, id: expect.any(String) }));

    // A stale choice ID must roll back both the enable switch and any new choices.
    const stale = await patchOptions(
      [option("new", "string", ["new"]), option("missing", "string", ["x"], "deleted")],
      { enabled: false },
    );
    expect(stale.status).toBe(422);
    const unchanged = await (await request(path + "?include=variable_options")).json();
    expect(unchanged.data.attributes.enabled).toBe(true);
    expect(unchanged.included).toEqual(included);

    const replace = await patchOptions([option("region", "string", ["eu-west-1"], regionOption.id)]);
    expect(replace.status).toBe(200);
    const invalid = await patchOptions([option("bad_count", "number", ["many"])]);
    expect(invalid.status).toBe(422);
    const options = await db.query.noCodeVariableOptions.findMany({
      where: eq(noCodeVariableOptions.noCodeModuleId, noCodeId),
    });
    expect(options).toHaveLength(3);
    expect(options.find((entry) => entry.id === regionOption.id)?.options).toEqual(["eu-west-1"]);
    expect((await request(`${path}?include=unknown`)).status).toBe(400);

    const disable = { data: { type: "no-code-modules", attributes: { enabled: false } } };
    expect((await request(path, "PATCH", disable, orgToken)).status).toBe(404);
    for (const auth of [orgToken, otherUserToken]) {
      expect((await request(path, "DELETE", undefined, auth)).status).toBe(404);
    }
    expect((await request(path, "DELETE", undefined, teamToken)).status).toBe(204);
    const afterDelete = await request(collection);
    expect(afterDelete.status).toBe(200);
    expect((await afterDelete.json()).data).toEqual([]);
  });
});
