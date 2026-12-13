import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { apiTokens, configurationVersions, runs, workspaces } from "../../src/db/schema";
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
  let cvId = "";
  let uploadUrl = "";

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: `cv-${seed.suffix}`, orgId: seed.orgId });
  });

  afterAll(async () => {
    await db.delete(runs).where(eq(runs.workspaceId, workspaceId));
    await db.delete(configurationVersions).where(eq(configurationVersions.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await cleanupSeed(seed);
  });

  it("creates a configuration version with the documented shape", async () => {
    const resource = await expectSuccessResponse(
      await request(`/api/v2/workspaces/${workspaceId}/configuration-versions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          data: {
            type: "configuration-versions",
            attributes: { speculative: true, provisional: false },
          },
        }),
      }),
      201,
      "configuration-versions",
    );
    cvId = resource.id;
    uploadUrl = resource.attributes["upload-url"] as string;
    expect(cvId).toMatch(/^cv-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    expect(resource.attributes["source"]).toBe("tfe-api");
    expect(resource.attributes["status"]).toBe("pending");
    expect(resource.attributes["speculative"]).toBe(true);
    expect(resource.attributes["provisional"]).toBe(false);
    expect(resource.attributes["auto-queue-runs"]).toBe(true);
    expect(uploadUrl).toBeTypeOf("string");
    expect(resource.relationships?.["ingress-attributes"]).toMatchObject({
      links: { related: `/api/v2/configuration-versions/${resource.id}/ingress-attributes` },
    });
    expectSelfLink(resource, "/api/v2/configuration-versions/");
  });

  it("uploads and shows a configuration version", async () => {
    const showResponse = await request(`/api/v2/configuration-versions/${cvId}`, { headers });
    const pending = await showResponse.json();
    expect(pending.data.attributes["upload-url"]).toBeTypeOf("string");
    const refreshedUploadUrl = pending.data.attributes["upload-url"] as string;
    const readerId = `cv-reader-${crypto.randomUUID()}`;
    const readerToken = `cv-reader-${crypto.randomUUID()}`;
    await db.insert(apiTokens).values({
      id: readerId,
      userId: seed.userId,
      token: hashAuthenticationToken(readerToken),
      scopes: JSON.stringify({ version: 1, orgs: [seed.orgId], permissions: { "workspaces:read": true } }),
      expiresAt: Date.now() + 60_000,
    });
    try {
      const read = await request(`/api/v2/configuration-versions/${cvId}`, { headers: jsonHeaders(readerToken) });
      expect(read.status).toBe(200);
      expect((await read.json()).data.attributes["upload-url"]).toBeUndefined();
      const list = await request(`/api/v2/workspaces/${workspaceId}/configuration-versions`, {
        headers: jsonHeaders(readerToken),
      });
      expect(list.status).toBe(200);
      const listed = (await list.json()) as { data: { id: string; attributes: Record<string, unknown> }[] };
      expect(listed.data.find((resource): boolean => resource.id === cvId)?.attributes["upload-url"]).toBeUndefined();
    } finally {
      await db.delete(apiTokens).where(eq(apiTokens.id, readerId));
    }
    const upload = await request(refreshedUploadUrl, {
      method: "PUT",
      headers: { Authorization: `Bearer ${seed.token}`, "Content-Type": "application/octet-stream" },
      body: validTarGzip("compat-cv"),
    });
    expect(upload.status).toBe(200);

    const resource = await expectSuccessResponse(
      await request(`/api/v2/configuration-versions/${cvId}`, { headers }),
      200,
      "configuration-versions",
    );
    expect(resource.attributes["status"]).toBe("uploaded");
    expect(resource.attributes["speculative"]).toBe(true);
    expectSelfLink(resource, "/api/v2/configuration-versions/");
  });

  it("still reads existing compact configuration IDs", async () => {
    const legacyId = `cv-${crypto.randomUUID().replaceAll("-", "").slice(0, 14)}`;
    await db.insert(configurationVersions).values({ id: legacyId, workspaceId, status: "pending" });
    const resource = await expectSuccessResponse(
      await request(`/api/v2/configuration-versions/${legacyId}`, { headers }),
      200,
      "configuration-versions",
    );
    expect(resource.id).toBe(legacyId);
  });

  it("downloads the uploaded configuration", async () => {
    const response = await request(`/api/v2/configuration-versions/${cvId}/download`, { headers });
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(validTarGzip("compat-cv"));
  });

  it("lists configuration versions with pagination metadata", async () => {
    const response = await request(
      `/api/v2/workspaces/${workspaceId}/configuration-versions?page[number]=1&page[size]=10`,
      { headers },
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    const items = expectCollection(body, "configuration-versions");
    expect(items.map((c) => c.id)).toContain(cvId);
    expectPaginationMeta(body);
  });

  it("returns 404 for ingress attributes when there is no VCS connection", async () => {
    await expectErrorResponse(
      await request(`/api/v2/configuration-versions/${cvId}/ingress-attributes`, { headers }),
      404,
    );
  });

  // Regression: 3608ec0 5163810 82dadb9
  it("keeps public IDs and run attribution consistent across configuration clients", async () => {
    for (const [agent, source, message] of [
      ["Terraform/1.11", "tfe-cli", "Triggered via CLI"],
      ["tofu/1.9", "tfe-cli", "Triggered via CLI"],
      ["Terragrunt/0.82", "tfe-cli", "Triggered via CLI"],
      ["terraform-exporter/1.0", "tfe-api", "Triggered via UI"],
    ] as const) {
      const version = await expectSuccessResponse(
        await request(`/api/v2/workspaces/${workspaceId}/configuration-versions`, {
          method: "POST",
          headers: { ...headers, "User-Agent": agent },
          body: JSON.stringify({
            data: { type: "configuration-versions", attributes: { speculative: true, "auto-queue-runs": false } },
          }),
        }),
        201,
        "configuration-versions",
      );
      expect(version.id).toMatch(/^cv-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      expect(version.attributes["source"]).toBe(source);
      // Seed upload completion only. This contract covers the HTTP handoff
      // from the configuration to a queued run without executing a client.
      await db
        .update(configurationVersions)
        .set({ status: "uploaded" })
        .where(eq(configurationVersions.id, version.id));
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
