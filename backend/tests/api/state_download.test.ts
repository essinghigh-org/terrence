import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { gunzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { auditLogs, stateVersions, workspaces } from "../../src/db/schema";
import { insertStateVersionWithSerialRetry } from "../../src/lib/state-serial";
import { encryptStateFields, encryptStatePayload, readStateDocument } from "../../src/lib/validation";
import { cleanupSeed, jsonHeaders, persistSeed, request as fetchRoute, seedOrg } from "./compat_contract_helpers";

describe("encrypted state downloads", () => {
  const seed = seedOrg("download");
  const { suffix, userId, orgId } = seed;
  const workspaceId = `workspace-${suffix}`;
  const otherWorkspaceId = `other-${suffix}`;
  const headers = jsonHeaders(seed.token);
  const request = (path: string) => fetchRoute(path, { headers });

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values([
      { id: workspaceId, name: "first", orgId },
      { id: otherWorkspaceId, name: "second", orgId },
    ]);
  });

  afterAll(async () => {
    await db.delete(workspaces).where(eq(workspaces.orgId, orgId));
    await cleanupSeed(seed);
  });

  it("reuses only authenticated JSON validation for the same workspace and version, auditing each download", async () => {
    const raw = `{ "version":4, "serial":1, "resources":[], "wide":9007199254740993, "label":"${"🌍".repeat(4096)}" }\n`;
    const fields = await encryptStateFields(raw, raw, null);
    const ids = [`verified-${suffix}`, `separate-${suffix}`] as const;
    const path = `/api/v2/state-versions/${ids[0]}`;
    await db
      .insert(stateVersions)
      .values(ids.map((id, index) => ({ id, workspaceId: otherWorkspaceId, serial: index + 1, ...fields })));
    const parse = spyOn(JSON, "parse");
    const fullParses = (): number => parse.mock.calls.filter(([text]) => text === raw).length;
    try {
      const detail = await request(path);
      const { attributes } = (await detail.json()).data;
      expect(attributes.state).toBe(raw);
      expect(detail.headers.get("etag")).toBeTruthy();
      expect(fullParses()).toBe(1);
      for (const endpoint of ["download", "json-download", "download"]) {
        const response = await request(`${path}/${endpoint}`);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(raw);
      }
      const signed = await fetchRoute(attributes["hosted-state-download-url"], {
        headers: { "Accept-Encoding": "gzip" },
      });
      expect(signed.status).toBe(200);
      expect(signed.headers.get("content-encoding")).toBe("gzip");
      expect(signed.headers.get("cache-control")).toBe("no-store");
      expect(gunzipSync(await signed.arrayBuffer()).toString("utf8")).toBe(raw);
      expect(fullParses()).toBe(1);
      expect((await fetchRoute(`${path}/download`)).status).toBe(404);
      const reads = await db.query.auditLogs.findMany({ where: eq(auditLogs.resourceId, ids[0]) });
      expect(reads.filter((read) => read.action === "read" && read.userId === userId)).toHaveLength(3);
      expect(reads.filter((read) => read.action === "read" && read.userId === null)).toHaveLength(1);

      // Even identical sealed bytes need their own validation at a new scope.
      expect(await (await request(`/api/v2/state-versions/${ids[1]}/download`)).text()).toBe(raw);
      expect(fullParses()).toBe(2);
      await db.update(stateVersions).set({ workspaceId }).where(eq(stateVersions.id, ids[0]));
      expect(await (await request(`${path}/download`)).text()).toBe(raw);
      expect(fullParses()).toBe(3);
      const unchanged = await fetchRoute(path, { headers: { ...headers, "If-None-Match": "*" } });
      expect(unchanged.status).toBe(304);
      expect(await unchanged.text()).toBe("");
      await db.update(stateVersions).set({ status: "discarded" }).where(eq(stateVersions.id, ids[0]));
      expect((await request(`${path}/download`)).status).toBe(404);
      expect((await fetchRoute(attributes["hosted-state-download-url"])).status).toBe(404);
    } finally {
      parse.mockRestore();
      for (const id of ids) await db.delete(stateVersions).where(eq(stateVersions.id, id));
    }
  });

  it("revalidates an older download after 512 other versions have been read", async () => {
    const id = `old-${suffix}`;
    const raw = JSON.stringify({ version: 4, padding: "x".repeat(4096) });
    const sealed = (await encryptStatePayload(raw))!;
    const path = `/api/v2/state-versions/${id}/download`;
    await db.insert(stateVersions).values({ id, workspaceId, serial: 1, statePayload: sealed });
    try {
      expect(await (await request(path)).text()).toBe(raw);
      // Exercise the same validation path as detail reads without requiring
      // hundreds of HTTP requests in the rate limiter's one-second window.
      for (let i = 0; i < 512; i++) readStateDocument(sealed, { workspaceId, id: `${id}-${i}` });
      const parse = spyOn(JSON, "parse");
      try {
        expect(await (await request(path)).text()).toBe(raw);
        expect(parse.mock.calls.filter(([text]) => text === raw)).toHaveLength(1);
      } finally {
        parse.mockRestore();
      }
    } finally {
      await db.delete(stateVersions).where(eq(stateVersions.id, id));
    }
  });

  it("checks replacement ciphertext and legacy encodings on every download", async () => {
    const id = `replacement-${suffix}`;
    const path = `/api/v2/state-versions/${id}`;
    const state = { version: 4, serial: 1, lineage: suffix, resources: [] };
    const raw = JSON.stringify({ ...state, padding: "x".repeat(8192) });
    const fields = await encryptStateFields(raw, raw, null);
    await insertStateVersionWithSerialRetry({ id, workspaceId: otherWorkspaceId, ...fields });
    const replace = async (stored: string): Promise<void> => {
      await db.update(stateVersions).set({ statePayload: stored, jsonState: stored }).where(eq(stateVersions.id, id));
    };
    try {
      expect(await (await request(`${path}/download`)).text()).toBe(raw);
      // Keep the original IV and tag while changing a ciphertext byte.
      const sealed = fields.statePayload!;
      const index = sealed.lastIndexOf(":") + 1;
      await replace(sealed.slice(0, index) + (sealed[index] === "A" ? "B" : "A") + sealed.slice(index + 1));
      expect((await request(`${path}/download`)).status).toBe(500);
      const base64 = Buffer.from(raw).toString("base64");
      for (const legacy of [raw, base64, (await encryptStatePayload(base64))!]) {
        await replace(legacy);
        for (const endpoint of ["download", "json-download"]) {
          expect(await (await request(`${path}/${endpoint}`)).text()).toBe(raw);
        }
      }
      const opaque = JSON.stringify({ ...state, encrypted_data: "y".repeat(8192) });
      await replace((await encryptStatePayload(opaque))!);
      expect(await (await request(`${path}/download`)).text()).toBe(opaque);
      expect((await request(`${path}/json-download`)).status).toBe(422);
      await db.update(stateVersions).set({ jsonState: fields.jsonState }).where(eq(stateVersions.id, id));
      expect((await request(`${path}/json-download`)).status).toBe(422);
      for (const jsonState of [null, ""]) {
        await db
          .update(stateVersions)
          .set({ statePayload: fields.statePayload, jsonState })
          .where(eq(stateVersions.id, id));
        expect((await request(`${path}/json-download`)).status).toBe(404);
      }
      await db
        .update(stateVersions)
        .set({ statePayload: null, jsonState: fields.jsonState })
        .where(eq(stateVersions.id, id));
      expect((await request(`${path}/download`)).status).toBe(404);
      expect(await (await request(`${path}/json-download`)).text()).toBe(raw);
    } finally {
      await db.delete(stateVersions).where(eq(stateVersions.id, id));
    }
  });
});
