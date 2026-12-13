import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import * as fc from "fast-check";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import {
  apiTokens,
  notificationConfigurations,
  organizationMemberships,
  organizations,
  users,
  workspaces,
} from "../../src/db/schema";

/**
 * NOT-003 / NOT-004: default `enabled` and `triggers` must match the reference
 * format. A freshly-created notification configuration defaults to enabled=true
 * and to an empty trigger list when neither is supplied (TFE parity).
 *
 * Email destinations skip ownership verification regardless of `enabled`, so we
 * use them to exercise the *defaults* path without needing a reachable webhook.
 */
describe("Notification configuration defaults (NOT-003 / NOT-004)", () => {
  const suffix = crypto.randomUUID();
  const userId = `usr-${suffix}`;
  const orgId = `org-${suffix}`;
  const orgName = `notif-defaults-${suffix}`;
  const token = `token-${suffix}`;
  const workspaceId = `ws-${suffix}`;

  const request = (path: string, method = "GET", body?: unknown) =>
    app.handle(
      new Request(`http://terrence.test${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  beforeAll(async () => {
    await db.insert(users).values({ id: userId, username: userId, passwordHash: "x" });
    await db.insert(organizations).values({ id: orgId, name: orgName });
    await db.insert(organizationMemberships).values({ id: `m-${suffix}`, userId, orgId, role: "owner" });
    await db.insert(apiTokens).values({ id: `tok-${suffix}`, token: hashAuthenticationToken(token), userId });
    await db.insert(workspaces).values({ id: workspaceId, name: workspaceId, orgId });
  });

  afterAll(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(notificationConfigurations).where(eq(notificationConfigurations.workspaceId, workspaceId));
    await db.delete(apiTokens).where(eq(apiTokens.userId, userId));
    await db.delete(organizationMemberships).where(eq(organizationMemberships.userId, userId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(users).where(eq(users.id, userId));
  });

  it("defaults enabled=true and triggers to an empty list when omitted", async () => {
    const created = await request(`/api/v2/workspaces/${workspaceId}/notification-configurations`, "POST", {
      data: {
        type: "notification-configurations",
        attributes: {
          name: "defaults-notif",
          "destination-type": "email",
          "email-addresses": ["ops@example.com"],
        },
      },
    });
    expect(created.status).toBe(201);
    const id = (await created.json()).data.id;

    const fetched = await request(`/api/v2/notification-configurations/${id}`);
    expect(fetched.status).toBe(200);
    const attrs = (await fetched.json()).data.attributes;
    expect(attrs.enabled).toBe(true);
    expect(attrs.triggers).toEqual([]);
  });

  // Regression: a9f9057 71364a4
  it("creates webhooks without probing and keeps omitted triggers empty", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected probe"));
    try {
      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 1024, max: 65535 }), fc.boolean(), async (port, enabled) => {
          const created = await request(`/api/v2/workspaces/${workspaceId}/notification-configurations`, "POST", {
            data: {
              type: "notification-configurations",
              attributes: {
                name: `webhook-${port}`,
                "destination-type": "generic",
                url: `http://127.0.0.1:${port}/notify`,
                enabled,
              },
            },
          });
          expect(created.status).toBe(201);
          const id = (await created.json()).data.id;
          const path = `/api/v2/notification-configurations/${id}`;
          try {
            const fetched = await request(path);
            expect((await fetched.json()).data.attributes).toMatchObject({ enabled, triggers: [] });
            expect(fetchSpy).not.toHaveBeenCalled();
          } finally {
            await request(path, "DELETE");
          }
        }),
        { seed: 331, numRuns: 6, examples: [[8080, true]] },
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("honors an explicitly supplied triggers list", async () => {
    const created = await request(`/api/v2/workspaces/${workspaceId}/notification-configurations`, "POST", {
      data: {
        type: "notification-configurations",
        attributes: {
          name: "explicit-notif",
          "destination-type": "email",
          "email-addresses": ["ops@example.com"],
          triggers: ["run:errored"],
        },
      },
    });
    expect(created.status).toBe(201);
    const id = (await created.json()).data.id;

    const fetched = await request(`/api/v2/notification-configurations/${id}`);
    const attrs = (await fetched.json()).data.attributes;
    expect(attrs.triggers).toEqual(["run:errored"]);
    expect(attrs.enabled).toBe(true);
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
