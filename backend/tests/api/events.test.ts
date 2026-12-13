import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { publish } from "../../src/lib/event-bus";
import { db } from "../../src/db";
import {
  organizationMemberships,
  projects,
  teamMemberships,
  teams,
  teamWorkspaces,
  workspaces,
} from "../../src/db/schema";
import { cleanupSeed, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";

// Consume each expected frame before publishing the next. The server
// disconnects slow readers once a frame is already queued.
async function withEventStream(token: string, interact: (read: () => Promise<string | null>) => void | Promise<void>) {
  const response = await request("/api/v2/events", { headers: jsonHeaders(token) });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing event stream");
  const decoder = new TextDecoder();
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    void reader.cancel();
  }, 1500);
  const read = async () => {
    const result = await reader.read();
    if (timedOut) throw new Error("Event stream did not deliver the expected frame or close");
    return result.done ? null : decoder.decode(result.value);
  };
  try {
    expect(await read()).toContain("event: connected");
    await interact(read);
    expect(await read()).toBeNull();
  } finally {
    clearTimeout(deadline);
    await reader.cancel();
    reader.releaseLock();
  }
}

describe("authenticated SSE event stream", () => {
  const seed = seedOrg("events");
  const headers = jsonHeaders(seed.token);

  beforeAll(async () => {
    await persistSeed(seed);
  });

  afterAll(async () => {
    await cleanupSeed(seed);
  });

  it("requires authentication", async () => {
    expect((await request("/api/v2/events")).status).toBe(401);
  });

  it("accepts a new stream after the initial connected frame fails", async () => {
    const enqueue = spyOn(ReadableStreamDefaultController.prototype, "enqueue").mockImplementationOnce((): never => {
      throw new Error("Test stream closed during initial enqueue");
    });
    try {
      const response = await request("/api/v2/events", { headers });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("");
    } finally {
      enqueue.mockRestore();
    }
    await withEventStream(seed.token, () => {
      publish("authz.changed", { "user-id": seed.userId });
    });
  });

  it("relays only local run updates, plans and comments until the viewer's access changes", async () => {
    const local = { "run-id": "run-sse-local", "workspace-id": "ws-local", "org-id": seed.orgId };
    const foreign = { "run-id": "run-sse-foreign", "workspace-id": "ws-foreign", "org-id": "org-not-mine" };
    await withEventStream(seed.token, async (read) => {
      publish("authz.changed", { "user-id": "user-someone-else", "org-id": seed.orgId });
      publish("run.status", { ...foreign, status: "applying" });
      publish("run.status", { ...local, status: "planning", at: new Date().toISOString() });
      const status = await read();
      expect(status).toContain("event: run.status");
      expect(status).toContain('"run-id":"run-sse-local"');
      expect(status).toContain('"status":"planning"');

      publish("plan.output.ready", { ...local, "plan-id": "plan-run-sse-local" });
      const plan = await read();
      expect(plan).toContain("event: plan.output.ready");
      expect(plan).toContain('"run-id":"run-sse-local"');
      expect(plan).toContain('"plan-id":"plan-run-sse-local"');

      publish("comment.created", { ...foreign, "comment-id": "rc-sse-foreign" });
      publish("comment.created", { ...local, "comment-id": "rc-sse-local" });
      const comment = await read();
      expect(comment).toContain("event: comment.created");
      expect(comment).toContain('"comment-id":"rc-sse-local"');
      publish("authz.changed", { "user-id": seed.userId, "org-id": seed.orgId });
      publish("run.status", { ...local, status: "applied" });
    });
  });

  // Regression: ae0f23be
  it("limits a member to team-assigned workspaces and closes the stream on membership removal (#645)", async () => {
    // Owning another organization must not confer access in this one.
    const member = seedOrg("events-owned");
    const membershipId = `membership-events-${member.suffix}`;
    const projectId = `project-events-${member.suffix}`;
    const allowed = `ws-events-allowed-${member.suffix}`;
    const denied = `ws-events-denied-${member.suffix}`;
    const teamId = `team-events-${member.suffix}`;
    const status = (workspaceId: string) => {
      publish("run.status", {
        "run-id": `run-${workspaceId}`,
        "workspace-id": workspaceId,
        "org-id": seed.orgId,
        status: "planning",
      });
    };
    await persistSeed(member);
    try {
      await db
        .insert(organizationMemberships)
        .values({ id: membershipId, userId: member.userId, orgId: seed.orgId, role: "member" });
      await db.insert(projects).values({ id: projectId, orgId: seed.orgId, name: "events" });
      await db.insert(workspaces).values([
        { id: allowed, orgId: seed.orgId, projectId, name: "allowed" },
        { id: denied, orgId: seed.orgId, projectId, name: "denied" },
      ]);

      await withEventStream(member.token, () => {
        for (const topic of ["run.status", "plan.output.ready", "comment.created"]) {
          for (const workspace of [allowed, "", undefined]) {
            publish(topic, {
              "run-id": "run-sse-noaccess",
              "org-id": seed.orgId,
              ...(workspace === undefined ? {} : { "workspace-id": workspace }),
            });
          }
        }
        publish("authz.changed", { "user-id": member.userId });
      });

      await db.insert(teams).values({ id: teamId, orgId: seed.orgId, name: "events", organizationAccess: {} });
      await db.insert(teamMemberships).values({ id: `tm-${member.suffix}`, teamId, userId: member.userId });
      await db.insert(teamWorkspaces).values({
        id: `tw-${member.suffix}`,
        teamId,
        workspaceId: allowed,
        access: "custom",
        permissions: { runs: "read" },
      });
      await withEventStream(member.token, async (read) => {
        status(denied);
        status(allowed);
        expect(await read()).toContain(`"run-id":"run-${allowed}"`);
        const removed = await request(`/api/v2/organization-memberships/${membershipId}`, {
          method: "DELETE",
          headers,
        });
        expect(removed.status).toBe(204);
      });
      await withEventStream(member.token, () => {
        status(allowed);
        publish("authz.changed", { "user-id": member.userId });
      });
    } finally {
      await cleanupSeed(member);
    }
  });
});
