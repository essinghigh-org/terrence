import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { db } from "../../src/db";
import { configurationVersions } from "../../src/db/schema";
import {
  cleanupSeed,
  expectCollection,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

test("the lock owner can publish linked and standalone states without changing the run's input", async () => {
  const seed = seedOrg("state-run");
  await persistSeed(seed);
  const headers = jsonHeaders(seed.token);
  const post = (path: string, data: unknown) =>
    request(path, { method: "POST", headers, body: JSON.stringify({ data }) });

  try {
    const workspace = await expectSuccessResponse(
      await post(`/api/v2/organizations/${seed.orgName}/workspaces`, {
        type: "workspaces",
        attributes: { name: "state-test-ws" },
      }),
      201,
      "workspaces",
    );
    const path = `/api/v2/workspaces/${workspace.id}`;
    await db.insert(configurationVersions).values({
      id: `cv-${seed.suffix}`,
      workspaceId: workspace.id,
      status: "uploaded",
      archivePath: "test-only/cv-staterel.tar.gz",
    });
    const run = await expectSuccessResponse(
      await post("/api/v2/runs", {
        type: "runs",
        attributes: { message: "Test run" },
        relationships: { workspace: { data: { id: workspace.id, type: "workspaces" } } },
      }),
      201,
      "runs",
    );
    expect((await request(`${path}/actions/lock`, { method: "POST", headers })).status).toBe(200);
    const linked = { run: { data: { id: run.id, type: "runs" } } };
    const ids: string[] = [];
    for (const serial of [1, 2, 3]) {
      const raw = JSON.stringify({ version: 4, serial, lineage: seed.suffix, resources: [] });
      const response = await post(`${path}/state-versions`, {
        type: "state-versions",
        attributes: {
          serial,
          state: Buffer.from(raw).toString("base64"),
          md5: createHash("md5").update(raw).digest("base64"),
        },
        ...(serial === 3 ? {} : { relationships: linked }),
      });
      const state = await expectSuccessResponse(response, 201, "state-versions");
      expect(state.attributes["serial"]).toBe(serial);
      expect(state.relationships).toMatchObject(serial === 3 ? { run: { data: null } } : linked);
      ids.push(state.id);
    }
    expect((await request(`${path}/actions/unlock`, { method: "POST", headers })).status).toBe(200);

    const input = await request(`/api/v2/runs/${run.id}/input-state-version`, { headers });
    expect(input.status).toBe(200);
    expect((await input.json()).data).toBeNull();

    const history = await request(`${path}/state-versions`, { headers });
    expect(history.status).toBe(200);
    const versions = expectCollection(await history.json(), "state-versions");
    expect(versions.map((version) => version.id)).toEqual(ids.reverse());
    expect(versions[0]?.relationships).toMatchObject({ run: { data: null } });
    for (const version of versions.slice(1)) {
      expect(version.relationships).toMatchObject(linked);
      expect(version.attributes).toMatchObject({ "run-status": "pending", "run-message": "Test run" });
    }
  } finally {
    await cleanupSeed(seed);
  }
});
