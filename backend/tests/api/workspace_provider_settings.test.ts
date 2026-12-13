import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import fc from "fast-check";
import { db } from "../../src/db";
import { agentPools, stateVersions } from "../../src/db/schema";
import {
  cleanupSeed,
  expectErrorResponse,
  expectSuccessResponse,
  jsonHeaders,
  type OrgSeed,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("provider workspace settings", () => {
  let seed: OrgSeed;
  beforeEach(async () => {
    seed = seedOrg("provider-ws");
    await persistSeed(seed);
  });
  afterEach(async () => {
    await cleanupSeed(seed);
  });

  const api = (method: string, path: string, body?: unknown) =>
    request(path, {
      method,
      headers: jsonHeaders(seed.token),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it("round-trips provider settings through creation, partial edits and both workspace aliases", async () => {
    const collection = `/api/v2/organizations/${seed.orgName}/workspaces`;
    const write = (method: string, path: string, attributes: Readonly<Record<string, unknown>>) =>
      api(method, path, { data: { type: "workspaces", attributes } });
    let sequence = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          "allow-destroy-plan": fc.boolean(),
          "assessments-enabled": fc.boolean(),
          "auto-apply": fc.boolean(),
          "auto-apply-run-trigger": fc.boolean(),
          "file-triggers-enabled": fc.boolean(),
          "queue-all-runs": fc.boolean(),
          "speculative-enabled": fc.boolean(),
          "structured-run-output-enabled": fc.boolean(),
          operations: fc.boolean(),
        }),
        fc.constantFrom("global", "project", "specific"),
        fc.boolean(),
        async (flags, sharing, usePrefixes) => {
          const name = `provider-${sequence++}`;
          const prefixes = { "trigger-prefixes": ["infra", "shared"] };
          const patterns = { "trigger-patterns": ["modules/**/*.tf"] };
          const settings = {
            ...flags,
            "global-remote-state": sharing === "global",
            "project-remote-state": sharing === "project",
            ...(usePrefixes ? prefixes : patterns),
          };
          const created = await expectSuccessResponse(
            await write("POST", collection, { name, ...settings }),
            201,
            "workspaces",
          );
          expect(created.attributes).toMatchObject(settings);
          expect(created.attributes["execution-mode"]).toBe(flags.operations ? "remote" : "local");
          expect(created.links?.["self-html"]).toBe(`/app/${seed.orgName}/workspaces/${name}`);
          const path = `/api/v2/workspaces/${created.id}`;
          const change = {
            "structured-run-output-enabled": !flags["structured-run-output-enabled"],
            ...(usePrefixes ? patterns : prefixes),
          };
          const expected = { ...settings, "trigger-prefixes": [], "trigger-patterns": [], ...change };
          const patch = await expectSuccessResponse(await write("PATCH", path, change), 200, "workspaces");
          expect(patch.attributes).toMatchObject(expected);
          const read = await expectSuccessResponse(await api("GET", `${collection}/${name}`), 200, "workspaces");
          expect(read.attributes).toMatchObject(expected);
          expect(read.attributes["updated-at"]).toBe(patch.attributes["updated-at"]);
          expect(Date.parse(String(read.attributes["updated-at"]))).toBeGreaterThanOrEqual(
            Date.parse(String(created.attributes["created-at"])),
          );
          const cleared = await expectSuccessResponse(
            await write("PATCH", path, { "trigger-prefixes": [] }),
            200,
            "workspaces",
          );
          expect(cleared.attributes).toMatchObject({ "trigger-prefixes": [], "trigger-patterns": [] });
        },
      ),
      { seed: 84112, numRuns: 12 },
    );
  });

  it("rejects invalid provider settings on create and update without saving partial changes", async () => {
    const path = `/api/v2/organizations/${seed.orgName}/workspaces`;
    const workspaceName = "valid-settings";
    await expectSuccessResponse(
      await api("POST", path, { data: { type: "workspaces", attributes: { name: workspaceName } } }),
      201,
      "workspaces",
    );
    for (const bad of [
      { "trigger-patterns": [""] },
      { "trigger-prefixes": ["valid", 42] },
      { "structured-run-output-enabled": "false" },
      { "auto-destroy-at": "tomorrow" },
      { "auto-destroy-at": "2100-02-29T00:00:00Z" },
      { "auto-destroy-at": "2100-01-01T00:00:00Z", "auto-destroy-activity-duration": "2d" },
      { "inherits-project-auto-destroy": true, "auto-destroy-at": "2100-01-01T00:00:00Z" },
    ]) {
      for (const method of ["POST", "PATCH"]) {
        const attributes = { ...bad, name: "invalid-settings" };
        const response = await api(method, method === "POST" ? path : `${path}/${workspaceName}`, {
          data: { type: "workspaces", attributes },
        });
        await expectErrorResponse(response, 422);
      }
    }
    await expectErrorResponse(await api("GET", `${path}/invalid-settings`), 404);
  });

  it("restores project settings when go-tfe sends explicit false overwrites alongside cached values", async () => {
    const path = `/api/v2/organizations/${seed.orgName}/workspaces`;
    const poolId = `apool-${seed.suffix}`;
    await db.insert(agentPools).values({
      id: poolId,
      orgId: seed.orgId,
      name: "Provider agents",
      organizationScoped: true,
      createdAt: Date.now(),
    });
    const inherit = { "execution-mode": false, "agent-pool": false };
    const local = { "execution-mode": "local", "agent-pool-id": "", "setting-overwrites": inherit };
    const created = await api("POST", path, { data: { attributes: { name: "provider-mode", ...local } } });
    expect(created.status).toBe(201);
    const workspace = (await created.json()).data;
    expect(workspace.attributes["execution-mode"]).toBe("remote");
    const byId = `/api/v2/workspaces/${workspace.id}`;
    const agent = { "execution-mode": "agent", "agent-pool-id": poolId };
    const updated = await api("PATCH", byId, { data: { attributes: agent } });
    expect(updated.status).toBe(200);
    expect((await updated.json()).data.relationships["agent-pool"].data).toEqual({ id: poolId, type: "agent-pools" });
    const list = await api("GET", `${path}?search[name]=provider-mode`);
    expect((await list.json()).data[0].relationships["agent-pool"].data).toEqual({ id: poolId, type: "agent-pools" });
    const reset = await api("PATCH", byId, {
      data: { attributes: { ...agent, "setting-overwrites": inherit } },
    });
    expect(reset.status).toBe(200);
    const read = (await (await api("GET", byId)).json()).data;
    expect(read.attributes).toMatchObject({ "execution-mode": "remote", "setting-overwrites": inherit });
    expect(read.relationships["agent-pool"].data).toBeNull();
  });

  it("reports only managed instances from the latest finalized, non-intermediate state", async () => {
    const collection = `/api/v2/organizations/${seed.orgName}/workspaces`;
    const created = await expectSuccessResponse(
      await api("POST", collection, { data: { type: "workspaces", attributes: { name: "state-count" } } }),
      201,
      "workspaces",
    );
    const path = `/api/v2/workspaces/${created.id}`;
    const counts = async () => {
      const byId = (await (await api("GET", path)).json()).data;
      const byName = (await (await api("GET", `${collection}/state-count`)).json()).data;
      const listed = (await (await api("GET", collection)).json()).data[0];
      return [byId, byName, listed].map((item) => item.attributes["resource-count"]);
    };
    const upload = async (serial: number, managed: number) => {
      const resource = (mode: string, instances: number) => ({
        mode,
        type: "test",
        name: "nodes",
        provider: 'provider["registry.example.test/example/test"]',
        instances: Array.from({ length: instances }, (_, index) => ({ attributes: { index } })),
      });
      const state = JSON.stringify({
        version: 4,
        lineage: seed.suffix,
        serial,
        resources: [resource("managed", managed), resource("data", 2)],
      });
      const attributes = { serial, state, md5: createHash("md5").update(state).digest("base64") };
      return expectSuccessResponse(
        await api("POST", `${path}/state-versions`, { data: { type: "state-versions", attributes } }),
        201,
        "state-versions",
      );
    };
    expect(created.attributes["resource-count"]).toBe(0);
    expect((await api("POST", `${path}/actions/lock`)).status).toBe(200);
    await upload(1, 3);
    expect(await counts()).toEqual([3, 3, 3]);
    const updated = await api("PATCH", path, { data: { attributes: { description: "Edited" } } });
    expect((await updated.json()).data.attributes["resource-count"]).toBe(3);
    const second = await upload(2, 1);
    await db.insert(stateVersions).values([
      { id: `sv-pending-${seed.suffix}`, workspaceId: created.id, serial: 4, status: "pending" },
      { id: `sv-intermediate-${seed.suffix}`, workspaceId: created.id, serial: 3, intermediate: true },
    ]);
    expect(await counts()).toEqual([1, 1, 1]);
    // A stale or unindexed summary cannot prove the workspace is empty.
    await db.update(stateVersions).set({ uploadSha256: "stale" }).where(eq(stateVersions.id, second.id));
    expect(await counts()).toEqual([null, null, null]);
  });

  it("keeps a single destroy schedule when switching between absolute, relative, and inherited settings", async () => {
    const project = await api("POST", `/api/v2/organizations/${seed.orgName}/projects`, {
      data: { attributes: { name: "Scheduled", "auto-destroy-activity-duration": "1d" } },
    });
    const projectId = (await project.json()).data.id;
    const at = "2100-01-01T00:00:00Z";
    const created = await api("POST", `/api/v2/organizations/${seed.orgName}/workspaces`, {
      data: {
        attributes: { name: "scheduled", "auto-destroy-at": at },
        relationships: { project: { data: { id: projectId, type: "projects" } } },
      },
    });
    expect(created.status).toBe(201);
    const path = `/api/v2/workspaces/${(await created.json()).data.id}`;
    const check = async (timestamp: string | null, duration: string | null, inherits: boolean) => {
      const resource = (await (await api("GET", path)).json()).data;
      expect(resource.attributes).toMatchObject({
        "auto-destroy-at": timestamp,
        "auto-destroy-activity-duration": duration,
        "inherits-project-auto-destroy": inherits,
      });
    };
    const edit = async (attributes: Record<string, unknown>) => {
      expect((await api("PATCH", path, { data: { attributes } })).status).toBe(200);
    };
    await check(at, null, false);
    await edit({ description: "preserve schedule" });
    await check(at, null, false);
    await edit({ "auto-destroy-activity-duration": "3d" });
    await check(null, "3d", false);
    await edit({ "auto-destroy-at": at, "auto-destroy-activity-duration": null });
    await check(at, null, false);
    await edit({ "inherits-project-auto-destroy": true });
    await check(null, "1d", true);
    await edit({ "auto-destroy-at": at });
    await check(at, null, false);
    expect(
      (
        await api("PATCH", `/api/v2/projects/${projectId}`, {
          data: { attributes: { "auto-destroy-activity-duration": null } },
        })
      ).status,
    ).toBe(200);
    await edit({ "auto-destroy-at": null });
    await check(null, null, true);
  });
});
