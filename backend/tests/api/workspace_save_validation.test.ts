import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { db } from "../../src/db";
import { workspaces } from "../../src/db/schema";
import {
  cleanupSeed,
  expectErrorResponse,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("workspace settings with an uploaded configuration", () => {
  let seed: ReturnType<typeof seedOrg>;
  let path: string;
  let headers: Record<string, string>;
  let configId: string;
  const patch = (attributes: Record<string, unknown>) =>
    request(path, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ data: { type: "workspaces", attributes } }),
    });

  beforeEach(async () => {
    seed = seedOrg("wsval");
    const workspaceId = `ws-${seed.suffix}`;
    path = `/api/v2/workspaces/${workspaceId}`;
    headers = jsonHeaders(seed.token);
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, orgId: seed.orgId, name: "cluster" });
    const reserve = async () => {
      const response = await request(`${path}/configuration-versions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ data: { type: "configuration-versions", attributes: { "auto-queue-runs": false } } }),
      });
      return expectSuccessResponse(response, 201, "configuration-versions");
    };
    const uploaded = await reserve();
    configId = uploaded.id;
    const archive = new Bun.Archive(
      {
        "main.tf": "terraform {}",
        "terraform/cluster/main.tf": "terraform {}",
      },
      { compress: "gzip" },
    );
    const upload = await request(String(uploaded.attributes["upload-url"]), {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/octet-stream" },
      body: await archive.bytes(),
    });
    expect(upload.status).toBe(200);
    // A later reservation cannot supersede the last complete upload.
    expect((await reserve()).attributes["status"]).toBe("pending");
  });
  afterEach(() => cleanupSeed(seed));

  test("rejects a missing directory and preserves the working directory from the latest upload", async () => {
    const saved = { "working-directory": "terraform/cluster" };
    await expectSuccessResponse(await patch(saved), 200, "workspaces");
    const bad = await patch({ "working-directory": "elsewhere" });
    expect(bad.status).toBe(422);
    const detail = (await bad.json()).errors[0].detail;
    expect(detail).toContain("elsewhere");
    expect(detail).toContain("terraform");
    const current = await expectSuccessResponse(await request(path, { headers }), 200, "workspaces");
    expect(current.attributes).toMatchObject(saved);
  });

  test("previews saved patterns once each, even after rejecting oversized edits", async () => {
    const pattern = "terraform/**/*.tf";
    const unmatched = "modules/**/*.tf";
    await expectSuccessResponse(await patch({ "trigger-patterns": [pattern, pattern, unmatched] }), 200, "workspaces");
    for (const patterns of [Array.from({ length: 129 }, (_, index) => `dir-${index}/**`), ["x".repeat(1025)]]) {
      await expectErrorResponse(await patch({ "trigger-patterns": patterns }), 422);
    }
    const preview = await expectSuccessResponse(
      await request(`${path}/trigger-preview`, { headers }),
      200,
      "trigger-preview",
    );
    expect(preview.attributes).toMatchObject({
      "configuration-version-id": configId,
      "files-checked": 2,
      patterns: [
        { pattern, matches: 1, "matched-files": ["terraform/cluster/main.tf"] },
        { pattern: unmatched, matches: 0, "matched-files": [] },
      ],
    });
  });
});
