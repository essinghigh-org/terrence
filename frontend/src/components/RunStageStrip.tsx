import { Check, Circle, CircleDot, Minus, Pause, X } from "lucide-react";
import { formatExplainElapsed } from "@/lib/run-detail-format";
import { resolvePhaseStatus, resolveRunDisplay, type RunDisplay } from "@/lib/run-status";
import { cn } from "@/lib/utils";

/**
 * Where the run is, in one line.
 *
 * The page previously reported progress only through two large collapsible
 * sections whose headings embedded their own status ("Plan Finished", "Apply
 * Needs Confirmation"), so answering "where is this run?" meant reading two
 * headings, a header badge and a timestamp table, any of which could be a
 * refresh behind the others. This derives every stage from one status value,
 * so it cannot disagree with itself.
 */

export type StageState = "pending" | "active" | "waiting" | "done" | "failed" | "stopped" | "skipped";

export type Stage = Readonly<{
  id: (typeof STAGE_ORDER)[number];
  label: string;
  state: StageState;
  startedAt: string | null;
  finishedAt: string | null;
  durationLabel: string | null;
  waitingReason: string | null;
}>;

const STAGE_ORDER = ["queue", "plan", "policy", "apply"] as const;

const STAGE_LABELS: Readonly<Record<(typeof STAGE_ORDER)[number], string>> = {
  queue: "Queue",
  plan: "Plan",
  policy: "Checks",
  apply: "Apply",
};

/** First recorded timestamp key wins, in lifecycle order. */
const STAGE_START_KEYS: Readonly<Record<Stage["id"], readonly string[]>> = {
  queue: ["pending-at"],
  plan: ["pre-plan-running-at", "planning-at"],
  policy: ["cost-estimating-at", "policy-checking-at"],
  apply: ["confirmed-at", "applying-at"],
};

const STAGE_FINISH_KEYS: Readonly<Record<Stage["id"], readonly string[]>> = {
  queue: ["pre-plan-running-at", "planning-at"],
  plan: ["planned-at", "planned-and-finished-at", "planned-and-saved-at", "cost-estimating-at", "policy-checking-at"],
  policy: [
    "post-plan-completed-at",
    "policy-checked-at",
    "cost-estimated-at",
    "confirmed-at",
    "apply-queued-at",
    "applying-at",
  ],
  apply: ["applied-at", "errored-at", "unreachable-at", "canceled-at", "force-canceled-at"],
};

function firstTimestamp(timestamps: Readonly<Record<string, string>>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = timestamps[key];
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}

function policyStageDone(status: string, reached: (key: string) => boolean): boolean {
  if (
    [
      "policy_checking",
      "cost_estimating",
      "post_plan_running",
      "policy_override",
      "policy_soft_failed",
      "policy_hard_failed",
    ].includes(status)
  )
    return false;
  return (
    status === "planned_and_finished" ||
    reached("policy-checked-at") ||
    reached("post-plan-completed-at") ||
    ["policy_checked", "post_plan_completed", "needs_confirmation", "planned_and_saved"].includes(status)
  );
}

/**
 * Build the stage strip.
 *
 * Terminal statuses carry no stage of their own — a run that errored could
 * have errored anywhere — so the timestamps decide how far it got, and the
 * stage it stopped in is marked failed while later stages are skipped rather
 * than left looking pending forever.
 */
export function resolveStages(
  status: string,
  timestamps: Readonly<Record<string, string>>,
  options: Readonly<{
    planOnly: boolean;
    hasPolicyChecks: boolean;
    executionMode?: string | null | undefined;
    positionInQueue?: number | null | undefined;
    scheduledAt?: string | null | undefined;
    waitingReason?: string | null | undefined;
  }>,
): readonly Stage[] {
  const display: RunDisplay = resolveRunDisplay({
    status,
    "status-timestamps": timestamps,
    "execution-mode": options.executionMode,
    "plan-only": options.planOnly,
    "position-in-queue": options.positionInQueue,
    "scheduled-at": options.scheduledAt,
    "waiting-reason": options.waitingReason,
  });
  // The reader-facing model calls this phase "Checks" while the strip keeps
  // its historical internal id, "policy". Keep the mapping at this boundary
  // so waits still land on the visible checks stage.
  const currentStage: Stage["id"] = display.stage === "checks" ? "policy" : display.stage;
  const currentIndex = STAGE_ORDER.indexOf(currentStage);
  const reached = (key: string): boolean => Boolean(timestamps[key]);
  const policyReached = ["policy-checking-at", "cost-estimating-at", "post-plan-running-at"].some(reached);
  const failed = display.outcome === "failed";
  const stopped = failed || display.outcome === "canceled" || display.outcome === "discarded";
  const stageDone: Readonly<Record<Stage["id"], boolean>> = {
    queue: currentIndex > 0,
    plan: resolvePhaseStatus(status, "plan", timestamps) === "finished",
    policy: policyStageDone(status, reached),
    apply: resolvePhaseStatus(status, "apply", timestamps) === "finished",
  };

  const stateFor = (id: Stage["id"]): StageState => {
    if (STAGE_ORDER.indexOf(id) < currentIndex || stageDone[id]) return "done";
    if (stopped) {
      if (id !== currentStage) return "skipped";
      return failed ? "failed" : "stopped";
    }
    if (id === "apply" && status === "planned_and_finished") return "skipped";
    if (id !== currentStage) return "pending";
    return display.waitingReason !== null ? "waiting" : "active";
  };

  const timeFor = (id: Stage["id"]): Readonly<{ startedAt: string | null; finishedAt: string | null }> => {
    const startedAt = firstTimestamp(timestamps, STAGE_START_KEYS[id]);
    const finishedAt = firstTimestamp(timestamps, STAGE_FINISH_KEYS[id]);
    return { startedAt: startedAt ?? null, finishedAt: finishedAt ?? null };
  };
  const durationFor = (startedAt: string | null, finishedAt: string | null, state: StageState): string | null => {
    if (startedAt === null) return null;
    const start = Date.parse(startedAt);
    const end =
      finishedAt === null && state === "active" ? Date.now() : finishedAt === null ? null : Date.parse(finishedAt);
    if (!Number.isFinite(start) || end === null || !Number.isFinite(end) || end < start) return null;
    return formatExplainElapsed((end - start) / 1000);
  };

  return (
    STAGE_ORDER
      // The policy stage is noise on an instance with no policies configured and
      // no cost estimation: it would sit permanently grey between two real
      // stages. Show it only once something has actually run there.
      .filter(
        (id: Stage["id"]): boolean =>
          id !== "policy" || options.hasPolicyChecks || policyReached || currentStage === "policy",
      )
      .filter((id: Stage["id"]): boolean => id !== "apply" || !options.planOnly)
      .map((id: Stage["id"]): Stage => {
        const state = stateFor(id);
        const times = timeFor(id);
        return {
          id,
          label: STAGE_LABELS[id],
          state,
          ...times,
          durationLabel: durationFor(times.startedAt, times.finishedAt, state),
          waitingReason: state === "waiting" ? display.waitingLabel : null,
        };
      })
  );
}

const STAGE_VISUALS = {
  done: { icon: Check, label: "Complete", color: "bg-success-surface text-success-text" },
  active: { icon: CircleDot, label: "In progress", color: "bg-info/10 text-info-foreground" },
  waiting: { icon: Pause, label: "Waiting", color: "bg-warning/15 text-warning-text" },
  failed: { icon: X, label: "Failed", color: "bg-destructive/10 text-destructive" },
  stopped: { icon: Minus, label: "Stopped", color: "bg-muted text-muted-foreground" },
  skipped: { icon: Minus, label: "Skipped", color: "bg-muted text-muted-foreground" },
  pending: { icon: Circle, label: "Pending", color: "bg-muted text-muted-foreground" },
} as const;

function StageStep({ stage }: Readonly<{ stage: Stage }>): React.JSX.Element {
  const { icon: Icon, color, label } = STAGE_VISUALS[stage.state];
  const reason = stage.waitingReason === "Needs confirmation" ? null : stage.waitingReason;
  return (
    <>
      <span className={cn("grid size-7 shrink-0 place-items-center rounded-full", color)}>
        <Icon className="size-4" aria-hidden="true" strokeWidth={2.25} />
      </span>
      <span className="min-w-0">
        <span className="block font-semibold">{stage.label}</span>
        <span className="block text-xs text-muted-foreground">
          <span className={reason !== null ? "sm:hidden" : undefined}>{label}</span>
          {reason !== null && <span className="hidden sm:inline">{reason}</span>}
          {stage.durationLabel !== null && (
            <span className="hidden tabular-nums sm:inline"> · {stage.durationLabel}</span>
          )}
        </span>
      </span>
    </>
  );
}

export function RunStageStrip({
  stages,
  className,
}: Readonly<{ stages: readonly Stage[]; className?: string }>): React.JSX.Element {
  return (
    <ol
      aria-label="Run progress"
      className={cn(
        "grid grid-flow-col auto-cols-fr divide-x overflow-hidden rounded-lg border bg-card text-center text-xs sm:text-left sm:text-sm",
        className,
      )}
    >
      {stages.map(
        (stage): React.JSX.Element => (
          <li
            key={stage.id}
            aria-current={stage.state === "active" || stage.state === "waiting" ? "step" : undefined}
            className={cn(
              "flex min-w-0 flex-col items-center gap-1.5 px-1 py-3 sm:flex-row sm:gap-3 sm:px-4",
              stage.state === "active" && "bg-info/5",
              stage.state === "waiting" && "bg-warning/5",
              stage.state === "failed" && "bg-destructive/5",
              (stage.state === "pending" || stage.state === "skipped") && "text-muted-foreground",
            )}
          >
            <StageStep stage={stage} />
          </li>
        ),
      )}
    </ol>
  );
}
