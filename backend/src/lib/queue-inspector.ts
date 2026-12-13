import { and, asc, count, eq, inArray, lte, sql } from "drizzle-orm";
import { db } from "../db";
import {
  agentJobs,
  type agentPools,
  agentPoolAllowedProjects,
  agentPoolAllowedWorkspaces,
  type agents,
  runs,
  workspaces,
} from "../db/schema";
import { agentPoolAllowsWorkspace } from "./agent-pool-scope";
import { configuredHeartbeatTimeoutMs, isAgentLiveForClaim } from "./agent-jobs";
import { applyGateBlockReason } from "./operations";
import { isMaintenanceActive, maintenanceSnapshot } from "./maintenance";
import { storageDegradedReason } from "./storage-health";
import { FINAL_RUN_STATUSES, WORKSPACE_BLOCKING_RUN_STATUSES, type DeepReadonly } from "./utils";

/** A queue explanation is a point-in-time diagnostic, never a scheduling lock. */
type QueueInspectionState = "ready" | "waiting" | "blocked" | "running" | "unknown";

type QueueInspection = Readonly<{
  state: QueueInspectionState;
  reasonCode: string;
  reason: string;
  phase: "plan" | "apply" | null;
  position: number | null;
  positionQualified: boolean;
  positionAsOf: string;
  positionNote: string | null;
  scheduledAt: string | null;
  requiredCapabilities: readonly string[];
  competingJobClass: string | null;
  constraints: readonly string[];
  workspace: Readonly<{
    id: string;
    name: string;
    locked: boolean;
    lockReason: string | null;
    serializationBlocked: boolean;
  }>;
  agentPool: Readonly<{
    id: string | null;
    name: string | null;
    totalAgents: number;
    liveAgents: number;
    matchingAgents: number;
    availableAgents: number;
    busyAgents: number;
    staleAgents: number;
  }>;
}>;

type QueueInspectorContext = Readonly<{
  now: number;
  workerDraining?: boolean;
  localConcurrencyLimit?: number;
  localExecuting?: number;
}>;

type RunRow = Readonly<
  Pick<typeof runs.$inferSelect, "id" | "workspaceId" | "status" | "scheduledAt" | "planOnly" | "savePlan">
>;
type WorkspaceRow = Readonly<
  Pick<
    typeof workspaces.$inferSelect,
    "id" | "name" | "locked" | "lockedReason" | "executionMode" | "agentPoolId" | "projectId" | "orgId" | "iacBinary"
  >
>;
type PoolRow = DeepReadonly<typeof agentPools.$inferSelect>;
type AgentRow = DeepReadonly<
  Pick<typeof agents.$inferSelect, "id" | "agentPoolId" | "status" | "lastPingAt" | "iacBinaries">
>;
type QueuedJob = Readonly<{ phase: string; iacBinary: string; position: number }>;
type QueueSnapshot = QueueInspectorContext &
  Readonly<{
    workspace: (id: string) => WorkspaceRow | undefined;
    job: (run: RunRow) => QueuedJob | undefined;
    position: (id: string) => number | null;
    blocker: (run: RunRow) => string | undefined;
    pool: (workspace: WorkspaceRow, binary: string) => Promise<PoolInspection>;
    applyGate: () => Promise<string | null>;
  }>;

const POSITION_NOTE =
  "Estimate from the scheduler order at this snapshot; new claims, cancellations, locks and worker heartbeats can change it.";
const NO_POOL = Object.freeze({
  id: null,
  name: null,
  totalAgents: 0,
  liveAgents: 0,
  matchingAgents: 0,
  availableAgents: 0,
  busyAgents: 0,
  staleAgents: 0,
});

function iso(value: number | null | undefined): string | null {
  return value === null || value === undefined ? null : new Date(value).toISOString();
}

function queuePhase(run: RunRow): "plan" | "apply" | null {
  if (run.status === "plan_queued" || run.status === "planning" || run.status === "pending" || run.status === "queuing")
    return "plan";
  if (run.status === "apply_queued" || run.status === "applying" || run.status === "confirmed") return "apply";
  return null;
}

function baseInspection(run: RunRow, workspace: WorkspaceRow, context: QueueInspectorContext): QueueInspection {
  return {
    state: "unknown",
    reasonCode: "not-queueable",
    reason: "This run is not waiting for a scheduler claim.",
    phase: queuePhase(run),
    position: null,
    positionQualified: false,
    positionAsOf: new Date(context.now).toISOString(),
    positionNote: null,
    scheduledAt: iso(run.scheduledAt),
    requiredCapabilities: [],
    competingJobClass: null,
    constraints: [],
    workspace: {
      id: workspace.id,
      name: workspace.name,
      locked: workspace.locked === true,
      lockReason: workspace.lockedReason ?? null,
      serializationBlocked: false,
    },
    agentPool: NO_POOL,
  };
}

function withPosition(inspection: QueueInspection, position: number | null, qualified = true): QueueInspection {
  return {
    ...inspection,
    position,
    positionQualified: qualified && position !== null,
    positionNote: position === null ? null : POSITION_NOTE,
  };
}

// Rank before filtering to the displayed page. A queuing row gets the
// insertion position it would have among pending runs without counting itself.
async function pendingPositions(rows: readonly RunRow[]): Promise<QueueSnapshot["position"]> {
  const ids = rows.filter((run) => run.status === "pending" || run.status === "queuing").map(({ id }) => id);
  if (ids.length === 0) return () => null;
  const ranked = db
    .select({
      id: runs.id,
      position: sql<number>`1 + count(case when ${runs.status} = 'pending' then 1 end)
      over (order by ${runs.createdAt}, ${runs.id} rows between unbounded preceding and 1 preceding)`
        .mapWith(Number)
        .as("queue_position"),
    })
    .from(runs)
    .where(inArray(runs.status, ["pending", "queuing"]))
    .as("ranked");
  const positions = await db.select().from(ranked).where(inArray(ranked.id, ids));
  const byId = new Map(positions.map(({ id, position }) => [id, position]));
  return (id): number | null => byId.get(id) ?? null;
}

async function queuedJobs(rows: readonly RunRow[]): Promise<QueueSnapshot["job"]> {
  const ids = rows.filter((run) => run.status === "plan_queued" || run.status === "apply_queued").map(({ id }) => id);
  if (ids.length === 0) return () => undefined;
  const ranked = db
    .select({
      runId: agentJobs.runId,
      phase: agentJobs.phase,
      iacBinary: agentJobs.iacBinary,
      position:
        sql<number>`row_number() over (partition by ${agentJobs.agentPoolId}, ${agentJobs.iacBinary} order by ${agentJobs.createdAt}, ${agentJobs.id})`
          .mapWith(Number)
          .as("queue_position"),
    })
    .from(agentJobs)
    .where(eq(agentJobs.status, "queued"))
    .as("ranked");
  const jobs = await db.select().from(ranked).where(inArray(ranked.runId, ids));
  const byRun = Map.groupBy(jobs, (job) => job.runId);
  return (run): QueuedJob | undefined => byRun.get(run.id)?.find((job) => job.phase === queuePhase(run));
}

async function serializationBlockers(rows: readonly RunRow[]): Promise<QueueSnapshot["blocker"]> {
  const ids = [
    ...new Set(
      rows
        .filter((r) => (r.status === "pending" || r.status === "queuing") && !r.planOnly && !r.savePlan)
        .map((r) => r.workspaceId),
    ),
  ];
  if (ids.length === 0) return () => undefined;
  // Only the first two blockers can matter. If the first is the run itself,
  // use the second, even when it falls outside the visible queue page.
  const ranked = db
    .select({
      id: runs.id,
      workspaceId: runs.workspaceId,
      status: runs.status,
      rank: sql<number>`row_number() over (partition by ${runs.workspaceId} order by ${runs.createdAt}, ${runs.id})`.as(
        "queue_rank",
      ),
    })
    .from(runs)
    .where(
      and(
        inArray(runs.workspaceId, ids),
        inArray(runs.status, WORKSPACE_BLOCKING_RUN_STATUSES),
        eq(runs.planOnly, false),
        eq(runs.savePlan, false),
      ),
    )
    .as("ranked");
  const blockers = await db.select().from(ranked).where(lte(ranked.rank, 2)).orderBy(asc(ranked.rank));
  const byWorkspace = Map.groupBy(blockers, (b) => b.workspaceId);
  return (run): string | undefined =>
    run.planOnly || run.savePlan ? undefined : byWorkspace.get(run.workspaceId)?.find((b) => b.id !== run.id)?.status;
}

function binaryFor(workspace: WorkspaceRow): string {
  return workspace.iacBinary ?? "terraform";
}

function poolSummary(
  pool: PoolRow,
  live: readonly AgentRow[],
  totalAgents: number,
  claimedAgentIds: Readonly<ReadonlySet<string>>,
  requiredBinary: string,
): QueueInspection["agentPool"] {
  const matching = live.filter((agent): boolean => (agent.iacBinaries ?? ["terraform"]).includes(requiredBinary));
  const busy = matching.reduce((n, agent) => n + Number(claimedAgentIds.has(agent.id)), 0);
  return {
    id: pool.id,
    name: pool.name,
    totalAgents,
    liveAgents: live.length,
    matchingAgents: matching.length,
    availableAgents: matching.length - busy,
    busyAgents: busy,
    staleAgents: totalAgents - live.length,
  };
}

type PoolInspection = Readonly<{
  pool: QueueInspection["agentPool"];
  reasonCode: string | null;
  reason: string | null;
  constraints: readonly string[];
}>;

async function inspectPool(
  workspace: WorkspaceRow,
  requiredBinary: string,
  snapshot: PoolSnapshot | undefined,
): Promise<PoolInspection> {
  if (snapshot === undefined || snapshot.pool.orgId !== workspace.orgId) {
    return {
      pool: NO_POOL,
      reasonCode: "agent-pool-missing",
      reason: "The workspace points at an agent pool that is missing or belongs to another organization.",
      constraints: ["agent-pool must exist and belong to the workspace organization"],
    };
  }
  const summary = snapshot.summary(requiredBinary);
  const allowed = await agentPoolAllowsWorkspace(
    snapshot.pool,
    workspace.id,
    workspace.projectId,
    snapshot.workspaces,
    snapshot.projects,
  );
  if (!allowed) {
    return {
      pool: summary,
      reasonCode: "agent-pool-scope",
      reason: "The agent pool is not allowed to execute this workspace.",
      constraints: ["agent-pool workspace/project scope must include this workspace"],
    };
  }
  if (summary.matchingAgents === 0) {
    return {
      pool: summary,
      reasonCode: "no-eligible-agent",
      reason: `No live agent in this pool advertises the required ${requiredBinary} capability.`,
      constraints: [`live agent with iac-binaries including ${requiredBinary}`],
    };
  }
  if (summary.availableAgents === 0) {
    return {
      pool: summary,
      reasonCode: "all-eligible-agents-busy",
      reason: `All ${summary.matchingAgents} live agents with ${requiredBinary} capability already have a claimed job.`,
      constraints: [`live ${requiredBinary} agent without a claimed job`],
    };
  }
  return {
    pool: summary,
    reasonCode: null,
    reason: null,
    constraints: [`live ${requiredBinary} agent without a claimed job`],
  };
}

async function inspectQueuedAgentJob(
  run: RunRow,
  workspace: WorkspaceRow,
  job: QueuedJob,
  context: QueueSnapshot,
): Promise<QueueInspection> {
  const requiredBinary = job.iacBinary || binaryFor(workspace);
  const base = baseInspection(run, workspace, context);
  const poolInspection = await context.pool(workspace, requiredBinary);
  const position = job.position;
  const constraints = [...poolInspection.constraints];
  if (job.phase === "apply") constraints.push("workspace must be unlocked before an apply claim");
  if (job.phase === "plan") constraints.push("run must remain in plan_queued while waiting");
  if (run.status !== (job.phase === "plan" ? "plan_queued" : "apply_queued")) {
    return withPosition(
      {
        ...base,
        state: "blocked",
        reasonCode: "run-state-changed",
        reason: "The queued job no longer matches the run state required by the claim path.",
        phase: job.phase as "plan" | "apply",
        requiredCapabilities: [requiredBinary],
        competingJobClass: "run",
        constraints,
        agentPool: poolInspection.pool,
      },
      position,
    );
  }
  if (poolInspection.reasonCode !== null) {
    return withPosition(
      {
        ...base,
        state: "waiting",
        reasonCode: poolInspection.reasonCode,
        reason: poolInspection.reason ?? "The agent pool is not currently claimable.",
        phase: job.phase as "plan" | "apply",
        requiredCapabilities: [requiredBinary],
        competingJobClass: "run",
        constraints,
        agentPool: poolInspection.pool,
      },
      position,
    );
  }
  if (job.phase === "apply" && workspace.locked === true) {
    return withPosition(
      {
        ...base,
        state: "waiting",
        reasonCode: "workspace-lock",
        reason:
          workspace.lockedReason === null || workspace.lockedReason === ""
            ? "The workspace is locked, so the apply claim will retry later."
            : `The workspace is locked: ${workspace.lockedReason}`,
        phase: "apply",
        requiredCapabilities: [requiredBinary],
        competingJobClass: "run",
        constraints,
        agentPool: poolInspection.pool,
      },
      position,
    );
  }
  return withPosition(
    {
      ...base,
      state: "ready",
      reasonCode: "agent-capacity-available",
      reason: `A live ${requiredBinary} agent is available; the next poll may claim this job.`,
      phase: job.phase as "plan" | "apply",
      requiredCapabilities: [requiredBinary],
      competingJobClass: "run",
      constraints,
      agentPool: poolInspection.pool,
    },
    position,
  );
}

function pendingEarlyBlock(
  base: QueueInspection,
  position: number | null,
  workspace: WorkspaceRow,
  context: QueueSnapshot,
): QueueInspection | null {
  const phase = "plan" as const;
  const maintenance = maintenanceSnapshot();
  if (maintenance.active || isMaintenanceActive()) {
    return withPosition(
      {
        ...base,
        state: "blocked",
        reasonCode: "maintenance",
        reason: maintenance.reason ?? "Run claims are paused while maintenance mode is active.",
        phase,
        constraints: ["maintenance gate must be open"],
      },
      position,
    );
  }
  if (context.workerDraining === true) {
    return withPosition(
      {
        ...base,
        state: "blocked",
        reasonCode: "worker-draining",
        reason: "The worker is draining and will not claim new runs.",
        phase,
        constraints: ["worker drain must be inactive"],
      },
      position,
    );
  }
  const storageReason = storageDegradedReason();
  if (storageReason !== null) {
    return withPosition(
      {
        ...base,
        state: "blocked",
        reasonCode: "storage-degraded",
        reason: `Run claims are paused: ${storageReason}`,
        phase,
        constraints: ["storage health must be normal"],
      },
      position,
    );
  }
  if (workspace.locked === true) {
    return withPosition(
      {
        ...base,
        state: "waiting",
        reasonCode: "workspace-lock",
        reason:
          workspace.lockedReason === null || workspace.lockedReason === ""
            ? "The workspace is locked; this run waits for it to be unlocked."
            : `The workspace is locked: ${workspace.lockedReason}`,
        phase,
        constraints: ["workspace must be unlocked"],
        workspace: { ...base.workspace, serializationBlocked: false },
      },
      position,
    );
  }
  return null;
}

function pendingAgentInspection(
  base: QueueInspection,
  position: number | null,
  requiredBinary: string,
  poolInspection: DeepReadonly<PoolInspection>,
): QueueInspection {
  const phase = "plan" as const;
  const poolBase = {
    ...base,
    phase,
    requiredCapabilities: [requiredBinary],
    competingJobClass: "run",
    agentPool: poolInspection.pool,
    constraints: poolInspection.constraints,
  };
  if (poolInspection.reasonCode !== null) {
    return withPosition(
      {
        ...poolBase,
        state:
          poolInspection.reasonCode === "agent-pool-scope" || poolInspection.reasonCode === "agent-pool-missing"
            ? "blocked"
            : "waiting",
        reasonCode: poolInspection.reasonCode,
        reason: poolInspection.reason ?? "The agent pool is not currently claimable.",
      },
      position,
    );
  }
  return withPosition(
    {
      ...poolBase,
      state: "ready",
      reasonCode: "agent-capacity-available",
      reason: "The worker can enqueue this run for a compatible agent on its next poll.",
    },
    position,
  );
}

function pendingLocalInspection(
  base: QueueInspection,
  position: number | null,
  workspace: WorkspaceRow,
  context: QueueSnapshot,
): QueueInspection {
  const phase = "plan" as const;
  if (workspace.executionMode === "local") {
    return withPosition(
      {
        ...base,
        state: "blocked",
        reasonCode: "local-execution-disabled",
        reason: "This workspace is configured for local execution; the server will not claim this remote run.",
        phase,
        constraints: ["workspace execution mode must not be local"],
      },
      position,
    );
  }
  const limit = context.localConcurrencyLimit;
  const executing = context.localExecuting;
  if (limit !== undefined && executing !== undefined && executing >= limit) {
    return withPosition(
      {
        ...base,
        state: "waiting",
        reasonCode: "local-capacity",
        reason: `All ${limit} local execution slots are busy.`,
        phase,
        constraints: [`local executions below concurrency limit (${executing}/${limit})`],
      },
      position,
    );
  }
  return withPosition(
    {
      ...base,
      state: "ready",
      reasonCode: "local-capacity-available",
      reason: "A local execution slot is available; the worker can claim this run on its next poll.",
      phase,
      constraints: ["workspace serialization permits this run", "local execution slot available"],
    },
    position,
  );
}

async function inspectPendingRun(
  run: RunRow,
  workspace: WorkspaceRow,
  context: QueueSnapshot,
): Promise<QueueInspection> {
  const base = baseInspection(run, workspace, context);
  const position = context.position(run.id);
  const early = pendingEarlyBlock(base, position, workspace, context);
  if (early !== null) return early;
  const blocker = context.blocker(run);
  if (blocker !== undefined) {
    return withPosition(
      {
        ...base,
        state: "waiting",
        reasonCode: "workspace-serialization",
        reason: `Another ${blocker} run is using this workspace.`,
        phase: "plan",
        constraints: ["workspace serialization permits one blocking run"],
        workspace: { ...base.workspace, serializationBlocked: true },
      },
      position,
    );
  }
  if (workspace.executionMode === "agent") {
    const requiredBinary = binaryFor(workspace);
    const poolInspection = await context.pool(workspace, requiredBinary);
    return pendingAgentInspection(base, position, requiredBinary, poolInspection);
  }
  return pendingLocalInspection(base, position, workspace, context);
}

function confirmedScheduleBlock(base: QueueInspection, run: RunRow, now: number): QueueInspection | null {
  const scheduledAt = run.scheduledAt;
  if (scheduledAt === null || scheduledAt === undefined) {
    return {
      ...base,
      state: "waiting",
      reasonCode: "awaiting-apply",
      reason: "The plan is confirmed and is waiting for an apply action.",
      phase: "apply",
      constraints: ["an apply action or schedule is required"],
    };
  }
  if (scheduledAt > now) {
    return {
      ...base,
      state: "waiting",
      reasonCode: "scheduled",
      reason: "The scheduled apply time has not arrived.",
      phase: "apply",
      scheduledAt: iso(scheduledAt),
      constraints: ["scheduled-at must be in the past"],
    };
  }
  return null;
}

function confirmedLockBlock(base: QueueInspection, workspace: WorkspaceRow): QueueInspection | null {
  if (workspace.locked !== true) return null;
  return {
    ...base,
    state: "waiting",
    reasonCode: "workspace-lock",
    reason:
      workspace.lockedReason === null || workspace.lockedReason === ""
        ? "The scheduled apply is waiting for the workspace lock to clear."
        : `The workspace is locked: ${workspace.lockedReason}`,
    phase: "apply",
    constraints: ["workspace must be unlocked"],
  };
}

function confirmedAgentApply(
  base: QueueInspection,
  requiredBinary: string,
  poolInspection: DeepReadonly<PoolInspection>,
): QueueInspection {
  return {
    ...base,
    state:
      poolInspection.reasonCode === null
        ? "ready"
        : poolInspection.reasonCode === "agent-pool-scope" || poolInspection.reasonCode === "agent-pool-missing"
          ? "blocked"
          : "waiting",
    reasonCode: poolInspection.reasonCode ?? "agent-capacity-available",
    reason: poolInspection.reason ?? "A compatible agent is available; the scheduled apply can be queued.",
    phase: "apply",
    requiredCapabilities: [requiredBinary],
    competingJobClass: "run",
    constraints: poolInspection.constraints,
    agentPool: poolInspection.pool,
  };
}

function confirmedLocalApply(base: QueueInspection, context: QueueSnapshot): QueueInspection {
  if (
    context.localConcurrencyLimit !== undefined &&
    context.localExecuting !== undefined &&
    context.localExecuting >= context.localConcurrencyLimit
  ) {
    return {
      ...base,
      state: "waiting",
      reasonCode: "local-capacity",
      reason: `All ${context.localConcurrencyLimit} local execution slots are busy.`,
      phase: "apply",
      constraints: [
        `local executions below concurrency limit (${context.localExecuting}/${context.localConcurrencyLimit})`,
      ],
    };
  }
  return {
    ...base,
    state: "ready",
    reasonCode: "local-capacity-available",
    reason: "The scheduled apply is due and a local execution slot is available.",
    phase: "apply",
    constraints: ["apply gates must be open", "local execution slot available"],
  };
}

async function inspectConfirmedRun(
  run: RunRow,
  workspace: WorkspaceRow,
  context: QueueSnapshot,
): Promise<QueueInspection> {
  const base = baseInspection(run, workspace, context);
  const scheduled = confirmedScheduleBlock(base, run, context.now);
  if (scheduled !== null) return scheduled;
  const locked = confirmedLockBlock(base, workspace);
  if (locked !== null) return locked;
  const gateReason = await context.applyGate();
  if (gateReason !== null) {
    return {
      ...base,
      state: "waiting",
      reasonCode: "apply-gate",
      reason: gateReason,
      phase: "apply",
      constraints: ["approval, maintenance and storage apply gates must be open"],
    };
  }
  if (workspace.executionMode === "local") {
    return {
      ...base,
      state: "blocked",
      reasonCode: "local-execution-disabled",
      reason: "This workspace is configured for local execution; the server will not dispatch this scheduled apply.",
      phase: "apply",
      constraints: ["workspace execution mode must not be local"],
    };
  }
  if (workspace.executionMode === "agent") {
    const requiredBinary = binaryFor(workspace);
    const poolInspection = await context.pool(workspace, requiredBinary);
    return confirmedAgentApply(base, requiredBinary, poolInspection);
  }
  return confirmedLocalApply(base, context);
}

async function inspectRunQueue(run: RunRow, context: QueueSnapshot): Promise<QueueInspection> {
  const now = context.now;
  const workspace = context.workspace(run.workspaceId);
  if (workspace === undefined) {
    return {
      state: "unknown",
      reasonCode: "workspace-missing",
      reason: "The run references a workspace that no longer exists.",
      phase: queuePhase(run),
      position: null,
      positionQualified: false,
      positionAsOf: new Date(now).toISOString(),
      positionNote: null,
      scheduledAt: iso(run.scheduledAt),
      requiredCapabilities: [],
      competingJobClass: null,
      constraints: [],
      workspace: {
        id: run.workspaceId,
        name: "Unknown workspace",
        locked: false,
        lockReason: null,
        serializationBlocked: false,
      },
      agentPool: NO_POOL,
    };
  }
  if (FINAL_RUN_STATUSES.includes(run.status)) return baseInspection(run, workspace, context);
  if (run.status === "pending" || run.status === "queuing") return inspectPendingRun(run, workspace, context);
  if (run.status === "confirmed") return inspectConfirmedRun(run, workspace, context);
  if (run.status === "plan_queued" || run.status === "apply_queued") {
    const job = context.job(run);
    if (job === undefined) {
      return {
        ...baseInspection(run, workspace, context),
        state: "unknown",
        reasonCode: "job-missing",
        reason: "The run is queued but its agent job is not present; worker reconciliation will decide its next state.",
      };
    }
    return inspectQueuedAgentJob(run, workspace, job, context);
  }
  const running = baseInspection(run, workspace, context);
  return {
    ...running,
    state: "running",
    reasonCode: "already-running",
    reason: "The scheduler has claimed this run and it is executing.",
    phase: queuePhase(run),
  };
}

/** Convert internal names to the JSON:API field names used by admin clients. */
function queueInspectionResource(value: QueueInspection): Record<string, unknown> {
  return {
    state: value.state,
    "reason-code": value.reasonCode,
    reason: value.reason,
    phase: value.phase,
    position: value.position,
    "position-qualified": value.positionQualified,
    "position-as-of": value.positionAsOf,
    "position-note": value.positionNote,
    "scheduled-at": value.scheduledAt,
    "required-capabilities": value.requiredCapabilities,
    "competing-job-class": value.competingJobClass,
    "eligibility-constraints": value.constraints,
    workspace: {
      id: value.workspace.id,
      name: value.workspace.name,
      locked: value.workspace.locked,
      "lock-reason": value.workspace.lockReason,
      "serialization-blocked": value.workspace.serializationBlocked,
    },
    "agent-pool": {
      id: value.agentPool.id,
      name: value.agentPool.name,
      "total-agents": value.agentPool.totalAgents,
      "live-agents": value.agentPool.liveAgents,
      "matching-agents": value.agentPool.matchingAgents,
      "available-agents": value.agentPool.availableAgents,
      "busy-agents": value.agentPool.busyAgents,
      "stale-agents": value.agentPool.staleAgents,
    },
  };
}

type PoolSnapshot = Readonly<{
  pool: PoolRow;
  summary: (binary: string) => QueueInspection["agentPool"];
  workspaces: Readonly<ReadonlySet<string>>;
  projects: Readonly<ReadonlySet<string>>;
}>;

// Both per-run eligibility and the capacity panel use the same agents and claims.
// Fetch grants only for workspaces and projects on the inspected page.
async function loadPools(page: readonly WorkspaceRow[], now: number) {
  const scoped = page.filter((w) => w.agentPoolId !== null);
  const projectIds = [...new Set(scoped.flatMap((w) => (w.projectId === null ? [] : [w.projectId])))];
  const [pools, agentsInService, queued, claimed, wsGrants, projectGrants] = await Promise.all([
    db.query.agentPools.findMany(),
    db.query.agents.findMany({
      columns: { id: true, agentPoolId: true, status: true, lastPingAt: true, iacBinaries: true },
    }),
    db
      .select({ poolId: agentJobs.agentPoolId, total: count() })
      .from(agentJobs)
      .where(eq(agentJobs.status, "queued"))
      .groupBy(agentJobs.agentPoolId),
    db.query.agentJobs.findMany({
      where: eq(agentJobs.status, "claimed"),
      columns: { agentPoolId: true, agentId: true },
    }),
    scoped.length === 0
      ? []
      : db.query.agentPoolAllowedWorkspaces.findMany({
          where: inArray(
            agentPoolAllowedWorkspaces.workspaceId,
            scoped.map((w) => w.id),
          ),
          columns: { agentPoolId: true, workspaceId: true },
        }),
    projectIds.length === 0
      ? []
      : db.query.agentPoolAllowedProjects.findMany({
          where: inArray(agentPoolAllowedProjects.projectId, projectIds),
          columns: { agentPoolId: true, projectId: true },
        }),
  ]);
  const groupedAgents = Map.groupBy(agentsInService, (a) => a.agentPoolId);
  const groupedClaims = Map.groupBy(claimed, (a) => a.agentPoolId);
  const groupedWorkspaces = Map.groupBy(wsGrants, (a) => a.agentPoolId);
  const groupedProjects = Map.groupBy(projectGrants, (a) => a.agentPoolId);
  const jobs = new Map(queued.map(({ poolId, total }) => [poolId, total]));
  const snapshots = new Map<string, PoolSnapshot>();
  const capacity = pools.map((pool) => {
    const poolAgents = groupedAgents.get(pool.id) ?? [];
    const claims = groupedClaims.get(pool.id) ?? [];
    const busy = new Set(claims.flatMap((row) => (row.agentId === null ? [] : [row.agentId])));
    const live = poolAgents.filter((agent) => isAgentLiveForClaim(agent, now));
    const summaries = new Map<string, QueueInspection["agentPool"]>();
    snapshots.set(pool.id, {
      pool,
      workspaces: new Set(groupedWorkspaces.get(pool.id)?.map((r) => r.workspaceId)),
      projects: new Set(groupedProjects.get(pool.id)?.map((r) => r.projectId)),
      summary(binary) {
        const cached = summaries.get(binary);
        if (cached !== undefined) return cached;
        const summary = poolSummary(pool, live, poolAgents.length, busy, binary);
        summaries.set(binary, summary);
        return summary;
      },
    });
    return {
      id: pool.id,
      name: pool.name,
      agents: poolAgents.length,
      "live-agents": live.length,
      "available-agents": live.filter((a) => !busy.has(a.id)).length,
      "queued-jobs": jobs.get(pool.id) ?? 0,
      "claimed-jobs": claims.length,
    };
  });
  return {
    capacity: {
      "snapshot-at": new Date(now).toISOString(),
      "heartbeat-timeout-ms": configuredHeartbeatTimeoutMs(),
      pools: capacity,
    },
    pool: async (workspace: WorkspaceRow, binary: string): Promise<PoolInspection> =>
      inspectPool(workspace, binary, workspace.agentPoolId === null ? undefined : snapshots.get(workspace.agentPoolId)),
  };
}

/** Read one bounded page of diagnostics. The number of reads is independent of queue length. */
export async function inspectRunQueues(
  rows: readonly RunRow[],
  options: QueueInspectorContext,
): Promise<{
  capacity: Record<string, unknown>;
  inspections: Record<string, unknown>[];
}> {
  const ids = [...new Set(rows.map((r) => r.workspaceId))];
  const [page, position, blocker, job] = await Promise.all([
    ids.length === 0
      ? []
      : db.query.workspaces.findMany({
          where: inArray(workspaces.id, ids),
          columns: {
            id: true,
            name: true,
            orgId: true,
            projectId: true,
            locked: true,
            lockedReason: true,
            agentPoolId: true,
            iacBinary: true,
            executionMode: true,
          },
        }),
    pendingPositions(rows),
    serializationBlockers(rows),
    queuedJobs(rows),
  ]);
  const byId = new Map(page.map((w) => [w.id, w]));
  const { capacity, pool } = await loadPools(page, options.now);
  let gate: Promise<string | null> | undefined;
  const context: QueueSnapshot = {
    ...options,
    pool,
    position,
    blocker,
    job,
    workspace: (id) => byId.get(id),
    applyGate: async () => (gate ??= applyGateBlockReason(new Date(options.now))),
  };
  const inspections = await Promise.all(
    rows.map(async (run) => queueInspectionResource(await inspectRunQueue(run, context))),
  );
  return { capacity, inspections };
}
