/** Run with bun run bench/admin-queue.ts from backend. No live database required. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, report } from "./harness";

const temp = await mkdtemp(join(tmpdir(), "terrence-queue-"));
process.env.DATABASE_URL = `file:${join(temp, "queue.db")}`;
process.env.STORAGE_DIR = join(temp, "storage");
process.env.NODE_ENV = "test";
process.env.TERRENCE_DISABLE_WORKER = "1";
process.env.TERRENCE_ALLOWED_HOSTS = "terrence.test";
process.env.TERRENCE_QUERY_COUNT = "1";
process.env.LOG_LEVEL = "error";

try {
  const { app } = await import("../src/app");
  const { db, getQueryCount, resetQueryCount } = await import("../src/db");
  const { hashAuthenticationToken } = await import("../src/lib/token-service");
  const { apiTokens, users, organizations, workspaces, runs, agentPools, agentJobs, agents } = await import(
    "../src/db/schema"
  );
  const token = crypto.randomUUID();
  await db.insert(users).values({ id: "admin", username: "bench", passwordHash: "unused", isSiteAdmin: true });
  await db.insert(apiTokens).values({ id: "token", token: hashAuthenticationToken(token), userId: "admin" });
  await db.insert(organizations).values({ id: "lab", name: "lab" });
  await db.insert(agentPools).values({ id: "pool", name: "agents", orgId: "lab" });
  await db.insert(agents).values({ id: "worker", name: "bench", agentPoolId: "pool", lastPingAt: Date.now() });
  const list = async (): Promise<void> => {
    const response = await app.handle(
      new Request("http://terrence.test/api/v2/admin/runs", {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    if (!response.ok) throw new Error(`Admin run list failed with HTTP ${response.status}`);
    await response.json();
  };
  const now = Date.now();
  let offset = 0;
  for (const size of [10, 200]) {
    // Mix active local plans, queued agent jobs, pending runs and scheduled applies.
    const ids = Array.from({ length: size - offset }, (_, i) => i + offset);
    await db.insert(workspaces).values(
      ids.map((id) => ({
        id: `ws-${id}`,
        name: `lab-${id}`,
        orgId: "lab",
        executionMode: id % 4 === 1 ? "agent" : "remote",
        agentPoolId: id % 4 === 1 ? "pool" : null,
      })),
    );
    await db.insert(runs).values(
      ids.map((id) => ({
        id: `run-${id}`,
        workspaceId: `ws-${id}`,
        status: ["pending", "plan_queued", "planning", "confirmed"][id % 4],
        createdAt: now - id,
        scheduledAt: id % 4 === 3 ? now + 60000 : null,
        variables: [{ key: "inventory", value: "x".repeat(64 * 1024) }],
      })),
    );
    await db.insert(agentJobs).values(
      ids
        .filter((id) => id % 4 === 1)
        .map((id) => ({
          id: `job-${id}`,
          runId: `run-${id}`,
          agentPoolId: "pool",
          phase: "plan",
          createdAt: now - id,
        })),
    );
    offset = size;
    await list();
    resetQueryCount();
    await list();
    console.log(`${size} active runs: ${getQueryCount()} SQL statements`);
    await suite("admin queue", { [`${size} runs`]: list }, 10);
  }
  report();
} finally {
  await rm(temp, { recursive: true, force: true });
}
process.exit(0);
