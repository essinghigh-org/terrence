import { expect, test } from "bun:test";
import { db } from "../../src/db";
import { runs, workspaces } from "../../src/db/schema";
import { cleanupSeed, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";

// Regression: e272f44
test("current_run links the newest run on each workspace alias and includes it in the list only on request", async () => {
  const seed = seedOrg("current-run");
  const workspaceId = `ws-${seed.suffix}`;
  const runId = `run-${seed.suffix}`;
  const collection = `/api/v2/organizations/${seed.orgName}/workspaces`;
  const read = async (path: string) => {
    const response = await request(path, { headers: jsonHeaders(seed.token) });
    expect(response.status).toBe(200);
    return response.json();
  };

  try {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: "network", orgId: seed.orgId });
    const now = Date.now();
    await db.insert(runs).values([
      { id: `previous-${runId}`, workspaceId, status: "applied", createdAt: now - 1000 },
      {
        id: runId,
        workspaceId,
        status: "planning",
        message: "Deploy network",
        isDestroy: false,
        autoApply: true,
        createdAt: now,
      },
    ]);

    const link = { data: { id: runId, type: "runs" } };
    for (const path of [`/api/v2/workspaces/${workspaceId}`, `${collection}/network`]) {
      expect((await read(path)).data.relationships["current-run"]).toBeUndefined();
      expect((await read(`${path}?include=current_runs`)).data.relationships["current-run"]).toBeUndefined();
      for (const include of ["current_run", "project, current_run", "current_run,project"]) {
        const body = await read(`${path}?include=${encodeURIComponent(include)}`);
        expect(body.data.relationships["current-run"]).toEqual(link);
      }
    }

    const plain = await read(collection);
    expect(plain.data[0].relationships["current-run"]).toBeUndefined();
    expect(plain.included).toBeUndefined();
    const page = await read(`${collection}?include=current_run`);
    expect(page.data[0].relationships["current-run"]).toEqual(link);
    expect(page.included).toMatchObject([
      {
        id: runId,
        type: "runs",
        attributes: { status: "planning", message: "Deploy network", "is-destroy": false, "auto-apply": true },
      },
    ]);
  } finally {
    await cleanupSeed(seed);
  }
});
