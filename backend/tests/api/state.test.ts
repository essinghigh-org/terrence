import { expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { organizations, workspaces } from "../../src/db/schema";
import { deleteOrganization } from "../../src/lib/lifecycle";
import {
  cleanupSeed,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

it("publishes the first workspace state under lock and keeps it current after unlocking", async () => {
  const seed = seedOrg("state-owner");
  await persistSeed(seed);
  const headers = jsonHeaders(seed.token);
  const workspaceId = `ws-${seed.suffix}`;
  const path = `/api/v2/workspaces/${workspaceId}`;
  const current = () => request(`${path}/current-state-version`, { headers });
  const lock = async (action: "lock" | "unlock") => {
    const response = await request(`${path}/actions/${action}`, { method: "POST", headers });
    const workspace = await expectSuccessResponse(response, 200, "workspaces");
    expect(workspace.attributes["locked"]).toBe(action === "lock");
  };

  let orgId: string | undefined;
  try {
    const name = `homelab-${seed.suffix}`;
    const created = await request("/api/v2/organizations", {
      method: "POST",
      headers,
      body: JSON.stringify({ data: { type: "organizations", attributes: { name } } }),
    });
    await expectSuccessResponse(created, 201, "organizations");
    orgId = (await db.query.organizations.findFirst({ where: eq(organizations.name, name) }))?.id;
    if (!orgId) throw new Error("Missing organization");
    await db.insert(workspaces).values({ id: workspaceId, name: "state-workspace", orgId });
    expect((await current()).status).toBe(404);
    await lock("lock");
    const write = (serial: number) => {
      const raw = JSON.stringify({
        version: 4,
        serial,
        lineage: seed.suffix,
        terraform_version: "1.5.0",
        resources: [],
      });
      const attributes = { serial, state: raw, md5: createHash("md5").update(raw).digest("base64") };
      return request(`${path}/state-versions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ data: { type: "state-versions", attributes } }),
      });
    };
    const version = await expectSuccessResponse(await write(1), 201, "state-versions");
    expect(version.attributes["serial"]).toBe(1);
    await lock("unlock");
    expect((await write(2)).status).toBe(409);
    const latest = await expectSuccessResponse(await current(), 200, "state-versions");
    expect(latest.id).toBe(version.id);
    expect(latest.attributes["serial"]).toBe(1);
  } finally {
    if (orgId) await deleteOrganization(orgId);
    await cleanupSeed(seed);
  }
});
