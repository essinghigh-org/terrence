import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq } from "drizzle-orm";
import { jsonHeaders, request as send } from "./compat_contract_helpers";
import { db } from "../../src/db";
import {
  agentJobs,
  agentPools,
  apiTokens,
  assessmentResults,
  configurationVersions,
  organizations,
  runTasks,
  runs,
  stateVersions,
  teams,
  teamWorkspaces,
  workspaces,
} from "../../src/db/schema";
import { executeRun } from "../../src/worker";
import { decryptSecret, isEncryptedSecret } from "../../src/lib/secrets";

describe("team token workspace authorization", () => {
  const suffix = crypto.randomUUID();
  const orgId = `org-team-auth-${suffix}`;
  const orgName = `team-auth-${suffix}`;
  const workspaceId = `ws-team-auth-${suffix}`;
  const workspaceName = `assigned-${suffix}`;
  const unassignedWorkspaceId = `ws-team-unassigned-${suffix}`;
  const createdWorkspaceName = `managed-${suffix}`;
  const runTaskId = `task-team-auth-${suffix}`;
  const assessmentIds = {
    assigned: `asmtres-assigned-${suffix}`,
    unassigned: `asmtres-unassigned-${suffix}`,
  };
  const teamIds = {
    read: `team-read-${suffix}`,
    plan: `team-plan-${suffix}`,
    write: `team-write-${suffix}`,
    admin: `team-admin-${suffix}`,
    custom: `team-custom-${suffix}`,
    noState: `team-no-state-${suffix}`,
    manager: `team-manager-${suffix}`,
  };
  const tokens = Object.fromEntries(
    Object.keys(teamIds).map((role): [string, string] => [role, `team-${role}-token-${suffix}`]),
  ) as Record<keyof typeof teamIds, string>;
  const orgToken = `organization-token-${suffix}`;
  const agentWorkspace = `ws-agent-${suffix}`;
  const poolId = `pool-${suffix}`;
  const applyRunIds = {
    plan: `run-plan-role-${suffix}`,
    write: `run-write-role-${suffix}`,
    custom: `run-custom-role-${suffix}`,
    organization: `run-org-role-${suffix}`,
  };
  const request = (path: string, auth: string, method = "GET", body?: unknown) =>
    send(path, { method, headers: jsonHeaders(auth), body: body === undefined ? null : JSON.stringify(body) });

  const runBody = (attributes: Record<string, unknown> = {}) => ({
    data: {
      type: "runs",
      attributes,
      relationships: {
        workspace: { data: { id: workspaceId, type: "workspaces" } },
      },
    },
  });

  const responseData = async <T>(response: Readonly<Response>): Promise<T> => {
    const document = (await response.json()) as Readonly<{ data: T }>;
    return document.data;
  };

  beforeAll(async () => {
    await db.insert(organizations).values({ id: orgId, name: orgName });
    await db.insert(agentPools).values({ id: poolId, orgId, name: "Deploy", organizationScoped: true });
    await db.insert(workspaces).values([
      { id: agentWorkspace, name: "agent-deploy", orgId, executionMode: "agent", agentPoolId: poolId },
      { id: workspaceId, name: workspaceName, orgId, autoApply: true },
      { id: unassignedWorkspaceId, name: `unassigned-${suffix}`, orgId },
    ]);
    // Issue #574 rejects CV-less run creation; seed uploaded configurations
    // so the run-creation assertions below exercise permissions, not setup.
    await db.insert(configurationVersions).values([
      { id: `cv-team-${suffix}`, workspaceId, status: "uploaded", archivePath: `test-only/cv-team-${suffix}.tar.gz` },
      {
        id: `cv-team-unassigned-${suffix}`,
        workspaceId: unassignedWorkspaceId,
        status: "uploaded",
        archivePath: `test-only/cv-team-unassigned-${suffix}.tar.gz`,
      },
    ]);
    await db.insert(teams).values([
      { id: teamIds.read, orgId, name: `read-${suffix}` },
      {
        id: teamIds.plan,
        orgId,
        name: `plan-${suffix}`,
        organizationAccess: { "manage-run-tasks": true },
      },
      { id: teamIds.write, orgId, name: `write-${suffix}` },
      { id: teamIds.admin, orgId, name: `admin-${suffix}` },
      { id: teamIds.custom, orgId, name: `custom-${suffix}` },
      { id: teamIds.noState, orgId, name: `no-state-${suffix}` },
      {
        id: teamIds.manager,
        orgId,
        name: `manager-${suffix}`,
        organizationAccess: { "manage-run-tasks": true, "manage-workspaces": true },
      },
    ]);
    await db.insert(teamWorkspaces).values([
      { id: `tw-deploy-write-${suffix}`, teamId: teamIds.write, workspaceId: agentWorkspace, access: "write" },
      {
        id: `tw-deploy-custom-${suffix}`,
        teamId: teamIds.custom,
        workspaceId: agentWorkspace,
        access: "custom",
        permissions: { runs: "apply" },
      },
      { id: `tw-read-${suffix}`, teamId: teamIds.read, workspaceId, access: "read" },
      { id: `tw-plan-${suffix}`, teamId: teamIds.plan, workspaceId, access: "plan" },
      { id: `tw-write-${suffix}`, teamId: teamIds.write, workspaceId, access: "write" },
      { id: `tw-admin-${suffix}`, teamId: teamIds.admin, workspaceId, access: "admin" },
      {
        id: `tw-custom-${suffix}`,
        teamId: teamIds.custom,
        workspaceId,
        access: "custom",
        permissions: {
          runs: "apply",
          variables: "read",
          "state-versions": "read",
          "workspace-locking": true,
          "run-tasks": true,
        },
      },
      {
        id: `tw-no-state-${suffix}`,
        teamId: teamIds.noState,
        workspaceId,
        access: "custom",
        permissions: {
          runs: "read",
          variables: "none",
          "state-versions": "none",
        },
      },
    ]);
    await db.insert(apiTokens).values([
      ...Object.entries(teamIds).map(([role, teamId]) => ({
        id: `token-${role}-${suffix}`,
        token: hashAuthenticationToken(tokens[role as keyof typeof teamIds]),
        teamId,
      })),
      {
        id: `token-org-${suffix}`,
        token: hashAuthenticationToken(orgToken),
        orgId,
      },
    ]);
    await db.insert(runTasks).values({
      id: runTaskId,
      orgId,
      name: `task-${suffix}`,
      url: "https://example.test/run-task",
    });
    await db.insert(runs).values(
      Object.values(applyRunIds).map((id, index) => ({
        id,
        workspaceId: id === applyRunIds.write || id === applyRunIds.custom ? agentWorkspace : workspaceId,
        status: "planned",
        createdAt: Date.now() + index,
      })),
    );
    const state = JSON.stringify({
      version: 4,
      serial: 1,
      lineage: "team-auth",
      resources: [],
      outputs: {
        probe_output: { type: "string", value: "visible-to-readers" },
        deploy_key: { type: "string", value: "private-deploy-key", sensitive: true },
      },
    });
    await db.insert(stateVersions).values({
      id: `sv-outputs-${suffix}`,
      workspaceId,
      serial: 1,
      status: "finalized",
      statePayload: state,
      jsonState: state,
      createdAt: Date.now(),
    });
    await db.insert(assessmentResults).values([
      {
        id: assessmentIds.assigned,
        workspaceId,
        status: "completed",
        succeeded: true,
        jsonOutput: { workspace: "assigned" },
      },
      {
        id: assessmentIds.unassigned,
        workspaceId: unassignedWorkspaceId,
        status: "completed",
        succeeded: true,
        jsonOutput: { workspace: "unassigned" },
      },
    ]);
  });

  afterAll(async () => {
    await db.delete(configurationVersions).where(eq(configurationVersions.workspaceId, workspaceId));
    await db.delete(configurationVersions).where(eq(configurationVersions.workspaceId, unassignedWorkspaceId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  });

  it("identifies team tokens and limits reads to assigned workspaces", async () => {
    const accountResponse = await request("/api/v2/account/details", tokens.read);
    expect(accountResponse.status).toBe(200);
    const account = await responseData<{ relationships: Record<string, { data: unknown }> }>(accountResponse);
    expect(account.relationships["authenticated-resource"]?.data).toEqual({
      id: teamIds.read,
      type: "teams",
    });

    for (const token of [tokens.read, tokens.plan, tokens.write, tokens.admin, tokens.custom, tokens.noState]) {
      expect((await request(`/api/v2/workspaces/${workspaceId}`, token)).status).toBe(200);
      expect((await request(`/api/v2/workspaces/${unassignedWorkspaceId}`, token)).status).toBe(404);
      expect(
        (
          await request("/api/v2/runs", token, "POST", {
            data: {
              type: "runs",
              relationships: {
                workspace: { data: { id: unassignedWorkspaceId, type: "workspaces" } },
              },
            },
          })
        ).status,
      ).toBe(404);
    }

    const listResponse = await request(`/api/v2/organizations/${orgName}/workspaces`, tokens.read);
    expect(listResponse.status).toBe(200);
    expect((await responseData<{ id: string }[]>(listResponse)).map((workspace) => workspace.id)).toEqual([
      workspaceId,
    ]);
  });

  it("enforces read and plan roles, including workspace auto-apply", async () => {
    expect((await request("/api/v2/runs", tokens.read, "POST", runBody())).status).toBe(403);
    expect((await request(`/api/v2/workspaces/${workspaceId}/actions/lock`, tokens.read, "POST")).status).toBe(403);
    expect(
      (
        await request(`/api/v2/workspaces/${workspaceId}`, tokens.read, "PATCH", {
          data: { type: "workspaces", attributes: { description: "forbidden" } },
        })
      ).status,
    ).toBe(403);

    expect((await request("/api/v2/runs", tokens.plan, "POST", runBody({ "auto-apply": true }))).status).toBe(403);
    const planResponse = await request("/api/v2/runs", tokens.plan, "POST", runBody({ message: "plan-only access" }));
    expect(planResponse.status).toBe(201);
    const planRunId = (await responseData<{ id: string }>(planResponse)).id;
    expect(await db.query.runs.findFirst({ where: eq(runs.id, planRunId) })).toMatchObject({
      autoApply: false,
      createdBy: null,
    });
    // Use the test worker’s simulated plan to verify the saved auto-apply decision.
    await executeRun(planRunId);
    expect((await db.query.runs.findFirst({ where: eq(runs.id, planRunId) }))?.status).toBe("planned");
    expect((await request(`/api/v2/runs/${planRunId}/actions/apply`, tokens.plan, "POST")).status).toBe(403);
    expect((await request(`/api/v2/workspaces/${workspaceId}/actions/lock`, tokens.plan, "POST")).status).toBe(403);
  });

  it("reports the same workspace capabilities enforced by the API", async () => {
    const permissionsFor = async (token: string): Promise<Record<string, boolean>> => {
      const response = await request(`/api/v2/workspaces/${workspaceId}`, token);
      const workspace = await responseData<{ attributes: { permissions: Record<string, boolean> } }>(response);
      return workspace.attributes.permissions;
    };

    expect(await permissionsFor(tokens.read)).toMatchObject({
      "can-force-delete": false,
      "can-lock": false,
      "can-manage-run-tasks": false,
      "can-queue-apply": false,
      "can-queue-run": false,
      "can-update": false,
      "can-update-variable": false,
    });
    expect(await permissionsFor(tokens.plan)).toMatchObject({
      "can-force-delete": false,
      "can-lock": false,
      "can-manage-run-tasks": false,
      "can-queue-apply": false,
      "can-queue-run": true,
      "can-update": false,
    });
    expect(await permissionsFor(tokens.write)).toMatchObject({
      "can-force-delete": false,
      "can-lock": true,
      "can-queue-apply": true,
      "can-queue-run": true,
      "can-update": false,
      "can-update-variable": true,
    });
    expect(await permissionsFor(tokens.admin)).toMatchObject({
      "can-force-delete": true,
      "can-lock": true,
      "can-manage-run-tasks": false,
      "can-queue-apply": true,
      "can-queue-run": true,
      "can-update": true,
      "can-update-variable": true,
    });
    expect(await permissionsFor(tokens.manager)).toMatchObject({
      "can-force-delete": true,
      "can-manage-run-tasks": true,
      "can-update": true,
    });
    expect(await permissionsFor(tokens.custom)).toMatchObject({
      "can-manage-run-tasks": false,
      "can-read-state-versions": true,
      "can-read-variable": true,
    });
    expect(await permissionsFor(tokens.noState)).toMatchObject({
      "can-read-state-versions": false,
      "can-read-variable": false,
    });
    expect((await request(`/api/v2/workspaces/${workspaceId}/resources`, tokens.custom)).status).toBe(200);
    expect((await request(`/api/v2/workspaces/${workspaceId}/resources`, tokens.noState)).status).toBe(404);
    expect((await request(`/api/v2/workspaces/${workspaceId}/current-state-version`, tokens.noState)).status).toBe(404);

    const bindingBody = {
      data: {
        type: "workspace-run-tasks",
        attributes: { stage: "post_plan", "enforcement-level": "advisory" },
        relationships: { "run-task": { data: { id: runTaskId, type: "run-tasks" } } },
      },
    };
    expect(
      (await request(`/api/v2/workspaces/${workspaceId}/run-tasks`, tokens.plan, "POST", bindingBody)).status,
    ).toBe(404);
    expect(
      (await request(`/api/v2/workspaces/${workspaceId}/run-tasks`, tokens.custom, "POST", bindingBody)).status,
    ).toBe(404);
    expect(
      (await request(`/api/v2/workspaces/${workspaceId}/run-tasks`, tokens.manager, "POST", bindingBody)).status,
    ).toBe(201);
    expect(
      (await request(`/api/v2/workspaces/${workspaceId}/run-tasks/${runTaskId}`, tokens.manager, "DELETE")).status,
    ).toBe(204);
  });

  it("encrypts run-task HMAC keys on API create and update", async () => {
    const envelopeLike = (suffix: string) =>
      `enc:v1:${Buffer.alloc(12).toString("base64")}:${Buffer.alloc(16).toString("base64")}:${suffix}`;
    const initial = envelopeLike("original");
    const createResponse = await request(`/api/v2/organizations/${orgName}/tasks`, tokens.plan, "POST", {
      data: {
        type: "tasks",
        attributes: {
          name: `encrypted-task-${suffix}`,
          url: "https://example.test/encrypted-run-task",
          "hmac-key": initial,
        },
      },
    });
    expect(createResponse.status).toBe(201);
    const created = (await createResponse.json()).data;
    expect(created.attributes["hmac-key"]).toBeNull();
    const path = `/api/v2/tasks/${created.id}`;
    const checkStoredKey = async (expected: string) => {
      const task = await db.query.runTasks.findFirst({ where: eq(runTasks.id, created.id) });
      const ciphertext = task?.hmacKey ?? "";
      expect(isEncryptedSecret(ciphertext)).toBeTrue();
      expect(await decryptSecret(ciphertext)).toBe(expected);
    };
    await checkStoredKey(initial);
    for (const replacement of [envelopeLike("rotated"), "updated-run-task-secret"]) {
      const update = await request(path, tokens.plan, "PATCH", {
        data: { type: "tasks", attributes: { "hmac-key": replacement } },
      });
      expect(update.status).toBe(200);
      expect((await update.json()).data.attributes["hmac-key"]).toBeNull();
      await checkStoredKey(replacement);
    }
    const shown = await request(path, tokens.plan);
    expect(shown.status).toBe(200);
    expect((await shown.json()).data.attributes["hmac-key"]).toBeNull();
    expect((await request(path, tokens.plan, "DELETE")).status).toBe(204);
  });

  it("shares public outputs but redacts secrets even when the team cannot read state", async () => {
    for (const token of [tokens.read, tokens.noState]) {
      const response = await request(`/api/v2/workspaces/${workspaceId}?include=outputs`, token);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.data.id).toBe(workspaceId);
      expect(JSON.stringify(body)).not.toContain("private-deploy-key");
      expect(body.included).toHaveLength(2);
      for (const output of body.included) expect(output.type).toBe("workspace-outputs");
      expect(body.data.relationships.outputs).toEqual({
        data: body.included.map(({ id }: { id: string }) => ({ id, type: "workspace-outputs" })),
        links: { related: `/api/v2/workspaces/${workspaceId}/current-state-version-outputs` },
      });
      const outputs = body.included.map((item: { attributes: unknown }) => item.attributes);
      expect(outputs).toContainEqual(
        expect.objectContaining({
          name: "probe_output",
          value: "visible-to-readers",
          sensitive: false,
          "output-type": "string",
        }),
      );
      expect(outputs).toContainEqual(expect.objectContaining({ name: "deploy_key", sensitive: true, value: null }));
    }
  });

  it("allows write and custom teams to queue applies and lock without workspace administration", async () => {
    const path = `/api/v2/workspaces/${workspaceId}`;
    for (const role of ["write", "custom"] as const) {
      const token = tokens[role];
      const planned = await request("/api/v2/runs", token, "POST", runBody({ message: `${role} access` }));
      expect(planned.status).toBe(201);
      const queued = (await planned.json()).data;
      expect(queued.attributes["auto-apply"]).toBe(true);
      expect((await db.query.runs.findFirst({ where: eq(runs.id, queued.id) }))?.autoApply).toBe(true);

      // Stop at the agent queue. No agent claims or executes this job.
      const id = applyRunIds[role];
      expect((await request(`/api/v2/runs/${id}/actions/apply`, token, "POST")).status).toBe(202);
      const job = await db.query.agentJobs.findFirst({ where: eq(agentJobs.runId, id) });
      expect(job).toMatchObject({ phase: "apply", status: "queued", agentPoolId: poolId });
      expect((await request(`${path}/actions/lock`, token, "POST")).status).toBe(200);
      expect((await request(`${path}/actions/unlock`, token, "POST")).status).toBe(200);
      const denied = await request(path, token, "PATCH", {
        data: { type: "workspaces", attributes: { description: "forbidden" } },
      });
      expect(denied.status).toBe(403);
    }
    expect((await request(`/api/v2/workspaces/${workspaceId}/vars`, tokens.custom)).status).toBe(200);
    expect(
      (
        await request(`/api/v2/workspaces/${workspaceId}/vars`, tokens.custom, "POST", {
          data: { type: "vars", attributes: { key: "not-allowed", value: "no" } },
        })
      ).status,
    ).toBe(404);
  });

  it("reserves workspace settings and force-cancel for admins", async () => {
    const patchResponse = await request(`/api/v2/workspaces/${workspaceId}`, tokens.admin, "PATCH", {
      data: { type: "workspaces", attributes: { description: "administered" } },
    });
    expect(patchResponse.status).toBe(200);
    expect((await responseData<{ attributes: { description: string } }>(patchResponse)).attributes.description).toBe(
      "administered",
    );

    const forceRunId = `run-force-${suffix}`;
    await db.insert(runs).values({
      id: forceRunId,
      workspaceId,
      status: "applying",
      statusTimestamps: { "cancel-requested-at": new Date().toISOString() },
      createdAt: Date.now(),
    });
    expect((await request(`/api/v2/runs/${forceRunId}/actions/force-cancel`, tokens.write, "POST")).status).toBe(403);
    expect((await request(`/api/v2/runs/${forceRunId}/actions/force-cancel`, tokens.admin, "POST")).status).toBe(202);
  });

  it("propagates team workspace access through assessment APIs", async () => {
    expect((await request(`/api/v2/assessment-results/${assessmentIds.assigned}`, tokens.read)).status).toBe(200);
    expect(
      (await request(`/api/v2/assessment-results/${assessmentIds.assigned}/check-results`, tokens.read)).status,
    ).toBe(200);
    expect((await request(`/api/v2/runs/${applyRunIds.plan}/check-results`, tokens.read)).status).toBe(200);
    expect((await request(`/api/v2/assessment-results/${assessmentIds.unassigned}`, tokens.read)).status).toBe(404);
    expect(
      (await request(`/api/v2/assessment-results/${assessmentIds.assigned}/json-output`, tokens.read)).status,
    ).toBe(403);
    expect(
      (await request(`/api/v2/assessment-results/${assessmentIds.assigned}/json-output`, tokens.admin)).status,
    ).toBe(200);
    expect(
      (await request(`/api/v2/assessment-results/${assessmentIds.unassigned}/json-output`, tokens.manager)).status,
    ).toBe(200);
    expect((await request(`/api/v2/assessment-results/${assessmentIds.assigned}/json-output`, orgToken)).status).toBe(
      403,
    );
  });

  it("honors manage-workspaces organization access as workspace admin access", async () => {
    expect((await request(`/api/v2/workspaces/${unassignedWorkspaceId}`, tokens.manager)).status).toBe(200);
    expect((await request("/api/v2/runs", tokens.manager, "POST", runBody())).status).toBe(201);
    const createResponse = await request(`/api/v2/organizations/${orgName}/workspaces`, tokens.manager, "POST", {
      data: { type: "workspaces", attributes: { name: createdWorkspaceName } },
    });
    expect(createResponse.status).toBe(201);
  });

  it("keeps organization tokens unable to plan or apply", async () => {
    const readResponse = await request(`/api/v2/runs/${applyRunIds.organization}`, orgToken);
    expect(readResponse.status).toBe(200);
    const run = await responseData<{ attributes: { permissions: Record<string, boolean> } }>(readResponse);
    expect(run.attributes.permissions["can-apply"]).toBe(false);
    expect((await request("/api/v2/runs", orgToken, "POST", runBody())).status).toBe(403);
    expect((await request(`/api/v2/runs/${applyRunIds.organization}/actions/apply`, orgToken, "POST")).status).toBe(
      403,
    );
  });
});
