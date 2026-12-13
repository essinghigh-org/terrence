import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Socket as BunSocket } from "bun";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq, inArray } from "drizzle-orm";
import * as fc from "fast-check";
import { app } from "../../src/app";
import { db } from "../../src/db";
import {
  adminSettings,
  apiTokens,
  notificationConfigurations,
  organizationMemberships,
  organizations,
  projects,
  runs,
  teamMemberships,
  teamProjects,
  teams,
  users,
  workspaces,
} from "../../src/db/schema";
import { invalidateSettingsCache } from "../../src/lib/settings";
import { deliverRunNotifications, postNotification } from "../../src/lib/notifications";

describe("Email notification configurations (API + SMTP delivery)", () => {
  const suffix = crypto.randomUUID();
  const userId = `user-${suffix}`;
  const memberId = `member-${suffix}`;
  const unrelatedId = `other-${suffix}`;
  const teamId = `team-${suffix}`;
  const projectId = `prj-${suffix}`;
  const orgId = `org-${suffix}`;
  const orgName = `email-org-${suffix}`;
  const token = `user-token-${suffix}`;
  const workspaceId = `ws-email-${suffix}`;
  const runId = `run-email-${suffix}`;
  const runId2 = `run-email2-${suffix}`;

  const request = (path: string, method = "GET", body?: unknown, auth = token) =>
    app.handle(
      new Request(`http://terrence.test${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${auth}`,
          ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
        },
        body: body === undefined ? null : JSON.stringify(body),
      }),
    );

  /** Minimal SMTP server capturing the delivered message. */
  let smtpServer: { port: number; stop(force?: boolean): void } | undefined;
  let smtpPort = 0;
  let received: string[] = [];
  const envelope: string[] = [];

  beforeAll(async () => {
    smtpServer = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket: BunSocket): void {
          socket.write("220 test-smtp ready\r\n");
        },
        data(socket: BunSocket, chunk: Uint8Array): void {
          const text = chunk.toString();
          for (const rawLine of text.split("\r\n")) {
            if (rawLine === "") continue;
            const line = rawLine.trim();
            if (line === ".") {
              socket.write("250 accepted\r\n");
            } else if (line.startsWith("EHLO")) {
              socket.write("250-test-smtp\r\n250 AUTH PLAIN\r\n");
            } else if (line === "STARTTLS") {
              socket.write("502 STARTTLS not supported\r\n");
            } else if (line.startsWith("AUTH PLAIN")) {
              socket.write("235 authenticated\r\n");
            } else if (line.startsWith("MAIL FROM") || line.startsWith("RCPT TO")) {
              if (line.startsWith("RCPT TO")) envelope.push(line);
              socket.write("250 ok\r\n");
            } else if (line === "DATA") {
              socket.write("354 end with .\r\n");
            } else if (line === "QUIT") {
              socket.write("221 bye\r\n");
            } else {
              received.push(line);
            }
          }
        },
      },
    });
    smtpPort = smtpServer.port;

    const ids = [userId, memberId, unrelatedId];
    await db
      .insert(users)
      .values(ids.map((id) => ({ id, username: id, passwordHash: "unused", email: `${id}@example.com` })));
    await db.insert(organizations).values([{ id: orgId, name: orgName }]);
    await db
      .insert(organizationMemberships)
      .values(
        ids.map((id) => ({ id: crypto.randomUUID(), userId: id, orgId, role: id === userId ? "owner" : "member" })),
      );
    await db.insert(projects).values({ id: projectId, orgId, name: projectId });
    await db.insert(teams).values({ id: teamId, orgId, name: teamId });
    await db.insert(teamMemberships).values({ id: crypto.randomUUID(), teamId, userId: memberId });
    await db.insert(teamProjects).values({ id: crypto.randomUUID(), teamId, projectId, organizationId: orgId });
    await db.insert(apiTokens).values([{ id: crypto.randomUUID(), token: hashAuthenticationToken(token), userId }]);
    await db.insert(workspaces).values([{ id: workspaceId, name: `ws-email-${suffix}`, orgId }]);
    await db.insert(runs).values([
      {
        id: runId,
        workspaceId,
        status: "completed",
        message: "email delivery test",
        createdBy: userId,
        createdAt: Date.now(),
      },
      {
        id: runId2,
        workspaceId,
        status: "completed",
        message: "email delivery test two",
        createdBy: userId,
        createdAt: Date.now(),
      },
    ]);
  });

  afterAll(async () => {
    await db.delete(notificationConfigurations).where(eq(notificationConfigurations.workspaceId, workspaceId));
    await db.delete(runs).where(eq(runs.id, runId));
    await db.delete(runs).where(eq(runs.id, runId2));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(apiTokens).where(eq(apiTokens.userId, userId));
    await db.delete(organizationMemberships).where(eq(organizationMemberships.orgId, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(adminSettings).where(eq(adminSettings.id, "smtp"));
    await db.delete(users).where(inArray(users.id, [userId, memberId, unrelatedId]));
    invalidateSettingsCache();
    smtpServer?.stop(true);
  });

  const emailPayload = (attributes: Record<string, unknown>): unknown => ({
    data: {
      type: "notification-configurations",
      attributes: {
        name: "drift",
        "destination-type": "email",
        triggers: ["run:completed"],
        ...attributes,
      },
    },
  });

  it("creates an email configuration with email-addresses and no url", async () => {
    const response = await request(
      `/api/v2/workspaces/${workspaceId}/notification-configurations`,
      "POST",
      emailPayload({ "email-addresses": ["alice@example.com", "bob@example.com"] }),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { data: { id: string; attributes: Record<string, unknown> } };
    expect(body.data.attributes["email-addresses"]).toEqual(["alice@example.com", "bob@example.com"]);
    expect(body.data.attributes["destination-type"]).toBe("email");
  });

  it("rejects an email configuration without email-addresses", async () => {
    const response = await request(
      `/api/v2/workspaces/${workspaceId}/notification-configurations`,
      "POST",
      emailPayload({}),
    );
    expect(response.status).toBe(422);
    const body = (await response.json()) as { errors: { source?: { pointer?: string } }[] };
    expect(body.errors.some((error) => error.source?.pointer === "/data/attributes/email-addresses")).toBe(true);
  });

  it("rejects an email configuration with an invalid address", async () => {
    const response = await request(
      `/api/v2/workspaces/${workspaceId}/notification-configurations`,
      "POST",
      emailPayload({ "email-addresses": ["not-an-email"] }),
    );
    expect(response.status).toBe(422);
  });

  it("still requires a url for generic destinations", async () => {
    const response = await request(`/api/v2/workspaces/${workspaceId}/notification-configurations`, "POST", {
      data: {
        type: "notification-configurations",
        attributes: { name: "webhook", "destination-type": "generic", triggers: ["run:created"] },
      },
    });
    expect(response.status).toBe(422);
  });

  it("updates email-addresses via PATCH", async () => {
    const created = (await (
      await request(
        `/api/v2/workspaces/${workspaceId}/notification-configurations`,
        "POST",
        emailPayload({ "email-addresses": ["alice@example.com"] }),
      )
    ).json()) as { data: { id: string } };
    const response = await request(`/api/v2/notification-configurations/${created.data.id}`, "PATCH", {
      data: { type: "notification-configurations", attributes: { "email-addresses": ["carol@example.com"] } },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { attributes: Record<string, unknown> } };
    expect(body.data.attributes["email-addresses"]).toEqual(["carol@example.com"]);
  });

  it("records an unsuccessful delivery when SMTP is not configured", async () => {
    invalidateSettingsCache();
    await db.delete(adminSettings).where(eq(adminSettings.id, "smtp"));
    await db.insert(notificationConfigurations).values([
      {
        id: `nc-email-nosmtp-${suffix}`,
        workspaceId,
        name: "no-smtp",
        destinationType: "email",
        url: "",
        emailAddresses: ["alice@example.com"],
        triggers: ["run:completed"],
        enabled: true,
        createdAt: Date.now(),
      },
    ]);
    const deliveries = await deliverRunNotifications(runId, "run:completed", "completed");
    const delivery = deliveries.find((item) => item.url === "" && item.body.startsWith("Email delivery skipped"));
    expect(delivery).toBeDefined();
    expect(delivery?.successful).toBe(false);
    expect(delivery?.body).toContain("SMTP is disabled");
  });

  async function configureSmtp() {
    invalidateSettingsCache();
    await db.delete(adminSettings).where(eq(adminSettings.id, "smtp"));
    await db.insert(adminSettings).values([
      {
        id: "smtp",
        values: {
          enabled: true,
          host: "127.0.0.1",
          port: smtpPort,
          username: "terrence",
          password: "test-pass",
          "sender-email": "terrence@example.com",
          auth: "plain",
          encryption: "plain",
        },
        updatedAt: Date.now(),
      },
    ]);
    received = [];
  }

  it("delivers a run notification via SMTP end to end", async () => {
    await configureSmtp();
    await db.insert(notificationConfigurations).values([
      {
        id: `nc-email-smtp-${suffix}`,
        workspaceId,
        name: "with-smtp",
        destinationType: "email",
        url: "",
        emailAddresses: ["alice@example.com"],
        triggers: ["run:completed"],
        enabled: true,
        createdAt: Date.now(),
      },
    ]);

    const deliveries = await deliverRunNotifications(runId2, "run:completed", "completed");
    const delivery = deliveries.find((item) => item.successful);
    expect(delivery).toBeDefined();
    expect(delivery?.body).toContain("Sent to alice@example.com");

    expect(received).toContain("From: terrence@example.com");
    expect(received).toContain("To: alice@example.com");
    expect(received.some((line) => line.startsWith("Subject:") && line.includes("Run Completed"))).toBe(true);
    expect(received.some((line) => line.includes("Run: " + runId2))).toBe(true);
  });

  // hashicorp/tfe sends the complete users relationship, including [] on clear.
  function recipients(ids: string[], addresses: string[] = []) {
    return {
      data: {
        type: "notification-configurations",
        attributes: { name: "Members", "destination-type": "email", "email-addresses": addresses, enabled: false },
        relationships: { users: { data: ids.map((id) => ({ type: "users", id })) } },
      },
    };
  }

  async function createEmail(scope: string, ids: string[], addresses: string[] = []) {
    const response = await request(`/api/v2/${scope}/notification-configurations`, "POST", recipients(ids, addresses));
    expect(response.status).toBe(201);
    const { data } = await response.json();
    return { id: data.id as string, path: `/api/v2/notification-configurations/${data.id}` };
  }

  async function verifyEnvelope(id: string, addresses: string[]) {
    envelope.length = 0;
    const configuration = await db.query.notificationConfigurations.findFirst({
      where: eq(notificationConfigurations.id, id),
    });
    if (configuration === undefined) throw new Error("Expected persisted email notification");
    const result = await postNotification(configuration, { message: "SMTP recipient test" });
    expect(result.successful).toBe(addresses.length > 0);
    expect(envelope.sort()).toEqual(addresses.map((email) => `RCPT TO:<${email}>`).sort());
  }

  it("delivers workspace notifications to active selected users and deduplicates direct addresses", async () => {
    await configureSmtp();
    const owner = `${userId}@example.com`;
    const { id, path } = await createEmail(`workspaces/${workspaceId}`, [memberId, userId], [owner]);
    await verifyEnvelope(id, [owner, `${memberId}@example.com`]);
    await db
      .update(organizationMemberships)
      .set({ status: "invited" })
      .where(eq(organizationMemberships.userId, memberId));
    try {
      await verifyEnvelope(id, [owner]);
      expect((await request(path, "PATCH", recipients([memberId]))).status).toBe(422);
    } finally {
      await db
        .update(organizationMemberships)
        .set({ status: "active" })
        .where(eq(organizationMemberships.userId, memberId));
    }
  });

  it("limits default team and project mail to their own membership", async () => {
    await configureSmtp();
    const owner = `${userId}@example.com`;
    const member = `${memberId}@example.com`;
    const team = await createEmail(`teams/${teamId}`, []);
    const project = await createEmail(`projects/${projectId}`, []);
    await verifyEnvelope(team.id, [member]);
    await verifyEnvelope(project.id, [member, owner]);
    for (const { id, path } of [team, project]) {
      expect((await request(path, "PATCH", recipients([userId]))).status).toBe(200);
      await verifyEnvelope(id, [owner]);
      expect((await request(path, "PATCH", recipients([], ["ops@example.com"]))).status).toBe(200);
      await verifyEnvelope(id, ["ops@example.com"]);
    }
  });

  it("round-trips provider recipient sets across assignment, duplicate IDs and clearing", async () => {
    const { path } = await createEmail(`projects/${projectId}`, []);
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom(userId, memberId), { maxLength: 5 }), async (ids) => {
        const response = await request(path, "PATCH", recipients(ids));
        expect(response.status).toBe(200);
        const { data } = await (await request(path)).json();
        expect(data.attributes["email-all-members"]).toBe(ids.length === 0);
        expect(data.relationships.users.data).toEqual(recipients([...new Set(ids)]).data.relationships.users.data);
      }),
      { numRuns: 16, seed: 8426 },
    );
  });

  it("rejects malformed recipients before applying all-members defaults", async () => {
    const path = `/api/v2/projects/${projectId}/notification-configurations`;
    expect((await request(path, "POST", recipients([], ["invalid"]))).status).toBe(422);
    expect((await request(path, "POST", { data: { ...recipients([]).data, relationships: null } })).status).toBe(422);
    expect((await request(path, "POST", emailPayload({ email_all_members: false }))).status).toBe(422);
    expect((await request(path, "POST", emailPayload({ "email-all-members": null }))).status).toBe(422);
    const conflict = emailPayload({ email_all_members: true, "email-all-members": false });
    expect((await request(path, "POST", conflict)).status).toBe(422);
  });

  it("keeps a selected audience on partial edits and older rows with a stale all-members flag", async () => {
    await configureSmtp();
    const { id, path } = await createEmail(`projects/${projectId}`, [memberId]);
    await db
      .update(notificationConfigurations)
      .set({ emailAllMembers: true })
      .where(eq(notificationConfigurations.id, id));
    const response = await request(path, "PATCH", {
      data: { type: "notification-configurations", attributes: { name: "Renamed" } },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).data.attributes["email-all-members"]).toBe(false);
    await verifyEnvelope(id, [`${memberId}@example.com`]);
  });
});
