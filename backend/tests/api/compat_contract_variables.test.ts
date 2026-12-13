import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import * as fc from "fast-check";
import { db } from "../../src/db";
import { workspaceVariables, workspaces } from "../../src/db/schema";
import { variableValueForRead } from "../../src/lib/variable-crypto";
import {
  cleanupSeed,
  expectCollection,
  expectErrorResponse,
  expectNoContent,
  expectPaginationMeta,
  expectSelfLink,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("remote-workflow variables contract", () => {
  const seed = seedOrg("var");
  const headers = jsonHeaders(seed.token);
  const workspaceId = `workspace-${seed.suffix}`;

  const collection = `/api/v2/workspaces/${workspaceId}/vars`;
  const save = (attributes: object, id?: string) =>
    request(id ? `${collection}/${id}` : collection, {
      method: id ? "PATCH" : "POST",
      headers,
      body: JSON.stringify({ data: { type: "vars", attributes } }),
    });
  const list = async () => {
    const response = await request(`${collection}?page[number]=1&page[size]=10`, { headers });
    expect(response.status).toBe(200);
    const body = await response.json();
    const items = expectCollection(body, "vars");
    expectPaginationMeta(body);
    expect(body.meta.pagination).toMatchObject({ "current-page": 1, "page-size": 10, "total-count": items.length });
    return items;
  };

  beforeEach(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: `vars-${seed.suffix}`, orgId: seed.orgId });
  });

  afterEach(async () => {
    await cleanupSeed(seed);
  });

  it("creates, lists, updates and deletes a Terraform variable", async () => {
    const created = await expectSuccessResponse(
      await save({ key: "region", value: "us-east-1", category: "terraform" }),
      201,
      "vars",
    );
    const path = `${collection}/${created.id}`;
    expect(created.attributes).toMatchObject({
      key: "region",
      value: "us-east-1",
      category: "terraform",
      sensitive: false,
      hcl: false,
    });
    expect(created.relationships?.["workspace"]).toMatchObject({ data: { id: workspaceId, type: "workspaces" } });
    expectSelfLink(created, path);
    expect(await list()).toMatchObject([{ id: created.id, attributes: { key: "region", value: "us-east-1" } }]);
    const updated = await expectSuccessResponse(
      await save({ value: "eu-west-1", description: "region override" }, created.id),
      200,
      "vars",
    );
    const shown = await expectSuccessResponse(await request(path, { headers }), 200, "vars");
    for (const item of [updated, shown]) {
      expect(item).toMatchObject({
        id: created.id,
        attributes: { key: "region", category: "terraform", value: "eu-west-1", description: "region override" },
      });
    }
    await expectNoContent(await request(path, { method: "DELETE", headers }));
    await expectErrorResponse(await request(path, { headers }), 404);
    expect(await list()).toEqual([]);
  });

  // Regression: 263ecfb bb067fc
  it("rejects duplicate variables with 422 and preserves the original secret, even for envelope-like inputs", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.nat(),
        fc.constantFrom("env", "terraform"),
        fc.string({ unit: "binary", maxLength: 32 }),
        async (index, category, input) => {
          const key = `DUP_${index}`;
          const original = `enc:v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:${Buffer.from(input).toString("base64")}`;

          const create = (value: string) => save({ key, category, value, sensitive: true });
          const created = await expectSuccessResponse(await create(original), 201, "vars");
          try {
            expect(created.attributes["value"]).toBeNull();
            const response = await create("replacement");
            expect(response.status).toBe(422);
            expect((await response.json()).errors[0]).toMatchObject({
              status: "422",
              detail: "Variable key already exists in this workspace",
            });
            const stored = await db.query.workspaceVariables.findFirst({
              where: eq(workspaceVariables.id, created.id),
            });
            if (stored === undefined) throw new Error("original variable disappeared");
            expect(stored.value).toBe("");
            expect(stored.valueEncrypted).not.toBe(original);
            expect(await variableValueForRead(stored)).toBe(original);
          } finally {
            await db.delete(workspaceVariables).where(eq(workspaceVariables.id, created.id));
          }
        },
      ),
      { seed: 594, numRuns: 8 },
    );
  });

  it("redacts a sensitive environment variable in creation, detail and list responses", async () => {
    const secret = "super-secret";
    const created = await expectSuccessResponse(
      await save({ key: "TOKEN", value: secret, category: "env", sensitive: true }),
      201,
      "vars",
    );
    const shown = await expectSuccessResponse(await request(`${collection}/${created.id}`, { headers }), 200, "vars");
    const listed = await list();
    expect(listed).toHaveLength(1);
    for (const item of [created, shown, ...listed]) {
      expect(item).toMatchObject({
        id: created.id,
        attributes: { key: "TOKEN", category: "env", sensitive: true, value: null },
      });
      expect(JSON.stringify(item)).not.toContain(secret);
    }
  });

  it("rejects a missing variable key with 422 without writing a row", async () => {
    const response = await save({ value: "missing-key" });
    expect(response.status).toBe(422);
    expect((await response.json()).errors[0]).toMatchObject({ status: "422", detail: "Invalid variable attributes" });
    expect(await list()).toEqual([]);
  });
});
