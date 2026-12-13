import { buildStateSummary } from "../../src/lib/state-summary";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { storageDir } from "../../src/db/driver";
import { desc, eq } from "drizzle-orm";
import { db } from "../../src/db";
import { auditLogs, runs, stateOutputIndex, stateVersions, workspaces } from "../../src/db/schema";
import {
  cleanupSeed,
  expectSuccessResponse,
  jsonHeaders,
  type OrgSeed,
  type JsonApiResource,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

describe("state-version serial safety", () => {
  let seed: OrgSeed;
  let workspaceId: string;
  let runId: string;
  let headers: Record<string, string>;
  let originalId: string;
  let capture: string;

  const expectedIndex = (stateVersionId: string) => [
    {
      outputId: `wsout-${createHash("sha256").update(`${stateVersionId}\0restored`).digest("hex")}`,
      stateVersionId,
      workspaceId,
      name: "restored",
    },
  ];

  const stateForSerial = (serial: number): string =>
    JSON.stringify({
      version: 4,
      serial,
      lineage: "serial-safety-lineage",
      resources: [],
      outputs: { restored: { value: serial, type: "number", sensitive: false } },
      large_number: "9007199254740993",
    }).replace('"9007199254740993"', "9007199254740993");

  const createStateVersion = async (
    serial: number,
    options: Readonly<{ runId?: string; state?: string }> = {},
  ): Promise<Response> => {
    const attributes: Record<string, unknown> = { serial };
    if (options.state !== undefined) {
      attributes["state"] = options.state;
      attributes["md5"] = createHash("md5").update(options.state).digest("hex").toUpperCase();
    }
    const data: Record<string, unknown> = { type: "state-versions", attributes };
    if (options.runId !== undefined) {
      data["relationships"] = { run: { data: { type: "runs", id: options.runId } } };
    }
    return request(`/api/v2/workspaces/${workspaceId}/state-versions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ data }),
    });
  };

  beforeEach(async () => {
    seed = seedOrg("state-serial-safety");
    workspaceId = `workspace-${seed.suffix}`;
    runId = `run-${seed.suffix}`;
    headers = jsonHeaders(seed.token);
    capture = join(storageDir, "recovery", runId);
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: "state-serial", orgId: seed.orgId });
    await db.insert(runs).values({ id: runId, workspaceId, status: "planned", createdAt: Date.now() });
    const lock = await request(`/api/v2/workspaces/${workspaceId}/actions/lock`, { method: "POST", headers });
    expect(lock.status).toBe(200);
    const initial = await expectSuccessResponse(
      await createStateVersion(1, { state: stateForSerial(1) }),
      201,
      "state-versions",
    );
    expect(initial.attributes["serial"]).toBe(1);
    originalId = initial.id;
  });

  afterEach(async () => {
    await rm(capture, { recursive: true, force: true });
    await cleanupSeed(seed);
  });

  const reserve = async (serial: number) =>
    expectSuccessResponse(await createStateVersion(serial), 201, "state-versions");
  const history = () =>
    db.query.stateVersions.findMany({
      where: eq(stateVersions.workspaceId, workspaceId),
      orderBy: [stateVersions.serial],
    });
  const expire = (id: string) =>
    db
      .update(stateVersions)
      .set({ uploadExpiresAt: Date.now() - 1 })
      .where(eq(stateVersions.id, id));
  const upload = (id: string, body: string, endpoint = "upload") =>
    request(`/api/v2/state-versions/${id}/${endpoint}`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body,
    });
  async function expectAudit(id: string, serial: number, reason: string) {
    const audit = await db.query.auditLogs.findFirst({
      where: eq(auditLogs.resourceId, id),
      orderBy: [desc(auditLogs.createdAt), desc(auditLogs.id)],
    });
    expect(audit?.details).toMatchObject({ workspaceId, serial, reason });
  }

  const modes = ["workspace", "version", "recovery"] as const;
  type Mode = (typeof modes)[number];
  const promote = (mode: Mode) => {
    if (mode === "recovery") return request(`/api/v2/runs/${runId}/actions/recover-state`, { method: "POST", headers });
    const workspace = mode === "workspace";
    return request(
      workspace
        ? `/api/v2/workspaces/${workspaceId}/state-versions`
        : `/api/v2/state-versions/${originalId}/actions/rollback`,
      {
        method: workspace ? "PATCH" : "POST",
        headers,
        body: JSON.stringify({
          data: { relationships: { "rollback-state-version": { data: { id: originalId, type: "state-versions" } } } },
        }),
      },
    );
  };
  async function writeCapture(serial: number) {
    await mkdir(capture, { recursive: true });
    await writeFile(join(capture, "terraform.tfstate"), stateForSerial(serial));
    await writeFile(join(capture, ".recovered"), "complete");
  }

  async function expectCommitted(resource: JsonApiResource, serial: number) {
    expect(resource.attributes["serial"]).toBe(serial);
    const download = await request(`/api/v2/state-versions/${resource.id}/download`, { headers });
    expect(download.status).toBe(200);
    const text = await download.text();
    expect(text).toContain('"large_number":9007199254740993');
    expect(JSON.parse(text)).toMatchObject({ serial, lineage: "serial-safety-lineage" });
    const committed = await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, resource.id) });
    const summary = buildStateSummary(text);
    expect(committed).toMatchObject({ serial, status: "finalized", uploadSha256: summary.digest });
    expect(JSON.parse(committed!.stateSummary!)).toEqual(summary);
    const index = await db.query.stateOutputIndex.findMany({ where: eq(stateOutputIndex.stateVersionId, resource.id) });
    expect(index.map(({ createdAt: _, ...row }) => row)).toEqual(expectedIndex(resource.id));
  }

  // Regression: 32ea21d
  it("rejects lower and equal serials from a related run in both upload modes", async () => {
    for (const serial of [0, 1]) {
      const state = stateForSerial(serial);
      for (const options of [{ runId }, { state, runId }]) {
        const stale = await createStateVersion(serial, options);
        expect(stale.status).toBe(409);
        expect((await stale.json()).errors[0].detail).toContain("serial must advance");
      }
    }
    expect(await db.query.stateVersions.findMany({ where: eq(stateVersions.workspaceId, workspaceId) })).toHaveLength(
      1,
    );
  });

  // Regression: 70da5e9
  it("checks all lock fields before accepting inline or deferred writes, even with a related run", async () => {
    const lock = await db.query.workspaces.findFirst({
      where: eq(workspaces.id, workspaceId),
      columns: { locked: true, lockOwnerType: true, lockOwnerId: true },
    });
    if (!lock) throw new Error("Missing workspace");
    try {
      for (const [changed, options] of [
        [{ locked: false }, { runId }],
        [{ lockOwnerType: "team" }, { runId, state: stateForSerial(2) }],
        [{ lockOwnerId: "other-user" }, { runId }],
      ] as const) {
        await db
          .update(workspaces)
          .set({ ...lock, ...changed })
          .where(eq(workspaces.id, workspaceId));
        const response = await createStateVersion(2, options);
        expect(response.status).toBe(409);
        expect((await response.json()).errors[0].detail).toContain("locked by the caller");
      }
    } finally {
      await db.update(workspaces).set(lock).where(eq(workspaces.id, workspaceId));
    }
  });

  it("keeps pending serials reserved across duplicate requests and invalid state envelopes", async () => {
    const pending = await reserve(2);
    expect(pending.attributes["serial"]).toBe(2);
    const duplicate = await createStateVersion(2, { runId });
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).errors[0].detail).toContain("serial must advance");
    for (const serial of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect((await createStateVersion(serial)).status).toBe(422);
    }
    for (const state of ['{"foo":"bar"}', '{"version":4,"serial":3,"resources":[]}', "[]"]) {
      expect((await createStateVersion(3, { state })).status).toBe(400);
    }
    expect((await history()).map((row) => row.id)).toEqual([originalId, pending.id]);
  });

  it("both rollback routes skip pending serials and update raw bytes, metadata and indexes together", async () => {
    await reserve(2);
    const pending = await reserve(3);
    expect((await upload(pending.id, stateForSerial(4))).status).toBe(422);
    expect((await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, pending.id) }))?.status).toBe(
      "pending",
    );
    for (const [mode, serial] of [
      ["version", 4],
      ["workspace", 5],
    ] as const) {
      const resource = await expectSuccessResponse(await promote(mode), 201, "state-versions");
      await expectCommitted(resource, serial);
      const json = await request(`/api/v2/state-versions/${resource.id}/json-download`, { headers });
      expect((await json.json()).serial).toBe(serial);
    }
  });

  it("rejects checksum and lineage substitutions then accepts the originally reserved bytes", async () => {
    const raw = stateForSerial(2);
    const reservation = await request(`/api/v2/workspaces/${workspaceId}/state-versions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        data: {
          type: "state-versions",
          attributes: { serial: 2, lineage: "serial-safety-lineage", md5: createHash("md5").update(raw).digest("hex") },
        },
      }),
    });
    expect(reservation.status).toBe(201);
    const id = (await reservation.json()).data.id;
    for (const body of [raw + " ", raw.replace("serial-safety-lineage", "wrong-lineage"), raw]) {
      expect((await upload(id, body)).status).toBe(body === raw ? 200 : 422);
    }
    const committed = await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, id) });
    expect((await upload(id, raw)).status).toBe(200);
    expect((await upload(id, raw + " ")).status).toBe(409);
    expect(await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, id) })).toEqual(committed);
  });

  it("promotes a recovery capture at the current serial to the next serial", async () => {
    await writeCapture(1);
    const resource = await expectSuccessResponse(await promote("recovery"), 201, "state-versions");
    await expectCommitted(resource, 2);
  });

  it("reuses expired serials while protecting finalized bytes across a subsequent lock handoff", async () => {
    const old = await reserve(2);
    await expire(old.id);
    for (const endpoint of ["upload", "json-upload", "json-outputs-upload"]) {
      expect((await upload(old.id, stateForSerial(2), endpoint)).status).toBe(409);
    }
    const replacement = await reserve(2);
    expect(replacement.id).not.toBe(old.id);
    expect((await upload(old.id, stateForSerial(2))).status).toBe(404);
    expect((await upload(replacement.id, stateForSerial(2))).status).toBe(200);
    const pending = await reserve(3);
    const oldUrl = pending.attributes["hosted-state-upload-url"] as string;
    for (const action of ["unlock", "lock"]) {
      expect(
        (await request(`/api/v2/workspaces/${workspaceId}/actions/${action}`, { method: "POST", headers })).status,
      ).toBe(200);
    }
    expect((await request(oldUrl, { method: "PUT", body: stateForSerial(3) })).status).toBe(404);
    expect((await createStateVersion(3, { state: stateForSerial(3) })).status).toBe(201);
    expect((await history()).map(({ serial, status }) => [serial, status])).toEqual([
      [1, "finalized"],
      [2, "finalized"],
      [3, "finalized"],
    ]);
    expect(await (await request(`/api/v2/state-versions/${replacement.id}/download`, { headers })).text()).toBe(
      stateForSerial(2),
    );
  });

  it("audits discarded and superseded reservations and frees their serials", async () => {
    const discarded = await reserve(2);
    expect((await request(`/api/v2/state-versions/${discarded.id}`, { method: "DELETE", headers })).status).toBe(204);
    await expectAudit(discarded.id, 2, "discarded");
    expect((await createStateVersion(2, { state: stateForSerial(2) })).status).toBe(201);

    const pending = await reserve(3);
    const workspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    await db
      .update(workspaces)
      .set({ lockedAt: (workspace?.lockedAt ?? Date.now()) + 1 })
      .where(eq(workspaces.id, workspaceId));
    const oldUrl = pending.attributes["hosted-state-upload-url"] as string;
    expect((await request(oldUrl, { method: "PUT", body: stateForSerial(3) })).status).toBe(409);
    expect((await createStateVersion(3, { state: stateForSerial(3) })).status).toBe(201);
    await expectAudit(pending.id, 3, "lock-changed");
  });

  it("prunes expired reservations before each rollback and recovery serial allocation", async () => {
    for (const [index, mode] of modes.entries()) {
      const next = index + 2;
      const pending = await reserve(next);
      await expire(pending.id);
      if (mode === "recovery") await writeCapture(next);
      const resource = await expectSuccessResponse(await promote(mode), 201, "state-versions");
      expect(resource.attributes["serial"]).toBe(next);
      expect(await db.query.stateVersions.findFirst({ where: eq(stateVersions.id, pending.id) })).toBeUndefined();
      await expectAudit(pending.id, next, "upload-expired");
    }
  });

  it("rejects every promotion if lock ownership changes after authorization", async () => {
    for (const mode of modes) {
      const before = await history();
      const workspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
      if (mode === "recovery") await writeCapture(2);
      const transaction = db.transaction.bind(db);
      // Promotion routes await transactions on both database drivers.
      const handoff = spyOn(db, "transaction").mockImplementationOnce((async (callback, ...options) => {
        await db
          .update(workspaces)
          .set({ lockedAt: workspace!.lockedAt! + 1 })
          .where(eq(workspaces.id, workspaceId));
        return transaction(callback, ...options);
      }) as typeof db.transaction);
      try {
        const response = await promote(mode);
        expect(response.status).toBe(409);
        expect((await response.json()).errors[0].detail).toContain("before promotion");
        expect(await history()).toEqual(before);
        if (mode === "recovery") expect(await Bun.file(join(capture, "terraform.tfstate")).exists()).toBe(true);
      } finally {
        handoff.mockRestore();
      }
    }
  });
});
