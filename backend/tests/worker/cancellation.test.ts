import { expect, test } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { probeLandlockAbi } from "../../src/lib/sandbox";

// P0 parity proof (RUN-008 / RUN-009): cancellation must terminate the
// underlying IaC subprocess and a canceled run must never be allowed to
// publish a success/apply terminal state.
const TEST_RUN_SANDBOX = probeLandlockAbi() >= 1 ? "true" : "false";

async function runCancellationScript(script: string, env: Record<string, string> = {}) {
  const testDir = await mkdtemp(join(tmpdir(), "terrence-cancel-"));
  try {
    const child = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: {
        ...Bun.env,
        TEST_DIR: testDir,
        DATABASE_URL: `file:${join(testDir, "terrence.db")}`,
        STORAGE_DIR: join(testDir, "storage"),
        TERRENCE_BINARY_CACHE_DIR: join(testDir, "storage", "binaries"),
        TERRENCE_SANDBOX_EXTRA_RW_PATHS: join(testDir, "record"),
        TERRENCE_SANDBOX_EXTRA_RW_ALLOWED: "true",
        TERRENCE_RUN_SANDBOX: TEST_RUN_SANDBOX,
        // Force REAL execution: NODE_ENV=test triggers the worker's simulated
        // run path (no subprocess), which would leave nothing to cancel.
        NODE_ENV: "production",
        SIMULATED_RUNS: "false",
        ...env,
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
    return JSON.parse(stdout.trim().split("\n").at(-1)!);
  } finally {
    await rm(testDir, { recursive: true, force: true });
  }
}

test(
  "cancel terminates the IaC subprocess and the run cannot publish success",
  async () => {
    const result = await runCancellationScript(`
    const { chmod, mkdir, writeFile, rm, exists, readFile } = await import("fs/promises");
    const { join } = await import("path");
    const _pidAlive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
    const { db } = await import("./src/db/index.ts");
    const { eq } = await import("drizzle-orm");
    const { organizations, projects, workspaces, configurationVersions, runs } = await import("./src/db/schema.ts");
    const { executeRun, cancelRunExecution } = await import("./src/worker.ts");

    const testDir = process.env.TEST_DIR;
    const recordDir = join(testDir, "record");
    const binaryDir = join(process.env.STORAGE_DIR, "binaries", "tofu", "1.2.3");
    const binaryPath = join(binaryDir, "tofu");
    const pidFile = join(recordDir, "plan-pid");
    await mkdir(recordDir, { recursive: true });
    await mkdir(binaryDir, { recursive: true });

    // Fake tofu: a plan that records its PID and blocks until the sentinel is
    // removed. If cancel fails to terminate the subprocess, the PID stays
    // alive and the run cannot complete (the watchdog below catches that).
    await writeFile(binaryPath, [
      "#!/bin/sh",
      "record_dir=" + JSON.stringify(recordDir),
      "case \\"$1\\" in",
      '  init) : ;;',
      '  plan) sleep 30 & sleep_pid=$!; echo "$sleep_pid" > "' + pidFile + '"; wait "$sleep_pid"; echo "Plan: 0 to add, 0 to change, 0 to destroy."; : > tfplan ;;',
      '  show) echo "{}" ;;',
      '  apply) echo "Apply complete!"; : > "' + join(recordDir, "applied") + '" ;;',
      "  *) exit 2 ;;",
      "esac",
    ].join("\\n"));
    await chmod(binaryPath, 0o755);

    const configDir = join(testDir, "config");
    const archivePath = join(testDir, "config.tar.gz");
    await mkdir(configDir);
    await writeFile(join(configDir, "main.tf"), 'output "x" { value = "y" }');
    const tar = Bun.spawn(["tar", "-czf", archivePath, "-C", configDir, "."]);
    if (await tar.exited !== 0) throw new Error("tar failed");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(projects).values({ id: "project", orgId: "org", name: "project" });
    await db.insert(workspaces).values({
      id: "workspace", name: "workspace", orgId: "org", projectId: "project",
      iacBinary: "tofu", terraformVersion: "1.2.3", autoApply: true,
    });
    await db.insert(configurationVersions).values({
      id: "configuration", workspaceId: "workspace", status: "uploaded", archivePath,
    });
    await db.insert(runs).values({
      id: "run", workspaceId: "workspace", configurationVersionId: "configuration",
      status: "pending", autoApply: true, terraformVersion: "1.2.3", createdAt: Date.now(),
    });

    // Start the run without awaiting; poll until the plan subprocess has
    // actually started (it writes its PID file), so cancelRunExecution has a
    // tracked process to terminate. Canceling earlier would race the spawn.
    const runPromise = executeRun("run");
    let attempts = 0;
    while (attempts++ < 500) {
      if (await exists(pidFile)) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    // Mimic the API cancel action: mark the run canceled, then kill the
    // subprocess. Do NOT remove the sentinel here: a failed kill would leave
    // the plan process alive (the watchdog below proves it died).
    await db.update(runs).set({ status: "canceled" }).where(eq(runs.id, "run"));
    cancelRunExecution("run");

    // Watchdog: the subprocess group must die. The non-force cancel sends
    // SIGINT first (which backgrounded children ignore) then force-kills the
    // group at ~5s. Poll long enough to observe the escalation.
    let subprocessDead = false;
    for (let i = 0; i < 900; i++) {
      if (await exists(pidFile)) {
        const p = parseInt(await readFile(pidFile, "utf8"), 10);
        let alive = false;
        try { process.kill(p, 0); alive = true; } catch { alive = false; }
        if (!alive) { subprocessDead = true; break; }
      }
      await new Promise(r => setTimeout(r, 10));
    }

    await runPromise.catch(() => undefined);
    const final = await db.query.runs.findFirst({ where: eq(runs.id, "run"), columns: { status: true } });
    const applied = await exists(join(recordDir, "applied")).catch(() => false);
    process.stdout.write(JSON.stringify({ status: final?.status, applied, subprocessDead }) + "\\n");
  `);

    expect(result.subprocessDead).toBe(true);
    expect(result.status).toBe("canceled");
    expect(result.applied).toBe(false);
  },
  { timeout: 30000 },
);

test(
  "cancel captures partial apply state before deleting the work directory",
  async () => {
    const result = await runCancellationScript(`
    const { chmod, exists, mkdir, readFile, rm, writeFile } = await import("fs/promises");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const { eq } = await import("drizzle-orm");
    const { organizations, projects, workspaces, configurationVersions, runs } = await import("./src/db/schema.ts");
    const { executeRun, cancelRunExecution } = await import("./src/worker.ts");

    const testDir = process.env.TEST_DIR;
    const recordDir = join(testDir, "record");
    const binaryDir = join(process.env.STORAGE_DIR, "binaries", "tofu", "1.2.3");
    const binaryPath = join(binaryDir, "tofu");
    const applyPidFile = join(recordDir, "apply-pid");
    const runId = "cancel-state-run";
    await mkdir(recordDir, { recursive: true });
    await mkdir(binaryDir, { recursive: true });

    // Write a valid-looking partial state before blocking. Cancellation must
    // preserve this file even though the apply never reaches success output.
    await writeFile(binaryPath, [
      "#!/bin/sh",
      "case \\\"$1\\\" in",
      '  init) : ;;',
      '  plan) echo "Plan: 1 to add, 0 to change, 0 to destroy."; : > tfplan ;;',
      '  show) echo "{}" ;;',
      '  apply) printf "%s" partial-state > terraform.tfstate; echo "$$" > "' + applyPidFile + '"; while :; do sleep 30; done ;;',
      "  *) exit 2 ;;",
      "esac",
    ].join("\\n"));
    await chmod(binaryPath, 0o755);

    const configDir = join(testDir, "config");
    const archivePath = join(testDir, "config.tar.gz");
    await mkdir(configDir);
    await writeFile(join(configDir, "main.tf"), 'output "x" { value = "y" }');
    const tar = Bun.spawn(["tar", "-czf", archivePath, "-C", configDir, "."]);
    if (await tar.exited !== 0) throw new Error("tar failed");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(projects).values({ id: "project", orgId: "org", name: "project" });
    await db.insert(workspaces).values({
      id: "workspace", name: "workspace", orgId: "org", projectId: "project",
      iacBinary: "tofu", terraformVersion: "1.2.3", autoApply: true,
    });
    await db.insert(configurationVersions).values({
      id: "configuration", workspaceId: "workspace", status: "uploaded", archivePath,
    });
    await db.insert(runs).values({
      id: runId, workspaceId: "workspace", configurationVersionId: "configuration",
      status: "pending", autoApply: true, terraformVersion: "1.2.3", createdAt: Date.now(),
    });

    const runPromise = executeRun(runId);
    let attempts = 0;
    while (attempts++ < 1000 && !(await exists(applyPidFile))) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!(await exists(applyPidFile))) throw new Error("apply subprocess did not start");

    await db.update(runs).set({ status: "canceled" }).where(eq(runs.id, runId));
    cancelRunExecution(runId);
    await runPromise.catch(() => undefined);

    const recoveryPath = join(process.env.STORAGE_DIR, "recovery", runId, "terraform.tfstate");
    const recovery = await readFile(recoveryPath, "utf8").catch(() => "");
    const marker = await exists(join(process.env.STORAGE_DIR, "recovery", runId, ".recovered"));
    const final = await db.query.runs.findFirst({ where: eq(runs.id, runId), columns: { status: true } });
    process.stdout.write(JSON.stringify({ status: final?.status, encrypted: recovery.startsWith("enc:v1:"), marker }) + "\\n");
    await rm(join(process.env.STORAGE_DIR, "recovery", runId), { recursive: true, force: true });
  `);

    expect(result.status).toBe("canceled");
    expect(result.encrypted).toBe(true);
    expect(result.marker).toBe(true);
  },
  { timeout: 30000 },
);

// Regression: b0260ce
test.each(["init", "plan", "apply"])(
  "deleting the run record during %s stops the subprocess without publishing success (issue #693)",
  async (phase) => {
    const result = await runCancellationScript(`
    const { chmod, exists, mkdir, readFile, writeFile } = await import("fs/promises");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const { eq } = await import("drizzle-orm");
    const { organizations, projects, workspaces, configurationVersions, runs } = await import("./src/db/schema.ts");
    const { executeRun, runWorkDir } = await import("./src/worker.ts");

    const testDir = process.env.TEST_DIR;
    const recordDir = join(testDir, "record");
    const binaryDir = join(process.env.STORAGE_DIR, "binaries", "tofu", "1.2.3");
    const binaryPath = join(binaryDir, "tofu");
    const pidFile = join(recordDir, "phase-pid");
    const runId = "deleted-mid-execution-" + crypto.randomUUID();
    await mkdir(recordDir, { recursive: true });
    await mkdir(binaryDir, { recursive: true });

    // The stub blocks only in the selected phase. Deletion must prevent
    // the apply success marker in either case.
    await writeFile(binaryPath, [
      "#!/bin/sh",
      'if [ "$1" = "${phase}" ]; then echo "$$" > "' + pidFile + '"; while :; do sleep 30; done; fi',
      "case \\"$1\\" in",
      '  init) : ;;',
      '  plan) echo "Plan: 1 to add, 0 to change, 0 to destroy."; : > tfplan ;;',
      '  show) echo "{}" ;;',
      '  apply) : > "' + join(recordDir, "applied") + '" ;;',
      "  *) exit 2 ;;",
      "esac",
    ].join("\\n"));
    await chmod(binaryPath, 0o755);

    const configDir = join(testDir, "config");
    const archivePath = join(testDir, "config.tar.gz");
    await mkdir(configDir);
    await writeFile(join(configDir, "main.tf"), 'output "x" { value = "y" }');
    const tar = Bun.spawn(["tar", "-czf", archivePath, "-C", configDir, "."]);
    if (await tar.exited !== 0) throw new Error("tar failed");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(projects).values({ id: "project", orgId: "org", name: "project" });
    await db.insert(workspaces).values({
      id: "workspace", name: "workspace", orgId: "org", projectId: "project",
      iacBinary: "tofu", terraformVersion: "1.2.3", autoApply: true,
    });
    await db.insert(configurationVersions).values({
      id: "configuration", workspaceId: "workspace", status: "uploaded", archivePath,
    });
    await db.insert(runs).values({
      id: runId, workspaceId: "workspace", configurationVersionId: "configuration",
      status: "pending", autoApply: true, terraformVersion: "1.2.3", createdAt: Date.now(),
    });

    const runPromise = executeRun(runId);
    let attempts = 0;
    while (attempts++ < 1000 && !(await exists(pidFile))) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!(await exists(pidFile))) throw new Error("stub subprocess did not start");

    // Unexpected removal out from under a live execution: no cancel status,
    // no API involved, the row is simply gone.
    await db.delete(runs).where(eq(runs.id, runId));

    // Watchdog: the active process group must die through the cooperative
    // path (SIGINT, escalating to SIGKILL at ~5s), never orphaned.
    let subprocessDead = false;
    for (let i = 0; i < 900; i++) {
      if (await exists(pidFile)) {
        const p = parseInt(await readFile(pidFile, "utf8"), 10);
        let alive = false;
        try { process.kill(p, 0); alive = true; } catch { alive = false; }
        if (!alive) { subprocessDead = true; break; }
      }
      await new Promise(r => setTimeout(r, 10));
    }

    let errorMessage = null;
    await runPromise.then(() => undefined, (error) => { errorMessage = error instanceof Error ? error.message : String(error); });
    const applied = await exists(join(recordDir, "applied")).catch(() => false);
    const cleaned = !(await exists(runWorkDir(runId)));
    const rowGone = (await db.query.runs.findFirst({ where: eq(runs.id, runId) })) === undefined;
    process.stdout.write(JSON.stringify({ subprocessDead, applied, rowGone, cleaned, errorMessage }) + "\\n");
  `);

    expect(result.subprocessDead).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.rowGone).toBe(true);
    expect(result.errorMessage).toBeNull();
    expect(result.cleaned).toBe(true);
  },
  { timeout: 30000 },
);

test(
  "failed recovery capture preserves the work directory (issue #579)",
  async () => {
    // The fake apply writes partial state and then blocks, like the capture
    // test above. A blocker file where the recovery run directory goes forces
    // capture to throw, which must preserve the work directory for manual
    // recovery instead of deleting the only source.
    const fakeTofu = [
      "#!/bin/sh",
      'case "$1" in',
      "  init) : ;;",
      '  plan) echo "Plan: 1 to add, 0 to change, 0 to destroy."; : > tfplan ;;',
      '  show) echo "{}" ;;',
      '  apply) printf "%s" partial-state > terraform.tfstate; while :; do sleep 30; done ;;',
      "  *) exit 2 ;;",
      "esac",
    ].join("\n");
    const result = await runCancellationScript(
      `
    const { chmod, exists, mkdir, readFile, rm, writeFile } = await import("fs/promises");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const { eq } = await import("drizzle-orm");
    const { organizations, projects, workspaces, configurationVersions, runs } = await import("./src/db/schema.ts");
    const { executeRun, cancelRunExecution, runWorkDir } = await import("./src/worker.ts");

    const testDir = process.env.TEST_DIR;
    const recordDir = join(testDir, "record");
    const binaryDir = join(process.env.STORAGE_DIR, "binaries", "tofu", "1.2.3");
    const binaryPath = join(binaryDir, "tofu");
    const runId = "cancel-preserve-run";
    await mkdir(recordDir, { recursive: true });
    await mkdir(binaryDir, { recursive: true });
    await writeFile(binaryPath, process.env.FAKE_TOFU);
    await chmod(binaryPath, 0o755);

    const configDir = join(testDir, "config");
    const archivePath = join(testDir, "config.tar.gz");
    await mkdir(configDir);
    await writeFile(join(configDir, "main.tf"), 'output "x" { value = "y" }');
    const tar = Bun.spawn(["tar", "-czf", archivePath, "-C", configDir, "."]);
    if (await tar.exited !== 0) throw new Error("tar failed");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(projects).values({ id: "project", orgId: "org", name: "project" });
    await db.insert(workspaces).values({
      id: "workspace", name: "workspace", orgId: "org", projectId: "project",
      iacBinary: "tofu", terraformVersion: "1.2.3", autoApply: true,
    });
    await db.insert(configurationVersions).values({
      id: "configuration", workspaceId: "workspace", status: "uploaded", archivePath,
    });
    await db.insert(runs).values({
      id: runId, workspaceId: "workspace", configurationVersionId: "configuration",
      status: "pending", autoApply: true, terraformVersion: "1.2.3", createdAt: Date.now(),
    });

    const runPromise = executeRun(runId);
    const workRoot = runWorkDir(runId);
    let attempts = 0;
    while (attempts++ < 1000 && !(await exists(join(workRoot, "terraform.tfstate")))) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!(await exists(join(workRoot, "terraform.tfstate")))) throw new Error("apply did not write state");
    await mkdir(join(process.env.STORAGE_DIR, "recovery"), { recursive: true });
    await writeFile(join(process.env.STORAGE_DIR, "recovery", runId), "blocker");

    await db.update(runs).set({ status: "canceled" }).where(eq(runs.id, runId));
    cancelRunExecution(runId);
    await runPromise.catch(() => undefined);

    const final = await db.query.runs.findFirst({ where: eq(runs.id, runId), columns: { status: true } });
    const workDirExists = await exists(workRoot);
    process.stdout.write(JSON.stringify({ status: final?.status, workDirExists }) + "\\n");
    await rm(workRoot, { recursive: true, force: true });
  `,
      { FAKE_TOFU: fakeTofu },
    );

    expect(result.status).toBe("canceled");
    expect(result.workDirExists).toBe(true);
  },
  { timeout: 30000 },
);

test(
  "a canceled plan failure writes Run canceled, not a state-machine error (issue #615)",
  async () => {
    const result = await runCancellationScript(`
    const { chmod, exists, mkdir, writeFile } = await import("fs/promises");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const { and, eq } = await import("drizzle-orm");
    const { organizations, projects, workspaces, configurationVersions, runs, logs } = await import("./src/db/schema.ts");
    const { executeRun, cancelRunExecution } = await import("./src/worker.ts");

    const testDir = process.env.TEST_DIR;
    const recordDir = join(testDir, "record");
    const binaryDir = join(process.env.STORAGE_DIR, "binaries", "tofu", "1.2.3");
    const binaryPath = join(binaryDir, "tofu");
    const pidFile = join(recordDir, "plan-pid");
    const runId = "cancel-plan-log-run";
    await mkdir(recordDir, { recursive: true });
    await mkdir(binaryDir, { recursive: true });

    // Fake tofu: the plan blocks until killed. Cancellation SIGKILLs it, so
    // the plan phase fails exactly while the run reads canceled — the race
    // from issue #615.
    await writeFile(binaryPath, [
      "#!/bin/sh",
      "case $1 in",
      '  init) : ;;',
      "  plan) echo $$ > " + pidFile + "; sleep 30 ;;",
      '  show) echo "{}" ;;',
      "  *) exit 2 ;;",
      "esac",
    ].join(String.fromCharCode(10)));
    await chmod(binaryPath, 0o755);

    const configDir = join(testDir, "config");
    const archivePath = join(testDir, "config.tar.gz");
    await mkdir(configDir);
    await writeFile(join(configDir, "main.tf"), 'output "x" { value = "y" }');
    const tar = Bun.spawn(["tar", "-czf", archivePath, "-C", configDir, "."]);
    if (await tar.exited !== 0) throw new Error("tar failed");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(projects).values({ id: "project", orgId: "org", name: "project" });
    await db.insert(workspaces).values({
      id: "workspace", name: "workspace", orgId: "org", projectId: "project",
      iacBinary: "tofu", terraformVersion: "1.2.3", autoApply: false,
    });
    await db.insert(configurationVersions).values({
      id: "configuration", workspaceId: "workspace", status: "uploaded", archivePath,
    });
    await db.insert(runs).values({
      id: runId, workspaceId: "workspace", configurationVersionId: "configuration",
      status: "pending", autoApply: false, terraformVersion: "1.2.3", createdAt: Date.now(),
    });

    const runPromise = executeRun(runId);
    let attempts = 0;
    while (attempts++ < 1000 && !(await exists(pidFile))) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!(await exists(pidFile))) throw new Error("plan subprocess did not start");

    await db.update(runs).set({ status: "canceled" }).where(eq(runs.id, runId));
    cancelRunExecution(runId);
    await runPromise.catch(() => undefined);

    const planLogs = await db.query.logs.findMany({
      where: and(eq(logs.runId, runId), eq(logs.phase, "plan")),
      columns: { outputText: true },
    });
    const text = planLogs.map((row) => row.outputText).join("\\n");
    process.stdout.write(JSON.stringify({
      canceledLine: text.includes("[terrence] Run canceled."),
      stateMachineLeak: text.includes("Illegal run status transition"),
      errorLeak: text.includes("[terrence ERROR]"),
    }) + "\\n");
  `);

    expect(result.canceledLine).toBe(true);
    expect(result.stateMachineLeak).toBe(false);
    expect(result.errorLeak).toBe(false);
  },
  { timeout: 45000 },
);
