import { expect, test } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { probeLandlockAbi } from "../../src/lib/sandbox";

// The sandboxed fake-tofu tests exercise real execution; on hosts without
// Landlock, explicitly opt out so the suite still runs (production fail-closed
// behaviour is covered by the sandbox + meta tests).
const TEST_RUN_SANDBOX = probeLandlockAbi() >= 1 ? "true" : "false";

async function runWorkerScript(script: string, env: Record<string, string> = {}) {
  const testDir = await mkdtemp(join(tmpdir(), "terrence-worker-"));

  try {
    const child = Bun.spawn([Bun.which("bun")!, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env: {
        ...Bun.env,
        TEST_DIR: testDir,
        // Independent workers can use the same synthetic run IDs.
        TMPDIR: testDir,
        TERRENCE_RUN_CGROUPS_DISABLED: "1",
        DATABASE_URL: `file:${join(testDir, "terrence.db")}`,
        STORAGE_DIR: join(testDir, "storage"),
        // These scripts fabricate a fake tofu under their own storage dir,
        // so pin the binary cache back to the per-test dir (setup.ts points
        // it at the shared disk cache by default).
        TERRENCE_BINARY_CACHE_DIR: join(testDir, "storage", "binaries"),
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

    if (exitCode !== 0) throw new Error(stderr || stdout);
    return JSON.parse(stdout.trim().split("\n").at(-1)!);
  } finally {
    await rm(testDir, { recursive: true, force: true });
  }
}

test("plans uploaded cloud configuration against the latest local state and records applied state", async () => {
  const result = await runWorkerScript(
    `
    const { chmod, mkdir, readFile, writeFile, exists, rm } = await import("fs/promises");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const {
      configurationVersions,
      organizations,
      projects,
      runs,
      stateVersions,
      variableSets,
      variableSetProjects,
      variableSetVariables,
      variableSetWorkspaces,
      workspaces,
      workspaceVariables,
    } = await import("./src/db/schema.ts");
    const { executeRun } = await import("./src/worker.ts");
    const { readPlanJsonArtifact } = await import("./src/lib/plan-json.ts");
    const { decodeStatePayload } = await import("./src/lib/validation.ts");

    const testDir = process.env.TEST_DIR;
    const recordDir = join(testDir, "record");
    const binaryDir = join(process.env.STORAGE_DIR, "binaries", "tofu", "1.2.3");
    const binaryPath = join(binaryDir, "tofu");
    await mkdir(recordDir, { recursive: true });
    await mkdir(binaryDir, { recursive: true });
    await writeFile(join(recordDir, "applied-state"), JSON.stringify({
      version: 4,
      serial: 8,
      lineage: "lineage",
      resources: [{ mode: "managed", type: "test_resource" }],
    }));
    await writeFile(join(recordDir, "plan.json"), JSON.stringify({
      format_version: "1.2",
      terraform_version: "1.2.3",
      resource_changes: [{
        address: "test_resource.example",
        mode: "managed",
        change: { actions: ["no-op"], importing: { id: "existing-1" } },
      }, {
        address: "test_resource.updated_import",
        mode: "managed",
        change: { actions: ["update"], importing: { id: "existing-2" } },
      }, {
        address: "test_resource.created",
        mode: "managed",
        change: { actions: ["create"] },
      }, {
        address: "test_resource.replaced",
        mode: "managed",
        change: { actions: ["delete", "create"] },
      }, {
        address: "test_resource.deleted",
        mode: "managed",
        change: { actions: ["delete"] },
      }, {
        address: "data.test_resource.read",
        mode: "data",
        change: { actions: ["read"] },
      }],
    }));
    await writeFile(binaryPath, [
      "#!/bin/sh",
      "record_dir=" + JSON.stringify(recordDir),
      "case \\"$1\\" in",
      '  init) echo "$@" > "$record_dir/init-args"; cp terrence_backend_override.tf "$record_dir/backend-override"; stat -c %a terrence.workspace.tfvars terrence.run.tfvars terraform.tfstate > "$record_dir/input-modes" ;;',
      '  plan) printf "plan-first\\n"; touch "$record_dir/wait-sentinel"; while [ -f "$record_dir/wait-sentinel" ]; do sleep 0.01; done; printf "plan-second\\n"; printf "Plan: 9 to import, 9 to add, 9 to change, 9 to destroy.\\n"; echo "$@" > "$record_dir/plan-args"; echo "$PROVIDER_TOKEN" > "$record_dir/provider-token"; echo "$TF_LOG" > "$record_dir/plan-tf-log"; cp terraform.tfstate "$record_dir/planned-state"; cp terrence.workspace.tfvars "$record_dir/terrence.workspace.tfvars"; cp terrence.run.tfvars "$record_dir/terrence.run.tfvars"; cp z.auto.tfvars "$record_dir/uploaded.auto.tfvars"; : > tfplan ;;',
      '  show) cat "$record_dir/plan.json" ;;',
      '  apply) printf "Apply complete! Resources: 2 imported, 3 added, 4 changed, 5 destroyed.\\n"; echo "$PROVIDER_TOKEN" > "$record_dir/apply-provider-token"; echo "$TF_LOG" > "$record_dir/apply-tf-log"; cp "$record_dir/applied-state" terraform.tfstate ;;',
      "  *) exit 2 ;;",
      "esac",
    ].join("\\n"));
    await chmod(binaryPath, 0o755);

    const configDir = join(testDir, "config");
    const archivePath = join(testDir, "config.tar.gz");
    await mkdir(configDir);
    await writeFile(join(configDir, "main.tf"), 'terraform { cloud { organization = "example" workspaces { name = "example" } } }');
    await writeFile(join(configDir, "z.auto.tfvars"), 'plain = "archive"');
    // Reused upload names must never dictate permissions on worker inputs.
    for (const name of ["terrence.workspace.tfvars", "terrence.run.tfvars", "terraform.tfstate"]) {
      await writeFile(join(configDir, name), "stale");
      await chmod(join(configDir, name), 0o644);
    }
    const tar = Bun.spawn(["tar", "-czf", archivePath, "-C", configDir, "."]);
    if (await tar.exited !== 0) throw new Error("tar failed");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(projects).values({ id: "project", orgId: "org", name: "project" });
    await db.insert(workspaces).values({
      id: "workspace",
      name: "workspace",
      orgId: "org",
      projectId: "project",
      iacBinary: "tofu",
      terraformVersion: "9.9.9",
      autoApply: false,
    });
    await db.insert(stateVersions).values([
      {
        id: "state",
        workspaceId: "workspace",
        serial: 7,
        statePayload: JSON.stringify({ version: 4, serial: 7, lineage: "lineage", resources: [] }),
      },
      {
        id: "pending-state",
        workspaceId: "workspace",
        serial: 8,
        status: "pending",
        statePayload: JSON.stringify({ version: 4, serial: 8, lineage: "pending", resources: [] }),
      },
      {
        id: "intermediate-state",
        workspaceId: "workspace",
        serial: 9,
        intermediate: true,
        statePayload: JSON.stringify({ version: 4, serial: 9, lineage: "intermediate", resources: [] }),
      },
      {
        id: "soft-deleted-state",
        workspaceId: "workspace",
        serial: 10,
        status: "backing_data_soft_deleted",
        statePayload: JSON.stringify({ version: 4, serial: 10, lineage: "soft-deleted", resources: [] }),
      },
    ]);
    await db.insert(workspaceVariables).values([
      { id: "plain-variable", workspaceId: "workspace", key: "plain", value: "hello" },
      { id: "hcl-variable", workspaceId: "workspace", key: "settings", value: "{ enabled = true }", hcl: true },
    ]);
    await db.insert(variableSets).values([
      { id: "global-set", orgId: "org", name: "global", global: true },
      { id: "attached-set", orgId: "org", name: "attached" },
      { id: "project-set", orgId: "org", name: "project" },
      { id: "priority-set", orgId: "org", name: "priority", priority: true },
    ]);
    await db.insert(variableSetWorkspaces).values({
      id: "attached-link",
      variableSetId: "attached-set",
      workspaceId: "workspace",
    });
    await db.insert(variableSetProjects).values([
      { id: "project-link", variableSetId: "project-set", projectId: "project" },
      { id: "priority-link", variableSetId: "priority-set", projectId: "project" },
    ]);
    await db.insert(variableSetVariables).values([
      { id: "global-plain", variableSetId: "global-set", key: "plain", value: "set-default" },
      { id: "global-only", variableSetId: "global-set", key: "global_only", value: "global" },
      { id: "global-env", variableSetId: "global-set", key: "PROVIDER_TOKEN", value: "from-set", category: "env" },
      { id: "attached-only", variableSetId: "attached-set", key: "attached_only", value: "attached" },
      { id: "project-only", variableSetId: "project-set", key: "project_only", value: "project" },
      { id: "priority-only", variableSetId: "priority-set", key: "priority_only", value: "set-priority" },
      { id: "priority-hcl", variableSetId: "priority-set", key: "priority_hcl", value: "{ enabled = true }", hcl: true },
    ]);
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
      autoApply: true,
      refreshOnly: true,
      targetAddrs: ["test_resource.target"],
      replaceAddrs: ["test_resource.replace"],
      variables: [
        { key: "plain", value: '"run"' },
        { key: "priority_only", value: '"run-priority"' },
      ],
      terraformVersion: "1.2.3",
      debuggingMode: true,
      createdAt: Date.now(),
    });

    const execution = executeRun("run");
    let streamedBeforeExit = false;
    const sentinelPath = join(recordDir, "wait-sentinel");
    for (let attempt = 0; attempt < 100; attempt++) {
      const planLogs = await db.query.logs.findMany({
        where: (log, { and, eq }) => and(eq(log.runId, "run"), eq(log.phase, "plan")),
      });
      if (planLogs.some(log => log.outputText.includes("plan-first")) || (await exists(sentinelPath))) {
        const active = await db.query.runs.findFirst({ where: (run, { eq }) => eq(run.id, "run") });
        streamedBeforeExit = active?.status === "planning";
        await rm(sentinelPath, { force: true });
        break;
      }
      await Bun.sleep(10);
    }
    await execution;
    const initArgs = await readFile(join(recordDir, "init-args"), "utf8");
    const planArgs = await readFile(join(recordDir, "plan-args"), "utf8");
    const backendOverride = await readFile(join(recordDir, "backend-override"), "utf8");
    const seededState = JSON.parse(await readFile(join(recordDir, "planned-state"), "utf8"));
    const tfvars = await readFile(join(recordDir, "terrence.workspace.tfvars"), "utf8");
    const runTfvars = await readFile(join(recordDir, "terrence.run.tfvars"), "utf8");
    const uploadedTfvars = await readFile(join(recordDir, "uploaded.auto.tfvars"), "utf8");
    const providerToken = (await readFile(join(recordDir, "provider-token"), "utf8")).trim();
    const applyProviderToken = (await readFile(join(recordDir, "apply-provider-token"), "utf8")).trim();
    const planTfLog = (await readFile(join(recordDir, "plan-tf-log"), "utf8")).trim();
    const applyTfLog = (await readFile(join(recordDir, "apply-tf-log"), "utf8")).trim();
    const applied = await db.query.runs.findFirst({ where: (run, { eq }) => eq(run.id, "run") });
    const persistedPlanJson = await readPlanJsonArtifact("run");
    const recordedStates = await db.query.stateVersions.findMany({
      where: (state, { eq }) => eq(state.workspaceId, "workspace"),
      orderBy: (state, { asc }) => [asc(state.serial)],
    });
    console.log(JSON.stringify({
      initArgs,
      planArgs,
      backendOverride,
      seededSerial: seededState.serial,
      modes: (await readFile(join(recordDir, "input-modes"), "utf8")).trim().split(/\\s+/),
      tfvars,
      runTfvars,
      uploadedTfvars,
      providerToken,
      applyProviderToken,
      planTfLog,
      applyTfLog,
      streamedBeforeExit,
      applied: applied?.status,
      planCounts: {
        additions: applied?.planResourceAdditions,
        changes: applied?.planResourceChanges,
        destructions: applied?.planResourceDestructions,
        imports: applied?.planResourceImports,
      },
      applyCounts: {
        additions: applied?.applyResourceAdditions,
        changes: applied?.applyResourceChanges,
        destructions: applied?.applyResourceDestructions,
        imports: applied?.applyResourceImports,
      },
      persistedPlanJson,
      stateSerials: recordedStates.map(state => state.serial),
      appliedState: JSON.parse(decodeStatePayload(recordedStates.at(-1)?.statePayload ?? "null")),
    }));
  `,
    { NODE_ENV: "production", SIMULATED_RUNS: "false" },
  );

  expect(result).toMatchObject({
    seededSerial: 7,
    modes: ["600", "600", "600"],
    applied: "applied",
    streamedBeforeExit: true,
    planCounts: { additions: 2, changes: 1, destructions: 2, imports: 2 },
    applyCounts: { additions: 3, changes: 4, destructions: 5, imports: 2 },
  });
  expect(result.initArgs).toContain("-reconfigure");
  expect(result.planArgs).toContain("-refresh-only");
  expect(result.planArgs).toContain("-target=test_resource.target");
  expect(result.planArgs).toContain("-replace=test_resource.replace");
  expect(result.planArgs).toContain("-var-file=terrence.workspace.tfvars");
  expect(result.planArgs).toContain("-var-file=terrence.run.tfvars");
  // Issue #577: run variables ride a var-file (later = wins) instead of raw
  // -var flags, so undeclared keys and secrets never reach process args.
  expect(result.planArgs).not.toContain("-var=plain=");
  expect(result.planArgs).not.toContain('-var=priority_only="run-priority"');
  expect(result.planArgs).not.toContain("-var=");
  expect(result.planArgs.indexOf("-var-file=terrence.workspace.tfvars")).toBeLessThan(
    result.planArgs.indexOf("-var-file=terrence.run.tfvars"),
  );
  expect(result.runTfvars).toContain('plain = "\\"run\\""');
  expect(result.runTfvars).not.toContain("priority_only");
  expect(result.backendOverride).toContain('backend "local"');
  expect(result.tfvars).toContain('plain = "hello"');
  expect(result.tfvars).toContain('global_only = "global"');
  expect(result.tfvars).toContain('attached_only = "attached"');
  expect(result.tfvars).toContain('project_only = "project"');
  expect(result.tfvars).toContain('priority_only = "set-priority"');
  expect(result.tfvars).toContain("priority_hcl = { enabled = true }");
  expect(result.tfvars).toContain("settings = { enabled = true }");
  expect(result.uploadedTfvars).toBe('plain = "archive"');
  expect(result.providerToken).toBe("from-set");
  expect(result.applyProviderToken).toBe("from-set");
  expect(result.planTfLog).toBe("TRACE");
  expect(result.applyTfLog).toBe("TRACE");
  expect(result.stateSerials).toEqual([7, 8, 9, 10, 11]);
  expect(result.appliedState).toMatchObject({
    serial: 8,
    resources: [{ mode: "managed", type: "test_resource" }],
  });
  expect(result.persistedPlanJson).toMatchObject({
    format_version: "1.2",
  });
  expect(result.persistedPlanJson.resource_changes).toHaveLength(6);
  expect(result.persistedPlanJson.resource_changes[0]).toMatchObject({
    address: "test_resource.example",
    change: { actions: ["no-op"], importing: { id: "existing-1" } },
  });
}, 30_000);

test("finishes plan-only runs without applying even when the workspace auto-applies", async () => {
  const result = await runWorkerScript(
    `
    const { db } = await import("./src/db/index.ts");
    const { organizations, runTaskResults, runTasks, runs, workspaces } = await import("./src/db/schema.ts");
    const { executeRun } = await import("./src/worker.ts");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(workspaces).values({
      id: "workspace",
      name: "workspace",
      orgId: "org",
      autoApply: true,
    });
    await db.insert(runTasks).values({
      id: "plan-only-global-task",
      orgId: "org",
      name: "plan-only-global",
      url: "not-a-url",
      globalConfiguration: { enabled: true, stages: ["pre_apply"], enforcementLevel: "mandatory" },
    });
    await db.insert(runs).values({
      id: "run",
      workspaceId: "workspace",
      status: "pending",
      planOnly: true,
      createdAt: Date.now(),
    });

    await executeRun("run");
    const run = await db.query.runs.findFirst({ where: (row, { eq }) => eq(row.id, "run") });
    const taskResults = await db.query.runTaskResults.findMany({ where: (row, { eq }) => eq(row.runId, "run") });
    console.log(JSON.stringify({
      status: run?.status,
      taskResultCount: taskResults.length,
      planCounts: {
        additions: run?.planResourceAdditions,
        changes: run?.planResourceChanges,
        destructions: run?.planResourceDestructions,
        imports: run?.planResourceImports,
      },
    }));
  `,
    { NODE_ENV: "test", SIMULATED_RUNS: "true" },
  );

  expect(result).toEqual({
    status: "planned_and_finished",
    taskResultCount: 0,
    planCounts: { additions: 1, changes: 0, destructions: 0, imports: 0 },
  });
}, 30_000);

test("keeps a pending plan durable so apply can recover after the work directory is gone", async () => {
  const result = await runWorkerScript(
    `
    const { exists, readFile } = await import("fs/promises");
    const { tmpdir } = await import("os");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const { organizations, runs, workspaces } = await import("./src/db/schema.ts");
    const { executeApply, executeRun, runWorkDir } = await import("./src/worker.ts");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(workspaces).values({ id: "workspace", name: "workspace", orgId: "org", autoApply: false });
    await db.insert(runs).values({ id: "run", workspaceId: "workspace", status: "pending", autoApply: false, createdAt: Date.now() });
    await executeRun("run");

    const savedPlanDir = join(process.env.STORAGE_DIR, "saved-plans", "run");
    const planned = await db.query.runs.findFirst({ where: (row, { eq }) => eq(row.id, "run") });
    const metadata = JSON.parse(await readFile(join(savedPlanDir, "metadata.json")));
    const artifact = await readFile(join(savedPlanDir, "tfplan"), "utf8");
    const hasSavedPlan = await exists(savedPlanDir);

    // executeRun has already removed its temporary execution directory. The
    // apply must reconstruct it from the durable artifact, exactly as a
    // restarted worker would.
    await executeApply("run");
    const applied = await db.query.runs.findFirst({ where: (row, { eq }) => eq(row.id, "run") });
    console.log(JSON.stringify({
      plannedStatus: planned?.status,
      hasSavedPlan,
      runWorkDirPresent: await exists(runWorkDir("run")),
      artifactEncrypted: artifact.startsWith("enc:v1:"),
      hashRecorded: planned?.statusTimestamps?.["saved-plan-sha256"] === metadata.sha256,
      appliedStatus: applied?.status,
      cleanedAfterApply: !(await exists(savedPlanDir)),
    }));
  `,
    { NODE_ENV: "test", SIMULATED_RUNS: "true" },
  );

  expect(result).toEqual({
    plannedStatus: "planned",
    hasSavedPlan: true,
    runWorkDirPresent: false,
    artifactEncrypted: true,
    hashRecorded: true,
    appliedStatus: "applied",
    cleanedAfterApply: true,
  });
}, 30_000);

test("restores a saved plan beside a single-root archive and records apply preflight diagnostics", async () => {
  const result = await runWorkerScript(
    `
    const { chmod, exists, mkdir, writeFile } = await import("fs/promises");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const { configurationVersions, logs, organizations, runs, stateVersions, workspaces } = await import("./src/db/schema.ts");
    const { executeApply, executeRun } = await import("./src/worker.ts");

    const testDir = process.env.TEST_DIR;
    const recordDir = join(testDir, "record");
    const binaryDir = join(process.env.STORAGE_DIR, "binaries", "tofu", "1.2.3");
    const binaryPath = join(binaryDir, "tofu");
    await mkdir(recordDir, { recursive: true });
    await mkdir(binaryDir, { recursive: true });
    await writeFile(binaryPath, [
      '#!/bin/sh',
      'record_dir=' + JSON.stringify(recordDir),
      'if [ "$1" = init ]; then test -f terrence_backend_override.tf || exit 6; test -f "$TF_CLI_CONFIG_FILE" || exit 9; exit 0; fi',
      'if [ "$1" = plan ]; then echo "Plan: 1 to add, 0 to change, 0 to destroy."; : > tfplan; exit 2; fi',
      'if [ "$1" = show ]; then printf "{}"; exit 0; fi',
      'if [ "$1" = apply ]; then test -f terraform.tfstate || exit 7; case "$(cat terraform.tfstate)" in *apply-lineage*) ;; *) exit 8 ;; esac; echo applied > "$record_dir/apply"; exit 0; fi',
      'exit 2',
    ].join("\\n"));
    await chmod(binaryPath, 0o755);

    const archiveSource = join(testDir, "archive-source");
    const archiveRoot = join(archiveSource, "configuration-root");
    const archivePath = join(testDir, "single-root.tar.gz");
    await mkdir(archiveRoot, { recursive: true });
    await writeFile(join(archiveRoot, "main.tf"), 'terraform { required_version = ">= 1.0" }\\n');
    const tar = Bun.spawn(["tar", "-czf", archivePath, "-C", archiveSource, "configuration-root"]);
    if (await tar.exited !== 0) throw new Error("tar failed");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(workspaces).values({
      id: "workspace",
      name: "workspace",
      orgId: "org",
      autoApply: false,
      iacBinary: "tofu",
      terraformVersion: "1.2.3",
    });
    await db.insert(configurationVersions).values({
      id: "configuration",
      workspaceId: "workspace",
      status: "uploaded",
      archivePath,
    });
    await db.insert(stateVersions).values({
      id: "state",
      workspaceId: "workspace",
      serial: 1,
      statePayload: JSON.stringify({ version: 4, serial: 1, lineage: "apply-lineage", resources: [] }),
      status: "finalized",
      intermediate: false,
    });
    await db.insert(runs).values({
      id: "run",
      workspaceId: "workspace",
      configurationVersionId: "configuration",
      status: "pending",
      autoApply: false,
      savePlan: false,
      createdAt: Date.now(),
    });

    await executeRun("run");
    await executeApply("run");
    const applied = await db.query.runs.findFirst({ where: (run, { eq }) => eq(run.id, "run") });
    const applyLogs = await db.query.logs.findMany({
      where: (log, { and, eq }) => and(eq(log.runId, "run"), eq(log.phase, "apply")),
    });
    const prefix = "[terrence diagnostic] ";
    const diagnostics = applyLogs.flatMap((log) => {
      if (!log.outputText.startsWith(prefix)) return [];
      try {
        return [JSON.parse(log.outputText.slice(prefix.length))];
      } catch {
        return [];
      }
    });
    const preflight = diagnostics.find((diagnostic) => diagnostic.event === "run.apply.preflight");
    console.log(JSON.stringify({
      status: applied?.status,
      applyInvoked: await exists(join(recordDir, "apply")),
      preflight,
      diagnosticEvents: diagnostics.map((diagnostic) => diagnostic.event),
    }));
  `,
    { NODE_ENV: "production", SIMULATED_RUNS: "false" },
  );

  expect(result.status).toBe("applied");
  expect(result.applyInvoked).toBe(true);
  expect(result.preflight).toMatchObject({
    schemaVersion: 1,
    level: "info",
    event: "run.apply.preflight",
    runId: "run",
    phase: "apply",
    requestedTool: "tofu",
    requestedVersion: "1.2.3",
    resolvedTool: "tofu",
    resolvedVersion: "1.2.3",
    binaryResolved: true,
    simulated: false,
    savedPlanRequired: true,
    savedPlanRestored: true,
    savedPlanFilePresent: true,
    archiveRestored: true,
    executionDirectoryExists: true,
    configurationFileCount: 2,
    configurationFiles: expect.arrayContaining(["main.tf", "terrence_backend_override.tf"]),
  });
  expect(result.preflight.rootEntryNames).toEqual(expect.arrayContaining(["main.tf", "tfplan"]));
  expect(result.diagnosticEvents).toContain("run.apply.preflight");
  expect(result.diagnosticEvents).not.toContain("run.apply.preflight_failed");
}, 30_000);

test("ignores a stale client plan bookmark in the uploaded archive during saved-plan apply", async () => {
  const result = await runWorkerScript(
    `
    const { chmod, exists, mkdir, writeFile } = await import("fs/promises");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const { configurationVersions, organizations, runs, workspaces } = await import("./src/db/schema.ts");
    const { executeApply, executeRun } = await import("./src/worker.ts");

    const testDir = process.env.TEST_DIR;
    const recordDir = join(testDir, "record");
    const binaryDir = join(process.env.STORAGE_DIR, "binaries", "tofu", "1.2.3");
    const binaryPath = join(binaryDir, "tofu");
    await mkdir(recordDir, { recursive: true });
    await mkdir(binaryDir, { recursive: true });
    await writeFile(binaryPath, [
      '#!/bin/sh',
      'record_dir=' + JSON.stringify(recordDir),
      'if [ "$1" = init ]; then exit 0; fi',
      'if [ "$1" = plan ]; then echo "Plan: 1 to add, 0 to change, 0 to destroy."; echo real-plan-marker > tfplan; exit 2; fi',
      'if [ "$1" = show ]; then printf "{}"; exit 0; fi',
      'if [ "$1" = apply ]; then grep -q real-plan-marker tfplan || exit 9; echo applied > "$record_dir/apply"; exit 0; fi',
      'exit 2',
    ].join("\\n"));
    await chmod(binaryPath, 0o755);

    // The uploaded archive carries the client's stale tfplan bookmark from a
    // previous terraform plan -out=tfplan in the same directory. It must not
    // shadow the verified saved plan at apply time.
    const archiveSource = join(testDir, "archive-source");
    await mkdir(archiveSource, { recursive: true });
    await writeFile(join(archiveSource, "main.tf"), 'terraform { required_version = ">= 1.0" }\\\\n');
    await writeFile(join(archiveSource, "tfplan"), '{"remote_plan_format":1,"run_id":"run-stale-client","hostname":"example.com"}');
    const archivePath = join(testDir, "dirty.tar.gz");
    const tar = Bun.spawn(["tar", "-czf", archivePath, "-C", archiveSource, "."]);
    if (await tar.exited !== 0) throw new Error("tar failed");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(workspaces).values({
      id: "workspace",
      name: "workspace",
      orgId: "org",
      autoApply: false,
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
      autoApply: false,
      savePlan: false,
      createdAt: Date.now(),
    });

    await executeRun("run");
    await executeApply("run");
    const applied = await db.query.runs.findFirst({ where: (run, { eq }) => eq(run.id, "run") });
    console.log(JSON.stringify({
      status: applied?.status,
      applyInvoked: await exists(join(recordDir, "apply")),
    }));
  `,
    { NODE_ENV: "production", SIMULATED_RUNS: "false" },
  );

  expect(result.status).toBe("applied");
  expect(result.applyInvoked).toBe(true);
}, 30_000);

test("uses the same configured subdirectory and variables for planning, saved-plan apply and drift checks", async () => {
  const result = await runWorkerScript(
    `
    const { chmod, exists, mkdir, writeFile } = await import("fs/promises");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const { assessmentResults, configurationVersions, organizations, runs, stateVersions, workspaces } = await import("./src/db/schema.ts");
    const { executeApply, executeRun, pollAssessmentQueue } = await import("./src/worker.ts");

    const testDir = process.env.TEST_DIR;
    const recordDir = join(testDir, "record");
    const binaryDir = join(process.env.STORAGE_DIR, "binaries", "tofu", "1.2.3");
    const binaryPath = join(binaryDir, "tofu");
    await mkdir(recordDir, { recursive: true });
    await mkdir(binaryDir, { recursive: true });
    await writeFile(binaryPath, [
      '#!/bin/sh',
      'record_dir=' + JSON.stringify(recordDir),
      'if [ "$1" = init ]; then exit 0; fi',
      'if [ "$1" = plan ]; then',
      '  test -f main.tf && grep -q storage terrence.run.tfvars && test -f terraform.tfstate || exit 7',
      '  echo "$@" >> "$record_dir/plans"',
      '  echo "Plan: 1 to add, 0 to change, 0 to destroy."; echo subdir-marker > tfplan; exit 2',
      'fi',
      'if [ "$1" = providers ]; then echo "{}"; exit 0; fi',
      'if [ "$1" = show ]; then printf "{}"; exit 0; fi',
      'if [ "$1" = apply ]; then grep -q subdir-marker tfplan || exit 9; test -f main.tf || exit 8; echo applied > "$record_dir/apply"; exit 0; fi',
      'exit 2',
    ].join("\\n"));
    await chmod(binaryPath, 0o755);

    // Archive members carry working-directory-relative paths; extracting into
    // the execution directory would nest them one level too deep (sub/sub).
    const archiveSource = join(testDir, "archive-source");
    await mkdir(join(archiveSource, "sub"), { recursive: true });
    await writeFile(join(archiveSource, "sub", "main.tf"), 'terraform { required_version = ">= 1.0" }\\\\n');
    const archivePath = join(testDir, "nested.tar.gz");
    const tar = Bun.spawn(["tar", "-czf", archivePath, "-C", archiveSource, "."]);
    if (await tar.exited !== 0) throw new Error("tar failed");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(workspaces).values({
      id: "workspace",
      name: "workspace",
      orgId: "org",
      autoApply: false,
      workingDirectory: "sub",
      assessmentsEnabled: true,
      iacBinary: "tofu",
      terraformVersion: "1.2.3",
    });
    await db.insert(configurationVersions).values({
      id: "configuration",
      workspaceId: "workspace",
      status: "uploaded",
      archivePath,
    });
    await db.insert(stateVersions).values({
      id: "prior", workspaceId: "workspace", serial: 1,
      statePayload: JSON.stringify({version:4, serial:1, lineage:"initial", resources:[]}),
    });
    await db.insert(runs).values({
      id: "run",
      workspaceId: "workspace",
      configurationVersionId: "configuration",
      status: "pending",
      autoApply: false,
      savePlan: true,
      variables: [{ key: "pool", value: "storage" }],
      createdAt: Date.now(),
    });

    await executeRun("run");
    await executeApply("run");
    const applied = await db.query.runs.findFirst({ where: (run, { eq }) => eq(run.id, "run") });
    await db.insert(assessmentResults).values({ id: "drift", workspaceId: "workspace", status: "pending" });
    await pollAssessmentQueue();
    let assessment;
    const deadline = Date.now() + 5_000;
    do {
      assessment = await db.query.assessmentResults.findFirst();
      if (assessment?.completedAt != null) break;
      await Bun.sleep(10);
    } while (Date.now() < deadline);
    const plans = (await Bun.file(join(recordDir, "plans")).text()).trim().split("\\n");
    console.log(JSON.stringify({
      status: applied?.status,
      assessment: assessment?.errorMessage ?? assessment?.status,
      plans,
      applyInvoked: await exists(join(recordDir, "apply")),
    }));
  `,
    { NODE_ENV: "production", SIMULATED_RUNS: "false" },
  );

  expect(result.status).toBe("applied");
  expect(result.applyInvoked).toBe(true);
  expect(result.assessment).toBe("completed");
  expect(result.plans).toHaveLength(2);
  for (const args of result.plans) expect(args).toContain("-var-file=terrence.run.tfvars");
}, 30_000);

test("fails an apply explicitly when saved-plan metadata is corrupt", async () => {
  const result = await runWorkerScript(
    `
    const { mkdir, writeFile } = await import("fs/promises");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const { logs, organizations, runs, workspaces } = await import("./src/db/schema.ts");
    const { executeApply } = await import("./src/worker.ts");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(workspaces).values({ id: "workspace", name: "workspace", orgId: "org" });
    await db.insert(runs).values([
      {
        id: "invalid-json",
        workspaceId: "workspace",
        status: "planned",
        savePlan: true,
        createdAt: Date.now(),
      },
      {
        id: "invalid-identifiers",
        workspaceId: "workspace",
        status: "planned",
        savePlan: true,
        createdAt: Date.now() + 1,
      },
    ]);

    const invalidJsonDir = join(process.env.STORAGE_DIR, "saved-plans", "invalid-json");
    await mkdir(invalidJsonDir, { recursive: true });
    await writeFile(join(invalidJsonDir, "metadata.json"), "{ definitely-not-json");
    await writeFile(join(invalidJsonDir, "tfplan"), "placeholder");

    const invalidIdentifiersDir = join(process.env.STORAGE_DIR, "saved-plans", "invalid-identifiers");
    await mkdir(invalidIdentifiersDir, { recursive: true });
    await writeFile(join(invalidIdentifiersDir, "metadata.json"), JSON.stringify({
      sha256: "placeholder",
      stateId: 42,
      stateSerial: 0,
      configurationVersionId: { invalid: true },
    }));
    await writeFile(join(invalidIdentifiersDir, "tfplan"), "placeholder");

    await executeApply("invalid-json");
    await executeApply("invalid-identifiers");
    const invalidJsonRun = await db.query.runs.findFirst({ where: (run, { eq }) => eq(run.id, "invalid-json") });
    const invalidIdentifiersRun = await db.query.runs.findFirst({ where: (run, { eq }) => eq(run.id, "invalid-identifiers") });
    const invalidJsonLogs = await db.query.logs.findMany({
      where: (log, { and, eq }) => and(eq(log.runId, "invalid-json"), eq(log.phase, "apply")),
      orderBy: (log, { asc }) => [asc(log.createdAt), asc(log.id)],
    });
    const invalidIdentifiersLogs = await db.query.logs.findMany({
      where: (log, { and, eq }) => and(eq(log.runId, "invalid-identifiers"), eq(log.phase, "apply")),
      orderBy: (log, { asc }) => [asc(log.createdAt), asc(log.id)],
    });
    const diagnosticPrefix = "[terrence diagnostic] ";
    const diagnosticEvents = (entries) => entries.flatMap((entry) => {
      if (!entry.outputText.startsWith(diagnosticPrefix)) return [];
      try {
        return [JSON.parse(entry.outputText.slice(diagnosticPrefix.length)).event];
      } catch {
        return [];
      }
    });
    console.log(JSON.stringify({
      invalidJsonStatus: invalidJsonRun?.status,
      invalidJsonLog: invalidJsonLogs.some(log => log.outputText.includes("invalid JSON")),
      invalidJsonEvents: diagnosticEvents(invalidJsonLogs).sort(),
      invalidIdentifiersStatus: invalidIdentifiersRun?.status,
      invalidIdentifiersLog: invalidIdentifiersLogs.some(log => log.outputText.includes("invalid shape")),
      invalidIdentifiersEvents: diagnosticEvents(invalidIdentifiersLogs).sort(),
    }));
  `,
    { NODE_ENV: "test", SIMULATED_RUNS: "true" },
  );

  expect(result).toEqual({
    invalidJsonStatus: "errored",
    invalidJsonLog: true,
    invalidJsonEvents: ["run.apply.failed", "run.apply.saved_plan_restore_failed"],
    invalidIdentifiersStatus: "errored",
    invalidIdentifiersLog: true,
    invalidIdentifiersEvents: ["run.apply.failed", "run.apply.saved_plan_restore_failed"],
  });
}, 30_000);

// Regression: c48a7c7 7537387 75dc58f
test("runs signed pre-plan and post-plan tasks around cost and policy stages", async () => {
  const result = await runWorkerScript(
    `\n    process.env.TERRENCE_ALLOW_PRIVATE_URLS = "true";
    const { createHmac } = await import("node:crypto");
    const { db } = await import("./src/db/index.ts");
    const {
      organizations,
      runs,
      runTaskResults,
      runTasks,
      workspaceRunTasks,
      workspaces,
    } = await import("./src/db/schema.ts");
    const { app } = await import("./src/app.ts");
    const { executeRun } = await import("./src/worker.ts");
    const { encryptSecret } = await import("./src/lib/secrets.ts");
    const { validSignedApiURL } = await import("./src/lib/capabilities.ts");

    const received = [];
    const started = Math.floor(Date.now() / 1000);
    let planJsonAccessStatus;
    let planJsonApiUrl;
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = await request.text();
        received.push({
          body,
          path: new URL(request.url).pathname,
          signature: request.headers.get("x-tfc-task-signature"),
        });
        const taskPayload = JSON.parse(body);
        const stage = taskPayload.stage;
        if (stage === "post_plan") {
          planJsonApiUrl = taskPayload.plan_json_api_url;
          const planResponse = await app.handle(new Request(planJsonApiUrl));
          planJsonAccessStatus = planResponse.status;
          setTimeout(() => {
            void app.handle(new Request(taskPayload.task_result_callback_url, {
              method: "PATCH",
              headers: { "Content-Type": "application/vnd.api+json" },
              body: JSON.stringify({
                data: {
                  type: "task-results",
                  attributes: { status: "passed", message: "async " + stage },
                },
              }),
            }));
          }, 10);
          return new Response(null, { status: 202 });
        }
        return Response.json({ data: { attributes: { status: "passed", message: stage } } });
      },
    });
    const endpoint = server.url.toString().replace(/\\/$/, "");
    const hmacKey = "worker-task-secret";
    const encryptedHmacKey = await encryptSecret(hmacKey);

    await db.insert(organizations).values([
      { id: "org", name: "org" },
      { id: "other-org", name: "other-org" },
    ]);
    await db.insert(workspaces).values({
      id: "workspace",
      name: "workspace",
      orgId: "org",
      autoApply: true,
    });
    await db.insert(runTasks).values([
      { id: "pre-task", orgId: "org", name: "pre", url: endpoint + "/pre", hmacKey },
      { id: "post-task", orgId: "org", name: "post", url: endpoint + "/post", hmacKey: encryptedHmacKey },
      { id: "pre-apply-task", orgId: "org", name: "pre-apply", url: endpoint + "/pre-apply", hmacKey: encryptedHmacKey },
      { id: "post-apply-task", orgId: "org", name: "post-apply", url: endpoint + "/post-apply", hmacKey: encryptedHmacKey },
      {
        id: "global-task",
        orgId: "org",
        name: "global",
        url: endpoint + "/global",
        hmacKey: encryptedHmacKey,
        globalConfiguration: { enabled: true, stages: ["pre_apply", "post_apply"], enforcementLevel: "mandatory" },
      },
      {
        id: "overlap-task",
        orgId: "org",
        name: "overlap",
        url: endpoint + "/overlap",
        hmacKey: encryptedHmacKey,
        globalConfiguration: { enabled: true, stages: ["pre_apply", "post_apply"], enforcementLevel: "advisory" },
      },
      {
        id: "disabled-global-task",
        orgId: "org",
        name: "disabled-global",
        url: endpoint + "/disabled-global",
        globalConfiguration: { enabled: true, stages: ["pre_apply"], enforcementLevel: "mandatory" },
        enabled: false,
      },
      {
        id: "foreign-global-task",
        orgId: "other-org",
        name: "foreign-global",
        url: endpoint + "/foreign-global",
        globalConfiguration: { enabled: true, stages: ["pre_apply"], enforcementLevel: "mandatory" },
      },
    ]);
    await db.insert(workspaceRunTasks).values([
      { id: "pre-binding", workspaceId: "workspace", runTaskId: "pre-task", stage: "pre_plan", enforcementLevel: "mandatory" },
      { id: "post-binding", workspaceId: "workspace", runTaskId: "post-task", stage: "post_plan", enforcementLevel: "mandatory" },
      { id: "pre-apply-binding", workspaceId: "workspace", runTaskId: "pre-apply-task", stage: "pre_apply", enforcementLevel: "mandatory" },
      { id: "post-apply-binding", workspaceId: "workspace", runTaskId: "post-apply-task", stage: "post_apply", enforcementLevel: "mandatory" },
      { id: "overlap-binding", workspaceId: "workspace", runTaskId: "overlap-task", stage: "pre_plan", stages: ["pre_plan", "pre_apply"], enforcementLevel: "mandatory" },
    ]);
    await db.insert(runs).values({
      id: "run",
      workspaceId: "workspace",
      status: "pending",
      autoApply: true,
      statusTimestamps: { "pending-at": "2026-01-01T00:00:00.000Z" },
      createdAt: Date.now(),
    });

    await executeRun("run");
    server.stop(true);

    const completed = await db.query.runs.findFirst({ where: (row, { eq }) => eq(row.id, "run") });
    const taskResults = await db.query.runTaskResults.findMany({
      where: (row, { eq }) => eq(row.runId, "run"),
    });
    const finished = Math.floor(Date.now() / 1000);
    const postPlan = received.map(({ body }) => JSON.parse(body)).find(task => task.stage === "post_plan");
    const retries = [];
    for (const status of ["passed", "failed", "running"]) {
      const res = await app.handle(new Request(postPlan.task_result_callback_url, {
        method: "PATCH",
        headers: { "Content-Type": "application/vnd.api+json" },
        body: JSON.stringify({ data: { type: "task-results", attributes: { status } } }),
      }));
      retries.push(res.status);
    }
    const scoped = (url, path, method, otherMethod) => {
      const parsed = new URL(url);
      const expiry = Number(parsed.searchParams.get("expires"));
      // The one-second task timeout plus the callback's 60-second grace.
      return parsed.pathname === path &&
        expiry >= started + 61 && expiry <= finished + 61 &&
        validSignedApiURL({ url }, path, method) &&
        !validSignedApiURL({ url }, path, otherMethod) &&
        !validSignedApiURL({ url }, path + "-other", method);
    };
    console.log(JSON.stringify({
      status: completed?.status,
      planJsonAccessStatus,
      retries,
      scopedCapabilities: received.every(({ body }) => {
        const payload = JSON.parse(body);
        const callback = "/api/v2/task-results/" + payload.task_result_id + "/callback";
        return scoped(payload.plan_json_api_url, "/api/v2/plans/plan-run/json-output", "GET", "PATCH") &&
          scoped(payload.task_result_callback_url, callback, "PATCH", "GET");
      }),
      planJsonApiUrlIsAbsolute: typeof planJsonApiUrl === "string" && new URL(planJsonApiUrl).origin !== "",
      taskPayloadsOmitAccessToken: received.every(({ body }) => !("access_token" in JSON.parse(body))),
      statusKeys: Object.keys(completed?.statusTimestamps ?? {}),
      tasks: received.map(({ body, path, signature }) => ({
        path,
        stage: JSON.parse(body).stage,
        enforcementLevel: JSON.parse(body).task_result_enforcement_level,
        hasCallback: new URL(JSON.parse(body).task_result_callback_url).pathname.endsWith("/callback"),
        signatureValid: signature === createHmac("sha512", hmacKey).update(body).digest("hex"),
      })).sort((left, right) => left.path.localeCompare(right.path)),
      resultStatuses: taskResults.map(result => result.status).sort(),
    }));
    process.exit(0);
  `,
    {
      NODE_ENV: "test",
      SIMULATED_RUNS: "true",
      RUN_TASK_TIMEOUT_MS: "1000",
      TERRENCE_ALLOW_INSECURE_RUN_TASK_URLS: "true",
    },
  );

  expect(result.status).toBe("applied");
  expect(result.planJsonAccessStatus).toBe(200);
  expect(result.retries).toEqual([200, 409, 409]);
  expect(result.scopedCapabilities).toBe(true);
  expect(result.planJsonApiUrlIsAbsolute).toBe(true);
  expect(result.taskPayloadsOmitAccessToken).toBe(true);
  expect(result.tasks).toEqual([
    { path: "/global", stage: "pre_apply", enforcementLevel: "mandatory", hasCallback: true, signatureValid: true },
    { path: "/global", stage: "post_apply", enforcementLevel: "mandatory", hasCallback: true, signatureValid: true },
    { path: "/overlap", stage: "pre_plan", enforcementLevel: "mandatory", hasCallback: true, signatureValid: true },
    { path: "/overlap", stage: "pre_apply", enforcementLevel: "mandatory", hasCallback: true, signatureValid: true },
    { path: "/overlap", stage: "post_apply", enforcementLevel: "advisory", hasCallback: true, signatureValid: true },
    { path: "/post", stage: "post_plan", enforcementLevel: "mandatory", hasCallback: true, signatureValid: true },
    {
      path: "/post-apply",
      stage: "post_apply",
      enforcementLevel: "mandatory",
      hasCallback: true,
      signatureValid: true,
    },
    { path: "/pre", stage: "pre_plan", enforcementLevel: "mandatory", hasCallback: true, signatureValid: true },
    { path: "/pre-apply", stage: "pre_apply", enforcementLevel: "mandatory", hasCallback: true, signatureValid: true },
  ]);
  expect(result.resultStatuses).toEqual(Array(9).fill("passed"));
  expect(result.statusKeys).toEqual([
    "pending-at",
    "fetching-at",
    "fetching-completed-at",
    "pre-plan-running-at",
    "pre-plan-completed-at",
    "queuing-at",
    "plan-queued-at",
    "planning-at",
    "planned-at",
    "input-state-serial",
    "cost-estimating-at",
    "cost-estimated-at",
    "policy-checking-at",
    "policy-checked-at",
    "post-plan-running-at",
    "post-plan-completed-at",
    "confirmed-at",
    "apply-queued-at",
    "applying-at",
    "applied-at",
  ]);
});

test("blocks apply on mandatory pre-apply failure and preserves applied after post-apply failure", async () => {
  const result = await runWorkerScript(
    `
    process.env.TERRENCE_ALLOW_PRIVATE_URLS = "true";
    const { db } = await import("./src/db/index.ts");
    const { logs, organizations, runs, runTaskResults, runTasks, workspaceRunTasks, workspaces } = await import("./src/db/schema.ts");
    const { executeRun } = await import("./src/worker.ts");

    let postApplyObservedStatus;
    const receivedStages = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const payload = JSON.parse(await request.text());
        receivedStages.push(payload.stage);
        if (payload.stage === "post_apply") {
          postApplyObservedStatus = (await db.query.runs.findFirst({ where: (row, { eq }) => eq(row.id, "post-run") }))?.status;
        }
        const status = payload.stage === "pre_apply" || payload.stage === "post_apply" ? "failed" : "passed";
        return Response.json({ data: { attributes: { status, message: payload.stage } } });
      },
    });
    const endpoint = server.url.toString().replace(/\\/$/, "");
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(workspaces).values([
      { id: "pre-workspace", name: "pre-workspace", orgId: "org", autoApply: true },
      { id: "post-workspace", name: "post-workspace", orgId: "org", autoApply: true },
    ]);
    await db.insert(runTasks).values([
      { id: "pre-failing-task", orgId: "org", name: "pre-failing", url: endpoint + "/pre-failing" },
      { id: "post-failing-task", orgId: "org", name: "post-failing", url: endpoint + "/post-failing" },
    ]);
    await db.insert(workspaceRunTasks).values([
      { id: "pre-failing-binding", workspaceId: "pre-workspace", runTaskId: "pre-failing-task", stage: "post_plan", stages: ["post_plan", "pre_apply"], enforcementLevel: "mandatory" },
      { id: "post-failing-binding", workspaceId: "post-workspace", runTaskId: "post-failing-task", stage: "post_apply", enforcementLevel: "mandatory" },
    ]);
    await db.insert(runs).values([
      { id: "pre-run", workspaceId: "pre-workspace", status: "pending", autoApply: true, createdAt: Date.now() },
      { id: "post-run", workspaceId: "post-workspace", status: "pending", autoApply: true, createdAt: Date.now() },
    ]);

    await executeRun("pre-run");
    await executeRun("post-run");
    server.stop(true);

    const preRun = await db.query.runs.findFirst({ where: (row, { eq }) => eq(row.id, "pre-run") });
    const postRun = await db.query.runs.findFirst({ where: (row, { eq }) => eq(row.id, "post-run") });
    const preResults = await db.query.runTaskResults.findMany({ where: (row, { eq }) => eq(row.runId, "pre-run") });
    const postResults = await db.query.runTaskResults.findMany({ where: (row, { eq }) => eq(row.runId, "post-run") });
    const preLogs = await db.query.logs.findMany({ where: (row, { eq }) => eq(row.runId, "pre-run") });
    console.log(JSON.stringify({
      preStatus: preRun?.status,
      postStatus: postRun?.status,
      preResults: preResults.map((entry) => entry.status).sort(),
      postResults: postResults.map((entry) => entry.status),
      preAppliedLog: preLogs.some((entry) => entry.outputText.includes("Simulated apply completed successfully")),
      prePartialStateLog: preLogs.some((entry) => entry.outputText.includes("partial state was journaled")),
      preApplyRequests: receivedStages.filter((stage) => stage === "pre_apply").length,
      postTaskObservedStatus: postApplyObservedStatus,
    }));
    process.exit(0);
  `,
    { NODE_ENV: "test", SIMULATED_RUNS: "true" },
  );

  expect(result).toEqual({
    preStatus: "errored",
    postStatus: "applied",
    preResults: ["failed", "passed"],
    postResults: ["failed"],
    preAppliedLog: false,
    prePartialStateLog: false,
    preApplyRequests: 0,
    postTaskObservedStatus: "applied",
  });
}, 30_000);

test("evaluates project policy sets after cost estimation and honors workspace exclusions", async () => {
  const result = await runWorkerScript(
    `
    const { chmod, mkdir, writeFile } = await import("fs/promises");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const {
      organizations,
      policies,
      policyChecks,
      policySetExclusions,
      policySetProjects,
      policySets,
      projects,
      runs,
      stateVersions,
      workspaces,
    } = await import("./src/db/schema.ts");
    const { executeRun } = await import("./src/worker.ts");
    const { isPolicyEvaluationCheckpoint } = await import("./src/lib/workspace-policy-gate.ts");

    const binDir = join(process.env.TEST_DIR, "bin");
    await mkdir(binDir);
    const opaPath = join(binDir, "opa");
    await writeFile(opaPath, [
      "#!/bin/sh",
      "printf '%s' '{\\"result\\":[{\\"expressions\\":[{\\"value\\":{\\"violations\\":[\\"blocked\\"]}}]}]}'",
    ].join("\\n"));
    await chmod(opaPath, 0o755);
    process.env.PATH = binDir + ":" + (process.env.PATH ?? "");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(projects).values({ id: "project", orgId: "org", name: "project" });
    await db.insert(workspaces).values({
      id: "workspace",
      name: "workspace",
      orgId: "org",
      projectId: "project",
    });
    await db.insert(policySets).values([
      { id: "project-set", orgId: "org", name: "project", kind: "opa", overridable: true },
      { id: "excluded-global", orgId: "org", name: "excluded", kind: "sentinel", global: true },
    ]);
    await db.insert(policySetProjects).values({
      id: "project-link",
      policySetId: "project-set",
      projectId: "project",
    });
    await db.insert(policySetExclusions).values({
      id: "global-exclusion",
      policySetId: "excluded-global",
      workspaceId: "workspace",
    });
    await db.insert(policies).values([
      {
        id: "soft-policy",
        policySetId: "project-set",
        name: "soft",
        kind: "opa",
        enforcementLevel: "mandatory",
        query: "data.terrence",
        source: "package terrence",
      },
      {
        id: "excluded-hard-policy",
        policySetId: "excluded-global",
        name: "excluded-hard",
        enforcementLevel: "hard-mandatory",
      },
    ]);
    await db.insert(stateVersions).values({
      id: "state",
      workspaceId: "workspace",
      serial: 1,
      statePayload: "{}",
    });
    await db.insert(runs).values({
      id: "run",
      workspaceId: "workspace",
      status: "pending",
      createdAt: Date.now(),
    });

    await executeRun("run");
    const completed = await db.query.runs.findFirst({ where: (row, { eq }) => eq(row.id, "run") });
    const checks = await db.query.policyChecks.findMany({
      where: (row, { eq }) => eq(row.runId, "run"),
    });
    console.log(JSON.stringify({
      status: completed?.status,
      statusKeys: Object.keys(completed?.statusTimestamps ?? {}),
      checks: checks.filter(check => !isPolicyEvaluationCheckpoint(check)).map(check => ({ policyId: check.policyId, status: check.status })),
    }));
  `,
    { NODE_ENV: "test", SIMULATED_RUNS: "true" },
  );

  expect(result.status).toBe("policy_soft_failed");
  expect(result.checks).toEqual([{ policyId: "soft-policy", status: "soft_failed" }]);
  expect(result.statusKeys.indexOf("cost-estimated-at")).toBeLessThan(result.statusKeys.indexOf("policy-checking-at"));
  expect(result.statusKeys.slice(-2)).toEqual(["policy-override-at", "policy-soft-failed-at"]);
}, 30_000);

test("fails closed when plan JSON is unavailable instead of evaluating against state (kanban t_282cf10b)", async () => {
  const result = await runWorkerScript(
    `
    const { db } = await import("./src/db/index.ts");
    const {
      organizations,
      policies,
      policyChecks,
      policySetWorkspaces,
      policySets,
      runs,
      stateVersions,
      workspaces,
    } = await import("./src/db/schema.ts");
    const { runPolicyChecks } = await import("./src/worker.ts");
    const { isPolicyEvaluationCheckpoint } = await import("./src/lib/workspace-policy-gate.ts");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(workspaces).values({ id: "workspace", name: "workspace", orgId: "org" });
    await db.insert(policySets).values({ id: "set", orgId: "org", name: "set", kind: "opa" });
    await db.insert(policySetWorkspaces).values({ id: "link", policySetId: "set", workspaceId: "workspace" });
    await db.insert(policies).values({
      id: "policy",
      policySetId: "set",
      name: "advisory",
      kind: "opa",
      enforcementLevel: "advisory",
      query: "data.terrence",
      source: "package terrence",
    });
    // A finalized state version must NOT be used as the evaluation input.
    await db.insert(stateVersions).values({
      id: "state",
      workspaceId: "workspace",
      serial: 1,
      statePayload: "{\\"resources\\":[]}",
      status: "finalized",
      intermediate: false,
    });
    await db.insert(runs).values({ id: "run", workspaceId: "workspace", status: "pending", createdAt: Date.now() });

    const verdict = await runPolicyChecks("run", "workspace", "org");
    const checks = await db.query.policyChecks.findMany({ where: (row, { eq }) => eq(row.runId, "run") });
    console.log(JSON.stringify({
      verdict,
      checks: checks.filter(check => !isPolicyEvaluationCheckpoint(check)).map(check => ({ status: check.status, error: check.result?.error })),
    }));
  `,
    { NODE_ENV: "test" },
  );

  expect(result.verdict).toEqual({ proceed: false, hardFailed: true, softFailed: false });
  expect(result.checks).toEqual([
    { status: "errored", error: "Plan JSON is unavailable; policy evaluation failed closed" },
  ]);
}, 30_000);

test("evaluates Sentinel policies and persists structured results", async () => {
  const result = await runWorkerScript(
    `
    const { chmod, mkdir, readFile, writeFile } = await import("fs/promises");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const {
      organizations,
      policies,
      policyChecks,
      policySetParameters,
      policySets,
      runs,
      workspaces,
    } = await import("./src/db/schema.ts");
    const { executeRun } = await import("./src/worker.ts");

    const binDir = join(process.env.TEST_DIR, "bin");
    await mkdir(binDir);
    const argsPath = join(process.env.TEST_DIR, "sentinel-args");
    const configPath = join(process.env.TEST_DIR, "sentinel-config");
    const sentinelPath = join(binDir, "sentinel");
    await writeFile(sentinelPath, [
      "#!/bin/sh",
      "echo $@ > " + JSON.stringify(argsPath),
      "config_path=$(printf '%s' $4 | cut -d= -f2-)",
      "cat $config_path > " + JSON.stringify(configPath),
      "printf '%s' '{\\"result\\":false,\\"duration\\":7,\\"trace\\":{\\"main\\":false}}'",
      "exit 1",
    ].join("\\n"));
    await chmod(sentinelPath, 0o755);
    process.env.SENTINEL_BINARY_PATH = sentinelPath;
    process.env.SIMULATED_PLAN_JSON = JSON.stringify({
      format_version: "1.2",
      resource_changes: [{ address: "terraform_data.example" }],
    });

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(workspaces).values({ id: "workspace", name: "workspace", orgId: "org" });
    await db.insert(policySets).values({
      id: "sentinel-set",
      orgId: "org",
      name: "sentinel",
      kind: "sentinel",
      global: true,
    });
    await db.insert(policySetParameters).values({
      id: "parameter",
      policySetId: "sentinel-set",
      key: "environment",
      value: "production",
    });
    await db.insert(policies).values({
      id: "sentinel-policy",
      policySetId: "sentinel-set",
      name: "require-production",
      enforcementLevel: "hard-mandatory",
      query: "main = rule { false }",
    });
    await db.insert(runs).values({
      id: "run",
      workspaceId: "workspace",
      status: "pending",
      createdAt: Date.now(),
    });

    await executeRun("run");
    const completed = await db.query.runs.findFirst({ where: (row, { eq }) => eq(row.id, "run") });
    const check = await db.query.policyChecks.findFirst({
      where: (row, { eq }) => eq(row.policyId, "sentinel-policy"),
    });
    console.log(JSON.stringify({
      status: completed?.status,
      checkStatus: check?.status,
      result: check?.result,
      args: await readFile(argsPath, "utf8"),
      config: await readFile(configPath, "utf8"),
    }));
  `,
    { NODE_ENV: "test", SIMULATED_RUNS: "true" },
  );

  expect(result.status).toBe("errored");
  expect(result.checkStatus).toBe("failed");
  expect(result.result).toMatchObject({
    result: false,
    passed: 0,
    "total-failed": 1,
    "hard-failed": 1,
    "duration-ms": 7,
    sentinel: { result: false, trace: { main: false } },
  });
  expect(result.args).toContain("-config=");
  expect(result.args).not.toContain("-global tfplan=");
  expect(result.args).not.toContain("terraform_data.example");
  expect(JSON.parse(result.config)).toEqual({
    global: {
      tfplan: {
        value: {
          format_version: "1.2",
          resource_changes: [{ address: "terraform_data.example" }],
        },
      },
    },
  });
  expect(result.args).toContain('-param environment="production"');
}, 30_000);

test("evaluates OPA policies through the required sandbox", async () => {
  const result = await runWorkerScript(
    `
    const { chmod, mkdir, readFile, writeFile } = await import("fs/promises");
    const { join } = await import("path");

    const binDir = join(process.env.TEST_DIR, "bin");
    const runnerPath = join(binDir, "landlock-runner");
    const runnerArgsPath = join(process.env.TEST_DIR, "runner-args");
    const opaPath = join(binDir, "opa");
    await mkdir(binDir, { recursive: true });
    await writeFile(runnerPath, [
      "#!/bin/sh",
      'if [ "$1" = "--probe" ]; then echo 1; exit 0; fi',
      'printf "%s " "$@" > ' + JSON.stringify(runnerArgsPath),
      'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done',
      'if [ "$#" -gt 0 ]; then shift; fi',
      'exec "$@"',
    ].join("\\n"), { mode: 0o755 });
    const opaOutput = JSON.stringify({ result: [{ expressions: [{ value: { violations: [] } }] }] });
    await writeFile(opaPath, "#!/bin/sh\\nprintf '%s' " + JSON.stringify(opaOutput) + "\\n", { mode: 0o755 });
    await chmod(runnerPath, 0o755);
    await chmod(opaPath, 0o755);
    process.env.TERRENCE_LANDLOCK_RUNNER = runnerPath;
    process.env.PATH = binDir + ":" + process.env.PATH;

    const { db } = await import("./src/db/index.ts");
    const {
      organizations,
      policies,
      policyChecks,
      policySetWorkspaces,
      policySets,
      runs,
      workspaces,
    } = await import("./src/db/schema.ts");
    const { runPolicyChecks } = await import("./src/worker.ts");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(workspaces).values({ id: "workspace", name: "workspace", orgId: "org" });
    await db.insert(policySets).values({
      id: "opa-set",
      orgId: "org",
      name: "opa",
      kind: "opa",
      global: true,
    });
    await db.insert(policySetWorkspaces).values({ id: "link", policySetId: "opa-set", workspaceId: "workspace" });
    await db.insert(policies).values({
      id: "opa-policy",
      policySetId: "opa-set",
      name: "allow",
      kind: "opa",
      enforcementLevel: "mandatory",
      query: "data.terrence",
      source: "package terrence",
    });
    await db.insert(runs).values({ id: "run", workspaceId: "workspace", status: "pending", createdAt: Date.now() });

    const verdict = await runPolicyChecks("run", "workspace", "org", undefined, undefined, { format_version: "1.2" });
    const check = await db.query.policyChecks.findFirst({ where: (row, { eq }) => eq(row.policyId, "opa-policy") });
    console.log(JSON.stringify({
      verdict,
      checkStatus: check?.status,
      runnerArgs: await readFile(runnerArgsPath, "utf8"),
    }));
  `,
    { NODE_ENV: "test", SIMULATED_RUNS: "false", TERRENCE_RUN_SANDBOX: "true" },
  );

  expect(result.verdict).toEqual({ proceed: true, hardFailed: false, softFailed: false });
  expect(result.checkStatus).toBe("passed");
  expect(result.runnerArgs).toContain("--");
  expect(result.runnerArgs).toContain("/opa ");
}, 30_000);

test("rejects configuration archives containing traversal paths or links", async () => {
  const result = await runWorkerScript(
    `
    const { mkdir, rm, writeFile, readFile, exists, symlink } = await import("fs/promises");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const { configurationVersions, logs, organizations, runs, workspaces } = await import("./src/db/schema.ts");
    const { executeRun } = await import("./src/worker.ts");

    const testDir = process.env.TEST_DIR;
    const sourceDir = join(testDir, "archive-source");
    await mkdir(sourceDir);
    await writeFile(join(sourceDir, "safe.txt"), "safe");
    await symlink("safe.txt", join(sourceDir, "link.txt"));

    const traversalArchive = join(testDir, "traversal.tar.gz");
    let traversalTar = Bun.spawn([
      "tar", "-czf", traversalArchive, "--transform=s|safe.txt|../escaped.txt|", "-C", sourceDir, "safe.txt",
    ], { stderr: "ignore" });
    if (await traversalTar.exited !== 0) {
      traversalTar = Bun.spawn([
        "tar", "-czf", traversalArchive, "-s", "|safe.txt|../escaped.txt|", "-C", sourceDir, "safe.txt",
      ], { stderr: "ignore" });
    }
    if (await traversalTar.exited !== 0) throw new Error("traversal tar failed");

    const linkArchive = join(testDir, "link.tar.gz");
    const linkTar = Bun.spawn(["tar", "-czf", linkArchive, "-C", sourceDir, "link.txt"]);
    if (await linkTar.exited !== 0) throw new Error("link tar failed");

    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(workspaces).values([
      { id: "traversal-workspace", name: "traversal", orgId: "org" },
      { id: "link-workspace", name: "link", orgId: "org" },
    ]);
    await db.insert(configurationVersions).values([
      { id: "traversal-cv", workspaceId: "traversal-workspace", status: "uploaded", archivePath: traversalArchive },
      { id: "link-cv", workspaceId: "link-workspace", status: "uploaded", archivePath: linkArchive },
    ]);
    await db.insert(runs).values([
      {
        id: "traversal-run",
        workspaceId: "traversal-workspace",
        configurationVersionId: "traversal-cv",
        status: "pending",
        createdAt: 1,
      },
      {
        id: "link-run",
        workspaceId: "link-workspace",
        configurationVersionId: "link-cv",
        status: "pending",
        createdAt: 2,
      },
    ]);

    const expectArchiveExtractionError = async (runId) => {
      try {
        await executeRun(runId);
      } catch (error) {
        if (error instanceof Error && error.message === "Configuration archive extraction failed or contained invalid path components.") return;
        throw error;
      }
      throw new Error("Expected archive extraction to fail for " + runId);
    };
    await expectArchiveExtractionError("traversal-run");
    await expectArchiveExtractionError("link-run");
    const statuses = Object.fromEntries((await db.query.runs.findMany()).map(run => [run.id, run.status]));
    const errors = Object.fromEntries((await db.query.logs.findMany())
      .filter(log => log.outputText.includes("Configuration archive extraction failed"))
      .map(log => [log.runId, log.outputText]));
    console.log(JSON.stringify({ statuses, errors }));
  `,
    { NODE_ENV: "production", SIMULATED_RUNS: "false" },
  );

  expect(result.statuses).toEqual({
    "traversal-run": "errored",
    "link-run": "errored",
  });
  expect(Object.keys(result.errors).sort()).toEqual(["link-run", "traversal-run"]);
}, 30_000);

test("queues one run per unlocked idle workspace without resolving a binary in simulated mode", async () => {
  const result = await runWorkerScript(
    `
    const { exists } = await import("fs/promises");
    const { join } = await import("path");
    const { db } = await import("./src/db/index.ts");
    const { organizations, projects, runs, workspaces } = await import("./src/db/schema.ts");
    const { pollWorkerQueue } = await import("./src/worker.ts");

    await db.insert(organizations).values([
      { id: "org", name: "org" },
      { id: "isolated", name: "isolated", requireHardIsolation: true },
    ]);
    await db.insert(projects).values({ id: "agent-only", orgId: "org", name: "agent-only", allowedExecutionModes: "agent" });
    await db.insert(workspaces).values([
      { id: "queue-workspace", name: "queue", orgId: "org", autoApply: true },
      { id: "locked-workspace", name: "locked", orgId: "org", autoApply: true, locked: true },
      { id: "active-workspace", name: "active", orgId: "org", autoApply: true },
      { id: "untrusted-workspace", name: "untrusted", orgId: "org", trustedExecution: false },
      { id: "restricted-workspace", name: "restricted", orgId: "org", projectId: "agent-only" },
      { id: "isolated-workspace", name: "isolated", orgId: "isolated" },
    ]);
    await db.insert(runs).values([
      { id: "first", workspaceId: "queue-workspace", status: "pending", autoApply: true, createdAt: 1 },
      { id: "second", workspaceId: "queue-workspace", status: "pending", createdAt: 2 },
      { id: "locked", workspaceId: "locked-workspace", status: "pending", createdAt: 3 },
      { id: "active", workspaceId: "active-workspace", status: "planned", createdAt: 4 },
      { id: "blocked", workspaceId: "active-workspace", status: "pending", createdAt: 5 },
      { id: "untrusted", workspaceId: "untrusted-workspace", status: "pending", createdAt: 6 },
      { id: "restricted", workspaceId: "restricted-workspace", status: "pending", createdAt: 7 },
      { id: "isolated", workspaceId: "isolated-workspace", status: "pending", createdAt: 8 },
    ]);

    const claimed = await pollWorkerQueue();
    for (let attempt = 0; attempt < 100; attempt++) {
      const first = await db.query.runs.findFirst({ where: (run, { eq }) => eq(run.id, "first") });
      if (first?.status === "applied") break;
      await Bun.sleep(10);
    }

    const statuses = Object.fromEntries((await db.query.runs.findMany()).map(run => [run.id, run.status]));
    const binaryCacheCreated = await exists(join(process.env.STORAGE_DIR, "binaries"));
    console.log(JSON.stringify({ claimed, statuses, binaryCacheCreated }));
  `,
    { NODE_ENV: "test", SIMULATED_RUNS: "true" },
  );

  expect(result).toEqual({
    claimed: ["first"],
    statuses: {
      first: "applied",
      second: "pending",
      locked: "pending",
      active: "planned",
      blocked: "pending",
      untrusted: "errored",
      restricted: "errored",
      isolated: "errored",
    },
    binaryCacheCreated: false,
  });
}, 30_000);

test("scans past ineligible pending runs to reach newer eligible ones (kanban 1.5)", async () => {
  const result = await runWorkerScript(
    `
    const { db } = await import("./src/db/index.ts");
    const { organizations, runs, workspaces } = await import("./src/db/schema.ts");
    const { pollWorkerQueue } = await import("./src/worker.ts");

    await db.insert(organizations).values({ id: "org", name: "org" });
    // 55 locked workspaces: SCAN_PAGE_SIZE is 50, so the eligible run lands
    // on the SECOND page. The pre-fix scan never looked past the first page.
    const lockedWorkspaces = Array.from({ length: 55 }, (_, i) => ({
      id: "locked-ws-" + i, name: "locked-" + i, orgId: "org", autoApply: true, locked: true,
    }));
    await db.insert(workspaces).values([
      ...lockedWorkspaces,
      { id: "eligible-ws", name: "eligible", orgId: "org", autoApply: true },
    ]);
    const lockedRuns = Array.from({ length: 55 }, (_, i) => ({
      id: "locked-run-" + i, workspaceId: "locked-ws-" + i, status: "pending", createdAt: i + 1,
    }));
    await db.insert(runs).values([
      ...lockedRuns,
      { id: "eligible-run", workspaceId: "eligible-ws", status: "pending", autoApply: true, createdAt: 100 },
    ]);

    const claimed = await pollWorkerQueue();
    // Generous budget: the simulated run applies inside the child process and
    // slow CI can exceed one second for the full child lifecycle.
    for (let attempt = 0; attempt < 500; attempt++) {
      const eligible = await db.query.runs.findFirst({ where: (run, { eq }) => eq(run.id, "eligible-run") });
      if (eligible?.status === "applied") break;
      await Bun.sleep(20);
    }
    const eligible = await db.query.runs.findFirst({ where: (run, { eq }) => eq(run.id, "eligible-run") });
    console.log(JSON.stringify({ claimed, eligibleStatus: eligible?.status }));
  `,
    { NODE_ENV: "test", SIMULATED_RUNS: "true" },
  );

  expect(result.claimed).toContain("eligible-run");
  expect(result.eligibleStatus).toBe("applied");
}, 30_000);

// Regression: 4c8ba0f
test("cancel during a run-task wait stops promptly with a canceled result (issue #584)", async () => {
  const result = await runWorkerScript(
    `
    process.env.TERRENCE_ALLOW_PRIVATE_URLS = "true";
    const { db } = await import("./src/db/index.ts");
    const { and, eq } = await import("drizzle-orm");
    const { logs, organizations, runs, runTaskResults, runTasks, workspaceRunTasks, workspaces } = await import("./src/db/schema.ts");
    const { executeRun } = await import("./src/worker.ts");
    const { app } = await import("./src/app.ts");

    // Cancel during the second task. The first verdict must survive and
    // the remaining requests must never leave the worker.
    const delivered = [];
    let callback;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const payload = await request.json();
        delivered.push(new URL(request.url).pathname);
        if (delivered.length === 1) return Response.json({ status: "passed" });
        callback = payload.task_result_callback_url;
        return Response.json({ data: { attributes: { status: "running", message: "working" } } });
      },
    });
    const endpoint = server.url.toString().replace(/\\/$/, "");
    await db.insert(organizations).values({ id: "org", name: "org" });
    await db.insert(workspaces).values({ id: "workspace", name: "workspace", orgId: "org", autoApply: false });
    const tasks = ["finished", "task", "later", "last"];
    await db.insert(runTasks).values(tasks.map(id => ({ id, orgId: "org", name: id, url: endpoint + "/" + id })));
    await db.insert(workspaceRunTasks).values(tasks.map((runTaskId, i) => ({
      id: "binding-" + i, workspaceId: "workspace", runTaskId, stage: "pre_plan", enforcementLevel: "advisory",
    })));
    await db.insert(runs).values({ id: "run", workspaceId: "workspace", status: "pending", autoApply: false, createdAt: Date.now() });

    const started = Date.now();
    const runPromise = executeRun("run");
    // Wait until the worker has posted to the task and is sitting in the
    // settlement wait (the result row flips to running just before it).
    let waited = 0;
    while (waited < 5000) {
      const rows = await db.query.runTaskResults.findMany({ where: eq(runTaskResults.runId, "run") });
      if (rows.some((row) => row.status === "running")) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
      waited += 25;
    }
    // Mimic the API cancel action, then let the worker observe it.
    await db.update(runs).set({ status: "canceled" }).where(eq(runs.id, "run"));
    await runPromise.catch(() => undefined);
    const elapsed = Date.now() - started;
    server.stop(true);

    const late = await app.handle(new Request(callback, {
      method: "PATCH",
      headers: { "Content-Type": "application/vnd.api+json" },
      body: JSON.stringify({ data: { type: "task-results", attributes: { status: "passed" } } }),
    }));
    const final = await db.query.runs.findFirst({ where: eq(runs.id, "run") });
    const results = await db.query.runTaskResults.findMany({ where: eq(runTaskResults.runId, "run") });
    const planLogs = await db.query.logs.findMany({
      where: and(eq(logs.runId, "run"), eq(logs.phase, "plan")),
      columns: { outputText: true },
    });
    const text = planLogs.map((row) => row.outputText).join(" ");
    console.log(JSON.stringify({
      elapsed,
      status: final?.status,
      delivered,
      lateStatus: late.status,
      resultStatuses: Object.fromEntries(results.map((row) => [row.runTaskId, row.status])),
      taskCanceledLine: text.includes('run task "task" canceled.'),
      stateMachineLeak: text.includes("Illegal run status transition"),
      errorLeak: text.includes("[terrence ERROR]"),
    }));
    process.exit(0);
  `,
    {
      NODE_ENV: "test",
      SIMULATED_RUNS: "true",
      RUN_TASK_TIMEOUT_MS: "20000",
      TERRENCE_ALLOW_INSECURE_RUN_TASK_URLS: "true",
    },
  );

  // The 20s task timeout must not be waited out: cancellation ends the wait.
  expect(result.elapsed).toBeLessThan(15000);
  expect(result.status).toBe("canceled");
  expect(result.delivered).toEqual(["/finished", "/task"]);
  expect(result.resultStatuses).toEqual({ finished: "passed", task: "canceled", later: "canceled", last: "canceled" });
  expect(result.lateStatus).toBe(409);
  expect(result.taskCanceledLine).toBe(true);
  expect(result.stateMachineLeak).toBe(false);
  expect(result.errorLeak).toBe(false);
}, 60_000);
