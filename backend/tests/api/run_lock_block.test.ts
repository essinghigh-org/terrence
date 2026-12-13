import { describe, expect, it } from "bun:test";
import { db } from "../../src/db";
import { runs, workspaces } from "../../src/db/schema";
import { applyDueScheduledRuns, pollWorkerQueue } from "../../src/worker";
import {
  cleanupSeed,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("a workspace locked after queueing a run", () => {
  for (const [phase, status, poll] of [
    ["plan", "pending", pollWorkerQueue],
    ["apply", "confirmed", applyDueScheduledRuns],
  ] as const) {
    it(`shows the lock reason once in the ${phase} log and leaves the run ${status}`, async () => {
      const seed = seedOrg("lock-block");
      const workspaceId = `ws-${seed.suffix}`;
      const runId = `run-${seed.suffix}`;
      const path = `/api/v2/runs/${runId}`;
      const headers = jsonHeaders(seed.token);
      const now = Date.now();
      try {
        await persistSeed(seed);
        await db.insert(workspaces).values({ id: workspaceId, name: "network", orgId: seed.orgId });
        await db.insert(runs).values({
          id: runId,
          workspaceId,
          status,
          createdAt: now - 60_000,
          scheduledAt: phase === "apply" ? now - 1000 : null,
          logToken: crypto.randomUUID(),
        });
        const lock = await request(`/api/v2/workspaces/${workspaceId}/actions/lock`, {
          method: "POST",
          headers,
          body: JSON.stringify({ data: { attributes: { reason: "deploy freeze" } } }),
        });
        expect((await expectSuccessResponse(lock, 200, "workspaces")).attributes).toMatchObject({
          locked: true,
          "locked-reason": "deploy freeze",
        });

        // The queue cursor wraps at the end of a pass. Poll through a second
        // complete pass so a missing throttle actually produces duplicate logs.
        for (let attempt = 0; attempt < 4; attempt++) expect(await poll()).not.toContain(runId);
        const run = await expectSuccessResponse(await request(path, { headers }), 200, "runs");
        expect(run.attributes["status"]).toBe(status);
        const log = await request(`${path}/logs`, { headers });
        expect(log.status).toBe(200);
        const { data } = await log.json();
        expect(data).toHaveLength(1);
        expect(data[0].attributes.phase).toBe(phase);
        expect(data[0].attributes["output-text"]).toContain("workspace is locked");
        expect(data[0].attributes["output-text"]).toContain("deploy freeze");
      } finally {
        await cleanupSeed(seed);
      }
    });
  }
});
