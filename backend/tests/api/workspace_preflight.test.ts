import { expect, test } from "bun:test";
import { db } from "../../src/db";
import { workspaces, workspaceVariables } from "../../src/db/schema";
import {
  cleanupSeed,
  expectErrorResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

test("workspace preflight explains missing uploads, withholds variable values and rejects unknown probes", async () => {
  const seed = seedOrg("preflight");
  const workspaceId = `ws-${seed.suffix}`;
  const value = `private-${seed.suffix}`;
  const assess = (path: string, probes: string[]) =>
    request(`/api/v2/workspaces/${workspaceId}/${path}`, {
      method: "POST",
      headers: jsonHeaders(seed.token),
      body: JSON.stringify({ data: { type: "preflight-assessments", attributes: { probes } } }),
    });

  try {
    await persistSeed(seed);
    await db
      .insert(workspaces)
      .values({ id: workspaceId, orgId: seed.orgId, name: "preflight", executionMode: "remote" });
    await db
      .insert(workspaceVariables)
      .values({ id: crypto.randomUUID(), workspaceId, key: "DEPLOY_ENV", value, category: "env" });
    const response = await assess("actions/preflight", ["connectivity"]);
    expect(response.status).toBe(200);
    const document = await response.json();
    expect(JSON.stringify(document)).not.toContain(value);
    expect(document.data.attributes.status).toBe("blocked");
    expect(document.data.attributes.checks).toContainEqual(
      expect.objectContaining({
        id: "configuration",
        status: "failed",
        fix: expect.stringContaining("Upload"),
      }),
    );
    expect(document.data.attributes.checks).toContainEqual(
      expect.objectContaining({
        id: "probe-connectivity",
        status: "unknown",
      }),
    );
    await expectErrorResponse(await assess("preflight", ["https://example.invalid"]), 422);
  } finally {
    await cleanupSeed(seed);
  }
});
