import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { organizations, stateOutputIndex, stateVersions, workspaces } from "../../src/db/schema";
import { commitStateVersion } from "../../src/lib/commands/state-version";
import { decodeStatePayload } from "../../src/lib/validation";

const orgId = `command-org-${crypto.randomUUID()}`;
const workspaceId = `command-workspace-${crypto.randomUUID()}`;

function state(serial: number, answer = 42): string {
  return JSON.stringify({
    version: 4,
    serial,
    lineage: "command-lineage",
    terraform_version: "1.9.0",
    resources: [],
    outputs: { answer: { value: answer, type: "number", sensitive: false } },
  });
}

async function reserve(serial: number, uploadExpiresAt = Date.now() + 60_000): Promise<string> {
  const id = `state-version-${crypto.randomUUID()}`;
  await db
    .insert(stateVersions)
    .values({ id, workspaceId, serial, status: "pending", uploadExpiresAt, createdAt: Date.now() });
  return id;
}

async function readVersion(id: string) {
  return db.query.stateVersions.findFirst({ where: eq(stateVersions.id, id) });
}

describe("commitStateVersion", () => {
  beforeAll(async () => {
    await db.insert(organizations).values({ id: orgId, name: orgId });
    await db.insert(workspaces).values({ id: workspaceId, name: workspaceId, orgId });
  });

  afterAll(async () => {
    await db.delete(stateVersions).where(eq(stateVersions.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  });

  it("keeps the newer upload and its output index through retries and a late older upload", async () => {
    const older = await reserve(1);
    const stateVersionId = await reserve(2);
    const rawState = state(2);
    expect(await commitStateVersion({ stateVersionId, rawState })).toEqual({ kind: "committed", stateVersionId });
    expect(await commitStateVersion({ stateVersionId, rawState })).toEqual({
      kind: "already-committed",
      stateVersionId,
    });

    for (const attempt of [
      { stateVersionId, rawState: state(2, 43) },
      { stateVersionId: older, rawState: state(1) },
    ]) {
      expect(await commitStateVersion(attempt)).toMatchObject({ kind: "conflict", reason: "content-already-uploaded" });
    }

    const committed = await readVersion(stateVersionId);
    expect(committed?.status).toBe("finalized");
    expect(committed?.uploadSha256).toBe(createHash("sha256").update(rawState).digest("hex"));
    expect(decodeStatePayload(committed?.statePayload ?? "")).toBe(rawState);
    expect(await readVersion(older)).toMatchObject({ status: "pending", statePayload: null });
    expect(
      await db
        .select({ stateVersionId: stateOutputIndex.stateVersionId, name: stateOutputIndex.name })
        .from(stateOutputIndex)
        .where(eq(stateOutputIndex.workspaceId, workspaceId)),
    ).toEqual([{ stateVersionId, name: "answer" }]);
  });

  it("leaves malformed and expired uploads uncommitted", async () => {
    const malformedId = await reserve(3);
    expect(await commitStateVersion({ stateVersionId: malformedId, rawState: "not-json" })).toMatchObject({
      kind: "invalid",
      reason: "state-payload",
    });
    expect(await readVersion(malformedId)).toMatchObject({ status: "pending", statePayload: null });

    const expiresAt = Date.now() + 60_000;
    const expiredId = await reserve(4, expiresAt);
    expect(await commitStateVersion({ stateVersionId: expiredId, rawState: state(4), now: expiresAt })).toMatchObject({
      kind: "conflict",
      reason: "reservation-obsolete",
    });
    expect(await readVersion(expiredId)).toMatchObject({ status: "pending", statePayload: null });
  });
});
