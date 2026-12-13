import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function runAgentProtocolScript(script: string): Promise<Record<string, unknown>> {
  const testDir = await mkdtemp(join(tmpdir(), "terrence-agent-recovery-race-"));
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: {
        ...Bun.env,
        DATABASE_URL: "file:" + join(testDir, "terrence.db"),
        STORAGE_DIR: join(testDir, "storage"),
        TERRENCE_BINARY_CACHE_DIR: join(testDir, "binaries"),
        TERRENCE_DISABLE_WORKER: "1",
        NODE_ENV: "test",
        AGENT_HEARTBEAT_TIMEOUT_MS: "1000",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) throw new Error(stderr || stdout);
    return JSON.parse(stdout.trim().split("\n").at(-1)!) as Record<string, unknown>;
  } finally {
    await rm(testDir, { recursive: true, force: true });
  }
}

test("stale-agent recovery never exposes a claimable job before its run is queued (#929)", async () => {
  const result = await runAgentProtocolScript(`
    const { eq } = await import("drizzle-orm");
    const { db } = await import("./src/db/index.ts");
    const { agentJobs, agentPools, agents, organizations, runs, workspaces } =
      await import("./src/db/schema.ts");
    const {
      appendAgentJobLog,
      claimAgentJob,
      recoverStaleAgentJobs,
    } = await import("./src/lib/agent-jobs.ts");

    const now = Date.now();
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(agentPools).values({ id: "pool", orgId: "org", name: "pool", organizationScoped: true });

    async function exercise(phase, interrupted = false) {
      const suffix = interrupted ? "interrupted-" + phase : phase;
      const fencingToken = interrupted ? 9 : 3;
      const staleAgentId = "stale-" + suffix;
      const replacementAgentId = "replacement-" + suffix;
      const workspaceId = "workspace-" + suffix;
      const runId = "run-" + suffix;
      const jobId = "job-" + suffix;
      await db.insert(agents).values([
        { id: staleAgentId, agentPoolId: "pool", name: staleAgentId, status: "exited", lastPingAt: now - 5000 },
        { id: replacementAgentId, agentPoolId: "pool", name: replacementAgentId, status: "idle", lastPingAt: now },
      ]);
      await db.insert(workspaces).values({
        id: workspaceId,
        orgId: "org",
        name: workspaceId,
        executionMode: "agent",
        agentPoolId: "pool",
        ...(phase === "apply"
          ? {
              locked: true,
              lockedReason: "Run " + runId + " is applying",
              lockOwnerType: "agent-run",
              lockOwnerId: runId,
            }
          : {}),
      });
      await db.insert(runs).values({
        id: runId,
        workspaceId,
        agentPoolId: "pool",
        agentId: staleAgentId,
        status: interrupted ? phase + "_queued" : phase === "plan" ? "planning" : "applying",
        createdAt: now,
      });
      await db.insert(agentJobs).values({
        id: jobId,
        runId,
        agentPoolId: "pool",
        agentId: staleAgentId,
        phase,
        status: "claimed",
        fencingToken,
        claimedAt: now - 5000,
        createdAt: now,
      });

      let duringState = null;
      const recovered = await recoverStaleAgentJobs(now, (facts) => {
        if (facts.jobId !== jobId) return;
        duringState = { jobStatus: facts.jobStatus, runStatus: facts.runStatus };
      });

      const replacement = await db.query.agents.findFirst({ where: eq(agents.id, replacementAgentId) });
      const after = await claimAgentJob(replacement, [phase]);
      const finalJob = await db.query.agentJobs.findFirst({ where: eq(agentJobs.id, jobId) });
      const finalRun = await db.query.runs.findFirst({ where: eq(runs.id, runId) });
      const finalWorkspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
      return {
        duringState,
        acceptedLateLog: await appendAgentJobLog(staleAgentId, jobId, fencingToken, "late stale log"),
        recovered,
        afterClaimed: after?.job.id ?? null,
        finalJobStatus: finalJob?.status,
        finalRunStatus: finalRun?.status,
        finalLocked: finalWorkspace?.locked ?? false,
        finalFencingToken: finalJob?.fencingToken,
      };
    }

    // An interrupted legacy recovery left the run queued but the job claimed.
    const outcomes = {};
    for (const phase of ["plan", "apply"]) {
      outcomes[phase] = await exercise(phase);
      outcomes["interrupted-" + phase] = await exercise(phase, true);
    }
    console.log(JSON.stringify(outcomes));
  `);

  for (const phase of ["plan", "apply"]) {
    for (const interrupted of [false, true]) {
      const suffix = interrupted ? `interrupted-${phase}` : phase;
      const job = `job-${suffix}`;
      expect(result[suffix]).toEqual({
        duringState: { jobStatus: "claimed", runStatus: `${phase}_queued` },
        recovered: [job],
        afterClaimed: job,
        finalJobStatus: "claimed",
        finalRunStatus: phase === "plan" ? "planning" : "applying",
        finalLocked: phase === "apply",
        finalFencingToken: interrupted ? 11 : 5,
        acceptedLateLog: false,
      });
    }
  }
}, 30_000);
