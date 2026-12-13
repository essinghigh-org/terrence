import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeLandlockAbi } from "../../src/lib/sandbox";

const TEST_RUN_SANDBOX = probeLandlockAbi() >= 1 ? "true" : "false";

async function runWorkerScript(
  script: string,
  env: Readonly<Record<string, string>> = {},
): Promise<Record<string, unknown>> {
  const testDir = await mkdtemp(join(tmpdir(), "terrence-cost-estimate-"));
  await mkdir(join(testDir, "record"), { recursive: true });
  try {
    const child = Bun.spawn([Bun.which("bun") ?? "bun", "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: {
        ...Bun.env,
        TEST_DIR: testDir,
        DATABASE_URL: `file:${join(testDir, "terrence.db")}`,
        STORAGE_DIR: join(testDir, "storage"),
        // Fake tofu is fabricated under this spawn's storage dir; keep the
        // binary cache test-local (setup.ts defaults it to the shared cache).
        TERRENCE_BINARY_CACHE_DIR: join(testDir, "storage", "binaries"),
        INFRACOST_ENABLED: "true",
        // Let the sandboxed fake-tofu write its record files.
        TERRENCE_SANDBOX_EXTRA_RW_PATHS: join(testDir, "record"),
        TERRENCE_SANDBOX_EXTRA_RW_ALLOWED: "true",
        TERRENCE_RUN_SANDBOX: TEST_RUN_SANDBOX,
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
    if (exitCode !== 0) throw new Error(stderr === "" ? stdout : stderr);
    return JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
  } finally {
    await rm(testDir, { recursive: true, force: true });
  }
}

async function runWorkerScriptWithFakeSandbox(
  script: string,
  env: Readonly<Record<string, string>> = {},
): Promise<Record<string, unknown>> {
  const runnerDir = await mkdtemp(join(tmpdir(), "terrence-landlock-runner-"));
  const runnerPath = join(runnerDir, "landlock-runner");
  const recordPath = join(runnerDir, "runner-args");
  try {
    await writeFile(
      runnerPath,
      [
        "#!/bin/sh",
        `record_path=${JSON.stringify(recordPath)}`,
        'if [ "$1" = "--probe" ]; then echo 1; exit 0; fi',
        // Record the runner flags too (read-only rules, cwd), not just the
        // post-"--" command: tests assert on sandbox rule wiring.
        'for arg in "$@"; do printf "%s\\n" "$arg" >> "$record_path"; done',
        'cwd=""',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "--" ]; then shift; break; fi',
        '  case "$1" in --cwd=*) cwd="${1#--cwd=}";; esac',
        "  shift",
        "done",
        'for arg in "$@"; do printf "%s\\n" "$arg" >> "$record_path"; done',
        'if [ -n "$cwd" ]; then cd "$cwd" || exit 1; fi',
        'exec "$@"',
      ].join("\n"),
      { mode: 0o755 },
    );
    return await runWorkerScript(script, {
      TERRENCE_RUN_SANDBOX: "true",
      TERRENCE_RUN_NET_POLICY: "allow",
      TERRENCE_LANDLOCK_RUNNER: runnerPath,
      TERRENCE_LANDLOCK_RECORD_PATH: recordPath,
      ...env,
    });
  } finally {
    await rm(runnerDir, { recursive: true, force: true });
  }
}

test("invokes Infracost with the persisted Terraform plan and stores its resource-level estimate", async () => {
  const result = await runWorkerScriptWithFakeSandbox(
    `
    const { chmod, mkdir, readFile: readFileText, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const testDir = process.env.TEST_DIR;
    const recordDir = join(testDir, "record");
    const terraformDir = join(process.env.STORAGE_DIR, "binaries", "tofu", "1.2.3");
    const terraformBinary = join(terraformDir, "tofu");
    const infracostBinary = join(testDir, "infracost");
    await mkdir(recordDir, { recursive: true });
    await mkdir(terraformDir, { recursive: true });

    const planJson = {
      format_version: "1.2",
      terraform_version: "1.2.3",
      planned_values: {
        root_module: {
          resources: [{ address: "aws_instance.web", mode: "managed", type: "aws_instance" }],
        },
      },
      resource_changes: [{
        address: "aws_instance.web",
        mode: "managed",
        type: "aws_instance",
        change: { actions: ["create"] },
      }],
    };
    const infracostOutput = {
      version: "0.2",
      currency: "USD",
      pastTotalMonthlyCost: "10.00",
      totalMonthlyCost: "25.50",
      diffTotalMonthlyCost: "15.50",
      summary: {
        totalDetectedResources: 2,
        totalSupportedResources: 1,
        totalUnsupportedResources: 1,
      },
      projects: [{
        name: "workspace",
        pastBreakdown: {
          resources: [{ name: "aws_instance.web", resourceType: "aws_instance", monthlyCost: "10.00" }],
        },
        breakdown: {
          resources: [{ name: "aws_instance.web", resourceType: "aws_instance", monthlyCost: "25.50" }],
        },
        diff: {
          resources: [{
            name: "aws_instance.web",
            resourceType: "aws_instance",
            monthlyCost: "15.50",
            action: "modify",
          }],
        },
      }],
    };
    await writeFile(join(recordDir, "plan.json"), JSON.stringify(planJson));
    await writeFile(join(recordDir, "infracost-output.json"), JSON.stringify(infracostOutput));
    await writeFile(terraformBinary, [
      "#!/bin/sh",
      "record_dir=" + JSON.stringify(recordDir),
      'case "$1" in',
      '  init) exit 0 ;;',
      '  plan) echo "Plan: 1 to add, 0 to change, 0 to destroy."; : > tfplan ;;',
      '  show) cat "$record_dir/plan.json" ;;',
      '  *) exit 2 ;;',
      "esac",
    ].join("\\n"));
    await writeFile(infracostBinary, [
      "#!/bin/sh",
      "record_dir=" + JSON.stringify(recordDir),
      'echo "$@" > "$record_dir/infracost-args"',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--path" ]; then cp "$2" "$record_dir/infracost-input.json"; shift 2; else shift; fi',
      "done",
      'cat "$record_dir/infracost-output.json"',
    ].join("\\n"));
    await Promise.all([chmod(terraformBinary, 0o755), chmod(infracostBinary, 0o755)]);
    process.env.INFRACOST_BINARY = infracostBinary;

    const configDir = join(testDir, "config");
    const archivePath = join(testDir, "config.tar.gz");
    await mkdir(configDir);
    await writeFile(join(configDir, "main.tf"), 'resource "aws_instance" "web" {}');
    const tar = Bun.spawn(["tar", "-czf", archivePath, "-C", configDir, "."]);
    if (await tar.exited !== 0) throw new Error("tar failed");

    const { db } = await import("./src/db/index.ts");
    const { adminSettings, configurationVersions, organizations, runs, workspaces } = await import("./src/db/schema.ts");
    const { executeRun } = await import("./src/worker.ts");
    const { readCostEstimateArtifact } = await import("./src/lib/cost-estimate.ts");
    const { readPlanJsonArtifact } = await import("./src/lib/plan-json.ts");
    const runnerRecordPath = process.env.TERRENCE_LANDLOCK_RECORD_PATH;
    if (runnerRecordPath === undefined) throw new Error("Missing fake Landlock runner record path");

    await db.insert(organizations).values({ id: "org", name: "org", costEstimationEnabled: true });
    await db.insert(adminSettings).values({ id: "cost", values: { enabled: true }, updatedAt: Date.now() });
    await db.insert(workspaces).values({
      id: "workspace",
      name: "workspace",
      orgId: "org",
      iacBinary: "tofu",
      terraformVersion: "1.2.3",
    });
    await db.insert(configurationVersions).values({
      id: "configuration",
      workspaceId: "workspace",
      status: "uploaded",
      archivePath,
    });
    await db.insert(runs).values({
      id: "run",
      workspaceId: "workspace",
      configurationVersionId: "configuration",
      status: "pending",
      planOnly: true,
      createdAt: Date.now(),
    });

    await executeRun("run");
    const completed = await db.query.runs.findFirst({ where: (row, { eq }) => eq(row.id, "run") });
    const persistedPlan = await readPlanJsonArtifact("run");
    const capturedPlan = JSON.parse(await readFileText(join(recordDir, "infracost-input.json"), "utf8"));
    const estimate = await readCostEstimateArtifact("run");
    console.log(JSON.stringify({
      status: completed?.status,
      statusKeys: Object.keys(completed?.statusTimestamps ?? {}),
      args: (await readFileText(join(recordDir, "infracost-args"), "utf8")).trim(),
      runnerArgs: await readFileText(runnerRecordPath, "utf8"),
      persistedPlan,
      capturedPlan,
      estimate,
    }));
  `,
    { NODE_ENV: "production", SIMULATED_RUNS: "false" },
  );

  expect(result["status"]).toBe("planned_and_finished");
  expect(result["capturedPlan"]).toEqual(result["persistedPlan"]);
  expect(result["args"]).toContain("breakdown");
  expect(result["args"]).toContain("--format json");
  expect(String(result["runnerArgs"])).toContain("breakdown");
  expect(result["statusKeys"]).toContain("cost-estimated-at");
  const estimate = result["estimate"] as Record<string, unknown>;
  expect(estimate["status"]).toBe("finished");
  expect(estimate["prior-monthly-cost"]).toBe("10.00");
  expect(estimate["proposed-monthly-cost"]).toBe("25.50");
  expect(estimate["delta-monthly-cost"]).toBe("15.50");
  expect(estimate["resources-count"]).toBe(2);
  expect(estimate["matched-resources-count"]).toBe(1);
  expect(estimate["unmatched-resources-count"]).toBe(1);
  const resources = estimate["resources"] as { projects: { diff: { resources: { action: string }[] } }[] };
  expect(resources.projects[0]?.diff.resources[0]?.action).toBe("modify");
});

test("records missing and failed Infracost tooling as errored estimates while runs continue", async () => {
  const result = await runWorkerScript(
    `
    const { chmod, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const testDir = process.env.TEST_DIR;
    process.env.SIMULATED_PLAN_JSON = JSON.stringify({
      format_version: "1.2",
      planned_values: { root_module: { resources: [] } },
      resource_changes: [],
    });

    const { db } = await import("./src/db/index.ts");
    const { adminSettings, organizations, runs, workspaces } = await import("./src/db/schema.ts");
    const { executeRun } = await import("./src/worker.ts");
    const { readCostEstimateArtifact } = await import("./src/lib/cost-estimate.ts");

    await db.insert(organizations).values({ id: "org", name: "org", costEstimationEnabled: true });
    await db.insert(adminSettings).values({ id: "cost", values: { enabled: true }, updatedAt: Date.now() });
    await db.insert(workspaces).values({ id: "workspace", name: "workspace", orgId: "org" });
    await db.insert(runs).values([
      { id: "missing", workspaceId: "workspace", status: "pending", planOnly: true, createdAt: Date.now() },
      { id: "failed", workspaceId: "workspace", status: "pending", planOnly: true, createdAt: Date.now() + 1 },
    ]);

    process.env.INFRACOST_BINARY = join(testDir, "does-not-exist");
    await executeRun("missing");

    const failingBinary = join(testDir, "failing-infracost");
    await writeFile(failingBinary, [
      "#!/bin/sh",
      'echo "pricing unavailable" >&2',
      "exit 23",
    ].join("\\n"));
    await chmod(failingBinary, 0o755);
    process.env.INFRACOST_BINARY = failingBinary;
    await executeRun("failed");

    const [missingRun, failedRun, missingEstimate, failedEstimate] = await Promise.all([
      db.query.runs.findFirst({ where: (row, { eq }) => eq(row.id, "missing") }),
      db.query.runs.findFirst({ where: (row, { eq }) => eq(row.id, "failed") }),
      readCostEstimateArtifact("missing"),
      readCostEstimateArtifact("failed"),
    ]);
    console.log(JSON.stringify({
      missingStatus: missingRun?.status,
      failedStatus: failedRun?.status,
      missingEstimate,
      failedEstimate,
    }));
  `,
    { NODE_ENV: "test", SIMULATED_RUNS: "true" },
  );

  expect(result["missingStatus"]).toBe("planned_and_finished");
  expect(result["failedStatus"]).toBe("planned_and_finished");
  const missingEstimate = result["missingEstimate"] as Record<string, unknown>;
  const failedEstimate = result["failedEstimate"] as Record<string, unknown>;
  expect(missingEstimate["status"]).toBe("errored");
  expect(String(missingEstimate["error-message"])).toContain("does-not-exist");
  expect(failedEstimate["status"]).toBe("errored");
  expect(failedEstimate["error-message"]).toBe("Infracost exited with code 23: pricing unavailable");
});

test("records an unresolvable Infracost binary as unavailable while the run continues (issue #605)", async () => {
  const result = await runWorkerScript(
    `
    process.env.SIMULATED_PLAN_JSON = JSON.stringify({
      format_version: "1.2",
      planned_values: { root_module: { resources: [] } },
      resource_changes: [],
    });

    const { db } = await import("./src/db/index.ts");
    const { adminSettings, organizations, runs, workspaces } = await import("./src/db/schema.ts");
    const { executeRun } = await import("./src/worker.ts");
    const { readCostEstimateArtifact } = await import("./src/lib/cost-estimate.ts");

    await db.insert(organizations).values({ id: "org", name: "org", costEstimationEnabled: true });
    await db.insert(adminSettings).values({ id: "cost", values: { enabled: true }, updatedAt: Date.now() });
    await db.insert(workspaces).values({ id: "workspace", name: "workspace", orgId: "org" });
    await db.insert(runs).values([
      { id: "unavailable", workspaceId: "workspace", status: "pending", planOnly: true, createdAt: Date.now() },
    ]);

    delete process.env.INFRACOST_BINARY;
    process.env.INFRACOST_VERSION = "not-a-version";
    await executeRun("unavailable");

    const [completedRun, estimate] = await Promise.all([
      db.query.runs.findFirst({ where: (row, { eq }) => eq(row.id, "unavailable") }),
      readCostEstimateArtifact("unavailable"),
    ]);
    console.log(JSON.stringify({ status: completedRun?.status, estimate }));
  `,
    { NODE_ENV: "test", SIMULATED_RUNS: "true" },
  );

  expect(result["status"]).toBe("planned_and_finished");
  const estimate = result["estimate"] as Record<string, unknown>;
  expect(estimate["status"]).toBe("unavailable");
  expect(String(estimate["error-message"])).toContain("not installed in this image");
});

// Regression: 0cdc306
test.each([0, 23])("isolates the cost sandbox and cleans up GCP credentials after exit %i", async (code) => {
  const result = await runWorkerScriptWithFakeSandbox(
    `
    const { chmod, mkdir, readFile: readFileText, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const testDir = process.env.TEST_DIR;
    const recordDir = join(testDir, "record");
    const infracostBinary = join(testDir, "infracost");
    await mkdir(recordDir, { recursive: true });
    process.env.SIMULATED_PLAN_JSON = JSON.stringify({
      format_version: "1.2",
      planned_values: { root_module: { resources: [] } },
      resource_changes: [],
    });

    const gcpCredentials = JSON.stringify({ type: "service_account", project_id: "demo" });
    await writeFile(infracostBinary, [
      "#!/bin/sh",
      "record_dir=" + JSON.stringify(recordDir),
      'cat "$GOOGLE_APPLICATION_CREDENTIALS" > "$record_dir/infracost-creds"',
      'printf "%s" "$GOOGLE_APPLICATION_CREDENTIALS" > "$record_dir/credential-path"',
      'cat "$record_dir/infracost-output.json"',
      "exit " + process.env.TEST_EXIT_CODE,
    ].join("\\n"));
    await writeFile(join(recordDir, "infracost-output.json"), JSON.stringify({ totalMonthlyCost: "25.50" }));
    await chmod(infracostBinary, 0o755);
    process.env.INFRACOST_BINARY = infracostBinary;

    const { db } = await import("./src/db/index.ts");
    const { adminSettings, organizations, runs, workspaces } = await import("./src/db/schema.ts");
    const { executeRun } = await import("./src/worker.ts");
    const { readCostEstimateArtifact } = await import("./src/lib/cost-estimate.ts");
    const runnerRecordPath = process.env.TERRENCE_LANDLOCK_RECORD_PATH;
    if (runnerRecordPath === undefined) throw new Error("Missing fake Landlock runner record path");

    await db.insert(organizations).values({ id: "org", name: "org", costEstimationEnabled: true });
    await db.insert(adminSettings).values({ id: "cost", values: { enabled: true, "gcp-credentials": gcpCredentials }, updatedAt: Date.now() });
    await db.insert(workspaces).values({ id: "workspace", name: "workspace", orgId: "org" });
    await db.insert(runs).values([
      { id: "gcp", workspaceId: "workspace", status: "pending", planOnly: true, createdAt: Date.now() },
    ]);

    await executeRun("gcp");
    const estimate = await readCostEstimateArtifact("gcp");
    console.log(JSON.stringify({
      estimate,
      credentialPath: await readFileText(join(recordDir, "credential-path"), "utf8"),
      runnerArgs: await readFileText(runnerRecordPath, "utf8"),
      credsSeen: await readFileText(join(recordDir, "infracost-creds"), "utf8"),
    }));
  `,
    { NODE_ENV: "test", SIMULATED_RUNS: "true", TEST_EXIT_CODE: String(code) },
  );

  const estimate = result["estimate"] as Record<string, unknown>;
  expect(estimate["status"]).toBe(code === 0 ? "finished" : "errored");
  if (code === 0) expect(estimate["proposed-monthly-cost"]).toBe("25.50");
  else expect(estimate["error-message"]).toContain("exited with code 23");
  const args = String(result["runnerArgs"]).trimEnd().split("\n");
  const path = String(result["credentialPath"]);
  const command = args.indexOf("--");
  expect(command).toBeGreaterThan(0);
  expect(args[command + 2]).toBe("breakdown");
  expect(path.endsWith("/gcp-credentials.json")).toBe(true);
  expect(args.slice(0, command)).toContain(`--ro=${path}`);
  for (const rule of args.slice(0, command)) {
    if (!rule.startsWith("--rw")) continue;
    const writable = rule.slice(rule.indexOf("=") + 1);
    expect(path === writable || path.startsWith(writable + "/")).toBe(false);
  }
  expect(String(result["credsSeen"])).toBe(JSON.stringify({ type: "service_account", project_id: "demo" }));
  expect(await Bun.file(path).exists()).toBe(false);
});
