import {
  workspacePolicyExecutionError,
  workspacePolicyPlanningError,
  captureWorkspacePolicyEvaluation,
  completeWorkspacePolicyEvaluation,
  loadWorkspacePolicySnapshot,
  latestWorkspacePolicyEvaluation,
  policyFailureIsOverridable,
  type WorkspacePolicySnapshot,
  type WorkspacePolicyEvaluation,
} from "./lib/workspace-policy-gate";
import {
  prepareNativeRun,
  runNativeStage,
  nativePlanBytes,
  nativePlanJson,
  nativeCheckpointState,
  nativePolicyVerdict,
  nativeApplyInput,
  cleanupNativeRun,
  type NativeRun,
  type NativeLaunch,
} from "./lib/tfpolicy-native";
import { runConfigurationTrusted } from "./lib/run-trust";
import { readConfinedSavedPlan, writeConfinedSavedPlan } from "./lib/saved-plan-files";
import { integerSetting } from "./lib/runtime-config";
import { normalizeRunVariables } from "./lib/run-variables";
export { normalizeRunVariables } from "./lib/run-variables";
import { terraformVariableLine } from "./lib/tfvars";
import { compareCodePoints, compareVariableSets } from "./lib/variable-set-precedence";
import { newResourceId } from "./lib/resource-id";
import { envFlag } from "./lib/env";
import { databaseCurrentTimeMs, db } from "./db";
import {
  runs,
  configurationVersions,
  workspaces,
  workspaceVariables,
  logs,
  stateVersions,
  organizations,
  variableSets,
  variableSetWorkspaces,
  variableSetProjects,
  variableSetVariables,
  type policySetParameters,
  type policies,
  policyChecks,
  runTasks,
  workspaceRunTasks,
  runTaskResults,
  assessmentResults,
  assessmentCheckResults,
  agentJobs,
  agentPools,
  agentPoolAllowedProjects,
  agentPoolAllowedWorkspaces,
  adminGeneralSettings,
  projects,
} from "./db/schema";
import { eq, desc, asc, and, gt, lt, lte, like, inArray, notInArray, or, sql, isNotNull, isNull } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { spawn } from "bun";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac } from "node:crypto";
import { join, resolve } from "path";
import { tmpdir } from "os";
import { mkdir, mkdtemp, rm, rmdir, writeFile, readFile, exists, readdir, rename, stat } from "fs/promises";
import { ensureBinary } from "./binaryManager";
import { resolveInfracostBinary } from "./lib/infracost-bin";
import { resolveManagedOpaBinary } from "./lib/opa-bin";
import { recordFailure, workerPollerFinished, workerPollFinished, workerPollStarted } from "./lib/process-metrics";
import { captureProcessOutput, processOutputPreview, type CapturedProcessOutput } from "./lib/process-output";
import { isStorageDegraded, isDiskFullError, markStorageDegraded } from "./lib/storage-health";
import { workspaceExecutionDirectory } from "./workspace";
import {
  captureInterruptedApplyState,
  RECOVERY_PROMOTION_LOCK_FILENAME,
  RECOVERY_PROMOTED_FILENAME,
  sweepIncompleteRecoveryCopies,
} from "./lib/recovery-files";
import { enqueueRunNotificationOutboxTx, queueAssessmentNotification, queueRunNotification } from "./lib/notifications";
import { canTransitionRunStatus, isTerminalRunStatus } from "./lib/run-status";
import { FINAL_RUN_STATUSES, WORKSPACE_BLOCKING_RUN_STATUSES, signedApiURL, decodeStatePayload } from "./lib/utils";
import { fetchResolvedExternalUrl, resolveExternalUrl } from "./lib/url-safety";
import {
  emptyCostEstimate,
  parseInfracostOutput,
  writeCostEstimateArtifact,
  type CostEstimateTimestamps,
} from "./lib/cost-estimate";
import {
  planJsonResourceCounts,
  readPlanJsonArtifact,
  writePlanJsonArtifact,
  writePlanJsonArtifactFromFile,
  type PlanResourceCounts,
} from "./lib/plan-json";
import { refetchConfigurationVersion, reportRunVcsStatus } from "./lib/webhooks";
import { agentPoolAllowsWorkspace } from "./lib/agent-pool-scope";
import { insertAgentApplyJobTx, recoverStaleAgentJobs, type AgentJob } from "./lib/agent-jobs";
import {
  mintRunToken,
  revokeRunTokenValue,
  revokeRunTokens,
  RUN_TOKEN_TTL_MS,
  writeRunCliConfig,
} from "./lib/run-token";
import { applyGateBlockReason } from "./lib/operations";
import { isMaintenanceActive } from "./lib/maintenance";
import { pruneControlEvents, publish } from "./lib/event-bus";
import {
  assertControlPlaneCoordinatorFenceTx,
  controlPlaneCoordinatorState,
  isControlPlaneCoordinatorLeader,
  StaleControlPlaneCoordinatorFenceError,
} from "./lib/control-plane-coordinator";
import { nodeDrainRequested, registerNodeDrainActivityProbe } from "./lib/node-drain";
import {
  assertLocalRunExecutionLease,
  clearExpiredRunExecutionLease,
  currentRunExecutionLease,
  localRunExecutionEvidenceAllowed,
  runExecutionFenceCondition,
  RunExecutionLeaseUnavailableError,
  withCurrentRunExecutionFence,
  withRunExecutionLease,
  workspaceExecutionFenceCondition,
} from "./lib/execution-lease";
import { haEnabled } from "./lib/ha-config";
import {
  probeLandlockAbi,
  RunSandbox,
  removeSandboxWorkDir,
  runNetDenyEnabled,
  runSandboxRequired,
} from "./lib/sandbox";
import { createRunCgroup, destroyRunCgroup, killRunCgroup } from "./lib/run-cgroup";
import { decryptSecret, encryptSecret, isEncryptedSecret } from "./lib/secrets";
import { variableValueForRead } from "./lib/variable-crypto";
import {
  encryptStatePayload,
  parsePersistedArtifact,
  parsePersistedRunInputs,
  parsePersistedStatusMetadata,
} from "./lib/validation";
import { log, safeJsonStringify } from "./lib/log";
import { extractSafeTarArchive } from "./lib/archive";
export { tarMemberIsForbiddenSpecial, tarMemberPathUnsafe } from "./lib/archive";
import { activeDurableJobCount, startDurableJobWorker, stopDurableJobWorker } from "./lib/durable-jobs";
import { handleOutboxDeliveryJob, repairOutboxJobs } from "./lib/outbox";
import { handleVcsWebhookJob } from "./lib/webhook-jobs";
import { runModuleTestJob } from "./lib/module-test-worker";
import { runStackConfigurationJob, runStackDeploymentJob } from "./lib/stack-worker";
import { runPlanExplanationJob } from "./lib/plan-explainer-worker";
import { purgeExpiredForwardedRequests } from "./lib/agent-forwarding";
import { newRunId } from "./lib/run-id";
import { runExplorerCatalogJob, runExplorerInventoryJob, scheduleExplorerInventory } from "./lib/explorer-inventory";
import { revokeWorkloadIdentityTokens, workspaceIdentityEnvironment } from "./lib/workload-identity";
import { costEstimationEnabledForOrganization, getSettings } from "./lib/settings";
import { storageDir } from "./db/driver";
import { insertStateVersionWithSerialRetry } from "./lib/state-serial";
import { jitteredPollDelay } from "./lib/poll-jitter";
import { LocalExecutionLifecycle } from "./worker/local-execution";

// --- Run sandbox (Landlock isolation for tofu/terraform) ---
// Terraform/OpenTofu runs are executed through landlock-runner, which applies
// a filesystem allow-list (workdir + binary dir + system libraries) to itself
// before exec. Provider plugins and local-exec provisioners inherit the
// restrictions, so they cannot see STORAGE_DIR (DB, encryption key, state
// archives) or other workspaces. The sandbox is required by default
// (TERRENCE_RUN_SANDBOX unset means sandboxed); disable it explicitly with
// TERRENCE_RUN_SANDBOX=false.
const RUN_SANDBOX_REQUIRED = runSandboxRequired();
const runSandbox = RUN_SANDBOX_REQUIRED && RunSandbox.isUsable() ? new RunSandbox() : null;
const localExecutionLifecycle = new LocalExecutionLifecycle({
  concurrencyLimit: (): number => integerSetting("TERRENCE_RUN_CONCURRENCY"),
});
const POLICY_EVALUATION_TIMEOUT_MS = 30_000;

function executionArtifactPublicationFence(runId: string): (publish: () => Promise<void>) => Promise<void> {
  return async (publish): Promise<void> => withCurrentRunExecutionFence(runId, publish);
}

if (RUN_SANDBOX_REQUIRED && runSandbox === null) {
  log.error(
    "Run sandbox is required (the default) but Landlock is unavailable. " +
      "Runs will FAIL until Landlock is enabled on the host kernel or the sandbox is disabled. " +
      "Set TERRENCE_RUN_SANDBOX=false, or use `docker compose -f docker-compose.yml -f docker-compose.unsandboxed.yml up -d`. " +
      "See https://docs.kernel.org/userspace-api/landlock.html",
  );
}
// Prominent warning whenever unsandboxed execution is explicitly enabled
// (todo 89): the opt-out is insecure by definition, so it must be impossible
// to miss in the logs.
if (!RUN_SANDBOX_REQUIRED) {
  log.warn(
    "!!! RUN SANDBOX DISABLED (TERRENCE_RUN_SANDBOX=false) — IaC runs execute " +
      "WITHOUT filesystem isolation. Provider plugins and local-exec provisioners " +
      "run with this process's service identity and can read STORAGE_DIR, the " +
      "database, and encryption keys. This mode is only intended for hosts whose " +
      "kernel cannot provide Landlock (Linux >= 5.13, CONFIG_SECURITY_LANDLOCK).",
  );
}

/**
 * Guard used by run/apply/assessment entry points: if the sandbox is required
 * but unavailable, refuse to execute anything rather than silently running
 * unsandboxed IaC. Throws an Error that surfaces as a failed run.
 */
function assertRunSandboxAvailable(): void {
  if (!RUN_SANDBOX_REQUIRED) return;
  if (runNetDenyEnabled() && probeLandlockAbi() < 4) {
    throw new Error(
      "Run network isolation requires Landlock ABI >= 4 (TERRENCE_RUN_NET_POLICY=deny). " +
        `Host ABI is ${probeLandlockAbi()}. Upgrade the kernel or set TERRENCE_RUN_NET_POLICY=allow.`,
    );
  }
  if (runSandbox === null) {
    throw new Error(
      "Run sandbox unavailable: Landlock is not enabled on this host kernel. " +
        "Enable Landlock (Linux >= 5.13, CONFIG_SECURITY_LANDLOCK) or set TERRENCE_RUN_SANDBOX=false " +
        "to run without isolation. See https://docs.kernel.org/userspace-api/landlock.html",
    );
  }
}

/**
 * Policy engines execute administrator-supplied policy source and must use
 * the same isolation boundary as IaC runs. Tests and the explicit insecure
 * opt-out may run without Landlock; production's default is fail-closed.
 */
function policyEvaluationSandbox(): RunSandbox | null {
  if (envFlag("SIMULATED_RUNS") || !runSandboxRequired()) return null;
  if (!RunSandbox.isUsable() || !RunSandbox.hasRunner()) {
    throw new Error("Landlock sandbox is required but unavailable for policy evaluation");
  }
  return new RunSandbox();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object" || !("code" in error)) return undefined;
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? code : undefined;
}

function isMissingFileError(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

function isExpectedProcessTerminationError(error: unknown): boolean {
  if (["ENOENT", "ESRCH"].includes(errorCode(error) ?? "")) return true;
  return /(?:already exited|no such process|not running)/i.test(errorMessage(error));
}

function logBestEffortFailure(message: string, context: Readonly<Record<string, unknown>>, error: unknown): void {
  log.warn(message, { ...context, error: errorMessage(error) });
}

function logProcessTerminationFailure(error: unknown, context: Readonly<Record<string, unknown>>): void {
  if (!isExpectedProcessTerminationError(error)) {
    logBestEffortFailure("Failed to terminate run process", context, error);
  }
}

/** Executor policy check (36-39): returns an error message when local execution is forbidden. */
export function executorPolicyAllowsLocal(
  workspace: Readonly<{ trustedExecution?: boolean | null; executionMode?: string | null }>,
  project: Readonly<{ allowedExecutionModes?: string | null }> | null,
  organization: Readonly<{ requireHardIsolation?: boolean | null }> | null,
): string | null {
  // Per-workspace: untrusted workspaces must not run locally.
  if (workspace.trustedExecution === false)
    return "Workspace is marked untrusted: local execution is refused. Use an isolated executor (agent/container).";
  // Per-project: if allowedExecutionModes is set, local "remote" must be listed.
  if (project?.allowedExecutionModes !== null && project?.allowedExecutionModes !== undefined) {
    const allowed = project.allowedExecutionModes
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!allowed.includes("remote") && !allowed.includes("local")) {
      return `Project restricts execution to [${allowed.join(", ")}]; local execution is not allowed.`;
    }
  }
  // Per-organization: require hard isolation means no local Landlock.
  if (organization?.requireHardIsolation === true)
    return "Organization requires hard isolation: local execution is disabled.";
  return null;
}

/** Resolve the run workdir (tmpdir-based; the sandbox allow-lists it per run). */
export function runWorkDir(runId: string): string {
  return runSandbox !== null ? runSandbox.workDirFor(runId) : join(tmpdir(), "terrence", "runs", runId);
}

const LOCAL_BACKEND_OVERRIDE = 'terraform {\n  backend "local" {}\n}\n';
const activeNativeRuns = new Map<string, NativeRun>();

function launchNativeOwner(runId: string, phase: "plan" | "apply", cwd: string): NativeLaunch {
  return async (args, cgroupRoot, controlDirectory, timeoutMs) => {
    if (getRunCgroup(runId) !== cgroupRoot) throw new Error("Native owner must use the run's leased cgroup");
    await writeFile(join(cgroupRoot, "cgroup.subtree_control"), "+pids +memory");
    const launcher = join(cgroupRoot, `native-owner-${crypto.randomUUID()}`);
    await mkdir(launcher, { mode: 0o700 });
    try {
      const child = spawnRunProcess(
        runId,
        args,
        { cwd, env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe", cgroupOverride: launcher },
        null,
      );
      const output = captureProcessOutput(child.stdout, child.stderr, controlDirectory, "native-owner");
      const [code, captured] = await waitForTrackedProcess(runId, phase, child, output, timeoutMs);
      return {
        code,
        stdout: await readCapturedJson(captured, "Native owner result"),
        stderr: (await readFile(captured.stderr.path, "utf8")).slice(0, 16384),
      };
    } finally {
      await rmdir(launcher).catch((error: unknown) => {
        log.warn("Failed to remove native owner launcher cgroup", { runId, launcher, error });
      });
    }
  };
}

async function runNativePlan(
  runId: string,
  native: NativeRun,
  run: PlanRunFlags,
  executionDir: string,
  workRoot: string,
  files: PlanExecutionContext,
  timeoutMs: number,
): Promise<Readonly<{ proceed: boolean; planHasChanges: boolean; resolvedBinaryPath: string }>> {
  const group = getRunCgroup(runId);
  if (group === null) throw new Error("Native policy execution requires a delegated run cgroup");
  await db
    .update(runs)
    .set({ terraformVersion: "1.17.1" })
    .where(runExecutionFenceCondition(runId, eq(runs.id, runId)));
  const launch = launchNativeOwner(runId, "plan", executionDir);
  const output = async (text: string): Promise<void> => {
    if (text !== "") await writeLog(runId, "plan", text);
  };
  await writeLog(runId, "plan", "[terrence] Initializing the native policy runtime and Terraform configuration.");
  await runNativeStage(db, native, "init", workRoot, executionDir, files.envVars, [], group, timeoutMs, launch, output);
  if (await returnIfRunCanceled(runId))
    return { proceed: false, planHasChanges: true, resolvedBinaryPath: native.profile.runtime.engine.path };
  const args = buildPlanArgs(native.profile.runtime.engine.path, run, files.tfVarsLines, files.runTfVarsLines)
    .slice(2)
    .filter((arg) => !["-no-color", "-input=false", "-detailed-exitcode"].includes(arg) && !arg.startsWith("-out="));
  await writeLog(runId, "plan", "[terrence] Planning with native policy enforcement.");
  const result = await runNativeStage(
    db,
    native,
    "plan",
    workRoot,
    executionDir,
    files.envVars,
    args,
    group,
    timeoutMs,
    launch,
    output,
  );
  return {
    proceed: !(await returnIfRunCanceled(runId)),
    planHasChanges: result.exitCode !== 0,
    resolvedBinaryPath: native.profile.runtime.engine.path,
  };
}

async function writeLocalBackendOverride(executionDir: string): Promise<void> {
  await writeFile(join(executionDir, "terrence_backend_override.tf"), LOCAL_BACKEND_OVERRIDE, { mode: 0o600 });
}

type SavedPlanMetadata = Readonly<{
  sha256: string;
  stateId: string | null;
  stateSerial: number;
  configurationVersionId: string | null;
}>;

class SavedPlanIntegrityError extends Error {
  constructor() {
    super("Saved plan integrity check failed.");
    this.name = "SavedPlanIntegrityError";
  }
}

function savedPlanDirectory(runId: string): string {
  return join(storageDir, "saved-plans", runId);
}

export async function cleanupSavedPlan(runId: string): Promise<void> {
  await rm(savedPlanDirectory(runId), { recursive: true, force: true });
  await cleanupNativeRun(runId);
}

export async function cleanupRunWorkDir(runId: string): Promise<void> {
  // Issue #579: never automatically remove a work directory that is the only
  // remaining recovery source. This guards every path at once: the run
  // finally below, late scheduled sweeps, and the cancel/discard endpoints.
  if (isRunWorkDirPreserved(runId)) return;
  if (runSandbox !== null) await removeSandboxWorkDir(runId);
  else await rm(runWorkDir(runId), { recursive: true, force: true });
}

const scheduledRunWorkDirCleanups = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleRunWorkDirCleanup(runId: string, delayMs = 6_000): void {
  // Apply/run finalizers can discover the same failed cleanup independently.
  // Keep one retry per run so repeated stop signals cannot create a timer
  // pile-up or race two removals against recovery preservation.
  if (scheduledRunWorkDirCleanups.has(runId)) return;
  const timer = setTimeout((): void => {
    scheduledRunWorkDirCleanups.delete(runId);
    void cleanupRunWorkDir(runId).catch((error: unknown): void => {
      logBestEffortFailure("Scheduled run workdir cleanup failed", { runId }, error);
    });
  }, delayMs);
  timer.unref?.();
  scheduledRunWorkDirCleanups.set(runId, timer);
}

/** Test-only visibility for idempotent cleanup scheduling. */
export function runWorkDirCleanupTimerCountForTests(runId: string): number {
  return scheduledRunWorkDirCleanups.has(runId) ? 1 : 0;
}

/** Test-only cleanup for scheduled workdir retries. */
export function clearRunWorkDirCleanupTimersForTests(): void {
  for (const [runId, timer] of scheduledRunWorkDirCleanups.entries()) {
    clearTimeout(timer);
    scheduledRunWorkDirCleanups.delete(runId);
  }
}

// Issue #579: run IDs whose recovery capture failed after finding state.
// The work directory is then the only remaining source and must be spared by
// every automatic cleanup (the apply finally and the run finally below, plus
// any late scheduled sweep) so it survives for manual recovery. Entries are
// deliberately never removed: they are small, rare, and "leave it alone"
// must outlive any later automatic pass within this process.
const runsWithPreservedWorkDir = new Set<string>();

function preserveRunWorkDirForRecovery(runId: string): void {
  runsWithPreservedWorkDir.add(runId);
}

function isRunWorkDirPreserved(runId: string): boolean {
  return runsWithPreservedWorkDir.has(runId);
}

function savedPlanFile(runId: string): string {
  return join(savedPlanDirectory(runId), "tfplan");
}

function savedPlanMetadataFile(runId: string): string {
  return join(savedPlanDirectory(runId), "metadata.json");
}

async function persistSavedPlan(
  runId: string,
  executionDir: string,
  state: Readonly<{ id: string | null; serial: number }>,
  configurationVersionId: string | null,
  simulated: boolean,
  nativeEvaluationId?: string,
): Promise<SavedPlanMetadata> {
  const directory = savedPlanDirectory(runId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporaryPlan = join(directory, `.tfplan-${crypto.randomUUID()}`);
  const bytes =
    (await nativePlanBytes(runId, nativeEvaluationId)) ??
    (await readConfinedSavedPlan(runWorkDir(runId), executionDir).catch((error: unknown): Buffer => {
      if (isMissingFileError(error)) {
        if (simulated) return Buffer.from("terrence-simulated-plan\n");
        throw new Error("Terraform did not produce a saved plan file.");
      }
      throw error;
    }));
  const metadata: SavedPlanMetadata = {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    stateId: state.id,
    stateSerial: state.serial,
    configurationVersionId,
  };
  await writeFile(temporaryPlan, await encryptSecret(bytes.toString("base64")), { mode: 0o600 });
  const temporaryMetadata = join(directory, `.metadata-${crypto.randomUUID()}`);
  await writeFile(temporaryMetadata, JSON.stringify(metadata), { mode: 0o600 });
  try {
    await withCurrentRunExecutionFence(runId, async (): Promise<void> => {
      await rename(temporaryPlan, savedPlanFile(runId));
      await rename(temporaryMetadata, savedPlanMetadataFile(runId));
    });
  } catch (error: unknown) {
    await Promise.all([
      rm(temporaryPlan, { force: true }).catch((): void => undefined),
      rm(temporaryMetadata, { force: true }).catch((): void => undefined),
    ]);
    throw error;
  }
  return metadata;
}

async function readSavedPlanMetadata(runId: string): Promise<SavedPlanMetadata | undefined> {
  const path = savedPlanMetadataFile(runId);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error: unknown) {
    if (isMissingFileError(error)) return undefined;
    throw new Error(`Could not read saved plan metadata for run ${runId}: ${errorMessage(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error: unknown) {
    throw new Error(`Saved plan metadata for run ${runId} is invalid JSON: ${errorMessage(error)}`);
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new Error(`Saved plan metadata for run ${runId} has an invalid shape.`);
  }
  const value = parsed as Record<string, unknown>;
  if (typeof value["sha256"] !== "string" || typeof value["stateSerial"] !== "number") {
    throw new Error(`Saved plan metadata for run ${runId} has an invalid shape.`);
  }
  const stateId = value["stateId"];
  const configurationVersionId = value["configurationVersionId"];
  if (
    !Object.hasOwn(value, "stateId") ||
    !Object.hasOwn(value, "configurationVersionId") ||
    (stateId !== null && typeof stateId !== "string") ||
    (configurationVersionId !== null && typeof configurationVersionId !== "string")
  ) {
    throw new Error(`Saved plan metadata for run ${runId} has an invalid shape.`);
  }
  return {
    sha256: value["sha256"],
    stateId: stateId,
    stateSerial: value["stateSerial"],
    configurationVersionId: configurationVersionId,
  };
}

async function restoreSavedPlan(runId: string, executionDir: string): Promise<SavedPlanMetadata | undefined> {
  const metadata = await readSavedPlanMetadata(runId);
  if (metadata === undefined || !(await exists(savedPlanFile(runId)))) return undefined;
  const stored = await readFile(savedPlanFile(runId));
  const storedText = stored.toString("utf8");
  const bytes = isEncryptedSecret(storedText) ? Buffer.from(await decryptSecret(storedText), "base64") : stored;
  const checksum = createHash("sha256").update(bytes).digest("hex");
  if (checksum !== metadata.sha256) throw new SavedPlanIntegrityError();
  await writeConfinedSavedPlan(runWorkDir(runId), executionDir, bytes);
  return metadata;
}

async function recordPlanInput(
  runId: string,
  state: Readonly<{ id: string | null; serial: number }>,
  savedPlan: SavedPlanMetadata | undefined,
): Promise<void> {
  const current = await db.query.runs.findFirst({
    where: eq(runs.id, runId),
    columns: { status: true, statusTimestamps: true, statusMetadataSchemaVersion: true },
  });
  if (current === undefined) throw new Error(`Run ${runId} disappeared while recording its plan input.`);
  const currentTimestamps =
    parsePersistedStatusMetadata(current.statusTimestamps, current.statusMetadataSchemaVersion, runId) ?? {};
  const timestamps = {
    ...currentTimestamps,
    ...(state.id === null ? {} : { "input-state-version-id": state.id }),
    "input-state-serial": String(state.serial),
    ...(savedPlan === undefined ? {} : { "saved-plan-sha256": savedPlan.sha256 }),
  };
  const updated = await db
    .update(runs)
    .set({ statusTimestamps: timestamps, statusMetadataSchemaVersion: 1 })
    .where(runExecutionFenceCondition(runId, and(eq(runs.id, runId), eq(runs.status, current.status))))
    .returning({ id: runs.id });
  if (updated.length === 0) throw new Error(`Run ${runId} changed while recording its plan input.`);
}

// Warn once per (run, phase) so a burst of log writes cannot flood the log
// output, while the failure counter still tracks every lost write.
const MAX_WARNED_RUN_LOG_FAILURES = 1000;
const warnedRunLogFailures = new Set<string>();

function pruneWarnedRunLogFailuresIfNeeded(): void {
  if (warnedRunLogFailures.size <= MAX_WARNED_RUN_LOG_FAILURES) return;
  const targetSize = Math.floor(MAX_WARNED_RUN_LOG_FAILURES / 2);
  const toDelete = warnedRunLogFailures.size - targetSize;
  let deleted = 0;
  for (const key of warnedRunLogFailures) {
    warnedRunLogFailures.delete(key);
    deleted++;
    if (deleted >= toDelete) break;
  }
}

export function warnedRunLogFailuresSizeForTests(): number {
  return warnedRunLogFailures.size;
}

export function clearWarnedRunLogFailuresForTests(): void {
  warnedRunLogFailures.clear();
}

export function addWarnedRunLogFailureForTests(key: string): void {
  warnedRunLogFailures.add(key);
  pruneWarnedRunLogFailuresIfNeeded();
}

type TrackedRunProcess = Readonly<{
  pid: number | null;
  kill: (signal?: string | number) => void;
  exited: Promise<number>;
  stdout?: Readonly<ReadableStream<Uint8Array>>;
  stderr?: Readonly<ReadableStream<Uint8Array>>;
}>;

function killTrackedProcess(
  child: TrackedRunProcess,
  signal: "SIGINT" | "SIGKILL",
  runId: string,
  phase: string,
): void {
  try {
    child.kill(signal);
  } catch (error: unknown) {
    logProcessTerminationFailure(error, { runId, phase, pid: child.pid, signal });
  }
}

const activeRunProcesses = new Map<string, Set<TrackedRunProcess>>();
/** Per-run cgroup paths (kanban 8/9). Empty when cgroups are unavailable. */
const activeRunCgroups = new Map<string, string>();
type CancellationEscalationTimer = ReturnType<typeof setTimeout>;
const cancellationEscalationTimers = new Map<string, Map<number | null, CancellationEscalationTimer>>();

function clearCancellationEscalationTimers(runId: string): void {
  const timers = cancellationEscalationTimers.get(runId);
  if (timers === undefined) return;
  for (const timer of timers.values()) clearTimeout(timer);
  cancellationEscalationTimers.delete(runId);
}

/**
 * Keep the process-group grace period alive independently of the tracked leader
 * and release the timer when it fires. A per-run/process-group key prevents
 * repeated cancellation requests from accumulating identical timers.
 */
function scheduleCancellationEscalation(runId: string, pgid: number | null): void {
  const timers = cancellationEscalationTimers.get(runId) ?? new Map<number | null, CancellationEscalationTimer>();
  if (timers.has(pgid)) return;
  const timer = setTimeout((): void => {
    const current = cancellationEscalationTimers.get(runId);
    current?.delete(pgid);
    if (current?.size === 0) cancellationEscalationTimers.delete(runId);
    terminateProcessGroup(pgid, "SIGKILL");
    // Cgroup backstop: after grace, hard-kill any straggler the group
    // signals missed (daemonizers, setpgid escapes).
    if (activeRunCgroups.get(runId) !== undefined) killRunCgroup(runId);
  }, 5_000);
  timer.unref?.();
  timers.set(pgid, timer);
  cancellationEscalationTimers.set(runId, timers);
}

/** Test-only visibility for cancellation timer lifecycle assertions. */
export function cancellationEscalationTimerCountForTests(runId: string): number {
  return cancellationEscalationTimers.get(runId)?.size ?? 0;
}

/** Test-only timer identity for proving repeated cancellation reuses a timer. */
export function cancellationEscalationTimerForTests(runId: string): CancellationEscalationTimer | undefined {
  return cancellationEscalationTimers.get(runId)?.values().next().value;
}

/** Test-only visibility for whether an escalation timer retains the event loop. */
export function cancellationEscalationTimerReferencedForTests(runId: string): boolean | undefined {
  const timer = cancellationEscalationTimers.get(runId)?.values().next().value;
  if (timer === undefined) return undefined;
  const hasRef = (timer as unknown as { hasRef?: () => boolean }).hasRef;
  return typeof hasRef === "function" ? hasRef.call(timer) : undefined;
}

/** Test-only cleanup for the timer and process tracking hooks. */
export function clearCancellationEscalationTimersForTests(): void {
  for (const runId of cancellationEscalationTimers.keys()) clearCancellationEscalationTimers(runId);
}

/** Register a synthetic process for cancellation lifecycle tests. */
export function trackRunProcessForTests(runId: string, process: TrackedRunProcess): void {
  trackRunProcess(runId, process);
}

/** Clear synthetic process registrations after cancellation lifecycle tests. */
export function clearTrackedRunProcessesForTests(): void {
  activeRunProcesses.clear();
}

/** Create the run's cgroup (limits applied) when the host allows it. */
export function prepareRunCgroup(runId: string): string | null {
  const path = createRunCgroup(runId);
  if (path !== null) activeRunCgroups.set(runId, path);
  return path;
}

export function getRunCgroup(runId: string): string | null {
  return activeRunCgroups.get(runId) ?? null;
}

function spawnRunProcess(
  runId: string,
  args: readonly string[],
  options: {
    cwd: string;
    env?: Record<string, string>;
    stdout?: "pipe" | "ignore" | "inherit";
    stderr?: "pipe" | "ignore" | "inherit";
    extraRo?: readonly string[];
    cgroupOverride?: string;
  },
  sandbox?: RunSandbox | null,
  requireExecutionLease = true,
): TrackedRunProcess {
  if (requireExecutionLease) assertLocalRunExecutionLease(runId);
  const cgroup = options.cgroupOverride ?? activeRunCgroups.get(runId) ?? null;
  if (sandbox !== undefined && sandbox !== null) {
    const proc = sandbox.spawnGeneric(args, {
      cwd: options.cwd,
      env: options.env ?? {},
      cgroup,
      extraRo: options.extraRo ?? [],
    });
    return trackRunProcess(runId, proc);
  }
  const spawnOpts: Record<string, unknown> = {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdout: options.stdout ?? "pipe",
    stderr: options.stderr ?? "pipe",
    detached: true,
  };
  if (cgroup !== null && cgroup !== "") {
    spawnOpts["cgroup"] = cgroup;
  }
  const proc = spawn(args as string[], spawnOpts as never);
  return trackRunProcess(runId, proc);
}

function trackRunProcess(runId: string, process: unknown): TrackedRunProcess {
  const child = process as TrackedRunProcess & { pid?: number | null };
  // Each tracked run subprocess is spawned with `detached: true`, making it the
  // leader of its own process group. That lets cancellation terminate the
  // whole group — the CLI binary, any shell wrapper, and all of its
  // grandchildren (providers, provisioners) — in one operation. Without a
  // dedicated group, a negative-pid kill would also target the worker's own
  // group.
  const tracked = {
    pid: child.pid ?? null,
    kill: (signal?: string | number): void => {
      child.kill(signal);
    },
    exited: child.exited,
    stdout: child.stdout,
    stderr: child.stderr,
  } as TrackedRunProcess;
  const processes = activeRunProcesses.get(runId) ?? new Set<TrackedRunProcess>();
  processes.add(tracked);
  activeRunProcesses.set(runId, processes);
  void tracked.exited.then(
    (): void => {
      processes.delete(tracked);
      if (processes.size === 0) activeRunProcesses.delete(runId);
    },
    (): void => {
      processes.delete(tracked);
      if (processes.size === 0) activeRunProcesses.delete(runId);
    },
  );
  return tracked;
}

/**
 * Terminate every process in a run's process group via a negative-pid signal.
 *
 * Targeting the group (not just the leader) is what reaps backgrounded
 * descendants: IaC runs spawn providers, local-exec shells, and `sleep &`
 * children whose SIGINT is ignored, so a signal sent only to the leader would
 * orphan them.
 *
 * PID-reuse safety: a negative-pid kill signals every member of the group
 * whose id equals `pid`. Once the last descendant exits, the group is empty
 * and the kernel returns ESRCH (caught below). A later unrelated process that
 * reuses `pid` as its own group id is a non-issue here — the escalation window
 * is seconds, far shorter than any realistic reuse horizon, and the group is
 * gone long before then. This matches the cooperative process-group
 * termination used by standard IaC run engines.
 */
function terminateProcessGroup(pid: number | null, signal: "SIGINT" | "SIGKILL"): void {
  if (pid === null || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch (error: unknown) {
    logProcessTerminationFailure(error, { pid, signal, scope: "process-group" });
  }
}

/** Deletion must wait for local process exit, including cancellation escalation. */
export function hasActiveRunExecution(runId: string): boolean {
  return (
    localExecutionLifecycle.hasRunExecution(runId) ||
    activeRunProcesses.has(runId) ||
    activeRunCgroups.has(runId) ||
    cancellationEscalationTimers.has(runId)
  );
}

/** Stop the actual Terraform process before a canceled run can report success. */
export function cancelRunExecution(runId: string, force = false): void {
  const signal = force ? "SIGKILL" : "SIGINT";
  // Cgroup cancellation (todo 9) first when the run has a group: cgroup.kill
  // is atomic kernel-side and reaches daemonized/double-forked descendants
  // that escape process-group termination. Process-group signals still fire
  // as the primary path; the cgroup kill is the backstop, and only escalates
  // immediately on force.
  if (force) {
    for (const pgid of cancellationEscalationTimers.get(runId)?.keys() ?? []) {
      terminateProcessGroup(pgid, "SIGKILL");
    }
    clearCancellationEscalationTimers(runId);
    killRunCgroup(runId);
  }
  for (const child of activeRunProcesses.get(runId) ?? []) {
    const pgid = child.pid;
    // Kill the whole process group, not just the tracked leader. IaC runs spawn
    // descendants — providers, local-exec shells, and backgrounded commands
    // (e.g. `sleep &`) — some of which ignore SIGINT. Only SIGKILL cannot be
    // ignored, so it is what guarantees no orphan survives cancellation.
    terminateProcessGroup(pgid, signal);
    killTrackedProcess(child, signal, runId, "cancel");
    if (!force) {
      // Grace period for a clean shutdown (tofu writes partial state, releases
      // locks), then force-kill anything still left in the group. This
      // escalation is intentionally NOT cancelled when the tracked leader
      // exits: the leader dying does not mean the process group is empty,
      // because orphaned descendants keep the group alive until they too are
      // reaped. Escalating to the group — not just the tracked child — is what
      // terminates those orphans.
      scheduleCancellationEscalation(runId, pgid);
    }
  }
}

export function terminateActiveRunExecutions(): void {
  const runIds = new Set([
    ...activeRunProcesses.keys(),
    ...activeRunCgroups.keys(),
    ...cancellationEscalationTimers.keys(),
  ]);
  for (const runId of runIds) cancelRunExecution(runId, true);
}

export function terminateActiveAssessmentExecutions(): void {
  const processKeys = new Set(
    [...activeRunProcesses.keys()].filter((runId): boolean => runId.startsWith("assessment-")),
  );
  for (const assessmentId of activeAssessmentExecutionIds) processKeys.add(`assessment-${assessmentId}`);
  for (const processKey of processKeys) cancelRunExecution(processKey, true);
}

/** Tear down a finished run's cgroup. Call from run finalization/cleanup. */
export function cleanupRunCgroup(runId: string): void {
  if (!activeRunCgroups.delete(runId)) return;
  destroyRunCgroup(runId);
}

async function runWasCanceled(runId: string): Promise<boolean> {
  const row = await db.query.runs.findFirst({ where: eq(runs.id, runId), columns: { status: true } });
  return row?.status === "canceled" || row?.status === "force_canceled";
}

/** Plan-phase cancel exit (issue #615): leave a user-visible line so a
 *  canceled run never ends in log silence or, worse, an internal
 *  state-machine error. Returns true when the caller must return. */
async function returnIfRunCanceled(runId: string): Promise<boolean> {
  if (!(await runWasCanceled(runId))) return false;
  await writeLog(runId, "plan", "[terrence] Run canceled.");
  return true;
}

type RunLogPhase = "plan" | "apply";
type RunDiagnosticLevel = "info" | "warn" | "error";

type RunDiagnosticFields = Readonly<Record<string, unknown>>;

async function writeLog(runId: string, phase: RunLogPhase, outputText: string): Promise<void> {
  if (!localRunExecutionEvidenceAllowed(runId)) return;
  try {
    await db.insert(logs).values({
      id: crypto.randomUUID(),
      runId,
      phase,
      outputText,
      createdAt: Date.now(),
    });
  } catch (error: unknown) {
    if (isDiskFullError(error)) markStorageDegraded("run log writes are failing (disk full)");
    recordFailure("runLogWrites");
    const key = `${runId}:${phase}`;
    if (!warnedRunLogFailures.has(key)) {
      warnedRunLogFailures.add(key);
      pruneWarnedRunLogFailuresIfNeeded();
      log.error("Failed to persist run log output", {
        runId,
        phase,
        error,
      });
    }
  }
}

/** Persist machine-readable context beside human-readable run output. */
async function writeRunDiagnostic(
  runId: string,
  phase: RunLogPhase,
  level: RunDiagnosticLevel,
  event: string,
  message: string,
  fields: RunDiagnosticFields = {},
): Promise<void> {
  const record = {
    ...fields,
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    level,
    event,
    runId,
    phase,
    message,
  };
  await writeLog(runId, phase, `[terrence diagnostic] ${safeJsonStringify(record)}`);
}

type RunStatusExtra = Readonly<
  Partial<
    Pick<
      typeof runs.$inferInsert,
      | "planResourceAdditions"
      | "planResourceChanges"
      | "planResourceDestructions"
      | "planResourceImports"
      | "applyResourceAdditions"
      | "applyResourceChanges"
      | "applyResourceDestructions"
      | "applyResourceImports"
    >
  >
>;

async function updateRunStatus(runId: string, status: string, extra?: RunStatusExtra): Promise<void> {
  const now = new Date().toISOString();
  const statusKey = status.replace(/_/g, "-") + "-at";
  const trigger =
    status === "planning"
      ? "run:planning"
      : status === "applying"
        ? "run:applying"
        : status === "applied" || status === "planned_and_finished"
          ? "run:completed"
          : status === "errored"
            ? "run:errored"
            : status === "policy_soft_failed" || status === "planned_and_saved"
              ? "run:needs_attention"
              : undefined;
  let workspaceId: string | null = null;
  try {
    const committed = await db.transaction(async (transaction): Promise<boolean> => {
      const tx = transaction as unknown as typeof db;
      const existing = await tx.query.runs.findFirst({
        where: eq(runs.id, runId),
        columns: { statusTimestamps: true, statusMetadataSchemaVersion: true, status: true, workspaceId: true },
      });
      if (existing === undefined) return false;
      workspaceId = existing.workspaceId;
      const existingTimestamps =
        parsePersistedStatusMetadata(existing.statusTimestamps, existing.statusMetadataSchemaVersion, runId) ?? {};
      // State machine guard: illegal writes are rejected, not merely logged.
      // Otherwise a canceled worker can overwrite the terminal cancellation with
      // "applied" after the operator action has already returned.
      const currentStatus = existing.status;
      if (currentStatus !== status && !canTransitionRunStatus(currentStatus, status)) {
        throw new Error(`Illegal run status transition for ${runId}: ${currentStatus} -> ${status}`);
      }
      const timestamps = { ...existingTimestamps, [statusKey]: now };
      const updated = await tx
        .update(runs)
        .set({ status, statusTimestamps: timestamps, statusMetadataSchemaVersion: 1, ...(extra ?? {}) })
        .where(runExecutionFenceCondition(runId, and(eq(runs.id, runId), eq(runs.status, currentStatus))))
        .returning({ id: runs.id });
      if (updated.length === 0) {
        // A concurrent cancel/force-cancel won the race after the read above.
        // Do not publish or notify a transition that was not persisted.
        throw new Error(`Run ${runId} status transition to ${status} lost its compare-and-set race`);
      }
      if (trigger !== undefined) await enqueueRunNotificationOutboxTx(tx, runId, trigger, status);
      return true;
    });
    if (!committed) {
      // The run record was deleted mid-execution (issue #693): there is no
      // state left to publish to. Stand down quietly instead of throwing a
      // compare-and-set error that escapes as an unhandled rejection and
      // crashes the worker.
      log.warn(`Run ${runId} no longer exists; skipping status update to ${status}`, { runId, status });
      return;
    }
  } catch (err: unknown) {
    log.error(`Failed to update run ${runId} status to ${status}`, {
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
  void reportRunVcsStatus(runId, status);
  // Publish the transition on the in-process bus so authenticated SSE
  // clients (10.20) can refresh without polling. The org lookup is one
  // cheap indexed read per transition; the event is dropped for clients
  // that are not members of the run's organization.
  if (workspaceId !== null) {
    const workspace = await db.query.workspaces.findFirst({
      where: eq(workspaces.id, workspaceId),
      columns: { orgId: true },
    });
    publish("run.status", {
      "run-id": runId,
      "workspace-id": workspaceId,
      "org-id": workspace?.orgId ?? null,
      status,
      at: now,
    });
    scheduleExplorerInventory(workspaceId);
  }
  // Terminal states close the run credential (the reference format run-token model): the token
  // is revoked before the status update returns, so the credential is dead the
  // moment callers observe the terminal state.
  if (isTerminalRunStatus(status)) {
    await cleanupRunToken(runId);
  }
}

/** Parse Terraform/OpenTofu plan and apply summaries into persisted resource counts. */
function parseResourceCounts(output: string): PlanResourceCounts {
  const plan = /(?:^|\n)Plan:\s*([^\n]+)/.exec(output)?.[1];
  const apply = /Apply complete!\s+Resources:\s*([^\n]+)/.exec(output)?.[1];
  const summary = plan ?? apply ?? "";
  const count = (pattern: RegExp): number => Number.parseInt(pattern.exec(summary)?.[1] ?? "0", 10);
  return {
    additions: count(plan === undefined ? /(\d+)\s+added\b/ : /(\d+)\s+to add\b/),
    changes: count(plan === undefined ? /(\d+)\s+changed\b/ : /(\d+)\s+to change\b/),
    destructions: count(plan === undefined ? /(\d+)\s+destroyed\b/ : /(\d+)\s+to destroy\b/),
    imports: count(plan === undefined ? /(\d+)\s+imported\b/ : /(\d+)\s+to import\b/),
  };
}

/** Issue #618: fetch only the log rows that can hold a plan/apply summary
 * line instead of loading the whole phase log into memory to run four
 * regexes over it. A summary keyword split across chunk rows matches
 * neither here nor in the old full-log scan, so results are equivalent. */
async function findSummaryLogRows(runId: string, phase: RunLogPhase): Promise<string[]> {
  const rows = await db.query.logs.findMany({
    where: and(
      eq(logs.runId, runId),
      eq(logs.phase, phase),
      or(like(logs.outputText, "%Plan:%"), like(logs.outputText, "%Apply complete!%")),
    ),
    columns: { outputText: true },
    orderBy: [asc(logs.createdAt), asc(logs.id)],
    limit: 10,
  });
  return rows.map((row: Readonly<{ outputText: string }>): string => row.outputText);
}

type JsonObject = Readonly<Record<string, unknown>>;

type StoredCheckSummary = Readonly<{
  passed: number;
  failed: number;
  errored: number;
  unknown: number;
}>;

function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function checkStatus(value: unknown): "passed" | "failed" | "errored" | "unknown" {
  switch (value) {
    case "pass":
    case "passed":
      return "passed";
    case "fail":
    case "failed":
      return "failed";
    case "error":
    case "errored":
      return "errored";
    default:
      return "unknown";
  }
}

function checkAddress(check: JsonObject, index: number): { address: string; kind: string } {
  const address = asObject(check["address"]);
  const kind = typeof address?.["kind"] === "string" ? address["kind"] : "check";
  if (typeof address?.["to_display"] === "string") return { address: address["to_display"], kind };
  const parts = [address?.["type"], address?.["name"]].filter(
    (part: unknown): part is string => typeof part === "string" && part !== "",
  );
  return { address: parts.length > 0 ? `${kind}.${parts.join(".")}` : `check.${String(index + 1)}`, kind };
}

function checkMessage(check: JsonObject): string | null {
  const messages = (Array.isArray(check["instances"]) ? check["instances"] : [])
    .flatMap((instance: unknown): unknown[] => {
      const value = asObject(instance);
      return Array.isArray(value?.["problems"]) ? value["problems"] : [];
    })
    .map((problem: unknown): string | undefined => {
      const value = asObject(problem);
      return typeof value?.["message"] === "string" ? value["message"] : undefined;
    })
    .filter((message: string | undefined): message is string => message !== undefined);
  return messages.length === 0 ? null : messages.join("\n");
}

async function storePlanCheckResults(
  workspaceId: string,
  planJson: JsonObject,
  association: Readonly<{ assessmentResultId?: string; runId?: string }>,
  database: Pick<typeof db, "delete" | "insert"> = db,
): Promise<StoredCheckSummary> {
  const rawChecks = Array.isArray(planJson["checks"]) ? planJson["checks"] : [];
  if (association.runId !== undefined) {
    await database.delete(assessmentCheckResults).where(eq(assessmentCheckResults.runId, association.runId));
  } else if (association.assessmentResultId !== undefined) {
    await database
      .delete(assessmentCheckResults)
      .where(eq(assessmentCheckResults.assessmentResultId, association.assessmentResultId));
  }

  const summary = { passed: 0, failed: 0, errored: 0, unknown: 0 };
  const rows: (typeof assessmentCheckResults.$inferInsert)[] = [];
  for (const [index, rawCheck] of rawChecks.entries()) {
    const check = asObject(rawCheck);
    if (check === undefined) continue;
    const normalizedStatus = checkStatus(check["status"]);
    summary[normalizedStatus] += 1;
    const address = checkAddress(check, index);
    rows.push({
      id: newResourceId("checkrs"),
      workspaceId,
      assessmentResultId: association.assessmentResultId ?? null,
      runId: association.runId ?? null,
      address: address.address,
      kind: address.kind,
      status: normalizedStatus,
      message: checkMessage(check),
      detail: check,
      createdAt: Date.now(),
    });
  }
  if (rows.length > 0) await database.insert(assessmentCheckResults).values(rows);
  return summary;
}

function parseJsonObject(raw: string): JsonObject {
  const parsed = JSON.parse(raw) as unknown;
  const value = asObject(parsed);
  if (value === undefined) throw new Error("Terraform returned invalid JSON output.");
  return value;
}

const MAX_CAPTURED_JSON_BYTES = 16 * 1024 * 1024;

async function readCapturedFile(output: CapturedProcessOutput): Promise<string> {
  return readFile(output.stdout.path, "utf8");
}

async function readCapturedJson(output: CapturedProcessOutput, label: string): Promise<string> {
  if (output.stdout.bytes > MAX_CAPTURED_JSON_BYTES) {
    throw new Error(`${label} exceeds the ${MAX_CAPTURED_JSON_BYTES} byte limit`);
  }
  return readCapturedFile(output);
}

type PlanJsonCapture = Readonly<{ planJson: JsonObject; rawPath: string }>;

async function readPlanJson(
  runId: string,
  executionDir: string,
  planBinaryPath: string | undefined,
  timeoutMs: number,
  outputDirectory: string,
  requireExecutionLease = true,
  cancellationOwner: CancellationOwner = { kind: "run", id: runId },
): Promise<PlanJsonCapture | undefined> {
  const tfplanPath = join(executionDir, "tfplan");
  if (!(await exists(tfplanPath))) return undefined;
  const binaries = [
    ...new Set(
      [planBinaryPath, "tofu", "terraform"].filter(
        (binary: string | undefined): binary is string => typeof binary === "string" && binary !== "",
      ),
    ),
  ];
  for (const binary of binaries) {
    let captured: CapturedProcessOutput | undefined;
    let keepStdout = false;
    let outputPromise: Promise<CapturedProcessOutput> | undefined;
    try {
      if (!requireExecutionLease) assertAssessmentCoordinatorOwnership();
      const child = spawnRunProcess(
        runId,
        [binary, "show", "-json", tfplanPath],
        {
          cwd: executionDir,
          env: { PATH: processEnv("PATH") },
          stdout: "pipe",
          stderr: "pipe",
        },
        runSandbox,
        requireExecutionLease,
      );
      outputPromise = captureProcessOutput(child.stdout, child.stderr, outputDirectory, "terraform-show-json");
      const [exitCode, output] = await waitForTrackedProcess(
        runId,
        "plan",
        child,
        outputPromise,
        timeoutMs,
        cancellationOwner,
      );
      captured = output;
      if (exitCode === 0) {
        // Terraform show -json is a file-backed user artifact and may
        // legitimately exceed the auxiliary JSON response limit. Keep the
        // parse isolated to its private spool file rather than rejecting a
        // valid large plan at an arbitrary 16 MiB boundary.
        const planJson = parseJsonObject(await readCapturedFile(output));
        keepStdout = true;
        return { planJson, rawPath: output.stdout.path };
      }
      log.warn("Terraform plan JSON command failed", {
        runId,
        binary,
        exitCode,
        stderr: output.stderr.preview.trim().slice(0, 2_000),
      });
    } catch (error: unknown) {
      logBestEffortFailure("Failed to read Terraform plan JSON", { runId, binary }, error);
    } finally {
      captured ??= await outputPromise?.catch((): undefined => undefined);
      if (captured !== undefined) {
        await rm(captured.stderr.path, { force: true });
        if (!keepStdout) await rm(captured.stdout.path, { force: true });
      }
    }
  }
  return undefined;
}

/** Test-only seam for verifying HA lease requirements on plan JSON subprocesses. */
export async function readPlanJsonForTests(
  runId: string,
  executionDir: string,
  planBinaryPath: string | undefined,
  timeoutMs: number,
  outputDirectory: string,
  requireExecutionLease = true,
): Promise<PlanJsonCapture | undefined> {
  return readPlanJson(runId, executionDir, planBinaryPath, timeoutMs, outputDirectory, requireExecutionLease, {
    kind: requireExecutionLease ? "run" : "assessment",
    id: runId,
  });
}

function processEnv(key: string): string {
  return process.env[key] ?? "";
}

async function infracostEnvironment(gcpCredentialsPath: string): Promise<Record<string, string>> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && (key === "PATH" || key.startsWith("INFRACOST_"))) environment[key] = value;
  }
  const settings = await getSettings("cost");
  const stringSetting = (key: string): string | undefined => {
    const value = settings[key];
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  const mappedSettings: Readonly<Record<string, string | undefined>> = {
    INFRACOST_API_KEY: stringSetting("infracost-api-key"),
    AWS_ACCESS_KEY_ID: stringSetting("aws-access-key-id"),
    AWS_SECRET_ACCESS_KEY: stringSetting("aws-secret-key"),
    AZURE_CLIENT_ID: stringSetting("azure-client-id"),
    AZURE_CLIENT_SECRET: stringSetting("azure-client-secret"),
    AZURE_SUBSCRIPTION_ID: stringSetting("azure-subscription-id"),
    AZURE_TENANT_ID: stringSetting("azure-tenant-id"),
  };
  for (const [key, value] of Object.entries(mappedSettings)) {
    if (value !== undefined) environment[key] = value;
  }
  const gcpCredentials = settings["gcp-credentials"];
  if (typeof gcpCredentials === "string" && gcpCredentials !== "") {
    await writeFile(gcpCredentialsPath, gcpCredentials, { mode: 0o600 });
    environment["GOOGLE_APPLICATION_CREDENTIALS"] = gcpCredentialsPath;
  } else if (gcpCredentials !== null && typeof gcpCredentials === "object") {
    await writeFile(gcpCredentialsPath, JSON.stringify(gcpCredentials), { mode: 0o600 });
    environment["GOOGLE_APPLICATION_CREDENTIALS"] = gcpCredentialsPath;
  }
  return environment;
}

async function loadCostEstimateScope(runId: string): Promise<{
  timestamps: CostEstimateTimestamps;
  enabled: boolean;
}> {
  const run = await db.query.runs.findFirst({
    where: eq(runs.id, runId),
    columns: { statusTimestamps: true, workspaceId: true },
  });
  const statusTimestamps = run?.statusTimestamps ?? {};
  const timestamps: CostEstimateTimestamps = {
    "queued-at": statusTimestamps["planned-at"] ?? null,
    "pending-at": statusTimestamps["cost-estimating-at"] ?? new Date().toISOString(),
    "finished-at": null,
  };

  const workspace =
    run === undefined
      ? undefined
      : await db.query.workspaces.findFirst({ where: eq(workspaces.id, run.workspaceId), columns: { orgId: true } });
  if (workspace === undefined || !(await costEstimationEnabledForOrganization(workspace.orgId))) {
    return { timestamps, enabled: false };
  }
  return { timestamps, enabled: true };
}

async function writeDisabledCostEstimate(runId: string, timestamps: CostEstimateTimestamps): Promise<void> {
  await writeLog(runId, "plan", "[terrence] Cost estimation is disabled. Skipping.");
  const estimate = emptyCostEstimate("skipped_due_to_targeting", {
    ...timestamps,
    "finished-at": new Date().toISOString(),
  });
  await writeCostEstimateArtifact(runId, estimate, executionArtifactPublicationFence(runId));
}

async function resolveCostEstimateBinary(
  runId: string,
  timestamps: CostEstimateTimestamps,
): Promise<NonNullable<Awaited<ReturnType<typeof resolveInfracostBinary>>> | null> {
  // Resolve the Infracost binary: an explicit INFRACOST_BINARY override wins,
  // otherwise a version-pinned binary managed under <storage>/binaries/
  // (selected by INFRACOST_VERSION) is installed on demand and digest-verified.
  // A null here means no binary could be resolved/installed. That is
  // permanent for this image, not a transient failure (issue #605): record
  // a distinct unavailable status with a one-line explanation for the run
  // page instead of an errored estimate.
  const managed = await resolveInfracostBinary();
  if (managed === null) {
    await writeCostEstimateArtifact(
      runId,
      emptyCostEstimate(
        "unavailable",
        {
          ...timestamps,
          "finished-at": new Date().toISOString(),
        },
        "Cost estimation is not installed in this image (no Infracost binary override and managed install failed).",
      ),
      executionArtifactPublicationFence(runId),
    );
    await writeLog(
      runId,
      "plan",
      "[terrence] Cost estimation unavailable: Infracost binary is not installed in this image. Skipping.",
    );
    return null;
  }
  return managed;
}

async function runInfracostBreakdown(
  runId: string,
  executionDir: string,
  inputPath: string,
  gcpCredentialsPath: string,
  secretsDir: string,
  managed: NonNullable<Awaited<ReturnType<typeof resolveInfracostBinary>>>,
  timestamps: CostEstimateTimestamps,
): Promise<void> {
  const costEnv = await infracostEnvironment(gcpCredentialsPath);
  const costProcess = spawnRunProcess(
    runId,
    [managed.binaryPath, "breakdown", "--path", inputPath, "--format", "json", "--no-color"],
    {
      cwd: executionDir,
      env: costEnv,
      stdout: "pipe",
      stderr: "pipe",
      // Issue #605: GCP credentials live outside the workdir (which holds
      // untrusted configuration) but the Landlock sandbox denies reads
      // outside its allow-list. Expose just the creds file read-only so
      // GOOGLE_APPLICATION_CREDENTIALS resolves inside the sandbox.
      extraRo: (await exists(gcpCredentialsPath)) ? [gcpCredentialsPath] : [],
    },
    runSandbox,
  );
  const costOutput = captureProcessOutput(costProcess.stdout, costProcess.stderr, secretsDir, "infracost");
  const [exitCode, capturedOutput] = await waitForTrackedProcess(
    runId,
    "cost-estimate",
    costProcess,
    costOutput,
    await executionTimeoutMs("plan"),
  );
  if (exitCode !== 0) {
    const detail = capturedOutput.stderr.preview.trim().slice(0, 2_000);
    throw new Error(`Infracost exited with code ${exitCode}${detail === "" ? "" : `: ${detail}`}`);
  }

  const estimate = parseInfracostOutput(
    JSON.parse(await readCapturedJson(capturedOutput, "Infracost output")) as unknown,
    {
      ...timestamps,
      "finished-at": new Date().toISOString(),
    },
  );
  await writeCostEstimateArtifact(runId, estimate, executionArtifactPublicationFence(runId));
  await writeLog(
    runId,
    "plan",
    `[terrence] Infracost estimated ${estimate["proposed-monthly-cost"]} per month across ${estimate["matched-resources-count"]} matched resources.`,
  );
}

async function reportCostEstimateFailure(
  runId: string,
  timestamps: CostEstimateTimestamps,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  try {
    await writeCostEstimateArtifact(
      runId,
      emptyCostEstimate(
        "errored",
        {
          ...timestamps,
          "finished-at": new Date().toISOString(),
        },
        message,
      ),
      executionArtifactPublicationFence(runId),
    );
  } catch (artifactError: unknown) {
    const artifactMessage = artifactError instanceof Error ? artifactError.message : String(artifactError);
    await writeLog(runId, "plan", `[terrence] Could not persist errored cost estimate: ${artifactMessage}`);
  }
  await writeLog(runId, "plan", `[terrence] Cost estimation errored: ${message}`);
}

async function cleanupCostEstimateTempFiles(runId: string, inputPath: string, secretsDir: string): Promise<void> {
  const cleanupTargets: readonly { label: string; operation: Promise<void> }[] = [
    { label: "plan input", operation: rm(inputPath, { force: true }) },
    { label: "credentials directory", operation: rm(secretsDir, { recursive: true, force: true }) },
  ];
  const cleanupResults = await Promise.allSettled(cleanupTargets.map(async (target) => target.operation));
  for (const [index, result] of cleanupResults.entries()) {
    if (result.status === "rejected") {
      const target = cleanupTargets[index];
      if (target !== undefined) {
        logBestEffortFailure(
          "Could not clean up cost-estimate temporary files",
          { runId, artifact: target.label },
          result.reason,
        );
      }
    }
  }
}

async function executeCostEstimate(runId: string, executionDir: string): Promise<void> {
  const scope = await loadCostEstimateScope(runId);
  if (!scope.enabled) {
    await writeDisabledCostEstimate(runId, scope.timestamps);
    return;
  }

  const inputPath = join(executionDir, "terrence.infracost-plan.json");
  // GCP credentials must never live inside executionDir: that directory holds
  // user-supplied Terraform configuration, and a configuration that uses a
  // local_file data source or an external provider can read any file path
  // while the process is running. Keep the credentials in a private temp dir
  // outside the workspace and remove it when the estimate finishes.
  const secretsDir = await mkdtemp(join(tmpdir(), "terrence-infracost-"));
  const gcpCredentialsPath = join(secretsDir, "gcp-credentials.json");

  try {
    await writeCostEstimateArtifact(
      runId,
      emptyCostEstimate("pending", scope.timestamps),
      executionArtifactPublicationFence(runId),
    );
    const planJson = await readPlanJsonArtifact(runId);
    if (planJson === undefined) throw new Error("Persisted Terraform plan JSON is unavailable.");
    await writeFile(inputPath, JSON.stringify(planJson), { mode: 0o600 });

    const managed = await resolveCostEstimateBinary(runId, scope.timestamps);
    if (managed === null) return;
    await runInfracostBreakdown(
      runId,
      executionDir,
      inputPath,
      gcpCredentialsPath,
      secretsDir,
      managed,
      scope.timestamps,
    );
  } catch (error: unknown) {
    await reportCostEstimateFailure(runId, scope.timestamps, error);
  } finally {
    await cleanupCostEstimateTempFiles(runId, inputPath, secretsDir);
  }
}

function assessmentResourceCounts(planJson: JsonObject): { drifted: number; undrifted: number } {
  const resourceChanges = Array.isArray(planJson["resource_changes"]) ? planJson["resource_changes"] : [];
  let drifted = 0;
  let undrifted = 0;
  for (const rawChange of resourceChanges) {
    const change = asObject(rawChange);
    if (change?.["mode"] === "data") continue;
    const detail = asObject(change?.["change"]);
    const actions = Array.isArray(detail?.["actions"]) ? detail["actions"] : [];
    if (actions.length === 0 || actions.every((action: unknown): boolean => action === "no-op" || action === "read")) {
      undrifted += 1;
    } else {
      drifted += 1;
    }
  }
  return { drifted, undrifted };
}

/** Consecutive missing-record polls before a tracked process is stopped
 * cooperatively (issue #693). A single miss could be a transient read
 * anomaly; a streak means the run row is gone. */
export const MISSING_RUN_POLLS_BEFORE_CANCEL = 3;

export type CancellationPollDecision = "none" | "cancel" | "force-cancel";

/** Classify one cancellation-poll observation for a tracked subprocess. A
 * deleted record resolves to the cooperative path (SIGINT, never SIGKILL):
 * the engine stops at a state boundary and still captures recovery state,
 * while an uncoordinated hard kill would lose it. */
export function classifyCancellationPoll(status: string | undefined, missingStreak: number): CancellationPollDecision {
  if (status === "force_canceled") return "force-cancel";
  if (status === "canceled") return "cancel";
  if (status === undefined && missingStreak >= MISSING_RUN_POLLS_BEFORE_CANCEL) return "cancel";
  return "none";
}

type CancellationOwner = Readonly<{ kind: "run" | "assessment"; id: string }>;

async function waitForTrackedProcess<T>(
  runId: string,
  phase: string,
  child: TrackedRunProcess,
  output: Promise<T>,
  timeoutMs: number,
  owner: CancellationOwner = { kind: "run", id: runId },
): Promise<readonly [number, T]> {
  const timeoutDetail = phaseTimeoutDetail(phase, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelEscalationTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let cancellationRequested = false;
  let cancellationPollFailureLogged = false;
  let missingRunPolls = 0;
  const requestCancellation = (force: boolean): void => {
    if (cancellationRequested && !force) return;
    cancellationRequested = true;
    const signal = force ? "SIGKILL" : "SIGINT";
    terminateProcessGroup(child.pid, signal);
    killTrackedProcess(child, signal, runId, phase);
    if (force) killRunCgroup(runId);
    if (!force && cancelEscalationTimer === undefined) {
      cancelEscalationTimer = setTimeout((): void => {
        terminateProcessGroup(child.pid, "SIGKILL");
        killTrackedProcess(child, "SIGKILL", runId, `${phase}-cancellation`);
        killRunCgroup(runId);
      }, 5_000);
    }
  };
  const cancellationPoller = setInterval((): void => {
    const statusQuery =
      owner.kind === "assessment"
        ? db.query.assessmentResults.findFirst({ where: eq(assessmentResults.id, owner.id), columns: { status: true } })
        : db.query.runs.findFirst({ where: eq(runs.id, owner.id), columns: { status: true } });
    void statusQuery
      .then((run): void => {
        if (run === undefined) missingRunPolls += 1;
        else missingRunPolls = 0;
        const decision = classifyCancellationPoll(run?.status, missingRunPolls);
        if (decision === "force-cancel") requestCancellation(true);
        else if (decision === "cancel") {
          if (run === undefined && missingRunPolls === MISSING_RUN_POLLS_BEFORE_CANCEL) {
            log.warn("Execution record deleted; requesting cooperative cancellation", { runId, phase, owner });
          }
          requestCancellation(false);
        }
      })
      .catch((error: unknown): void => {
        if (cancellationPollFailureLogged) return;
        cancellationPollFailureLogged = true;
        logBestEffortFailure("Cancellation status polling failed", { runId, phase }, error);
      });
  }, 250);
  cancellationPoller.unref?.();
  const completed = Promise.all([child.exited, output]);
  const timeout = new Promise<never>((_, reject): void => {
    timer = setTimeout((): void => {
      timedOut = true;
      reject(new Error(`${phase} process timed out after ${timeoutDetail}`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([completed, timeout]);
  } catch (error: unknown) {
    if (!timedOut) {
      terminateProcessGroup(child.pid, "SIGKILL");
      killTrackedProcess(child, "SIGKILL", runId, `${phase}-output-failure`);
      if (activeRunCgroups.has(runId)) killRunCgroup(runId);
      await Promise.allSettled([child.exited, output]);
      throw error;
    }
    terminateProcessGroup(child.pid, "SIGKILL");
    killTrackedProcess(child, "SIGKILL", runId, `${phase}-timeout`);
    if (activeRunCgroups.has(runId)) killRunCgroup(runId);
    await Promise.allSettled([child.exited, output]);
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (cancelEscalationTimer !== undefined) clearTimeout(cancelEscalationTimer);
    clearInterval(cancellationPoller);
  }
}

// Issue #645: timeout errors used to reach the logs as raw milliseconds.
// Name the governing knob so an admin knows where to raise the limit.
function phaseTimeoutDetail(phase: string, timeoutMs: number): string {
  const totalSeconds = Math.max(1, Math.round(timeoutMs / 1000));
  const human =
    totalSeconds >= 3600
      ? `${String(Math.floor(totalSeconds / 3600))}h ${String(Math.floor((totalSeconds % 3600) / 60))}m`
      : totalSeconds >= 60
        ? `${String(Math.floor(totalSeconds / 60))}m ${String(totalSeconds % 60)}s`
        : `${String(totalSeconds)}s`;
  const knob =
    phase === "apply"
      ? "applyTimeout"
      : phase === "policy"
        ? "POLICY_EVALUATION_TIMEOUT_MS"
        : phase === "run-task"
          ? "RUN_TASK_TIMEOUT_MS"
          : "planTimeout";
  const source = phase === "policy" ? "built-in cap" : phase === "run-task" ? "environment" : "admin General setting";
  return `${human} (${source} ${knob}; ${String(timeoutMs)} ms)`;
}

async function streamLog(
  runId: string,
  phase: "plan" | "apply",
  stream: Readonly<ReadableStream<Uint8Array>> | undefined,
): Promise<void> {
  if (stream === undefined) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let lastFlush = Date.now();
  const flushIntervalMs = 50;
  const bufferThreshold = 1024;

  const flush = async (): Promise<void> => {
    if (buffer.length > 0) {
      const textToFlush = buffer;
      buffer = "";
      lastFlush = Date.now();
      await writeLog(runId, phase, textToFlush);
    }
  };

  while (buffer.length >= 0) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    if (text !== "") {
      buffer += text;
      if (buffer.length >= bufferThreshold || Date.now() - lastFlush >= flushIntervalMs) {
        await flush();
      }
    }
  }
  const tail = decoder.decode();
  if (tail !== "") buffer += tail;
  await flush();
}

export function buildSanitizedEnv(
  workspaceVars: readonly {
    readonly key: string;
    readonly value: string;
    readonly category: string;
    readonly sensitive?: boolean;
  }[],
  extraEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const allowedKeys = ["PATH", "HOME", "TMPDIR", "USER", "LANG", "LC_ALL", "SHELL"];
  const protectedKeys = [
    "PATH",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "BASH_ENV",
    "TF_CLI_CONFIG_FILE",
    "DYLD_INSERT_LIBRARIES",
  ];

  const env: Record<string, string> = {};
  for (const key of allowedKeys) {
    const val = process.env[key];
    if (typeof val === "string" && val !== "") env[key] = val;
  }

  for (const v of workspaceVars) {
    if (protectedKeys.includes(v.key.toUpperCase())) {
      log.warn("Blocked workspace variable targeting protected key", { key: v.key });
      continue;
    }
    if (v.category === "env") {
      env[v.key] = v.value;
    } else if (v.category === "terraform" && v.sensitive === true) {
      env[`TF_VAR_${v.key}`] = v.value;
    }
  }

  if (extraEnv !== undefined) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof v === "string") env[k] = v;
    }
  }

  return env;
}

/** One environment recipe for plan and apply: workspace inputs, run environment
 * inputs, priority inputs, then phase-specific identity. Run Terraform inputs
 * travel only through private tfvars files, regardless of sensitivity. */
export function buildRunPhaseEnv(
  workspaceVars: readonly {
    readonly key: string;
    readonly value: string;
    readonly category: string;
    readonly sensitive?: boolean;
    readonly priority?: boolean;
  }[],
  runVariables: unknown,
  phaseEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  return buildSanitizedEnv(
    [
      ...workspaceVars,
      ...normalizeRunVariables(runVariables).filter((variable) => variable.category === "env"),
      ...workspaceVars.filter((variable) => variable.priority === true),
    ],
    phaseEnv,
  );
}

/** Sensitivity controls disclosure, never precedence; all run values use a private file. */
export function runTerraformVariableLines(
  runVariables: unknown,
  workspaceVars: readonly { readonly key: string; readonly category: string; readonly priority?: boolean }[],
): string[] {
  const priorityKeys = new Set(
    workspaceVars
      .filter((variable) => variable.category === "terraform" && variable.priority === true)
      .map((variable) => variable.key),
  );
  return normalizeRunVariables(runVariables)
    .filter((variable) => variable.category === "terraform" && !priorityKeys.has(variable.key))
    .map((variable) => terraformVariableLine(variable.key, variable.value, false));
}

type ExecutionVariable = {
  key: string;
  value: string;
  category: string;
  hcl: boolean;
  priority: boolean;
  sensitive: boolean;
};

export async function executionVariables(
  workspaceId: string,
  orgId: string,
  projectId: string | null,
  workspaceVariableOverrides?: readonly Readonly<
    Pick<ExecutionVariable, "key" | "value" | "category" | "hcl" | "sensitive">
  >[],
): Promise<ExecutionVariable[]> {
  const [workspaceVars, workspaceLinks, projectLinks, orgVariableSets] = await Promise.all([
    workspaceVariableOverrides === undefined
      ? db.query.workspaceVariables.findMany({ where: eq(workspaceVariables.workspaceId, workspaceId) })
      : Promise.resolve(workspaceVariableOverrides),
    db.query.variableSetWorkspaces.findMany({ where: eq(variableSetWorkspaces.workspaceId, workspaceId) }),
    projectId === null
      ? Promise.resolve([])
      : db.query.variableSetProjects.findMany({ where: eq(variableSetProjects.projectId, projectId) }),
    db.query.variableSets.findMany({
      where: eq(variableSets.orgId, orgId),
      orderBy: [asc(variableSets.name), asc(variableSets.id)],
    }),
  ]);
  const attached = new Set([
    ...workspaceLinks.map((link: { readonly variableSetId: string }): string => link.variableSetId),
    ...projectLinks.map((link: { readonly variableSetId: string }): string => link.variableSetId),
  ]);
  const workspaceSetIds = new Set(workspaceLinks.map((link): string => link.variableSetId));
  const projectSetIds = new Set(projectLinks.map((link): string => link.variableSetId));
  const ownedProjectSetIds = new Set(
    orgVariableSets
      .filter((set): boolean => projectId !== null && set.parentProjectId === projectId)
      .map((set): string => set.id),
  );
  const activeSets = orgVariableSets
    .filter(
      (vs: { readonly global: boolean | null; readonly id: string }): boolean =>
        vs.global === true || attached.has(vs.id) || ownedProjectSetIds.has(vs.id),
    )
    .sort((left, right): number => compareVariableSets(left, right, workspaceSetIds, projectSetIds));
  const activeSetIds = activeSets.map((vs: { readonly id: string }): string => vs.id);

  // Build priority lookup
  const prioritySetIds = new Set(
    activeSets
      .filter((vs: { readonly priority: boolean | null; readonly id: string }): boolean => vs.priority === true)
      .map((vs: { readonly id: string }): string => vs.id),
  );

  const setVars =
    activeSetIds.length === 0
      ? []
      : await db.query.variableSetVariables.findMany({
          where: inArray(variableSetVariables.variableSetId, activeSetIds),
          orderBy: [asc(variableSetVariables.id)],
        });
  const setOrder = new Map(activeSets.map((set, index): [string, number] => [set.id, index]));
  const orderedSetVars = [...setVars].sort(
    (left, right): number =>
      (setOrder.get(left.variableSetId) ?? Number.MAX_SAFE_INTEGER) -
        (setOrder.get(right.variableSetId) ?? Number.MAX_SAFE_INTEGER) || compareCodePoints(left.id, right.id),
  );

  const effective = new Map<string, ExecutionVariable>();

  // Decrypt sensitive variable values for execution (todo 167/168): rows
  // store sensitive values encrypted at rest; runs need the plaintext.
  // Overrides carry plaintext already (no encrypted column).
  const decryptIfNeeded = async (variable: {
    readonly value: string;
    readonly valueEncrypted?: string | null;
  }): Promise<string> =>
    "valueEncrypted" in variable &&
    variable.valueEncrypted !== null &&
    variable.valueEncrypted !== undefined &&
    variable.valueEncrypted !== ""
      ? decryptSecret(variable.valueEncrypted)
      : variable.value;

  // 1. Non-priority variable set variables first
  for (const variable of orderedSetVars) {
    if (!prioritySetIds.has(variable.variableSetId)) {
      effective.set(`${variable.category}:${variable.key}`, {
        ...variable,
        value: await decryptIfNeeded(variable),
        hcl: variable.hcl === true,
        priority: false,
        sensitive: variable.sensitive === true,
      });
    }
  }

  // 2. Workspace variables override non-priority sets
  for (const variable of workspaceVars) {
    effective.set(`${variable.category}:${variable.key}`, {
      ...variable,
      value: await decryptIfNeeded(variable),
      hcl: variable.hcl === true,
      priority: false,
      sensitive: variable.sensitive === true,
    });
  }

  // 3. Priority variable set variables override everything
  for (const variable of orderedSetVars) {
    if (prioritySetIds.has(variable.variableSetId)) {
      effective.set(`${variable.category}:${variable.key}`, {
        ...variable,
        value: await decryptIfNeeded(variable),
        hcl: variable.hcl === true,
        priority: true,
        sensitive: variable.sensitive === true,
      });
    }
  }

  return [...effective.values()];
}

type ArchiveExtractionContext = Readonly<{
  runId?: string;
  phase?: string;
  preserveRepositoryRoot?: boolean;
}>;

async function extractTarArchive(
  archivePath: string,
  destDir: string,
  workingDirectory?: string | null,
  context?: ArchiveExtractionContext,
): Promise<boolean> {
  const diagnosticContext = {
    ...context,
    archivePath,
    destinationDirectory: destDir,
    workingDirectory: workingDirectory ?? null,
  };
  try {
    // Uploaded archives can contain client-side execution artifacts (a stale
    // `tfplan` bookmark from `terraform plan -out=tfplan`, local state, or a
    // provider cache). Those must never shadow the server-managed files that
    // planning and apply reconstruct (saved plan, seeded state, backend
    // override, initialized providers).
    const executionArtifactExcludes = [
      "tfplan",
      "*/tfplan",
      "terraform.tfstate",
      "*/terraform.tfstate",
      "terraform.tfstate.backup",
      "*/terraform.tfstate.backup",
      ".terraform",
      "*/.terraform",
      ".terraform/*",
      "*/.terraform/*",
    ];
    await extractSafeTarArchive(archivePath, destDir, {}, executionArtifactExcludes);
    if (context?.preserveRepositoryRoot !== true) await unnestArchiveDirectory(destDir, workingDirectory);
    return true;
  } catch (error: unknown) {
    log.error("Configuration archive extraction failed", {
      ...diagnosticContext,
      error,
    });
    return false;
  }
}

async function unnestArchiveDirectory(destDir: string, workingDirectory?: string | null): Promise<void> {
  if (typeof workingDirectory === "string" && workingDirectory !== "" && workingDirectory !== ".") {
    return;
  }
  try {
    const entries = await readdir(destDir, { withFileTypes: true });
    const hasTfInRoot = entries.some(
      (e): boolean => e.isFile() && (e.name.endsWith(".tf") || e.name.endsWith(".tf.json")),
    );
    if (hasTfInRoot) return;

    const dirEntries = entries.filter((e): boolean => e.isDirectory());
    const rootEntriesAreSafe = entries.every((e): boolean => e.isDirectory() || e.isFile());
    if (dirEntries.length === 1 && rootEntriesAreSafe && dirEntries[0] !== undefined) {
      const subDir = join(destDir, dirEntries[0].name);
      const subFiles = await readdir(subDir);
      const rootNames = new Set(entries.map((entry): string => entry.name));
      const conflictingFile = subFiles.find((file): boolean => rootNames.has(file));
      if (conflictingFile !== undefined) {
        throw new Error(`Cannot unnest archive directory: root entry '${conflictingFile}' already exists.`);
      }
      for (const file of subFiles) {
        await rename(join(subDir, file), join(destDir, file));
      }
      await rm(subDir, { recursive: true, force: true });
      log.info(`Un-nested archive directory '${dirEntries[0].name}' into working directory.`);
    }
  } catch (error: unknown) {
    log.warn("Could not unnest archive directory", { destDir, error });
    throw error;
  }
}

type RunTaskStage = "pre_plan" | "post_plan" | "pre_apply" | "post_apply";
type RunTaskExecution = Readonly<{
  task: Readonly<typeof runTasks.$inferSelect>;
  enforcementLevel: string;
  isGlobal: boolean;
}>;

function runTaskTransportError(taskUrl: string, stage: RunTaskStage, isGlobal: boolean): string | undefined {
  if ((stage !== "pre_apply" && !isGlobal) || envFlag("TERRENCE_ALLOW_INSECURE_RUN_TASK_URLS")) return undefined;
  try {
    return new URL(taskUrl).protocol === "https:" ? undefined : "Pre-apply run task URLs must use HTTPS";
  } catch {
    return undefined;
  }
}

type PendingRunTaskEntry = RunTaskExecution & Readonly<{ resultId: string }>;
type RunTaskDelivery = Readonly<{ status: string; message: string | null; resultUrl: string | null }>;

async function collectRunTaskExecutions(
  workspace: Readonly<{ id: string; orgId: string }>,
  stage: RunTaskStage,
): Promise<Map<string, RunTaskExecution>> {
  const [bindings, globalTasks] = await Promise.all([
    db.query.workspaceRunTasks.findMany({
      where: and(eq(workspaceRunTasks.workspaceId, workspace.id), eq(workspaceRunTasks.stage, stage)),
      orderBy: [asc(workspaceRunTasks.id)],
    }),
    db.query.runTasks.findMany({
      where: and(eq(runTasks.orgId, workspace.orgId), eq(runTasks.enabled, true)),
      orderBy: [asc(runTasks.id)],
    }),
  ]);
  const tasksById = new Map(
    globalTasks.map(
      (task: Readonly<typeof runTasks.$inferSelect>): readonly [string, Readonly<typeof runTasks.$inferSelect>] => [
        task.id,
        task,
      ],
    ),
  );
  const executions = new Map<string, RunTaskExecution>();
  for (const binding of bindings) {
    const task = tasksById.get(binding.runTaskId);
    if (task !== undefined)
      executions.set(task.id, { task, enforcementLevel: binding.enforcementLevel, isGlobal: false });
  }
  for (const task of globalTasks) {
    const globalConfiguration = task.globalConfiguration;
    if (
      globalConfiguration?.enabled !== true ||
      !Array.isArray(globalConfiguration.stages) ||
      !globalConfiguration.stages.includes(stage)
    )
      continue;
    if (executions.has(task.id)) continue;
    const enforcementLevel = ["mandatory", "must_pass"].includes(globalConfiguration.enforcementLevel)
      ? globalConfiguration.enforcementLevel
      : "advisory";
    executions.set(task.id, { task, enforcementLevel, isGlobal: true });
  }
  return executions;
}

async function insertPendingRunTaskResults(
  runId: string,
  executions: ReadonlyMap<string, RunTaskExecution>,
): Promise<PendingRunTaskEntry[]> {
  // Batch-insert all pending run-task results in one statement instead of
  // issuing one INSERT per binding inside the loop below.
  const entryList: PendingRunTaskEntry[] = [...executions.values()].map(
    ({ task, enforcementLevel, isGlobal }): PendingRunTaskEntry => ({
      enforcementLevel,
      isGlobal,
      task,
      resultId: newResourceId("taskrs"),
    }),
  );
  if (entryList.length > 0) {
    await db.insert(runTaskResults).values(
      entryList.map((entry): typeof runTaskResults.$inferInsert => ({
        id: entry.resultId,
        runId,
        runTaskId: entry.task.id,
        status: "pending",
        createdAt: Date.now(),
      })),
    );
  }
  return entryList;
}

async function buildRunTaskPayload(
  runId: string,
  workspace: Readonly<{ id: string; name: string; workingDirectory: string | null }>,
  orgName: string,
  stage: RunTaskStage,
  run: typeof runs.$inferSelect | undefined,
  enforcementLevel: string,
  resultId: string,
  timeoutMs: number,
): Promise<{ payload: string; headers: Record<string, string> }> {
  const port = process.env["PORT"] ?? "3000";
  const callbackBase = process.env["PUBLIC_URL"] ?? `http://localhost:${port}`;
  const callbackPath = `/api/v2/task-results/${resultId}/callback`;
  const callbackUrl = signedApiURL({ url: callbackBase }, callbackPath, "PATCH", Math.ceil(timeoutMs / 1000) + 60);
  const planJsonApiUrl = signedApiURL(
    { url: callbackBase },
    `/api/v2/plans/plan-${runId}/json-output`,
    "GET",
    Math.ceil(timeoutMs / 1000) + 60,
  );
  const payload = JSON.stringify({
    payload_version: 1,
    stage,
    capabilities: { outcomes: false },
    configuration_version_id: run?.configurationVersionId ?? null,
    is_speculative: run?.planOnly === true,
    organization_name: orgName,
    plan_json_api_url: planJsonApiUrl,
    run_created_at: new Date(run?.createdAt ?? Date.now()).toISOString(),
    run_id: runId,
    run_message: run?.message ?? "",
    task_result_callback_url: callbackUrl,
    task_result_enforcement_level: enforcementLevel,
    task_result_id: resultId,
    workspace_id: workspace.id,
    workspace_name: workspace.name,
    workspace_working_directory: workspace.workingDirectory ?? "",
  });
  return { payload, headers: { "Content-Type": "application/json" } };
}

async function signRunTaskPayload(
  task: Readonly<typeof runTasks.$inferSelect>,
  payload: string,
  headers: Record<string, string>,
): Promise<void> {
  if (typeof task.hmacKey === "string" && task.hmacKey !== "") {
    const hmacKey = await decryptSecret(task.hmacKey);
    headers["X-Tfc-Task-Signature"] = createHmac("sha512", hmacKey).update(payload).digest("hex");
  }
}

function asRecordOrSelf(value: unknown, fallback: Record<string, unknown>): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : fallback;
}

function extractRunTaskResultFields(
  runId: string,
  resultId: string,
  taskId: string,
  responseText: string,
): { status: string | null; message: string | null; resultUrl: string | null } | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(responseText) as Record<string, unknown>;
  } catch (error: unknown) {
    logBestEffortFailure(
      "Run task returned an invalid JSON response; using its HTTP status",
      { runId, resultId, taskId },
      error,
    );
    return null;
  }
  const data = asRecordOrSelf(parsed["data"], parsed);
  const attributes = asRecordOrSelf(data["attributes"], data);
  return {
    status: ["running", "passed", "failed"].includes(String(attributes["status"]))
      ? String(attributes["status"])
      : null,
    message: typeof attributes["message"] === "string" ? attributes["message"] : null,
    resultUrl: typeof attributes["url"] === "string" ? attributes["url"] : null,
  };
}

async function postRunTaskRequest(
  runId: string,
  resultId: string,
  taskId: string,
  target: Parameters<typeof fetchResolvedExternalUrl>[0],
  payload: string,
  headers: Record<string, string>,
): Promise<RunTaskDelivery> {
  let status = "running";
  let message: string | null = null;
  let resultUrl: string | null = null;
  try {
    const response = await fetchResolvedExternalUrl(target, {
      method: "POST",
      headers,
      body: payload,
      timeoutMs: 10_000,
    });
    const responseText = await response.text();
    status = response.ok ? "running" : "failed";
    message = response.ok ? null : `Run task returned HTTP ${response.status}`;
    if (responseText !== "") {
      const fields = extractRunTaskResultFields(runId, resultId, taskId, responseText);
      if (fields !== null) {
        if (fields.status !== null) status = fields.status;
        if (fields.message !== null) message = fields.message;
        if (fields.resultUrl !== null) resultUrl = fields.resultUrl;
      }
    }
  } catch (error: unknown) {
    status = "failed";
    message = error instanceof Error ? error.message : String(error);
  }
  return { status, message, resultUrl };
}

async function deliverRunTaskRequest(
  runId: string,
  resultId: string,
  taskId: string,
  taskUrl: string,
  stage: RunTaskStage,
  isGlobal: boolean,
  payload: string,
  headers: Record<string, string>,
): Promise<RunTaskDelivery> {
  const transportError = runTaskTransportError(taskUrl, stage, isGlobal);
  const destination =
    transportError === undefined
      ? await resolveExternalUrl(taskUrl, envFlag("TERRENCE_ALLOW_PRIVATE_URLS"))
      : { error: transportError };
  if ("error" in destination) return { status: "failed", message: destination.error, resultUrl: null };
  const resolvedTransportError = runTaskTransportError(destination.target.url, stage, isGlobal);
  if (resolvedTransportError !== undefined)
    return { status: "failed", message: resolvedTransportError, resultUrl: null };
  return postRunTaskRequest(runId, resultId, taskId, destination.target, payload, headers);
}

async function settleRunTaskResult(
  runId: string,
  resultId: string,
  status: string,
  message: string | null,
  resultUrl: string | null,
  timeoutMs: number,
): Promise<RunTaskDelivery> {
  const callbackResult = await db.query.runTaskResults.findFirst({ where: eq(runTaskResults.id, resultId) });
  if (callbackResult !== undefined && ["passed", "failed"].includes(callbackResult.status)) {
    return { status: callbackResult.status, message: callbackResult.message, resultUrl: callbackResult.url };
  }
  await db.update(runTaskResults).set({ status, message, url: resultUrl }).where(eq(runTaskResults.id, resultId));
  if (status !== "running") return { status, message, resultUrl };
  const latest = await waitForTaskSettlement(resultId, timeoutMs, runId);
  if (latest === "canceled") {
    const canceledMessage = "Run task canceled with its run.";
    await db
      .update(runTaskResults)
      .set({ status: "canceled", message: canceledMessage })
      .where(eq(runTaskResults.id, resultId));
    return { status: "canceled", message: canceledMessage, resultUrl };
  }
  if (latest !== undefined && ["passed", "failed"].includes(latest.status)) {
    return { status: latest.status, message: latest.message, resultUrl: latest.url };
  }
  const timeoutMessage = `Run task callback timed out after ${phaseTimeoutDetail("run-task", timeoutMs)}`;
  await db
    .update(runTaskResults)
    .set({ status: "failed", message: timeoutMessage })
    .where(eq(runTaskResults.id, resultId));
  return { status: "failed", message: timeoutMessage, resultUrl };
}

async function executeSingleRunTask(
  runId: string,
  workspace: Readonly<{ id: string; name: string; workingDirectory: string | null }>,
  orgName: string,
  stage: RunTaskStage,
  run: typeof runs.$inferSelect | undefined,
  timeoutMs: number,
  entry: PendingRunTaskEntry,
  entryList: readonly PendingRunTaskEntry[],
  index: number,
): Promise<{ canceled: boolean; blockingFailed: boolean }> {
  const { enforcementLevel, isGlobal, task, resultId } = entry;
  // Issue #584: a cancel during a run-task wait must stop the wait instead
  // of holding the workspace lock/concurrency slot until the 1h timeout.
  // Mark this and all not-yet-run results canceled and bail; the caller
  // treats a false return as blocking, and the phase catch turns it into a
  // clean "Run canceled." log line for an already-canceled run.
  if (await runWasCanceled(runId)) {
    await db
      .update(runTaskResults)
      .set({ status: "canceled", message: "Run task canceled with its run." })
      .where(
        inArray(
          runTaskResults.id,
          entryList.slice(index).map((remaining): string => remaining.resultId),
        ),
      );
    return { canceled: true, blockingFailed: false };
  }
  const { payload, headers } = await buildRunTaskPayload(
    runId,
    workspace,
    orgName,
    stage,
    run,
    enforcementLevel,
    resultId,
    timeoutMs,
  );
  await signRunTaskPayload(task, payload, headers);
  const delivery = await deliverRunTaskRequest(runId, resultId, task.id, task.url, stage, isGlobal, payload, headers);
  const settled = await settleRunTaskResult(
    runId,
    resultId,
    delivery.status,
    delivery.message,
    delivery.resultUrl,
    timeoutMs,
  );
  const taskLogPhase = stage === "pre_apply" || stage === "post_apply" ? "apply" : "plan";
  await writeLog(runId, taskLogPhase, `[terrence] ${stage} run task "${task.name}" ${settled.status}.`);
  if (settled.status === "canceled") return { canceled: true, blockingFailed: false };
  return {
    canceled: false,
    blockingFailed:
      settled.status === "failed" && (enforcementLevel === "mandatory" || enforcementLevel === "must_pass"),
  };
}

async function executeRunTasks(
  runId: string,
  workspace: Readonly<{ id: string; name: string; orgId: string; workingDirectory: string | null }>,
  orgName: string,
  stage: RunTaskStage,
): Promise<boolean> {
  const executions = await collectRunTaskExecutions(workspace, stage);
  if (executions.size === 0) return true;

  const run = await db.query.runs.findFirst({ where: eq(runs.id, runId) });
  let proceed = true;
  const timeoutMs = integerSetting("RUN_TASK_TIMEOUT_MS");

  const entryList = await insertPendingRunTaskResults(runId, executions);

  for (const [index, entry] of entryList.entries()) {
    const outcome = await executeSingleRunTask(
      runId,
      workspace,
      orgName,
      stage,
      run,
      timeoutMs,
      entry,
      entryList,
      index,
    );
    if (outcome.canceled) return false;
    if (outcome.blockingFailed) proceed = false;
  }

  return proceed;
}

const RUN_TASK_POLL_INTERVAL_MS = 100;

/**
 * Poll the run-task table until the caller (or a callback mechanism) records a
 * settled status. This worker has no pub/sub or Redis dependency, so a bounded
 * poll is the only signal source for an external task CLI that does not write
 * back via the REST callback. The loop is strictly bounded by `timeoutMs`, and
 * the poll interval starts at 100ms and backs off exponentially up to 5s so a
 * long-running task stops hammering the DB.
 */
async function waitForTaskSettlement(
  resultId: string,
  timeoutMs: number,
  runId: string,
): Promise<Readonly<{ status: string; message: string | null; url: string | null }> | undefined | "canceled"> {
  const deadline = Date.now() + timeoutMs;
  // Exponential backoff: start at the poll base and double up to a cap so a
  // long-running task stops hammering the DB with a query every 100ms.
  let waitMs = RUN_TASK_POLL_INTERVAL_MS;
  const MAX_RUN_TASK_POLL_MS = 5_000;
  while (Date.now() < deadline) {
    const latest = await db.query.runTaskResults.findFirst({ where: eq(runTaskResults.id, resultId) });
    if (latest !== undefined && ["passed", "failed"].includes(latest.status)) return latest;
    // Issue #584: stop holding the workspace lock/concurrency slot while the
    // run is already canceled; the caller records the canceled result.
    if (await runWasCanceled(runId)) return "canceled";
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await Bun.sleep(Math.min(waitMs, remaining));
    waitMs = Math.min(waitMs * 2, MAX_RUN_TASK_POLL_MS);
  }
  return undefined;
}

const VCS_CONFIGURATION_SOURCES = ["github", "gitlab", "bitbucket", "azure_devops"] as const;
type VcsConfigurationSource = (typeof VCS_CONFIGURATION_SOURCES)[number];

/** Bound for waiting on a push-webhook configuration download to settle. */
const VCS_CONFIGURATION_WAIT_MS = 60_000;
const VCS_CONFIGURATION_POLL_MS = 250;

/**
 * VCS push webhooks insert the run BEFORE the tarball download settles
 * (webhooks.ts queues the download after the run row is written). If the
 * worker claims such a run first, the archive is not on disk yet; planning
 * against the empty workdir would produce a destroy-everything plan. Wait
 * for the download (pending -> uploaded/errored) and fail the run loudly
 * when the download failed or produced no readable archive, instead of
 * planning against missing code.
 */
async function waitForVcsConfigurationDownload(
  runId: string,
  cv: Readonly<typeof configurationVersions.$inferSelect>,
): Promise<Readonly<typeof configurationVersions.$inferSelect>> {
  const archiveReady = async (c: Readonly<typeof configurationVersions.$inferSelect>): Promise<boolean> =>
    typeof c.archivePath === "string" && c.archivePath !== "" && (await exists(c.archivePath));

  // Observable signal for tests (regression suite polls for this marker
  // before settling a simulated download) and a useful live log line.
  await writeLog(runId, "plan", "[terrence] Waiting for VCS configuration download to complete...");

  const deadline = Date.now() + VCS_CONFIGURATION_WAIT_MS;
  let current = cv;
  // The webhook writes the tarball BEFORE flipping the status
  // (downloadAndSaveTarball: copyFile, then status = uploaded), so a
  // present archive must not be mistaken for a settled download: keep
  // polling until the status leaves "pending".
  while (current.status === "pending" && Date.now() < deadline) {
    await Bun.sleep(VCS_CONFIGURATION_POLL_MS);
    const latest = await db.query.configurationVersions.findFirst({
      where: eq(configurationVersions.id, current.id),
    });
    if (latest === undefined) {
      throw new Error(`Configuration version '${current.id}' disappeared while waiting for its download.`);
    }
    current = latest;
  }

  if (current.status === "errored") {
    throw new Error(`VCS configuration download failed: ${current.error ?? "unknown error"}`);
  }
  if (current.status === "pending") {
    throw new Error(
      `VCS configuration download for ${current.id} did not complete within ${VCS_CONFIGURATION_WAIT_MS / 1000}s.`,
    );
  }
  // "archived"/"backing_data_soft_deleted" configurations are allowed to
  // have no local archive: the refetch logic below restores it on demand.
  // Any other settled status must come with a readable archive, or the run
  // would plan against an empty workdir.
  if (
    current.status !== "archived" &&
    current.status !== "backing_data_soft_deleted" &&
    !(await archiveReady(current))
  ) {
    throw new Error(
      `VCS configuration download for ${current.id} completed without a readable archive (status ${current.status}).`,
    );
  }
  return current;
}

async function deferRunForExecutionLeaseContention(runId: string, phase: "plan" | "apply"): Promise<void> {
  if (phase === "plan") {
    await db
      .update(runs)
      .set({ status: "pending" })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.status, "fetching"),
          isNull(runs.executionOwnerInstanceId),
          isNull(runs.executionOwnerNodeId),
        ),
      );
    return;
  }
  await db
    .update(runs)
    .set({ status: "confirmed", scheduledAt: Date.now() + 1000 })
    .where(
      and(
        eq(runs.id, runId),
        inArray(runs.status, ["confirmed", "apply_queued"]),
        isNull(runs.executionOwnerInstanceId),
        isNull(runs.executionOwnerNodeId),
      ),
    );
}

/** Tracked wrapper: shutdown drain waits for in-flight run executions. */
export async function executeRun(runId: string): Promise<void> {
  return trackLocalRunExecution(runId, async () => {
    try {
      await withRunExecutionLease(
        runId,
        "plan",
        {
          onLeaseLost: (): void => {
            cancelRunExecution(runId, true);
          },
        },
        async (): Promise<void> => {
          prepareRunCgroup(runId);
          return trackLocalExecution(
            executeRunImpl(runId)
              .catch(async (error: unknown): Promise<void> => {
                if (!(await runWasCanceled(runId))) {
                  try {
                    const current = await db.query.runs.findFirst({
                      where: eq(runs.id, runId),
                      columns: { statusTimestamps: true, statusMetadataSchemaVersion: true },
                    });
                    const timestamps =
                      parsePersistedStatusMetadata(
                        current?.statusTimestamps,
                        current?.statusMetadataSchemaVersion,
                        runId,
                      ) ?? {};
                    await db
                      .update(runs)
                      .set({
                        status: "errored",
                        statusTimestamps: { ...timestamps, "errored-at": new Date().toISOString() },
                        statusMetadataSchemaVersion: 1,
                      })
                      .where(
                        runExecutionFenceCondition(
                          runId,
                          and(
                            eq(runs.id, runId),
                            notInArray(runs.status, [
                              "canceled",
                              "force_canceled",
                              "applied",
                              "errored",
                              "discarded",
                              "planned",
                              "planned_and_saved",
                              "planned_and_finished",
                              "policy_soft_failed",
                            ]),
                          ),
                        ),
                      );
                  } catch (statusError: unknown) {
                    log.error("Failed to fence a run after an execution error", { runId, error: statusError });
                  }
                }
                throw error;
              })
              .finally((): void => {
                // Cgroup teardown retries are cheap: rmdir only succeeds on empty groups.
                cleanupRunCgroup(runId);
              }),
          );
        },
      );
    } catch (error: unknown) {
      if (error instanceof RunExecutionLeaseUnavailableError) {
        await deferRunForExecutionLeaseContention(runId, "plan");
        return;
      }
      throw error;
    }
  });
}

async function loadPlanExecutionScope(runId: string): Promise<{
  rawRun: typeof runs.$inferSelect;
  workspace: typeof workspaces.$inferSelect;
  org: typeof organizations.$inferSelect | undefined;
  runInputs: ReturnType<typeof parsePersistedRunInputs>;
  runStatusTimestamps: ReturnType<typeof parsePersistedStatusMetadata>;
} | null> {
  assertRunSandboxAvailable();
  const rawRun = await db.query.runs.findFirst({
    where: eq(runs.id, runId),
  });

  if (rawRun === undefined) return null;
  if (FINAL_RUN_STATUSES.includes(rawRun.status)) return null;

  const workspace = await db.query.workspaces.findFirst({
    where: eq(workspaces.id, rawRun.workspaceId),
  });

  if (workspace === undefined) return null;

  const org = await db.query.organizations.findFirst({
    where: eq(organizations.id, workspace.orgId),
  });

  const runInputs = parsePersistedRunInputs(
    {
      targetAddrs: rawRun.targetAddrs,
      replaceAddrs: rawRun.replaceAddrs,
      invokeActionAddrs: rawRun.invokeActionAddrs,
      variables: rawRun.variables,
    },
    rawRun.inputSchemaVersion,
    rawRun.id,
  );
  const runStatusTimestamps = parsePersistedStatusMetadata(
    rawRun.statusTimestamps,
    rawRun.statusMetadataSchemaVersion,
    rawRun.id,
  );
  // Re-check executor policy at plan/apply entry (36-39): handles
  // admin enabling requireHardIsolation between claim and execution.
  if (!(await enforcePlanExecutorPolicy(workspace, org, rawRun.status, runStatusTimestamps, runId))) return null;
  return { rawRun, workspace, org, runInputs, runStatusTimestamps };
}

async function fetchPlanConfiguration(
  configurationVersionId: string | null,
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  runId: string,
  workDir: string,
): Promise<void> {
  if (configurationVersionId !== null) {
    const cv = await waitForPlanConfigurationArchive(configurationVersionId, runId);
    await extractPlanConfigurationArchive(cv, workspace, runId, workDir);
  } else if (workspace.source === "local") {
    await preparePlanLocalSource(workspace, org, runId, workDir);
  }
}

async function preparePlanWorkspace(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  configurationVersionId: string | null,
  workDir: string,
): Promise<void> {
  await updateRunStatus(runId, "fetching");
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  await writeLog(runId, "plan", `[terrence] Initializing run environment in ${workDir}`);
  await fetchPlanConfiguration(configurationVersionId, workspace, org, runId, workDir);
}

type PlanExecutionContext = Awaited<ReturnType<typeof buildPlanExecutionFiles>> & {
  requestedTool: string;
  requestedVersion: string;
  hasTfFiles: boolean;
  isSimulatedAllowed: boolean;
};

async function preparePlanExecutionFiles(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  executionDir: string,
  runVariables: unknown,
  debuggingMode: boolean,
  runTerraformVersion: string | null | undefined,
): Promise<PlanExecutionContext> {
  const planFiles = await buildPlanExecutionFiles(runId, workspace, executionDir, runVariables, debuggingMode);
  const requestedTool = workspace.iacBinary ?? org?.defaultIacBinary ?? "terraform";
  const requestedVersion =
    runTerraformVersion ?? workspace.terraformVersion ?? org?.defaultTerraformVersion ?? "latest";

  const currentDirFiles = await readdir(executionDir);
  const hasTfFiles = currentDirFiles.some((f: string): boolean => f.endsWith(".tf") || f.endsWith(".tf.json"));

  const isSimulatedAllowed = envFlag("SIMULATED_RUNS") || Reflect.get(process.env, "NODE_ENV") === "test";
  if (!isSimulatedAllowed) {
    await writeLog(runId, "plan", `[terrence] Resolving binary for ${requestedTool} (version: ${requestedVersion})...`);
  }
  return { ...planFiles, requestedTool, requestedVersion, hasTfFiles, isSimulatedAllowed };
}

async function runPlanBinaryOrSimulated(
  runId: string,
  run: PlanRunFlags,
  executionDir: string,
  envVars: Record<string, string>,
  tfVarsLines: readonly string[],
  runTfVarsLines: readonly string[],
  requestedTool: string,
  requestedVersion: string,
  hasTfFiles: boolean,
  isSimulatedAllowed: boolean,
  planTimeoutMs: number,
): Promise<{ planHasChanges: boolean; proceed: boolean; resolvedBinaryPath: string | undefined }> {
  const planHasChanges = true;
  const resolved = isSimulatedAllowed ? null : await ensureBinary(requestedTool, requestedVersion);
  if (resolved !== null && hasTfFiles) {
    const planArgs = buildPlanArgs(resolved.binaryPath, run, tfVarsLines, runTfVarsLines);
    const planOutcome = await runPlanInitAndPlan(runId, resolved, executionDir, envVars, planArgs, planTimeoutMs);
    if (!planOutcome.proceed) return { planHasChanges, proceed: false, resolvedBinaryPath: resolved.binaryPath };
    return { planHasChanges: planOutcome.planHasChanges, proceed: true, resolvedBinaryPath: resolved.binaryPath };
  }
  if (isSimulatedAllowed) {
    await writeLog(runId, "plan", `[terrence] Execution engine: Simulated plan completed successfully.`);
    await writeLog(runId, "plan", `Plan: 1 to add, 0 to change, 0 to destroy.`);
    return { planHasChanges, proceed: true, resolvedBinaryPath: undefined };
  }
  if (resolved === null) {
    // Issue #602: name the version and the remedies (the download already
    // retried with backoff): an unpublished version fails here even on a
    // fast link, while timeouts and rate-limited enumeration are
    // operator-fixable.
    await writeLog(
      runId,
      "plan",
      `[terrence] Failed to resolve ${requestedTool} v${requestedVersion}: no cached binary and the download failed. Verify the version was published for this OS/arch; on slow links raise TERRENCE_BINARY_DOWNLOAD_TIMEOUT_MS; set GITHUB_TOKEN or GH_TOKEN when release enumeration is rate-limited.`,
    );
    throw new Error(
      `Unable to resolve CLI binary '${requestedTool}' (version: ${requestedVersion}): no cached binary and the download failed after retries. Verify the version exists; on slow links raise TERRENCE_BINARY_DOWNLOAD_TIMEOUT_MS, and set GITHUB_TOKEN or GH_TOKEN when release enumeration is rate-limited.`,
    );
  }
  throw new Error(
    `No Terraform configuration (.tf or .tf.json) files were found in workspace directory '${executionDir}'.`,
  );
}

async function runPlanFinalizeStages(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  run: PostPlanRunFlags,
  planHasChanges: boolean,
  executionDir: string,
  workDir: string,
  plannedState: Readonly<{ id: string | null; serial: number }>,
  configurationVersionId: string | null,
  planTimeoutMs: number,
  resolvedBinaryPath: string | undefined,
  isSimulatedAllowed: boolean,
): Promise<void> {
  const finalized = await finalizePlanOutput(
    runId,
    workspace,
    executionDir,
    workDir,
    plannedState,
    configurationVersionId,
    planTimeoutMs,
    resolvedBinaryPath,
    isSimulatedAllowed,
  );
  if (!(await runCostEstimateStage(runId, executionDir))) return;
  if (
    !(await runPolicyGateStage(
      runId,
      workspace,
      executionDir,
      resolvedBinaryPath,
      finalized.planJson,
      finalized.persistPlanForLater,
    ))
  )
    return;
  await runPostPlanDispatch(runId, workspace, org, run, planHasChanges, finalized.persistPlanForLater);
}

async function reportPlanFailure(runStatus: string, runId: string, error: unknown): Promise<never> {
  // Issue #615: a cancel that wins the race against a plan-phase write must
  // not surface internal state-machine errors in the user-visible log. The
  // apply path already guards this way; mirror it here.
  if (await runWasCanceled(runId)) {
    await writeLog(runId, "plan", "[terrence] Run canceled.");
    throw error;
  }
  const errMsg = error instanceof Error ? error.message : String(error);
  log.error(`Run ${runId} planning failed`, { error });
  await writeRunDiagnostic(runId, "plan", "error", "run.plan.failed", "Planning failed.", {
    failureReason: "plan_failed",
    error,
  });
  await writeLog(runId, "plan", `[terrence ERROR] ${errMsg}`);
  try {
    if (!isTerminalRunStatus(runStatus)) await updateRunStatus(runId, "errored");
  } catch (statusError: unknown) {
    log.error(`Failed to mark run ${runId} errored after planning failure`, { error: statusError });
  } finally {
    await cleanupSavedPlan(runId);
  }
  throw error;
}

async function cleanupPlanWorkDir(runId: string): Promise<void> {
  try {
    // Saved plans live under storage/saved-plans; never retain the execution
    // directory, which contains tfvars, state, provider caches, and tokens.
    // Exception (issue #579): a failed recovery capture leaves the work
    // directory as the only source, so spare it for manual recovery. The
    // apply phase already logged the preservation note.
    if (!isRunWorkDirPreserved(runId)) await cleanupRunWorkDir(runId);
  } catch (error: unknown) {
    logBestEffortFailure("Run workdir cleanup failed after planning", { runId }, error);
    scheduleRunWorkDirCleanup(runId);
  }
}

function hostedNativeSelection(
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  run: typeof runs.$inferSelect,
) {
  return {
    organization: org?.name ?? workspace.orgId,
    tool: workspace.iacBinary ?? org?.defaultIacBinary ?? "terraform",
    version: run.terraformVersion ?? workspace.terraformVersion ?? org?.defaultTerraformVersion ?? "latest",
  };
}

async function prepareHostedNativeRun(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  run: typeof runs.$inferSelect,
  phase: "plan" | "apply",
): Promise<NativeRun | null> {
  const snapshot = await loadWorkspacePolicySnapshot(db, workspace);
  if (!snapshot.sets.some((set) => set.kind === "tfpolicy")) return null;
  if (snapshot.nativeInfo?.profileDigest == null) {
    const error = await workspacePolicyPlanningError(db, workspace);
    throw new Error(error ?? "Native policy runtime is unavailable");
  }
  if (run.operation === "action_only" || (run.invokeActionAddrs?.length ?? 0) > 0)
    throw new Error("Native policy execution does not support action-only runs");
  const evaluation =
    phase === "plan"
      ? await captureWorkspacePolicyEvaluation(db, workspace, runId)
      : await nativeApplyEvaluation(runId, snapshot);
  const selection = hostedNativeSelection(workspace, org, run);
  const native = await prepareNativeRun(
    evaluation,
    runId,
    workspace,
    selection.organization,
    selection.tool,
    selection.version,
  );
  if (native !== null) activeNativeRuns.set(runId, native);
  return native;
}
async function nativeApplyEvaluation(
  runId: string,
  snapshot: WorkspacePolicySnapshot,
): Promise<{ id: string; snapshot: WorkspacePolicySnapshot }> {
  const checkpoint = await latestWorkspacePolicyEvaluation(db, runId);
  if (checkpoint === undefined || (await nativeCheckpointState(checkpoint)) === null)
    throw new Error("Native plan admission is missing");
  return { id: checkpoint.id, snapshot };
}

async function executeRunImpl(runId: string): Promise<void> {
  const scope = await loadPlanExecutionScope(runId);
  if (scope === null) return;
  const { rawRun, workspace, org, runInputs, runStatusTimestamps } = scope;
  // From this point onward the worker operates on the trusted adapter output.
  // Unknown persisted extension fields are retained by the adapter but are not
  // copied into the CLI arguments or environment.
  const run = {
    ...rawRun,
    targetAddrs: runInputs.targetAddrs === null ? null : [...runInputs.targetAddrs],
    replaceAddrs: runInputs.replaceAddrs === null ? null : [...runInputs.replaceAddrs],
    invokeActionAddrs: runInputs.invokeActionAddrs === null ? null : [...runInputs.invokeActionAddrs],
    variables: runInputs.variables === null ? null : [...runInputs.variables],
    statusTimestamps: runStatusTimestamps,
  };

  const workDir = runWorkDir(runId);
  let plannedAgainstState: { id: string | null; serial: number } = { id: null, serial: 0 };

  try {
    if (!(await runConfigurationTrusted(run)))
      throw new Error("Pull-request configuration lacks trusted repository admission");
    const native = await prepareHostedNativeRun(runId, workspace, org, run, "plan");
    const policyError = await workspacePolicyPlanningError(db, workspace, native !== null);
    if (policyError !== null) throw new Error(policyError);
    await preparePlanWorkspace(runId, workspace, org, run.configurationVersionId, workDir);
    if (!(await runPrePlanGate(runId, workspace, org, run.operation))) return;

    const prepared = await seedPlanExecutionState(runId, workspace, workDir);
    plannedAgainstState = prepared.plannedState;

    const planFiles = await preparePlanExecutionFiles(
      runId,
      workspace,
      org,
      prepared.executionDir,
      run.variables,
      run.debuggingMode,
      run.terraformVersion,
    );
    const planTimeoutMs = await executionTimeoutMs("plan");
    const plan =
      native !== null
        ? await runNativePlan(runId, native, run, prepared.executionDir, workDir, planFiles, planTimeoutMs)
        : await runPlanBinaryOrSimulated(
            runId,
            run,
            prepared.executionDir,
            planFiles.envVars,
            planFiles.tfVarsLines,
            planFiles.runTfVarsLines,
            planFiles.requestedTool,
            planFiles.requestedVersion,
            planFiles.hasTfFiles,
            planFiles.isSimulatedAllowed,
            planTimeoutMs,
          );
    if (!plan.proceed) return;
    await runPlanFinalizeStages(
      runId,
      workspace,
      org,
      run,
      plan.planHasChanges,
      prepared.executionDir,
      workDir,
      plannedAgainstState,
      run.configurationVersionId,
      planTimeoutMs,
      plan.resolvedBinaryPath,
      planFiles.isSimulatedAllowed,
    );
  } catch (error: unknown) {
    await reportPlanFailure(run.status, runId, error);
  } finally {
    activeNativeRuns.delete(runId);
    await cleanupPlanWorkDir(runId);
  }
}

/** Tracked wrapper: shutdown drain waits for in-flight apply executions. */
export async function executeApply(runId: string): Promise<void> {
  return trackLocalRunExecution(runId, async () => {
    try {
      await withRunExecutionLease(
        runId,
        "apply",
        {
          onLeaseLost: (): void => {
            cancelRunExecution(runId, true);
          },
        },
        async (): Promise<void> => {
          const ownsCgroup = getRunCgroup(runId) === null;
          if (ownsCgroup) prepareRunCgroup(runId);
          return trackLocalExecution(
            executeApplyImpl(runId)
              .catch(async (error: unknown): Promise<void> => {
                if (!(await runWasCanceled(runId))) {
                  try {
                    const current = await db.query.runs.findFirst({
                      where: eq(runs.id, runId),
                      columns: { statusTimestamps: true },
                    });
                    await db
                      .update(runs)
                      .set({
                        status: "errored",
                        statusTimestamps: {
                          ...(current?.statusTimestamps ?? {}),
                          "errored-at": new Date().toISOString(),
                        },
                      })
                      .where(
                        runExecutionFenceCondition(
                          runId,
                          and(
                            eq(runs.id, runId),
                            notInArray(runs.status, ["canceled", "force_canceled", "applied", "errored", "discarded"]),
                          ),
                        ),
                      );
                  } catch (statusError: unknown) {
                    log.error("Failed to fence a run after an apply error", { runId, error: statusError });
                  }
                }
                throw error;
              })
              .finally((): void => {
                if (ownsCgroup) cleanupRunCgroup(runId);
              }),
          );
        },
      );
    } catch (error: unknown) {
      if (error instanceof RunExecutionLeaseUnavailableError) {
        await deferRunForExecutionLeaseContention(runId, "apply");
        return;
      }
      throw error;
    }
  });
}

/** Claim the workspace lock for the apply itself, so a manual lock acquired
 * during planning cannot race the apply gate. The conditional update is the
 * lock acquisition: only an actually-unlocked workspace can be owned by a run.
 */
async function acquireRunWorkspaceLock(workspaceId: string, runId: string): Promise<boolean> {
  const locked = await db
    .update(workspaces)
    .set({
      locked: true,
      lockedReason: `Run ${runId} is applying`,
      lockOwnerType: "run",
      lockOwnerId: runId,
    })
    .where(
      workspaceExecutionFenceCondition(
        runId,
        and(eq(workspaces.id, workspaceId), or(eq(workspaces.locked, false), isNull(workspaces.locked))),
      ),
    )
    .returning({ id: workspaces.id });
  return locked.length > 0;
}

async function releaseRunWorkspaceLock(workspaceId: string, runId: string): Promise<void> {
  await db
    .update(workspaces)
    .set({
      locked: false,
      lockedReason: null,
      lockOwnerType: null,
      lockOwnerId: null,
    })
    .where(
      workspaceExecutionFenceCondition(
        runId,
        and(
          eq(workspaces.id, workspaceId),
          eq(workspaces.locked, true),
          eq(workspaces.lockOwnerType, "run"),
          eq(workspaces.lockOwnerId, runId),
        ),
      ),
    );
}

async function cleanupApplyArtifacts(runId: string): Promise<void> {
  try {
    await cleanupSavedPlan(runId);
  } catch (error: unknown) {
    logBestEffortFailure("Saved-plan cleanup failed after apply gate failure", { runId }, error);
  }
  try {
    if (runSandbox !== null) await removeSandboxWorkDir(runId);
    else await rm(runWorkDir(runId), { recursive: true, force: true });
  } catch (error: unknown) {
    logBestEffortFailure("Run workdir cleanup failed after apply gate failure", { runId }, error);
    scheduleRunWorkDirCleanup(runId);
  }
}

// Re-check executor policy at apply entry too (admin may have tightened policy between plan and apply).
async function enforceApplyExecutorPolicy(
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  run: typeof runs.$inferSelect,
  runId: string,
): Promise<boolean> {
  if (workspace.executionMode === "agent") return true;
  const pForApply = workspace.projectId
    ? await db.query.projects.findFirst({ where: eq(projects.id, workspace.projectId) })
    : undefined;
  const policyErr = executorPolicyAllowsLocal(
    workspace,
    pForApply !== undefined
      ? {
          allowedExecutionModes:
            (pForApply as unknown as { allowedExecutionModes?: string | null } | undefined)?.allowedExecutionModes ??
            null,
        }
      : null,
    org !== undefined
      ? {
          requireHardIsolation:
            (org as unknown as { requireHardIsolation?: boolean | null } | undefined)?.requireHardIsolation ?? null,
        }
      : null,
  );
  if (policyErr === null) return true;
  if (run.status !== "canceled" && run.status !== "force_canceled") {
    await updateRunStatus(runId, "errored");
    await writeRunDiagnostic(
      runId,
      "apply",
      "error",
      "run.apply.policy_blocked",
      "Apply was blocked by executor policy before execution started.",
      {
        failureReason: "executor_policy_blocked",
        policyError: policyErr,
        executionMode: workspace.executionMode,
      },
    );
    await writeLog(runId, "apply", `[terrence ERROR] ${policyErr}`);
    publish("run.status", {
      "run-id": runId,
      "workspace-id": workspace.id,
      "org-id": workspace.orgId,
      status: "errored",
      at: new Date().toISOString(),
    });
    queueRunNotification(runId, "run:errored", "errored");
    void reportRunVcsStatus(runId, "errored");
  }
  return false;
}

async function deferApplyForWorkspaceLock(
  workspace: typeof workspaces.$inferSelect,
  run: typeof runs.$inferSelect,
  runId: string,
): Promise<void> {
  const key = `workspace-lock:${runId}`;
  if (scheduledBlockReasons.get(key) !== "workspace-locked") {
    scheduledBlockReasons.set(key, "workspace-locked");
    await writeLog(runId, "apply", "[terrence] Apply deferred because the workspace is locked.");
    // The status row is unchanged by a deferral, so without this the UI
    // would show no signal beyond the log line (issue #645).
    publish("run.status", {
      "run-id": runId,
      "workspace-id": workspace.id,
      "org-id": workspace.orgId,
      status: "confirmed",
      at: new Date().toISOString(),
    });
  }
  await db
    .update(runs)
    .set({
      status: "confirmed",
      scheduledAt: run.scheduledAt ?? Date.now() + 1000,
    })
    .where(
      runExecutionFenceCondition(
        runId,
        and(eq(runs.id, runId), eq(runs.status, run.status), notInArray(runs.status, FINAL_RUN_STATUSES)),
      ),
    );
}

async function runPreApplyPhase(
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  run: typeof runs.$inferSelect,
  runId: string,
): Promise<boolean> {
  if (!["confirmed", "apply_queued", "applying"].includes(run.status)) await updateRunStatus(runId, "confirmed");
  if (await runWasCanceled(runId)) return false;
  try {
    if (!(await executeRunTasks(runId, workspace, org?.name ?? workspace.orgId, "pre_apply"))) {
      // Issue #584: a cancel during the task wait must not be recorded as a
      // task failure (and must not attempt canceled -> errored, which the
      // state machine rejects). The run is already canceled; just stop.
      if (await runWasCanceled(runId)) return false;
      await updateRunStatus(runId, "errored");
      await writeLog(runId, "apply", "[terrence] Run blocked by mandatory pre-apply task failure.");
      await cleanupApplyArtifacts(runId);
      return false;
    }
  } catch (error: unknown) {
    await writeLog(
      runId,
      "apply",
      `[terrence] Pre-apply run tasks could not complete: ${error instanceof Error ? error.message : String(error)}`,
    );
    await cleanupApplyArtifacts(runId);
    throw error;
  }
  return true;
}

async function isApplySavedPlanRequired(run: typeof runs.$inferSelect, runId: string): Promise<boolean> {
  // Peek at the metadata only: the plan file itself is restored after the
  // configuration archive is extracted, because uploaded archives can
  // contain a stale client-side `tfplan` bookmark that must not shadow the
  // verified saved plan.
  if (run.savePlan === true || activeNativeRuns.has(runId)) return true;
  try {
    return (await readSavedPlanMetadata(runId)) !== undefined;
  } catch {
    // Corrupt metadata: take the saved-plan path so restore surfaces the diagnostic below.
    return true;
  }
}

type ApplyArchiveRestore = Readonly<{
  dirFiles: string[];
  hasTfFiles: boolean;
  configurationArchivePath: string | null;
  archiveRestored: boolean;
}>;

async function restoreApplyConfigurationArchive(
  run: typeof runs.$inferSelect,
  workspace: typeof workspaces.$inferSelect,
  workDir: string,
  executionDir: string,
  runId: string,
  dirFiles: string[],
  hasTfFiles: boolean,
  savedPlanRequired: boolean,
): Promise<ApplyArchiveRestore> {
  let restoredFiles = dirFiles;
  let restoredHasTfFiles = hasTfFiles;
  let configurationArchivePath: string | null = null;
  let archiveRestored = false;
  if (savedPlanRequired && !hasTfFiles && run.configurationVersionId !== null) {
    // The plan-phase workdir is cleaned after planning, so the directory may
    // not exist yet (it used to be created implicitly by the early restore).
    // Extract into workDir (like the plan phase): archive members carry
    // working-directory-relative paths, so extracting into executionDir
    // would nest them one level too deep.
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    const configuration = await db.query.configurationVersions.findFirst({
      where: eq(configurationVersions.id, run.configurationVersionId),
    });
    configurationArchivePath =
      typeof configuration?.archivePath === "string" && configuration.archivePath !== ""
        ? configuration.archivePath
        : null;
    if (configurationArchivePath !== null && (await exists(configurationArchivePath))) {
      archiveRestored = await extractTarArchive(configurationArchivePath, workDir, workspace.workingDirectory, {
        runId,
        phase: "apply",
        preserveRepositoryRoot: configuration?.ingressAttributes?.vcsProvider === "azure_devops",
      });
      if (!archiveRestored) {
        await writeRunDiagnostic(
          runId,
          "apply",
          "error",
          "run.apply.archive_restore_failed",
          "The configuration archive could not be restored for apply.",
          {
            failureReason: "configuration_archive_restore_failed",
            archivePath: configurationArchivePath,
            executionDirectory: executionDir,
          },
        );
        throw new Error("Saved plan configuration archive could not be restored.");
      }
      restoredFiles = await readdir(executionDir);
      restoredHasTfFiles = restoredFiles.some((f: string): boolean => f.endsWith(".tf") || f.endsWith(".tf.json"));
    }
  }
  return { dirFiles: restoredFiles, hasTfFiles: restoredHasTfFiles, configurationArchivePath, archiveRestored };
}

async function restoreSavedPlanForApply(runId: string, executionDir: string): Promise<SavedPlanMetadata> {
  // Restore after extraction: the uploaded archive can contain a stale
  // client-side `tfplan` bookmark, and the verified bytes must be the
  // last write so `terraform apply tfplan` reads the real saved plan.
  let savedPlan: SavedPlanMetadata | undefined;
  try {
    savedPlan = await restoreSavedPlan(runId, executionDir);
  } catch (error: unknown) {
    const integrityFailure = error instanceof SavedPlanIntegrityError;
    await writeRunDiagnostic(
      runId,
      "apply",
      "error",
      integrityFailure ? "run.apply.saved_plan_integrity_failed" : "run.apply.saved_plan_restore_failed",
      integrityFailure
        ? "Saved plan integrity verification failed before apply."
        : "Saved plan could not be restored before apply.",
      {
        failureReason: integrityFailure ? "saved_plan_integrity_check_failed" : "saved_plan_restore_failed",
        error,
      },
    );
    throw error;
  }
  if (savedPlan === undefined) {
    await writeRunDiagnostic(
      runId,
      "apply",
      "error",
      "run.apply.saved_plan_missing",
      "Apply cannot verify the saved plan because its metadata or file is unavailable.",
      { failureReason: "saved_plan_metadata_or_file_missing" },
    );
    throw new Error("Saved plan metadata or file is missing; the plan cannot be verified before apply.");
  }
  return savedPlan;
}

type ApplySavedPlanState = Readonly<{
  applyStatePayload: string | null;
  currentStateId: string | null;
  currentStateSerial: number;
}>;

async function loadApplyStateForSavedPlan(
  run: typeof runs.$inferSelect,
  workspace: typeof workspaces.$inferSelect,
  runId: string,
  savedPlan: SavedPlanMetadata,
): Promise<ApplySavedPlanState> {
  if (savedPlan.configurationVersionId !== run.configurationVersionId) {
    await writeRunDiagnostic(
      runId,
      "apply",
      "error",
      "run.apply.saved_plan_mismatch",
      "Saved plan belongs to a different configuration version.",
      {
        failureReason: "saved_plan_configuration_mismatch",
        savedPlanConfigurationVersionId: savedPlan.configurationVersionId,
        runConfigurationVersionId: run.configurationVersionId,
      },
    );
    throw new Error("Saved plan configuration version no longer matches the run.");
  }
  const currentState = await db.query.stateVersions.findFirst({
    where: and(
      eq(stateVersions.workspaceId, workspace.id),
      eq(stateVersions.status, "finalized"),
      eq(stateVersions.intermediate, false),
    ),
    orderBy: [desc(stateVersions.serial)],
    columns: { id: true, serial: true, statePayload: true },
  });
  return {
    applyStatePayload: currentState?.statePayload ?? null,
    currentStateId: currentState?.id ?? null,
    currentStateSerial: currentState?.serial ?? 0,
  };
}

async function assertSavedPlanFresh(
  runId: string,
  savedPlan: SavedPlanMetadata,
  currentStateId: string | null,
  currentStateSerial: number,
): Promise<void> {
  if (savedPlan.stateSerial !== currentStateSerial || savedPlan.stateId !== currentStateId) {
    await writeRunDiagnostic(
      runId,
      "apply",
      "error",
      "run.apply.saved_plan_stale",
      "Saved plan is stale because workspace state changed after planning.",
      {
        failureReason: "saved_plan_state_mismatch",
        savedPlanStateId: savedPlan.stateId,
        savedPlanStateSerial: savedPlan.stateSerial,
        currentStateId,
        currentStateSerial,
      },
    );
    throw new Error("Saved plan is stale because the workspace state changed after planning.");
  }
}

async function seedApplyExecutionDir(
  runId: string,
  executionDir: string,
  savedPlanRequired: boolean,
  applyStatePayload: string | null,
): Promise<void> {
  if (savedPlanRequired && !((await exists(join(executionDir, "tfplan"))) && (await exists(executionDir)))) {
    await writeRunDiagnostic(
      runId,
      "apply",
      "error",
      "run.apply.plan_file_missing",
      "The verified saved plan file is not present in the apply execution directory.",
      {
        failureReason: "saved_plan_file_missing_after_restore",
        executionDirectory: executionDir,
        executionDirectoryExists: await exists(executionDir),
      },
    );
    throw new Error("Saved plan file 'tfplan' is missing; cannot apply run.");
  }
  if (savedPlanRequired && applyStatePayload !== null && applyStatePayload !== "") {
    await writeFile(join(executionDir, "terraform.tfstate"), decodeStatePayload(applyStatePayload), { mode: 0o600 });
    await writeLog(runId, "apply", `[terrence] Seeded workspace state for saved plan apply.`);
  }
  if (savedPlanRequired) await writeLocalBackendOverride(executionDir);
}

// Re-check executor policy at plan/apply entry (36-39): handles
// admin enabling requireHardIsolation between claim and execution.
async function enforcePlanExecutorPolicy(
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  runStatus: string,
  statusTimestamps: ReturnType<typeof parsePersistedStatusMetadata>,
  runId: string,
): Promise<boolean> {
  if (workspace.executionMode === "agent") return true;
  const pForExec = workspace.projectId
    ? await db.query.projects.findFirst({ where: eq(projects.id, workspace.projectId) })
    : undefined;
  const policyError = executorPolicyAllowsLocal(
    workspace,
    pForExec !== undefined
      ? {
          allowedExecutionModes:
            (pForExec as unknown as { allowedExecutionModes?: string | null } | undefined)?.allowedExecutionModes ??
            null,
        }
      : null,
    org !== undefined
      ? {
          requireHardIsolation:
            (org as unknown as { requireHardIsolation?: boolean | null } | undefined)?.requireHardIsolation ?? null,
        }
      : null,
  );
  if (policyError === null) return true;
  const policyRejected = await db
    .update(runs)
    .set({
      status: "errored",
      statusTimestamps: { ...(statusTimestamps ?? {}), "errored-at": new Date().toISOString() },
    })
    .where(runExecutionFenceCondition(runId, and(eq(runs.id, runId), eq(runs.status, runStatus))))
    .returning({ id: runs.id });
  if (policyRejected.length === 0) return false;
  await writeLog(runId, "plan", `[terrence ERROR] ${policyError}`);
  publish("run.status", {
    "run-id": runId,
    "workspace-id": workspace.id,
    "org-id": workspace.orgId,
    status: "errored",
    at: new Date().toISOString(),
  });
  queueRunNotification(runId, "run:errored", "errored");
  void reportRunVcsStatus(runId, "errored");
  return false;
}

async function waitForPlanConfigurationArchive(
  configurationVersionId: string,
  runId: string,
): Promise<typeof configurationVersions.$inferSelect | undefined> {
  let cv = await db.query.configurationVersions.findFirst({
    where: eq(configurationVersions.id, configurationVersionId),
  });

  // Push webhooks can create the run before the tarball download settles
  // (see waitForVcsConfigurationDownload): wait for it rather than
  // planning against an empty workdir.
  if (cv !== undefined && VCS_CONFIGURATION_SOURCES.includes(cv.source as VcsConfigurationSource)) {
    cv = await waitForVcsConfigurationDownload(runId, cv);
  }

  if (
    cv !== undefined &&
    ["github", "gitlab", "bitbucket", "azure_devops"].includes(cv.source ?? "") &&
    ["archived", "backing_data_soft_deleted"].includes(cv.status) &&
    (typeof cv.archivePath !== "string" || cv.archivePath === "" || !(await exists(cv.archivePath)))
  ) {
    await writeLog(runId, "plan", `[terrence] Re-fetching archived VCS configuration ${cv.id}.`);
    if (!(await refetchConfigurationVersion(cv.id))) {
      throw new Error(`Unable to re-fetch archived VCS configuration '${cv.id}'.`);
    }
    cv = await db.query.configurationVersions.findFirst({
      where: eq(configurationVersions.id, configurationVersionId),
    });
  }
  return cv;
}

async function extractPlanConfigurationArchive(
  cv: typeof configurationVersions.$inferSelect | undefined,
  workspace: typeof workspaces.$inferSelect,
  runId: string,
  workDir: string,
): Promise<void> {
  if (
    cv !== undefined &&
    typeof cv.archivePath === "string" &&
    cv.archivePath !== "" &&
    (await exists(cv.archivePath))
  ) {
    await writeLog(runId, "plan", `[terrence] Extracting configuration archive ${cv.archivePath}`);
    const ok = await extractTarArchive(cv.archivePath, workDir, workspace.workingDirectory, {
      runId,
      phase: "plan",
      preserveRepositoryRoot: cv.ingressAttributes?.vcsProvider === "azure_devops",
    });
    if (!ok) {
      await writeRunDiagnostic(
        runId,
        "plan",
        "error",
        "run.plan.archive_restore_failed",
        "The configuration archive could not be restored for planning.",
        {
          failureReason: "configuration_archive_restore_failed",
          archivePath: cv.archivePath,
          executionDirectory: workDir,
        },
      );
      throw new Error("Configuration archive extraction failed or contained invalid path components.");
    }
  }
}

async function preparePlanLocalSource(
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  runId: string,
  workDir: string,
): Promise<void> {
  const wsName = workspace.name;
  if (wsName.includes("..") || wsName.startsWith("/") || wsName.includes("\\")) {
    throw new Error(`Invalid workspace name: contains path traversal characters`);
  }
  const localPath = join(
    "/app/backend/storage/local",
    org?.name ?? workspace.orgId,
    workspace.projectId ?? "default",
    wsName,
  );

  await writeLog(runId, "plan", `[terrence] Using local source directory: ${localPath}`);
  if (!(await exists(localPath))) {
    throw new Error(`Local source directory does not exist: ${localPath}`);
  }

  // Copy files to workDir using cp
  const cpProc = spawn(["cp", "-r", localPath + "/.", workDir]);
  const cpExit = await cpProc.exited;
  if (cpExit !== 0) {
    throw new Error(`Failed to copy local source directory to working directory.`);
  }
}

async function runPrePlanGate(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  operation: string,
): Promise<boolean> {
  await updateRunStatus(runId, "fetching_completed");
  if (await returnIfRunCanceled(runId)) return false;
  await updateRunStatus(runId, "pre_plan_running");
  if (!(await executeRunTasks(runId, workspace, org?.name ?? workspace.orgId, "pre_plan"))) {
    throw new Error("Run blocked by mandatory pre-plan task failure.");
  }
  await updateRunStatus(runId, "pre_plan_completed");
  if (operation === "action_only") {
    await writeLog(
      runId,
      "plan",
      "[terrence] Action-only run will refresh state and invoke the requested Terraform action.",
    );
  }
  await updateRunStatus(runId, "queuing");
  await updateRunStatus(runId, "plan_queued");
  await updateRunStatus(runId, "planning");
  if (await returnIfRunCanceled(runId)) return false;
  return true;
}

async function seedPlanExecutionState(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  workDir: string,
): Promise<{ executionDir: string; plannedState: { id: string | null; serial: number } }> {
  const executionDir = workspaceExecutionDirectory(workDir, workspace.workingDirectory);
  try {
    await readdir(executionDir);
  } catch {
    throw new Error(`Working directory '${workspace.workingDirectory ?? ""}' does not exist in the configuration.`);
  }
  await writeLog(runId, "plan", `[terrence] Executing from ${executionDir}`);
  await writeLocalBackendOverride(executionDir);

  const latestState = await db.query.stateVersions.findFirst({
    where: and(
      eq(stateVersions.workspaceId, workspace.id),
      eq(stateVersions.status, "finalized"),
      eq(stateVersions.intermediate, false),
    ),
    orderBy: [desc(stateVersions.serial)],
  });
  const plannedState = { id: latestState?.id ?? null, serial: latestState?.serial ?? 0 };
  if (latestState !== undefined && typeof latestState.statePayload === "string" && latestState.statePayload !== "") {
    await writeFile(join(executionDir, "terraform.tfstate"), decodeStatePayload(latestState.statePayload), {
      mode: 0o600,
    });
    await writeLog(runId, "plan", `[terrence] Seeded workspace state serial #${latestState.serial}.`);
  }
  return { executionDir, plannedState };
}

async function buildPlanExecutionFiles(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  executionDir: string,
  runVariables: unknown,
  debuggingMode: boolean,
): Promise<{ envVars: Record<string, string>; tfVarsLines: string[]; runTfVarsLines: string[] }> {
  const vars = await executionVariables(workspace.id, workspace.orgId, workspace.projectId);

  const envVars = buildRunPhaseEnv(vars, runVariables, await runTerraformEnv(runId, workspace, "plan", vars));
  if (debuggingMode) envVars["TF_LOG"] = "TRACE";
  const tfVarsLines = vars
    .filter((variable: { readonly category: string }): boolean => variable.category === "terraform")
    .map((variable: { readonly key: string; readonly hcl: boolean; readonly value: string }): string =>
      terraformVariableLine(variable.key, variable.value, variable.hcl),
    );

  if (tfVarsLines.length > 0) {
    await writeFile(join(executionDir, "terrence.workspace.tfvars"), tfVarsLines.join("\n"), { mode: 0o600 });
    await writeLog(runId, "plan", `[terrence] Injected ${tfVarsLines.length} workspace Terraform variables.`);
  }
  const runTfVarsLines = runTerraformVariableLines(runVariables, vars);
  if (runTfVarsLines.length > 0) {
    await writeFile(join(executionDir, "terrence.run.tfvars"), runTfVarsLines.join("\n"), { mode: 0o600 });
    await writeLog(runId, "plan", `[terrence] Injected ${runTfVarsLines.length} run Terraform variables.`);
  }
  return { envVars, tfVarsLines, runTfVarsLines };
}

type PlanRunFlags = Readonly<{
  refresh: boolean | null;
  refreshOnly: boolean | null;
  operation: string;
  isDestroy: boolean | null;
  invokeActionAddrs: readonly string[] | null;
  targetAddrs: readonly string[] | null;
  replaceAddrs: readonly string[] | null;
}>;

function planTargetArgs(run: PlanRunFlags): string[] {
  return [
    ...(run.invokeActionAddrs ?? []).map((action: string): string => `-invoke=${action}`),
    ...(run.targetAddrs ?? []).map((target: string): string => `-target=${target}`),
    ...(run.replaceAddrs ?? []).map((replacement: string): string => `-replace=${replacement}`),
  ];
}

function buildPlanArgs(
  binary: string,
  run: PlanRunFlags,
  tfVarsLines: readonly string[],
  runTfVarsLines: readonly string[],
): string[] {
  const planArgs = [binary, "plan", "-no-color", "-input=false", "-detailed-exitcode"];
  if (!run.refresh) planArgs.push("-refresh=false");
  if (run.refreshOnly || run.operation === "action_only") planArgs.push("-refresh-only");
  if (run.isDestroy === true) planArgs.push("-destroy");
  planArgs.push(...planTargetArgs(run));
  if (tfVarsLines.length > 0) planArgs.push("-var-file=terrence.workspace.tfvars");
  if (runTfVarsLines.length > 0) planArgs.push("-var-file=terrence.run.tfvars");
  planArgs.push("-out=tfplan");
  return planArgs;
}

async function runPlanInitAndPlan(
  runId: string,
  resolved: NonNullable<Awaited<ReturnType<typeof ensureBinary>>>,
  executionDir: string,
  envVars: Record<string, string>,
  planArgs: readonly string[],
  planTimeoutMs: number,
): Promise<{ proceed: boolean; planHasChanges: boolean }> {
  const binary = resolved.binaryPath;
  await db
    .update(runs)
    .set({ terraformVersion: resolved.version })
    .where(runExecutionFenceCondition(runId, eq(runs.id, runId)));
  await writeLog(runId, "plan", `[terrence] Using ${resolved.tool} v${resolved.version} at ${binary}`);
  if (runSandbox !== null) await runSandbox.ensureTool(resolved.tool, resolved.version, binary);

  // 1. Run init
  if (await returnIfRunCanceled(runId)) return { proceed: false, planHasChanges: true };
  await writeLog(runId, "plan", `\n--- Executing ${resolved.tool} init ---`);
  if (runSandbox !== null) await runSandbox.prepareWorkDir(runId);
  const initProc = spawnRunProcess(
    runId,
    [binary, "init", "-reconfigure", "-no-color", "-input=false"],
    {
      cwd: executionDir,
      env: envVars,
      stdout: "pipe",
      stderr: "pipe",
    },
    runSandbox,
  );

  const initOutput = Promise.all([
    streamLog(runId, "plan", initProc.stdout),
    streamLog(runId, "plan", initProc.stderr),
  ]);
  const [initExit] = await waitForTrackedProcess(runId, "plan", initProc, initOutput, planTimeoutMs);

  if (await returnIfRunCanceled(runId)) return { proceed: false, planHasChanges: true };
  if (initExit !== 0) {
    throw new Error(`${resolved.tool} init failed with exit code ${initExit}`);
  }

  // 2. Run plan
  if (await returnIfRunCanceled(runId)) return { proceed: false, planHasChanges: true };
  await writeLog(runId, "plan", `\n--- Executing ${resolved.tool} plan ---`);
  const planProc = spawnRunProcess(
    runId,
    planArgs,
    {
      cwd: executionDir,
      env: envVars,
      stdout: "pipe",
      stderr: "pipe",
    },
    runSandbox,
  );

  const planOutput = Promise.all([
    streamLog(runId, "plan", planProc.stdout),
    streamLog(runId, "plan", planProc.stderr),
  ]);
  const [planExit] = await waitForTrackedProcess(runId, "plan", planProc, planOutput, planTimeoutMs);

  if (await returnIfRunCanceled(runId)) return { proceed: false, planHasChanges: true };
  const planHasChanges = planExit === 2;
  if (planExit !== 0 && planExit !== 2) {
    throw new Error(`${resolved.tool} plan failed with exit code ${planExit}`);
  }
  return { proceed: true, planHasChanges };
}

function createPlanPersister(
  runId: string,
  executionDir: string,
  plannedState: Readonly<{ id: string | null; serial: number }>,
  configurationVersionId: string | null,
  isSimulatedAllowed: boolean,
  nativeEvaluationId?: string,
): () => Promise<void> {
  let durablePlan: SavedPlanMetadata | undefined;
  return async (): Promise<void> => {
    if (durablePlan !== undefined) return;
    durablePlan = await persistSavedPlan(
      runId,
      executionDir,
      plannedState,
      configurationVersionId,
      isSimulatedAllowed,
      nativeEvaluationId,
    );
    await recordPlanInput(runId, plannedState, durablePlan);
  };
}

async function finalizePlanOutput(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  executionDir: string,
  workDir: string,
  plannedState: Readonly<{ id: string | null; serial: number }>,
  configurationVersionId: string | null,
  planTimeoutMs: number,
  resolvedBinaryPath: string | undefined,
  isSimulatedAllowed: boolean,
): Promise<{ planJson: JsonObject | undefined; persistPlanForLater: () => Promise<void> }> {
  const native = activeNativeRuns.get(runId);
  const nativeJson = native === undefined ? undefined : await nativePlanJson(runId, native.evaluation.id);
  const planCapture =
    isSimulatedAllowed || native !== undefined
      ? undefined
      : await readPlanJson(runId, executionDir, resolvedBinaryPath, planTimeoutMs, workDir);
  const planJson =
    nativeJson ??
    (isSimulatedAllowed ? parseJsonObject(process.env["SIMULATED_PLAN_JSON"] ?? "{}") : planCapture?.planJson);
  if (planJson !== undefined) {
    if (planCapture === undefined) {
      await writePlanJsonArtifact(runId, planJson, undefined, executionArtifactPublicationFence(runId));
    } else {
      // readPlanJson only returns after the child and both output streams are
      // complete; the raw file is in the private run workdir. Copy those
      // exact bytes instead of reserializing the large parsed plan in memory.
      await writePlanJsonArtifactFromFile(runId, planCapture.rawPath, executionArtifactPublicationFence(runId));
    }
    // The structured plan is persisted: tell SSE clients to fetch it once
    // instead of polling /json-output while the run is still planning.
    publish("plan.output.ready", {
      "run-id": runId,
      "workspace-id": workspace.id,
      "org-id": workspace.orgId,
      "plan-id": `plan-${runId}`,
    });
    const checks = await storePlanCheckResults(workspace.id, planJson, { runId });
    await writeLog(
      runId,
      "plan",
      `[terrence] Evaluated checks: ${String(checks.passed)} passed, ${String(checks.failed)} failed, ${String(checks.errored)} errored, ${String(checks.unknown)} unknown.`,
    );
  }

  // Parse resource counts from the structured plan JSON when it supplied
  // them; only the log summary line is ever needed otherwise (issue #618),
  // so match just those rows in SQL instead of loading the whole plan log.
  const jsonCounts = planJson === undefined ? undefined : planJsonResourceCounts(planJson);
  const resourceCounts = jsonCounts ?? parseResourceCounts((await findSummaryLogRows(runId, "plan")).join("\n"));

  await updateRunStatus(runId, "planned", {
    planResourceAdditions: resourceCounts.additions,
    planResourceChanges: resourceCounts.changes,
    planResourceDestructions: resourceCounts.destructions,
    planResourceImports: resourceCounts.imports,
  });
  await recordPlanInput(runId, plannedState, undefined);
  const persistPlanForLater = createPlanPersister(
    runId,
    executionDir,
    plannedState,
    configurationVersionId,
    isSimulatedAllowed,
    native?.evaluation.id,
  );
  return { planJson, persistPlanForLater };
}

async function runCostEstimateStage(runId: string, executionDir: string): Promise<boolean> {
  if (await returnIfRunCanceled(runId)) return false;
  await writeLog(runId, "plan", `[terrence] Plan completed successfully.`);

  await updateRunStatus(runId, "cost_estimating");
  await executeCostEstimate(runId, executionDir);
  if (await returnIfRunCanceled(runId)) return false;
  await updateRunStatus(runId, "cost_estimated");
  return true;
}

async function runPolicyGateStage(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  executionDir: string,
  resolvedBinaryPath: string | undefined,
  planJson: JsonObject | undefined,
  persistPlanForLater: () => Promise<void>,
): Promise<boolean> {
  await updateRunStatus(runId, "policy_checking");
  if (await returnIfRunCanceled(runId)) return false;
  const policyResult = await runPolicyChecks(
    runId,
    workspace.id,
    workspace.orgId,
    executionDir,
    resolvedBinaryPath,
    planJson,
  );
  if (!policyResult.proceed) {
    // Persist before the terminal policy markers so metadata such as the
    // plan hash cannot appear to be a later execution phase.
    await persistPlanForLater();
    if (policyResult.hardFailed) {
      await updateRunStatus(runId, "errored");
      await writeLog(runId, "plan", `[terrence] Run blocked by hard-mandatory policy failure.`);
    } else if (policyResult.softFailed) {
      await updateRunStatus(runId, "policy_override");
      await updateRunStatus(runId, "policy_soft_failed");
      await writeLog(runId, "plan", `[terrence] Run requires policy override before apply.`);
    }
    return false;
  }
  await updateRunStatus(runId, "policy_checked");
  if (await returnIfRunCanceled(runId)) return false;
  return true;
}

async function runActionOnlyApply(runId: string, persistPlanForLater: () => Promise<void>): Promise<void> {
  // Action-only runs still need the run-cancellation check and the
  // site-wide apply gates. Without them, a maintenance window or an
  // approval workflow would be bypassed whenever the caller created
  // the run through a path that requires apply permission (enforced
  // at create time, but the gate is defense-in-depth here too).
  if (await returnIfRunCanceled(runId)) return;
  const actionOnlyBlockReason = await import("./lib/operations").then(
    async (mod): Promise<string | null> => mod.applyGateBlockReason(new Date()),
  );
  if (actionOnlyBlockReason !== null) {
    await writeLog(runId, "plan", `[terrence] Action-only apply blocked: ${actionOnlyBlockReason}`);
    await updateRunStatus(runId, "planned");
    queueRunNotification(runId, "run:needs_attention", "planned");
    await persistPlanForLater();
  } else {
    await executeApply(runId);
  }
}

async function runAutoApplyGate(
  runId: string,
  planHasChanges: boolean,
  persistPlanForLater: () => Promise<void>,
): Promise<void> {
  if (await returnIfRunCanceled(runId)) return;
  // Auto-apply must not bypass the site-wide apply gates: when an
  // approval workflow or a maintenance window blocks applies, fall
  // back to the needs-attention state instead of applying.
  const autoApplyBlockReason = await import("./lib/operations").then(
    async (mod): Promise<string | null> => mod.applyGateBlockReason(new Date()),
  );
  if (autoApplyBlockReason !== null) {
    await writeLog(runId, "plan", `[terrence] Auto-apply blocked: ${autoApplyBlockReason}`);
    await updateRunStatus(runId, "planned");
    queueRunNotification(runId, "run:needs_attention", "planned");
    await persistPlanForLater();
  } else {
    await writeLog(
      runId,
      "plan",
      !planHasChanges
        ? `[terrence] Plan has no changes. Automatically applying to update workspace state.`
        : `[terrence] Cost estimate, policies, and run tasks passed. Proceeding to apply.`,
    );
    await executeApply(runId);
  }
}

type PostPlanRunFlags = Readonly<{
  operation: string;
  savePlan: boolean | null;
  planOnly: boolean | null;
  autoApply: boolean | null;
  allowEmptyApply: boolean | null;
}>;

async function runPostPlanDispatch(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  run: PostPlanRunFlags,
  planHasChanges: boolean,
  persistPlanForLater: () => Promise<void>,
): Promise<void> {
  await updateRunStatus(runId, "post_plan_running");
  if (await returnIfRunCanceled(runId)) return;
  if (!(await executeRunTasks(runId, workspace, org?.name ?? workspace.orgId, "post_plan"))) {
    throw new Error("Run blocked by mandatory post-plan task failure.");
  }
  await updateRunStatus(runId, "post_plan_completed");
  if (await returnIfRunCanceled(runId)) return;

  // Native apply always consumes the authenticated immutable plan, including auto-apply.
  if (activeNativeRuns.has(runId)) await persistPlanForLater();

  // Terraform's detailed exit code includes output/import/move changes,
  // while observed drift alone does not imply there is anything to apply.
  if (run.operation === "action_only") {
    await runActionOnlyApply(runId, persistPlanForLater);
  } else if (run.savePlan) {
    await persistPlanForLater();
    await updateRunStatus(runId, "planned_and_saved");
  } else if (run.planOnly) {
    await updateRunStatus(runId, "planned_and_finished");
  } else if (run.autoApply === true) {
    await runAutoApplyGate(runId, planHasChanges, persistPlanForLater);
  } else if (!planHasChanges && !run.allowEmptyApply) {
    await writeLog(runId, "plan", `[terrence] Plan has no changes. Run finished.`);
    await updateRunStatus(runId, "planned_and_finished");
  } else {
    await updateRunStatus(runId, "planned");
    queueRunNotification(runId, "run:needs_attention", "planned");
    await persistPlanForLater();
  }
}

async function resolveApplyBinary(
  runId: string,
  requestedTool: string,
  requestedVersion: string,
  isSimulatedAllowed: boolean,
): Promise<Awaited<ReturnType<typeof ensureBinary>>> {
  if (isSimulatedAllowed) return null;
  try {
    return await ensureBinary(requestedTool, requestedVersion);
  } catch (error: unknown) {
    await writeRunDiagnostic(
      runId,
      "apply",
      "error",
      "run.apply.binary_resolution_failed",
      "The execution engine threw while resolving its CLI binary.",
      {
        failureReason: "cli_binary_resolution_threw",
        requestedTool,
        requestedVersion,
        error,
      },
    );
    throw error;
  }
}

async function writeApplyPreflightDiagnostic(
  runId: string,
  executionDir: string,
  dirFiles: string[],
  requestedTool: string,
  requestedVersion: string,
  resolved: Awaited<ReturnType<typeof ensureBinary>>,
  isSimulatedAllowed: boolean,
  savedPlanRequired: boolean,
  savedPlanRestored: boolean,
  configurationArchivePath: string | null,
  archiveRestored: boolean,
): Promise<{ executionDirectoryExists: boolean; configurationFiles: string[] }> {
  const executionDirectoryExists = await exists(executionDir);
  const configurationFiles = dirFiles.filter(
    (file: string): boolean => file.endsWith(".tf") || file.endsWith(".tf.json"),
  );
  await writeRunDiagnostic(runId, "apply", "info", "run.apply.preflight", "Apply preflight evaluated.", {
    requestedTool,
    requestedVersion,
    resolvedTool: resolved?.tool ?? null,
    resolvedVersion: resolved?.version ?? null,
    binaryPath: resolved?.binaryPath ?? null,
    binaryResolved: resolved !== null,
    simulated: isSimulatedAllowed,
    savedPlanRequired,
    savedPlanRestored,
    savedPlanFilePresent: await exists(join(executionDir, "tfplan")),
    archivePath: configurationArchivePath,
    archiveRestored,
    executionDirectory: executionDir,
    executionDirectoryExists,
    rootEntryCount: dirFiles.length,
    rootEntryNames: dirFiles.slice(0, 64),
    configurationFileCount: configurationFiles.length,
    configurationFiles,
  });
  return { executionDirectoryExists, configurationFiles };
}

async function buildApplyEnvVars(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  runVariables: unknown,
  debuggingMode: boolean,
): Promise<Record<string, string>> {
  const vars = await executionVariables(workspace.id, workspace.orgId, workspace.projectId ?? null);
  // Run-scoped variables ride the apply environment exactly like the
  // plan environment (issue #577): provider credentials injected at
  // plan time must still be present at apply time.
  const envVars = buildRunPhaseEnv(vars, runVariables, await runTerraformEnv(runId, workspace, "apply", vars));
  if (debuggingMode) envVars["TF_LOG"] = "TRACE";
  return envVars;
}

async function runApplyInit(
  runId: string,
  resolved: NonNullable<Awaited<ReturnType<typeof ensureBinary>>>,
  executionDir: string,
  envVars: Record<string, string>,
  applyTimeoutMs: number,
  savedPlanRequired: boolean,
): Promise<boolean> {
  if (!savedPlanRequired) return true;
  const native = activeNativeRuns.get(runId);
  if (native !== undefined) {
    const group = getRunCgroup(runId);
    if (group === null) throw new Error("Native apply requires a delegated run cgroup");
    await runNativeStage(
      db,
      native,
      "init",
      runWorkDir(runId),
      executionDir,
      envVars,
      [],
      group,
      applyTimeoutMs,
      launchNativeOwner(runId, "apply", executionDir),
      async (text) => {
        if (text !== "") await writeLog(runId, "apply", text);
      },
    );
    return !(await runWasCanceled(runId));
  }
  if (await runWasCanceled(runId)) return false;
  await writeLog(runId, "apply", `\n--- Executing ${resolved.tool} init ---`);
  if (runSandbox !== null) await runSandbox.prepareWorkDir(runId);
  const initProc = spawnRunProcess(
    runId,
    [resolved.binaryPath, "init", "-reconfigure", "-no-color", "-input=false"],
    {
      cwd: executionDir,
      env: envVars,
      stdout: "pipe",
      stderr: "pipe",
    },
    runSandbox,
  );
  const initOutput = Promise.all([
    streamLog(runId, "apply", initProc.stdout),
    streamLog(runId, "apply", initProc.stderr),
  ]);
  const [initExit] = await waitForTrackedProcess(runId, "apply", initProc, initOutput, applyTimeoutMs);
  if (await runWasCanceled(runId)) return false;
  if (initExit !== 0) throw new Error(`${resolved.tool} init failed with exit code ${initExit}`);
  return true;
}

async function applyStateVcsMetadata(
  configurationVersionId: string | null,
): Promise<{ vcsCommitSha: string | null; vcsCommitUrl: string | null }> {
  if (configurationVersionId === null) return { vcsCommitSha: null, vcsCommitUrl: null };
  const cfg = await db.query.configurationVersions.findFirst({
    where: eq(configurationVersions.id, configurationVersionId),
    columns: { ingressAttributes: true },
  });
  const ingress = cfg?.ingressAttributes as Record<string, unknown> | null | undefined;
  let vcsCommitSha: string | null = null;
  let vcsCommitUrl: string | null = null;
  if (typeof ingress?.["commitSha"] === "string" && ingress["commitSha"] !== "") vcsCommitSha = ingress["commitSha"];
  if (typeof ingress?.["commitUrl"] === "string" && ingress["commitUrl"] !== "") vcsCommitUrl = ingress["commitUrl"];
  return { vcsCommitSha, vcsCommitUrl };
}

async function saveApplyStateVersion(
  runId: string,
  workspaceId: string,
  configurationVersionId: string | null,
  createdBy: (typeof runs.$inferSelect)["createdBy"],
  terraformVersion: string,
  stateFilePath: string,
): Promise<void> {
  if (await runWasCanceled(runId)) return;
  if (!(await exists(stateFilePath))) return;
  const statePayload = await readFile(stateFilePath, "utf-8");
  if (await runWasCanceled(runId)) return;

  // Derive the JSON state and outputs from the raw payload. The resources
  // list and outputs endpoints read jsonState/jsonStateOutputs, so a
  // state version without them renders as "no resources".
  let jsonState: string | null = statePayload;
  let jsonStateOutputs: string | null = null;
  try {
    const parsed = JSON.parse(statePayload) as Record<string, unknown>;
    jsonStateOutputs =
      parsed["outputs"] !== null && parsed["outputs"] !== undefined ? JSON.stringify(parsed["outputs"]) : null;
  } catch (error: unknown) {
    jsonState = null;
    logBestEffortFailure(
      "Apply state file is not valid JSON; storing raw state without JSON resources",
      { runId },
      error,
    );
  }

  // Pull VCS commit metadata from the run's configuration version so the state
  // version's `vcs-commit-sha` matches TFE's definition ("commit used by the run
  // that produced that state, if applicable" — null for CLI pushes).
  const { vcsCommitSha, vcsCommitUrl } = await applyStateVcsMetadata(configurationVersionId);
  const nextSerial = await insertStateVersionWithSerialRetry(
    {
      id: crypto.randomUUID(),
      workspaceId,
      statePayload: await encryptStatePayload(statePayload),
      jsonState: await encryptStatePayload(jsonState),
      jsonStateOutputs: await encryptStatePayload(jsonStateOutputs),
      runId,
      createdBy,
      vcsCommitSha,
      vcsCommitUrl,
      terraformVersion,
      status: "finalized",
      createdAt: Date.now(),
    },
    currentRunExecutionLease(runId),
  );
  scheduleExplorerInventory(workspaceId);

  await writeLog(runId, "apply", `[terrence] Recorded state version serial #${nextSerial}`);
}

async function tryCaptureInterruptedApplyState(runId: string, failureLog: string): Promise<boolean> {
  try {
    await captureInterruptedApplyState(storageDir, runId, runWorkDir(runId));
  } catch (captureError: unknown) {
    log.error(failureLog, { runId, error: captureError });
    return true;
  }
  return false;
}

async function handleCanceledApply(runId: string): Promise<{ captureFailed: boolean }> {
  let captureFailed = false;
  const captured = await captureInterruptedApplyState(storageDir, runId, runWorkDir(runId)).catch(
    (captureError: unknown): boolean => {
      log.error("Could not capture state after canceled apply", { runId, error: captureError });
      captureFailed = true;
      return false;
    },
  );
  await writeLog(
    runId,
    "apply",
    captured
      ? "[terrence] Apply was canceled; encrypted recovery state was captured before cleanup. Fetch it from GET /api/v2/runs/:run_id/recovery-state or the run page Recover action. The copy is kept until it is recovered."
      : captureFailed
        ? `[terrence] Apply was canceled; recovery copy failed, so the run work directory was preserved at ${runWorkDir(runId)} for manual recovery.`
        : "[terrence] Apply was canceled; no local state file was available to capture.",
  );
  return { captureFailed };
}

function applyPreflightFailedChecks(
  resolved: Awaited<ReturnType<typeof ensureBinary>>,
  executionDirectoryExists: boolean,
  hasTfFiles: boolean,
): string[] {
  return [
    ...(resolved === null ? ["cli_binary_unresolved"] : []),
    ...(!executionDirectoryExists ? ["execution_directory_missing"] : []),
    ...(!hasTfFiles ? ["configuration_files_missing"] : []),
  ];
}

async function throwApplyPreflightFailure(
  runId: string,
  executionDir: string,
  dirFiles: string[],
  configurationFiles: string[],
  requestedTool: string,
  requestedVersion: string,
  executionDirectoryExists: boolean,
  failedChecks: string[],
): Promise<never> {
  await writeRunDiagnostic(
    runId,
    "apply",
    "error",
    "run.apply.preflight_failed",
    "Apply preflight failed before the Terraform process started.",
    {
      failureReason: "apply_preflight_failed",
      failedChecks,
      requestedTool,
      requestedVersion,
      executionDirectory: executionDir,
      executionDirectoryExists,
      rootEntryNames: dirFiles.slice(0, 64),
      configurationFiles,
    },
  );
  if (failedChecks.length === 1 && failedChecks[0] === "cli_binary_unresolved") {
    throw new Error(`Unable to resolve CLI binary '${requestedTool}' for apply phase.`);
  }
  if (failedChecks.length === 1 && failedChecks[0] === "configuration_files_missing") {
    throw new Error(
      `No Terraform configuration (.tf or .tf.json) files were found in workspace directory '${executionDir}'.`,
    );
  }
  throw new Error(`Apply preflight failed: ${failedChecks.join(", ") || "unknown_failure"}.`);
}

async function runPostApplyStage(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  savedPlanRequired: boolean,
): Promise<void> {
  try {
    if (
      !(await executeRunTasks(runId, workspace, org?.name ?? workspace.orgId, "post_apply")) &&
      !(await runWasCanceled(runId))
    ) {
      await writeLog(runId, "apply", "[terrence] Post-apply run task failure recorded; the apply remains completed.");
    }
  } catch (error: unknown) {
    await writeLog(
      runId,
      "apply",
      `[terrence] Post-apply run tasks could not complete: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    await cleanupRunToken(runId);
  }
  if (savedPlanRequired) await cleanupSavedPlan(runId);
}

async function loadApplyExecutionScope(runId: string): Promise<{
  run: typeof runs.$inferSelect;
  workspace: typeof workspaces.$inferSelect;
  org: typeof organizations.$inferSelect | undefined;
} | null> {
  assertRunSandboxAvailable();
  const run = await db.query.runs.findFirst({
    where: eq(runs.id, runId),
  });

  if (run === undefined) return null;
  if (run.status === "canceled" || run.status === "force_canceled") return null;

  const workspace = await db.query.workspaces.findFirst({
    where: eq(workspaces.id, run.workspaceId),
  });

  if (workspace === undefined) {
    log.error("Workspace missing for run", { runId });
    return null;
  }

  const org = await db.query.organizations.findFirst({
    where: eq(organizations.id, workspace.orgId),
  });
  return { run, workspace, org };
}

async function acquireApplyWorkspaceLock(
  workspace: typeof workspaces.$inferSelect,
  run: typeof runs.$inferSelect,
  runId: string,
): Promise<boolean> {
  if (!(await acquireRunWorkspaceLock(workspace.id, runId))) {
    await deferApplyForWorkspaceLock(workspace, run, runId);
    return false;
  }
  scheduledBlockReasons.delete(`workspace-lock:${runId}`);
  return true;
}

async function enterApplyPhase(
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  run: typeof runs.$inferSelect,
  runId: string,
): Promise<boolean> {
  if (!(await runPreApplyPhase(workspace, org, run, runId))) return false;
  await updateRunStatus(runId, "apply_queued");
  await updateRunStatus(runId, "applying");
  if (await runWasCanceled(runId)) return false;
  return true;
}

async function listApplyDirFiles(executionDir: string): Promise<{ dirFiles: string[]; hasTfFiles: boolean }> {
  const dirFiles = (await exists(executionDir)) ? await readdir(executionDir) : [];
  const hasTfFiles = dirFiles.some((f: string): boolean => f.endsWith(".tf") || f.endsWith(".tf.json"));
  return { dirFiles, hasTfFiles };
}

type ApplyExecutionContext = {
  executionDir: string;
  savedPlanRequired: boolean;
  savedPlan: SavedPlanMetadata | undefined;
  requestedTool: string;
  requestedVersion: string;
  dirFiles: string[];
  resolved: Awaited<ReturnType<typeof ensureBinary>>;
  executionDirectoryExists: boolean;
  configurationFiles: string[];
  hasTfFiles: boolean;
  isSimulatedAllowed: boolean;
};

async function prepareApplyExecutionContext(
  runId: string,
  run: typeof runs.$inferSelect,
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  workDir: string,
): Promise<ApplyExecutionContext> {
  const executionDir = workspaceExecutionDirectory(workDir, workspace.workingDirectory);
  await writeLog(runId, "apply", `[terrence] Starting apply phase for run ${runId}`);

  let applyStatePayload: string | null = null;
  let savedPlan: SavedPlanMetadata | undefined;
  // The saved-plan file is restored after the archive block below, so an
  // uploaded stale `tfplan` bookmark can never shadow the verified plan.
  // Validation of the restored plan lives alongside the restore.
  const savedPlanRequired = await isApplySavedPlanRequired(run, runId);

  const requestedTool = workspace.iacBinary ?? org?.defaultIacBinary ?? "terraform";
  const requestedVersion =
    run.terraformVersion ?? workspace.terraformVersion ?? org?.defaultTerraformVersion ?? "latest";

  const initialListing = await listApplyDirFiles(executionDir);
  const restored = await restoreApplyConfigurationArchive(
    run,
    workspace,
    workDir,
    executionDir,
    runId,
    initialListing.dirFiles,
    initialListing.hasTfFiles,
    savedPlanRequired,
  );
  if (savedPlanRequired) {
    savedPlan = await restoreSavedPlanForApply(runId, executionDir);
    const planState = await loadApplyStateForSavedPlan(run, workspace, runId, savedPlan);
    applyStatePayload = planState.applyStatePayload;
    await assertSavedPlanFresh(runId, savedPlan, planState.currentStateId, planState.currentStateSerial);
  }

  await seedApplyExecutionDir(runId, executionDir, savedPlanRequired, applyStatePayload);
  // Refresh the listing: the restore/seed/override writes above happened
  // after the archive-time snapshot, and preflight must describe the
  // directory `terraform apply` is about to see.
  const currentListing = await listApplyDirFiles(executionDir);
  const isSimulatedAllowed = envFlag("SIMULATED_RUNS") || Reflect.get(process.env, "NODE_ENV") === "test";
  const native = activeNativeRuns.get(runId);
  const resolved =
    native === undefined
      ? await resolveApplyBinary(runId, requestedTool, requestedVersion, isSimulatedAllowed)
      : { tool: "terraform", version: "1.17.1", binaryPath: native.profile.runtime.engine.path };

  const preflight = await writeApplyPreflightDiagnostic(
    runId,
    executionDir,
    currentListing.dirFiles,
    requestedTool,
    requestedVersion,
    resolved,
    isSimulatedAllowed,
    savedPlanRequired,
    savedPlan !== undefined,
    restored.configurationArchivePath,
    restored.archiveRestored,
  );
  return {
    executionDir,
    savedPlanRequired,
    savedPlan,
    requestedTool,
    requestedVersion,
    dirFiles: currentListing.dirFiles,
    resolved,
    executionDirectoryExists: preflight.executionDirectoryExists,
    configurationFiles: preflight.configurationFiles,
    hasTfFiles: currentListing.hasTfFiles,
    isSimulatedAllowed,
  };
}

async function assertApplyPlanFile(runId: string, executionDir: string, dirFiles: string[]): Promise<void> {
  const hasPlanFile = await exists(join(executionDir, "tfplan"));
  if (!hasPlanFile) {
    await writeRunDiagnostic(
      runId,
      "apply",
      "error",
      "run.apply.plan_file_missing",
      "Terraform configuration was restored, but the plan file is missing.",
      {
        failureReason: "tfplan_missing_before_process_start",
        executionDirectory: executionDir,
        rootEntryNames: dirFiles.slice(0, 64),
      },
    );
    throw new Error("Saved plan file 'tfplan' is missing; cannot apply run.");
  }
}

type ApplyProcessOutcome = Readonly<{
  kind: "canceled" | "applyFailed" | "saveFailed" | "completed";
  captureFailed: boolean;
  started: boolean;
  exitCode: number;
  tool: string;
  error: unknown;
}>;

async function executeNativeApply(
  runId: string,
  native: NativeRun,
  executionDir: string,
  envVars: Record<string, string>,
  applyTimeoutMs: number,
): Promise<number> {
  const group = getRunCgroup(runId);
  if (group === null) throw new Error("Native apply requires a delegated run cgroup");
  const input = await nativeApplyInput(db, native);
  const result = await runNativeStage(
    db,
    native,
    "apply",
    runWorkDir(runId),
    executionDir,
    envVars,
    [],
    group,
    applyTimeoutMs,
    launchNativeOwner(runId, "apply", executionDir),
    async (text) => {
      if (text !== "") await writeLog(runId, "apply", text);
    },
    input,
  ).catch(async (error: unknown): Promise<never> => {
    await writeLog(
      runId,
      "apply",
      "[terrence] Native policy execution failed after apply started. Infrastructure may already have changed. Terrence will attempt to capture actual state; no rollback occurred.",
    ).catch((logError: unknown): void => {
      logBestEffortFailure("Could not write native apply recovery warning", { runId }, logError);
    });
    throw error;
  });
  const applyExit = result.evidence.allows ? 0 : 1;
  if (applyExit !== 0)
    await writeLog(
      runId,
      "apply",
      "[terrence] Native policy evaluation failed after apply. Actual state is retained; no rollback occurred.",
    );
  return applyExit;
}

async function streamApplyOutput(runId: string, proc: TrackedRunProcess | undefined): Promise<void> {
  await Promise.all(
    proc === undefined ? [] : [streamLog(runId, "apply", proc.stdout), streamLog(runId, "apply", proc.stderr)],
  );
}

async function spawnAndWaitApply(
  runId: string,
  workspaceId: string,
  configurationVersionId: string | null,
  createdBy: (typeof runs.$inferSelect)["createdBy"],
  resolved: NonNullable<Awaited<ReturnType<typeof ensureBinary>>>,
  executionDir: string,
  envVars: Record<string, string>,
  applyTimeoutMs: number,
  progress: { captureFailed: boolean; started: boolean },
): Promise<ApplyProcessOutcome> {
  // Record the state file produced by the apply. terraform writes the
  // state on failure too (with the successfully applied resources), and
  // the reference format saves that partial state so a follow-up run does not try to
  // recreate resources that already exist.
  const stateFilePath = join(executionDir, "terraform.tfstate");
  const applyArgs = [resolved.binaryPath, "apply", "-no-color", "-input=false", "tfplan"];

  const currentWorkspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
  if (currentWorkspace === undefined) throw new Error("Apply blocked: workspace no longer exists");
  const policyError = await workspacePolicyExecutionError(db, currentWorkspace, runId);
  if (policyError !== null) throw new Error(policyError);
  const native = activeNativeRuns.get(runId);
  const applyProc =
    native === undefined
      ? spawnRunProcess(
          runId,
          applyArgs,
          {
            cwd: executionDir,
            env: envVars,
            stdout: "pipe",
            stderr: "pipe",
          },
          runSandbox,
        )
      : undefined;

  progress.started = true;
  const applyOutput = streamApplyOutput(runId, applyProc);
  let applyExit: number;
  try {
    if (native !== undefined) {
      applyExit = await executeNativeApply(runId, native, executionDir, envVars, applyTimeoutMs);
    } else if (applyProc !== undefined)
      [applyExit] = await waitForTrackedProcess(runId, "apply", applyProc, applyOutput, applyTimeoutMs);
    else throw new Error("Apply process was not initialized");
  } catch (error: unknown) {
    // A timeout/output failure happens after the apply process started and may
    // therefore have changed real infrastructure. Once the process has been
    // stopped, salvage whatever state it produced before propagating the
    // execution error. If persistence fails, capture a durable recovery copy;
    // if that fails too, progress.captureFailed forces workdir preservation.
    if (!(await runWasCanceled(runId))) {
      try {
        await saveApplyStateVersion(
          runId,
          workspaceId,
          configurationVersionId,
          createdBy,
          resolved.version,
          stateFilePath,
        );
      } catch (saveError: unknown) {
        await writeLog(
          runId,
          "apply",
          `[terrence] Could not record partial state after exceptional apply exit: ${saveError instanceof Error ? saveError.message : String(saveError)}`,
        ).catch((logError: unknown): void => {
          logBestEffortFailure("Could not write exceptional apply recovery warning", { runId }, logError);
        });
        progress.captureFailed = await tryCaptureInterruptedApplyState(
          runId,
          "Could not capture state after exceptional apply persistence failure",
        );
      }
    }
    throw error;
  }

  if (await runWasCanceled(runId)) {
    const recovery = await handleCanceledApply(runId);
    return {
      kind: "canceled",
      captureFailed: recovery.captureFailed,
      started: true,
      exitCode: -1,
      tool: "",
      error: undefined,
    };
  }
  if (applyExit !== 0) {
    // Failed applies still record partial state (anything that applied
    // successfully), so a follow-up run does not recreate existing
    // resources.
    let captureFailed = false;
    try {
      await saveApplyStateVersion(
        runId,
        workspaceId,
        configurationVersionId,
        createdBy,
        resolved.version,
        stateFilePath,
      );
    } catch (saveError: unknown) {
      await writeLog(
        runId,
        "apply",
        `[terrence] Could not record partial state after failed apply: ${saveError instanceof Error ? saveError.message : String(saveError)}`,
      ).catch((logError: unknown): void => {
        logBestEffortFailure("Could not write failed apply recovery warning", { runId }, logError);
      });
      captureFailed = await tryCaptureInterruptedApplyState(
        runId,
        "Could not capture state after partial apply persistence failure",
      );
    }
    return {
      kind: "applyFailed",
      captureFailed,
      started: true,
      exitCode: applyExit,
      tool: resolved.tool,
      error: undefined,
    };
  }

  try {
    await saveApplyStateVersion(runId, workspaceId, configurationVersionId, createdBy, resolved.version, stateFilePath);
  } catch (saveError: unknown) {
    const captureFailed = await tryCaptureInterruptedApplyState(
      runId,
      "Could not capture state after apply state persistence failure",
    );
    return { kind: "saveFailed", captureFailed, started: true, exitCode: -1, tool: "", error: saveError };
  }
  return { kind: "completed", captureFailed: false, started: true, exitCode: -1, tool: "", error: undefined };
}

async function executeApplyProcess(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  run: typeof runs.$inferSelect,
  ctx: ApplyExecutionContext,
  progress: { captureFailed: boolean; started: boolean },
): Promise<ApplyProcessOutcome> {
  if (ctx.resolved !== null && ctx.executionDirectoryExists && ctx.hasTfFiles) {
    if (await runWasCanceled(runId))
      return { kind: "canceled", captureFailed: false, started: false, exitCode: -1, tool: "", error: undefined };
    const binary = ctx.resolved.binaryPath;
    if (runSandbox !== null) await runSandbox.ensureTool(ctx.resolved.tool, ctx.resolved.version, binary);
    const envVars = await buildApplyEnvVars(runId, workspace, run.variables, run.debuggingMode);
    const applyTimeoutMs = await executionTimeoutMs("apply");

    if (!(await runApplyInit(runId, ctx.resolved, ctx.executionDir, envVars, applyTimeoutMs, ctx.savedPlanRequired))) {
      return { kind: "canceled", captureFailed: false, started: false, exitCode: -1, tool: "", error: undefined };
    }

    await writeLog(runId, "apply", `\n--- Executing ${ctx.resolved.tool} apply ---`);
    if (runSandbox !== null) await runSandbox.prepareWorkDir(runId);
    await assertApplyPlanFile(runId, ctx.executionDir, ctx.dirFiles);
    if (await runWasCanceled(runId))
      return { kind: "canceled", captureFailed: false, started: false, exitCode: -1, tool: "", error: undefined };
    return spawnAndWaitApply(
      runId,
      workspace.id,
      run.configurationVersionId,
      run.createdBy,
      ctx.resolved,
      ctx.executionDir,
      envVars,
      applyTimeoutMs,
      progress,
    );
  }
  if (ctx.isSimulatedAllowed) {
    await writeLog(runId, "apply", `[terrence] Execution engine: Simulated apply completed successfully.`);
    return { kind: "completed", captureFailed: false, started: false, exitCode: -1, tool: "", error: undefined };
  }
  const failedChecks = applyPreflightFailedChecks(ctx.resolved, ctx.executionDirectoryExists, ctx.hasTfFiles);
  return throwApplyPreflightFailure(
    runId,
    ctx.executionDir,
    ctx.dirFiles,
    ctx.configurationFiles,
    ctx.requestedTool,
    ctx.requestedVersion,
    ctx.executionDirectoryExists,
    failedChecks,
  );
}

async function completeSuccessfulApply(
  runId: string,
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  savedPlanRequired: boolean,
): Promise<void> {
  // Parse resource counts from the apply summary line (issue #618): match
  // only those rows in SQL instead of loading the whole apply log.
  const applyResourceCounts = parseResourceCounts((await findSummaryLogRows(runId, "apply")).join("\n"));

  await updateRunStatus(runId, "applied", {
    applyResourceAdditions: applyResourceCounts.additions,
    applyResourceChanges: applyResourceCounts.changes,
    applyResourceDestructions: applyResourceCounts.destructions,
    applyResourceImports: applyResourceCounts.imports,
  });
  await writeLog(runId, "apply", `[terrence] Run status updated to 'applied'.`);
  await runPostApplyStage(runId, workspace, org, savedPlanRequired);
}

async function runApplySequence(
  runId: string,
  run: typeof runs.$inferSelect,
  workspace: typeof workspaces.$inferSelect,
  org: typeof organizations.$inferSelect | undefined,
  workDir: string,
  progress: { captureFailed: boolean; started: boolean },
): Promise<{ success: boolean; canceled: boolean; started: boolean }> {
  const ctx = await prepareApplyExecutionContext(runId, run, workspace, org, workDir);
  const policyError = await workspacePolicyExecutionError(db, workspace, runId);
  if (policyError !== null) throw new Error(policyError);
  const outcome = await executeApplyProcess(runId, workspace, run, ctx, progress);
  if (outcome.captureFailed) progress.captureFailed = true;
  if (outcome.started) progress.started = true;
  if (outcome.kind === "canceled") {
    return { success: false, canceled: true, started: outcome.started };
  }
  if (outcome.kind === "applyFailed") {
    throw new Error(`${outcome.tool} apply failed with exit code ${outcome.exitCode}`);
  }
  if (outcome.kind === "saveFailed") {
    throw outcome.error;
  }
  await completeSuccessfulApply(runId, workspace, org, ctx.savedPlanRequired);
  return { success: true, canceled: false, started: outcome.started };
}

async function captureCanceledApplyState(storageDir: string, runId: string): Promise<boolean> {
  try {
    await captureInterruptedApplyState(storageDir, runId, runWorkDir(runId));
    return false;
  } catch (captureError: unknown) {
    log.error("Could not capture state after canceled apply", { runId, error: captureError });
    return true;
  }
}

async function handleCanceledApplyFailure(
  runId: string,
  storageDir: string,
  applyStarted: boolean,
  recoveryCaptureFailed: boolean,
): Promise<{ canceled: boolean; captureFailed: boolean }> {
  if (!(await runWasCanceled(runId))) return { canceled: false, captureFailed: recoveryCaptureFailed };
  const captureFailed =
    recoveryCaptureFailed || (applyStarted ? await captureCanceledApplyState(storageDir, runId) : false);
  return { canceled: true, captureFailed };
}

async function reportApplyFailure(runId: string, error: unknown): Promise<void> {
  const errMsg = error instanceof Error ? error.message : String(error);
  log.error("Run apply failed", { runId, error });
  await writeRunDiagnostic(runId, "apply", "error", "run.apply.failed", "Apply failed.", {
    failureReason: "apply_failed",
    error,
  });
  await writeLog(runId, "apply", `[terrence ERROR] ${errMsg}`);
  await updateRunStatus(runId, "errored");
  await cleanupSavedPlan(runId);
}

async function cleanupSuccessfulApplyWorkDir(runId: string, workDir: string): Promise<void> {
  try {
    if (runSandbox !== null) {
      await removeSandboxWorkDir(runId);
    } else {
      await rm(workDir, { recursive: true, force: true });
    }
  } catch (error: unknown) {
    logBestEffortFailure("Run workdir cleanup failed after successful apply", { runId }, error);
    scheduleRunWorkDirCleanup(runId);
  }
}

async function cleanupFailedApplyWorkDir(
  runId: string,
  workDir: string,
  applyStarted: boolean,
  applyCanceled: boolean,
  recoveryCaptureFailed: boolean,
  recoveryPreservationLogged: boolean,
): Promise<boolean> {
  if (applyStarted && !applyCanceled) {
    await writeLog(
      runId,
      "apply",
      `[terrence] Apply failed; partial state was journaled before cleaning the execution directory.`,
    );
  }
  if (recoveryCaptureFailed) {
    preserveRunWorkDirForRecovery(runId);
    if (!recoveryPreservationLogged) {
      await writeLog(
        runId,
        "apply",
        `[terrence] Recovery copy failed; the run work directory was preserved at ${workDir} for manual recovery.`,
      );
    }
    return true;
  }
  try {
    if (runSandbox !== null) await removeSandboxWorkDir(runId);
    else await rm(workDir, { recursive: true, force: true });
  } catch (error: unknown) {
    logBestEffortFailure("Run workdir cleanup failed after failed apply", { runId }, error);
    scheduleRunWorkDirCleanup(runId);
  }
  return recoveryPreservationLogged;
}

async function finalizeApplyWorkDir(
  runId: string,
  workDir: string,
  applySuccess: boolean,
  applyStarted: boolean,
  applyCanceled: boolean,
  recoveryCaptureFailed: boolean,
  recoveryPreservationLogged: boolean,
): Promise<boolean> {
  if (applySuccess) {
    await cleanupSuccessfulApplyWorkDir(runId, workDir);
    return recoveryPreservationLogged;
  }
  return cleanupFailedApplyWorkDir(
    runId,
    workDir,
    applyStarted,
    applyCanceled,
    recoveryCaptureFailed,
    recoveryPreservationLogged,
  );
}

async function executeApplyImpl(runId: string): Promise<void> {
  const scope = await loadApplyExecutionScope(runId);
  if (scope === null) return;
  const { run, workspace, org } = scope;

  // A policy attached after a successful plan must not be bypassed by apply.
  const policyError = await workspacePolicyExecutionError(db, workspace, runId);
  if (policyError !== null) {
    await updateRunStatus(runId, "errored");
    await writeLog(runId, "apply", `[terrence ERROR] ${policyError}`);
    queueRunNotification(runId, "run:errored", "errored");
    void reportRunVcsStatus(runId, "errored");
    return;
  }

  // Re-check executor policy at apply entry too (admin may have tightened policy between plan and apply).
  if (!(await enforceApplyExecutorPolicy(workspace, org, run, runId))) return;

  await prepareHostedNativeRun(runId, workspace, org, run, "apply");

  if (!(await acquireApplyWorkspaceLock(workspace, run, runId))) {
    activeNativeRuns.delete(runId);
    return;
  }
  let workspaceRunLock = true;

  try {
    if (!(await enterApplyPhase(workspace, org, run, runId))) return;
    const workDir = runWorkDir(runId);

    let applySuccess = false;
    let applyStarted = false;
    let applyCanceled = false;
    // Issue #579: when a recovery capture fails after finding state, the
    // work directory is the only remaining source and must be preserved for
    // manual recovery instead of deleted by the failed-apply cleanup below.
    let recoveryCaptureFailed = false;
    let recoveryPreservationLogged = false;
    const progress = { captureFailed: false, started: false };

    try {
      const sequence = await runApplySequence(runId, run, workspace, org, workDir, progress);
      applySuccess = sequence.success;
      applyCanceled = sequence.canceled;
      applyStarted = sequence.started || progress.started;
      recoveryCaptureFailed = progress.captureFailed;
      recoveryPreservationLogged = sequence.canceled && recoveryCaptureFailed;
    } catch (error: unknown) {
      applyStarted = applyStarted || progress.started;
      recoveryCaptureFailed = recoveryCaptureFailed || progress.captureFailed;
      const cancellation = await handleCanceledApplyFailure(runId, storageDir, applyStarted, recoveryCaptureFailed);
      recoveryCaptureFailed = cancellation.captureFailed;
      if (cancellation.canceled) {
        applyCanceled = true;
        return;
      }
      await reportApplyFailure(runId, error);
    } finally {
      await finalizeApplyWorkDir(
        runId,
        workDir,
        applySuccess,
        applyStarted,
        applyCanceled,
        recoveryCaptureFailed,
        recoveryPreservationLogged,
      );
    }
  } finally {
    activeNativeRuns.delete(runId);
    if (workspaceRunLock) {
      workspaceRunLock = false;
      await releaseRunWorkspaceLock(workspace.id, runId).catch((error: unknown): void => {
        log.error("Failed to release run workspace lock", { runId, workspaceId: workspace.id, error });
      });
    }
  }
}

/**
 * Policy engine resolution failure: the binary is not installed, not on
 * PATH, and no override points at it. Distinct from evaluation errors so
 * callers can report "engine unavailable" instead of "policy failed".
 */
class PolicyEngineMissingError extends Error {
  public readonly engine: "opa" | "sentinel";
  constructor(engine: "opa" | "sentinel", message: string) {
    super(message);
    this.name = "PolicyEngineMissingError";
    this.engine = engine;
  }
}

/**
 * Resolve a policy engine binary without spawning (issue #596). Honors
 * OPA_BINARY_PATH / SENTINEL_BINARY_PATH overrides, otherwise PATH.
 * OPA falls back to the managed on-demand binary (lib/opa-bin.ts,
 * selected by OPA_VERSION) when no explicit override is set; Sentinel has
 * no public download and stays bring-your-own (proprietary). Neither engine
 * ships in the image. Exported for tests.
 *
 * An explicit override that resolves to nothing stays missing: explicit
 * configuration errors must surface, never trigger a surprise download.
 * Callers that must stay offline (test availability probes) opt out of the
 * managed tier via { managed: false }.
 *
 * PATH is scanned manually from process.env at call time (instead of
 * Bun.which) so runtime PATH mutations are honored: tests prepend a
 * fixture directory with a fake engine, and operators may extend PATH in
 * wrapper scripts after the server starts.
 *
 * Returned paths are absolute regular executable files (CodeRabbit P1-sweep
 * review): a relative override is resolved against the server working
 * directory because the engine is spawned with cwd set to the run workdir,
 * and a non-executable match is skipped so it reports unavailable instead
 * of failing at spawn.
 */
function* executableCandidates(command: string): Generator<string> {
  const pathEnv = process.env["PATH"] ?? "";
  for (const dir of pathEnv.split(":")) {
    if (dir === "") continue;
    yield resolve(dir, command);
  }
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    return info.isFile() && (info.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function resolvePolicyEngineCandidates(kind: "opa" | "sentinel"): {
  candidates: Iterable<string>;
  overridePath: string | null;
} {
  const override = kind === "opa" ? process.env["OPA_BINARY_PATH"] : process.env["SENTINEL_BINARY_PATH"];
  const overridePath = override !== undefined && override.trim() !== "" ? override.trim() : null;
  const candidates =
    overridePath !== null && overridePath.includes("/")
      ? [resolve(overridePath)]
      : executableCandidates(overridePath ?? kind);
  return { candidates, overridePath };
}

async function findExecutableCandidate(candidates: Iterable<string>): Promise<string | null> {
  for (const candidate of candidates) {
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

async function tryManagedOpaBinary(
  kind: "opa" | "sentinel",
  overridePath: string | null,
  options: { managed?: boolean } | undefined,
): Promise<{ attempted: boolean; binaryPath: string | null }> {
  if (kind === "opa" && overridePath === null && (options?.managed ?? true)) {
    const managed = await resolveManagedOpaBinary();
    return { attempted: true, binaryPath: managed?.binaryPath ?? null };
  }
  return { attempted: false, binaryPath: null };
}

function buildPolicyEngineMissingMessage(kind: "opa" | "sentinel", managedAttempted: boolean): string {
  const install =
    kind === "opa"
      ? "Install OPA (https://www.openpolicyagent.org/docs/latest/#running-opa) and ensure the `opa` binary is on PATH, or set OPA_BINARY_PATH to its location."
      : "Install Sentinel and ensure the `sentinel` binary is on PATH, or set SENTINEL_BINARY_PATH to its location.";
  const managedNote = managedAttempted
    ? " The automatic on-demand download (version selected by OPA_VERSION) was attempted and failed; check network access to github.com or pin a working OPA_VERSION."
    : "";
  return `${kind === "opa" ? "OPA" : "Sentinel"} policy engine is not available. ${install}${managedNote}`;
}

export async function probePolicyEngine(
  kind: "opa" | "sentinel",
  options?: { managed?: boolean },
): Promise<{ path: string } | { missing: string }> {
  const { candidates, overridePath } = resolvePolicyEngineCandidates(kind);
  const found = await findExecutableCandidate(candidates);
  if (found !== null) return { path: found };
  const managed = await tryManagedOpaBinary(kind, overridePath, options);
  if (managed.binaryPath !== null) return { path: managed.binaryPath };
  return { missing: buildPolicyEngineMissingMessage(kind, managed.attempted) };
}

async function requirePolicyEngine(kind: "opa" | "sentinel"): Promise<string> {
  const probed = await probePolicyEngine(kind);
  if ("missing" in probed) throw new PolicyEngineMissingError(kind, probed.missing);
  return probed.path;
}

/**
 * Evaluate policies attached to a workspace after a plan completes.
 * Returns an object indicating whether the run should proceed to apply.
 * Exported for tests; the worker is the only production caller.
 */
export type SentinelParamInput = Readonly<{
  key: string;
  hcl: boolean;
  sensitive: boolean;
  plaintext: string;
}>;

/**
 * Scrub sensitive parameter plaintexts from a persisted policy-engine output
 * blob (CodeRabbit P1-sweep review, CWE-312): Sentinel auto-generates an
 * execution trace on failure and future engine versions may echo evaluated
 * values, so the stored check result must not retain secret-bearing strings.
 * Substring matching is deliberate: an echoed secret embedded in a larger
 * message is still a leak. The tradeoff is cosmetic mangling of diagnostic
 * text on secret-bearing sets, which is acceptable for a stored audit blob.
 * Exported for tests.
 */
export function redactSecrets(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    let scrubbed = value;
    for (const secret of secrets) {
      if (secret !== "") scrubbed = scrubbed.split(secret).join("[redacted]");
    }
    return scrubbed;
  }
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, secrets));
  if (value !== null && typeof value === "object") {
    const scrubbed: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) scrubbed[key] = redactSecrets(entry, secrets);
    return scrubbed;
  }
  return value;
}

/**
 * Split Sentinel parameters across delivery channels (CodeRabbit P1-sweep
 * review, CWE-200): sensitive values ride the 0600 config file's `param`
 * section, never process arguments (visible in /proc, logs, and audit for
 * the process lifetime). Non-sensitive values keep the `-param` argv form.
 * Exported for tests.
 *
 * Config-file values are native: plain strings pass through, while hcl
 * values attempt a JSON parse (numbers, booleans, quoted strings, JSON
 * objects) and fall back to the raw string for non-JSON HCL.
 */
export function splitSentinelParams(parameters: readonly SentinelParamInput[]): {
  configParams: Record<string, { value: unknown }>;
  argvParams: string[];
} {
  const configParams: Record<string, { value: unknown }> = {};
  const argvParams: string[] = [];
  for (const parameter of parameters) {
    if (parameter.sensitive) {
      let value: unknown = parameter.plaintext;
      if (parameter.hcl) {
        try {
          value = JSON.parse(parameter.plaintext) as unknown;
        } catch {
          value = parameter.plaintext;
        }
      }
      configParams[parameter.key] = { value };
    } else {
      argvParams.push(
        "-param",
        `${parameter.key}=${parameter.hcl ? parameter.plaintext : JSON.stringify(parameter.plaintext)}`,
      );
    }
  }
  return { configParams, argvParams };
}

type PlanPolicySets = {
  allPolicies: (typeof policies.$inferSelect)[];
  policySetsById: ReadonlyMap<string, Readonly<{ kind: string; overridable: boolean }>>;
  parametersBySet: ReadonlyMap<string, (typeof policySetParameters.$inferSelect)[]>;
  allSetIds: string[];
  unsupportedSets: Readonly<{ id: string; kind: string }>[];
};

function resolvePlanPolicySets(snapshot: WorkspacePolicySnapshot, nativeComplete = false): PlanPolicySets | null {
  const allPolicies = snapshot.policies;
  const effectivePolicySets = snapshot.sets;
  const setParameters = snapshot.parameters;
  const allSetIds = effectivePolicySets.map((set) => set.id);
  const unsupportedSets = effectivePolicySets.filter(
    (policySet): boolean =>
      !["opa", "sentinel"].includes(policySet.kind) && !(nativeComplete && policySet.kind === "tfpolicy"),
  );
  if (allPolicies.length === 0 && unsupportedSets.length === 0) return null;
  const policySetsById = new Map(
    effectivePolicySets.map((policySet): readonly [string, Readonly<{ kind: string; overridable: boolean }>] => [
      policySet.id,
      { kind: policySet.kind, overridable: policySet.overridable === true },
    ]),
  );
  const parametersBySet = new Map<string, (typeof policySetParameters.$inferSelect)[]>();
  for (const parameter of setParameters) {
    const current = parametersBySet.get(parameter.policySetId) ?? [];
    current.push(parameter);
    parametersBySet.set(parameter.policySetId, current);
  }
  return { allPolicies, policySetsById, parametersBySet, allSetIds, unsupportedSets };
}

async function failClosedPolicyChecks(
  runId: string,
  allPolicies: (typeof policies.$inferSelect)[],
  evaluationId: string,
): Promise<{ proceed: boolean; hardFailed: boolean; softFailed: boolean }> {
  // Fail closed (kanban t_282cf10b): policy evaluation must run against the
  // CURRENT plan. Falling back to the latest state version would silently
  // approve changes the policy never inspected. Without plan JSON every
  // policy check errors and the run is blocked from applying.
  await writeLog(
    runId,
    "plan",
    "[terrence ERROR] Plan JSON is unavailable; refusing to evaluate policies against stored state.",
  );
  const checkBatch: (typeof policyChecks.$inferInsert)[] = [];

  for (const policy of allPolicies) {
    checkBatch.push({
      id: newResourceId("pchk"),
      runId,
      policyId: policy.id,
      policySetId: policy.policySetId,
      status: "errored",
      result: { error: "Plan JSON is unavailable; policy evaluation failed closed", policyEvaluationId: evaluationId },
      createdAt: Date.now(),
    });
  }
  if (checkBatch.length > 0) await db.insert(policyChecks).values(checkBatch);
  return { proceed: false, hardFailed: true, softFailed: false };
}

function interpretOpaResult(checkResult: Record<string, unknown>): string {
  const errors = checkResult["errors"];
  if (errors !== undefined && (!Array.isArray(errors) || errors.length > 0)) {
    throw new Error("OPA returned evaluation errors");
  }
  const results = checkResult["result"];
  if (!Array.isArray(results) || results.length !== 1) {
    throw new Error("OPA query must return exactly one defined decision");
  }
  const expressions = asObject(results[0])?.["expressions"];
  if (!Array.isArray(expressions) || expressions.length !== 1) {
    throw new Error("OPA query must return exactly one expression");
  }
  const value: unknown = asObject(expressions[0])?.["value"];
  // TFE queries return a deny array. Preserve the original explicit
  // violations envelope, but never treat an unknown shape as a pass.
  const violations: unknown = Array.isArray(value) ? value : asObject(value)?.["violations"];
  if (!Array.isArray(violations)) throw new Error("OPA policy decision must be an array of violations");
  return violations.length > 0 ? "failed" : "passed";
}

async function evaluateOpaPolicy(
  runId: string,
  policy: typeof policies.$inferSelect,
  policySource: string,
  planJsonPayload: string,
  policyTimeoutMs: number,
): Promise<{ status: string; result: Record<string, unknown> }> {
  const policySandbox = policyEvaluationSandbox();
  // Unpredictable per-invocation directory: a guessable tmp path under
  // /tmp invites symlink attacks and cross-run tampering.
  const workDir = join(tmpdir(), "terrence", "opa", `${runId}-${crypto.randomUUID()}`);
  let checkStatus = "unreachable";
  let checkResult: Record<string, unknown> = {};
  try {
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    await mkdir(join(workDir, "tmp"), { recursive: true, mode: 0o700 });
    const policyPath = join(workDir, "policy.rego");
    const dataPath = join(workDir, "input.json");
    await writeFile(policyPath, policySource, { mode: 0o600 });
    await writeFile(dataPath, planJsonPayload, { mode: 0o600 });
    const opaQuery =
      typeof policy.source === "string" && typeof policy.query === "string" && policy.query !== ""
        ? policy.query
        : "data";
    // Never silently replace an invalid query with a broader decision.
    if (!/^[a-zA-Z0-9_.]+$/.test(opaQuery)) throw new Error("Invalid OPA query");
    const opaProc = spawnRunProcess(
      runId,
      [await requirePolicyEngine("opa"), "eval", "--data", policyPath, "--input", dataPath, opaQuery],
      {
        cwd: workDir,
        env: { PATH: process.env["PATH"] ?? "" },
        stdout: "pipe",
        stderr: "pipe",
      },
      policySandbox,
    );
    const opaOutput = captureProcessOutput(opaProc.stdout, opaProc.stderr, workDir, "opa");
    const [opaExit, capturedOutput] = await waitForTrackedProcess(runId, "policy", opaProc, opaOutput, policyTimeoutMs);
    if (opaExit === 0) {
      checkResult = parseJsonObject(await readCapturedJson(capturedOutput, "OPA output"));
      checkStatus = interpretOpaResult(checkResult);
    } else {
      checkStatus = "errored";
      checkResult = { error: "OPA evaluation failed" };
    }
  } finally {
    try {
      await rm(workDir, { recursive: true, force: true });
    } catch (error: unknown) {
      logBestEffortFailure("OPA policy workdir cleanup failed", { runId, policyId: policy.id }, error);
    }
  }
  return { status: checkStatus, result: checkResult };
}

async function resolveSentinelParamInputs(
  policy: typeof policies.$inferSelect,
  parametersBySet: PlanPolicySets["parametersBySet"],
): Promise<SentinelParamInput[]> {
  const paramInputs: SentinelParamInput[] = [];
  for (const parameter of policy.policySetId !== null ? (parametersBySet.get(policy.policySetId) ?? []) : []) {
    // Sensitive parameters are stored encrypted (issue #577):
    // resolve the plaintext for the engine invocation.
    paramInputs.push({
      key: parameter.key,
      hcl: parameter.hcl === true,
      sensitive: parameter.sensitive === true,
      plaintext: await variableValueForRead(parameter),
    });
  }
  return paramInputs;
}

function parseSentinelResult(
  sentinelStdout: string,
  sentinelStderr: string,
  paramInputs: readonly SentinelParamInput[],
): Record<string, unknown> {
  let sentinel: Record<string, unknown>;
  try {
    const parsed = JSON.parse(sentinelStdout) as unknown;
    sentinel =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : { output: sentinelStdout };
  } catch {
    sentinel = { output: sentinelStdout };
  }
  if (sentinelStderr !== "") sentinel["stderr"] = sentinelStderr;
  // Scrub sensitive parameter plaintexts before persisting (CodeRabbit
  // P1-sweep review, CWE-312): failure traces may echo evaluated values.
  const sensitivePlaintexts = paramInputs
    .filter((param) => param.sensitive && param.plaintext !== "")
    .map((param) => param.plaintext);
  if (sensitivePlaintexts.length > 0) {
    sentinel = redactSecrets(sentinel, sensitivePlaintexts) as Record<string, unknown>;
  }
  return sentinel;
}

function enforcementFailedCounts(
  passed: boolean,
  enforcementLevel: string,
): Readonly<{ hard: number; soft: number; advisory: number }> {
  return {
    hard: !passed && enforcementLevel === "hard-mandatory" ? 1 : 0,
    soft: !passed && enforcementLevel === "soft-mandatory" ? 1 : 0,
    advisory: !passed && enforcementLevel === "advisory" ? 1 : 0,
  };
}

function sentinelResultHasError(result: Record<string, unknown>): boolean {
  const trace = asObject(result["trace"]);
  return (
    (result["error"] !== undefined && result["error"] !== null) ||
    (trace?.["error"] !== undefined && trace["error"] !== null) ||
    result["skipped"] === true ||
    result["skip"] === true
  );
}

function sentinelDecisionError(sentinel: Record<string, unknown>, passed: boolean): string | null {
  if (sentinelResultHasError(sentinel)) return "Sentinel returned an evaluation error or skipped policy";
  if (sentinel["result"] !== passed) return "Sentinel returned an invalid or inconsistent decision";
  const entries = sentinel["policies"];
  if (entries === undefined) return null; // Accept single-policy JSON as well as set envelopes.
  if (!Array.isArray(entries) || entries.length !== 1) return "Sentinel did not evaluate exactly one policy";
  const entry = asObject(entries[0]);
  if (entry === undefined || entry["result"] !== passed) return "Sentinel returned an invalid policy decision";
  return sentinelResultHasError(entry) ? "Sentinel returned a policy evaluation error or skipped policy" : null;
}

function sentinelCheckOutcome(
  sentinelExit: number,
  enforcementLevel: string,
  duration: unknown,
  sentinel: Record<string, unknown>,
): { status: string; result: Record<string, unknown> } {
  // Exit 2 is an undefined decision, not a policy denial. Runtime failures
  // must never become advisory successes or overridable policy failures.
  const error =
    sentinelExit === 0 || sentinelExit === 1
      ? sentinelDecisionError(sentinel, sentinelExit === 0)
      : `Sentinel evaluation exited with code ${String(sentinelExit)}`;
  if (error !== null) return { status: "errored", result: { error, sentinel } };
  const passed = sentinelExit === 0;
  const failedCounts = enforcementFailedCounts(passed, enforcementLevel);
  return {
    status: passed ? "passed" : "failed",
    result: {
      result: passed,
      passed: passed ? 1 : 0,
      "total-failed": passed ? 0 : 1,
      "hard-failed": failedCounts.hard,
      "soft-failed": failedCounts.soft,
      "advisory-failed": failedCounts.advisory,
      "duration-ms": typeof duration === "number" ? duration : 0,
      sentinel,
    },
  };
}

async function evaluateSentinelPolicy(
  runId: string,
  policy: typeof policies.$inferSelect,
  policySource: string,
  parametersBySet: PlanPolicySets["parametersBySet"],
  generatedPlanJson: JsonObject | undefined,
  policyTimeoutMs: number,
): Promise<{ status: string; result: Record<string, unknown> }> {
  const workDir = join(tmpdir(), "terrence", "sentinel", `${runId}-${crypto.randomUUID()}`, policy.id);
  try {
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    await mkdir(join(workDir, "tmp"), { recursive: true, mode: 0o700 });
    const policyPath = join(workDir, "policy.sentinel");
    const configPath = join(workDir, "sentinel.json");
    await writeFile(policyPath, policySource, { mode: 0o600 });
    // Keep the potentially large plan out of argv (/proc and ARG_MAX). A
    // JSON config preserves the plan as data without HCL interpolation.
    // Sensitive parameters ride the same 0600 config file (CWE-200):
    // decrypted values must never appear in process arguments.
    const paramInputs = await resolveSentinelParamInputs(policy, parametersBySet);
    const { configParams, argvParams } = splitSentinelParams(paramInputs);
    await writeFile(
      configPath,
      JSON.stringify({
        global: { tfplan: { value: generatedPlanJson ?? {} } },
        ...(Object.keys(configParams).length > 0 ? { param: configParams } : {}),
      }),
      { mode: 0o600 },
    );
    const args = [
      await requirePolicyEngine("sentinel"),
      "apply",
      "-json",
      "-timeout=30s",
      `-config=${configPath}`,
      ...argvParams,
    ];
    args.push(policyPath);

    const policySandbox = policyEvaluationSandbox();
    const sentinelProc = spawnRunProcess(
      runId,
      args,
      {
        cwd: workDir,
        env: { PATH: process.env["PATH"] ?? "" },
        stdout: "pipe",
        stderr: "pipe",
      },
      policySandbox,
    );
    const sentinelOutput = captureProcessOutput(sentinelProc.stdout, sentinelProc.stderr, workDir, "sentinel");
    const [sentinelExit, capturedOutput] = await waitForTrackedProcess(
      runId,
      "policy",
      sentinelProc,
      sentinelOutput,
      policyTimeoutMs,
    );
    const sentinelStdout = await readCapturedJson(capturedOutput, "Sentinel output");
    const sentinelStderr = capturedOutput.stderr.truncated
      ? `${capturedOutput.stderr.preview}\n[terrence] Sentinel stderr truncated.`
      : capturedOutput.stderr.preview;
    const sentinel = parseSentinelResult(sentinelStdout, sentinelStderr, paramInputs);
    return sentinelCheckOutcome(sentinelExit, policy.enforcementLevel, sentinel["duration"], sentinel);
  } finally {
    try {
      await rm(workDir, { recursive: true, force: true });
    } catch (error: unknown) {
      logBestEffortFailure("Sentinel policy workdir cleanup failed", { runId, policyId: policy.id }, error);
    }
  }
}

function opaEvaluationArgs(
  isOpa: boolean | undefined,
  policySource: unknown,
  planJsonPayload: string | null,
): { policySource: string; planJsonPayload: string } | null {
  if (
    isOpa !== true ||
    typeof policySource !== "string" ||
    policySource === "" ||
    planJsonPayload === null ||
    planJsonPayload === ""
  )
    return null;
  return { policySource, planJsonPayload };
}

function sentinelEvaluationSource(isSentinel: boolean | undefined, policySource: unknown): string | null {
  if (isSentinel !== true || typeof policySource !== "string" || policySource === "") return null;
  return policySource;
}

function unsupportedPolicyKindResult(kind: string | undefined): { status: string; result: Record<string, unknown> } {
  if (kind !== "opa" && kind !== "sentinel") {
    return { status: "unreachable", result: { error: `Policy kind '${kind ?? "unknown"}' is not supported` } };
  }
  return { status: "errored", result: { error: "Missing policy query or plan data for evaluation" } };
}

async function evaluatePlanPolicy(
  runId: string,
  policy: typeof policies.$inferSelect,
  policySetsById: PlanPolicySets["policySetsById"],
  parametersBySet: PlanPolicySets["parametersBySet"],
  planJsonPayload: string | null,
  generatedPlanJson: JsonObject | undefined,
  policyTimeoutMs: number,
): Promise<{ status: string; result: Record<string, unknown> }> {
  const policySet = policy.policySetId !== null ? policySetsById.get(policy.policySetId) : undefined;
  const policySource = typeof policy.source === "string" && policy.source !== "" ? policy.source : policy.query;
  const opaArgs = opaEvaluationArgs(policySet?.kind === "opa", policySource, planJsonPayload);
  if (opaArgs !== null) {
    return evaluateOpaPolicy(runId, policy, opaArgs.policySource, opaArgs.planJsonPayload, policyTimeoutMs);
  }
  const sentinelSource = sentinelEvaluationSource(policySet?.kind === "sentinel", policySource);
  if (sentinelSource !== null) {
    return evaluateSentinelPolicy(runId, policy, sentinelSource, parametersBySet, generatedPlanJson, policyTimeoutMs);
  }
  return unsupportedPolicyKindResult(policySet?.kind);
}

async function recordPolicyCheckOutcome(
  runId: string,
  policy: typeof policies.$inferSelect,
  checkId: string,
  checkStatus: string,
  checkResult: Record<string, unknown>,
  checkBatch: (typeof policyChecks.$inferInsert)[],
  policySet: Readonly<{ kind: string; overridable: boolean }> | undefined,
): Promise<{ hardFailed: boolean; softFailed: boolean }> {
  const denied = checkStatus === "failed";
  const advisory = policy.enforcementLevel === "advisory";
  const softFailed = denied && policyFailureIsOverridable(policy, policySet);
  const hardFailed = checkStatus !== "passed" && !(denied && (advisory || softFailed));
  checkBatch.push({
    id: checkId,
    runId,
    policyId: policy.id,
    policySetId: policy.policySetId,
    status: softFailed ? "soft_failed" : checkStatus,
    result: checkResult,
    createdAt: Date.now(),
  });
  await writeLog(
    runId,
    "plan",
    `[terrence] Policy "${policy.name}" ${checkStatus}${hardFailed ? " (blocking)" : softFailed ? " (override required)" : denied ? " (advisory, not blocking)" : ""}.`,
  );
  return { hardFailed, softFailed };
}

async function recordPolicyCheckError(
  runId: string,
  policy: typeof policies.$inferSelect,
  checkId: string,
  err: unknown,
  checkBatch: (typeof policyChecks.$inferInsert)[],
): Promise<{ hardFailed: boolean; softFailed: boolean }> {
  const error = err instanceof Error ? err.message : String(err);
  const status = err instanceof PolicyEngineMissingError ? "unreachable" : "errored";
  checkBatch.push({
    id: checkId,
    runId,
    policyId: policy.id,
    policySetId: policy.policySetId,
    status,
    result: { error },
    createdAt: Date.now(),
  });
  await writeLog(runId, "plan", `[terrence] Policy "${policy.name}" ${status}: ${error}`);
  return { hardFailed: true, softFailed: false };
}

async function loadPolicyEvaluationPlan(
  runId: string,
  executionDir: string | undefined,
  planBinaryPath: string | undefined,
  preloadedPlanJson: JsonObject | undefined,
  planTimeoutMs: number,
): Promise<{ planJsonPayload: string | null; generatedPlanJson: JsonObject | undefined }> {
  const generatedPlanCapture =
    preloadedPlanJson !== undefined || executionDir === undefined || executionDir === ""
      ? undefined
      : await readPlanJson(runId, executionDir, planBinaryPath, planTimeoutMs, executionDir);
  const generatedPlanJson = preloadedPlanJson ?? generatedPlanCapture?.planJson;
  if (generatedPlanCapture !== undefined) await rm(generatedPlanCapture.rawPath, { force: true });
  const planJsonPayload = generatedPlanJson === undefined ? null : JSON.stringify(generatedPlanJson);
  return { planJsonPayload, generatedPlanJson };
}

async function evaluateSinglePolicy(
  runId: string,
  policy: Parameters<typeof evaluatePlanPolicy>[1],
  policySetsById: Parameters<typeof evaluatePlanPolicy>[2],
  parametersBySet: Parameters<typeof evaluatePlanPolicy>[3],
  planJsonPayload: string,
  generatedPlanJson: JsonObject | undefined,
  policyTimeoutMs: number,
  checkBatch: (typeof policyChecks.$inferInsert)[],
): Promise<{ hardFailed: boolean; softFailed: boolean }> {
  const checkId = newResourceId("pchk");
  let checkStatus = "unreachable";
  let checkResult: Record<string, unknown> = {};

  try {
    ({ status: checkStatus, result: checkResult } = await evaluatePlanPolicy(
      runId,
      policy,
      policySetsById,
      parametersBySet,
      planJsonPayload,
      generatedPlanJson,
      policyTimeoutMs,
    ));
    return await recordPolicyCheckOutcome(
      runId,
      policy,
      checkId,
      checkStatus,
      checkResult,
      checkBatch,
      policySetsById.get(policy.policySetId ?? ""),
    );
  } catch (err: unknown) {
    return await recordPolicyCheckError(runId, policy, checkId, err, checkBatch);
  }
}

async function persistPolicyCheckBatch(checkBatch: (typeof policyChecks.$inferInsert)[]): Promise<void> {
  if (checkBatch.length > 0) await db.insert(policyChecks).values(checkBatch);
}

async function runPolicyEvaluation(
  runId: string,
  workspace: Readonly<{ id: string; orgId: string }>,
): Promise<WorkspacePolicyEvaluation> {
  const native = activeNativeRuns.get(runId);
  // The policy engine adapters build mutable parameter buckets from this copy.
  return native === undefined
    ? captureWorkspacePolicyEvaluation(db, workspace, runId)
    : (structuredClone(native.evaluation) as WorkspacePolicyEvaluation);
}

export async function runPolicyChecks(
  runId: string,
  workspaceId: string,
  orgId: string,
  executionDir?: string,
  planBinaryPath?: string,
  preloadedPlanJson?: JsonObject,
): Promise<{ proceed: boolean; hardFailed: boolean; softFailed: boolean }> {
  const workspace = { id: workspaceId, orgId };
  const evaluation = await runPolicyEvaluation(runId, workspace);
  const native = await nativePolicyVerdict(db, runId, evaluation);
  const complete = async (): Promise<boolean> =>
    completeWorkspacePolicyEvaluation(db, workspace, {
      id: evaluation.id,
      fingerprint: evaluation.snapshot.fingerprint,
    });
  const resolved = resolvePlanPolicySets(evaluation.snapshot, native.valid);
  if (resolved === null) {
    const unchanged = await complete();
    return {
      proceed: unchanged && !native.hardFailed && !native.softFailed,
      hardFailed: !unchanged || native.hardFailed,
      softFailed: native.softFailed,
    };
  }
  const { allPolicies, policySetsById, parametersBySet, allSetIds } = resolved;
  // A version-managed policy set may have no individual Policy rows. Never
  // interpret an unimplemented engine as an empty, successfully checked set.
  if (resolved.unsupportedSets.length > 0) {
    for (const policySet of resolved.unsupportedSets) {
      const error = `Policy set kind '${policySet.kind}' execution is not supported; refusing to apply`;
      await db.insert(policyChecks).values({
        id: newResourceId("pchk"),
        runId,
        policySetId: policySet.id,
        status: "unreachable",
        result: { error, policyEvaluationId: evaluation.id },
        createdAt: Date.now(),
      });
      await writeLog(runId, "plan", `[terrence ERROR] ${error}`);
    }
    await complete();
    return { proceed: false, hardFailed: true, softFailed: false };
  }

  const planTimeoutMs = await executionTimeoutMs("plan");
  const policyTimeoutMs = Math.min(planTimeoutMs, POLICY_EVALUATION_TIMEOUT_MS);
  const { planJsonPayload, generatedPlanJson } = await loadPolicyEvaluationPlan(
    runId,
    executionDir,
    planBinaryPath,
    preloadedPlanJson,
    planTimeoutMs,
  );

  let hardFailed = native.hardFailed;
  let softFailed = native.softFailed;
  const checkBatch: (typeof policyChecks.$inferInsert)[] = [];

  if (planJsonPayload === null || planJsonPayload === "") {
    const result = await failClosedPolicyChecks(runId, allPolicies, evaluation.id);
    await complete();
    return result;
  }

  await writeLog(
    runId,
    "plan",
    `[terrence] Evaluating ${allPolicies.length} policies across ${allSetIds.length} policy sets...`,
  );

  for (const policy of allPolicies) {
    const outcome = await evaluateSinglePolicy(
      runId,
      policy,
      policySetsById,
      parametersBySet,
      planJsonPayload,
      generatedPlanJson,
      policyTimeoutMs,
      checkBatch,
    );
    hardFailed = hardFailed || outcome.hardFailed;
    softFailed = softFailed || outcome.softFailed;
  }

  await persistPolicyCheckBatch(
    checkBatch.map((check) => ({ ...check, result: { ...check.result, policyEvaluationId: evaluation.id } })),
  );
  if (!(await complete())) hardFailed = true;

  // Both hard and soft failures block apply
  const proceed = !hardFailed && !softFailed;
  return { proceed, hardFailed, softFailed };
}

type CapturedProcess = Readonly<{ exitCode: number; output: string; capturedOutput: CapturedProcessOutput }>;

async function captureProcess(
  assessmentResultId: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
  timeoutMs: number,
  outputDirectory: string,
): Promise<CapturedProcess> {
  const runId = `assessment-${assessmentResultId}`;
  assertAssessmentCoordinatorOwnership();
  const child = spawnRunProcess(runId, args, { cwd, env, stdout: "pipe", stderr: "pipe" }, runSandbox, false);
  const outputPromise = captureProcessOutput(child.stdout, child.stderr, outputDirectory, "assessment");
  const [exitCode, capturedOutput] = await waitForTrackedProcess(runId, "assessment", child, outputPromise, timeoutMs, {
    kind: "assessment",
    id: assessmentResultId,
  });
  return { exitCode, output: processOutputPreview(capturedOutput), capturedOutput };
}

function assessmentIntervalMs(): number {
  return integerSetting("HEALTH_ASSESSMENT_INTERVAL_MS");
}

function autoDestroyDurationMs(value: string | null): number | undefined {
  const match = /^([1-9]\d{0,3})([dh])$/.exec(value ?? "");
  if (match === null) return undefined;
  const amount = Number(match[1]);
  return amount * (match[2] === "d" ? 86_400_000 : 3_600_000);
}

const AUTO_DESTROY_SCAN_PAGE_SIZE = 200;

type AutoDestroyDescendingCursor = Readonly<{ createdAt: number; id: string }>;
type AutoDestroyRunCursor = Readonly<{ workspaceId: string; createdAt: number; id: string }>;
type AutoDestroyStateRow = Pick<typeof stateVersions.$inferSelect, "id" | "workspaceId" | "createdAt">;
type AutoDestroyConfigurationRow = Pick<typeof configurationVersions.$inferSelect, "id" | "workspaceId" | "createdAt">;
type AutoDestroyRunRow = Pick<
  typeof runs.$inferSelect,
  "id" | "workspaceId" | "status" | "isDestroy" | "message" | "createdAt"
>;

type AutoDestroyRunFacts = Readonly<{
  activeWorkspaceIds: ReadonlySet<string>;
  lastAttemptAt: ReadonlyMap<string, number>;
}>;

async function latestAutoDestroyStateAt(workspaceIds: readonly string[]): Promise<Map<string, number>> {
  const latest = new Map<string, number>();
  const unresolved = new Set(workspaceIds);
  let cursor: AutoDestroyDescendingCursor | null = null;
  while (unresolved.size > 0) {
    const page: AutoDestroyStateRow[] = await db.query.stateVersions.findMany({
      where: and(
        inArray(stateVersions.workspaceId, [...unresolved]),
        eq(stateVersions.status, "finalized"),
        eq(stateVersions.intermediate, false),
        cursor === null
          ? undefined
          : or(
              lt(stateVersions.createdAt, cursor.createdAt),
              and(eq(stateVersions.createdAt, cursor.createdAt), lt(stateVersions.id, cursor.id)),
            ),
      ),
      columns: { id: true, workspaceId: true, createdAt: true },
      orderBy: [desc(stateVersions.createdAt), desc(stateVersions.id)],
      limit: AUTO_DESTROY_SCAN_PAGE_SIZE,
    });
    if (page.length === 0) break;
    for (const state of page) {
      if (!latest.has(state.workspaceId)) {
        latest.set(state.workspaceId, state.createdAt);
        unresolved.delete(state.workspaceId);
      }
    }
    const last = page[page.length - 1];
    if (last === undefined) break;
    cursor = { createdAt: last.createdAt, id: last.id };
    if (page.length < AUTO_DESTROY_SCAN_PAGE_SIZE) break;
  }
  return latest;
}

async function latestAutoDestroyConfigurationIds(workspaceIds: readonly string[]): Promise<Map<string, string>> {
  const latest = new Map<string, string>();
  const unresolved = new Set(workspaceIds);
  let cursor: AutoDestroyDescendingCursor | null = null;
  while (unresolved.size > 0) {
    const page: AutoDestroyConfigurationRow[] = await db.query.configurationVersions.findMany({
      where: and(
        inArray(configurationVersions.workspaceId, [...unresolved]),
        cursor === null
          ? undefined
          : or(
              lt(configurationVersions.createdAt, cursor.createdAt),
              and(eq(configurationVersions.createdAt, cursor.createdAt), lt(configurationVersions.id, cursor.id)),
            ),
      ),
      columns: { id: true, workspaceId: true, createdAt: true },
      orderBy: [desc(configurationVersions.createdAt), desc(configurationVersions.id)],
      limit: AUTO_DESTROY_SCAN_PAGE_SIZE,
    });
    if (page.length === 0) break;
    for (const configuration of page) {
      if (!latest.has(configuration.workspaceId)) {
        latest.set(configuration.workspaceId, configuration.id);
        unresolved.delete(configuration.workspaceId);
      }
    }
    const last = page[page.length - 1];
    if (last === undefined) break;
    cursor = { createdAt: last.createdAt, id: last.id };
    if (page.length < AUTO_DESTROY_SCAN_PAGE_SIZE) break;
  }
  return latest;
}

async function autoDestroyRunFacts(workspaceIds: readonly string[]): Promise<AutoDestroyRunFacts> {
  const activeWorkspaceIds = new Set<string>();
  const lastAttemptAt = new Map<string, number>();
  const unresolved = new Set(workspaceIds);
  let cursor: AutoDestroyRunCursor | null = null;
  while (unresolved.size > 0) {
    const page: AutoDestroyRunRow[] = await db.query.runs.findMany({
      where: and(
        inArray(runs.workspaceId, [...unresolved]),
        or(
          notInArray(runs.status, FINAL_RUN_STATUSES),
          and(eq(runs.isDestroy, true), like(runs.message, "[auto-destroy]%")),
        ),
        cursor === null
          ? undefined
          : or(
              gt(runs.workspaceId, cursor.workspaceId),
              and(
                eq(runs.workspaceId, cursor.workspaceId),
                or(
                  lt(runs.createdAt, cursor.createdAt),
                  and(eq(runs.createdAt, cursor.createdAt), lt(runs.id, cursor.id)),
                ),
              ),
            ),
      ),
      columns: { id: true, workspaceId: true, status: true, isDestroy: true, message: true, createdAt: true },
      orderBy: [asc(runs.workspaceId), desc(runs.createdAt), desc(runs.id)],
      limit: AUTO_DESTROY_SCAN_PAGE_SIZE,
    });
    if (page.length === 0) break;
    for (const run of page) {
      if (!FINAL_RUN_STATUSES.includes(run.status)) {
        activeWorkspaceIds.add(run.workspaceId);
        unresolved.delete(run.workspaceId);
      } else if (run.isDestroy === true && run.message?.startsWith("[auto-destroy]") === true) {
        if (!lastAttemptAt.has(run.workspaceId)) lastAttemptAt.set(run.workspaceId, run.createdAt);
        // Keep scanning this workspace: an older non-final run may appear on
        // a later page and must suppress a duplicate destroy run.
      }
    }
    const last = page[page.length - 1];
    if (last === undefined) break;
    cursor = { workspaceId: last.workspaceId, createdAt: last.createdAt, id: last.id };
    if (page.length < AUTO_DESTROY_SCAN_PAGE_SIZE) break;
  }
  return { activeWorkspaceIds, lastAttemptAt };
}

async function fetchAutoDestroyWorkspacePage(
  workspaceCursor: AutoDestroyDescendingCursor | null,
): Promise<(typeof workspaces.$inferSelect)[]> {
  return await db.query.workspaces.findMany({
    where:
      workspaceCursor === null
        ? undefined
        : or(
            gt(workspaces.createdAt, workspaceCursor.createdAt),
            and(eq(workspaces.createdAt, workspaceCursor.createdAt), gt(workspaces.id, workspaceCursor.id)),
          ),
    orderBy: [asc(workspaces.createdAt), asc(workspaces.id)],
    limit: AUTO_DESTROY_SCAN_PAGE_SIZE,
  });
}

async function createAutoDestroyRun(
  workspace: typeof workspaces.$inferSelect,
  configurationVersionId: string | null,
  scheduled: boolean,
  now: number,
): Promise<string> {
  const runId = newRunId();
  await db.transaction(async (tx): Promise<void> => {
    await tx.insert(runs).values({
      id: runId,
      workspaceId: workspace.id,
      configurationVersionId,
      status: "pending",
      message: scheduled
        ? "[auto-destroy] Scheduled workspace destruction"
        : "[auto-destroy] Inactivity workspace destruction",
      isDestroy: true,
      autoApply: true,
      statusTimestamps: { "pending-at": new Date(now).toISOString() },
      inputSchemaVersion: 1,
      statusMetadataSchemaVersion: 1,
      createdAt: now,
    });
    if (scheduled) {
      await tx.update(workspaces).set({ autoDestroyAt: null }).where(eq(workspaces.id, workspace.id));
    }
  });
  return runId;
}

async function processAutoDestroyWorkspace(
  workspace: typeof workspaces.$inferSelect,
  latestStateAt: ReadonlyMap<string, number>,
  latestConfigurationId: ReadonlyMap<string, string>,
  runFacts: AutoDestroyRunFacts,
  now: number,
): Promise<string | null> {
  if (workspace.locked === true || runFacts.activeWorkspaceIds.has(workspace.id)) return null;
  const scheduledAt = workspace.autoDestroyAt === null ? Number.NaN : Date.parse(workspace.autoDestroyAt);
  const scheduled = Number.isFinite(scheduledAt) && scheduledAt <= now;
  const duration = autoDestroyDurationMs(workspace.autoDestroyActivityDuration);
  const activityAt = Math.max(
    workspace.createdAt,
    latestStateAt.get(workspace.id) ?? 0,
    runFacts.lastAttemptAt.get(workspace.id) ?? 0,
  );
  const inactive = duration !== undefined && activityAt + duration <= now;
  if (!scheduled && !inactive) return null;
  return await createAutoDestroyRun(workspace, latestConfigurationId.get(workspace.id) ?? null, scheduled, now);
}

async function processAutoDestroyWorkspacePage(
  workspacePage: (typeof workspaces.$inferSelect)[],
  now: number,
): Promise<string[]> {
  const workspaceIds = workspacePage.map((workspace): string => workspace.id);
  const [latestStateAt, latestConfigurationId, runFacts] = await Promise.all([
    latestAutoDestroyStateAt(workspaceIds),
    latestAutoDestroyConfigurationIds(workspaceIds),
    autoDestroyRunFacts(workspaceIds),
  ]);

  const created: string[] = [];
  for (const workspace of workspacePage) {
    const runId = await processAutoDestroyWorkspace(workspace, latestStateAt, latestConfigurationId, runFacts, now);
    if (runId !== null) created.push(runId);
  }
  return created;
}

export async function enqueueDueAutoDestroyRuns(now = Date.now()): Promise<string[]> {
  if (isMaintenanceActive()) return [];
  if (coordinatorWorkerDraining()) return [];

  const created: string[] = [];
  let workspaceCursor: AutoDestroyDescendingCursor | null = null;
  for (;;) {
    const workspacePage = await fetchAutoDestroyWorkspacePage(workspaceCursor);
    if (workspacePage.length === 0) break;

    created.push(...(await processAutoDestroyWorkspacePage(workspacePage, now)));

    const last = workspacePage[workspacePage.length - 1];
    if (last === undefined) break;
    workspaceCursor = { createdAt: last.createdAt, id: last.id };
    if (workspacePage.length < AUTO_DESTROY_SCAN_PAGE_SIZE) break;
  }
  return created;
}

async function fetchAssessmentCandidates(): Promise<(typeof workspaces.$inferSelect)[]> {
  if (isMaintenanceActive()) return [];
  if (coordinatorWorkerDraining()) return [];
  // ponytail: a per-workspace scan is sufficient for a homelab scheduler; use one ranked SQL query if scale demands it.
  const [allWorkspaces, allOrganizations] = await Promise.all([
    db.query.workspaces.findMany({ orderBy: [asc(workspaces.createdAt), asc(workspaces.id)] }),
    db.query.organizations.findMany(),
  ]);
  const organizationsById = new Map(
    allOrganizations.map(
      (
        organization: Readonly<typeof organizations.$inferSelect>,
      ): readonly [string, Readonly<typeof organizations.$inferSelect>] => [organization.id, organization],
    ),
  );

  // Filter candidate workspaces first
  return allWorkspaces.filter((workspace): boolean => {
    const organization = organizationsById.get(workspace.orgId);
    return workspace.assessmentsEnabled === true || organization?.assessmentsEnforced === true;
  });
}

async function fetchAssessmentSignals(candidateIds: string[]): Promise<{
  assessmentsByWorkspace: Map<string, (typeof assessmentResults.$inferSelect)[]>;
  runsByWorkspace: Map<string, (typeof runs.$inferSelect)[]>;
}> {
  // Batch fetch only the latest + active assessment results and runs, capped
  const batchLimit = Math.max(candidateIds.length * 5, 20);
  const [allAssessments, allRuns] = await Promise.all([
    db.query.assessmentResults.findMany({
      where: inArray(assessmentResults.workspaceId, candidateIds),
      orderBy: [desc(assessmentResults.createdAt)],
      limit: batchLimit,
    }),
    db.query.runs.findMany({
      where: inArray(runs.workspaceId, candidateIds),
      orderBy: [desc(runs.createdAt)],
      limit: batchLimit,
    }),
  ]);

  // Group by workspace ID
  const assessmentsByWorkspace = new Map<string, (typeof assessmentResults.$inferSelect)[]>();
  const runsByWorkspace = new Map<string, (typeof runs.$inferSelect)[]>();
  for (const a of allAssessments) {
    const list = assessmentsByWorkspace.get(a.workspaceId);
    if (list === undefined) assessmentsByWorkspace.set(a.workspaceId, [a]);
    else list.push(a);
  }
  for (const r of allRuns) {
    const list = runsByWorkspace.get(r.workspaceId);
    if (list === undefined) runsByWorkspace.set(r.workspaceId, [r]);
    else list.push(r);
  }
  return { assessmentsByWorkspace, runsByWorkspace };
}

function findWorkspaceAssessmentSignals(
  wsAssessments: readonly (typeof assessmentResults.$inferSelect)[],
  wsRuns: readonly (typeof runs.$inferSelect)[],
): {
  latestResult: typeof assessmentResults.$inferSelect | undefined;
  activeResult: typeof assessmentResults.$inferSelect | undefined;
  latestRun: typeof runs.$inferSelect | undefined;
  latestAppliedRun: typeof runs.$inferSelect | undefined;
  activeRun: typeof runs.$inferSelect | undefined;
} {
  // latestResult is the first assessment (sorted desc)
  const latestResult = wsAssessments.length > 0 ? wsAssessments[0] : undefined;
  // activeResult is any pending/running
  const activeResult = wsAssessments.find((a): boolean => ["pending", "running"].includes(a.status));
  // latestRun is the first run (sorted desc)
  const latestRun = wsRuns.length > 0 ? wsRuns[0] : undefined;
  // latestAppliedRun is the first applied run with CV
  const latestAppliedRun = wsRuns.find((r): boolean => r.status === "applied" && r.configurationVersionId !== null);
  // activeRun is any run not in final statuses
  const activeRun = wsRuns.find((r): boolean => !FINAL_RUN_STATUSES.includes(r.status));
  return { latestResult, activeResult, latestRun, latestAppliedRun, activeRun };
}

function assessmentDueForWorkspace(
  wsAssessments: readonly (typeof assessmentResults.$inferSelect)[],
  wsRuns: readonly (typeof runs.$inferSelect)[],
  cutoff: number,
): boolean {
  const signals = findWorkspaceAssessmentSignals(wsAssessments, wsRuns);
  if (signals.activeResult !== undefined) return false;
  if (signals.activeRun !== undefined) return false;
  if (signals.latestAppliedRun === undefined) return false;
  if (signals.latestRun === undefined) return false;
  if (!["applied", "planned_and_finished"].includes(signals.latestRun.status)) return false;
  if (signals.latestResult !== undefined && signals.latestResult.createdAt > cutoff) return false;
  return true;
}

async function persistAssessmentBatch(batch: (typeof assessmentResults.$inferInsert)[]): Promise<void> {
  if (batch.length > 0) await db.insert(assessmentResults).values(batch);
  for (const assessment of batch) scheduleExplorerInventory(assessment.workspaceId);
}

export async function enqueueDueAssessments(now = Date.now()): Promise<string[]> {
  const candidateWorkspaces = await fetchAssessmentCandidates();
  if (candidateWorkspaces.length === 0) return [];

  const candidateIds = candidateWorkspaces.map((ws): string => ws.id);
  const signals = await fetchAssessmentSignals(candidateIds);
  const cutoff = now - assessmentIntervalMs();
  const enqueued: string[] = [];
  const batch: (typeof assessmentResults.$inferInsert)[] = [];

  for (const workspace of candidateWorkspaces) {
    const wsAssessments = signals.assessmentsByWorkspace.get(workspace.id) ?? [];
    const wsRuns = signals.runsByWorkspace.get(workspace.id) ?? [];
    if (!assessmentDueForWorkspace(wsAssessments, wsRuns, cutoff)) continue;

    const id = newResourceId("asmtres");
    batch.push({
      id,
      workspaceId: workspace.id,
      status: "pending" as const,
      artifactSchemaVersion: 1,
      createdAt: now,
    });
    enqueued.push(id);
  }
  await persistAssessmentBatch(batch);
  return enqueued;
}

class AssessmentCoordinatorLeaseLostError extends Error {
  constructor() {
    super("Health assessment lost coordinator ownership");
    this.name = "AssessmentCoordinatorLeaseLostError";
  }
}

const assessmentCoordinatorContext = new AsyncLocalStorage<number | null>();
const activeAssessmentExecutionIds = new Set<string>();
let activeAssessmentClaims = 0;

function assessmentCoordinatorEpoch(): number | null {
  return assessmentCoordinatorContext.getStore() ?? null;
}

function assertAssessmentCoordinatorOwnership(): void {
  const expectedEpoch = assessmentCoordinatorEpoch();
  if (!haEnabled() || expectedEpoch === null) return;
  const current = controlPlaneCoordinatorState();
  if (!isControlPlaneCoordinatorLeader() || current.fencingEpoch !== expectedEpoch) {
    throw new AssessmentCoordinatorLeaseLostError();
  }
}

async function withAssessmentCoordinatorFence<T>(
  work: (database: Pick<typeof db, "query" | "update" | "delete" | "insert">) => Promise<T>,
): Promise<T> {
  const expectedEpoch = assessmentCoordinatorEpoch();
  if (!haEnabled() || expectedEpoch === null) return work(db);
  assertAssessmentCoordinatorOwnership();
  try {
    return await db.transaction(async (transaction): Promise<T> => {
      await assertControlPlaneCoordinatorFenceTx(transaction, expectedEpoch);
      return work(transaction);
    });
  } catch (error: unknown) {
    if (error instanceof StaleControlPlaneCoordinatorFenceError) throw new AssessmentCoordinatorLeaseLostError();
    throw error;
  }
}

/** Tracked wrapper: shutdown and node drain wait for in-flight assessments. */
async function executeAssessment(assessmentResultId: string, coordinatorEpoch: number | null): Promise<void> {
  activeAssessmentExecutionIds.add(assessmentResultId);
  try {
    await assessmentCoordinatorContext.run(coordinatorEpoch, async (): Promise<void> => {
      await trackLocalExecution(executeAssessmentImpl(assessmentResultId));
    });
  } finally {
    activeAssessmentExecutionIds.delete(assessmentResultId);
  }
}

async function checkAssessmentEnabled(
  workspace: typeof workspaces.$inferSelect,
  organization: typeof organizations.$inferSelect | undefined,
  assessmentResultId: string,
): Promise<boolean> {
  if (workspace.assessmentsEnabled !== true && organization?.assessmentsEnforced !== true) {
    const canceled = await withAssessmentCoordinatorFence(async (database): Promise<boolean> => {
      const updated = await database
        .update(assessmentResults)
        .set({
          status: "canceled",
          succeeded: false,
          errorMessage: "Health assessments are disabled",
          completedAt: Date.now(),
        })
        .where(and(eq(assessmentResults.id, assessmentResultId), eq(assessmentResults.status, "running")))
        .returning({ id: assessmentResults.id });
      return updated.length > 0;
    });
    if (canceled) scheduleExplorerInventory(workspace.id);
    return false;
  }
  return true;
}

function assessmentWorkDir(assessmentResultId: string): string {
  return runSandbox !== null
    ? runSandbox.workDirFor(`assessment-${assessmentResultId}`)
    : join(tmpdir(), "terrence", "assessments", assessmentResultId);
}

type AssessmentBasis = Readonly<{
  appliedRun: typeof runs.$inferSelect;
  configurationVersionId: string;
}>;

async function loadAssessmentBasis(workspaceId: string): Promise<AssessmentBasis> {
  const appliedRun = await db.query.runs.findFirst({
    where: and(eq(runs.workspaceId, workspaceId), eq(runs.status, "applied"), isNotNull(runs.configurationVersionId)),
    orderBy: [desc(runs.createdAt)],
  });
  if (
    appliedRun === undefined ||
    appliedRun.configurationVersionId === null ||
    appliedRun.configurationVersionId === undefined
  ) {
    throw new Error("No successfully applied configuration is available for assessment.");
  }
  return { appliedRun, configurationVersionId: appliedRun.configurationVersionId };
}

async function prepareAssessmentExecutionDir(
  configurationVersionId: string,
  workDir: string,
  workspace: typeof workspaces.$inferSelect,
): Promise<string> {
  const configuration = await db.query.configurationVersions.findFirst({
    where: eq(configurationVersions.id, configurationVersionId),
  });
  if (
    configuration === undefined ||
    typeof configuration.archivePath !== "string" ||
    configuration.archivePath === "" ||
    !(await exists(configuration.archivePath))
  )
    throw new Error("Applied configuration archive is unavailable.");

  await mkdir(workDir, { recursive: true, mode: 0o700 });
  if (
    !(await extractTarArchive(configuration.archivePath, workDir, undefined, {
      phase: "assessment",
      preserveRepositoryRoot: configuration.ingressAttributes?.vcsProvider === "azure_devops",
    }))
  ) {
    throw new Error("Configuration archive extraction failed or contained invalid path components.");
  }
  const executionDir = workspaceExecutionDirectory(workDir, workspace.workingDirectory);
  const dirFiles = await readdir(executionDir);
  if (!dirFiles.some((file: string): boolean => file.endsWith(".tf") || file.endsWith(".tf.json"))) {
    throw new Error("No Terraform configuration files were found for assessment.");
  }
  await writeFile(join(executionDir, "terrence_backend_override.tf"), 'terraform {\n  backend "local" {}\n}\n', {
    mode: 0o600,
  });
  return executionDir;
}

async function seedAssessmentState(workspace: typeof workspaces.$inferSelect, executionDir: string): Promise<void> {
  const latestState = await db.query.stateVersions.findFirst({
    where: and(
      eq(stateVersions.workspaceId, workspace.id),
      eq(stateVersions.status, "finalized"),
      eq(stateVersions.intermediate, false),
    ),
    orderBy: [desc(stateVersions.serial)],
  });
  if (typeof latestState?.statePayload !== "string" || latestState.statePayload === "") {
    throw new Error("No finalized workspace state is available for assessment.");
  }
  await writeFile(join(executionDir, "terraform.tfstate"), decodeStatePayload(latestState.statePayload), {
    mode: 0o600,
  });
}

async function assessmentIdentityEnvironment(
  assessmentResultId: string,
  workspace: typeof workspaces.$inferSelect,
  organization: typeof organizations.$inferSelect | undefined,
  settings: typeof adminGeneralSettings.$inferSelect | undefined,
  variables: Awaited<ReturnType<typeof executionVariables>>,
  executionDir: string,
): Promise<Awaited<ReturnType<typeof workspaceIdentityEnvironment>>> {
  const project =
    workspace.projectId === null
      ? undefined
      : await db.query.projects.findFirst({ where: eq(projects.id, workspace.projectId) });
  return workspaceIdentityEnvironment(
    {
      organizationId: organization?.id ?? workspace.orgId,
      organizationName: organization?.name ?? workspace.orgId,
      projectId: workspace.projectId ?? "default",
      projectName: project?.name ?? "Default Project",
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      runId: assessmentResultId,
      executionKind: "assessment",
      phase: "plan",
      ttlSeconds: timeoutSeconds(settings?.planTimeout, 7_200),
    },
    variables,
    executionDir,
  );
}

async function prepareAssessmentTerraformEnv(
  assessmentResultId: string,
  appliedRun: typeof runs.$inferSelect,
  workspace: typeof workspaces.$inferSelect,
  organization: typeof organizations.$inferSelect | undefined,
  executionDir: string,
): Promise<{
  variables: Awaited<ReturnType<typeof executionVariables>>;
  environment: Record<string, string>;
  assessmentTimeoutMs: number;
  requestedTool: string;
  requestedVersion: string;
}> {
  const variables = await executionVariables(workspace.id, workspace.orgId, workspace.projectId ?? null);
  const settings = await db.query.adminGeneralSettings.findFirst({ where: eq(adminGeneralSettings.id, "general") });
  const assessmentTimeoutMs = timeoutSeconds(settings?.planTimeout, 7_200) * 1_000;
  const identity = await assessmentIdentityEnvironment(
    assessmentResultId,
    workspace,
    organization,
    settings,
    variables,
    executionDir,
  );
  const environment = buildRunPhaseEnv(variables, appliedRun.variables, identity.environment);
  const requestedTool = workspace.iacBinary ?? organization?.defaultIacBinary ?? "terraform";
  const requestedVersion =
    appliedRun.terraformVersion ?? workspace.terraformVersion ?? organization?.defaultTerraformVersion ?? "latest";
  return { variables, environment, assessmentTimeoutMs, requestedTool, requestedVersion };
}

async function writeAssessmentTfVarsFiles(
  executionDir: string,
  variables: Awaited<ReturnType<typeof executionVariables>>,
  appliedRunVariables: unknown,
): Promise<{ terraformVariables: string[]; appliedRunTfVarsLines: string[] }> {
  const terraformVariables = variables
    .filter((variable: Readonly<{ category: string }>): boolean => variable.category === "terraform")
    .map((variable: Readonly<{ key: string; hcl: boolean; value: string }>): string =>
      terraformVariableLine(variable.key, variable.value, variable.hcl),
    );
  if (terraformVariables.length > 0) {
    await writeFile(join(executionDir, "terrence.workspace.tfvars"), terraformVariables.join("\n"), { mode: 0o600 });
  }
  const appliedRunTfVarsLines = runTerraformVariableLines(appliedRunVariables, variables);
  if (appliedRunTfVarsLines.length > 0) {
    await writeFile(join(executionDir, "terrence.run.tfvars"), appliedRunTfVarsLines.join("\n"), { mode: 0o600 });
  }
  return { terraformVariables, appliedRunTfVarsLines };
}

async function runAssessmentPlanCapture(
  assessmentResultId: string,
  resolved: NonNullable<Awaited<ReturnType<typeof ensureBinary>>>,
  executionDir: string,
  environment: Record<string, string>,
  assessmentTimeoutMs: number,
  workDir: string,
  terraformVariables: readonly string[],
  appliedRunTfVarsLines: readonly string[],
  appendOutput: (text: string) => void,
): Promise<JsonObject> {
  const init = await captureProcess(
    assessmentResultId,
    [resolved.binaryPath, "init", "-reconfigure", "-no-color", "-input=false"],
    executionDir,
    environment,
    assessmentTimeoutMs,
    workDir,
  );
  appendOutput(init.output);
  if (init.exitCode !== 0) throw new Error(`${resolved.tool} init failed with exit code ${String(init.exitCode)}`);

  const planArgs = [resolved.binaryPath, "plan", "-no-color", "-input=false", "-detailed-exitcode", "-out=tfplan"];
  if (terraformVariables.length > 0) planArgs.push("-var-file=terrence.workspace.tfvars");
  if (appliedRunTfVarsLines.length > 0) planArgs.push("-var-file=terrence.run.tfvars");
  const plan = await captureProcess(
    assessmentResultId,
    planArgs,
    executionDir,
    environment,
    assessmentTimeoutMs,
    workDir,
  );
  appendOutput(plan.output);
  if (plan.exitCode !== 0 && plan.exitCode !== 2) {
    throw new Error(`${resolved.tool} assessment plan failed with exit code ${String(plan.exitCode)}`);
  }

  const generatedPlan = await readPlanJson(
    `assessment-${assessmentResultId}`,
    executionDir,
    resolved.binaryPath,
    assessmentTimeoutMs,
    workDir,
    false,
    { kind: "assessment", id: assessmentResultId },
  );
  if (generatedPlan === undefined) throw new Error("Unable to read assessment plan JSON.");
  return generatedPlan.planJson;
}

async function readAssessmentProviderSchema(
  assessmentResultId: string,
  resolved: NonNullable<Awaited<ReturnType<typeof ensureBinary>>>,
  executionDir: string,
  environment: Record<string, string>,
  assessmentTimeoutMs: number,
  workDir: string,
  appendOutput: (text: string) => void,
): Promise<JsonObject> {
  const schema = await captureProcess(
    assessmentResultId,
    [resolved.binaryPath, "providers", "schema", "-json"],
    executionDir,
    environment,
    assessmentTimeoutMs,
    workDir,
  );
  if (schema.exitCode === 0)
    return parseJsonObject(await readCapturedJson(schema.capturedOutput, "Provider schema output"));
  appendOutput(`[terrence] Provider schema unavailable: ${schema.output}`);
  return {};
}

type AssessmentCompletionOutcome =
  | Readonly<{ status: "stale" }>
  | Readonly<{ status: "canceled" }>
  | Readonly<{ status: "completed"; drifted: boolean; allChecksSucceeded: boolean }>;

async function completeAssessmentRun(
  assessmentResultId: string,
  workspaceId: string,
  planJson: JsonObject,
  providerSchema: JsonObject,
  output: readonly string[],
): Promise<void> {
  const resources = assessmentResourceCounts(planJson);
  const outcome = await withAssessmentCoordinatorFence(async (database): Promise<AssessmentCompletionOutcome> => {
    // Conditional no-op update locks the assessment row for the rest of the
    // transaction. A user cancellation or takeover reconciliation therefore
    // cannot race final check/result publication.
    const locked = await database
      .update(assessmentResults)
      .set({ status: "running" })
      .where(and(eq(assessmentResults.id, assessmentResultId), eq(assessmentResults.status, "running")))
      .returning({ id: assessmentResults.id });
    if (locked.length === 0) return { status: "stale" };

    const activeRun = await database.query.runs.findFirst({
      where: and(eq(runs.workspaceId, workspaceId), notInArray(runs.status, FINAL_RUN_STATUSES)),
    });
    if (activeRun !== undefined) {
      await database
        .update(assessmentResults)
        .set({
          status: "canceled",
          succeeded: false,
          errorMessage: "Canceled because an ordinary run started",
          logOutput: output.join("\n"),
          completedAt: Date.now(),
        })
        .where(eq(assessmentResults.id, assessmentResultId));
      return { status: "canceled" };
    }

    const checks = await storePlanCheckResults(workspaceId, planJson, { assessmentResultId }, database);
    const allChecksSucceeded = checks.failed === 0 && checks.errored === 0 && checks.unknown === 0;
    await database
      .update(assessmentResults)
      .set({
        status: "completed",
        succeeded: true,
        drifted: resources.drifted > 0,
        errorMessage: null,
        resourcesDrifted: resources.drifted,
        resourcesUndrifted: resources.undrifted,
        allChecksSucceeded,
        checksPassed: checks.passed,
        checksFailed: checks.failed,
        checksErrored: checks.errored,
        checksUnknown: checks.unknown,
        jsonOutput: planJson,
        jsonSchema: providerSchema,
        artifactSchemaVersion: 1,
        logOutput: output.join("\n"),
        completedAt: Date.now(),
      })
      .where(eq(assessmentResults.id, assessmentResultId));
    return { status: "completed", drifted: resources.drifted > 0, allChecksSucceeded };
  });

  if (outcome.status === "stale") return;
  scheduleExplorerInventory(workspaceId);
  if (outcome.status !== "completed") return;
  if (outcome.drifted) queueAssessmentNotification(assessmentResultId, "assessment:drifted");
  if (!outcome.allChecksSucceeded) queueAssessmentNotification(assessmentResultId, "assessment:check_failure");
}

async function failAssessmentRun(
  assessmentResultId: string,
  workspaceId: string,
  output: readonly string[],
  appendOutput: (text: string) => void,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  appendOutput(`[terrence ERROR] ${message}`);
  const updated = await withAssessmentCoordinatorFence(async (database): Promise<boolean> => {
    const locked = await database
      .update(assessmentResults)
      .set({ status: "running" })
      .where(and(eq(assessmentResults.id, assessmentResultId), eq(assessmentResults.status, "running")))
      .returning({ id: assessmentResults.id });
    if (locked.length === 0) return false;
    await database
      .update(assessmentResults)
      .set({
        status: "errored",
        succeeded: false,
        drifted: null,
        errorMessage: message,
        logOutput: output.join("\n"),
        completedAt: Date.now(),
      })
      .where(eq(assessmentResults.id, assessmentResultId));
    return true;
  });
  if (!updated) return;
  scheduleExplorerInventory(workspaceId);
  queueAssessmentNotification(assessmentResultId, "assessment:failed");
}

async function cleanupAssessmentRun(
  assessmentResultId: string,
  workDir: string,
  registryToken: string | null,
): Promise<void> {
  if (registryToken !== null) {
    await revokeRunTokenValue(registryToken).catch((error: unknown): void => {
      log.error("Failed to revoke assessment registry token", { assessmentResultId, error: String(error) });
    });
  }
  await revokeWorkloadIdentityTokens(assessmentResultId).catch((error: unknown): void => {
    log.error("Failed to revoke assessment workload identity tokens", { assessmentResultId, error: String(error) });
  });
  try {
    if (runSandbox !== null) {
      await removeSandboxWorkDir(`assessment-${assessmentResultId}`);
    } else {
      await rm(workDir, { recursive: true, force: true });
    }
  } catch (error: unknown) {
    logBestEffortFailure("Assessment workdir cleanup failed", { assessmentResultId }, error);
  }
}

async function enforceAssessmentExecutorPolicy(
  workspace: typeof workspaces.$inferSelect,
  organization: typeof organizations.$inferSelect | undefined,
): Promise<void> {
  const project = workspace.projectId
    ? await db.query.projects.findFirst({ where: eq(projects.id, workspace.projectId) })
    : undefined;
  const policyError = executorPolicyAllowsLocal(workspace, project ?? null, organization ?? null);
  if (policyError !== null) throw new Error(policyError);
}

async function executeAssessmentImpl(assessmentResultId: string): Promise<void> {
  assertRunSandboxAvailable();
  assertAssessmentCoordinatorOwnership();
  const assessment = await db.query.assessmentResults.findFirst({
    where: eq(assessmentResults.id, assessmentResultId),
  });
  if (assessment === undefined || assessment.status !== "running") return;

  const workspace = await db.query.workspaces.findFirst({
    where: eq(workspaces.id, assessment.workspaceId),
  });
  if (workspace === undefined) return;
  const organization = await db.query.organizations.findFirst({
    where: eq(organizations.id, workspace.orgId),
  });

  const workDir = assessmentWorkDir(assessmentResultId);
  const output: string[] = [];
  let registryToken: string | null = null;
  const appendOutput = (text: string): void => {
    if (text !== "") output.push(text.trimEnd());
  };

  try {
    if (!(await checkAssessmentEnabled(workspace, organization, assessmentResultId))) return;
    assertAssessmentCoordinatorOwnership();
    await enforceAssessmentExecutorPolicy(workspace, organization);
    // Existing assessment rows may have null legacy artifacts; malformed
    // imported artifacts fail this worker with a typed row-aware diagnostic.
    parsePersistedArtifact(assessment.jsonOutput, assessment.artifactSchemaVersion, assessment.id);
    parsePersistedArtifact(assessment.jsonSchema, assessment.artifactSchemaVersion, assessment.id);
    const basis = await loadAssessmentBasis(workspace.id);
    const appliedRun = basis.appliedRun;

    const simulated = envFlag("SIMULATED_RUNS") || Reflect.get(process.env, "NODE_ENV") === "test";
    let planJson: JsonObject;
    let providerSchema: JsonObject = {};

    if (simulated) {
      planJson = parseJsonObject(process.env["SIMULATED_ASSESSMENT_JSON"] ?? '{"resource_changes":[],"checks":[]}');
      providerSchema = parseJsonObject(process.env["SIMULATED_ASSESSMENT_SCHEMA"] ?? "{}");
      appendOutput("[terrence] Simulated health assessment completed.");
    } else {
      const executionDir = await prepareAssessmentExecutionDir(basis.configurationVersionId, workDir, workspace);
      await seedAssessmentState(workspace, executionDir);
      const terraformEnv = await prepareAssessmentTerraformEnv(
        assessmentResultId,
        appliedRun,
        workspace,
        organization,
        executionDir,
      );
      const tfVarsFiles = await writeAssessmentTfVarsFiles(executionDir, terraformEnv.variables, appliedRun.variables);
      const resolved = await ensureBinary(terraformEnv.requestedTool, terraformEnv.requestedVersion);
      if (resolved === null)
        throw new Error(`Unable to resolve CLI binary '${terraformEnv.requestedTool}' for assessment.`);
      if (runSandbox !== null) {
        await runSandbox.ensureTool(resolved.tool, resolved.version, resolved.binaryPath);
        await runSandbox.prepareWorkDir(`assessment-${assessmentResultId}`);
      }
      // Assessments use the same private module registry as ordinary runs.
      // Issue a short-lived run-scoped credential against the applied baseline,
      // and revoke this specific token on completion (including init failures).
      // A crash before cleanup must not leave a 24-hour registry credential.
      // Allow a short grace period beyond the Terraform init timeout.
      const registryTokenTtlMs = Math.min(RUN_TOKEN_TTL_MS, terraformEnv.assessmentTimeoutMs + 5 * 60_000);
      registryToken = await mintRunToken(appliedRun.id, workspace.id, workspace.orgId, registryTokenTtlMs);
      const cliConfig = await writeRunCliConfig(workDir, registryHostname(), registryToken);
      const environment = { ...terraformEnv.environment, TF_CLI_CONFIG_FILE: cliConfig };
      planJson = await runAssessmentPlanCapture(
        assessmentResultId,
        resolved,
        executionDir,
        environment,
        terraformEnv.assessmentTimeoutMs,
        workDir,
        tfVarsFiles.terraformVariables,
        tfVarsFiles.appliedRunTfVarsLines,
        appendOutput,
      );
      providerSchema = await readAssessmentProviderSchema(
        assessmentResultId,
        resolved,
        executionDir,
        environment,
        terraformEnv.assessmentTimeoutMs,
        workDir,
        appendOutput,
      );
    }

    await completeAssessmentRun(assessmentResultId, workspace.id, planJson, providerSchema, output);
  } catch (error: unknown) {
    if (error instanceof AssessmentCoordinatorLeaseLostError) {
      log.warn("Health assessment fenced after coordinator ownership changed", { assessmentResultId });
      return;
    }
    try {
      await failAssessmentRun(assessmentResultId, workspace.id, output, appendOutput, error);
    } catch (failureError: unknown) {
      if (failureError instanceof AssessmentCoordinatorLeaseLostError) {
        log.warn("Health assessment error publication fenced after coordinator ownership changed", {
          assessmentResultId,
        });
        return;
      }
      throw failureError;
    }
  } finally {
    await cleanupAssessmentRun(assessmentResultId, workDir, registryToken);
  }
}

/**
 * Queue-poll gates: serialize each queue's passes independently so concurrent
 * callers (tests, a second worker instance in the same process) cannot nest
 * SQLite transactions. The agent-claim path runs db.transaction() with an
 * awaiting callback; two overlapping pollers of the same queue would
 * otherwise hit "cannot start a transaction within a transaction" and
 * silently drop claims (22.11). The assessment and run queues get separate
 * gates so one queue never blocks the other.
 *
 * Cross-process concurrency (two worker instances) is not supported for the
 * in-process SQLite worker; deployments split the worker with
 * TERRENCE_DISABLE_WORKER instead. The CAS claim conditions remain the
 * correctness backstop should a future deployment run overlapping pollers.
 */
let assessmentPollGate: Promise<void> = Promise.resolve();
let workerPollGate: Promise<void> = Promise.resolve();
async function withQueueGate<T>(gate: "assessment" | "worker", fn: () => Promise<T>): Promise<T> {
  const prior = gate === "assessment" ? assessmentPollGate : workerPollGate;
  const run = prior.then(fn);
  const next = run.then(
    () => undefined,
    () => undefined,
  );
  if (gate === "assessment") assessmentPollGate = next;
  else workerPollGate = next;
  return run;
}

async function claimAssessmentExecution(assessmentResultId: string): Promise<number | null | undefined> {
  if (!haEnabled()) {
    const updated = await db
      .update(assessmentResults)
      .set({ status: "running" })
      .where(and(eq(assessmentResults.id, assessmentResultId), eq(assessmentResults.status, "pending")))
      .returning({ id: assessmentResults.id });
    return updated.length === 0 ? undefined : null;
  }

  const coordinator = controlPlaneCoordinatorState();
  if (!isControlPlaneCoordinatorLeader() || coordinator.fencingEpoch === null) return undefined;
  const epoch = coordinator.fencingEpoch;
  try {
    return await db.transaction(async (transaction): Promise<number | undefined> => {
      await assertControlPlaneCoordinatorFenceTx(transaction, epoch);
      const updated = await transaction
        .update(assessmentResults)
        .set({ status: "running" })
        .where(and(eq(assessmentResults.id, assessmentResultId), eq(assessmentResults.status, "pending")))
        .returning({ id: assessmentResults.id });
      return updated.length === 0 ? undefined : epoch;
    });
  } catch (error: unknown) {
    if (error instanceof StaleControlPlaneCoordinatorFenceError) return undefined;
    throw error;
  }
}
export async function pollAssessmentQueue(): Promise<string[]> {
  return withQueueGate("assessment", async (): Promise<string[]> => {
    if (isMaintenanceActive()) return [];
    if (coordinatorWorkerDraining()) return [];

    activeAssessmentClaims += 1;
    try {
      const maximum = integerSetting("HEALTH_ASSESSMENT_CONCURRENCY");
      const running = await db.query.assessmentResults.findMany({
        where: eq(assessmentResults.status, "running"),
        columns: { id: true },
      });
      const available = Math.max(0, maximum - running.length);
      if (available === 0) return [];
      const pending = await db.query.assessmentResults.findMany({
        where: eq(assessmentResults.status, "pending"),
        orderBy: [asc(assessmentResults.createdAt)],
        limit: available,
      });
      const claimed: string[] = [];
      for (const assessment of pending) {
        const coordinatorEpoch = await claimAssessmentExecution(assessment.id);
        if (coordinatorEpoch === undefined) continue;
        claimed.push(assessment.id);
        // executeAssessment records activity synchronously, so drain state
        // cannot reach DRAINED between a successful claim and execution.
        executeAssessment(assessment.id, coordinatorEpoch).catch((error: unknown): void => {
          log.error("Assessment failed", { assessmentId: assessment.id, error });
        });
      }
      return claimed;
    } finally {
      activeAssessmentClaims -= 1;
    }
  });
}

let coordinatorWorkerRunning = false;
let coordinatorWorkerGeneration = 0;
let durableWorkerQueueStarted = false;
let workerQueueCursor: { createdAt: number; id: string } = { createdAt: 0, id: "" };

type QueuePageContext = Readonly<{
  workspacesById: ReadonlyMap<string, typeof workspaces.$inferSelect>;
  poolsById: ReadonlyMap<string, typeof agentPools.$inferSelect>;
  projectsById: ReadonlyMap<string, typeof projects.$inferSelect>;
  organizationsById: ReadonlyMap<string, typeof organizations.$inferSelect>;
  allowedWorkspacesByPool: ReadonlyMap<string, ReadonlySet<string>>;
  allowedProjectsByPool: ReadonlyMap<string, ReadonlySet<string>>;
  noAllowedIds: ReadonlySet<string>;
}>;

async function prefetchQueuePageContext(pendingRuns: readonly (typeof runs.$inferSelect)[]): Promise<QueuePageContext> {
  // Pre-fetch workspaces to avoid N+1 inside the loop
  const workspaceIds = [...new Set(pendingRuns.map((run): string => run.workspaceId))];
  const workspacesById =
    workspaceIds.length === 0
      ? new Map<string, typeof workspaces.$inferSelect>()
      : new Map(
          (
            await db.query.workspaces.findMany({
              where: inArray(workspaces.id, workspaceIds),
            })
          ).map((ws): [string, typeof workspaces.$inferSelect] => [ws.id, ws]),
        );

  // Resolve queue eligibility inputs once per page instead of querying the
  // same pool, project, organization, and scope rows for every candidate.
  const agentPoolIds = [
    ...new Set(
      [...workspacesById.values()]
        .filter((workspace): boolean => workspace.executionMode === "agent" && workspace.agentPoolId !== null)
        .map((workspace): string | null => workspace.agentPoolId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const projectIds = [
    ...new Set(
      [...workspacesById.values()]
        .map((workspace): string | null => workspace.projectId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const organizationIds = [...new Set([...workspacesById.values()].map((workspace): string => workspace.orgId))];
  const [poolRows, projectRows, organizationRows, allowedWorkspaceRows, allowedProjectRows] = await Promise.all([
    agentPoolIds.length === 0
      ? Promise.resolve([])
      : db.query.agentPools.findMany({ where: inArray(agentPools.id, agentPoolIds) }),
    projectIds.length === 0
      ? Promise.resolve([])
      : db.query.projects.findMany({ where: inArray(projects.id, projectIds) }),
    organizationIds.length === 0
      ? Promise.resolve([])
      : db.query.organizations.findMany({ where: inArray(organizations.id, organizationIds) }),
    agentPoolIds.length === 0
      ? Promise.resolve([])
      : db.query.agentPoolAllowedWorkspaces.findMany({
          where: inArray(agentPoolAllowedWorkspaces.agentPoolId, agentPoolIds),
        }),
    agentPoolIds.length === 0
      ? Promise.resolve([])
      : db.query.agentPoolAllowedProjects.findMany({
          where: inArray(agentPoolAllowedProjects.agentPoolId, agentPoolIds),
        }),
  ]);
  const poolsById = new Map(poolRows.map((pool): [string, typeof agentPools.$inferSelect] => [pool.id, pool]));
  const projectsById = new Map(
    projectRows.map((project): [string, typeof projects.$inferSelect] => [project.id, project]),
  );
  const organizationsById = new Map(
    organizationRows.map((organization): [string, typeof organizations.$inferSelect] => [
      organization.id,
      organization,
    ]),
  );
  const allowedWorkspacesByPool = new Map<string, Set<string>>();
  for (const row of allowedWorkspaceRows) {
    const values = allowedWorkspacesByPool.get(row.agentPoolId) ?? new Set<string>();
    values.add(row.workspaceId);
    allowedWorkspacesByPool.set(row.agentPoolId, values);
  }
  const allowedProjectsByPool = new Map<string, Set<string>>();
  for (const row of allowedProjectRows) {
    const values = allowedProjectsByPool.get(row.agentPoolId) ?? new Set<string>();
    values.add(row.projectId);
    allowedProjectsByPool.set(row.agentPoolId, values);
  }
  return {
    workspacesById,
    poolsById,
    projectsById,
    organizationsById,
    allowedWorkspacesByPool,
    allowedProjectsByPool,
    noAllowedIds: new Set<string>(),
  };
}

async function noteLockedQueueRun(runId: string, workspace: typeof workspaces.$inferSelect): Promise<void> {
  // A lock acquired after run creation parks the run silently (issue
  // #575). Log the block throttled instead of parking with no signal.
  if (notePlanLockLogged(runId)) {
    const reason =
      typeof workspace.lockedReason === "string" && workspace.lockedReason !== ""
        ? ` Reason: ${workspace.lockedReason}`
        : "";
    await writeLog(
      runId,
      "plan",
      `[terrence] Run is waiting: the workspace is locked.${reason} Unlock the workspace or cancel this run.`,
    );
  }
}

function buildRunClaimWhere(run: typeof runs.$inferSelect): SQL | undefined {
  // Atomic conditional claim: only claim if no planning/applying run exists for this workspace,
  // and the run is still pending.
  // Speculative/plan-only runs do NOT block the queue — they can run alongside other runs.
  const blockerStatuses = run.planOnly || run.savePlan ? [] : [...WORKSPACE_BLOCKING_RUN_STATUSES];

  return and(
    eq(runs.id, run.id),
    eq(runs.status, "pending"),
    blockerStatuses.length > 0
      ? notInArray(
          runs.workspaceId,
          db
            .select({ workspaceId: runs.workspaceId })
            .from(runs)
            .where(
              and(
                eq(runs.workspaceId, run.workspaceId),
                inArray(runs.status, blockerStatuses),
                eq(runs.planOnly, false),
                eq(runs.savePlan, false),
              ),
            ),
        )
      : sql`1=1`,
  );
}

async function claimAgentPoolRun(
  run: typeof runs.$inferSelect,
  workspace: typeof workspaces.$inferSelect,
  ctx: QueuePageContext,
  claimWhere: SQL | undefined,
  claimedRunIds: string[],
  claimedWorkspaceIds: Set<string>,
): Promise<void> {
  if (coordinatorWorkerDraining()) return;
  const pool = workspace.agentPoolId === null ? undefined : ctx.poolsById.get(workspace.agentPoolId);
  if (
    pool?.orgId !== workspace.orgId ||
    !(await agentPoolAllowsWorkspace(
      pool,
      workspace.id,
      workspace.projectId,
      ctx.allowedWorkspacesByPool.get(pool.id) ?? ctx.noAllowedIds,
      ctx.allowedProjectsByPool.get(pool.id) ?? ctx.noAllowedIds,
    ))
  ) {
    const unreachable = await db
      .update(runs)
      .set({
        status: "unreachable",
        statusTimestamps: {
          ...(run.statusTimestamps ?? {}),
          "unreachable-at": new Date().toISOString(),
        },
      })
      .where(claimWhere)
      .returning({ id: runs.id });
    if (unreachable.length > 0) {
      claimedRunIds.push(run.id);
      claimedWorkspaceIds.add(run.workspaceId);
      await writeLog(
        run.id,
        "plan",
        "[terrence ERROR] The configured agent pool is missing or is not allowed to execute this workspace.",
      );
      queueRunNotification(run.id, "run:errored", "unreachable");
      void reportRunVcsStatus(run.id, "unreachable");
    }
    return;
  }

  if (coordinatorWorkerDraining()) return;
  const queued = await db.transaction(async (transaction): Promise<boolean> => {
    const tx = transaction as unknown as typeof db;
    const inputState = await tx.query.stateVersions.findFirst({
      where: and(
        eq(stateVersions.workspaceId, workspace.id),
        eq(stateVersions.status, "finalized"),
        eq(stateVersions.intermediate, false),
      ),
      orderBy: [desc(stateVersions.serial)],
      columns: { id: true, serial: true },
    });
    const claimed = await tx
      .update(runs)
      .set({
        agentPoolId: pool.id,
        status: "plan_queued",
        statusTimestamps: {
          ...(run.statusTimestamps ?? {}),
          "plan-queued-at": new Date().toISOString(),
          ...(inputState === undefined
            ? {}
            : {
                "input-state-version-id": inputState.id,
                "input-state-serial": String(inputState.serial),
              }),
        },
      })
      .where(claimWhere)
      .returning({ id: runs.id });
    if (claimed.length === 0) return false;
    await tx.insert(agentJobs).values({
      id: newResourceId("ajob"),
      runId: run.id,
      agentPoolId: pool.id,
      phase: "plan",
      // Resolve the IaC binary now so claimAgentJob can route by
      // capability. Unset workspace binary means terraform for agent
      // execution (the tfc-agent contract); the org default only
      // applies to locally executed runs.
      iacBinary: workspace.iacBinary ?? "terraform",
      fencingToken: 0,
      status: "queued",
      createdAt: Date.now(),
    });
    return true;
  });
  if (queued) {
    claimedRunIds.push(run.id);
    claimedWorkspaceIds.add(run.workspaceId);
    void reportRunVcsStatus(run.id, "plan_queued");
  }
}

async function enforceQueueExecutorPolicy(
  run: typeof runs.$inferSelect,
  workspace: typeof workspaces.$inferSelect,
  ctx: QueuePageContext,
  claimWhere: SQL | undefined,
): Promise<boolean> {
  // Executor policy (36-39): refuse local Landlock for untrusted workspaces
  // or when project/org requires hard isolation.
  let projectForPolicy: { allowedExecutionModes?: string | null } | null = null;
  let orgForPolicy: { requireHardIsolation?: boolean | null } | null = null;
  try {
    if (workspace.projectId !== null && workspace.projectId !== undefined) {
      const p = ctx.projectsById.get(workspace.projectId);
      if (p !== undefined) projectForPolicy = { allowedExecutionModes: p.allowedExecutionModes ?? null };
    }
    const o = ctx.organizationsById.get(workspace.orgId);
    if (o !== undefined) orgForPolicy = { requireHardIsolation: o.requireHardIsolation ?? null };
  } catch (error: unknown) {
    log.error("executor policy lookup failed, deferring run", { runId: run.id, error: String(error) });
    return false;
  }
  const policyError = executorPolicyAllowsLocal(workspace, projectForPolicy, orgForPolicy);
  if (policyError !== null) {
    const blocked = await db
      .update(runs)
      .set({
        status: "errored",
        statusTimestamps: { ...(run.statusTimestamps ?? {}), "errored-at": new Date().toISOString() },
      })
      .where(and(claimWhere, eq(runs.status, "pending")))
      .returning({ id: runs.id });
    if (blocked.length > 0) {
      await writeLog(run.id, "plan", `[terrence ERROR] ${policyError}`);
      queueRunNotification(run.id, "run:errored", "errored");
      void reportRunVcsStatus(run.id, "errored");
      publish("run.status", {
        "run-id": run.id,
        "workspace-id": workspace.id,
        "org-id": workspace.orgId,
        status: "errored",
        at: new Date().toISOString(),
      });
    }
    return false;
  }
  return true;
}

async function rejectLocalExecutionRun(
  run: typeof runs.$inferSelect,
  workspace: typeof workspaces.$inferSelect,
  claimWhere: SQL | undefined,
): Promise<void> {
  // Local-execution workspaces never run on the server (issue #567):
  // remote runs are rejected at creation, so any pending row here
  // predates the gate. Error it with an explanation instead of
  // executing it or leaving it stuck forever.
  const blocked = await db
    .update(runs)
    .set({
      status: "errored",
      statusTimestamps: { ...(run.statusTimestamps ?? {}), "errored-at": new Date().toISOString() },
    })
    .where(and(claimWhere, eq(runs.status, "pending")))
    .returning({ id: runs.id });
  if (blocked.length > 0) {
    await writeLog(
      run.id,
      "plan",
      "[terrence ERROR] Remote runs cannot execute on workspaces with local execution mode. Plan and apply locally with the CLI; this run predates local-execution enforcement.",
    );
    queueRunNotification(run.id, "run:errored", "errored");
    void reportRunVcsStatus(run.id, "errored");
    publish("run.status", {
      "run-id": run.id,
      "workspace-id": workspace.id,
      "org-id": workspace.orgId,
      status: "errored",
      at: new Date().toISOString(),
    });
  }
}

async function claimLocalRun(
  run: typeof runs.$inferSelect,
  workspace: typeof workspaces.$inferSelect,
  claimWhere: SQL | undefined,
  claimedRunIds: string[],
  claimedWorkspaceIds: Set<string>,
): Promise<void> {
  if (coordinatorWorkerDraining()) return;
  let localReservationHeld = workspace.executionMode !== "agent" && reserveLocalRunExecution(run.id);
  if (!localReservationHeld && workspace.executionMode !== "agent") return;

  // Claim local and remote runs atomically by moving them into the first execution stage.
  try {
    const claimed = await db.update(runs).set({ status: "fetching" }).where(claimWhere).returning({ id: runs.id });
    if (coordinatorWorkerDraining()) {
      if (claimed.length > 0) {
        await db
          .update(runs)
          .set({ status: "pending" })
          .where(and(eq(runs.id, run.id), eq(runs.status, "fetching")));
      }
      if (localReservationHeld) releaseLocalRunReservation(run.id);
      return;
    }

    if (claimed.length > 0) {
      claimedRunIds.push(run.id);
      claimedWorkspaceIds.add(run.workspaceId);
      planLockLoggedAt.delete(run.id);
      // Advance through plan_queued then dispatch to planning
      executeRun(run.id).catch((err: unknown): void => {
        log.error("Worker error on run", { runId: run.id, error: err });
      });
      localReservationHeld = false;
    } else if (localReservationHeld) {
      releaseLocalRunReservation(run.id);
      localReservationHeld = false;
    }
  } catch (error: unknown) {
    if (localReservationHeld) releaseLocalRunReservation(run.id);
    throw error;
  }
}

async function dispatchQueuedRun(
  run: typeof runs.$inferSelect,
  workspace: typeof workspaces.$inferSelect | undefined,
  ctx: QueuePageContext,
  claimWhere: SQL | undefined,
  claimedRunIds: string[],
  claimedWorkspaceIds: Set<string>,
): Promise<void> {
  if (coordinatorWorkerDraining()) return;
  if (claimedWorkspaceIds.has(run.workspaceId)) return;
  if (workspace === undefined) return;
  if (workspace.locked === true) {
    await noteLockedQueueRun(run.id, workspace);
    return;
  }

  if (workspace.executionMode === "agent") {
    await claimAgentPoolRun(run, workspace, ctx, claimWhere, claimedRunIds, claimedWorkspaceIds);
    return;
  }

  // Executor policy (36-39): refuse local Landlock for untrusted workspaces
  // or when project/org requires hard isolation.
  if (!(await enforceQueueExecutorPolicy(run, workspace, ctx, claimWhere))) return;

  // Local-execution workspaces never run on the server (issue #567):
  // remote runs are rejected at creation, so any pending row here
  // predates the gate. Error it with an explanation instead of
  // executing it or leaving it stuck forever.
  if (workspace.executionMode === "local") {
    await rejectLocalExecutionRun(run, workspace, claimWhere);
    return;
  }

  await claimLocalRun(run, workspace, claimWhere, claimedRunIds, claimedWorkspaceIds);
}

export async function pollWorkerQueue(): Promise<string[]> {
  return withQueueGate("worker", async (): Promise<string[]> => {
    if (isMaintenanceActive()) return [];
    if (coordinatorWorkerDraining()) return [];
    if (isStorageDegraded()) return [];
    await recoverStaleAgentJobs();
    // ponytail: scan the pending queue in-process; replace with a grouped SQL claim if queue volume matters.
    // Keyset-paged scan over (createdAt, id): a page full of ineligible runs can
    // no longer hide newer eligible ones (kanban 1.5). The cursor is stable even
    // while earlier runs are claimed and leave the pending set.
    const MAX_CLAIMS = 5;
    const SCAN_PAGE_SIZE = 50;
    // Hard bound on pages per poll: a queue dominated by permanently ineligible
    // runs (locked workspaces, agent-pool outages) must not turn one poll cycle
    // into a full-table scan. Eligible runs beyond the budget wait for the next
    // poll, which resumes from the same cursor position.
    const MAX_SCAN_PAGES = 10;
    const claimedRunIds: string[] = [];
    const claimedWorkspaceIds = new Set<string>();
    let cursorCreatedAt = workerQueueCursor.createdAt;
    let cursorId = workerQueueCursor.id;
    let morePages = true;
    let scannedPages = 0;
    while (claimedRunIds.length < MAX_CLAIMS && morePages && scannedPages < MAX_SCAN_PAGES) {
      scannedPages += 1;
      const pendingRuns = await db.query.runs.findMany({
        where: and(
          eq(runs.status, "pending"),
          cursorId === ""
            ? undefined
            : or(gt(runs.createdAt, cursorCreatedAt), and(eq(runs.createdAt, cursorCreatedAt), gt(runs.id, cursorId))),
        ),
        orderBy: [asc(runs.createdAt), asc(runs.id)],
        limit: SCAN_PAGE_SIZE,
      });
      if (pendingRuns.length === 0) {
        // A complete pass reached the end of the pending set. Wrap so newly
        // queued runs and previously blocked prefixes are eligible next poll.
        workerQueueCursor = { createdAt: 0, id: "" };
        break;
      }
      morePages = pendingRuns.length === SCAN_PAGE_SIZE;

      const ctx = await prefetchQueuePageContext(pendingRuns);

      for (const run of pendingRuns) {
        if (claimedRunIds.length === MAX_CLAIMS) break;
        cursorCreatedAt = run.createdAt;
        cursorId = run.id;
        workerQueueCursor = { createdAt: cursorCreatedAt, id: cursorId };

        const workspace = ctx.workspacesById.get(run.workspaceId);
        const claimWhere = buildRunClaimWhere(run);
        await dispatchQueuedRun(run, workspace, ctx, claimWhere, claimedRunIds, claimedWorkspaceIds);
      }
    }

    return claimedRunIds;
  });
}

/**
 * Apply confirmed runs whose scheduled-at time has arrived.
 * The schedule-apply endpoint only stamps `scheduledAt`; this poller is the
 * single execution path, so a restart never loses a schedule. The
 * interactive apply action and the approval webhook stay independent.
 * Each run is claimed atomically (conditional status update) so overlapping
 * polls or a future multi-worker deployment can never dispatch the same run
 * twice; per-run failures are isolated so one bad apply cannot abort the
 * batch. Gate semantics mirror the auto-apply path: a blocked apply stays
 * confirmed and is retried on the next poll.
 */
type DueScheduledRun = Pick<
  typeof runs.$inferSelect,
  "id" | "workspaceId" | "planOnly" | "savePlan" | "statusTimestamps"
>;
type ScheduledWorkspaceRow = Pick<
  typeof workspaces.$inferSelect,
  "id" | "orgId" | "locked" | "lockedReason" | "executionMode" | "agentPoolId" | "projectId"
>;

async function fetchDueScheduledRuns(now: number): Promise<DueScheduledRun[]> {
  return await db.query.runs.findMany({
    columns: { id: true, workspaceId: true, planOnly: true, savePlan: true, statusTimestamps: true },
    where: and(
      eq(runs.status, "confirmed"),
      isNotNull(runs.scheduledAt),
      sql`${runs.scheduledAt} <= ${now}`,
      eq(runs.planOnly, false),
    ),
    limit: 50,
  });
}

function pruneScheduledBlockReasons(dueIds: ReadonlySet<string>): void {
  for (const key of scheduledBlockReasons.keys()) {
    const runId =
      key.startsWith("scheduled:") || key.startsWith("agent-pool:") || key.startsWith("workspace-lock:")
        ? key.slice(key.indexOf(":") + 1)
        : "";
    if (runId !== "" && !dueIds.has(runId)) scheduledBlockReasons.delete(key);
  }
}

async function fetchScheduledWorkspaces(workspaceIds: string[]): Promise<ScheduledWorkspaceRow[]> {
  return await db.query.workspaces.findMany({
    columns: {
      id: true,
      orgId: true,
      locked: true,
      lockedReason: true,
      executionMode: true,
      agentPoolId: true,
      projectId: true,
    },
    where: inArray(workspaces.id, workspaceIds),
  });
}

async function handleLockedScheduledWorkspace(
  runId: string,
  lockedReason: ScheduledWorkspaceRow["lockedReason"],
): Promise<void> {
  const reason = typeof lockedReason === "string" && lockedReason !== "" ? lockedReason : "locked";
  const key = `scheduled:${runId}`;
  if (scheduledBlockReasons.get(key) !== `workspace-locked:${reason}`) {
    scheduledBlockReasons.set(key, `workspace-locked:${reason}`);
    await writeLog(
      runId,
      "apply",
      `[terrence] Apply is waiting: the workspace is locked (${reason}). Unlock the workspace or cancel this run.`,
    );
  }
}

async function errorLocalModeScheduledRun(run: DueScheduledRun): Promise<void> {
  // Local-execution workspaces never run on the server (issue #567):
  // a confirmed row here predates the creation gate. Error it with
  // an explanation instead of dispatching or leaving it confirmed
  // forever.
  const blocked = await db
    .update(runs)
    .set({
      status: "errored",
      statusTimestamps: { ...(run.statusTimestamps ?? {}), "errored-at": new Date().toISOString() },
    })
    .where(and(eq(runs.id, run.id), eq(runs.status, "confirmed")))
    .returning({ id: runs.id });
  if (blocked.length > 0) {
    await writeLog(
      run.id,
      "apply",
      "[terrence ERROR] Remote runs cannot execute on workspaces with local execution mode. This apply predates local-execution enforcement.",
    );
    queueRunNotification(run.id, "run:errored", "errored");
    void reportRunVcsStatus(run.id, "errored");
  }
}

async function checkScheduledApplyGate(runId: string): Promise<boolean> {
  const gateBlockReason = await applyGateBlockReason(new Date());
  if (gateBlockReason === null) {
    scheduledBlockReasons.delete(`scheduled:${runId}`);
    return false;
  }
  // Log the deferral only when the block reason changes so a closed
  // maintenance window cannot spam the run log on every poll.
  const key = `scheduled:${runId}`;
  if (scheduledBlockReasons.get(key) !== gateBlockReason) {
    scheduledBlockReasons.set(key, gateBlockReason);
    await writeLog(runId, "apply", `[terrence] Scheduled apply blocked: ${gateBlockReason}`);
  }
  return true;
}

async function dispatchAgentScheduledRun(run: DueScheduledRun, workspace: ScheduledWorkspaceRow): Promise<boolean> {
  if (coordinatorWorkerDraining()) return false;
  const pool =
    workspace.agentPoolId === null
      ? undefined
      : await db.query.agentPools.findFirst({ where: eq(agentPools.id, workspace.agentPoolId) });
  if (pool?.orgId !== workspace.orgId || !(await agentPoolAllowsWorkspace(pool, workspace.id, workspace.projectId))) {
    // Persistent pool failures must not spam the run log on every
    // poll; log once per reason like the gate-block path. The run
    // stays confirmed and is retried once the pool is reachable.
    const key = `agent-pool:${run.id}`;
    if (scheduledBlockReasons.get(key) !== "pool-unreachable") {
      scheduledBlockReasons.set(key, "pool-unreachable");
      await writeLog(
        run.id,
        "apply",
        "[terrence ERROR] The configured agent pool is missing or is not allowed to execute this workspace.",
      );
    }
    return false;
  }
  scheduledBlockReasons.delete(`agent-pool:${run.id}`);
  // Claim (confirmed -> apply_queued) and job insert are ONE
  // transaction (kanban t_c5f59537): a crash cannot leave the run
  // apply_queued without a job. Concurrent polls see zero rows. Any
  // failure throws and rolls back the whole transaction; the outer
  // catch keeps the run confirmed for the next poll.
  if (coordinatorWorkerDraining()) return false;
  const job = await db.transaction(async (transaction): Promise<AgentJob | undefined> => {
    const tx = transaction as unknown as typeof db;
    return insertAgentApplyJobTx(tx, run.id, pool.id, run.statusTimestamps);
  });
  if (job === undefined) return false;
  return true;
}

async function dispatchLocalScheduledRun(run: DueScheduledRun): Promise<boolean> {
  if (coordinatorWorkerDraining()) return false;
  // Atomic claim: only the poll that flips confirmed -> apply_queued
  // may dispatch; concurrent polls see zero rows and skip.
  const localReservation = reserveLocalRunExecution(run.id);
  if (!localReservation) return false;
  if (coordinatorWorkerDraining()) {
    releaseLocalRunReservation(run.id);
    return false;
  }
  const claimed = await db
    .update(runs)
    .set({
      status: "apply_queued",
      statusTimestamps: {
        ...(run.statusTimestamps ?? {}),
        "apply-queued-at": new Date().toISOString(),
      },
    })
    .where(and(eq(runs.id, run.id), eq(runs.status, "confirmed")))
    .returning({ id: runs.id });
  if (claimed.length > 0 && coordinatorWorkerDraining()) {
    await db
      .update(runs)
      .set({ status: "confirmed" })
      .where(and(eq(runs.id, run.id), eq(runs.status, "apply_queued")));
    releaseLocalRunReservation(run.id);
    return false;
  }
  if (claimed.length === 0) {
    releaseLocalRunReservation(run.id);
    return false;
  }
  // Fire-and-forget like the manual-apply dispatch: the poll cycle must
  // keep moving; executeApply owns its own lifecycle and errors are
  // logged, with the claim already taken so nothing re-dispatches.
  void executeApply(run.id).catch((error: unknown): void => {
    log.error("Scheduled executeApply failed", { runId: run.id, error });
  });
  return true;
}

async function restoreFailedScheduledRun(runId: string, error: unknown): Promise<void> {
  if (localExecutionLifecycle.hasReservation(runId)) releaseLocalRunReservation(runId);
  log.error("Scheduled apply failed", { runId, error });
  // Keep the run confirmed so a transient failure retries next poll.
  try {
    await db
      .update(runs)
      .set({ status: "confirmed" })
      .where(and(eq(runs.id, runId), eq(runs.status, "apply_queued")));
  } catch (restoreError: unknown) {
    logBestEffortFailure("Failed to restore scheduled run after apply dispatch failure", { runId }, restoreError);
  }
}

async function processDueScheduledRun(
  run: DueScheduledRun,
  workspacesById: ReadonlyMap<string, ScheduledWorkspaceRow>,
): Promise<boolean> {
  if (coordinatorWorkerDraining()) return false;
  if (run.planOnly === true) return false;
  try {
    const workspace = workspacesById.get(run.workspaceId);
    if (workspace === undefined) return false;
    // A lock acquired after the apply was confirmed parks the run
    // silently (issue #575). Log the block throttled like the other
    // deferral reasons instead of parking with no signal.
    if (workspace.locked === true) {
      await handleLockedScheduledWorkspace(run.id, workspace.lockedReason);
      return false;
    }
    if (workspace.executionMode === "local") {
      await errorLocalModeScheduledRun(run);
      return false;
    }
    if (await checkScheduledApplyGate(run.id)) return false;
    if (coordinatorWorkerDraining()) return false;
    if (workspace.executionMode === "agent") {
      return await dispatchAgentScheduledRun(run, workspace);
    }
    return await dispatchLocalScheduledRun(run);
  } catch (error: unknown) {
    await restoreFailedScheduledRun(run.id, error);
    return false;
  }
}

export async function applyDueScheduledRuns(): Promise<string[]> {
  if (isMaintenanceActive()) return [];
  if (coordinatorWorkerDraining()) return [];
  if (isStorageDegraded()) return [];
  const now = Date.now();
  const dueRuns = await fetchDueScheduledRuns(now);
  // Prune block-reason bookkeeping for runs that left the due set (applied,
  // canceled, or rescheduled).
  pruneScheduledBlockReasons(new Set(dueRuns.map((run): string => run.id)));
  const scheduledWorkspaceRows =
    dueRuns.length === 0
      ? []
      : await fetchScheduledWorkspaces([...new Set(dueRuns.map((run): string => run.workspaceId))]);
  const workspacesById = new Map(
    scheduledWorkspaceRows.map((workspace): readonly [string, typeof workspace] => [workspace.id, workspace]),
  );
  const applied: string[] = [];
  for (const run of dueRuns) {
    if (await processDueScheduledRun(run, workspacesById)) applied.push(run.id);
  }
  return applied;
}

/** Latest gate-block reason per scheduled run (avoids per-poll log spam). */
const scheduledBlockReasons = new Map<string, string>();

export function scheduledBlockReasonsForTests(): ReadonlyMap<string, string> {
  return scheduledBlockReasons;
}

export function clearScheduledBlockReasonsForTests(): void {
  scheduledBlockReasons.clear();
}

export function pruneScheduledBlockReasonsForTests(dueIds: ReadonlySet<string>): void {
  pruneScheduledBlockReasons(dueIds);
}

/**
 * Parse a poll-interval override. Invalid, empty, or sub-minimum values
 * fall back to the default so a misconfiguration cannot hot-loop the DB
 * (kanban 3.7 pattern).
 */

/**
 * Run queue poll interval (startWorkerQueue claims pending runs and drains
 * the apply schedule on this cadence). Configurable for low-power homelab
 * installs that want a gentler query load.
 */
const WORKER_POLL_INTERVAL_MS = integerSetting("TERRENCE_WORKER_POLL_MS");

/**
 * Auto-destroy scan cadence, independent of the run-queue poll. The sweep
 * reads all workspaces/runs/finalized states/configurations, so it only
 * makes sense to run it while auto-destroy matters (default 30s, scratch
 * review: full-table sweep per 1.5s tick is O(all history) even with zero
 * workspaces using auto-destroy).
 */
const AUTO_DESTROY_POLL_INTERVAL_MS = integerSetting("TERRENCE_AUTO_DESTROY_POLL_MS");

/**
 * Health-assessment discovery cadence. Assessments become due in minutes to
 * days; discovering them every 1.5s reloads every workspace and organization
 * for nothing. Default 60s (scratch review).
 */
const ASSESSMENT_POLL_INTERVAL_MS = integerSetting("TERRENCE_ASSESSMENT_POLL_MS");
// Once a run execution lease expires, the coordinator rechecks it frequently
// enough that recovery adds at most a small delay beyond the lease TTL without
// burdening the hot 1.5s queue poll.
const RUN_EXECUTION_RECOVERY_POLL_MS = 10_000;

// --- Graceful-drain state (shutdown) ---
// SIGTERM sets the draining flag: the pollers stop claiming new work while
// in-flight executeRun/executeApply/executeAssessment calls finish
// naturally, then the shutdown path checkpoints the DB once idle (or after a
// bounded grace). Startup reconciliation (reconcileInterruptedLocalRuns) is
// the safety net for executions that could NOT finish (SIGKILL, power loss).
/** Stop the coordinator scheduler without putting the process into terminal
 * shutdown. HA lease loss uses this path so a follower can later reacquire
 * leadership and start a fresh scheduler generation. */
export function stopCoordinatorWorkerQueue(): void {
  if (!coordinatorWorkerRunning) return;
  coordinatorWorkerRunning = false;
  coordinatorWorkerGeneration += 1;
}

/** Stop coordinator-owned scheduler work immediately after lease loss.
 *
 * Active Terraform/OpenTofu executions are independently fenced by their
 * run/workspace execution leases. A coordinator handoff alone must not revoke
 * a still-valid run lease; database connectivity loss will self-fence each run
 * through its own renewal watchdog.
 */
export function handleControlPlaneLeadershipLost(): void {
  stopCoordinatorWorkerQueue();
  terminateActiveAssessmentExecutions();
}

/** Test-only visibility for coordinator scheduler ownership. */
export function coordinatorWorkerRunningForTests(): boolean {
  return coordinatorWorkerRunning;
}

/** Test-only state priming without arming scheduler timers. */
export function setCoordinatorWorkerRunningForTests(running: boolean): void {
  coordinatorWorkerRunning = running;
  coordinatorWorkerGeneration += 1;
}

/** Stop all local execution ownership for process shutdown. */
export function stopWorkerQueue(): void {
  stopCoordinatorWorkerQueue();
  stopDurableJobWorker();
  localExecutionLifecycle.stop();
}

/** True during process shutdown or an operator-requested node drain. */
export function workerQueueDraining(): boolean {
  return localExecutionLifecycle.isDraining() || nodeDrainRequested();
}

// Drain completion reads local execution activity through this probe.
registerNodeDrainActivityProbe(
  (): { activeRunExecutions: number; activeAssessments: number; activeDurableJobs: number } => ({
    activeRunExecutions: localExecutionLifecycle.activeRunExecutionCount(),
    activeAssessments: activeAssessmentExecutionIds.size + activeAssessmentClaims,
    activeDurableJobs: activeDurableJobCount(),
  }),
);

function coordinatorWorkerDraining(): boolean {
  return workerQueueDraining() || (haEnabled() && (!coordinatorWorkerRunning || !isControlPlaneCoordinatorLeader()));
}

/**
 * Resolve when every locally executing run/assessment has finished, or after
 * graceMs elapses (returns false). Callers wait on this before checkpointing
 * the DB so no execution can write after the checkpoint.
 */
export async function waitForWorkerDrain(graceMs: number): Promise<boolean> {
  return localExecutionLifecycle.waitForDrain(graceMs);
}

/** Count a local execution so shutdown can wait for it (drain mode). */
async function trackLocalExecution<T>(promise: Promise<T>): Promise<T> {
  return localExecutionLifecycle.trackExecution(promise);
}

export function localRunConcurrencyLimit(): number {
  return localExecutionLifecycle.concurrencyLimit();
}

/** Last lock-blocked log per pending run (issue #575): re-log at most every
 * 5 minutes so the queue poll does not spam. Bounded; stale entries are
 * harmless because run ids are unique (a stale timestamp only triggers a
 * fresh, accurate log if the id ever reappears as pending). */
const planLockLoggedAt = new Map<string, number>();
const PLAN_LOCK_LOG_INTERVAL_MS = 5 * 60 * 1000;

function notePlanLockLogged(runId: string): boolean {
  const now = Date.now();
  const last = planLockLoggedAt.get(runId);
  if (last !== undefined && now - last < PLAN_LOCK_LOG_INTERVAL_MS) return false;
  planLockLoggedAt.set(runId, now);
  if (planLockLoggedAt.size > 2000) {
    const oldest = planLockLoggedAt.keys().next();
    if (!oldest.done) planLockLoggedAt.delete(oldest.value);
  }
  return true;
}

export function clearPlanLockLoggedForTests(): void {
  planLockLoggedAt.clear();
}

/** Local runs waiting for an execution slot: pending runs on non-agent
 * workspaces (issue #632). Best-effort read for the admin UI; the queue
 * poll remains the source of truth for claiming. Null when the read
 * itself fails so the UI omits the metric instead of showing 0 queued. */
export async function localRunQueueDepth(): Promise<number | null> {
  try {
    const [pending, agentWorkspaces] = await Promise.all([
      db.query.runs.findMany({ where: eq(runs.status, "pending"), columns: { workspaceId: true } }),
      db.query.workspaces.findMany({ where: eq(workspaces.executionMode, "agent"), columns: { id: true } }),
    ]);
    const agentIds = new Set(agentWorkspaces.map((workspace): string => workspace.id));
    return pending.filter((run): boolean => !agentIds.has(run.workspaceId)).length;
  } catch (error: unknown) {
    logBestEffortFailure("Local run queue depth read failed", {}, error);
    return null;
  }
}
function reserveLocalRunExecution(runId: string): boolean {
  return localExecutionLifecycle.reserveRun(runId);
}

function releaseLocalRunReservation(runId: string): void {
  localExecutionLifecycle.releaseReservation(runId);
}

async function trackLocalRunExecution<T>(runId: string, work: () => Promise<T>): Promise<T> {
  return localExecutionLifecycle.trackRun(runId, work);
}

export function activeLocalRunExecutionCount(): number {
  return localExecutionLifecycle.activeRunExecutionCount();
}

/**
 * Ephemeral per-run credentials (the reference format run-token model). Runs execute with a
 * local backend, so the CLI never sees the user's credentials file; the run
 * token is delivered through a private CLI config file instead. One token is
 * minted per run and reused across plan and apply; it is revoked when the run
 * reaches a terminal state and expires at most 24h after minting.
 */
type RunTokenState = {
  token: string;
  tfrcPath: string;
  oidc: Partial<Record<"plan" | "apply", Record<string, string>>>;
};
const runTokenCache = new Map<string, RunTokenState>();

async function runTokenStateFor(
  runId: string,
  workspace: Readonly<{ id: string; orgId: string }>,
): Promise<RunTokenState> {
  const cached = runTokenCache.get(runId);
  if (cached !== undefined) {
    if (await exists(cached.tfrcPath)) return cached;
    const tfrcPath = await writeRunCliConfig(runWorkDir(runId), registryHostname(), cached.token);
    const refreshed = { ...cached, tfrcPath };
    runTokenCache.set(runId, refreshed);
    return refreshed;
  }
  const token = await mintRunToken(runId, workspace.id, workspace.orgId);
  const tfrcPath = await writeRunCliConfig(runWorkDir(runId), registryHostname(), token);
  const value: RunTokenState = { token, tfrcPath, oidc: {} };
  runTokenCache.set(runId, value);
  return value;
}

function registryHostname(): string {
  let hostname = "localhost";
  const configured = process.env["PUBLIC_URL"];
  if (typeof configured === "string" && configured !== "") {
    try {
      hostname = new URL(configured).hostname;
    } catch {
      // keep the default
    }
  }
  return hostname;
}

function timeoutSeconds(value: unknown, fallback: number): number {
  // Settings accept unitless seconds; clamp valid values to one minute and 24 hours.
  if (typeof value === "number")
    return Number.isFinite(value) && value > 0 ? Math.min(86_400, Math.max(60, Math.floor(value))) : fallback;
  const match = typeof value === "string" ? /^(\d+(?:\.\d+)?)(s|m|h|d)?$/.exec(value.trim().toLowerCase()) : null;
  if (match === null) return fallback;
  const amount = Number(match[1]);
  const multiplier = match[2] === "d" ? 86_400 : match[2] === "h" ? 3_600 : match[2] === "m" ? 60 : 1;
  return Number.isFinite(amount) && amount > 0
    ? Math.min(86_400, Math.max(60, Math.floor(amount * multiplier)))
    : fallback;
}

async function executionTimeoutMs(phase: "plan" | "apply"): Promise<number> {
  // Fault-injection hook used only by isolated worker subprocess tests. Keep it
  // outside the documented runtime-config surface so production timeout
  // semantics remain the persisted admin settings below.
  if (phase === "apply") {
    const testOverride = Reflect.get(process.env, "TERRENCE_TEST_APPLY_TIMEOUT_MS");
    if (typeof testOverride === "string" && testOverride !== "") {
      const parsed = Number(testOverride);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  const settings = await db.query.adminGeneralSettings.findFirst({
    where: eq(adminGeneralSettings.id, "general"),
    columns: { planTimeout: true, applyTimeout: true },
  });
  const raw = phase === "plan" ? settings?.planTimeout : settings?.applyTimeout;
  const fallback = phase === "plan" ? 7_200 : 86_400;
  return timeoutSeconds(raw, fallback) * 1_000;
}

async function runTerraformEnv(
  runId: string,
  workspace: Readonly<{ id: string; orgId: string; projectId: string | null; name: string }>,
  phase: "plan" | "apply",
  variables: readonly Readonly<{ key: string; value: string; category: string }>[],
): Promise<Record<string, string>> {
  const base = await runTokenStateFor(runId, workspace);
  const existingIdentity = base.oidc[phase];
  if (existingIdentity !== undefined) return { TF_CLI_CONFIG_FILE: base.tfrcPath, ...existingIdentity };
  const oidcConfigured = variables.some(
    (variable) =>
      variable.category === "env" &&
      ((/^TFC_(AWS|GCP|AZURE|VAULT|the cloud platform|KUBERNETES)_PROVIDER_AUTH(?:_|$)/.test(variable.key) &&
        variable.value.trim().toLowerCase() === "true") ||
        (/^TFC_WORKLOAD_IDENTITY_AUDIENCE(?:_|$)/.test(variable.key) && variable.value.trim() !== "")),
  );
  if (!oidcConfigured) {
    base.oidc[phase] = {};
    return { TF_CLI_CONFIG_FILE: base.tfrcPath };
  }
  const [organization, project, settings] = await Promise.all([
    db.query.organizations.findFirst({ where: eq(organizations.id, workspace.orgId) }),
    workspace.projectId === null
      ? Promise.resolve(undefined)
      : db.query.projects.findFirst({ where: eq(projects.id, workspace.projectId) }),
    db.query.adminGeneralSettings.findFirst({ where: eq(adminGeneralSettings.id, "general") }),
  ]);
  const identity =
    organization === undefined
      ? { environment: {}, tokens: [] }
      : await workspaceIdentityEnvironment(
          {
            organizationId: organization.id,
            organizationName: organization.name,
            projectId: workspace.projectId ?? "default",
            projectName: project?.name ?? "Default Project",
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            runId,
            phase,
            ttlSeconds: timeoutSeconds(
              phase === "plan" ? settings?.planTimeout : settings?.applyTimeout,
              phase === "plan" ? 7_200 : 86_400,
            ),
          },
          variables,
          runWorkDir(runId),
        );
  base.oidc[phase] = identity.environment;
  return { TF_CLI_CONFIG_FILE: base.tfrcPath, ...identity.environment };
}

async function cleanupRunToken(runId: string): Promise<void> {
  const cached = runTokenCache.get(runId);
  runTokenCache.delete(runId);
  try {
    await revokeRunTokens(runId);
    await revokeWorkloadIdentityTokens(runId);
  } catch (err: unknown) {
    log.error(`Failed to revoke run tokens for ${runId}`, { error: err instanceof Error ? err.message : String(err) });
  }
  if (cached !== undefined) {
    try {
      await rm(cached.tfrcPath, { force: true });
    } catch {
      // best-effort: the run dir is removed anyway
    }
  }
}

/**
 * Startup reconciliation for runs interrupted by a process restart (SIGKILL,
 * power loss, crash). Local executions die with the process, but their runs
 * keep transient statuses that block the workspace queue forever.
 *
 * Execution states are NEVER resumed automatically: we do not know how far a
 * plan/apply got. States in which no side effect can have fired (archive
 * fetch, queueing) are requeued to pending; everything after pre-plan tasks
 * began is errored with an explanatory log line — applies in particular are
 * never replayed. Agent-mode workspaces are skipped entirely:
 * recoverStaleAgentJobs owns those transitions via heartbeat leases.
 */
const REQUEUE_AFTER_RESTART = new Set(["fetching", "fetching_completed", "queuing", "plan_queued"]);
const ERROR_AFTER_RESTART = new Set([
  "pre_plan_running",
  "pre_plan_completed",
  "planning",
  "cost_estimating",
  "cost_estimated",
  "policy_checking",
  "policy_override",
  "policy_checked",
  "post_plan_running",
  "post_plan_completed",
  "apply_queued",
  "applying",
]);

function reclaimableRunExecutionCondition(databaseNow: number): SQL {
  const condition = or(
    and(isNull(runs.executionOwnerNodeId), isNull(runs.executionOwnerInstanceId)),
    and(
      isNotNull(runs.executionOwnerNodeId),
      isNotNull(runs.executionOwnerInstanceId),
      isNotNull(runs.executionLeaseExpiresAt),
      lte(runs.executionLeaseExpiresAt, databaseNow),
    ),
  );
  if (condition === undefined) throw new Error("Reclaimable execution condition unexpectedly resolved empty");
  return condition;
}

async function pruneInterruptedApplyRecovery(): Promise<void> {
  const retentionMs = integerSetting("TERRENCE_RECOVERY_RETENTION_MS");
  const cutoff = Date.now() - retentionMs;
  type CleanupEntry = Readonly<{ name: string; isDirectory(): boolean }>;
  const readCleanupEntries = async (root: string, message: string): Promise<readonly CleanupEntry[] | null> => {
    try {
      return await readdir(root, { withFileTypes: true, encoding: "utf8" });
    } catch (error: unknown) {
      if (!isMissingFileError(error)) logBestEffortFailure(message, { root }, error);
      return null;
    }
  };
  const pruneSavedPlans = async (kind: "saved-plans" | "native-policy"): Promise<void> => {
    const root = join(storageDir, kind);
    const entries = await readCleanupEntries(root, "Could not scan saved-plan cleanup directory");
    if (entries === null) return;
    await Promise.all(
      entries
        .filter((entry): boolean => entry.isDirectory())
        .map(async (entry): Promise<void> => {
          const path = join(root, entry.name);
          try {
            if ((await stat(path)).mtimeMs >= cutoff) return;
            const run = await db.query.runs.findFirst({ where: eq(runs.id, entry.name), columns: { status: true } });
            if (run !== undefined && !FINAL_RUN_STATUSES.includes(run.status)) return;
            await cleanupSavedPlan(entry.name);
          } catch (error: unknown) {
            if (!isMissingFileError(error)) logBestEffortFailure("Could not prune saved plan", { path }, error);
          }
        }),
    );
  };
  // Issue #761: keep every unpromoted capture until an operator can inspect
  // it. A successful promotion retains the bytes and manifest as audit
  // evidence for the configured recovery retention window, then removes the
  // whole capture during a later startup sweep. An in-progress
  // promotion is never pruned.
  const recoveryRoot = join(storageDir, "recovery");
  const recoveryEntries = await readCleanupEntries(recoveryRoot, "Could not scan recovery cleanup directory");
  if (recoveryEntries !== null) {
    await Promise.all(
      recoveryEntries
        .filter((entry): boolean => entry.isDirectory())
        .map(async (entry): Promise<void> => {
          const path = join(recoveryRoot, entry.name);
          const promoted = join(path, RECOVERY_PROMOTED_FILENAME);
          const promoting = join(path, RECOVERY_PROMOTION_LOCK_FILENAME);
          try {
            const [promotedStat, promotingStat] = await Promise.all([
              stat(promoted).catch((): null => null),
              stat(promoting).catch((): null => null),
            ]);
            if (promotedStat === null || promotingStat !== null || promotedStat.mtimeMs >= cutoff) return;
            await rm(path, { recursive: true, force: true });
          } catch (error: unknown) {
            if (!isMissingFileError(error))
              logBestEffortFailure("Could not prune promoted recovery evidence", { path }, error);
          }
        }),
    );
  }
  await pruneSavedPlans("saved-plans");
  await pruneSavedPlans("native-policy");
}

type InterruptedRunCandidate = Pick<typeof runs.$inferSelect, "id" | "workspaceId" | "status" | "statusTimestamps">;

async function fetchInterruptedRunCandidates(): Promise<{
  candidates: InterruptedRunCandidate[];
  agentWorkspaceIds: ReadonlySet<string>;
  pendingAt: string;
}> {
  await pruneInterruptedApplyRecovery();
  // Issue #579: adopt or drop markerless/staging recovery leftovers before
  // new captures land, so an unverified partial can never sit beside (or be
  // mistaken for) a complete copy.
  await sweepIncompleteRecoveryCopies(storageDir);
  const pendingAt = new Date().toISOString();
  const candidates = await db.query.runs.findMany({
    where: or(inArray(runs.status, [...REQUEUE_AFTER_RESTART]), inArray(runs.status, [...ERROR_AFTER_RESTART])),
    columns: { id: true, workspaceId: true, status: true, statusTimestamps: true },
  });

  const workspaceIds = [...new Set(candidates.map((run): string => run.workspaceId))];
  const agentWorkspaceIds =
    workspaceIds.length === 0
      ? new Set<string>()
      : new Set(
          (
            await db.query.workspaces.findMany({
              where: inArray(workspaces.id, workspaceIds),
              columns: { id: true, executionMode: true },
            })
          )
            .filter((ws): boolean => ws.executionMode === "agent")
            .map((ws): string => ws.id),
        );
  return { candidates, agentWorkspaceIds, pendingAt };
}

async function requeueInterruptedRun(run: InterruptedRunCandidate, pendingAt: string): Promise<boolean> {
  const updated = await db
    .update(runs)
    .set({
      status: "pending",
      statusTimestamps: { ...(run.statusTimestamps ?? {}), "pending-at": pendingAt },
    })
    .where(runExecutionFenceCondition(run.id, and(eq(runs.id, run.id), eq(runs.status, run.status))))
    .returning({ id: runs.id });
  if (updated.length === 0) return false;
  await writeLog(
    run.id,
    "plan",
    "[terrence] Run requeued: the Terrence process restarted before this run's plan began.",
  );
  return true;
}

function interruptedRunErrorMessage(
  status: string,
  capturedPartialState: boolean,
): { message: string; applySide: boolean } {
  const applySide = status === "apply_queued" || status === "applying";
  const message = applySide
    ? status === "applying"
      ? `Terrence restarted during apply; infrastructure state may be partially changed. This run was NOT re-executed automatically.${capturedPartialState ? " A durable recovery copy was captured: fetch it from GET /api/v2/runs/:run_id/recovery-state or the run page Recover action. The copy is kept until it is recovered." : " No local state file was available to capture."}`
      : "Terrence restarted before this apply began; the run was confirmed but never executed. Discard it or start a new run."
    : status === "pre_plan_running" || status === "pre_plan_completed"
      ? "Terrence restarted while running pre-plan tasks, which may already have executed. This run was marked errored."
      : "Terrence restarted during the plan phase. This run was marked errored.";
  return { message, applySide };
}

async function captureInterruptedApplyPartial(runId: string): Promise<{ captured: boolean; captureFailed: boolean }> {
  try {
    const captured = await captureInterruptedApplyState(storageDir, runId, runWorkDir(runId));
    return { captured, captureFailed: false };
  } catch (error: unknown) {
    // Issue #579: a state file existed but could not be captured
    // intact. The work directory is preserved below for manual
    // recovery instead of deleting the only source.
    logBestEffortFailure("Could not capture state after interrupted apply", { runId }, error);
    return { captured: false, captureFailed: true };
  }
}

async function cleanupReconciledRunWorkDir(runId: string, recoveryCaptureFailed: boolean): Promise<void> {
  try {
    if (recoveryCaptureFailed) {
      await writeLog(
        runId,
        "apply",
        `[terrence ERROR] Recovery copy failed; the run work directory was preserved at ${runWorkDir(runId)} for manual recovery.`,
      );
    } else if (runSandbox !== null) await removeSandboxWorkDir(runId);
    else await rm(runWorkDir(runId), { recursive: true, force: true });
  } catch (error: unknown) {
    logBestEffortFailure("Startup reconciliation workdir cleanup failed", { runId }, error);
    scheduleRunWorkDirCleanup(runId);
  }
}

async function errorInterruptedRun(run: InterruptedRunCandidate): Promise<void> {
  let capturedPartialState = false;
  let recoveryCaptureFailed = false;
  if (run.status === "applying") {
    const capture = await captureInterruptedApplyPartial(run.id);
    capturedPartialState = capture.captured;
    recoveryCaptureFailed = capture.captureFailed;
  }
  const { message, applySide } = interruptedRunErrorMessage(run.status, capturedPartialState);
  await writeLog(run.id, applySide ? "apply" : "plan", `[terrence ERROR] ${message}`);
  // Mirrors the executeRun/executeApply error path: publishes the
  // transition, reports VCS status, revokes the run token, notifies.
  await updateRunStatus(run.id, "errored");
  if (applySide) await releaseRunWorkspaceLock(run.workspaceId, run.id);
  await cleanupReconciledRunWorkDir(run.id, recoveryCaptureFailed);
}

async function reportReconciliationFailure(runId: string, error: unknown): Promise<void> {
  const detail = error instanceof Error ? error.message : String(error);
  try {
    await writeLog(runId, "plan", `[terrence ERROR] Startup reconciliation failed for run ${runId}: ${detail}`);
  } catch (logError: unknown) {
    logBestEffortFailure("Could not persist startup reconciliation failure", { runId }, logError);
  }
  log.error(`Startup reconciliation failed for run ${runId}`, { runId, error: detail });
}

async function reconcileInterruptedRun(
  run: InterruptedRunCandidate,
  agentWorkspaceIds: ReadonlySet<string>,
  pendingAt: string,
): Promise<"requeued" | "errored" | "skipped"> {
  // Agent-mode runs are owned by recoverStaleAgentJobs; only running local
  // (or workspace-deleted, which can never execute again) runs are
  // reconciled here.
  if (agentWorkspaceIds.has(run.workspaceId)) return "skipped";
  const phase = run.status === "apply_queued" || run.status === "applying" ? "apply" : "plan";
  try {
    return await withRunExecutionLease(
      run.id,
      phase,
      { onLeaseLost: (): void => undefined },
      async (): Promise<"requeued" | "errored" | "skipped"> => {
        if (REQUEUE_AFTER_RESTART.has(run.status)) {
          return (await requeueInterruptedRun(run, pendingAt)) ? "requeued" : "skipped";
        }
        await errorInterruptedRun(run);
        return "errored";
      },
    );
  } catch (error: unknown) {
    // A still-live lease is authoritative even if another coordinator has
    // already been elected. Recovery waits until PostgreSQL says it expired.
    if (error instanceof RunExecutionLeaseUnavailableError) return "skipped";
    // One bad transition or CAS race must not abort the whole startup
    // reconciliation; log and continue to the next interrupted run.
    await reportReconciliationFailure(run.id, error);
    return "skipped";
  }
}

async function rearmOrphanedApply(
  runId: string,
  workspaceId: string,
  orphanAgentWorkspaceIds: ReadonlySet<string>,
  databaseNow: number,
): Promise<boolean> {
  if (orphanAgentWorkspaceIds.has(workspaceId)) return false;
  try {
    const rearmedRows = await db
      .update(runs)
      .set({ scheduledAt: Date.now() })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.status, "confirmed"),
          isNull(runs.scheduledAt),
          reclaimableRunExecutionCondition(databaseNow),
        ),
      )
      .returning({ id: runs.id });
    if (rearmedRows.length === 0) return false;
    await writeLog(
      runId,
      "apply",
      "[terrence] Run re-armed: the Terrence process restarted after apply was confirmed but before dispatch. The scheduled-apply poller will dispatch it.",
    );
    return true;
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    logBestEffortFailure("Startup reconciliation failed to re-arm orphaned apply", { runId }, detail);
    return false;
  }
}

async function rearmOrphanedApplies(): Promise<number> {
  // Orphaned manual-apply dispatches (issue #572): the apply route writes
  // confirmed with scheduledAt null and dispatches fire-and-forget. A crash
  // in between leaves a resting state that no poller selects
  // (applyDueScheduledRuns requires scheduledAt) yet still blocks the
  // workspace queue. At boot no dispatcher can be alive, so re-arm these
  // for the scheduled-apply poller by stamping scheduledAt now. The
  // poller's atomic confirmed -> apply_queued claim keeps this safe
  // against double dispatch, and agent-mode runs stay with
  // recoverStaleAgentJobs.
  let rearmed = 0;
  const databaseNow = await databaseCurrentTimeMs();
  const orphanedApplies = await db.query.runs.findMany({
    where: and(
      eq(runs.status, "confirmed"),
      isNull(runs.scheduledAt),
      eq(runs.planOnly, false),
      reclaimableRunExecutionCondition(databaseNow),
    ),
    columns: { id: true, workspaceId: true },
  });
  if (orphanedApplies.length === 0) return rearmed;
  const orphanWorkspaceIds = [...new Set(orphanedApplies.map((run): string => run.workspaceId))];
  const orphanWorkspaces = await db.query.workspaces.findMany({
    where: inArray(workspaces.id, orphanWorkspaceIds),
    columns: { id: true, executionMode: true },
  });
  const orphanAgentWorkspaceIds = new Set(
    orphanWorkspaces.filter((ws): boolean => ws.executionMode === "agent").map((ws): string => ws.id),
  );
  for (const run of orphanedApplies) {
    if (await rearmOrphanedApply(run.id, run.workspaceId, orphanAgentWorkspaceIds, databaseNow)) rearmed += 1;
  }
  return rearmed;
}

async function errorInterruptedAssessment(assessmentId: string): Promise<boolean> {
  const updated = await db
    .update(assessmentResults)
    .set({
      status: "errored",
      errorMessage: "Terrence was interrupted during this health assessment",
      completedAt: Date.now(),
    })
    .where(and(eq(assessmentResults.id, assessmentId), eq(assessmentResults.status, "running")))
    .returning({ id: assessmentResults.id });
  if (updated.length === 0) return false;
  try {
    if (runSandbox !== null) {
      await removeSandboxWorkDir(`assessment-${assessmentId}`);
    } else {
      await rm(join(tmpdir(), "terrence", "assessments", assessmentId), { recursive: true, force: true });
    }
  } catch (error: unknown) {
    logBestEffortFailure("Startup assessment workdir cleanup failed", { assessmentResultId: assessmentId }, error);
  }
  return true;
}

async function errorInterruptedAssessments(): Promise<number> {
  // This runs on process startup and on every coordinator acquisition before
  // the scheduler starts. Any assessment left running by the previous owner
  // is errored before pollAssessmentQueue can count it against concurrency.
  // The next discovery cycle creates a fresh pending result.
  const runningAssessments = await db.query.assessmentResults.findMany({
    where: eq(assessmentResults.status, "running"),
    columns: { id: true },
  });
  let assessmentsErrored = 0;
  for (const assessment of runningAssessments) {
    if (await errorInterruptedAssessment(assessment.id)) assessmentsErrored += 1;
  }
  return assessmentsErrored;
}

async function reconcileTerminalRunWorkspaceLockPage(
  heldLocks: readonly Readonly<{ id: string; lockOwnerId: string | null }>[],
  currentNow: number,
): Promise<number> {
  const ownerIds = [
    ...new Set(
      heldLocks.map((workspace): string | null => workspace.lockOwnerId).filter((id): id is string => id !== null),
    ),
  ];
  if (ownerIds.length === 0) return 0;
  const ownerRuns = await db.query.runs.findMany({
    where: inArray(runs.id, ownerIds),
    columns: {
      id: true,
      workspaceId: true,
      status: true,
      executionOwnerNodeId: true,
      executionOwnerInstanceId: true,
      executionLeaseExpiresAt: true,
    },
  });
  const runsById = new Map(ownerRuns.map((run): [string, (typeof ownerRuns)[number]] => [run.id, run]));
  let released = 0;
  for (const held of heldLocks) {
    if (held.lockOwnerId === null) continue;
    const run = runsById.get(held.lockOwnerId);
    if (run === undefined || run.workspaceId !== held.id || !isTerminalRunStatus(run.status)) continue;
    const liveExecution =
      run.executionOwnerNodeId !== null &&
      run.executionOwnerInstanceId !== null &&
      run.executionLeaseExpiresAt !== null &&
      run.executionLeaseExpiresAt > currentNow;
    if (liveExecution) continue;

    const updated = await db
      .update(workspaces)
      .set({ locked: false, lockedReason: null, lockOwnerType: null, lockOwnerId: null, lockedAt: null })
      .where(
        and(
          eq(workspaces.id, held.id),
          eq(workspaces.locked, true),
          eq(workspaces.lockOwnerType, "run"),
          eq(workspaces.lockOwnerId, run.id),
        ),
      )
      .returning({ id: workspaces.id });
    released += updated.length;
  }
  return released;
}
async function reconcileTerminalRunWorkspaceLocks(databaseNow?: number): Promise<number> {
  const currentNow = databaseNow ?? (await databaseCurrentTimeMs());
  let cursor: string | undefined;
  let released = 0;
  for (;;) {
    const heldLocks = await db.query.workspaces.findMany({
      where: and(
        eq(workspaces.locked, true),
        eq(workspaces.lockOwnerType, "run"),
        isNotNull(workspaces.lockOwnerId),
        cursor === undefined ? undefined : gt(workspaces.id, cursor),
      ),
      columns: { id: true, lockOwnerId: true },
      orderBy: [asc(workspaces.id)],
      limit: 500,
    });
    const tail = heldLocks.at(-1);
    if (tail === undefined) break;
    cursor = tail.id;
    released += await reconcileTerminalRunWorkspaceLockPage(heldLocks, currentNow);
    if (heldLocks.length < 500) break;
  }
  return released;
}
export async function reconcileInterruptedLocalRuns(): Promise<{
  requeued: number;
  errored: number;
  assessmentsErrored: number;
  rearmed: number;
}> {
  const fetched = await fetchInterruptedRunCandidates();
  const candidates = fetched.candidates;
  const agentWorkspaceIds = fetched.agentWorkspaceIds;
  const pendingAt = fetched.pendingAt;

  let requeued = 0;
  let errored = 0;
  for (const run of candidates) {
    const outcome = await reconcileInterruptedRun(run, agentWorkspaceIds, pendingAt);
    if (outcome === "requeued") requeued += 1;
    else if (outcome === "errored") errored += 1;
  }

  const rearmed = await rearmOrphanedApplies();
  const assessmentsErrored = await errorInterruptedAssessments();
  await reconcileTerminalRunWorkspaceLocks();

  return { requeued, errored, assessmentsErrored, rearmed };
}

/** Recover only executions whose explicit database lease has expired.
 *
 * Unlike startup reconciliation, this recurring HA pass never treats an
 * unowned transient status as an orphan: that could be the normal small window
 * between scheduler claim and executeRun()/executeApply() acquiring its lease.
 */
export async function reconcileExpiredLocalRunExecutions(): Promise<{
  requeued: number;
  errored: number;
  rearmed: number;
}> {
  const databaseNow = await databaseCurrentTimeMs();
  const interruptedStatuses = [...REQUEUE_AFTER_RESTART, ...ERROR_AFTER_RESTART];
  const candidates = await db.query.runs.findMany({
    where: and(
      isNotNull(runs.executionOwnerNodeId),
      isNotNull(runs.executionOwnerInstanceId),
      isNotNull(runs.executionLeaseExpiresAt),
      lte(runs.executionLeaseExpiresAt, databaseNow),
    ),
    columns: {
      id: true,
      workspaceId: true,
      status: true,
      statusTimestamps: true,
      scheduledAt: true,
      planOnly: true,
    },
  });
  await reconcileTerminalRunWorkspaceLocks(databaseNow);
  if (candidates.length === 0) return { requeued: 0, errored: 0, rearmed: 0 };

  const workspaceIds = [...new Set(candidates.map((run): string => run.workspaceId))];
  const agentWorkspaceIds = new Set(
    (
      await db.query.workspaces.findMany({
        where: inArray(workspaces.id, workspaceIds),
        columns: { id: true, executionMode: true },
      })
    )
      .filter((workspace): boolean => workspace.executionMode === "agent")
      .map((workspace): string => workspace.id),
  );

  const pendingAt = new Date().toISOString();
  let requeued = 0;
  let errored = 0;
  let rearmed = 0;
  for (const run of candidates) {
    if (agentWorkspaceIds.has(run.workspaceId)) continue;

    if (interruptedStatuses.includes(run.status)) {
      const outcome = await reconcileInterruptedRun(run, agentWorkspaceIds, pendingAt);
      if (outcome === "requeued") requeued += 1;
      else if (outcome === "errored") errored += 1;
      continue;
    }

    if (run.status === "confirmed" && run.scheduledAt === null && run.planOnly === false) {
      if (await rearmOrphanedApply(run.id, run.workspaceId, agentWorkspaceIds, databaseNow)) rearmed += 1;
    }

    // Resting/final rows can retain expired ownership if a process dies after
    // its authoritative commit but before the normal finally-release. Clear
    // that exact old generation so diagnostics do not accumulate stale owners.
    await clearExpiredRunExecutionLease(run.id, databaseNow);
  }
  return { requeued, errored, rearmed };
}

/** Start HA-safe, individually leased durable jobs on this replica. */
export function startDurableWorkerQueue(): void {
  if (envFlag("TERRENCE_DISABLE_WORKER") || durableWorkerQueueStarted) return;
  durableWorkerQueueStarted = true;
  // A previous release or an operator action can leave a committed outbox
  // row without its companion durable job. Repair those boundedly before the
  // normal lease poll starts; a current transaction always writes both rows.
  void repairOutboxJobs().catch((error: unknown): void => {
    log.error("Outbox repair failed", { error: String(error) });
  });
  startDurableJobWorker({
    "module-test": runModuleTestJob,
    "stack-configuration": runStackConfigurationJob,
    "stack-deployment": runStackDeploymentJob,
    "explorer-inventory": runExplorerInventoryJob,
    "explorer-catalog": runExplorerCatalogJob,
    "plan-explanation": runPlanExplanationJob,
    "vcs-webhook": handleVcsWebhookJob,
    "outbox-delivery": handleOutboxDeliveryJob,
  });
}

/** Start one generation of scheduler/discovery work owned by the coordinator. */
export function startCoordinatorWorkerQueue(): void {
  // Off switch for benchmarks/tests that must run in a process with no
  // background DB activity (the polling loop otherwise injects queries).
  if (envFlag("TERRENCE_DISABLE_WORKER")) return;
  if (coordinatorWorkerRunning || workerQueueDraining()) return;
  coordinatorWorkerRunning = true;
  coordinatorWorkerGeneration += 1;
  const generation = coordinatorWorkerGeneration;

  const generationActive = (): boolean =>
    coordinatorWorkerRunning && coordinatorWorkerGeneration === generation && !workerQueueDraining();

  const arm = (cycle: () => Promise<void>, interval: number): void => {
    if (!generationActive()) return;
    const timer = setTimeout((): void => {
      if (generationActive()) void cycle();
    }, jitteredPollDelay(interval));
    timer.unref?.();
  };

  const fastCycle = async (): Promise<void> => {
    if (!generationActive()) return;
    const pollCycleStarted = Date.now();
    workerPollStarted();
    try {
      // Each poller catches its own failures: one broken poller (schema
      // drift, transient DB error) must never reject the shared Promise.all
      // and starve the run queue alongside it. Outcome timings feed the
      // /metrics worker gauges.
      const pollers: readonly (readonly [string, Promise<unknown>])[] = [
        ["pollWorkerQueue", pollWorkerQueue()],
        ["applyDueScheduledRuns", applyDueScheduledRuns()],
      ];
      await Promise.all(
        pollers.map(async ([name, poller]): Promise<unknown> => {
          const started = Date.now();
          return poller
            .then((result: unknown): unknown => {
              workerPollerFinished(name, true, started);
              return result;
            })
            .catch((error: unknown): void => {
              workerPollerFinished(name, false, started);
              log.error("Queue poller failed", { error });
            });
        }),
      );
      workerPollFinished(true, pollCycleStarted);
    } catch (err: unknown) {
      log.error("Queue error", { error: err });
      workerPollFinished(false, pollCycleStarted);
    } finally {
      arm(fastCycle, WORKER_POLL_INTERVAL_MS);
    }
  };

  const slowCycle = (name: string, poller: () => Promise<unknown>, interval: number): void => {
    const cycle = async (): Promise<void> => {
      if (!generationActive()) return;
      const started = Date.now();
      try {
        await poller();
        workerPollerFinished(name, true, started);
      } catch (error: unknown) {
        workerPollerFinished(name, false, started);
        log.error("Queue poller failed", { error });
      } finally {
        arm(cycle, interval);
      }
    };
    void cycle();
  };

  void fastCycle();
  // Auto-destroy and assessment discovery run on their own slow cadences:
  // the fast poll must not sweep full tables on every 1.5s tick.
  slowCycle(
    "enqueueDueAutoDestroyRuns",
    async (): Promise<unknown> => enqueueDueAutoDestroyRuns(),
    AUTO_DESTROY_POLL_INTERVAL_MS,
  );
  slowCycle(
    "enqueueDueAssessments",
    async (): Promise<void> => {
      try {
        await enqueueDueAssessments();
      } finally {
        // Discovery failures must not strand already-pending assessments:
        // the claim pass runs regardless, and the discovery error still
        // surfaces to slowCycle's catch for logging + metrics.
        await pollAssessmentQueue();
      }
    },
    ASSESSMENT_POLL_INTERVAL_MS,
  );
  slowCycle(
    "reconcileExpiredLocalRunExecutions",
    async (): Promise<unknown> => reconcileExpiredLocalRunExecutions(),
    RUN_EXECUTION_RECOVERY_POLL_MS,
  );
  // Forwarded agent requests (which may carry credentials) are purged after
  // their retention window so the table cannot grow unbounded and stale
  // pre-completion rows do not persist sensitive headers indefinitely.
  slowCycle(
    "purgeExpiredForwardedRequests",
    async (): Promise<unknown> => purgeExpiredForwardedRequests(),
    60 * 60 * 1000,
  );
  slowCycle("pruneControlEvents", async (): Promise<unknown> => pruneControlEvents(), 60 * 60 * 1000);
}

/** Single-node compatibility: both worker classes remain local to one process. */
export function startWorkerQueue(): void {
  startDurableWorkerQueue();
  startCoordinatorWorkerQueue();
}
