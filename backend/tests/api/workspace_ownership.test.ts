import { expect, test } from "bun:test";
import {
  cleanupSeed,
  expectErrorResponse,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

test("workspace ownership can be reassigned and cleared without saving invalid edits", async () => {
  const seed = seedOrg("ownership");
  const collection = `/api/v2/organizations/${seed.orgName}/workspaces`;
  const headers = jsonHeaders(seed.token);
  const name = "platform";
  const byName = `${collection}/${name}`;
  const write = (path: string, attributes: Record<string, unknown>) =>
    request(path, {
      method: path === collection ? "POST" : "PATCH",
      headers,
      body: JSON.stringify({ data: { type: "workspaces", attributes } }),
    });
  const read = async () =>
    (await expectSuccessResponse(await request(byName, { headers }), 200, "workspaces")).attributes;

  try {
    await persistSeed(seed);
    const team = { "owned-by-type": "team", "owned-by-id": "team-platform", "contact-email": "platform@example.com" };
    await expectErrorResponse(await write(collection, { name, ...team, "owned-by-type": "squad" }), 422);
    const workspace = await expectSuccessResponse(await write(collection, { name, ...team }), 201, "workspaces");
    expect(workspace.attributes).toMatchObject(team);
    const byId = `/api/v2/workspaces/${workspace.id}`;

    const user = { "owned-by-type": "user", "owned-by-id": seed.userId, "contact-email": "alice@example.com" };
    await expectErrorResponse(await write(byId, { ...user, "owned-by-type": "squad" }), 422);
    expect(await read()).toMatchObject(team);
    await expectSuccessResponse(await write(byId, user), 200, "workspaces");
    expect(await read()).toMatchObject(user);

    const cleared = { "owned-by-type": null, "owned-by-id": null, "contact-email": null };
    await expectSuccessResponse(await write(byId, cleared), 200, "workspaces");
    expect(await read()).toMatchObject(cleared);
  } finally {
    await cleanupSeed(seed);
  }
});
