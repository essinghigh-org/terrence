import { expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { db } from "../../src/db";
import { stateVersions, workspaces } from "../../src/db/schema";
import { cleanupSeed, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";

test("migrating an existing state preserves its serial and requires consecutive uploads (#569)", async () => {
  const seed = seedOrg("import");
  const workspaceId = `ws-${seed.suffix}`;
  const path = `/api/v2/workspaces/${workspaceId}`;
  const headers = jsonHeaders(seed.token);
  const upload = (serial: number) =>
    request(`${path}/state-versions/upload`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: 4, serial, lineage: seed.suffix, outputs: {}, resources: [] }),
    });

  await persistSeed(seed);
  try {
    await db.insert(workspaces).values({ id: workspaceId, name: "migration", orgId: seed.orgId });
    expect((await request(`${path}/actions/lock`, { method: "POST", headers })).status).toBe(200);
    const invalid = await upload(0);
    expect(invalid.status).toBe(422);
    expect((await invalid.json()).errors[0].detail).toContain("positive integer");
    expect((await upload(45)).status).toBe(201);
    for (const serial of [45, 47]) {
      const rejected = await upload(serial);
      expect(rejected.status).toBe(422);
      expect((await rejected.json()).errors[0].detail).toContain("next workspace state serial");
    }
    expect((await upload(46)).status).toBe(201);
    expect((await request(`${path}/actions/unlock`, { method: "POST", headers })).status).toBe(200);
    const current = await request(`${path}/current-state-version`, { headers });
    expect(current.status).toBe(200);
    expect((await current.json()).data.attributes.serial).toBe(46);
    const history = await db.query.stateVersions.findMany({
      where: eq(stateVersions.workspaceId, workspaceId),
      orderBy: [asc(stateVersions.serial)],
      columns: { serial: true },
    });
    expect(history).toEqual([{ serial: 45 }, { serial: 46 }]);
  } finally {
    await cleanupSeed(seed);
  }
});
