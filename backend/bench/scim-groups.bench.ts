// bun run bench/scim-groups.bench.ts [--json results.json]
// Time each authenticated SCIM PATCH against a fresh, equally populated group.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { report, suite } from "./harness";

const root = await mkdtemp(join(tmpdir(), "terrence-scim-bench-"));
process.env["DATABASE_URL"] = `file:${join(root, "bench.db")}`;
process.env["STORAGE_DIR"] = join(root, "storage");
process.env.NODE_ENV = "test";
process.env["TERRENCE_DISABLE_WORKER"] = "1";

try {
  const { db, closeDatabase } = await import("../src/db");
  const { app } = await import("../src/app");
  const {
    users,
    scimUserIdentities,
    scimGroups,
    scimGroupMemberships,
    scimTokens,
    scimSettings,
    organizations,
    organizationMemberships,
    teams,
    teamScimGroupMappings,
    teamMemberships,
  } = await import("../src/db/schema");
  const { hashAuthenticationToken } = await import("../src/lib/token-service");
  const token = `scim-${crypto.randomUUID()}`;
  await db.insert(scimSettings).values({ id: "scim", enabled: true });
  await db.insert(scimTokens).values({
    id: "bench-token",
    tokenHash: hashAuthenticationToken(token),
    expiresAt: Date.now() + 3_600_000,
  });

  const ids = Array.from({ length: 4000 }, (_, i) => `scimuser-${i}`);
  for (let start = 0; start < ids.length; start += 500) {
    const batch = ids.slice(start, start + 500);
    await db.insert(users).values(batch.map((id) => ({ id: `user-${id}`, username: id, passwordHash: "unused" })));
    await db.insert(scimUserIdentities).values(batch.map((id) => ({ id, userId: `user-${id}`, username: id })));
  }

  const iterations = 9;
  for (const [size, removals, mapped] of [
    [4000, 3800, false],
    [2000, 5, false],
    [4000, 4000, false],
    [2000, 5, true],
  ] as const) {
    const members = ids.slice(0, size);
    const remaining = new Set(members.slice(removals));
    const value = members.slice(0, removals).map((id) => ({ value: id }));
    const body = JSON.stringify({
      schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
      Operations: [{ op: "remove", path: "members", value }],
    });
    // Include three warmups from harness.ts. Fixture creation is never timed.
    const groups = Array.from({ length: iterations + 3 }, (_, i) => `scimgroup-${removals}-${mapped}-${i}`);
    await db.insert(scimGroups).values(groups.map((id) => ({ id, name: id })));
    const orgId = "org-bench";
    if (mapped) {
      await db.insert(organizations).values({ id: orgId, name: "scim-bench" });
      await db
        .insert(organizationMemberships)
        .values(members.map((id) => ({ id: `om-${id}`, userId: `user-${id}`, orgId })));
    }
    for (const groupId of groups) {
      await db
        .insert(scimGroupMemberships)
        .values(members.map((scimUserId) => ({ id: `${groupId}-${scimUserId}`, groupId, scimUserId })));
      if (mapped) {
        const teamId = `team-${groupId}`;
        await db.insert(teams).values({ id: teamId, name: teamId, orgId });
        await db.insert(teamScimGroupMappings).values({ teamId, scimGroupId: groupId });
        await db
          .insert(teamMemberships)
          .values(members.map((id) => ({ id: `${teamId}-${id}`, userId: `user-${id}`, teamId, ssoSource: "scim" })));
      }
    }

    let nextGroup = 0;
    await suite(
      "PATCH /scim/v2/Groups/:id",
      {
        [`remove ${removals} of ${size}${mapped ? " (mapped team)" : ""}`]: async () => {
          const groupId = groups[nextGroup++];
          const response = await app.handle(
            new Request(`http://localhost/scim/v2/Groups/${groupId}`, {
              method: "PATCH",
              headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/scim+json" },
              body,
            }),
          );
          if (response.status !== 200) throw new Error(`SCIM PATCH ${response.status}: ${await response.text()}`);
          const result = (await response.json()) as { members: { value: string }[] };
          const actual = new Set(result.members.map((member) => member.value));
          if (result.members.length !== remaining.size || !remaining.isSubsetOf(actual)) {
            throw new Error(`Unexpected membership after patching ${groupId}`);
          }
        },
      },
      iterations,
    );
    if (mapped) {
      const expected = new Set([...remaining].map((id) => `user-${id}`));
      for (const groupId of groups) {
        const rows = await db
          .select()
          .from(teamMemberships)
          .where(eq(teamMemberships.teamId, `team-${groupId}`));
        if (
          rows.length !== expected.size ||
          rows.some((row) => row.ssoSource !== "scim" || !expected.has(row.userId))
        ) {
          throw new Error(`Unexpected team membership after patching ${groupId}`);
        }
      }
    }
  }

  report();
  await closeDatabase();
} finally {
  await rm(root, { recursive: true, force: true });
}
process.exit(0);
