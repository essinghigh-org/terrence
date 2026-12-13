import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Regression: bf28b60
test("a stalled supervisor receives escalation only if it survives the grace period", async () => {
  // Isolate the process signal and timer fakes from all other tests.
  const directory = await mkdtemp(join(tmpdir(), "terrence-supervisor-"));
  try {
    const script = `
      import { mock } from "bun:test";
      const executionDirectory = process.env.STORAGE_DIR;
      const run = {
        id: "run", status: "running", executionPid: null, executionResultPath: "result",
        executionDirectory, executionStage: "starting", executionStartedAt: 0,
      };
      const db = {
        query: { moduleTestRuns: { findFirst: async () => run } },
        update: () => ({ set: () => ({ where: () => {} }) }),
      };
      mock.module("./src/db", () => ({ db }));
      mock.module("./src/lib/durable-jobs", () => ({ enqueueDurableJob: mock() }));
      mock.module("./src/lib/workload-identity", () => ({ revokeWorkloadIdentityTokens: mock() }));
      const { runModuleTestJob } = await import("./src/lib/module-test-worker");
      const results = [];
      await Bun.write(executionDirectory + "/supervisor.pid", JSON.stringify({ pid: 2147483647, startTime: null }));
      for (const exit of ["before", "grace", "never"]) {
        const events = [];
        let alive = exit !== "before";
        process.kill = (pid, signal) => {
          if (signal !== 0) events.push([pid, signal]);
          if (!alive) throw new Error("exited");
          return true;
        };
        Bun.sleep = async ms => { events.push(ms); alive = exit !== "grace"; };
        await runModuleTestJob({ payload: { runId: run.id } }, { canceled: async () => false });
        results.push(events);
      }
      console.log(JSON.stringify(results));
    `;
    const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: { PATH: process.env["PATH"], NODE_ENV: "test", STORAGE_DIR: directory, DATABASE_URL: "file::memory:" },
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const term = [-2147483647, "SIGTERM"];
    expect(JSON.parse(child.stdout.toString())).toEqual([[], [term, 5000], [term, 5000, [-2147483647, "SIGKILL"]]]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
