import {
  and,
  count,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  not,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { unlink } from "node:fs/promises";
import { db } from "../db";
import {
  agentJobs,
  configurationVersions as configs,
  dataRetentionPolicies as overrides,
  logs,
  organizationDataRetentionPolicies as defaults,
  runs,
  stateVersions as states,
  workspaces,
} from "../db/schema";
import { deletePlanJsonArtifact } from "./plan-json";
import { FINAL_RUN_STATUSES } from "./run-history";
import { archiveRunLogs, deleteRunLogArchive } from "./run-logs";
import { integerSetting } from "./runtime-config";

const day = 86_400_000;
const batch = 500;
const soft = "backing_data_soft_deleted";
const permanent = "backing_data_permanently_deleted";

// Drizzle exposes Bun's native write result. Avoid RETURNING every changed
// row to count a workspace's entire history.
async function affectedRows(statement: Readonly<PromiseLike<unknown>>): Promise<number> {
  const result = await statement;
  if (result && typeof result === "object") {
    const value = "changes" in result ? result.changes : "count" in result ? result.count : null;
    if (typeof value === "number") return value;
  }
  throw new Error("Missing affected row count for retention write");
}

// Check for unfinished cleanup while resolving inheritance. A workspace
// with no policy or outstanding grace period needs just this read.
async function loadTargets(workspaceId: string, grace: number) {
  const dueState = and(
    eq(states.workspaceId, workspaceId),
    eq(states.status, soft),
    or(isNull(states.softDeletedAt), lte(states.softDeletedAt, grace)),
  );
  const dueConfig = and(
    eq(configs.workspaceId, workspaceId),
    or(
      and(eq(configs.status, soft), or(isNull(configs.softDeletedAt), lte(configs.softDeletedAt, grace))),
      and(eq(configs.status, permanent), isNotNull(configs.archivePath)),
    ),
  );
  const dueRun = and(eq(runs.workspaceId, workspaceId), lte(runs.softDeletedAt, grace));
  const [row] = await db
    .select({
      override: overrides,
      inherited: defaults,
      states: exists(db.select({ id: states.id }).from(states).where(dueState)).mapWith(Boolean),
      configurations: exists(db.select({ id: configs.id }).from(configs).where(dueConfig)).mapWith(Boolean),
      runs: exists(db.select({ id: runs.id }).from(runs).where(dueRun)).mapWith(Boolean),
    })
    .from(workspaces)
    .leftJoin(overrides, eq(overrides.workspaceId, workspaces.id))
    .leftJoin(defaults, eq(defaults.organizationId, workspaces.orgId))
    .where(eq(workspaces.id, workspaceId));
  return row ?? { override: null, inherited: null, configurations: false, states: false, runs: false };
}

async function expireStates(workspaceId: string, now: number, limit: number | null, cutoff: number | null) {
  const finalized = and(eq(states.workspaceId, workspaceId), eq(states.status, "finalized"));
  const [row] = await db.select({ total: count() }).from(states).where(finalized);
  const total = row?.total ?? 0;
  const newest = (published: boolean) =>
    db
      .select({ serial: states.serial })
      .from(states)
      .where(and(finalized, published ? eq(states.intermediate, false) : undefined))
      .orderBy(desc(states.serial))
      .limit(1);
  const excess =
    limit !== null && limit > 0 && total > limit ? lt(states.serial, newest(false).offset(limit - 1)) : undefined;
  const expired = or(excess, cutoff === null ? undefined : lte(states.createdAt, cutoff));
  if (total < 2 || expired === undefined) return { count: total, softDeleted: 0 };
  // Preserve the published state and any newer in-flight snapshot that
  // unlock will promote. Pending upload handles never participate.
  const affected = db
    .update(states)
    .set({ status: soft, softDeletedAt: now })
    .where(and(finalized, expired, notInArray(states.serial, newest(true)), lt(states.serial, newest(false))));
  return { count: total, softDeleted: await affectedRows(affected) };
}

// A cancellation can become visible before the worker or agent releases
// its claim. Retention must leave that execution's inputs and logs intact.
function finished(now: number) {
  const job = db
    .select({ id: agentJobs.id })
    .from(agentJobs)
    .where(and(eq(agentJobs.runId, runs.id), inArray(agentJobs.status, ["queued", "claimed"])));
  return (
    and(
      inArray(runs.status, FINAL_RUN_STATUSES),
      or(isNull(runs.executionLeaseExpiresAt), lte(runs.executionLeaseExpiresAt, now)),
      notExists(job),
    ) ?? sql`false`
  );
}

function unused(now: number) {
  const active = db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.configurationVersionId, configs.id), not(finished(now))));
  return notExists(active);
}

type Selection = Readonly<{ id: string } | { cutoff: number }>;

export async function softDeleteConfigurations(
  workspaceId: string,
  selection: Selection,
  now = Date.now(),
): Promise<number> {
  const scope = eq(configs.workspaceId, workspaceId);
  const retained = and(scope, inArray(configs.status, ["uploaded", "archived"]));
  const latest = (uploaded: boolean) =>
    db
      .select({ id: configs.id })
      .from(configs)
      .where(uploaded ? and(scope, eq(configs.status, "uploaded")) : retained)
      .orderBy(desc(configs.createdAt), desc(configs.id))
      .limit(1);
  // A recently archived version can have no backing file. Manual runs
  // select the latest uploaded version, which may be older.
  const selected = "id" in selection ? eq(configs.id, selection.id) : lte(configs.createdAt, selection.cutoff);
  return affectedRows(
    db
      .update(configs)
      .set({ status: soft, softDeletedAt: now })
      .where(and(retained, selected, ne(configs.id, latest(false)), notInArray(configs.id, latest(true)), unused(now))),
  );
}

export async function purgeConfigurations(
  workspaceId: string,
  selection: Selection,
  now = Date.now(),
): Promise<{ permanentlyDeleted: number; archivesDeleted: number }> {
  const scope = eq(configs.workspaceId, workspaceId);
  const target = "id" in selection ? eq(configs.id, selection.id) : undefined;
  const stale = and(
    scope,
    eq(configs.status, soft),
    target,
    "cutoff" in selection ? lte(configs.softDeletedAt, selection.cutoff) : undefined,
    unused(now),
  );
  // Commit the deletion before unlinking. On failure the path remains a
  // retry record for the next sweep and cannot be restored or downloaded.
  const permanentlyDeleted = await affectedRows(db.update(configs).set({ status: permanent }).where(stale));
  const pending = and(scope, eq(configs.status, permanent), target, isNotNull(configs.archivePath));
  let archivesDeleted = 0;
  for (;;) {
    const page = await db
      .select({ id: configs.id, path: configs.archivePath })
      .from(configs)
      .where(pending)
      .limit(batch);
    if (page.length === 0) break;
    for (const { path } of page) {
      if (path === null) continue;
      try {
        await unlink(path);
        archivesDeleted++;
      } catch (error: unknown) {
        if (error === null || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error;
      }
    }
    const ids = page.map((row) => row.id);
    await db
      .update(configs)
      .set({ archivePath: null })
      .where(and(pending, inArray(configs.id, ids)));
    if (page.length < batch) break;
  }
  return { permanentlyDeleted, archivesDeleted };
}

async function purgeRuns(workspaceId: string, now: number, grace: number) {
  const stale = and(eq(runs.workspaceId, workspaceId), finished(now), lte(runs.softDeletedAt, grace));
  let permanentlyDeleted = 0,
    archivesDeleted = 0;
  for (;;) {
    const rows = await db.select({ id: runs.id }).from(runs).where(stale).limit(batch);
    if (!rows.length) break;
    for (const { id } of rows) {
      const [deleted] = await Promise.all([deleteRunLogArchive(id), deletePlanJsonArtifact(id)]);
      if (deleted) archivesDeleted++;
    }
    const ids = rows.map((row) => row.id);
    permanentlyDeleted += await affectedRows(db.delete(runs).where(and(stale, inArray(runs.id, ids))));
    if (rows.length < batch) break;
  }
  return { permanentlyDeleted, archivesDeleted };
}

async function expireRuns(workspaceId: string, now: number, cutoff: number) {
  const expired = and(
    eq(runs.workspaceId, workspaceId),
    finished(now),
    isNull(runs.softDeletedAt),
    lte(runs.createdAt, cutoff),
  );
  const revoked = { softDeletedAt: now, logToken: null };
  // Superseded and unstarted runs often have no logs. Keep that entire
  // case in SQL instead of opening an archive and counting rows per run.
  const empty = notExists(db.select({ id: logs.id }).from(logs).where(eq(logs.runId, runs.id)));
  let softDeleted = await affectedRows(db.update(runs).set(revoked).where(and(expired, empty)));
  let logsDeleted = 0,
    logsArchived = 0;
  for (;;) {
    const page = await db
      .select({ id: logs.runId, lines: count() })
      .from(logs)
      .innerJoin(runs, eq(logs.runId, runs.id))
      .where(expired)
      .groupBy(logs.runId)
      .limit(batch);
    if (page.length === 0) break;
    const lines = new Map<string, number>();
    for (const row of page) if (await archiveRunLogs(row.id)) lines.set(row.id, row.lines);
    const ids = page.map((row) => row.id);
    // Concurrent sweeps may have claimed part of this batch. Only delete
    // logs belonging to rows this transaction actually transitioned.
    const result = await db.transaction(async (tx) => {
      const claimed = await tx
        .update(runs)
        .set(revoked)
        .where(and(expired, inArray(runs.id, ids)))
        .returning({ id: runs.id });
      let expected = 0;
      for (const row of claimed) {
        const amount = lines.get(row.id);
        if (amount === undefined) throw new Error("Missing log archive. Retry cleanup.");
        expected += amount;
      }
      if (claimed.length > 0) {
        const runIds = claimed.map((row) => row.id);
        const deleted = await affectedRows(tx.delete(logs).where(inArray(logs.runId, runIds)));
        if (deleted !== expected) throw new Error("Run logs changed during retention. Retry cleanup.");
      }
      return { archived: claimed.length, deleted: expected };
    });
    softDeleted += result.archived;
    logsArchived += result.archived;
    logsDeleted += result.deleted;
    if (page.length < batch) break;
  }
  return { softDeleted, logsDeleted, logsArchived };
}

async function purgeExpired(
  workspaceId: string,
  now: number,
  grace: number,
  targets: Readonly<{ states: boolean; configurations: boolean; runs: boolean }>,
) {
  // Honor the grace period even after the policy was removed. Purge first:
  // a legacy record with no timestamp gets a full grace period from today.
  let permanentlyDeleted = 0;
  if (targets.states) {
    const deletedStates = and(eq(states.workspaceId, workspaceId), eq(states.status, soft));
    permanentlyDeleted = await affectedRows(
      db.delete(states).where(and(deletedStates, lte(states.softDeletedAt, grace))),
    );
    await db
      .update(states)
      .set({ softDeletedAt: now })
      .where(and(deletedStates, isNull(states.softDeletedAt)));
  }
  const empty = { permanentlyDeleted: 0, archivesDeleted: 0 };
  const configurations = targets.configurations
    ? await purgeConfigurations(workspaceId, { cutoff: grace }, now)
    : empty;
  if (targets.configurations)
    await db
      .update(configs)
      .set({ softDeletedAt: now })
      .where(and(eq(configs.workspaceId, workspaceId), eq(configs.status, soft), isNull(configs.softDeletedAt)));
  const oldRuns = targets.runs ? await purgeRuns(workspaceId, now, grace) : empty;
  return { permanentlyDeleted, configurations, oldRuns };
}

export async function applyDataRetentionGarbageCollection(
  workspaceId: string,
  options: Readonly<{ now?: number; gracePeriodMs?: number }> = {},
): Promise<Record<string, unknown>> {
  const now = options.now ?? Date.now();
  const grace = now - (options.gracePeriodMs ?? integerSetting("GC_GRACE_PERIOD_DAYS") * day);
  const targets = await loadTargets(workspaceId, grace);
  const policy = targets.override ?? targets.inherited;
  const policySource = targets.override ? "workspace" : targets.inherited ? "organization" : null;
  const { permanentlyDeleted, configurations, oldRuns } = await purgeExpired(workspaceId, now, grace, targets);
  if (!policy) {
    const removed =
      permanentlyDeleted +
      configurations.permanentlyDeleted +
      configurations.archivesDeleted +
      oldRuns.permanentlyDeleted;
    return {
      policySource,
      permanentlyDeleted,
      softDeleted: 0,
      logsDeleted: 0,
      configurationVersions: { ...configurations, softDeleted: 0 },
      runs: { ...oldRuns, softDeleted: 0 },
      reason: removed > 0 ? "cleanup" : "no-policy",
    };
  }
  const { stateVersionsCount: limit, deleteOlderThanNDays: days } = policy;
  const cutoff = days !== null && days > 0 ? Math.max(Number.MIN_SAFE_INTEGER, now - days * day) : null;
  const state = await expireStates(workspaceId, now, limit, cutoff);
  const softDeleted = cutoff === null ? 0 : await softDeleteConfigurations(workspaceId, { cutoff }, now);
  const expired =
    cutoff === null ? { softDeleted: 0, logsDeleted: 0, logsArchived: 0 } : await expireRuns(workspaceId, now, cutoff);
  return {
    policySource,
    permanentlyDeleted,
    ...state,
    reason: "retention-applied",
    limit,
    "delete-older-than-n-days": days,
    configurationVersions: { ...configurations, softDeleted },
    runs: { ...oldRuns, softDeleted: expired.softDeleted },
    logsDeleted: expired.logsDeleted,
    logsArchived: expired.logsArchived,
  };
}
