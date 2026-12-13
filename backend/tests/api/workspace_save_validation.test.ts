import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "../../src/db";
import { configurationVersions, workspaces } from "../../src/db/schema";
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
  const seed = seedOrg("wsval");
  const workspaceId = `ws-${seed.suffix}`;
  const configId = `cv-${seed.suffix}`;
  const path = `/api/v2/workspaces/${workspaceId}`;
  const headers = jsonHeaders(seed.token);
  const patch = (attributes: Record<string, unknown>) =>
    request(path, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ data: { type: "workspaces", attributes } }),
    });
  let directory: string;

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, orgId: seed.orgId, name: "cluster" });
    directory = await mkdtemp(join(tmpdir(), "terrence-wsval-"));
    const config = join(directory, "config");
    await mkdir(join(config, "terraform", "cluster"), { recursive: true });
    await writeFile(join(config, "main.tf"), "terraform {}");
    await writeFile(join(config, "terraform", "cluster", "main.tf"), "terraform {}");
    const archivePath = join(directory, "config.tar.gz");
    const archive = Bun.spawn(["tar", "-czf", archivePath, "-C", config, "."]);
    expect(await archive.exited).toBe(0);
    const now = Date.now();
    await db.insert(configurationVersions).values([
      { id: configId, workspaceId, status: "uploaded", archivePath, createdAt: now - 1000 },
      { id: `pending-${configId}`, workspaceId, status: "pending", createdAt: now },
    ]);
  });

  afterAll(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
    await cleanupSeed(seed);
  });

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
