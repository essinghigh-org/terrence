import { expect, test } from "bun:test";
import { db } from "../../src/db";
import { runs, workspaces } from "../../src/db/schema";
import { cleanupSeed, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";

test("run detail compares execution time against at least three comparable runs, excluding approval waits", async () => {
  const seed = seedOrg("baseline");
  const workspaceId = `ws-${seed.suffix}`;
  await persistSeed(seed);
  try {
    await db.insert(workspaces).values({ id: workspaceId, name: "baseline", orgId: seed.orgId });
    const start = Date.UTC(2026, 0, 1);
    let sequence = 0;
    const record = async (seconds: number, overrides: Partial<typeof runs.$inferInsert> = {}) => {
      const createdAt = start + sequence++ * 86_400_000;
      const timestamp = (offset: number) => new Date(createdAt + offset * 1000).toISOString();
      const id = `run-${sequence}-${seed.suffix}`;
      await db.insert(runs).values({
        id,
        workspaceId,
        createdAt,
        status: "applied",
        statusTimestamps: {
          "planning-at": timestamp(0),
          "planned-at": timestamp(10),
          "applying-at": timestamp(3610),
          "applied-at": timestamp(3600 + seconds),
        },
        ...overrides,
      });
      return id;
    };
    const baseline = async (id: string) => {
      const response = await request(`/api/v2/runs/${id}`, { headers: jsonHeaders(seed.token) });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { data: { attributes: Record<string, unknown> } };
      return body.data.attributes["duration-baseline"];
    };
    await record(20, { isDestroy: true });
    await record(20, { softDeletedAt: start });
    await record(45);
    await record(75);
    // This third run cannot count itself. Neither destroy nor deleted runs qualify.
    expect(await baseline(await record(60))).toBeUndefined();
    expect(await baseline(await record(600))).toEqual({
      "duration-seconds": 600,
      "median-duration-seconds": 60,
      "is-slow": true,
    });
    // Even sample median is (60 + 75) / 2. Exactly twice the median is still normal.
    expect(await baseline(await record(135))).toEqual({
      "duration-seconds": 135,
      "median-duration-seconds": 68,
      "is-slow": false,
    });
    expect(
      await baseline(
        await record(60, {
          status: "pending",
          statusTimestamps: { "pending-at": new Date().toISOString() },
        }),
      ),
    ).toBeUndefined();
  } finally {
    await cleanupSeed(seed);
  }
});
