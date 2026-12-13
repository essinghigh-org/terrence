import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { variableSetVariables, variableSets, workspaceVariables, workspaces } from "../../src/db/schema";
import { decryptSecret, isEncryptedSecret } from "../../src/lib/secrets";
import {
  cleanupSeed,
  expectCollection,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("sensitive variable encryption at rest", () => {
  const seed = seedOrg("varenc");
  const workspaceId = `ws-${seed.suffix}`;
  const setId = `varset-${seed.suffix}`;
  const workspace = `/api/v2/workspaces/${workspaceId}/vars`;
  const set = `/api/v2/varsets/${setId}/relationships/vars`;
  const headers = jsonHeaders(seed.token);
  const initial = "original-secret-value";
  const rotated = "rotated-secret-value";

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, orgId: seed.orgId, name: "private" });
    await db.insert(variableSets).values({ id: setId, orgId: seed.orgId, name: "private" });
  });
  afterAll(() => cleanupSeed(seed));

  const write = async (path: string, method: "POST" | "PATCH", attributes: Record<string, unknown>) => {
    const body = JSON.stringify({ data: { type: "vars", attributes } });
    return expectSuccessResponse(await request(path, { method, headers, body }), method === "POST" ? 201 : 200, "vars");
  };
  const workspaceRow = (id: string) => db.query.workspaceVariables.findFirst({ where: eq(workspaceVariables.id, id) });
  const setRow = (id: string) => db.query.variableSetVariables.findFirst({ where: eq(variableSetVariables.id, id) });
  async function ciphertext(row: { valueEncrypted: string | null } | undefined, expected: string) {
    if (!row?.valueEncrypted) throw new Error("Missing encrypted variable value");
    expect(row).toMatchObject({ sensitive: true, value: "" });
    expect(isEncryptedSecret(row.valueEncrypted)).toBe(true);
    expect(await decryptSecret(row.valueEncrypted)).toBe(expected);
    return row.valueEncrypted;
  }

  for (const [scope, path, lookup] of [
    ["workspace", workspace, workspaceRow],
    ["variable set", set, setRow],
  ] as const) {
    it(`encrypts and rotates a ${scope} secret while masking create, update, detail and list responses`, async () => {
      const key = "api_key";
      const created = await write(path, "POST", { key, value: initial, category: "terraform", sensitive: true });
      const { id } = created;
      const before = await ciphertext(await lookup(id), initial);
      const url = `${path}/${id}`;
      const updated = await write(url, "PATCH", { value: rotated });
      const after = await ciphertext(await lookup(id), rotated);
      expect(after).not.toBe(before);
      const detail = await expectSuccessResponse(await request(url, { headers }), 200, "vars");
      const response = await request(path, { headers });
      expect(response.status).toBe(200);
      const items = expectCollection(await response.json(), "vars");
      const listed = items.find((item) => item.id === id);
      for (const resource of [created, updated, detail, listed]) {
        expect(resource).toMatchObject({ id, attributes: { key, sensitive: true, value: null } });
        const serialized = JSON.stringify(resource);
        for (const secret of [initial, rotated, before, after]) expect(serialized).not.toContain(secret);
      }
    });
  }

  it("encrypts the existing workspace value when sensitivity is enabled without a replacement", async () => {
    const created = await write(workspace, "POST", {
      key: "flip_key",
      value: initial,
      category: "terraform",
      sensitive: false,
    });
    expect(await workspaceRow(created.id)).toMatchObject({ value: initial, valueEncrypted: null, sensitive: false });
    const updated = await write(`${workspace}/${created.id}`, "PATCH", { sensitive: true });
    expect(updated.attributes).toMatchObject({ sensitive: true, value: null });
    await ciphertext(await workspaceRow(created.id), initial);
  });
});
