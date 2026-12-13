// bun run bench/agent-logs.bench.ts [--json path] from backend.
// Replay the 64 KiB signed PATCHes sent by terrence-agent during a plan.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, report } from "./harness";

const directory = await mkdtemp(join(tmpdir(), "terrence-agent-logs-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: `file:${join(directory, "logs.db")}`,
  STORAGE_DIR: join(directory, "storage"),
  TERRENCE_DISABLE_WORKER: "1",
  TERRENCE_QUERY_COUNT: "1",
  RATE_LIMIT_MAX: "10000",
});

const { app } = await import("../src/app");
const { closeDatabase, db, getQueryCount, resetQueryCount } = await import("../src/db");
const { agentJobs, agentPools, agents, organizations, runs, stateVersions, workspaces } = await import(
  "../src/db/schema"
);
const { buildAgentJobPayload } = await import("../src/lib/agent-api");

try {
  await db.insert(organizations).values({ id: "org", name: "lab" });
  await db.insert(agentPools).values({ id: "pool", orgId: "org", name: "lab" });
  await db.insert(agents).values({ id: "agent", agentPoolId: "pool", name: "lab", status: "busy" });
  const [workspace] = await db
    .insert(workspaces)
    .values({
      id: "ws",
      orgId: "org",
      name: "lab",
      executionMode: "agent",
      agentPoolId: "pool",
    })
    .returning();
  const [run] = await db
    .insert(runs)
    .values({
      id: "run",
      workspaceId: "ws",
      agentId: "agent",
      agentPoolId: "pool",
      status: "planning",
      createdAt: Date.now(),
    })
    .returning();
  const [job] = await db
    .insert(agentJobs)
    .values({
      id: "job",
      runId: "run",
      agentId: "agent",
      agentPoolId: "pool",
      phase: "plan",
      status: "claimed",
      fencingToken: 3,
    })
    .returning();
  if (workspace === undefined || run === undefined || job === undefined) throw new Error("Could not seed job");
  const payload = await buildAgentJobPayload(
    { job, run, workspace, organizationName: "lab", configuration: null },
    "http://localhost",
    "fixture",
    { version: "1.9.5", url: "https://example.test", checksum: "" },
    {},
    {},
  );
  const url = String((payload["data"] as Record<string, unknown>)["terraform_log_url"]);
  let sequence = 0;
  const output = "module.cluster.node[11]: Refreshing state... [id=cluster/node11]\n".repeat(1024).slice(0, 65528);
  const patch = async (): Promise<void> => {
    const id = String(++sequence);
    resetQueryCount();
    const response = await app.fetch(
      new Request(url, {
        method: "PATCH",
        headers: {
          "content-type": "application/octet-stream",
          "tfc-agent-log-protocol-version": "1",
          "tfc-agent-log-sequence": id,
        },
        body: output + id.padStart(8, "0") + "\x02",
      }),
    );
    if (response.status !== 200) throw new Error(`PATCH failed: ${response.status} ${await response.text()}`);
    await response.arrayBuffer();
  };
  await suite("agent logs", { "new workspace": patch });
  console.log(`New workspace: ${getQueryCount()} SQL statements per PATCH`);
  await db.insert(stateVersions).values({
    id: "sv",
    workspaceId: "ws",
    serial: 1,
    status: "finalized",
    statePayload: "s".repeat(4 * 1024 * 1024),
  });
  await suite("agent logs", { "4 MiB state": patch });
  console.log(`With state: ${getQueryCount()} SQL statements per PATCH`);
  report();
} finally {
  await closeDatabase();
  await rm(directory, { recursive: true, force: true });
}
process.exit(0);
