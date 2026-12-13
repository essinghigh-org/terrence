import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validTarGzip } from "../api/test-archives";

// Regression: 1f2ddc6
test.skipIf(process.platform !== "linux")(
  "Stack commands own a process group and stop it on lease loss or timeout",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "terrence-stack-group-"));
    try {
      // The stub records its real PID and process group, then exits naturally.
      await writeFile(join(root, "stub"), '#!/bin/sh\ncat /proc/$$/stat > "$0.stat"\n', { mode: 0o700 });
      await writeFile(join(root, "stack.tar.gz"), validTarGzip("terraform {}"));
      const script = `
      import { mock } from "bun:test";
      const root = process.env.STORAGE_DIR;
      const binaryPath = root + "/stub";
      const manager = { ...await import("./src/binaryManager"), ensureBinary: async () => ({ binaryPath }) };
      mock.module("./src/binaryManager", () => manager);
      const { db } = await import("./src/db");
      const { organizations, stacks, stackRecords } = await import("./src/db/schema");
      const { runStackDeploymentJob } = await import("./src/lib/stack-worker");
      await db.insert(organizations).values({ id: "org", name: "org" });
      await db.insert(stacks).values({ id: "stack", name: "stack", orgId: "org", executionMode: "remote" });
      const record = { stackId: "stack", createdAt: Date.now(), updatedAt: Date.now() };
      await db.insert(stackRecords).values({
        ...record, id: "config", recordType: "stack-configurations", status: "completed",
        payload: { archivePath: root + "/stack.tar.gz", components: [{ name: "main", directory: "." }] },
      });
      const results = [];
      for (const reason of ["lost", "rejected", "timeout"]) {
        await db.insert(stackRecords).values({
          ...record, id: reason, recordType: "stack-deployment-runs", status: "planning",
          payload: { configurationId: "config" },
        });
        // Fire the worker heartbeat or deadline immediately. Never deliver a real signal.
        const signals = [];
        process.kill = (pid, signal) => { signals.push([pid, signal]); return true; };
        const interval = globalThis.setInterval;
        const timer = globalThis.setTimeout;
        globalThis.setInterval = (fn, ms, ...args) => {
          if (ms === 10000 && reason !== "timeout") queueMicrotask(fn);
          return interval(fn, ms, ...args);
        };
        globalThis.setTimeout = (fn, ms, ...args) => {
          if (ms === 7200000 && reason === "timeout") queueMicrotask(fn);
          return timer(fn, ms, ...args);
        };
        const heartbeat = async () => {
          if (reason === "rejected") throw new Error("lease lost");
          return reason === "timeout";
        };
        const context = { heartbeat, canceled: async () => false, signal: new AbortController().signal };
        await runStackDeploymentJob({ payload: { runId: reason } }, context);
        globalThis.setInterval = interval;
        globalThis.setTimeout = timer;
        const stat = (await Bun.file(binaryPath + ".stat").text()).split(" ");
        results.push({ pid: Number(stat[0]), group: Number(stat[4]), signals });
      }
      console.log(JSON.stringify(results));
    `;
      const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
        cwd: join(import.meta.dir, "../.."),
        env: {
          PATH: process.env["PATH"],
          STORAGE_DIR: root,
          DATABASE_URL: `file:${root}/test.db`,
          NODE_ENV: "development",
          TERRENCE_BINARY_CACHE_DIR: join(root, "binaries"),
          TERRENCE_RUN_SANDBOX: "false",
          TERRENCE_STACK_IAC_BINARY: "stub",
          TERRENCE_DISABLE_WORKER: "1",
        },
      });
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      const results = JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!) as {
        pid: number;
        group: number;
        signals: [number, string][];
      }[];
      expect(results).toHaveLength(3);
      for (const [i, { pid, group, signals }] of results.entries()) {
        expect(pid).toBeGreaterThan(0);
        expect(group).toBe(pid);
        expect(signals).toContainEqual([-pid, i === 2 ? "SIGKILL" : "SIGTERM"]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
