import { buildStateSummary } from "../../src/lib/state-summary";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import * as fc from "fast-check";
import { insertStateVersionWithSerialRetry, insertStateVersionWithSerialTx } from "../../src/lib/state-serial";
import { encryptStatePayload, encryptStateFields, CLIENT_ENCRYPTED_STATE_ERROR } from "../../src/lib/validation";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { MAX_LEGACY_STATE_OUTPUT_CANDIDATES } from "../../src/routes/state-versions";
import { db } from "../../src/db";
import {
  apiTokens,
  configurationVersions,
  organizationMemberships,
  organizations,
  runs,
  stateVersions,
  stateOutputIndex,
  users,
  workspaces,
} from "../../src/db/schema";

describe("workspace run history and state metadata", () => {
  const suffix = crypto.randomUUID();
  const userId = `user-${suffix}`;
  const orgId = `org-${suffix}`;
  const workspaceId = `workspace-${suffix}`;
  const otherWorkspaceId = `other-workspace-${suffix}`;
  const orgName = `run-state-${suffix}`;
  const token = `token-${suffix}`;
  const runIds = {
    planned: `run-planned-${suffix}`,
    destroy: `run-destroy-${suffix}`,
    applied: `run-applied-${suffix}`,
    old: `run-old-${suffix}`,
    speculative: `run-speculative-${suffix}`,
  };
  const otherWorkspaceRunId = `run-other-${suffix}`;
  const stateId = `state-${suffix}`;
  const now = Date.now();
  const currentYear = new Date(now).getUTCFullYear();
  const state = {
    version: 4,
    terraform_version: "1.8.5",
    serial: 7,
    lineage: suffix,
    outputs: {
      greeting: { value: "hello", type: "string", sensitive: false },
      secret: { value: "swordfish", type: "string", sensitive: true },
    },
    resources: [
      {
        mode: "managed",
        type: "null_resource",
        name: "example",
        provider: 'provider["registry.terraform.io/hashicorp/null"]',
        instances: [{}],
      },
      {
        mode: "data",
        type: "terraform_remote_state",
        name: "shared",
        module: "module.child",
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{}, {}],
      },
    ],
  };
  const statePayload = JSON.stringify(state);

  const request = (path: string, authenticated = true) =>
    app.handle(
      new Request(`http://terrence.test${path}`, {
        headers: authenticated ? { Authorization: `Bearer ${token}` } : {},
      }),
    );
  const runHistory = (query: Record<string, string>) =>
    request(`/api/v2/workspaces/${workspaceId}/runs?${new URLSearchParams(query)}`);
  const organizationRunHistory = (query: Record<string, string>) =>
    request(`/api/v2/organizations/${orgName}/runs?${new URLSearchParams(query)}`);

  beforeAll(async () => {
    await db.insert(users).values({
      id: userId,
      username: `run-state-${suffix}`,
      passwordHash: "unused",
    });
    await db.insert(organizations).values({ id: orgId, name: orgName });
    await db.insert(organizationMemberships).values({
      id: `membership-${suffix}`,
      userId,
      orgId,
      role: "owner",
    });
    await db.insert(apiTokens).values({
      id: `token-${suffix}`,
      token: hashAuthenticationToken(token),
      userId,
      description: "run and state contract",
    });
    await db.insert(workspaces).values([
      { id: workspaceId, name: "History", orgId },
      { id: otherWorkspaceId, name: "Other", orgId },
    ]);
    await db.insert(configurationVersions).values({
      id: `cv-github-${suffix}`,
      workspaceId,
      status: "uploaded",
      source: "github",
    });
    await db.insert(runs).values([
      {
        id: runIds.planned,
        workspaceId,
        status: "planned",
        message: "deploy the search-needle",
        isDestroy: false,
        createdAt: now - 1_000,
      },
      {
        id: runIds.destroy,
        workspaceId,
        status: "planning",
        message: "destroy obsolete resources",
        isDestroy: true,
        operation: "destroy",
        createdAt: now - 2_000,
      },
      {
        id: runIds.applied,
        workspaceId,
        status: "applied",
        message: "release complete",
        isDestroy: false,
        createdBy: userId,
        configurationVersionId: `cv-github-${suffix}`,
        createdAt: now - 3_000,
      },
      {
        id: runIds.old,
        workspaceId,
        status: "errored",
        message: "historic failure",
        isDestroy: false,
        createdAt: Date.UTC(2019, 6, 1),
      },
      {
        id: otherWorkspaceRunId,
        workspaceId: otherWorkspaceId,
        status: "applied",
        message: "outside workspace scope",
        isDestroy: false,
        createdAt: now,
      },
      {
        id: runIds.speculative,
        workspaceId,
        status: "planned_and_finished",
        message: "speculative CLI plan",
        operation: "plan_and_apply",
        planOnly: true,
        createdAt: now,
      },
    ]);
    await db.insert(stateVersions).values({
      id: stateId,
      workspaceId,
      serial: state.serial,
      statePayload,
      stateSummary: JSON.stringify(buildStateSummary(statePayload)),
      uploadSha256: buildStateSummary(statePayload).digest,
    });
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(users).where(eq(users.id, userId));
  });

  it("filters the workspace run query before pagination and count", async () => {
    const cases: [Record<string, string>, string[]][] = [
      [{ "filter[status]": "planned,applied" }, [runIds.planned, runIds.applied]],
      [{ "filter[operation]": "destroy" }, [runIds.destroy]],
      [{ "filter[source]": "tfe-ui" }, []],
      [{ "filter[status_group]": "non_final" }, [runIds.planned, runIds.destroy]],
      [{ "filter[status_group]": "discardable" }, [runIds.planned]],
      [
        { "filter[timeframe]": String(currentYear) },
        [runIds.planned, runIds.destroy, runIds.applied, runIds.speculative],
      ],
      [{ "filter[timeframe]": "year" }, [runIds.planned, runIds.destroy, runIds.applied, runIds.speculative]],
      [{ "search[basic]": "search-needle" }, [runIds.planned]],
      [{ "search[basic]": "errored" }, [runIds.old]],
      [{ "search[basic]": "planned" }, [runIds.planned, runIds.speculative]],
      [{ "search[basic]": `run-state-${suffix}` }, [runIds.applied]],
      [{ "search[basic]": "github" }, [runIds.applied]],
    ];

    for (const [query, expected] of cases) {
      const response = await runHistory(query);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.data.map((run: any) => run.id).sort()).toEqual(expected.sort());
      expect(body.meta.pagination["total-count"]).toBe(expected.length);
    }

    const filteredPage = await runHistory({
      "filter[status_group]": "final",
      "page[number]": "2",
      "page[size]": "1",
    });
    const page = await filteredPage.json();
    expect(page.data.map((run: any) => run.id)).toEqual([runIds.applied]);
    expect(page.meta.pagination).toMatchObject({
      "current-page": 2,
      "page-size": 1,
      "total-pages": 3,
      "total-count": 3,
    });
    expect(page.links.self).toContain("filter%5Bstatus_group%5D=final");
  });

  it("applies filters to the organization run query before pagination and count", async () => {
    const cases: [Record<string, string>, string[]][] = [
      [{ "filter[status]": "applied" }, [runIds.applied, otherWorkspaceRunId]],
      [
        { "filter[workspace][name]": "history" },
        [runIds.planned, runIds.destroy, runIds.applied, runIds.old, runIds.speculative],
      ],
      [{ "search[name]": "other" }, [otherWorkspaceRunId]],
      [{ "filter[workspace_names]": "other" }, [otherWorkspaceRunId]],
    ];

    for (const [query, expected] of cases) {
      const response = await organizationRunHistory(query);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.data.map((run: any) => run.id).sort()).toEqual(expected.sort());
      expect(body.meta.pagination["total-count"]).toBe(expected.length);
    }

    const filteredPage = await organizationRunHistory({
      "filter[status]": "applied",
      "filter[workspace][name]": "history",
      "page[number]": "1",
      "page[size]": "1",
    });
    expect(filteredPage.status).toBe(200);
    const page = await filteredPage.json();
    expect(page.data.map((run: any) => run.id)).toEqual([runIds.applied]);
    expect(page.meta.pagination).toMatchObject({
      "current-page": 1,
      "page-size": 1,
      "next-page": null,
      "total-pages": 1,
      "total-count": 1,
    });
  });

  it("includes speculative/plan-only runs in the default workspace run history", async () => {
    const response = await runHistory({});
    expect(response.status).toBe(200);
    const body = await response.json();
    const ids = body.data.map((run: any) => run.id);
    expect(ids).toContain(runIds.speculative);
    expect(body.meta.pagination["total-count"]).toBe(ids.length);
    // The speculative run must also be reachable via the explicit operation filter.
    const opResponse = await runHistory({ "filter[operation]": "plan_and_apply" });
    expect(opResponse.status).toBe(200);
    expect((await opResponse.json()).data.map((run: any) => run.id)).toContain(runIds.speculative);
  });

  it.skipIf(process.env["STATE_SUMMARY_LOAD"] !== "1")("keeps large-state history responses bounded", async () => {
    const payload = JSON.stringify({
      ...state,
      resources: [{ ...state.resources[0], instances: [{ attributes: { padding: "x".repeat(5 * 1024 * 1024) } }] }],
    });
    const summary = buildStateSummary(payload);
    const ids = Array.from({ length: 20 }, (_, index) => `large-${index}-${suffix}`);
    try {
      for (const [index, id] of ids.entries()) {
        await db.insert(stateVersions).values({
          id,
          workspaceId: otherWorkspaceId,
          serial: index + 1,
          statePayload: payload,
          stateSummary: JSON.stringify(summary),
          uploadSha256: summary.digest,
        });
      }
      Bun.gc(true);
      const before = process.memoryUsage();
      const started = performance.now();
      const response = await request(`/api/v2/workspaces/${otherWorkspaceId}/state-versions?page[size]=20`);
      const text = await response.text();
      const elapsedMs = performance.now() - started;
      const after = process.memoryUsage();
      expect(response.status).toBe(200);
      expect(JSON.parse(text).data).toHaveLength(20);
      expect(text.length).toBeLessThan(100_000);
      expect(text).not.toContain("padding");
      console.log(
        "STATE_SUMMARY_LOAD",
        JSON.stringify({
          storedBytes: Buffer.byteLength(payload) * ids.length,
          responseBytes: Buffer.byteLength(text),
          elapsedMs,
          heapDelta: after.heapUsed - before.heapUsed,
          rssDelta: after.rss - before.rss,
        }),
      );
    } finally {
      for (const id of ids) await db.delete(stateVersions).where(eq(stateVersions.id, id));
    }
  });

  it("only compresses standalone state downloads for clients accepting gzip, without changing bytes", async () => {
    const raw = `{ "version":4, "serial":1, "lineage":"${suffix}", "resources":[], "outputs":{}, "wide":9007199254740993, "label":"${"🌍".repeat(4096)}" }\n`;
    const json = JSON.stringify({ values: { label: "é".repeat(10000) } });
    const id = `download-${suffix}`;
    await insertStateVersionWithSerialRetry({
      id,
      workspaceId: otherWorkspaceId,
      statePayload: await encryptStatePayload(raw),
      jsonState: await encryptStatePayload(json),
    });
    try {
      for (const [path, payload] of [
        ["download", raw],
        ["json-download", json],
      ] as const) {
        for (const [encoding, gzip] of [
          [undefined, false],
          ["gzip", true],
          ["br, gzip;q=0.5", true],
          ["*;q=1, gzip;q=0", false],
          ["gzip;q=0.5, identity", false],
        ] as const) {
          const headers = new Headers({ Authorization: `Bearer ${token}` });
          if (encoding !== undefined) headers.set("Accept-Encoding", encoding);
          const response = await app.handle(
            new Request(`http://terrence.test/api/v2/state-versions/${id}/${path}`, { headers }),
          );
          expect(response.status).toBe(200);
          expect(response.headers.get("content-type")).toContain("application/json");
          expect(response.headers.get("cache-control")).toBe("no-store");
          expect(response.headers.get("vary")).toContain("Accept-Encoding");
          expect(response.headers.get("content-encoding")).toBe(gzip ? "gzip" : null);
          const bytes = Buffer.from(await response.arrayBuffer());
          if (gzip) expect(bytes.byteLength).toBeLessThan(Buffer.byteLength(payload) / 4);
          expect((gzip ? gunzipSync(bytes) : bytes).toString("utf8")).toBe(payload);
        }
      }
    } finally {
      await db.delete(stateVersions).where(eq(stateVersions.id, id));
    }
  });

  it("keeps history totals exact on a full page, a partial page and beyond the end", async () => {
    const ids = [1, 2, 3].map((serial) => `page-${suffix}-${serial}`);
    await db
      .insert(stateVersions)
      .values(ids.map((id, i) => ({ id, workspaceId: otherWorkspaceId, serial: i + 1, statePayload })));
    try {
      for (const [page, expected] of [
        [1, [3, 2]],
        [2, [1]],
        [3, []],
      ] as const) {
        const response = await request(
          `/api/v2/workspaces/${otherWorkspaceId}/state-versions?page[size]=2&page[number]=${page}`,
        );
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.data.map((sv: { attributes: { serial: number } }) => sv.attributes.serial)).toEqual(expected);
        expect(body.meta.pagination).toMatchObject({ "total-count": 3, "total-pages": 2 });
      }
    } finally {
      for (const id of ids) await db.delete(stateVersions).where(eq(stateVersions.id, id));
    }
  });

  it("reports missing and stale summaries without falling back to state payloads", async () => {
    const ids = [`legacy-${suffix}`, `stale-${suffix}`];
    const summary = buildStateSummary(statePayload);
    await db.insert(stateVersions).values(
      ids.map((id, index) => ({
        id,
        workspaceId: otherWorkspaceId,
        serial: index + 1,
        statePayload,
        stateSummary: index === 0 ? null : JSON.stringify({ ...summary, version: 99 }),
        uploadSha256: summary.digest,
      })),
    );
    try {
      for (const path of [
        `/api/v2/workspaces/${otherWorkspaceId}/state-versions`,
        `/api/v2/state-versions?filter[workspace][id]=${otherWorkspaceId}`,
      ]) {
        const response = await request(path);
        expect(response.status).toBe(200);
        const body = await response.json();
        for (const [index, id] of ids.entries()) {
          const item = body.data.find((entry: { id: string }) => entry.id === id);
          expect(item.attributes).toMatchObject({
            "summary-status": index === 0 ? "unindexed" : "outdated",
            "resources-processed": false,
            "resource-count": null,
            lineage: null,
            size: null,
          });
          expect(item.attributes["hosted-state-download-url"]).toBeTruthy();
        }
        expect(JSON.stringify(body)).not.toContain("swordfish");
      }
    } finally {
      for (const id of ids) await db.delete(stateVersions).where(eq(stateVersions.id, id));
    }
  });

  it("returns derived state metadata and authenticated paginated outputs", async () => {
    const listResponse = await request(`/api/v2/workspaces/${workspaceId}/state-versions`);
    expect(listResponse.status).toBe(200);
    const listed = (await listResponse.json()).data[0];
    expect(listed.attributes).toMatchObject({
      serial: 7,
      md5: createHash("md5").update(statePayload).digest("hex"),
      lineage: suffix,
      "terraform-version": "1.8.5",
      "resources-processed": true,
      "state-version": 4,
      status: "finalized",
    });
    expect(listed.attributes).toMatchObject({
      "summary-status": "ready",
      "resource-count": 3,
      "managed-resource-count": 1,
      "data-resource-count": 2,
      "module-count": 2,
      "provider-count": 2,
      "output-count": 2,
    });
    expect(listed.attributes.resources).toBeUndefined();
    expect(JSON.stringify(listed)).not.toContain("swordfish");
    expect(listed.relationships.workspace.data.id).toBe(workspaceId);
    expect(listed.relationships.outputs.links.related).toBe(`/api/v2/state-versions/${stateId}/outputs`);
    expect(listed.links.self).toBe(`/api/v2/state-versions/${stateId}`);

    const resourcesResponse = await request(`/api/v2/workspaces/${workspaceId}/resources`);
    expect(resourcesResponse.status).toBe(200);
    expect((await resourcesResponse.json()).data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          attributes: expect.objectContaining({
            provider: "registry.terraform.io/hashicorp/null",
          }),
        }),
        expect.objectContaining({
          attributes: expect.objectContaining({
            provider: "terraform.io/builtin/terraform",
          }),
        }),
      ]),
    );

    const showResponse = await request(`/api/v2/state-versions/${stateId}`);
    expect(showResponse.status).toBe(200);
    expect((await showResponse.json()).data.attributes.state).toBe(statePayload);
    expect((await request(`/api/v2/state-versions/${stateId}/json-download`)).status).toBe(404);

    const outputsResponse = await request(
      `/api/v2/state-versions/${stateId}/state-version-outputs?page[number]=2&page[size]=1`,
    );
    expect(outputsResponse.status).toBe(200);
    const outputs = await outputsResponse.json();
    expect(outputs.data).toHaveLength(1);
    expect(outputs.data[0]).toMatchObject({
      type: "state-version-outputs",
      attributes: {
        name: "secret",
        value: "swordfish",
        sensitive: true,
        type: "string",
      },
    });
    expect(outputs.meta.pagination).toMatchObject({
      "current-page": 2,
      "page-size": 1,
      "total-pages": 2,
      "total-count": 2,
    });
    expect(outputs.data[0].links.self).toBe(`/api/v2/state-version-outputs/${outputs.data[0].id}`);

    const outputResponse = await request(`/api/v2/state-version-outputs/${outputs.data[0].id}`);
    expect(outputResponse.status).toBe(200);
    expect((await outputResponse.json()).data).toEqual(outputs.data[0]);
    expect((await request("/api/v2/state-version-outputs/wsout-missing")).status).toBe(404);
    const outsideUserId = `outside-user-${suffix}`;
    const outsideToken = `outside-token-${suffix}`;
    await db.insert(users).values({
      id: outsideUserId,
      username: `outside-${suffix}`,
      passwordHash: "unused",
    });
    await db.insert(apiTokens).values({
      id: `token-outside-${suffix}`,
      token: hashAuthenticationToken(outsideToken),
      userId: outsideUserId,
    });
    expect(
      (
        await app.handle(
          new Request(`http://terrence.test/api/v2/state-version-outputs/${outputs.data[0].id}`, {
            headers: { Authorization: `Bearer ${outsideToken}` },
          }),
        )
      ).status,
    ).toBe(404);
    await db.delete(apiTokens).where(eq(apiTokens.id, `token-outside-${suffix}`));
    await db.delete(users).where(eq(users.id, outsideUserId));
    expect((await request(`/api/v2/state-version-outputs/${outputs.data[0].id}`, false)).status).toBe(401);

    const goTfeOutputs = await request(`/api/v2/state-versions/${stateId}/outputs`);
    expect(goTfeOutputs.status).toBe(200);
    expect((await goTfeOutputs.json()).data).toHaveLength(2);

    const currentOutputs = await request(`/api/v2/workspaces/${workspaceId}/current-state-version-outputs`);
    expect(currentOutputs.status).toBe(200);
    expect((await currentOutputs.json()).data).toHaveLength(2);

    expect((await request(`/api/v2/state-versions/${stateId}/state-version-outputs`, false)).status).toBe(401);
  });

  // Regression: ee5506b
  it("bounds valid-shaped output misses instead of scanning all state history", async () => {
    const stateVersionQuery = db.query.stateVersions as unknown as {
      findMany: (config?: unknown) => Promise<unknown>;
    };
    const originalFindMany = stateVersionQuery.findMany;
    const calls: unknown[] = [];
    stateVersionQuery.findMany = (config?: unknown): Promise<unknown> => {
      calls.push(config);
      return originalFindMany.call(stateVersionQuery, config);
    };

    try {
      await fc.assert(
        fc.asyncProperty(fc.uuid(), async (unknownVersion) => {
          const digest = createHash("sha256").update(`${unknownVersion}\0greeting`).digest("hex");
          const response = await request(`/api/v2/state-version-outputs/wsout-${digest}`);
          expect(response.status).toBe(404);
        }),
        { numRuns: 8 },
      );
    } finally {
      stateVersionQuery.findMany = originalFindMany;
    }

    const boundedCalls = calls.filter(
      (config): config is { limit?: unknown } => config !== null && typeof config === "object" && "limit" in config,
    );
    expect(boundedCalls).toHaveLength(8);
    for (const call of boundedCalls) expect(call.limit).toBe(MAX_LEGACY_STATE_OUTPUT_CANDIDATES);
    expect(calls).not.toContain(undefined);
  });

  it("resolves old short index IDs through their full output links after upgrade", async () => {
    const id = `old-output-${suffix}`;
    const name = "greeting";
    const digest = createHash("sha256").update(`${id}\0${name}`).digest("hex");
    await db.insert(stateVersions).values({ id, workspaceId: otherWorkspaceId, serial: 1, statePayload });
    try {
      await db.insert(stateOutputIndex).values({
        outputId: `wsout-${digest.slice(0, 16)}`,
        workspaceId: otherWorkspaceId,
        stateVersionId: id,
        name,
      });
      const response = await request(`/api/v2/state-version-outputs/wsout-${digest}`);
      expect(response.status).toBe(200);
      expect((await response.json()).data.attributes).toMatchObject({ name, value: "hello" });
    } finally {
      await db.delete(stateVersions).where(eq(stateVersions.id, id));
    }
  });

  // Regression: 0f4bd58
  it("rolls back the apply serial, state and output index when the enclosing transaction aborts", async () => {
    const id = `aborted-${suffix}`;
    for (const outputs of [{}, state.outputs]) {
      const raw = JSON.stringify({ ...state, serial: 1, outputs });
      const values = {
        id,
        workspaceId: otherWorkspaceId,
        runId: otherWorkspaceRunId,
        statePayload: await encryptStatePayload(raw),
      };
      const abort = new Error("abort after state publication");
      const result = await db
        .transaction(async (tx) => {
          expect(await insertStateVersionWithSerialTx(tx, values)).toBe(1);
          const index = await tx.select().from(stateOutputIndex).where(eq(stateOutputIndex.stateVersionId, id));
          expect(index.map((row) => row.name).sort()).toEqual(Object.keys(outputs).sort());
          throw abort;
        })
        .catch((error: unknown) => error);
      expect(result).toBe(abort);
      expect(await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, id) })).toBeUndefined();
      expect(await db.query.stateOutputIndex.findMany({ where: eq(stateOutputIndex.stateVersionId, id) })).toEqual([]);
    }
  });

  // Regression: 4f8279c
  it("keeps the run's submitted commit and engine metadata consistent in state history and details", async () => {
    const id = `provenance-${suffix}`;
    for (const vcsCommitSha of ["a".repeat(40), null]) {
      const vcsCommitUrl = vcsCommitSha && `https://git.example.test/commit/${vcsCommitSha}`;
      const raw = JSON.stringify({ ...state, serial: 1 });
      await insertStateVersionWithSerialRetry({
        id,
        workspaceId: otherWorkspaceId,
        runId: otherWorkspaceRunId,
        statePayload: await encryptStatePayload(raw),
        vcsCommitSha,
        vcsCommitUrl,
        terraformVersion: state.terraform_version,
      });
      try {
        const history = await request(`/api/v2/workspaces/${otherWorkspaceId}/state-versions`);
        const details = await request(`/api/v2/state-versions/${id}`);
        for (const entry of [(await history.json()).data[0], (await details.json()).data]) {
          expect(entry).toMatchObject({
            id,
            attributes: {
              "vcs-commit-sha": vcsCommitSha,
              "vcs-commit-url": vcsCommitUrl,
              "terraform-version": state.terraform_version,
            },
            relationships: { run: { data: { id: otherWorkspaceRunId } } },
          });
        }
      } finally {
        await db.delete(stateVersions).where(eq(stateVersions.id, id));
      }
    }
  });

  it("refuses a client-encrypted payload before any state row or output index becomes visible", async () => {
    const raw = JSON.stringify({ encryption_version: "v0", encrypted_data: "opaque", outputs: state.outputs });
    const id = `opaque-${suffix}`;
    const error = await insertStateVersionWithSerialRetry({
      id,
      workspaceId: otherWorkspaceId,
      ...(await encryptStateFields(raw, raw, null)),
    }).catch((error: unknown) => error);
    expect(error).toEqual(new Error(CLIENT_ENCRYPTED_STATE_ERROR));
    expect(await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, id) })).toBeUndefined();
    expect(await db.query.stateOutputIndex.findMany({ where: eq(stateOutputIndex.stateVersionId, id) })).toEqual([]);
  });

  it("authorizes legacy candidates before fetching their state payloads", async () => {
    const outsiderOrgId = `outsider-org-${suffix}`;
    const outsiderWorkspaceId = `outsider-workspace-${suffix}`;
    const outsiderStateId = `outsider-state-${suffix}`;
    await db.insert(organizations).values({ id: outsiderOrgId, name: `outsider-${suffix}` });
    await db.insert(workspaces).values({ id: outsiderWorkspaceId, name: "unreadable", orgId: outsiderOrgId });
    await db.insert(stateVersions).values({
      id: outsiderStateId,
      workspaceId: outsiderWorkspaceId,
      serial: 1,
      statePayload: JSON.stringify({ outputs: { outsider: { value: "must-not-be-read" } } }),
      createdAt: Date.now() + 1,
    });

    const indexedId = `indexed-${suffix}`;
    await insertStateVersionWithSerialRetry({
      id: indexedId,
      workspaceId: otherWorkspaceId,
      ...(await encryptStateFields(statePayload, statePayload, null)),
    });
    const stateVersionQuery = db.query.stateVersions as unknown as {
      findFirst: (config?: unknown) => Promise<unknown>;
    };
    const originalFindFirst = stateVersionQuery.findFirst;
    const calls: unknown[] = [];
    stateVersionQuery.findFirst = (config?: unknown): Promise<unknown> => {
      calls.push(config);
      return originalFindFirst.call(stateVersionQuery, config);
    };

    try {
      const response = await request(`/api/v2/state-version-outputs/wsout-${"e".repeat(64)}`);
      expect(response.status).toBe(404);
    } finally {
      stateVersionQuery.findFirst = originalFindFirst;
      await db.delete(stateVersions).where(eq(stateVersions.id, indexedId));
      await db.delete(organizations).where(eq(organizations.id, outsiderOrgId));
    }

    // Only the authorized legacy payload may be fetched. The modern
    // indexed version and the outsider both stay metadata-only.
    expect(calls).toHaveLength(1);
  });
});
