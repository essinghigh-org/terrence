import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import { createHash } from "node:crypto";
import { app } from "../../src/app";
import { db } from "../../src/db";
import {
  apiTokens,
  auditLogs,
  organizations,
  sshKeys,
  users,
  workspaceVariables,
  workspaces,
} from "../../src/db/schema";

// Covers kanban 12.10 (admin system-info endpoint) and 12.16 (AUDIT_STRICT
// mode: token minting, SSH key material, and sensitive variable reads are
// recorded in the audit log only when the env flag is enabled).
const suffix = crypto.randomUUID();
const adminId = `strict-admin-${suffix}`;
const adminToken = `strict-admin-token-${suffix}`;
const userId = `strict-user-${suffix}`;
const userToken = `strict-user-token-${suffix}`;
const orgName = `strict-org-${suffix}`;
const workspaceName = `strict-ws-${suffix}`;

let orgId = "";
let workspaceId = "";
let sshKeyId = "";
let sensitiveVarId = "";
let plainVarId = "";

function request(path: string, method = "GET", token = adminToken, body?: unknown): Promise<Response> {
  return app.handle(
    new Request(`http://terrence.test${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

async function withStrict<T>(fn: () => Promise<T>): Promise<T> {
  process.env["AUDIT_STRICT"] = "1";
  try {
    return await fn();
  } finally {
    delete process.env["AUDIT_STRICT"];
  }
}

beforeAll(async () => {
  await db.insert(users).values([
    {
      id: adminId,
      username: `strict-admin-${suffix}`,
      email: `strict-admin-${suffix}@example.com`,
      passwordHash: "unused",
      isSiteAdmin: true,
    },
    {
      id: userId,
      username: `strict-user-${suffix}`,
      email: `strict-user-${suffix}@example.com`,
      passwordHash: "unused",
      isSiteAdmin: false,
    },
  ]);
  await db.insert(apiTokens).values([
    {
      id: `strict-atok-admin-${suffix}`,
      token: createHash("sha256").update(adminToken).digest("hex"),
      userId: adminId,
    },
    { id: `strict-atok-user-${suffix}`, token: createHash("sha256").update(userToken).digest("hex"), userId },
  ]);

  const orgResponse = await request("/api/v2/organizations", "POST", adminToken, {
    data: { type: "organizations", attributes: { name: orgName } },
  });
  expect(orgResponse.status).toBe(201);
  orgId = (await db.query.organizations.findFirst({ where: eq(organizations.name, orgName) }))?.id ?? "";

  const workspaceResponse = await request(`/api/v2/organizations/${orgName}/workspaces`, "POST", adminToken, {
    data: { type: "workspaces", attributes: { name: workspaceName } },
  });
  expect(workspaceResponse.status).toBe(201);
  workspaceId = ((await workspaceResponse.json()) as { data: { id: string } }).data.id;

  const sshResponse = await request(`/api/v2/organizations/${orgName}/ssh-keys`, "POST", adminToken, {
    data: {
      type: "ssh-keys",
      attributes: { name: "strict-deploy-key", value: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" },
    },
  });
  expect(sshResponse.status).toBe(201);
  sshKeyId = ((await sshResponse.json()) as { data: { id: string } }).data.id;

  const sensitiveVarResponse = await request(`/api/v2/workspaces/${workspaceId}/vars`, "POST", adminToken, {
    data: {
      type: "vars",
      attributes: { key: "SENSITIVE_SECRET", value: "hunter2", category: "terraform", sensitive: true },
    },
  });
  expect(sensitiveVarResponse.status).toBe(201);
  sensitiveVarId = ((await sensitiveVarResponse.json()) as { data: { id: string } }).data.id;

  const plainVarResponse = await request(`/api/v2/workspaces/${workspaceId}/vars`, "POST", adminToken, {
    data: { type: "vars", attributes: { key: "PLAIN_VAR", value: "visible", category: "terraform", sensitive: false } },
  });
  expect(plainVarResponse.status).toBe(201);
  plainVarId = ((await plainVarResponse.json()) as { data: { id: string } }).data.id;
});

afterAll(async () => {
  delete process.env["AUDIT_STRICT"];
  if (sensitiveVarId !== "") await db.delete(workspaceVariables).where(eq(workspaceVariables.id, sensitiveVarId));
  if (plainVarId !== "") await db.delete(workspaceVariables).where(eq(workspaceVariables.id, plainVarId));
  if (sshKeyId !== "") await db.delete(sshKeys).where(eq(sshKeys.id, sshKeyId));
  if (workspaceId !== "") await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  if (orgId !== "") await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(apiTokens).where(eq(apiTokens.userId, adminId));
  await db.delete(apiTokens).where(eq(apiTokens.userId, userId));
  await db.delete(users).where(eq(users.id, adminId));
  await db.delete(users).where(eq(users.id, userId));
});

describe("admin system-info (kanban 12.10)", () => {
  it("returns full system state for a site admin", async () => {
    const earliestUptime = Math.round(process.uptime());
    const response = await request("/api/v2/admin/system-info", "GET", adminToken);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Record<string, unknown> };
    const data = body.data;
    expect(typeof data["version"]).toBe("string");
    expect(typeof data["uptime-seconds"]).toBe("number");
    expect(data["uptime-seconds"] as number).toBeGreaterThanOrEqual(earliestUptime);
    expect(data["uptime-seconds"] as number).toBeLessThanOrEqual(Math.round(process.uptime()));
    expect(typeof data["started-at"]).toBe("string");
    expect((data["storage"] as { dir: string }).dir).toBeTruthy();
    expect(typeof (data["database"] as Record<string, unknown>)["sizeBytes"]).toBe("number");
    expect(typeof (data["database"] as Record<string, unknown>)["journalMode"]).toBe("string");
    expect(typeof (data["worker"] as { enabled: boolean }).enabled).toBe("boolean");
    const worker = data["worker"] as {
      "run-concurrency-limit": number;
      "local-runs-executing": number;
      "runs-queued": number;
    };
    expect(typeof worker["run-concurrency-limit"]).toBe("number");
    expect(worker["run-concurrency-limit"]).toBeGreaterThan(0);
    expect(typeof worker["local-runs-executing"]).toBe("number");
    expect(typeof worker["runs-queued"]).toBe("number");
    expect((data["worker"] as { enabled: boolean }).enabled).toBe(process.env["TERRENCE_DISABLE_WORKER"] !== "1");
    expect((data["worker"] as { "drain-mode": boolean })["drain-mode"]).toBe(
      process.env["TERRENCE_DISABLE_WORKER"] === "1",
    );
    expect(typeof (data["sandbox"] as { abi: number }).abi).toBe("number");
    expect(typeof (data["integrations"] as { "saml-enabled": boolean })["saml-enabled"]).toBe("boolean");
    expect(typeof (data["agents"] as { total: number }).total).toBe("number");
  });

  it("returns only live account counts and five recent event summaries without personal or credential data", async () => {
    const path = "/api/v2/admin/overview";
    const baseline = (await (await request(path)).json()).data.accounts;
    const members = Array.from({ length: 104 }, (_, i) => ({
      id: `overview-${suffix}-${i}`,
      username: `overview-user-${suffix}-${i}`,
      passwordHash: "never-return-this",
      isSiteAdmin: i % 2 === 0,
      isSuspended: i % 3 === 0,
      deletedAt: i < 2 ? Date.now() : null,
    }));
    const events = Array.from({ length: 7 }, (_, i) => ({
      id: `overview-event-${suffix}-${i}`,
      action: `test.${i}`,
      resourceType: "users",
      resourceId: adminId,
      details: { private: "never-return-this" },
      createdAt: Date.now() + 60000,
    }));
    try {
      await db.insert(users).values(members);
      await db.insert(auditLogs).values(events);
      const res = await request(path);
      expect(res.status).toBe(200);
      const { data } = await res.json();
      expect(data.accounts).toEqual({
        total: baseline.total + 102,
        admins: baseline.admins + 51,
        suspended: baseline.suspended + 34,
      });
      expect(data.events.map((event: { action: string }) => event.action)).toEqual([
        "test.6",
        "test.5",
        "test.4",
        "test.3",
        "test.2",
      ]);
      expect(data.sandbox).toEqual((await (await request("/api/v2/meta")).json()).data.attributes["run-sandbox"]);
      expect(data.signIn.saml).toBe(
        (await (await request("/api/v2/admin/saml-settings")).json()).data.attributes.enabled,
      );
      expect(typeof data.database.sizeBytes).toBe("number");
      expect(data.database.path).toBeUndefined();
      const body = JSON.stringify(data);
      expect(body).not.toContain(adminId);
      expect(body).not.toContain("overview-user");
      expect(body).not.toContain("never-return-this");
      expect(body.length).toBeLessThan(3000);
    } finally {
      await db.delete(auditLogs).where(
        inArray(
          auditLogs.id,
          events.map(({ id }) => id),
        ),
      );
      await db.delete(users).where(
        inArray(
          users.id,
          members.map(({ id }) => id),
        ),
      );
    }
  });

  it("limits worker-only requests to the same live queue information", async () => {
    const worker = await request("/api/v2/admin/system-info?view=worker");
    const full = await request("/api/v2/admin/system-info");
    expect(await worker.json()).toEqual({ data: { worker: (await full.json()).data.worker } });
  });

  it("rejects non-admins with 404", async () => {
    for (const path of [
      "/api/v2/admin/system-info",
      "/api/v2/admin/system-info?view=worker",
      "/api/v2/admin/overview",
    ]) {
      expect((await request(path, "GET", userToken)).status).toBe(404);
    }
  });
});

describe("strict audit mode (kanban 12.16)", () => {
  it("always audits token creation regardless of AUDIT_STRICT (kanban 426)", async () => {
    // Credential lifecycle is unconditional (426-429); the flag only gates verbose reads.
    const offResponse = await request(`/api/v2/users/${userId}/authentication-tokens`, "POST", userToken, {
      data: { type: "authentication-tokens", attributes: { description: "strict-off-token" } },
    });
    expect(offResponse.status).toBe(201);
    const offRow = await db.query.auditLogs.findFirst({
      where: and(
        eq(auditLogs.action, "create"),
        eq(auditLogs.resourceType, "authentication-token"),
        eq(auditLogs.resourceId, ((await offResponse.json()) as { data: { id: string } }).data.id),
      ),
    });
    expect(offRow).toBeDefined();
    expect((offRow?.details as Record<string, unknown> | null)?.["description"]).toBe("strict-off-token");

    // Still audited when the flag is on.
    const onResponse = await withStrict(async () =>
      request(`/api/v2/users/${userId}/authentication-tokens`, "POST", userToken, {
        data: { type: "authentication-tokens", attributes: { description: "strict-on-token" } },
      }),
    );
    expect(onResponse.status).toBe(201);
    const onRow = await db.query.auditLogs.findFirst({
      where: and(
        eq(auditLogs.action, "create"),
        eq(auditLogs.resourceType, "authentication-token"),
        eq(auditLogs.resourceId, ((await onResponse.json()) as { data: { id: string } }).data.id),
      ),
    });
    expect(onRow).toBeDefined();
    expect((onRow?.details as Record<string, unknown> | null)?.["description"]).toBe("strict-on-token");
  });

  it("records SSH key access and mutation when AUDIT_STRICT is enabled", async () => {
    await withStrict(async () => {
      const readResponse = await request(`/api/v2/ssh-keys/${sshKeyId}`, "GET", adminToken);
      expect(readResponse.status).toBe(200);
      const patchResponse = await request(`/api/v2/ssh-keys/${sshKeyId}`, "PATCH", adminToken, {
        data: { type: "ssh-keys", attributes: { name: "strict-deploy-key-renamed" } },
      });
      expect(patchResponse.status).toBe(200);
    });
    const readRow = await db.query.auditLogs.findFirst({
      where: and(
        eq(auditLogs.action, "read"),
        eq(auditLogs.resourceType, "ssh-key"),
        eq(auditLogs.resourceId, sshKeyId),
      ),
    });
    expect(readRow).toBeDefined();
    expect(readRow?.orgId).toBe(orgId);
    const updateRow = await db.query.auditLogs.findFirst({
      where: and(
        eq(auditLogs.action, "update"),
        eq(auditLogs.resourceType, "ssh-key"),
        eq(auditLogs.resourceId, sshKeyId),
      ),
    });
    expect(updateRow).toBeDefined();
  });

  it("records reads of sensitive variables but not plain ones", async () => {
    await withStrict(async () => {
      const sensitiveRead = await request(
        `/api/v2/workspaces/${workspaceId}/vars/${sensitiveVarId}`,
        "GET",
        adminToken,
      );
      expect(sensitiveRead.status).toBe(200);
      const plainRead = await request(`/api/v2/workspaces/${workspaceId}/vars/${plainVarId}`, "GET", adminToken);
      expect(plainRead.status).toBe(200);
    });
    const sensitiveRow = await db.query.auditLogs.findFirst({
      where: and(
        eq(auditLogs.action, "read"),
        eq(auditLogs.resourceType, "workspace-variable"),
        eq(auditLogs.resourceId, sensitiveVarId),
      ),
    });
    expect(sensitiveRow).toBeDefined();
    expect((sensitiveRow?.details as Record<string, unknown> | null)?.["sensitive"]).toBe(true);
    const plainRow = await db.query.auditLogs.findFirst({
      where: and(
        eq(auditLogs.action, "read"),
        eq(auditLogs.resourceType, "workspace-variable"),
        eq(auditLogs.resourceId, plainVarId),
      ),
    });
    expect(plainRow).toBeUndefined();
  });
});
