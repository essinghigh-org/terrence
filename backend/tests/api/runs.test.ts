import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { databaseUrl, storageDir } from "../../src/db/driver";
import { apiTokens, organizations, runs, teams, teamWorkspaces, workspaces } from "../../src/db/schema";
import { normalizeRunVariables } from "../../src/lib/run-variables";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import {
  cleanupSeed,
  expectErrorResponse,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";
import { validTarGzip } from "./test-archives";

let seed: ReturnType<typeof seedOrg>;
let workspaceId: string;
let workspacePath: string;

beforeEach(async () => {
  seed = seedOrg("runs");
  workspaceId = `ws-${seed.suffix}`;
  workspacePath = `/api/v2/workspaces/${workspaceId}`;
  await persistSeed(seed);
  await db.insert(workspaces).values({ id: workspaceId, name: "network", orgId: seed.orgId, autoApply: false });
});
afterEach(() => cleanupSeed(seed));

async function uploadConfiguration() {
  const config = await request(`${workspacePath}/configuration-versions`, {
    method: "POST",
    headers: jsonHeaders(seed.token),
    body: JSON.stringify({
      data: { type: "configuration-versions", attributes: { "auto-queue-runs": false, speculative: false } },
    }),
  });
  const { id, attributes } = await expectSuccessResponse(config, 201, "configuration-versions");
  const upload = await request(String(attributes["upload-url"]), {
    method: "PUT",
    headers: { Authorization: `Bearer ${seed.token}`, "Content-Type": "application/octet-stream" },
    body: validTarGzip("terraform {}"),
  });
  expect(upload.status).toBe(200);
  return id;
}

const create = (attributes: Record<string, unknown> = {}, token = seed.token, path = "/api/v2/runs") =>
  request(path, {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify({
      data: {
        type: "runs",
        attributes,
        relationships: { workspace: { data: { id: workspaceId, type: "workspaces" } } },
      },
    }),
  });
const read = async (path: string) => {
  const response = await request(path, { headers: jsonHeaders(seed.token) });
  expect(response.status, path).toBe(200);
  return response.json();
};
const stored = (id: string) => db.query.runs.findFirst({ where: eq(runs.id, id) });
const history = () => db.query.runs.findMany({ where: eq(runs.workspaceId, workspaceId) });

describe("run submission", () => {
  it("queues the uploaded configuration and returns its creator in both detail and history", async () => {
    const configurationVersionId = await uploadConfiguration();
    const message = "Review subnet changes";
    const created = await expectSuccessResponse(await create({ message, "auto-apply": true }), 201, "runs");
    expect(created.attributes).toMatchObject({
      status: "pending",
      message,
      "auto-apply": true,
      actions: { "is-force-cancelable": false },
      permissions: { "can-force-cancel": false },
    });
    expect(await stored(created.id)).toMatchObject({ status: "pending", autoApply: true, configurationVersionId });

    const detail = await read(`/api/v2/runs/${created.id}`);
    expect(detail.data.attributes["has-recovery-state"]).toBe(false);
    const list = await read(`${workspacePath}/runs`);
    expect(list.data).toHaveLength(1);
    const creator = { type: "users", id: seed.userId };
    for (const [run, included] of [
      [detail.data, detail.included],
      [list.data[0], list.included],
    ]) {
      expect(run).toMatchObject({ id: created.id, relationships: { "created-by": { data: creator } } });
      expect(included).toContainEqual(
        expect.objectContaining({
          ...creator,
          attributes: expect.objectContaining({
            username: seed.username,
            "avatar-url": expect.stringMatching(/^\/api\/v2\/avatars\/[0-9a-f]{64}$/),
          }),
        }),
      );
    }
  });

  it("blocks destroy plans on both routes until the owner enables them", async () => {
    await uploadConfiguration();
    const destroy = { "is-destroy": true, message: "Retire environment" };
    await db.update(workspaces).set({ allowDestroyPlan: false }).where(eq(workspaces.id, workspaceId));
    for (const path of ["/api/v2/runs", `${workspacePath}/runs`]) {
      const response = await create(destroy, seed.token, path);
      expect(response.status).toBe(422);
      expect((await response.json()).errors).toMatchObject([
        { status: "422", title: "Unprocessable Entity", detail: "Destroy plans are disabled for this workspace" },
      ]);
    }
    expect(await history()).toEqual([]);
    await db.update(workspaces).set({ allowDestroyPlan: true }).where(eq(workspaces.id, workspaceId));
    const run = await expectSuccessResponse(await create(destroy), 201, "runs");
    expect(run.attributes["is-destroy"]).toBe(true);
    expect(await stored(run.id)).toMatchObject({ isDestroy: true });
  });

  it("rejects malformed inputs before queueing, and keeps valid indexed targets and replacements intact", async () => {
    await uploadConfiguration();
    for (const variables of [
      [{ key: "foo" }],
      [{ value: "bar" }],
      [{ key: "foo", value: "bar" }, "not-an-object"],
      [{ key: "foo", value: "bar" }, null],
      [{ key: "", value: "bar" }],
      [{ key: "-malicious", value: "bar" }],
      [{ key: "foo", value: "bar\nevil" }],
    ]) {
      await expectErrorResponse(await create({ variables }), 422);
    }
    for (const attributes of [
      { "target-addrs": ["-auto-approve"] },
      { "target-addrs": ["aws_instance.foo bar"] },
      { "target-addrs": ["aws_instance.foo\nbar"] },
      { "target-addrs": "not-an-array" },
      { "replace-addrs": ["--flag"] },
    ]) {
      await expectErrorResponse(await create(attributes), 422);
    }
    expect(await history()).toEqual([]);
    const variables = [{ key: "region", value: "us-east-1" }];
    const replaceAddrs = ['aws_instance.web["example"]'];
    const targetAddrs = ["aws_instance.example", ...replaceAddrs];
    const response = await create({ variables, "target-addrs": targetAddrs, "replace-addrs": replaceAddrs });
    const run = await expectSuccessResponse(response, 201, "runs");
    expect(await stored(run.id)).toMatchObject({ variables, targetAddrs, replaceAddrs });
  });

  it("keeps sensitive input out of the public run and stored plaintext, and backfills legacy rows once", async () => {
    await uploadConfiguration();
    const secret = "run-canary-" + crypto.randomUUID();
    const variables = [{ key: "credential", value: secret, sensitive: true }];
    const response = await create({ variables });
    expect(response.status).toBe(201);
    const document = await response.json();
    const id = document.data.id;
    for (const body of [document, await read(`/api/v2/runs/${id}`), await read(`${workspacePath}/runs`)]) {
      expect(JSON.stringify(body)).not.toContain(secret);
      expect(JSON.stringify(body)).not.toContain("valueEncrypted");
      const data = Array.isArray(body.data) ? body.data[0] : body.data;
      expect(data).toMatchObject({
        id,
        attributes: { variables: [{ key: "credential", value: "******", sensitive: true }] },
      });
    }
    const encrypted = async () => {
      const saved = (await stored(id))?.variables;
      expect(JSON.stringify(saved)).not.toContain(secret);
      expect(normalizeRunVariables(saved)).toMatchObject(variables);
      return saved;
    };
    await encrypted();
    // The original database format stored the value in the clear. Rehearse
    // both an upgrade and a second invocation on the same isolated database.
    await db.update(runs).set({ variables }).where(eq(runs.id, id));
    let upgraded;
    for (const changed of [1, 0]) {
      const child = Bun.spawn([process.execPath, "--no-env-file", "run", "scripts/encrypt-run-variables.ts"], {
        env: { ...process.env, DATABASE_URL: databaseUrl, STORAGE_DIR: storageDir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(stdout + stderr).not.toContain(secret);
      expect(exitCode, stderr).toBe(0);
      expect(stdout).toContain(`Encrypted sensitive variables in ${changed} run records.`);
      const current = await encrypted();
      if (changed === 1) upgraded = current;
      else expect(current).toEqual(upgraded);
    }
    expect(() => normalizeRunVariables([{ key: "bad", value: "", sensitive: true, valueEncrypted: "broken" }])).toThrow(
      "Invalid encrypted run variable",
    );
  });

  it("suppresses the default auto-apply for planners and rejects an explicit override", async () => {
    await db.update(workspaces).set({ autoApply: true }).where(eq(workspaces.id, workspaceId));
    await uploadConfiguration();
    const teamId = `team-${seed.suffix}`;
    const token = crypto.randomUUID();
    await db.insert(teams).values({ id: teamId, orgId: seed.orgId, name: "Reviewers" });
    await db.insert(teamWorkspaces).values({ id: crypto.randomUUID(), teamId, workspaceId, access: "plan" });
    await db.insert(apiTokens).values({ id: crypto.randomUUID(), token: hashAuthenticationToken(token), teamId });

    await expectErrorResponse(await create({ "auto-apply": true }, token), 403);
    expect(await history()).toEqual([]);
    const review = await expectSuccessResponse(await create({}, token), 201, "runs");
    expect(review.attributes["auto-apply"]).toBe(false);
    expect(review.attributes["auto-apply-warning"]).toContain("apply permission");
    expect((await stored(review.id))?.autoApply).toBe(false);
    const owner = await expectSuccessResponse(await create(), 201, "runs");
    expect(owner.attributes["auto-apply"]).toBe(true);
    expect(owner.attributes).not.toHaveProperty("auto-apply-warning");
    expect((await stored(owner.id))?.autoApply).toBe(true);
  });

  // Regression: fb375b4
  it.each([
    [null, null, "terraform"],
    [null, "terraform", "terraform"],
    [null, "tofu", "tofu"],
    ["terraform", null, "terraform"],
    ["terraform", "terraform", "terraform"],
    ["terraform", "tofu", "terraform"],
    ["tofu", null, "tofu"],
    ["tofu", "terraform", "tofu"],
    ["tofu", "tofu", "tofu"],
  ] as const)(
    "pins workspace %s with organization default %s to %s on the first run",
    async (workspace, org, expected) => {
      await db.update(organizations).set({ defaultIacBinary: org }).where(eq(organizations.id, seed.orgId));
      await db.update(workspaces).set({ iacBinary: workspace }).where(eq(workspaces.id, workspaceId));
      await uploadConfiguration();
      await expectSuccessResponse(await create(), 201, "runs");
      expect((await db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) }))?.iacBinary).toBe(
        expected,
      );
    },
  );
});

it("orders run history by time or status and keeps equal timestamps stable across pages", async () => {
  const now = Date.now();
  const id = (n: number) => `run-${seed.suffix}-${n}`;
  await db.insert(runs).values([
    { workspaceId, id: id(1), status: "errored", createdAt: now - 3000 },
    { workspaceId, id: id(2), status: "applied", createdAt: now - 2000 },
    { workspaceId, id: id(3), status: "applied", createdAt: now - 2000 },
    { workspaceId, id: id(4), status: "applied", createdAt: now - 1000 },
    { workspaceId, id: id(5), status: "pending", createdAt: now },
  ]);
  const ordered = async (query: string) => {
    const { data } = await read(`${workspacePath}/runs${query}`);
    return data.map((run: { id: string }) => run.id);
  };
  for (const query of ["", "?sort=-created-at", "?sort=message"]) {
    expect(await ordered(query), query).toEqual([5, 4, 3, 2, 1].map(id));
  }
  expect(await ordered("?sort=created-at")).toEqual([1, 3, 2, 4, 5].map(id));
  expect(await ordered("?sort=status")).toEqual([4, 3, 2, 1, 5].map(id));
  expect(await ordered("?sort=-status")).toEqual([5, 1, 4, 3, 2].map(id));
  expect(await ordered("?sort=status&page[size]=2&page[number]=1")).toEqual([4, 3].map(id));
  expect(await ordered("?sort=status&page[size]=2&page[number]=2")).toEqual([2, 1].map(id));
});

describe("force execution", () => {
  const queue = async (blockers: { status: string; planOnly?: boolean; savePlan?: boolean }[]) => {
    const configurationVersionId = await uploadConfiguration();
    const rows = blockers.map((blocker, index) => ({
      ...blocker,
      id: `run-${seed.suffix}-${index}`,
      workspaceId,
      configurationVersionId,
      createdAt: Date.now() - (blockers.length - index) * 1000,
    }));
    await db.insert(runs).values(rows);
    const pending = await expectSuccessResponse(await create(), 201, "runs");
    const response = await request(`/api/v2/runs/${pending.id}/actions/force-execute`, {
      method: "POST",
      headers: jsonHeaders(seed.token),
    });
    expect((await stored(pending.id))?.status).toBe("pending");
    return { response, blockers: rows };
  };

  // Regression: 48a4649
  it.each([
    "fetching",
    "fetching_completed",
    "pre_plan_running",
    "pre_plan_completed",
    "queuing",
    "plan_queued",
    "planning",
    "cost_estimating",
    "cost_estimated",
    "policy_checking",
    "policy_override",
    "policy_checked",
    "post_plan_running",
    "post_plan_completed",
    "confirmed",
    "apply_queued",
    "applying",
  ])("stops the run holding the queue in %s", async (status) => {
    const { response, blockers } = await queue([{ status }]);
    expect(response.status).toBe(202);
    expect((await stored(blockers[0]!.id))?.status).toBe("force_canceled");
  });

  it("clears all active blockers while leaving speculative and saved plans alone", async () => {
    const { response, blockers } = await queue([
      { status: "planning" },
      { status: "fetching" },
      { status: "planning", planOnly: true },
      { status: "planned", planOnly: true },
      { status: "planning", savePlan: true },
      { status: "planned_and_saved", savePlan: true },
    ]);
    expect(response.status).toBe(202);
    const statuses = new Map((await history()).map(({ id, status }) => [id, status]));
    expect(blockers.map(({ id }) => statuses.get(id))).toEqual([
      "force_canceled",
      "force_canceled",
      "planning",
      "planned",
      "planning",
      "planned_and_saved",
    ]);
  });

  it.each(["planned", "policy_soft_failed"])(
    "names the %s run to discard before canceling any active run",
    async (status) => {
      const { response, blockers } = await queue([{ status: "fetching" }, { status }]);
      expect(response.status).toBe(409);
      const { detail } = (await response.json()).errors[0];
      expect(detail).toContain("discard");
      expect(detail).toContain(blockers[1]!.id);
      for (const blocker of blockers) expect((await stored(blocker.id))?.status).toBe(blocker.status);
    },
  );
});
