import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { TFP_API_VERSION } from "../../src/lib/constants";
import { configurationVersions, logs, runs, workspaces } from "../../src/db/schema";
import {
  cleanupSeed,
  expectErrorResponse,
  expectNoContent,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";
import { validTarGzip } from "./test-archives";

describe("Terraform cloud protocol contract", () => {
  const seed = seedOrg("cloud-contract");
  const { userId, orgId, orgName, suffix } = seed;
  const authHeaders = jsonHeaders(seed.token);
  const workspaceId = `workspace-${suffix}`;
  const workspace = `/api/v2/workspaces/${workspaceId}`;
  const runId = `run-${suffix}`;
  const get = async (path: string) => {
    const response = await request(path, { headers: authHeaders });
    expect(response.status).toBe(200);
    return response.json();
  };
  const post = (path: string, data?: object, headers = authHeaders) =>
    request(path, {
      method: "POST",
      headers,
      body: data === undefined ? null : JSON.stringify({ data }),
    });
  beforeEach(async () => {
    await persistSeed(seed);
    await db
      .insert(workspaces)
      .values({ id: workspaceId, name: "cloud-contract", orgId, autoApply: false, locked: false });
  });
  afterEach(async () => {
    const versions = await db.query.configurationVersions.findMany({
      where: eq(configurationVersions.workspaceId, workspaceId),
      columns: { archivePath: true },
    });
    for (const { archivePath } of versions) if (archivePath) await rm(archivePath, { force: true });
    await cleanupSeed(seed);
  });

  it("supports discovery and workspace endpoint details", async () => {
    const pingResponse = await request("/api/v2/ping");
    expect(pingResponse.status).toBe(200);
    expect(pingResponse.headers.get("TFP-API-Version")).toBe(TFP_API_VERSION);
    // TFP-AppName is intentionally omitted: its literal value is a vendor
    // trademark string and is not required by any run/registry flow.
    expect(pingResponse.headers.get("TFP-AppName")).toBeNull();

    const resource = (await get(workspace)).data;
    expect(resource).toMatchObject({
      id: workspaceId,
      type: "workspaces",
      attributes: {
        "execution-mode": "remote",
        "iac-binary": "terraform",
        "structured-run-output-enabled": true,
        permissions: { "can-queue-apply": true, "can-queue-run": true, "can-update": true },
      },
    });
  });

  it("queues a speculative run from an uploaded configuration and reads its signed plan log", async () => {
    const configuration = await expectSuccessResponse(
      await post(`${workspace}/configuration-versions`, {
        type: "configuration-versions",
        attributes: { speculative: true, provisional: false },
      }),
      201,
      "configuration-versions",
    );
    const upload = await request(configuration.attributes["upload-url"] as string, {
      method: "PUT",
      headers: { Authorization: `Bearer ${seed.token}`, "Content-Type": "application/octet-stream" },
      body: validTarGzip('resource "null_resource" "target" {}'),
    });
    expect(upload.status).toBe(200);
    const response = await post(
      "/api/v2/runs",
      {
        type: "runs",
        attributes: {
          refresh: false,
          "target-addrs": ["null_resource.target"],
          "replace-addrs": ["null_resource.replace"],
          variables: [{ key: "region", value: '"eu-west-2"' }],
          "terraform-version": "1.10.0",
          "debugging-mode": true,
        },
        relationships: {
          workspace: { data: { id: workspaceId, type: "workspaces" } },
          "configuration-version": { data: { id: configuration.id, type: "configuration-versions" } },
        },
      },
      { ...authHeaders, "Terraform-Version": "1.10.0" },
    );
    const speculativeRun = await expectSuccessResponse(response, 201, "runs");
    expect(speculativeRun.attributes).toMatchObject({
      "plan-only": true,
      refresh: false,
      "target-addrs": ["null_resource.target"],
      "replace-addrs": ["null_resource.replace"],
      variables: [{ key: "region", value: '"eu-west-2"' }],
      "terraform-version": "1.10.0",
      "debugging-mode": true,
    });

    expect(speculativeRun.relationships).toMatchObject({
      "created-by": { data: { id: userId } },
      "configuration-version": { data: { id: configuration.id } },
    });
    expect((await get(workspace)).data.attributes["iac-binary"]).toBe("terraform");
    const plan = (await get(`/api/v2/plans/plan-${speculativeRun.id}`)).data;
    const logUrl = plan.attributes["log-read-url"];
    expect(new URL(logUrl).origin).toBe("http://terrence.test");
    expect(new URL(logUrl).pathname).toMatch(
      new RegExp(`^/api/v2/runs/${speculativeRun.id}/plan/log/[0-9]+[.][a-f0-9]{64}$`),
    );
    expect((await request(logUrl)).status).toBe(200);
    const history = await get(`${workspace}/runs`);
    expect(history.data).toMatchObject([{ id: speculativeRun.id, attributes: { "plan-only": true } }]);
    await db.update(runs).set({ status: "planned_and_finished" }).where(eq(runs.id, speculativeRun.id));
    await expectNoContent(
      await request(`/api/v2/runs/${speculativeRun.id}`, { method: "DELETE", headers: authHeaders }),
    );
  });

  it("uploads and downloads distinct raw and JSON state through the signed URLs", async () => {
    expect((await post(`${workspace}/actions/lock`)).status).toBe(200);
    const pending = await expectSuccessResponse(
      await post(`${workspace}/state-versions`, {
        type: "state-versions",
        attributes: { serial: 1 },
      }),
      201,
      "state-versions",
    );
    expect(pending.attributes["status"]).toBe("pending");
    const path = `/api/v2/state-versions/${pending.id}`;
    const documents = [
      ["", { version: 4, serial: 1, lineage: suffix, resources: [] }],
      ["json-", { format_version: "1.0", terraform_version: "1.10.0", values: { outputs: {} } }],
    ] as const;
    const signed = (value: unknown, endpoint: string) => {
      const url = new URL(value as string);
      expect(url.origin).toBe("http://terrence.test");
      expect(url.pathname).toBe(`${path}/${endpoint}`);
      expect(url.search).toMatch(/^\?expires=\d+&signature=[a-f0-9]+$/);
      return url.href;
    };
    for (const [prefix, document] of documents) {
      const url = signed(pending.attributes[`hosted-${prefix}state-upload-url`], `${prefix}upload`);
      const response = await request(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(document),
      });
      expect(response.status).toBe(200);
    }
    const created = (await get(path)).data;
    expect(created).toMatchObject({ id: pending.id, attributes: { status: "finalized", serial: 1 } });
    expect((await get(`${workspace}/current-state-version`)).data.id).toBe(pending.id);
    for (const [prefix, document] of documents) {
      const url = signed(created.attributes[`hosted-${prefix}state-download-url`], `${prefix}download`);
      const response = await request(url);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(document);
    }
  });

  // Regression: 0702133a
  it("preserves configuration source and trigger reason across run detail and list endpoints", async () => {
    const cvId = `cv-origin-${suffix}`;
    const id = `run-origin-${suffix}`;
    await db.insert(configurationVersions).values({ id: cvId, workspaceId, status: "uploaded" });
    await db
      .insert(runs)
      .values({ id, workspaceId, configurationVersionId: cvId, status: "applied", createdAt: Date.now() });
    for (const [source, ingressAttributes, reason] of [
      ["github", { pullRequestNumber: 10, tag: "v1" }, "pull_request"],
      ["gitlab", { tag: "v2" }, "tag"],
      ["azure_devops", { branch: "main" }, "push"],
      ["bitbucket", { branch: "feature", pullRequestNumber: 22 }, "pull_request"],
      ["tfe-api", { pullRequestNumber: 1 }, "manual"],
    ] as const) {
      await db
        .update(configurationVersions)
        .set({ source, ingressAttributes })
        .where(eq(configurationVersions.id, cvId));
      for (const path of [`runs/${id}`, `workspaces/${workspaceId}/runs`, `organizations/${orgName}/runs`]) {
        const { data } = await get(`/api/v2/${path}`);
        const row = Array.isArray(data) ? data.find((item) => item.id === id) : data;
        expect(row).toMatchObject({ id, attributes: { source, "trigger-reason": reason } });
      }
    }
  });

  it("returns current run metadata, signed log slices and links for an empty event history", async () => {
    const configurationVersionId = `cv-${suffix}`;
    await db.insert(configurationVersions).values({
      id: configurationVersionId,
      workspaceId,
      status: "uploaded",
      source: "github",
      ingressAttributes: { branch: "feature/structured-output", pullRequestNumber: 10 },
    });
    await db.insert(runs).values({
      id: runId,
      workspaceId,
      configurationVersionId,
      status: "planned",
      message: "Contract run",
      isDestroy: false,
      logToken: runId,
      createdAt: Date.now(),
    });
    await db.insert(runs).values({
      id: `historical-run-${suffix}`,
      workspaceId,
      status: "errored",
      message: "Historical run",
      createdAt: Date.now() - 1_000,
    });
    await db.insert(logs).values([
      {
        id: `plan-log-${suffix}`,
        runId,
        phase: "plan",
        outputText: "abcdef",
        createdAt: Date.now(),
      },
      {
        id: `apply-log-${suffix}`,
        runId,
        phase: "apply",
        outputText: "uvwxyz",
        createdAt: Date.now(),
      },
    ]);

    const run = (await get(`/api/v2/runs/${runId}`)).data;
    expect(run.attributes.actions).toEqual(
      expect.objectContaining({
        "is-confirmable": true,
        "is-discardable": true,
      }),
    );
    expect(run.attributes["has-changes"]).toBe(true);
    expect(run.attributes.source).toBe("github");
    expect(run.attributes["trigger-reason"]).toBe("pull_request");
    expect(new Date(run.attributes["created-at"]).toISOString()).toBe(run.attributes["created-at"]);
    expect(run.attributes.permissions["can-apply"]).toBe(true);
    expect(run.relationships.workspace.data.id).toBe(workspaceId);
    expect(run.relationships.workspace.links.related).toBe(`/api/v2/workspaces/${workspaceId}`);
    expect(run.relationships["configuration-version"].data.id).toBe(configurationVersionId);
    expect(run.relationships.plan.data.id).toBe(`plan-${runId}`);
    expect(run.relationships.apply.data.id).toBe(`apply-${runId}`);
    expect(run.relationships["run-events"].links.related).toBe(`/api/v2/runs/${runId}/run-events`);

    const filter = `/api/v2/organizations/${orgName}/workspaces?filter[current-run][status]`;
    expect((await get(`${filter}=errored`)).data).toEqual([]);
    expect((await get(`${filter}=planned`)).data).toMatchObject([{ id: workspaceId }]);
    const plan = (await get(`/api/v2/plans/plan-${runId}`)).data;
    expect(plan.attributes.status).toBe("finished");
    expect(plan.attributes["generated-configuration"]).toBe(false);
    expect(plan.attributes["execution-details"]).toEqual({ mode: "remote" });
    expect(new URL(plan.attributes["log-read-url"]).pathname).toMatch(
      new RegExp(`/runs/${runId}/plan/log/[0-9]+[.][a-f0-9]{64}$`),
    );
    const planLogDownload = await request(`${plan.attributes["log-read-url"]}?offset=2&limit=3`);
    expect(planLogDownload.status).toBe(200);
    expect(await planLogDownload.text()).toBe("cde");
    expect(planLogDownload.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(planLogDownload.headers.get("content-disposition")).toBe(`attachment; filename="${runId}-plan.txt"`);
    expect((await request(`/api/v2/runs/${runId}/plan/log/not-the-token`)).status).toBe(404);

    const apply = (await get(`/api/v2/applies/apply-${runId}`)).data;
    expect(apply.attributes.status).toBe("pending");
    expect(new URL(apply.attributes["log-read-url"]).pathname).toMatch(
      new RegExp(`/runs/${runId}/apply/log/[0-9]+[.][a-f0-9]{64}$`),
    );
    const applyLogDownload = await request(`${apply.attributes["log-read-url"]}?offset=6&limit=3`);
    expect(applyLogDownload.status).toBe(200);
    expect(await applyLogDownload.text()).toBe("");
    expect(applyLogDownload.headers.get("content-disposition")).toBe(`attachment; filename="${runId}-apply.txt"`);

    const runEvents = await get(`/api/v2/runs/${runId}/run-events`);
    expect(runEvents).toMatchObject({
      data: [],
      meta: {
        pagination: {
          "current-page": 1,
          "page-size": 20,
          "prev-page": null,
          "next-page": null,
          "total-pages": 1,
          "total-count": 0,
        },
      },
    });
    expect(runEvents.links).toMatchObject({ prev: null, next: null });
    expect(runEvents.links.self).toContain(`/api/v2/runs/${runId}/run-events`);
    expect(runEvents.links.self).not.toContain("?");
    for (const linkName of ["first", "last"]) {
      expect(runEvents.links[linkName]).toBeTypeOf("string");
      expect(runEvents.links[linkName]).toContain(`/api/v2/runs/${runId}/run-events?`);
    }
  });

  it("allows deletion only after discard, cancel or force-cancel reaches a terminal state", async () => {
    for (const [action, initial, status] of [
      ["discard", "planned", "discarded"],
      ["cancel", "planning", "canceled"],
      ["force-cancel", "applying", "force_canceled"],
    ] as const) {
      const id = `run-${action}-${suffix}`;
      await db.insert(runs).values({
        id,
        workspaceId,
        status: initial,
        createdAt: Date.now(),
      });
      const path = `/api/v2/runs/${id}`;
      const remove = () => request(path, { method: "DELETE", headers: authHeaders });
      await expectErrorResponse(await remove(), 409);
      if (action === "force-cancel") {
        await expectErrorResponse(await post(`${path}/actions/force-cancel`), 409);
        expect((await get(path)).data.attributes.actions["is-force-cancelable"]).toBe(false);
        expect((await post(`${path}/actions/cancel`)).status).toBe(202);
        expect((await get(path)).data.attributes).toMatchObject({
          status: "canceled",
          actions: { "is-cancelable": false, "is-force-cancelable": true },
          permissions: { "can-force-cancel": true, "can-force-execute": false },
        });
      }
      expect((await post(`${path}/actions/${action}`)).status).toBe(202);
      expect((await get(path)).data.attributes.status).toBe(status);
      await expectNoContent(await remove());
      await expectErrorResponse(await request(path, { headers: authHeaders }), 404);
    }
  });
});
