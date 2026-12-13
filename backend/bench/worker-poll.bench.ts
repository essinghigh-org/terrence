// Run from backend with bun --no-env-file bench/worker-poll.bench.ts.
// Invoke the poll bodies directly. No timers, engines or network destinations.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";

const directory = await mkdtemp(join(tmpdir(), "terrence-polls-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: "file:" + join(directory, "poll.db"),
  STORAGE_DIR: directory,
  TERRENCE_BINARY_CACHE_DIR: directory,
  TERRENCE_DISABLE_WORKER: "1",
  TERRENCE_QUERY_COUNT: "0",
});
const { db, closeDatabase } = await import("../src/db");
const { organizations, agentPools, workspaces, runs } = await import("../src/db/schema");
const { claimDurableJob } = await import("../src/lib/durable-jobs");
const { pollWorkerQueue, applyDueScheduledRuns } = await import("../src/worker");
const { recoverStaleAgentJobs } = await import("../src/lib/agent-jobs");

const kinds = [
  "module-test",
  "stack-configuration",
  "stack-deployment",
  "explorer-inventory",
  "explorer-catalog",
  "plan-explanation",
  "vcs-webhook",
  "outbox-delivery",
] as const;
const claim = () => claimDurableJob("idle", kinds);

async function measure(name: string, n: number, fn: () => Promise<unknown>): Promise<void> {
  for (let i = 0; i < Math.min(250, n); i++) await fn();
  Bun.gc(true);
  const times: number[] = [];
  const usage = process.cpuUsage();
  for (let i = 0; i < n; i++) {
    const start = Bun.nanoseconds();
    await fn();
    times.push((Bun.nanoseconds() - start) / 1000);
  }
  const cpu = process.cpuUsage(usage);
  times.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      name,
      n,
      p50_us: times[Math.floor(n / 2)],
      p90_us: times[Math.floor(n * 0.9)],
      cpu_us: (cpu.user + cpu.system) / n,
    }),
  );
}
try {
  await measure("durable", 2500, claim);
  await measure("combined", 2500, async () => {
    for (let i = 0; i < 3; i++) await claim();
    await Promise.all([pollWorkerQueue(), applyDueScheduledRuns()]);
  });
  await db.run(sql`WITH RECURSIVE source(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM source WHERE i<10000)
    INSERT INTO durable_jobs(id,kind,status,run_after,created_at,updated_at)
    SELECT 'id'||i,'explorer-inventory','queued',253402300799000,100,100 FROM source`);
  await measure("10,000 future jobs", 1250, claim);
  await db.insert(organizations).values({ id: "org", name: "org" });
  await db.insert(agentPools).values({ id: "pool", name: "pool", orgId: "org" });
  await db.run(sql`WITH RECURSIVE source(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM source WHERE i<1000)
    INSERT INTO agents(id,agent_pool_id,name,status,last_ping_at,created_at)
    SELECT 'id'||i,'pool','agent'||i,'exited',100,100 FROM source`);
  await db
    .insert(workspaces)
    .values(Array.from({ length: 20 }, (_, i) => ({ id: "id" + i, orgId: "org", name: "ws" + i })));
  await measure("1,000 exited agents", 500, () => recoverStaleAgentJobs());
  await db
    .insert(workspaces)
    .values({ id: "locked", orgId: "org", name: "locked", locked: true, lockedReason: "hold" });
  const variables = [{ key: "ordinary", value: "a".repeat(32768) }];
  await db
    .insert(runs)
    .values(
      Array.from({ length: 50 }, (_, i) => ({
        id: "run-" + i,
        workspaceId: "locked",
        status: "pending",
        createdAt: 10 + i,
        variables,
      })),
    );
  await measure("50 locked runs", 350, async () => {
    if ((await pollWorkerQueue()).length !== 0) throw new Error("Locked run was claimed");
  });
} finally {
  await closeDatabase();
  await rm(directory, { recursive: true, force: true });
}
