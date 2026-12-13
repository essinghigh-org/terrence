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
    it(`encrypts, rotates and clears a ${scope} secret while masking every response`, async () => {
      const key = "api_key";
      const created = await write(path, "POST", { key, value: initial, category: "terraform", sensitive: true });
      const { id } = created;
      const before = await ciphertext(await lookup(id), initial);
      const url = `${path}/${id}`;
      const updated = await write(url, "PATCH", { value: rotated });
      const after = await ciphertext(await lookup(id), rotated);
      expect(after).not.toBe(before);
      const metadata = await write(url, "PATCH", { sensitive: true, description: "changed" });
      expect(await ciphertext(await lookup(id), rotated)).toBe(after);
      const detail = await expectSuccessResponse(await request(url, { headers }), 200, "vars");
      const response = await request(path, { headers });
      expect(response.status).toBe(200);
      const items = expectCollection(await response.json(), "vars");
      const listed = items.find((item) => item.id === id);
      const cleared = await write(url, "PATCH", { sensitive: true, value: "" });
      const empty = await ciphertext(await lookup(id), "");
      for (const resource of [created, updated, metadata, cleared, detail, listed]) {
        expect(resource).toMatchObject({ id, attributes: { key, sensitive: true, value: null } });
        const serialized = JSON.stringify(resource);
        for (const secret of [initial, rotated, before, after, empty]) expect(serialized).not.toContain(secret);
      }
    });

    it(`encrypts the existing ${scope} value when sensitivity is enabled without a replacement`, async () => {
      const created = await write(path, "POST", {
        key: "flip_key",
        value: initial,
        category: "terraform",
        sensitive: false,
      });
      expect(await lookup(created.id)).toMatchObject({ value: initial, valueEncrypted: null, sensitive: false });
      const updated = await write(`${path}/${created.id}`, "PATCH", { sensitive: true });
      expect(updated.attributes).toMatchObject({ sensitive: true, value: null });
      await ciphertext(await lookup(created.id), initial);
    });
  }

  it("clears only the supplied secret in a bulk PATCH and rolls back a conflicting batch", async () => {
    const first = await write(set, "POST", { key: "first", value: initial, sensitive: true });
    const second = await write(set, "POST", { key: "second", value: rotated, sensitive: true });
    const retained = await ciphertext(await setRow(second.id), rotated);
    const patch = (attributes: Record<string, string>) => {
      const data = [
        { id: first.id, type: "vars", attributes: { value: "" } },
        { id: second.id, type: "vars", attributes },
      ];
      return request(set, { method: "PATCH", headers, body: JSON.stringify({ data }) });
    };

    expect((await patch({ key: "first" })).status).toBe(422);
    await ciphertext(await setRow(first.id), initial);

    const response = await patch({ description: "changed" });
    expect(response.status).toBe(200);
    const items = expectCollection(await response.json(), "vars");
    expect(items).toHaveLength(2);
    expect(items).toMatchObject([
      { id: first.id, attributes: { sensitive: true, value: null } },
      { id: second.id, attributes: { sensitive: true, value: null, description: "changed" } },
    ]);
    await ciphertext(await setRow(first.id), "");
    expect(await ciphertext(await setRow(second.id), rotated)).toBe(retained);
  });
});
