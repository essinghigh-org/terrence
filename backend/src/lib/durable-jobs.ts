import { newResourceId } from "./resource-id";
import { and, asc, eq, exists, gt, inArray, lt, lte, or, sql } from "drizzle-orm";
import { envFlag } from "./env";
import { db, sqliteWritesPaused } from "../db";
import { isMaintenanceActive } from "./maintenance";
import { durableJobs } from "../db/schema";
import { log } from "./log";
import { jitteredPollDelay } from "./poll-jitter";
import {
  assessResourceBudget,
  explainResourceBudgetJob,
  parseResourceBudgetConfig,
  resourceBudgetJobFromDurable,
  resourceBudgetSnapshot,
  selectResourceBudgetJob,
  type ResourceBudgetAdmission,
  type ResourceBudgetJob,
  type ResourceBudgetSnapshot,
  type ResourceJobClass,
  type ResourceBudgetState,
} from "./resource-budgets";
import { PERSISTED_JOB_PAYLOAD_SCHEMA_VERSION, parsePersistedJobPayload } from "./validation";
import { createOperationContext } from "./operation-context";
import type { DeepReadonly } from "./types";

const DURABLE_JOB_KINDS = [
  "module-test",
  "stack-configuration",
  "stack-deployment",
  "explorer-inventory",
  "explorer-catalog",
  "plan-explanation",
  "vcs-webhook",
  "outbox-delivery",
] as const;
export type DurableJobKind = (typeof DURABLE_JOB_KINDS)[number];
export type DurableJob = Readonly<typeof durableJobs.$inferSelect>;
export type DurableJobContext = Readonly<{
  heartbeat: () => Promise<boolean>;
  canceled: () => Promise<boolean>;
  signal: Readonly<AbortSignal>;
}>;
export type DurableJobHandler = (
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- public handler contract; registered implementations narrow job to their own row types
  job: DurableJob,
  context: DurableJobContext,
) => Promise<void>;
export type DurableJobBudgetOptions = Readonly<{
  organizationId?: string | null;
  jobClass?: ResourceJobClass;
  estimatedBytes?: number;
}>;

type EnqueueDurableJobOptions = Readonly<{
  dedupeKey?: string;
  runAfter?: number;
  rescheduleRunning?: boolean;
  budget?: DurableJobBudgetOptions;
}>;

const LEASE_MS = 30_000;
const POLL_MS = 500;
/** Attempts before a durable job dead-letters (todo 186); shared with the webhook delivery mirror. */
export const DURABLE_MAX_ATTEMPTS = 3;
let workerRunning = false;
let workerGeneration = 0;
/** Durable-job handlers and claims that still block node drain completion. */
let activeDurableJobs = 0;
let activeDurableClaims = 0;
const NO_EXISTING_DURABLE_JOB = Symbol("no-existing-durable-job");

export function activeDurableJobCount(): number {
  return activeDurableJobs + activeDurableClaims;
}

/** A queue admission failure is explicit and carries a retry hint. */
export class DurableJobBudgetError extends Error {
  public readonly admission: ResourceBudgetAdmission;
  public readonly status: 413 | 429;

  constructor(admission: ResourceBudgetAdmission) {
    super(
      admission.reason === "artifact-bytes-limit"
        ? "Durable job artifact estimate exceeds the configured byte budget"
        : `Durable job queue capacity is temporarily unavailable (${admission.reason ?? "capacity"})`,
    );
    this.name = "DurableJobBudgetError";
    this.admission = admission;
    this.status = admission.reason === "artifact-bytes-limit" ? 413 : 429;
  }
}

function payloadWithBudgetMetadata(
  payload: Readonly<Record<string, unknown>>,
  budget: DurableJobBudgetOptions | undefined,
): Record<string, unknown> {
  if (budget === undefined) return { ...payload };
  return {
    ...payload,
    ...(budget.organizationId === undefined ? {} : { organizationId: budget.organizationId }),
    ...(budget.jobClass === undefined ? {} : { jobClass: budget.jobClass }),
    ...(budget.estimatedBytes === undefined ? {} : { estimatedBytes: budget.estimatedBytes }),
  };
}

function preserveBudgetMetadata(
  existing: Readonly<Record<string, unknown>>,
  payload: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const merged = { ...payload };
  for (const key of ["organizationId", "jobClass", "estimatedBytes"] as const) {
    if (!(key in merged) && key in existing) merged[key] = existing[key];
  }
  return merged;
}

async function durableJobBudgetState(excludeJobId?: string): Promise<ResourceBudgetState> {
  const [queuedRows, runningRows] = await Promise.all([
    db.query.durableJobs.findMany({
      where: eq(durableJobs.status, "queued"),
      columns: { id: true, kind: true, payload: true, runAfter: true, createdAt: true },
    }),
    db.query.durableJobs.findMany({
      where: eq(durableJobs.status, "running"),
      columns: { id: true, kind: true, payload: true, runAfter: true, createdAt: true },
    }),
  ]);
  return {
    queued: queuedRows.filter((row): boolean => row.id !== excludeJobId).map(resourceBudgetJobFromDurable),
    running: runningRows.filter((row): boolean => row.id !== excludeJobId).map(resourceBudgetJobFromDurable),
  };
}

async function assertDurableJobBudget(row: ResourceBudgetJob, excludeJobId?: string): Promise<void> {
  const admission = assessResourceBudget(parseResourceBudgetConfig(), await durableJobBudgetState(excludeJobId), row);
  if (!admission.accepted) throw new DurableJobBudgetError(admission);
}

function resourceBudgetJobFromInsert(
  row: Readonly<{
    id: string;
    kind: string;
    payload: Readonly<Record<string, unknown>>;
    runAfter: number;
    createdAt: number;
  }>,
): ResourceBudgetJob {
  return resourceBudgetJobFromDurable(row);
}

async function requeueExistingDurableJob(
  existing: DeepReadonly<DurableJob>,
  payload: Readonly<Record<string, unknown>>,
  options: EnqueueDurableJobOptions,
  runAfter: number,
): Promise<DurableJob> {
  const requeuedPayload = preserveBudgetMetadata(existing.payload, payload);
  parsePersistedJobPayload(existing.kind, requeuedPayload, PERSISTED_JOB_PAYLOAD_SCHEMA_VERSION, existing.id);
  // A requeue changes the row's payload and scheduling state. Check before
  // changing it; otherwise a deduped retry could bypass the same limits
  // enforced for a fresh row (or double-count a running row).
  if (options.budget !== undefined) {
    await assertDurableJobBudget(
      resourceBudgetJobFromInsert({
        id: existing.id,
        kind: existing.kind,
        payload: requeuedPayload,
        runAfter,
        createdAt: existing.createdAt,
      }),
      existing.id,
    );
  }
  const now = Date.now();
  const requeued = await db
    .update(durableJobs)
    .set({
      status: "queued",
      payload: requeuedPayload,
      payloadSchemaVersion: PERSISTED_JOB_PAYLOAD_SCHEMA_VERSION,
      attempts: 0,
      runAfter,
      lockedBy: null,
      lockToken: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      lastError: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(durableJobs.id, existing.id),
        options.rescheduleRunning
          ? inArray(durableJobs.status, ["running", "succeeded", "failed", "canceled"])
          : inArray(durableJobs.status, ["succeeded", "failed", "canceled"]),
      ),
    )
    .returning();
  return (requeued[0] ??
    (await db.query.durableJobs.findFirst({ where: eq(durableJobs.id, existing.id) }))) as DurableJob;
}

async function enqueueExistingDurableJob(
  kind: DurableJobKind,
  payload: Readonly<Record<string, unknown>>,
  options: EnqueueDurableJobOptions,
): Promise<DurableJob | typeof NO_EXISTING_DURABLE_JOB> {
  if (options.dedupeKey === undefined) return NO_EXISTING_DURABLE_JOB;
  const existing = await db.query.durableJobs.findFirst({
    where: and(eq(durableJobs.kind, kind), eq(durableJobs.dedupeKey, options.dedupeKey)),
  });
  if (existing === undefined) return NO_EXISTING_DURABLE_JOB;
  const runAfter = options.runAfter ?? Date.now();
  if (existing.status === "running" && !options.rescheduleRunning) return existing;
  if (existing.status === "queued") {
    if (runAfter >= existing.runAfter) return existing;
    const earlier = await db
      .update(durableJobs)
      .set({ runAfter, updatedAt: Date.now() })
      .where(and(eq(durableJobs.id, existing.id), eq(durableJobs.status, "queued")))
      .returning();
    return earlier[0] ?? existing;
  }
  return requeueExistingDurableJob(existing, payload, options, runAfter);
}

/** Build a validated row for a new job, including when the owning change
 * and its work must commit in one transaction. Existing jobs still use the
 * normal enqueue path for admission, deduplication and rescheduling. */
export function newDurableJob(
  kind: DurableJobKind,
  payload: Readonly<Record<string, unknown>>,
  options: Pick<EnqueueDurableJobOptions, "dedupeKey" | "runAfter">,
): typeof durableJobs.$inferSelect {
  parsePersistedJobPayload(kind, payload, PERSISTED_JOB_PAYLOAD_SCHEMA_VERSION);
  const now = Date.now();
  return {
    id: newResourceId("job"),
    kind,
    dedupeKey: options.dedupeKey ?? null,
    status: "queued",
    payload: { ...payload },
    payloadSchemaVersion: PERSISTED_JOB_PAYLOAD_SCHEMA_VERSION,
    attempts: 0,
    runAfter: options.runAfter ?? now,
    lockedBy: null,
    lockToken: null,
    leaseExpiresAt: null,
    heartbeatAt: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
}

export async function enqueueDurableJob(
  kind: DurableJobKind,
  payload: Readonly<Record<string, unknown>>,
  options: EnqueueDurableJobOptions = {},
): Promise<DurableJob> {
  const row = newDurableJob(kind, payloadWithBudgetMetadata(payload, options.budget), options);
  const existing = await enqueueExistingDurableJob(kind, row.payload, options);
  if (existing !== NO_EXISTING_DURABLE_JOB) return existing;
  if (options.budget !== undefined) await assertDurableJobBudget(resourceBudgetJobFromInsert(row));
  try {
    await db.insert(durableJobs).values(row);
    return row;
  } catch (error: unknown) {
    if (options.dedupeKey === undefined) throw error;
    const existing = await db.query.durableJobs.findFirst({
      where: and(eq(durableJobs.kind, kind), eq(durableJobs.dedupeKey, options.dedupeKey)),
    });
    if (existing === undefined) throw error;
    return existing;
  }
}

// This used to take a SQLite writer lock on every idle poll. A read checks
// both ways work may become due, including leases for kinds owned by another
// worker. Recheck the deadline in the UPDATE in case a heartbeat won the race.
const durableActivity = db
  .select({
    expired: exists(
      db
        .select({ status: durableJobs.status })
        .from(durableJobs)
        .where(and(eq(durableJobs.status, "running"), lt(durableJobs.leaseExpiresAt, sql.placeholder("now")))),
    ).mapWith(Boolean),
    ready: exists(
      db
        .select({ status: durableJobs.status })
        .from(durableJobs)
        .where(
          and(
            // Use the (kind, status, run_after) index even when a large
            // backlog consists entirely of jobs scheduled for later.
            inArray(durableJobs.kind, DURABLE_JOB_KINDS),
            eq(durableJobs.status, "queued"),
            lte(durableJobs.runAfter, sql.placeholder("now")),
          ),
        ),
    ).mapWith(Boolean),
  })
  .from(sql`(select 1) as activity`)
  .prepare();

async function requeueExpiredJobs(now: number): Promise<void> {
  await db
    .update(durableJobs)
    .set({
      status: "queued",
      lockedBy: null,
      lockToken: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      updatedAt: now,
      lastError: "Worker lease expired; job reclaimed after restart",
    })
    .where(and(eq(durableJobs.status, "running"), lt(durableJobs.leaseExpiresAt, now)));
}

async function loadReadyDurableCandidates(
  kinds: readonly DurableJobKind[],
  now: number,
  maxRows: number,
): Promise<DurableJob[]> {
  const candidates: DurableJob[] = [];
  let cursor: Readonly<{ runAfter: number; createdAt: number; id: string }> | undefined;
  while (candidates.length < maxRows) {
    const pageLimit = Math.min(256, maxRows - candidates.length);
    const base = and(
      inArray(durableJobs.kind, [...kinds]),
      eq(durableJobs.status, "queued"),
      lte(durableJobs.runAfter, now),
    );
    const after =
      cursor === undefined
        ? undefined
        : or(
            gt(durableJobs.runAfter, cursor.runAfter),
            and(eq(durableJobs.runAfter, cursor.runAfter), gt(durableJobs.createdAt, cursor.createdAt)),
            and(
              eq(durableJobs.runAfter, cursor.runAfter),
              eq(durableJobs.createdAt, cursor.createdAt),
              gt(durableJobs.id, cursor.id),
            ),
          );
    const page = await db.query.durableJobs.findMany({
      where: after === undefined ? base : and(base, after),
      orderBy: [asc(durableJobs.runAfter), asc(durableJobs.createdAt), asc(durableJobs.id)],
      limit: pageLimit,
    });
    candidates.push(...page);
    const tail = page.at(-1);
    if (tail === undefined || page.length < pageLimit) break;
    cursor = { runAfter: tail.runAfter, createdAt: tail.createdAt, id: tail.id };
  }
  return candidates;
}

export async function claimDurableJob(
  workerId: string,
  kinds: readonly DurableJobKind[],
  now = Date.now(),
): Promise<DurableJob | undefined> {
  if (kinds.length === 0) return undefined;
  const [activity] = await durableActivity.execute({ now });
  if (activity?.expired === true) await requeueExpiredJobs(now);
  else if (activity?.ready !== true) return undefined;
  const config = parseResourceBudgetConfig();
  // Candidate reads are page-bounded but scan the admitted queue boundary so
  // older budget-blocked work cannot hide a later protected job.
  const [candidateRows, runningRows] = await Promise.all([
    loadReadyDurableCandidates(kinds, now, config.global.queue),
    db.query.durableJobs.findMany({
      where: eq(durableJobs.status, "running"),
      columns: { id: true, kind: true, payload: true, runAfter: true, createdAt: true },
    }),
  ]);
  const selected = selectResourceBudgetJob(
    config,
    {
      queued: candidateRows.map(resourceBudgetJobFromDurable),
      running: runningRows.map(resourceBudgetJobFromDurable),
    },
    now,
  );
  const candidate = selected === undefined ? undefined : candidateRows.find((row): boolean => row.id === selected.id);
  if (candidate === undefined) return undefined;
  const lockToken = crypto.randomUUID();
  const updated = await db
    .update(durableJobs)
    .set({
      status: "running",
      attempts: candidate.attempts + 1,
      lockedBy: workerId,
      lockToken,
      leaseExpiresAt: now + LEASE_MS,
      heartbeatAt: now,
      updatedAt: now,
      lastError: null,
    })
    .where(and(eq(durableJobs.id, candidate.id), eq(durableJobs.status, "queued"), lte(durableJobs.runAfter, now)))
    .returning();
  return updated[0];
}

/** Aggregate queue diagnostics for site-admin metrics and the admin API. */
export async function collectDurableJobBudgetSnapshot(): Promise<ResourceBudgetSnapshot> {
  return resourceBudgetSnapshot(parseResourceBudgetConfig(), await durableJobBudgetState());
}

/**
 * Bounded operator view of the durable queue. The explanation is generated
 * from the same selector used by claimDurableJob; payload contents are never
 * returned because durable payloads may contain workspace or integration
 * material that is irrelevant to queue diagnosis.
 */
export async function collectDurableJobQueueInspector(limit = 200, now = Date.now()): Promise<Record<string, unknown>> {
  const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const [queuedRows, runningRows] = await Promise.all([
    db.query.durableJobs.findMany({
      where: eq(durableJobs.status, "queued"),
      orderBy: [asc(durableJobs.runAfter), asc(durableJobs.createdAt), asc(durableJobs.id)],
      limit: boundedLimit + 1,
      columns: { id: true, kind: true, payload: true, runAfter: true, createdAt: true },
    }),
    db.query.durableJobs.findMany({
      where: eq(durableJobs.status, "running"),
      columns: { id: true, kind: true, payload: true, runAfter: true, createdAt: true },
    }),
  ]);
  const config = parseResourceBudgetConfig();
  const state: ResourceBudgetState = {
    queued: queuedRows.map(resourceBudgetJobFromDurable),
    running: runningRows.map(resourceBudgetJobFromDurable),
  };
  const visibleRows = queuedRows.slice(0, boundedLimit);
  return {
    "snapshot-at": new Date(now).toISOString(),
    total: queuedRows.length,
    truncated: queuedRows.length > boundedLimit,
    jobs: visibleRows.map((row): Record<string, unknown> => {
      const job = resourceBudgetJobFromDurable(row);
      const inspection = explainResourceBudgetJob(config, state, job, now);
      return {
        id: job.id,
        kind: row.kind,
        status: "queued",
        "job-class": job.jobClass,
        "organization-id": job.organizationId,
        "estimated-bytes": job.estimatedBytes,
        "run-after": new Date(job.runAfter).toISOString(),
        "created-at": new Date(job.createdAt).toISOString(),
        eligibility: {
          state: inspection.eligible ? "ready" : "waiting",
          "reason-code": inspection.reasonCode,
          reason: inspection.reason,
          position: inspection.queuePosition,
          "position-qualified": inspection.positionQualified,
          "competing-job-class": inspection.competingJobClass,
        },
      };
    }),
  };
}

export async function heartbeatDurableJob(job: DeepReadonly<DurableJob>, now = Date.now()): Promise<boolean> {
  const updated = await db
    .update(durableJobs)
    .set({
      leaseExpiresAt: now + LEASE_MS,
      heartbeatAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(durableJobs.id, job.id),
        eq(durableJobs.status, "running"),
        eq(durableJobs.lockToken, job.lockToken ?? ""),
        gt(durableJobs.leaseExpiresAt, now),
      ),
    )
    .returning({ id: durableJobs.id });
  return updated.length === 1;
}

/** @public Intentional surface: benchmark/test hook or cross-module API. */
export async function isDurableJobCanceled(job: DeepReadonly<DurableJob>): Promise<boolean> {
  const row = await db.query.durableJobs.findFirst({ where: eq(durableJobs.id, job.id) });
  return row?.status === "canceled";
}

// Stop stale work too: cancellation, deletion, lease reclamation, or a new
// lock token all mean this worker no longer owns the durable job.
async function isDurableJobStopped(job: DeepReadonly<DurableJob>): Promise<boolean> {
  const row = await db.query.durableJobs.findFirst({ where: eq(durableJobs.id, job.id) });
  return row === undefined || row.status !== "running" || row.lockToken !== job.lockToken;
}

export async function cancelDurableJob(jobId: string): Promise<boolean> {
  const updated = await db
    .update(durableJobs)
    .set({ status: "canceled", updatedAt: Date.now() })
    .where(and(eq(durableJobs.id, jobId), inArray(durableJobs.status, ["queued", "running"])))
    .returning({ id: durableJobs.id });
  return updated.length === 1;
}

export async function cancelDurableJobs(kind: DurableJobKind, dedupeKey: string): Promise<number> {
  const updated = await db
    .update(durableJobs)
    .set({ status: "canceled", updatedAt: Date.now() })
    .where(
      and(
        eq(durableJobs.kind, kind),
        eq(durableJobs.dedupeKey, dedupeKey),
        inArray(durableJobs.status, ["queued", "running"]),
      ),
    )
    .returning({ id: durableJobs.id });
  return updated.length;
}

async function finishDurableJob(
  job: DeepReadonly<DurableJob>,
  status: "succeeded" | "failed" | "queued",
  error?: string,
): Promise<boolean> {
  const now = Date.now();
  const retry = status === "queued";
  const updated = await db
    .update(durableJobs)
    .set({
      status,
      lockedBy: null,
      lockToken: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      updatedAt: now,
      runAfter: retry ? now + Math.min(60_000, 1000 * 2 ** Math.max(0, job.attempts - 1)) : now,
      lastError: error ?? null,
    })
    .where(
      and(
        eq(durableJobs.id, job.id),
        eq(durableJobs.status, "running"),
        eq(durableJobs.lockToken, job.lockToken ?? ""),
      ),
    )
    .returning({ id: durableJobs.id });
  return updated.length === 1;
}

async function runJob(
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- must stay assignable to the DurableJobHandler contract used by all registered job implementations
  job: DurableJob,
  handler: DurableJobHandler,
): Promise<void> {
  const operation = createOperationContext();
  let heartbeatFailures = 0;
  let lastConfirmedLeaseDeadline = job.leaseExpiresAt ?? Date.now() + LEASE_MS;
  let leaseWatchdog: ReturnType<typeof setTimeout> | undefined;
  const armLeaseWatchdog = (): void => {
    if (leaseWatchdog !== undefined) clearTimeout(leaseWatchdog);
    const delay = Math.max(0, lastConfirmedLeaseDeadline - Date.now());
    leaseWatchdog = setTimeout((): void => {
      operation.cancel("lease-lost", new Error("Durable job lease expired before renewal was confirmed"));
    }, delay);
    leaseWatchdog.unref?.();
  };
  const renewLease = async (): Promise<boolean> => {
    if (operation.signal.aborted) return false;
    const heartbeatAt = Date.now();
    const owned = await heartbeatDurableJob(job, heartbeatAt);
    if (!owned) {
      operation.cancel("lease-lost", new Error("Durable job lease was lost"));
      return false;
    }
    if (!operation.signal.aborted) {
      lastConfirmedLeaseDeadline = heartbeatAt + LEASE_MS;
      armLeaseWatchdog();
    }
    return !operation.signal.aborted;
  };

  activeDurableJobs += 1;
  armLeaseWatchdog();
  const heartbeatTimer = setInterval((): void => {
    void renewLease()
      .then((ok): void => {
        if (!ok) heartbeatFailures += 1;
        else heartbeatFailures = 0;
      })
      .catch((error: unknown): void => {
        heartbeatFailures += 1;
        log.warn("Durable job heartbeat failed", { jobId: job.id, error: String(error), failures: heartbeatFailures });
        if (heartbeatFailures === 3) {
          log.warn("Durable job heartbeat repeatedly failed; lease watchdog remains authoritative", { jobId: job.id });
        }
      });
  }, LEASE_MS / 3);
  try {
    await handler(job, {
      signal: operation.signal,
      heartbeat: renewLease,
      canceled: async (): Promise<boolean> => {
        const stopped = await isDurableJobStopped(job);
        if (stopped) {
          const row = await db.query.durableJobs.findFirst({
            where: eq(durableJobs.id, job.id),
            columns: { status: true, lockToken: true },
          });
          operation.cancel(
            row?.status === "canceled" ? "user-cancel" : "lease-lost",
            new Error("Durable job was canceled or ownership expired"),
          );
        }
        return stopped;
      },
    });
    // A handler is cooperative, but a legacy handler may return after its
    // signal was raised. Never publish success after a lease/cancel race;
    // the fenced transition below either leaves a canceled row untouched or
    // makes a still-owned lease eligible for retry.
    if (operation.signal.aborted) {
      const stopped = await isDurableJobStopped(job).catch((): boolean => true);
      if (!stopped) {
        const reason =
          operation.signal.reason instanceof Error
            ? operation.signal.reason.message
            : "Durable job operation was canceled";
        await finishDurableJob(job, job.attempts >= DURABLE_MAX_ATTEMPTS ? "failed" : "queued", reason);
      }
      return;
    }
    await finishDurableJob(job, "succeeded");
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const stopped = await isDurableJobStopped(job).catch((): boolean => false);
    if (!stopped) {
      await finishDurableJob(job, job.attempts >= DURABLE_MAX_ATTEMPTS ? "failed" : "queued", message);
    }
    log.error("Durable job failed", { jobId: job.id, kind: job.kind, attempts: job.attempts, error: message });
  } finally {
    clearInterval(heartbeatTimer);
    if (leaseWatchdog !== undefined) clearTimeout(leaseWatchdog);
    operation.dispose();
    activeDurableJobs -= 1;
  }
}

/** Test hook for deterministic lease-deadline/fencing scenarios. */
export async function runDurableJobForTests(
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- test hook mirrors the production runJob handler contract
  job: DurableJob,
  handler: DurableJobHandler,
): Promise<void> {
  await runJob(job, handler);
}

export function stopDurableJobWorker(): void {
  if (!workerRunning) return;
  workerRunning = false;
  workerGeneration += 1;
}

export function startDurableJobWorker(handlers: Readonly<Partial<Record<DurableJobKind, DurableJobHandler>>>): void {
  if (envFlag("TERRENCE_DISABLE_WORKER") || workerRunning) return;
  workerRunning = true;
  const generation = ++workerGeneration;
  const workerId = `durable-${process.pid}-${crypto.randomUUID()}`;
  const kinds = Object.keys(handlers) as DurableJobKind[];
  const schedulePoll = (delayMs = POLL_MS): void => {
    if (!workerRunning || generation !== workerGeneration) return;
    const timer = setTimeout(
      (): void => {
        if (workerRunning && generation === workerGeneration) void poll();
      },
      delayMs === 0 ? 0 : jitteredPollDelay(delayMs),
    );
    timer.unref?.();
  };
  const poll = async (): Promise<void> => {
    if (!workerRunning || generation !== workerGeneration) return;
    let claimCounted = false;
    let claimedWork = false;
    try {
      // Load the worker module only when the durable worker is actually enabled.
      // Keeping this edge lazy avoids importing the execution sandbox while
      // standalone helpers (including agent authentication) use this module.
      const { workerQueueDraining } = await import("../worker");
      if (workerQueueDraining() || sqliteWritesPaused || isMaintenanceActive()) return;

      activeDurableClaims += 1;
      claimCounted = true;
      const job = await claimDurableJob(workerId, kinds);
      if (job === undefined) {
        activeDurableClaims -= 1;
        claimCounted = false;
      } else {
        claimedWork = true;
        const handler = handlers[job.kind as DurableJobKind];
        if (handler === undefined) {
          await finishDurableJob(job, "failed", `No handler registered for ${job.kind}`);
          activeDurableClaims -= 1;
          claimCounted = false;
        } else {
          // runJob increments activeDurableJobs synchronously before its first
          // await, so drain accounting never sees a zero-activity gap.
          activeDurableClaims -= 1;
          claimCounted = false;
          void runJob(job, handler).catch((error: unknown): void => {
            log.error("Durable job execution escaped its handler boundary", { jobId: job.id, error: String(error) });
          });
        }
      }
    } catch (error: unknown) {
      log.error("Durable job poll failed", { error: String(error) });
    } finally {
      if (claimCounted) activeDurableClaims -= 1;
      // Fill available budget immediately after a successful claim; stay on the
      // jittered idle cadence when no claim was possible.
      schedulePoll(claimedWork ? 0 : POLL_MS);
    }
  };
  void poll();
}
