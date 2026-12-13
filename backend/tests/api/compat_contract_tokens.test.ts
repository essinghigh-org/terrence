import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  cleanupSeed,
  expectCollection,
  expectErrorResponse,
  expectNoContent,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("remote-workflow authentication tokens contract", () => {
  const seed = seedOrg("tok");
  const headers = jsonHeaders(seed.token);
  const account = (secret: string) => request("/api/v2/account/details", { headers: jsonHeaders(secret) });
  const type = "authentication-tokens";

  beforeAll(() => persistSeed(seed));
  afterAll(() => cleanupSeed(seed));

  for (const kind of ["user", "organization"] as const) {
    it(`reveals the ${kind} token once and stops authenticating it on revocation`, async () => {
      const path =
        kind === "user"
          ? `/api/v2/users/${seed.userId}/authentication-tokens`
          : `/api/v2/organizations/${seed.orgName}/authentication-token`;
      const attributes = kind === "user" ? { description: "CI deployment" } : undefined;
      const created = await expectSuccessResponse(
        await request(path, { method: "POST", headers, body: JSON.stringify({ data: { type, attributes } }) }),
        201,
        type,
      );
      const secret = created.attributes["token"];
      if (typeof secret !== "string" || !secret) throw new Error("No usable credential in the creation response");
      const identity = await expectSuccessResponse(await account(secret), 200, "users");
      if (kind === "user") {
        expect(identity.id).toBe(seed.userId);
        expect(created.attributes).toMatchObject({ description: "CI deployment", "created-at": expect.any(String) });
        expect(created.relationships?.["created-by"]).toMatchObject({ data: { id: seed.userId, type: "users" } });
        const list = await request(path, { headers });
        expect(list.status).toBe(200);
        const items = expectCollection(await list.json(), type);
        expect(items.map(({ id }) => id)).toContain(created.id);
        expect(JSON.stringify(items)).not.toContain(secret);
      } else {
        expect(identity.relationships?.["authenticated-resource"]).toMatchObject({
          data: { id: seed.orgName, type: "organizations" },
        });
      }

      const detail = kind === "user" ? `/api/v2/authentication-tokens/${created.id}` : path;
      const shown = await expectSuccessResponse(await request(detail, { headers }), 200, type);
      expect(shown.id).toBe(created.id);
      expect(shown.attributes).toMatchObject({ token: null, "created-at": expect.any(String) });
      expect(JSON.stringify(shown)).not.toContain(secret);
      await expectNoContent(await request(detail, { method: "DELETE", headers }));
      await expectErrorResponse(await request(detail, { headers }), 404);
      await expectErrorResponse(await account(secret), 401);
    });
  }
});
