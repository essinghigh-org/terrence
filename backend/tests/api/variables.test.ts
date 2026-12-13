import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { workspaceVariables, workspaces } from "../../src/db/schema";
import { variableValueForRead } from "../../src/lib/variable-crypto";
import {
  cleanupSeed,
  expectCollection,
  expectErrorResponse,
  expectNoContent,
  expectSuccessResponse,
  jsonHeaders,
  type OrgSeed,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("workspace variables", () => {
  let seed: OrgSeed;
  let collection: string;
  beforeEach(async () => {
    seed = seedOrg("vars");
    await persistSeed(seed);
    const id = `ws-${seed.suffix}`;
    await db.insert(workspaces).values({ id, orgId: seed.orgId, name: "variables" });
    collection = `/api/v2/workspaces/${id}/vars`;
  });
  afterEach(() => cleanupSeed(seed));

  const send = (path: string, method = "GET", attributes?: Record<string, unknown>) =>
    request(path, {
      method,
      headers: jsonHeaders(seed.token),
      body: attributes === undefined ? null : JSON.stringify({ data: { type: "vars", attributes } }),
    });
  const create = async (attributes: Record<string, unknown>) =>
    expectSuccessResponse(await send(collection, "POST", attributes), 201, "vars");
  const list = async () => {
    const response = await send(collection);
    expect(response.status).toBe(200);
    return expectCollection(await response.json(), "vars");
  };

  it("lists the created environment variable and removes it by ID", async () => {
    const attributes = { key: "AWS_REGION", value: "us-east-1", category: "env", sensitive: false };
    const created = await create(attributes);
    expect(created.attributes).toMatchObject(attributes);
    expect(await list()).toEqual([created]);
    const path = `${collection}/${created.id}`;
    await expectNoContent(await send(path, "DELETE"));
    await expectErrorResponse(await send(path), 404);
    expect(await list()).toEqual([]);
  });

  it("persists HCL, description and value changes without replacing the key or category", async () => {
    const initial = { key: "REGION", value: "us-east-1", category: "terraform", sensitive: false };
    const created = await create(initial);
    const path = `${collection}/${created.id}`;
    const changes = { hcl: true, description: "Primary region", value: "us-west-2" };
    const updated = await expectSuccessResponse(await send(path, "PATCH", changes), 200, "vars");
    expect(updated).toMatchObject({ id: created.id, attributes: { ...initial, ...changes } });
    expect(await expectSuccessResponse(await send(path), 200, "vars")).toEqual(updated);
  });

  it("keeps secrets masked until a downgrade provides a replacement value", async () => {
    const created = await create({ key: "SECRET_KEY", value: "private-value", category: "terraform", sensitive: true });
    const path = `${collection}/${created.id}`;
    const patch = async (attributes: Record<string, unknown>) =>
      expectSuccessResponse(await send(path, "PATCH", attributes), 200, "vars");
    expect(created.attributes).toMatchObject({ sensitive: true, value: null });
    const guarded = await patch({ sensitive: false });
    expect(guarded.attributes).toMatchObject({ sensitive: true, value: null });
    expect(await list()).toEqual([guarded]);
    const stored = await db.query.workspaceVariables.findFirst({ where: eq(workspaceVariables.id, created.id) });
    if (!stored) throw new Error("Missing variable after a sensitivity change");
    expect(await variableValueForRead(stored)).toBe("private-value");
    const replacement = await patch({ sensitive: false, value: "public-value" });
    expect(replacement.attributes).toMatchObject({ sensitive: false, value: "public-value" });
    expect(await list()).toEqual([replacement]);
  });
});
