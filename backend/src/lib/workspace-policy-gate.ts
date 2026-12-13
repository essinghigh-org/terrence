import { createHash } from "node:crypto";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { db } from "../db";
import type { DeepReadonly } from "./types";
import { logs, type policies, policyChecks, policySetParameters, type policySets } from "../db/schema";
import { resolveWorkspacePolicySets } from "./policy-set-scope";
import { policiesForSets } from "./policy-membership";
import { getPolicyEnforcementSettings, type PolicyEnforcementSettings } from "./policy-enforcement";
import { newResourceId } from "./resource-id";
import { nativePolicySnapshotInfo, nativeAdmissionError, type NativeSnapshotInfo } from "./tfpolicy-native";

type Database = Readonly<typeof db>;
type Workspace = Readonly<{ id: string; orgId: string }>;
type Check = DeepReadonly<typeof policyChecks.$inferSelect>;
const CHECKPOINT = "policy-evaluation-checkpoint";

/** A valid denial may be advisory or overridable. Failure to evaluate never is. */
export function policyFailureIsOverridable(
  policy: Readonly<{ enforcementLevel: string }>,
  policySet: Readonly<{ kind: string; overridable: boolean | null }> | undefined,
): boolean {
  return (
    ["opa", "sentinel"].includes(policySet?.kind ?? "") &&
    ["mandatory", "hard-mandatory", "soft-mandatory"].includes(policy.enforcementLevel) &&
    (policySet?.overridable === true ||
      (policySet?.kind === "sentinel" && policy.enforcementLevel === "soft-mandatory"))
  );
}

export function isPolicyEvaluationCheckpoint(
  check: Readonly<{
    policyId: string | null;
    policySetId: string | null;
    result: Readonly<Record<string, unknown>> | null;
  }>,
): boolean {
  return check.policyId === null && check.policySetId === null && check.result?.[CHECKPOINT] === true;
}

export type WorkspacePolicySnapshot = {
  fingerprint: string;
  sets: (typeof policySets.$inferSelect)[];
  policies: (typeof policies.$inferSelect)[];
  parameters: (typeof policySetParameters.$inferSelect)[];
  enforcement: PolicyEnforcementSettings;
  disabledSets: (typeof policySets.$inferSelect)[];
  nativeInfo?: NativeSnapshotInfo;
};

export async function loadWorkspacePolicySnapshot(
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- Drizzle clients are stateful.
  database: Database,
  workspace: Workspace,
): Promise<WorkspacePolicySnapshot> {
  const sets = await resolveWorkspacePolicySets(database, workspace.id, workspace.orgId);
  const ids = sets.map((set) => set.id);
  const [policyRows, parameters, enforcement] = await Promise.all([
    policiesForSets(database, ids, workspace.orgId),
    ids.length === 0
      ? []
      : database.query.policySetParameters.findMany({ where: inArray(policySetParameters.policySetId, ids) }),
    getPolicyEnforcementSettings(database),
  ]);
  sets.sort((a, b) => a.id.localeCompare(b.id));
  // Preserve the order of old single-set snapshots. Each additional membership
  // contributes its own set ID to the fingerprint, even with identical source.
  policyRows.sort((a, b) => a.id.localeCompare(b.id) || a.policySetId.localeCompare(b.policySetId));
  parameters.sort((a, b) => a.id.localeCompare(b.id));
  const enabledSets = sets.filter((set) =>
    set.kind === "opa" ? enforcement.opa : set.kind === "sentinel" ? enforcement.sentinel : true,
  );
  const enabledIds = new Set(enabledSets.map((set) => set.id));
  const nativeInfo = await nativePolicySnapshotInfo(database, enabledSets);
  // Hash persisted source, tool versions, override permissions, parameters and scope.
  // Never persist the parameter values in a public policy-check result.
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        sets,
        policies: policyRows,
        parameters,
        enforcement,
        ...(nativeInfo === undefined ? {} : { nativeInfo }),
      }),
    )
    .digest("hex");
  return {
    fingerprint,
    sets: enabledSets,
    policies: policyRows.filter((policy) => enabledIds.has(policy.policySetId)),
    parameters,
    enforcement,
    disabledSets: sets.filter((set) => !enabledIds.has(set.id)),
    ...(nativeInfo === undefined ? {} : { nativeInfo }),
  };
}

export type WorkspacePolicyEvaluation = Readonly<{ id: string; snapshot: WorkspacePolicySnapshot }>;

function unsupportedRuntimeError(
  snapshot: DeepReadonly<WorkspacePolicySnapshot>,
  nativeSupported = false,
): string | null {
  const unsupported = snapshot.sets.find(
    (set) => !["opa", "sentinel"].includes(set.kind) && !(nativeSupported && set.kind === "tfpolicy"),
  );
  return unsupported === undefined
    ? null
    : `${unsupported.kind} policy set ${unsupported.name} (${unsupported.id}) cannot be evaluated because the ${unsupported.kind} runtime is not supported`;
}

/** Reject unsupported native policy execution before preparing source, releasing
 * credentials, or starting an engine. Completion/apply checks remain necessary
 * because policy scope can change while a plan is running. */
export async function workspacePolicyPlanningError(
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- Drizzle clients are stateful.
  database: Database,
  workspace: Workspace,
  nativeSupported = false,
): Promise<string | null> {
  try {
    const reason = unsupportedRuntimeError(await loadWorkspacePolicySnapshot(database, workspace), nativeSupported);
    return reason === null ? null : `Plan blocked: ${reason}`;
  } catch (error: unknown) {
    return `Plan blocked: policy configuration could not be verified: ${error instanceof Error ? error.message : "unknown error"}`;
  }
}

export async function captureWorkspacePolicyEvaluation(
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- Drizzle clients are stateful.
  database: Database,
  workspace: Workspace,
  runId: string,
  dispatchKey?: string,
): Promise<WorkspacePolicyEvaluation> {
  const snapshot = await loadWorkspacePolicySnapshot(database, workspace);
  const id = newResourceId("pchk");
  const previous = await latestWorkspacePolicyEvaluation(database, runId);
  const createdAt = Math.max(Date.now(), (previous?.createdAt ?? 0) + 1);
  await database.insert(policyChecks).values({
    id,
    runId,
    status: "pending",
    result: {
      [CHECKPOINT]: true,
      fingerprint: snapshot.fingerprint,
      enforcementRevision: snapshot.enforcement.revision,
      ...(dispatchKey === undefined ? {} : { dispatchKey }),
    },
    createdAt,
  });
  if (snapshot.disabledSets.length > 0)
    await database.insert(logs).values({
      id: newResourceId("log"),
      runId,
      phase: "plan",
      createdAt: Date.now(),
      outputText: `[terrence] Policy enforcement intentionally disabled by administrator at revision ${snapshot.enforcement.revision}: ${snapshot.disabledSets.map((set) => `${set.kind}:${set.id}`).join(", ")}.`,
    });
  return { id, snapshot };
}

async function runChecks(
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- Drizzle clients are stateful.
  database: Database,
  runId: string,
  checkpointsOnly = false,
): Promise<readonly Check[]> {
  return await database.query.policyChecks.findMany({
    where: and(
      eq(policyChecks.runId, runId),
      checkpointsOnly ? isNull(policyChecks.policyId) : undefined,
      checkpointsOnly ? isNull(policyChecks.policySetId) : undefined,
    ),
    orderBy: [desc(policyChecks.createdAt), desc(policyChecks.id)],
  });
}

export async function latestWorkspacePolicyEvaluation(
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- Drizzle clients are stateful.
  database: Database,
  runId: string,
): Promise<Check | undefined> {
  // Skip engine output when only the checkpoint is needed. Rows with deleted
  // foreign keys can also have two null IDs, so still require the marker.
  return (await runChecks(database, runId, true)).find(isPolicyEvaluationCheckpoint);
}

export async function completeWorkspacePolicyEvaluation(
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- Drizzle clients are stateful.
  database: Database,
  workspace: Workspace,
  evaluation: Readonly<{ id: string; fingerprint: string }>,
): Promise<boolean> {
  const current = await loadWorkspacePolicySnapshot(database, workspace);
  const unchanged = current.fingerprint === evaluation.fingerprint;
  await database
    .update(policyChecks)
    .set({ status: unchanged ? "passed" : "errored" })
    .where(eq(policyChecks.id, evaluation.id));
  return unchanged;
}

function policyCheckDecision(
  policy: Readonly<{ enforcementLevel: string }>,
  set: Readonly<{ kind: string; overridable: boolean | null }> | undefined,
  check: Check,
  checkpointId: string,
): "pass" | "override" | "block" {
  if (check.status === "passed" || (check.status === "failed" && policy.enforcementLevel === "advisory")) return "pass";
  if (!policyFailureIsOverridable(policy, set)) return "block";
  if (check.status === "overridden" && check.result?.["overrideEvaluationId"] === checkpointId) return "pass";
  return ["failed", "soft_failed"].includes(check.status) ? "override" : "block";
}

// The same policy can be checked with different parameters and override rules.
// Validate and select override targets from the same snapshot of both tables.
function verifiedChecks(
  snapshot: DeepReadonly<WorkspacePolicySnapshot>,
  checks: readonly Check[],
  checkpointId: string,
  allowOverride: boolean,
): string | readonly Check[] {
  const sets = new Map(snapshot.sets.map((set) => [set.id, set]));
  const byMembership = new Map<string, Check>();
  const overrides: Check[] = [];
  const incomplete = "Apply blocked: a policy evaluation is missing or duplicated; create a new plan";
  const nativeCheck = (check: Check): boolean =>
    check.result?.["native"] === true &&
    check.policyId === null &&
    sets.get(check.policySetId ?? "")?.kind === "tfpolicy";
  for (const check of checks) {
    if (check.result?.["policyEvaluationId"] !== checkpointId) continue;
    if (nativeCheck(check)) {
      if (check.status === "soft_failed" && check.result["nativeEnforcement"] === "mandatory_overridable")
        overrides.push(check);
      continue;
    }
    const key = JSON.stringify([check.policyId, check.policySetId]);
    if (byMembership.has(key)) return incomplete;
    byMembership.set(key, check);
  }
  if (byMembership.size !== snapshot.policies.length) return incomplete;
  for (const policy of snapshot.policies) {
    const check = byMembership.get(JSON.stringify([policy.id, policy.policySetId]));
    if (check === undefined) return incomplete;
    const decision = policyCheckDecision(policy, sets.get(policy.policySetId ?? ""), check, checkpointId);
    if (decision === "pass") continue;
    if (decision === "block" || !allowOverride)
      return `Apply blocked: policy ${policy.name} ${check.status}; a successful evaluation or authorized override is required`;
    overrides.push(check);
  }
  return overrides;
}

/** Invalid persisted settings or a failed read must deny admission, rather than
 * throw between an agent job claim and its lifecycle/lock association. */
export async function workspacePolicyExecutionError(
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- Drizzle clients are stateful.
  database: Database,
  workspace: Workspace,
  runId?: string,
  allowOverride = false,
): Promise<string | null> {
  try {
    const outcome = await workspacePolicyAdmission(database, workspace, runId, allowOverride);
    return typeof outcome === "string" ? outcome : null;
  } catch (error: unknown) {
    return `Apply blocked: policy configuration could not be verified: ${error instanceof Error ? error.message : "unknown error"}`;
  }
}

function nativeRuntimeConfigured(snapshot: DeepReadonly<WorkspacePolicySnapshot>, runId: string | undefined): boolean {
  return runId !== undefined && typeof snapshot.nativeInfo?.profileDigest === "string";
}

/** Recheck the exact generation at override and immediately before apply. */
async function workspacePolicyAdmission(
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- Drizzle clients are stateful.
  database: Database,
  workspace: Workspace,
  runId?: string,
  allowOverride = false,
): Promise<string | readonly Check[]> {
  const snapshot = await loadWorkspacePolicySnapshot(database, workspace);
  const hasNative = snapshot.sets.some((set) => set.kind === "tfpolicy");
  const unsupported = unsupportedRuntimeError(snapshot, nativeRuntimeConfigured(snapshot, runId));
  if (unsupported !== null) return `Apply blocked: ${unsupported}`;
  if (runId === undefined) return [];
  const checks = await runChecks(database, runId);
  const checkpoint = checks.find(isPolicyEvaluationCheckpoint);
  // Historical runs without policy requirements remain usable. Newly attached
  // policies must never inherit a historical plan's implicit approval.
  if (checkpoint === undefined)
    return snapshot.sets.length === 0 ? [] : "Apply blocked: policy evaluation is missing; create a new plan";
  if (checkpoint.result?.["fingerprint"] !== snapshot.fingerprint)
    return "Apply blocked: policies or enforcement settings changed after evaluation; create a new plan";
  if (checkpoint.status !== "passed")
    return "Apply blocked: policy evaluation is incomplete or errored; create a new plan";
  if (hasNative) {
    const reason = await nativeAdmissionError(database, workspace, runId, checkpoint, snapshot, allowOverride);
    if (reason !== null) return `Apply blocked: ${reason}`;
  }
  return verifiedChecks(snapshot, checks, checkpoint.id, allowOverride);
}

/** Validated override targets from this evaluation only. Call in the transaction
 * that locks the run and writes the override plus its audit record. */
export async function overridableWorkspacePolicyChecks(
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- Drizzle clients are stateful.
  database: Database,
  workspace: Workspace,
  runId: string,
  checkId?: string,
): Promise<readonly Check[]> {
  try {
    const outcome = await workspacePolicyAdmission(database, workspace, runId, true);
    if (typeof outcome === "string") return [];
    return checkId === undefined ? outcome : outcome.filter((check) => check.id === checkId);
  } catch {
    return [];
  }
}
