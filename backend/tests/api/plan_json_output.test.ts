import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { apiTokens, runs, teams, teamWorkspaces, workspaces } from "../../src/db/schema";
import { writePlanJsonArtifact } from "../../src/lib/plan-json";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { cleanupSeed, persistSeed, request, seedOrg } from "./compat_contract_helpers";

describe("plan JSON output", () => {
  const seed = seedOrg("planjson");
  const workspaceId = `ws-${seed.suffix}`;
  const secret = `private-${seed.suffix}`;
  const artifact = {
    format_version: "1.2",
    terraform_version: "1.9.8",
    variables: { password: { value: secret } },
    resource_changes: [
      {
        address: "terraform_data.example",
        type: "terraform_data",
        change: {
          actions: ["create"],
          before: null,
          after: { input: { label: "home", password: secret } },
          after_sensitive: { input: { password: true } },
        },
      },
    ],
  };
  const read = (id: string, token: string, redacted = false) =>
    request(`/api/v2/plans/plan-${id}/json-output${redacted ? "-redacted" : ""}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
  const verifyOutput = async (id: string, token: string, redacted: boolean) => {
    const response = await read(id, token, redacted);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^application\/json(?:;|$)/);
    const text = await response.text();
    if (!redacted) {
      expect(JSON.parse(text)).toEqual(artifact);
      return;
    }
    expect(text).not.toContain(secret);
    expect(JSON.parse(text)).toMatchObject({
      resource_changes: [
        { address: "terraform_data.example", change: { after: { input: { label: "home", password: null } } } },
      ],
    });
  };

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: "plan-json", orgId: seed.orgId });
  });
  afterAll(() => cleanupSeed(seed));

  it("distinguishes a pending plan, an available artifact and a completed run missing its artifact", async () => {
    const pending = `run-pending-${seed.suffix}`;
    const missing = `run-missing-${seed.suffix}`;
    await db.insert(runs).values([
      { id: pending, workspaceId, status: "pending", createdAt: Date.now() },
      { id: missing, workspaceId, status: "planned", createdAt: Date.now() },
    ]);
    for (const redacted of [false, true]) {
      const waiting = await read(pending, seed.token, redacted);
      expect(waiting.status).toBe(204);
      expect(await waiting.text()).toBe("");
      const terminal = await read(missing, seed.token, redacted);
      expect(terminal.status).toBe(404);
      expect((await terminal.json()).errors[0].status).toBe("404");
    }
    // The artifact can arrive before the worker's final status update.
    await writePlanJsonArtifact(pending, artifact);
    await verifyOutput(pending, seed.token, true);
    await db.update(runs).set({ status: "planned" }).where(eq(runs.id, pending));
    await verifyOutput(pending, seed.token, false);
    await verifyOutput(pending, seed.token, true);
  });

  it("keeps raw plan secrets behind state-read and redacted changes behind run-read (#577)", async () => {
    const id = `run-access-${seed.suffix}`;
    await db.insert(runs).values({ id, workspaceId, status: "planned", createdAt: Date.now() });
    await writePlanJsonArtifact(id, artifact);
    for (const access of ["read", "admin", "custom"]) {
      const teamId = `team-${access}-${seed.suffix}`;
      const token = `token-${teamId}`;
      await db.insert(teams).values({ id: teamId, orgId: seed.orgId, name: access });
      await db.insert(teamWorkspaces).values({
        id: `tw-${teamId}`,
        teamId,
        workspaceId,
        access,
        permissions: access === "custom" ? { runs: "read", variables: "none", "state-versions": "none" } : null,
      });
      await db.insert(apiTokens).values({ id: `tok-${teamId}`, token: hashAuthenticationToken(token), teamId });
      if (access === "custom") expect((await read(id, token)).status).toBe(404);
      else await verifyOutput(id, token, false);
      await verifyOutput(id, token, true);
    }
    const foreign = seedOrg("planjson-foreign");
    await persistSeed(foreign);
    try {
      for (const redacted of [false, true]) expect((await read(id, foreign.token, redacted)).status).toBe(404);
    } finally {
      await cleanupSeed(foreign);
    }
  });
});
