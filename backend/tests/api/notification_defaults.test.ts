import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { db } from "../../src/db";
import { notificationConfigurations, workspaces } from "../../src/db/schema";
import { cleanupSeed, jsonHeaders, persistSeed, request as send, seedOrg } from "./compat_contract_helpers";

describe("Notification configuration defaults and quota", () => {
  const seed = seedOrg("notif-defaults");
  const { orgId, suffix } = seed;
  const workspaceId = `ws-${suffix}`;

  const request = (path: string, method = "GET", body?: unknown) =>
    send(path, {
      method,
      headers: jsonHeaders(seed.token),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: workspaceId, orgId });
  });
  afterAll(async () => cleanupSeed(seed));

  // Regression: a9f9057
  it("persists default and explicit triggers and enabled flags", async () => {
    for (const options of [{}, { enabled: false, triggers: ["run:errored"] }]) {
      const created = await request(`/api/v2/workspaces/${workspaceId}/notification-configurations`, "POST", {
        data: {
          type: "notification-configurations",
          attributes: {
            name: options.enabled === false ? "paused" : "defaults",
            "destination-type": "email",
            "email-addresses": ["ops@example.com"],
            ...options,
          },
        },
      });
      expect(created.status).toBe(201);
      const fetched = await request(`/api/v2/notification-configurations/${(await created.json()).data.id}`);
      expect(fetched.status).toBe(200);
      expect((await fetched.json()).data.attributes).toMatchObject({ enabled: true, triggers: [], ...options });
    }
  });

  it("reserves the last workspace slot once and releases it on delete", async () => {
    const id = `ws-limit-${suffix}`;
    await db.insert(workspaces).values({ id, name: id, orgId });
    const path = `/api/v2/workspaces/${id}/notification-configurations`;
    // Existing rows predate the quota counter on upgraded installations.
    await db.insert(notificationConfigurations).values(
      Array.from({ length: 19 }, (_, index) => ({
        id: `nc-${suffix}-${index}`,
        workspaceId: id,
        name: `existing-${index}`,
        destinationType: "email",
        url: "",
        emailAddresses: ["ops@example.com"],
        triggers: [],
        enabled: false,
      })),
    );
    const create = (name: string) =>
      request(path, "POST", {
        data: {
          type: "notification-configurations",
          attributes: { name, "destination-type": "email", "email-addresses": ["ops@example.com"] },
        },
      });
    const attempts = await Promise.all([create("first"), create("second")]);
    expect(attempts.map((response) => response.status).sort()).toEqual([201, 422]);
    const created = await attempts.find((response) => response.status === 201)!.json();
    const resource = `/api/v2/notification-configurations/${created.data.id}`;
    const deletes = await Promise.all([request(resource, "DELETE"), request(resource, "DELETE")]);
    expect(deletes.some((response) => response.status === 204)).toBe(true);
    expect((await create("replacement")).status).toBe(201);
    expect((await create("over-limit")).status).toBe(422);
    const list = await (await request(`${path}?page[size]=5`)).json();
    expect(list.data).toHaveLength(5);
    expect(list.meta.pagination["total-count"]).toBe(20);
  });
});
