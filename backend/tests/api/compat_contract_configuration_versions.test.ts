import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { apiTokens, configurationVersions, workspaces } from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import {
  cleanupSeed,
  expectCollection,
  expectErrorResponse,
  expectPaginationMeta,
  expectSelfLink,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";
import { validTarGzip } from "./test-archives";

describe("remote-workflow configuration versions contract", () => {
  const seed = seedOrg("cv");
  const headers = jsonHeaders(seed.token);
  const workspaceId = `workspace-${seed.suffix}`;

  const collection = `/api/v2/workspaces/${workspaceId}/configuration-versions`;
  const versionPath = (id: string) => `/api/v2/configuration-versions/${id}`;
  const archive = validTarGzip('output "release" { value = "test" }');
  const uploadUrl = (value: unknown, id: string) => {
    expect(value).toBeTypeOf("string");
    const url = new URL(value as string);
    expect(url.pathname).toBe(`${versionPath(id)}/upload`);
    expect(url.searchParams.get("expires")).toMatch(/^\d+$/);
    expect(url.searchParams.get("signature")).toMatch(/^[a-f0-9]+$/);
    return url.href;
  };
  const upload = async (url: string) => {
    const response = await request(url, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: archive,
    });
    expect(response.status).toBe(200);
  };
  const create = async (attributes: object, agent?: string) => {
    const resource = await expectSuccessResponse(
      await request(collection, {
        method: "POST",
        headers: agent ? { ...headers, "User-Agent": agent } : headers,
        body: JSON.stringify({ data: { type: "configuration-versions", attributes } }),
      }),
      201,
      "configuration-versions",
    );
    expect(resource.id).toMatch(/^cv-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    return resource;
  };
  const show = async (id: string, auth = headers) =>
    expectSuccessResponse(await request(versionPath(id), { headers: auth }), 200, "configuration-versions");

  beforeEach(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: `cv-${seed.suffix}`, orgId: seed.orgId });
  });

  afterEach(async () => {
    const versions = await db.query.configurationVersions.findMany({
      where: eq(configurationVersions.workspaceId, workspaceId),
      columns: { archivePath: true },
    });
    for (const { archivePath } of versions) if (archivePath) await rm(archivePath, { force: true });
    await cleanupSeed(seed);
  });

  it("round-trips an archive through the signed upload, detail, listing and download APIs", async () => {
    const created = await create({ speculative: true, provisional: false });
    const { id } = created;
    const path = versionPath(id);
    expect(created.attributes).toMatchObject({
      source: "tfe-api",
      status: "pending",
      speculative: true,
      provisional: false,
      "auto-queue-runs": true,
    });
    uploadUrl(created.attributes["upload-url"], id);
    expect(created.relationships?.["ingress-attributes"]).toMatchObject({
      links: { related: `${path}/ingress-attributes` },
    });
    expectSelfLink(created, path);
    const pending = await show(id);
    expect(pending.id).toBe(id);
    await upload(uploadUrl(pending.attributes["upload-url"], id));
    const uploaded = await show(id);
    expect(uploaded).toMatchObject({ id, attributes: { status: "uploaded", speculative: true } });
    expectSelfLink(uploaded, path);
    const response = await request(`${collection}?page[number]=1&page[size]=1`, { headers });
    expect(response.status).toBe(200);
    const body = await response.json();
    const items = expectCollection(body, "configuration-versions");
    expect(items).toMatchObject([{ id, attributes: { status: "uploaded", speculative: true, source: "tfe-api" } }]);
    uploadUrl(items[0]!.attributes["upload-url"], id);
    expectPaginationMeta(body);
    expect(body.meta.pagination).toEqual({
      "current-page": 1,
      "page-size": 1,
      "prev-page": null,
      "next-page": null,
      "total-pages": 1,
      "total-count": 1,
    });
    const download = await request(`${path}/download`, { headers });
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(archive);
    await expectErrorResponse(await request(`${path}/ingress-attributes`, { headers }), 404);
  });

  it("shows the pending version without upload links to a read-only token", async () => {
    const { id } = await create({ speculative: true });
    const readerToken = `cv-reader-${seed.suffix}`;
    await db.insert(apiTokens).values({
      id: `reader-${seed.suffix}`,
      userId: seed.userId,
      token: hashAuthenticationToken(readerToken),
      scopes: JSON.stringify({ version: 1, orgs: [seed.orgId], permissions: { "workspaces:read": true } }),
      expiresAt: Date.now() + 60_000,
    });
    const reader = jsonHeaders(readerToken);
    const shown = await show(id, reader);
    const response = await request(collection, { headers: reader });
    expect(response.status).toBe(200);
    const listed = expectCollection(await response.json(), "configuration-versions");
    expect(listed).toHaveLength(1);
    for (const resource of [shown, ...listed]) {
      expect(resource).toMatchObject({ id, attributes: { status: "pending" } });
      expect(resource.attributes).not.toHaveProperty("upload-url");
    }
  });

  it("still reads existing compact configuration IDs", async () => {
    const legacyId = `cv-${crypto.randomUUID().replaceAll("-", "").slice(0, 14)}`;
    await db.insert(configurationVersions).values({ id: legacyId, workspaceId, status: "pending" });
    expect((await show(legacyId)).id).toBe(legacyId);
  });

  // Regression: 3608ec0 5163810 82dadb9
  it("keeps public IDs and run attribution consistent across configuration clients", async () => {
    for (const [agent, source, message] of [
      ["Terraform/1.11", "tfe-cli", "Triggered via CLI"],
      ["tofu/1.9", "tfe-cli", "Triggered via CLI"],
      ["Terragrunt/0.82", "tfe-cli", "Triggered via CLI"],
      ["terraform-exporter/1.0", "tfe-api", "Triggered via UI"],
    ] as const) {
      const version = await create({ speculative: true, "auto-queue-runs": false }, agent);
      expect(version.attributes["source"]).toBe(source);
      await upload(uploadUrl(version.attributes["upload-url"], version.id));
      const run = await expectSuccessResponse(
        await request(`/api/v2/workspaces/${workspaceId}/runs`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            data: {
              type: "runs",
              relationships: { "configuration-version": { data: { type: "configuration-versions", id: version.id } } },
            },
          }),
        }),
        201,
        "runs",
      );
      expect(run.id).toMatch(/^run-[a-f0-9]{14}$/);
      expect(run.attributes).toMatchObject({ message, "plan-only": true });
      expect(run.relationships?.["configuration-version"]).toMatchObject({
        data: { type: "configuration-versions", id: version.id },
      });
    }
  });
});
