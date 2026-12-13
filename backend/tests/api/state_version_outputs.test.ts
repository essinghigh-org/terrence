import { describe, expect, test, beforeAll } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { app } from "../../src/app";
import { eq, inArray } from "drizzle-orm";
import * as fc from "fast-check";
import { storageDir } from "../../src/db/driver";
import { captureRecoveryStatePayload, recoveryMarkerPathFor } from "../../src/lib/recovery-files";
import { rm } from "node:fs/promises";
import { decryptStatePayload, encryptStateFields } from "../../src/lib/validation";
import { db } from "../../src/db";
import {
  users,
  apiTokens,
  organizations,
  organizationMemberships,
  workspaces,
  stateVersions,
  runs,
} from "../../src/db/schema";

describe("State Version Outputs & Temporal Upload API", () => {
  let token: string;
  let workspaceId: string;

  beforeAll(async () => {
    const userId = `usr-${crypto.randomUUID()}`;
    const tokenVal = `test-token-${crypto.randomUUID()}`;
    const orgName = `org-${crypto.randomUUID()}`;
    workspaceId = `ws-${crypto.randomUUID()}`;
    const orgId = `org-${crypto.randomUUID()}`;

    await db.insert(users).values({
      id: userId,
      username: `user_${Date.now()}`,
      passwordHash: "hash",
    });

    await db.insert(apiTokens).values({
      id: `tok-${crypto.randomUUID()}`,
      token: hashAuthenticationToken(tokenVal),
      userId,
      createdAt: Date.now(),
    });

    await db.insert(organizations).values({
      id: orgId,
      name: orgName,
    });

    await db.insert(organizationMemberships).values({
      id: `om-${crypto.randomUUID()}`,
      userId,
      orgId,
      role: "owner",
      status: "active",
    });

    await db.insert(workspaces).values({
      id: workspaceId,
      name: "test-workspace-outputs",
      orgId,
      createdAt: Date.now(),
    });

    token = tokenVal;
    const lock = await app.handle(
      new Request(`http://localhost/api/v2/workspaces/${workspaceId}/actions/lock`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    expect(lock.status).toBe(200);
  });

  test("POST /workspaces/:id/state-versions returns temporal upload URLs when state omitted", async () => {
    const res = await app.handle(
      new Request(`http://localhost/api/v2/workspaces/${workspaceId}/state-versions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/vnd.api+json",
        },
        body: JSON.stringify({
          data: {
            type: "state-versions",
            attributes: {
              serial: 1,
            },
          },
        }),
      }),
    );

    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.data.attributes.status).toBe("pending");
    expect(json.data.attributes["hosted-state-upload-url"]).toBeDefined();
  });

  // Regression: 2dc8f8c
  test("rollback reseals state exactly once and preserves outputs across serial changes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ unit: "binary" }),
        fc.boolean(),
        fc.integer({ min: 2, max: 100000 }),
        fc.boolean(),
        async (value, sensitive, serial, legacy) => {
          const source = {
            version: 4,
            serial,
            lineage: "abc",
            resources: [],
            outputs: { api_url: { type: "string", value, sensitive } },
          };
          const raw = JSON.stringify(source);
          const svId = `sv-${crypto.randomUUID()}`;
          const ids = [svId];
          await db.insert(stateVersions).values({
            id: svId,
            workspaceId,
            serial,
            status: "finalized",
            ...(legacy
              ? { statePayload: raw, jsonState: raw }
              : await encryptStateFields(raw, raw, JSON.stringify(source.outputs))),
          });
          try {
            const response = await app.handle(
              new Request(`http://localhost/api/v2/state-versions/${svId}/actions/rollback`, {
                method: "POST",
                headers: { Authorization: `Bearer ${token}` },
              }),
            );
            expect(response.status).toBe(201);
            const { data } = await response.json();
            ids.push(data.id);
            expect(data.attributes).toMatchObject({ serial: serial + 1, status: "finalized" });
            const row = await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, data.id) });
            if (row === undefined) throw new Error("Missing rollback version");
            const open = (sealed: string | null): unknown => {
              if (sealed === null) throw new Error("Missing rollback field");
              expect(sealed).toStartWith("enc:v1:");
              return JSON.parse(decryptStatePayload(sealed));
            };
            expect(open(row.statePayload)).toEqual({ ...source, serial: serial + 1 });
            expect(open(row.jsonState)).toEqual({ ...source, serial: serial + 1 });
            expect(open(row.jsonStateOutputs)).toEqual(source.outputs);
          } finally {
            await db.delete(stateVersions).where(inArray(stateVersions.id, ids));
          }
        },
      ),
      {
        seed: 286,
        numRuns: 8,
        examples: [
          ["https://example.com", false, 2, true],
          ["secret", true, 5, false],
        ],
      },
    );
  });

  // Regression: 08d257f 41a6e86
  test("run visibility tracks the recovery marker across repeated state captures", async () => {
    const id = `run-${crypto.randomUUID()}`;
    await db.insert(runs).values({ id, workspaceId, status: "errored", createdAt: Date.now() });
    const visible = async (): Promise<boolean> => {
      const response = await app.handle(
        new Request(`http://localhost/api/v2/runs/${id}`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      expect(response.status).toBe(200);
      return (await response.json()).data.attributes["has-recovery-state"];
    };
    try {
      await fc.assert(
        fc.asyncProperty(fc.nat(), async (serial) => {
          const raw = JSON.stringify({ version: 4, serial, lineage: "signals", resources: [], outputs: {} });
          await captureRecoveryStatePayload(storageDir, id, raw);
          expect(await visible()).toBe(true);
          await rm(recoveryMarkerPathFor(storageDir, id));
          expect(await visible()).toBe(false);
        }),
        { seed: 580, numRuns: 5 },
      );
    } finally {
      await db.delete(runs).where(eq(runs.id, id));
    }
  });
});
