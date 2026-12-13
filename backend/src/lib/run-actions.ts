import { and, eq, exists, isNull, or } from "drizzle-orm";
import type { DeepReadonly } from "./types";
import { db } from "../db";
import { agentPools, auditLogs, runComments, runs, runTokens, workspaces } from "../db/schema";
import { agentPoolAllowsWorkspace } from "./agent-pool-scope";
import { cancelAgentJobsForRun, insertAgentApplyJobTx } from "./agent-jobs";
import { auditLogValues } from "./audit-trail";
import { publish } from "./event-bus";
import { log } from "./log";
import { queueRunNotification } from "./notifications";
import { applyGateBlockReason } from "./operations";
import { newResourceId } from "./resource-id";
import {
  CANCELABLE_RUN_STATUSES,
  CONFIRMABLE_RUN_STATUSES,
  DISCARDABLE_RUN_STATUSES,
  canForceCancelRun,
} from "./run-status";
import { FINAL_RUN_STATUSES } from "./run-history";
import { reportRunVcsStatus } from "./webhooks";
import { workspacePolicyExecutionError } from "./workspace-policy-gate";

type Actor = Readonly<{
  source: "api" | "mcp";
  userId: string | null;
  teamId: string | null;
  comment: string;
}>;
type Webhook = Readonly<{ source: "approval-webhook" }>;
type Admin = Readonly<{ source: "site-admin-queue-inspector"; userId: string }>;
type Workspace = Readonly<{ id: string; orgId: string }>;
type Run = DeepReadonly<Pick<typeof runs.$inferSelect, "id" | "status" | "statusTimestamps">>;
type StopAction = "cancel" | "discard" | "force-cancel";

type Comment = Readonly<{
  runId: string;
  userId: string | null;
  body: string;
  workspaceId: string;
  orgId: string;
}>;

async function insertComment(
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- Drizzle transaction client.
  tx: typeof db,
  input: Comment,
): Promise<Readonly<{ id: string; createdAt: number }>> {
  const id = newResourceId("rc");
  const createdAt = Date.now();
  const { runId, userId, body, workspaceId, orgId } = input;
  await tx.insert(runComments).values({ id, runId, userId, body, createdAt });
  await tx.insert(auditLogs).values(
    auditLogValues({
      action: "create",
      resourceType: "run-comments",
      resourceId: id,
      userId,
      orgId,
      createdAt,
      details: { runId, workspaceId, bodyBytes: Buffer.byteLength(body, "utf8") },
    }) as typeof auditLogs.$inferInsert,
  );
  return { id, createdAt };
}

function publishComment(runId: string, workspace: Workspace, id: string): void {
  publish("comment.created", {
    "run-id": runId,
    "workspace-id": workspace.id,
    "org-id": workspace.orgId,
    "comment-id": id,
  });
}

export async function createRunComment(input: Comment): Promise<Readonly<{ id: string; createdAt: number }>> {
  const result = await db.transaction(async (transaction) => insertComment(transaction as unknown as typeof db, input));
  publishComment(input.runId, { id: input.workspaceId, orgId: input.orgId }, result.id);
  return result;
}

// A queued job, its approval and its optional comment must agree even when
// two clients confirm at the same time. Publish only after the transaction commits.
async function recordDecision(
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- Drizzle transaction client.
  tx: typeof db,
  run: Pick<Run, "id" | "status">,
  workspace: Workspace,
  actor: Actor | Webhook | Admin,
  action: "apply" | StopAction,
  toStatus: string,
): Promise<string | null> {
  const userId = "userId" in actor ? actor.userId : null;
  await tx.insert(auditLogs).values(
    auditLogValues({
      action,
      resourceType: "runs",
      resourceId: run.id,
      userId,
      orgId: workspace.orgId,
      details: {
        workspaceId: workspace.id,
        fromStatus: run.status,
        toStatus,
        ...(actor.source === "api" ? {} : { source: actor.source }),
        ...("teamId" in actor && actor.teamId !== null ? { teamId: actor.teamId } : {}),
        ...(actor.source === "site-admin-queue-inspector"
          ? { before: { status: run.status }, after: { status: toStatus } }
          : {}),
      },
    }) as typeof auditLogs.$inferInsert,
  );
  if (!("comment" in actor) || actor.comment === "") return null;
  const comment = await insertComment(tx, {
    runId: run.id,
    userId,
    body: actor.comment,
    workspaceId: workspace.id,
    orgId: workspace.orgId,
  });
  return comment.id;
}

function publishDecision(runId: string, workspace: Workspace, status: string, commentId: string | null): void {
  if (commentId !== null) publishComment(runId, workspace, commentId);
  publish("run.status", {
    "run-id": runId,
    "workspace-id": workspace.id,
    "org-id": workspace.orgId,
    status,
    at: new Date().toISOString(),
  });
}

export function lockedWorkspaceDetail(reason: string | null | undefined): string {
  return reason !== undefined && reason !== null && reason !== ""
    ? `Workspace is locked: ${reason}`
    : "Workspace is locked";
}

type ApplyResult =
  | Readonly<{ ok: true; status: "apply_queued" | "applying" }>
  | Readonly<{ ok: false; reason: string; locked?: true }>;

async function applyTarget(runId: string) {
  const [result] = await db
    .select({
      id: runs.id,
      status: runs.status,
      statusTimestamps: runs.statusTimestamps,
      planOnly: runs.planOnly,
      workspace: {
        id: workspaces.id,
        orgId: workspaces.orgId,
        projectId: workspaces.projectId,
        locked: workspaces.locked,
        lockedReason: workspaces.lockedReason,
        executionMode: workspaces.executionMode,
        agentPoolId: workspaces.agentPoolId,
      },
    })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
    .where(and(eq(runs.id, runId), isNull(runs.softDeletedAt)));
  return result;
}

type Target = DeepReadonly<NonNullable<Awaited<ReturnType<typeof applyTarget>>>>;

async function allowsAgentApply(workspace: Target["workspace"]): Promise<boolean> {
  if (workspace.agentPoolId === null) return false;
  const pool = await db.query.agentPools.findFirst({ where: eq(agentPools.id, workspace.agentPoolId) });
  return pool?.orgId === workspace.orgId && agentPoolAllowsWorkspace(pool, workspace.id, workspace.projectId);
}

async function approvalBlocker(target: Target, webhook: boolean): Promise<string | null> {
  const { workspace } = target;
  if (target.planOnly || !CONFIRMABLE_RUN_STATUSES.includes(target.status))
    return "Run must have a completed saved plan before apply";
  if (workspace.executionMode === "local")
    return "Remote runs cannot be created for workspaces with local execution mode";
  const policyError = await workspacePolicyExecutionError(db, workspace, target.id);
  if (policyError !== null) return policyError;
  const reason = await applyGateBlockReason(new Date(), webhook);
  if (reason !== null) return reason;
  if (workspace.executionMode === "agent" && !(await allowsAgentApply(workspace))) {
    return "The workspace does not have an allowed agent pool";
  }
  return null;
}

async function commitApproval(
  target: Target,
  actor: Actor | Webhook,
  poolId: string | null,
): Promise<string | null | undefined> {
  const { workspace, id, status } = target;
  const timestamps = { ...(target.statusTimestamps ?? {}), "confirmed-at": new Date().toISOString() };
  return db.transaction(async (transaction) => {
    const tx = transaction as unknown as typeof db;
    const unchanged = tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.id, workspace.id),
          eq(workspaces.orgId, workspace.orgId),
          eq(workspaces.executionMode, workspace.executionMode),
          workspace.projectId === null ? isNull(workspaces.projectId) : eq(workspaces.projectId, workspace.projectId),
          poolId === null ? undefined : eq(workspaces.agentPoolId, poolId),
          or(eq(workspaces.locked, false), isNull(workspaces.locked)),
        ),
      );
    const confirmed = await tx
      .update(runs)
      .set({ status: "confirmed", scheduledAt: null, statusTimestamps: timestamps })
      .where(
        and(
          eq(runs.id, id),
          eq(runs.workspaceId, workspace.id),
          eq(runs.status, status),
          eq(runs.planOnly, false),
          isNull(runs.softDeletedAt),
          exists(unchanged),
        ),
      )
      .returning({ id: runs.id });
    if (confirmed.length === 0) return undefined;
    if (poolId !== null) await insertAgentApplyJobTx(tx, id, poolId, timestamps);
    return recordDecision(tx, target, workspace, actor, "apply", poolId === null ? "confirmed" : "apply_queued");
  });
}

/** Authenticate and authorize the caller before entry. Only a verified
 * approval webhook can satisfy the external approval requirement itself. */
export async function confirmRunForApply(
  runId: string,
  actor: Webhook | (Actor & Readonly<{ workspaceId: string }>),
): Promise<ApplyResult> {
  const target = await applyTarget(runId);
  if (target === undefined || ("workspaceId" in actor && actor.workspaceId !== target.workspace.id)) {
    return { ok: false, reason: "Run must have a completed saved plan before apply" };
  }
  const { workspace } = target;
  if (workspace.locked === true)
    return { ok: false, locked: true, reason: lockedWorkspaceDetail(workspace.lockedReason) };
  const webhook = actor.source === "approval-webhook";
  const reason = await approvalBlocker(target, webhook);
  if (reason !== null) return { ok: false, reason };
  const poolId = workspace.executionMode === "agent" ? workspace.agentPoolId : null;
  let commentId: string | null | undefined;
  try {
    commentId = await commitApproval(target, actor, poolId);
  } catch (error: unknown) {
    log.error("Run confirmation transaction failed", { runId, error });
    return { ok: false, reason: "Could not record the run approval" };
  }
  if (commentId === undefined) return { ok: false, reason: "Run apply is already queued or the workspace changed" };
  const status = poolId === null ? "confirmed" : "apply_queued";
  publishDecision(runId, workspace, status, commentId);
  if (webhook) queueRunNotification(runId, "run:confirmed", status);
  if (poolId !== null) {
    if (webhook) void reportRunVcsStatus(runId, status);
    return { ok: true, status: "apply_queued" };
  }
  const { executeApply } = await import("../worker");
  void executeApply(runId).catch((error: unknown): void => {
    log.error("Apply failed", { runId, error });
  });
  return { ok: true, status: "applying" };
}

const stoppedStatus = { cancel: "canceled", discard: "discarded", "force-cancel": "force_canceled" } as const;

function canStopRun(run: Run, action: StopAction, siteAdmin: boolean): boolean {
  if (siteAdmin) return action !== "discard" && !FINAL_RUN_STATUSES.includes(run.status);
  if (action === "force-cancel") return canForceCancelRun(run);
  if (action === "cancel") return CANCELABLE_RUN_STATUSES.includes(run.status);
  return DISCARDABLE_RUN_STATUSES.includes(run.status);
}

async function stopExecution(runId: string, action: StopAction): Promise<void> {
  const worker = await import("../worker");
  if (action === "discard") {
    await worker.cleanupSavedPlan(runId);
    await worker.cleanupRunWorkDir(runId);
    return;
  }
  worker.cancelRunExecution(runId, action === "force-cancel");
  worker.scheduleRunWorkDirCleanup(runId);
  await Promise.all([worker.cleanupSavedPlan(runId), cancelAgentJobsForRun(runId)]);
}

/** The caller has checked the action-specific permission. Recheck the
 * observed state in the write so a slow request cannot stop a newer phase. */
export async function stopRun(
  run: Run,
  workspace: Workspace,
  action: StopAction,
  actor: Actor | Admin,
): Promise<boolean> {
  const siteAdmin = actor.source === "site-admin-queue-inspector";
  if (!canStopRun(run, action, siteAdmin)) return false;
  const status = stoppedStatus[action];
  const now = Date.now();
  const at = new Date(now).toISOString();
  const commentId = await db.transaction(async (transaction) => {
    const tx = transaction as unknown as typeof db;
    const updated = await tx
      .update(runs)
      .set({
        status,
        statusTimestamps: {
          ...(run.statusTimestamps ?? {}),
          ...(action === "cancel" ? { "cancel-requested-at": at } : {}),
          [status.replaceAll("_", "-") + "-at"]: at,
        },
      })
      .where(and(eq(runs.id, run.id), eq(runs.workspaceId, workspace.id), eq(runs.status, run.status)))
      .returning({ id: runs.id });
    if (updated.length === 0) return undefined;
    await tx
      .update(runTokens)
      .set({ revokedAt: now })
      .where(and(eq(runTokens.runId, run.id), isNull(runTokens.revokedAt)));
    return recordDecision(tx, run, workspace, actor, action, status);
  });
  if (commentId === undefined) return false;
  await stopExecution(run.id, action);
  publishDecision(run.id, workspace, status, commentId);
  if (!siteAdmin) queueRunNotification(run.id, "run:errored", status);
  return true;
}
