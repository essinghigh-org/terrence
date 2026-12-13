import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import {
  configurationVersions,
  notificationConfigurations,
  organizations,
  runs,
  workspaces,
} from "../../src/db/schema";
import { deliverRunNotifications } from "../../src/lib/notifications";

describe("Run webhook delivery", () => {
  const orgId = `org-${crypto.randomUUID()}`;
  const previousAllowPrivate = process.env["TERRENCE_ALLOW_PRIVATE_URLS"];
  const received: { run_id: string; notifications: { run_status: string }[] }[] = [];
  let server: ReturnType<typeof Bun.serve>;
  let status = 204;

  beforeAll(async () => {
    await db.insert(organizations).values({ id: orgId, name: orgId });
    process.env["TERRENCE_ALLOW_PRIVATE_URLS"] = "true";
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        received.push(await request.json());
        return new Response(null, { status });
      },
    });
  });

  beforeEach(() => {
    received.length = 0;
    status = 204;
  });

  afterAll(async () => {
    await server?.stop(true);
    if (previousAllowPrivate === undefined) delete process.env["TERRENCE_ALLOW_PRIVATE_URLS"];
    else process.env["TERRENCE_ALLOW_PRIVATE_URLS"] = previousAllowPrivate;
    await db.delete(organizations).where(eq(organizations.id, orgId));
  });

  async function subscribe(trigger: string, executionMode = "remote") {
    const workspaceId = `ws-${crypto.randomUUID()}`;
    await db.insert(workspaces).values({ id: workspaceId, name: workspaceId, orgId, executionMode });
    await db.insert(notificationConfigurations).values({
      id: crypto.randomUUID(),
      workspaceId,
      name: "operations",
      destinationType: "generic",
      url: server.url.href,
      triggers: [trigger],
      enabled: true,
    });
    return workspaceId;
  }

  it("a successful delivery resets the breaker before another outage trips it", async () => {
    const workspaceId = await subscribe("run:errored");
    const deliver = async (responseStatus: number) => {
      status = responseStatus;
      const id = `run-${crypto.randomUUID()}`;
      await db.insert(runs).values({ id, workspaceId, status: "errored", createdAt: Date.now() });
      const result = await deliverRunNotifications(id, "run:errored");
      expect(result).toHaveLength(1);
      return result[0];
    };
    const failure = { successful: false, code: "503", attempts: 3 };
    expect(await deliver(503)).toMatchObject(failure);
    expect(await deliver(503)).toMatchObject(failure);
    expect(await deliver(204)).toMatchObject({ successful: true, attempts: 1 });

    // The next failure would immediately trip a counter that had not reset.
    for (let i = 0; i < 3; i++) expect(await deliver(503)).toMatchObject(failure);
    expect(received).toHaveLength(16);
    expect(await deliver(204)).toMatchObject({ successful: false, attempts: 0 });
    expect(received).toHaveLength(16);
  });

  it("suppresses a replay but sends the next status for the same run and trigger", async () => {
    const trigger = "run:needs_attention";
    const workspaceId = await subscribe(trigger);
    const id = `run-${crypto.randomUUID()}`;
    await db.insert(runs).values({ id, workspaceId, status: "pending", createdAt: Date.now() });
    await deliverRunNotifications(id, trigger);
    expect(await deliverRunNotifications(id, trigger)).toEqual([]);
    await db.update(runs).set({ status: "planned" }).where(eq(runs.id, id));
    await deliverRunNotifications(id, trigger);
    expect(received.map((post) => post.notifications[0]?.run_status)).toEqual(["pending", "planned"]);
  });

  it("sends completion only for remote, non-speculative runs", async () => {
    const trigger = "run:completed";
    const local = await subscribe(trigger, "local");
    const remote = await subscribe(trigger);
    const deliver = async (workspaceId: string, speculative: boolean) => {
      const id = `run-${crypto.randomUUID()}`;
      const configurationVersionId = `cv-${crypto.randomUUID()}`;
      await db.insert(configurationVersions).values({ id: configurationVersionId, workspaceId, speculative });
      await db.insert(runs).values({
        id,
        workspaceId,
        configurationVersionId,
        status: speculative ? "planned_and_finished" : "applied",
        createdAt: Date.now(),
      });
      await deliverRunNotifications(id, trigger);
      return id;
    };
    await deliver(local, false);
    await deliver(remote, true);
    const applied = await deliver(remote, false);
    expect(received.map((post) => post.run_id)).toEqual([applied]);
  });
});
