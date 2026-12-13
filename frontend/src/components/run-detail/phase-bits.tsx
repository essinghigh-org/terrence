import { useMemo, useState, type ReactNode } from "react";
import { AlertCircle, CheckCircle2, ChevronRight, Circle, Clock, Maximize2, Sparkles, XCircle } from "lucide-react";
import { cn, formatDateTime, formatRelativeTime } from "@/lib/utils";
import { isNumber } from "@/lib/type-guards";
import { resolvePhaseCompletion } from "@/lib/run-detail-model";
import { formatPhaseState, phaseTone, TONE_ACCENT } from "@/lib/run-status";
import type { PhaseResource } from "@/lib/run-view-state";
import type { PhaseOpen } from "@/lib/use-phase-open";
import { extractDiagnostics, type TerraformDiagnostic } from "@/lib/diagnostics";
import { DiagnosticsBanner } from "../DiagnosticsBanner";
import { RunLogOutput } from "../RunLogOutput";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Disclosure } from "../ui/disclosure";

/**
 * Phase icons take their colour from the shared tone map so the plan and apply
 * headings, the header badge and the stage strip cannot land on three
 * different colours for one run.
 */
function PhaseIcon({ status }: Readonly<{ status: string }>): React.JSX.Element {
  const accent = TONE_ACCENT[phaseTone(status)];
  if (status === "finished") return <CheckCircle2 className={cn("size-5", accent)} aria-hidden="true" />;
  if (status === "errored" || status === "unreachable")
    return <XCircle className={cn("size-5", accent)} aria-hidden="true" />;
  if (status === "canceled") return <AlertCircle className={cn("size-5", accent)} aria-hidden="true" />;
  if (status === "running") {
    return (
      <span className="relative flex size-5 items-center justify-center">
        <Spinner className={cn("size-5 motion-reduce:animate-none", accent)} aria-label="Phase running" />
      </span>
    );
  }
  if (status === "queued") return <Clock className={cn("size-5", accent)} aria-hidden="true" />;
  return <Circle className="size-5 text-muted-foreground/40" aria-hidden="true" />;
}

export function ResourceCounts({
  additions,
  changes,
  destructions,
  imports,
  status,
}: Readonly<{
  additions: number | null | undefined;
  changes: number | null | undefined;
  destructions: number | null | undefined;
  imports?: number | null;
  status: string;
}>): React.JSX.Element {
  const pending = ["pending", "queued", "running"].includes(status);
  if (pending || !isNumber(additions) || !isNumber(changes) || !isNumber(destructions)) {
    return (
      <span className="text-xs font-medium text-muted-foreground">
        {pending ? "Resources pending" : "Resources unavailable"}
      </span>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-medium tabular-nums">
      {isNumber(imports) && imports > 0 && <span className="text-foreground">&amp;{imports} to import</span>}
      <span className="text-success-text">+{additions} to add</span>
      <span className="text-info-foreground">~{changes} to change</span>
      <span className="text-destructive">−{destructions} to destroy</span>
    </div>
  );
}

function PhaseMeta({
  phase,
  status,
  timestamps,
  logUrl,
}: Readonly<{
  phase: "plan" | "apply";
  status: string;
  timestamps: Readonly<Record<string, string>>;
  logUrl: string | null | undefined;
}>): React.JSX.Element {
  const completion = resolvePhaseCompletion({ phase, status, timestamps, logUrl });
  const { started, completed, completedLabel, hasLogUrl, phaseDurationLabel } = completion;
  if (started === undefined && completed === undefined && !hasLogUrl) return <></>;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {started !== undefined && (
        <span>
          Started{" "}
          <time dateTime={started} title={formatDateTime(started)}>
            {formatRelativeTime(started)}
          </time>
        </span>
      )}
      {completed !== undefined && (
        <span>
          {completedLabel}{" "}
          <time dateTime={completed} title={formatDateTime(completed)}>
            {formatRelativeTime(completed)}
          </time>
          {phaseDurationLabel !== null && phaseDurationLabel !== "Unavailable" && (
            <span title="Phase duration"> · {phaseDurationLabel}</span>
          )}
        </span>
      )}
      {hasLogUrl && <span>Raw log available</span>}
    </div>
  );
}

function ApplyDiagnosticsFallback({ applyStatus }: Readonly<{ applyStatus: string }>): React.JSX.Element | null {
  if (["errored", "unreachable"].includes(applyStatus)) {
    return (
      <section
        aria-labelledby="apply-diagnostics-heading"
        className="border-t border-destructive/30 bg-destructive/10 px-5 py-4"
      >
        <h4 id="apply-diagnostics-heading" className="text-sm font-semibold text-destructive">
          Diagnostics
        </h4>
        <pre className="mt-3 max-h-[420px] overflow-auto whitespace-pre-wrap rounded-md border border-destructive/30 bg-background p-4 font-mono text-xs leading-5 text-destructive">
          The apply failed before diagnostic output became available.
        </pre>
      </section>
    );
  }
  return null;
}

type RunPhaseProps = Readonly<{
  phase: "plan" | "apply";
  status: string;
  artifact: PhaseResource | null;
  timestamps: Readonly<Record<string, string>>;
  structured: boolean;
  log: string;
  fallback: string;
  truncated: boolean;
  wrap: boolean;
  onToggleWrap: () => void;
  showApply: boolean;
  onOpenFullscreen: (phase: "plan" | "apply") => void;
  phaseOpen: PhaseOpen;
  explain: (() => void) | null;
  counts?: ReactNode;
  children: ReactNode;
}>;

function PhaseDiagnostics({ phase, status, log }: Pick<RunPhaseProps, "phase" | "status" | "log">): React.JSX.Element {
  const { errors, warnings } = useMemo((): { errors: TerraformDiagnostic[]; warnings: TerraformDiagnostic[] } => {
    const diagnostics = extractDiagnostics(log);
    return {
      errors: diagnostics.filter((item): boolean => item.severity === "error"),
      warnings: diagnostics.filter((item): boolean => item.severity === "warning"),
    };
  }, [log]);
  return (
    <>
      {errors.length > 0 ? (
        <DiagnosticsBanner severity="error" diagnostics={errors} collapsible />
      ) : (
        phase === "apply" && <ApplyDiagnosticsFallback applyStatus={status} />
      )}
      {warnings.length > 0 && <DiagnosticsBanner severity="warning" diagnostics={warnings} collapsible />}
    </>
  );
}

/** The target can be inside two closed native disclosures. Opening them also
 * fires their normal toggle events, preserving the choice on live refresh. */
function scrollToPhaseLog(phase: "plan" | "apply"): void {
  const target = document.getElementById(`${phase}-log-viewer`);
  const panel = target?.closest("details");
  const log = target?.querySelector("details");
  if (target === null || panel == null || log == null) return;
  panel.open = true;
  log.open = true;
  log.querySelector("pre")?.focus({ preventScroll: true });
  target.scrollIntoView({ block: "start" });
}

function PhaseLog({
  phase,
  status,
  structured,
  showApply,
  onOpenFullscreen,
  log,
  truncated,
  wrap,
  onToggleWrap,
  artifact,
  fallback,
}: RunPhaseProps): React.JSX.Element {
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const open =
    expanded ?? (!structured || (phase === "plan" && ["running", "errored", "unreachable"].includes(status)));
  return (
    <div id={`${phase}-log-viewer`} className="relative scroll-mt-20 border-t">
      <Disclosure
        label={`Raw ${phase} log`}
        open={open}
        onToggle={(next): void => {
          if (next !== open) setExpanded(next);
        }}
        className="rounded-none border-0"
        summaryClassName="pr-16"
        bodyClassName="border-0"
      >
        <RunLogOutput
          active={status === "running"}
          phase={phase}
          truncated={truncated}
          wrap={wrap}
          onToggleWrap={onToggleWrap}
          logUrl={artifact?.attributes["log-read-url"]}
          {...(showApply ? { onPhaseChange: scrollToPhaseLog } : {})}
          className={cn(
            "max-h-[420px] overflow-auto border-t border-code-background bg-code-background p-4 font-mono text-xs leading-5 text-code-foreground",
            wrap ? "whitespace-pre-wrap" : "whitespace-pre",
          )}
        >
          {log !== "" ? log : fallback}
        </RunLogOutput>
      </Disclosure>
      <Button
        variant="ghost"
        size="icon-sm"
        className="absolute right-3 top-1.5"
        onClick={(): void => {
          onOpenFullscreen(phase);
        }}
        aria-label={`Open raw ${phase} log fullscreen`}
      >
        <Maximize2 aria-hidden="true" />
      </Button>
    </div>
  );
}

function PhaseSummary({ phase, status, timestamps, artifact, counts, explain }: RunPhaseProps): React.JSX.Element {
  return (
    <summary className="cursor-pointer list-none px-4 py-4 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-open/phase:border-b sm:px-5 [&::-webkit-details-marker]:hidden">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-3">
        <h2 id={`${phase}-heading`} className="flex flex-wrap items-center gap-2 font-semibold">
          <span aria-hidden="true">
            <PhaseIcon status={status} />
          </span>
          {phase === "plan" ? "Plan" : "Apply"}{" "}
          <span className="text-sm font-normal text-muted-foreground">{formatPhaseState(status)}</span>
        </h2>
        {explain !== null && (
          <Button
            variant="ghost"
            size="sm"
            className="order-last text-primary sm:order-none sm:ml-auto"
            onClick={(event: React.MouseEvent<HTMLButtonElement>): void => {
              event.preventDefault();
              event.stopPropagation();
              explain();
            }}
            aria-haspopup="dialog"
          >
            <Sparkles aria-hidden="true" />
            {phase === "plan" ? "Explain plan" : "Explain failure"}
          </Button>
        )}
        <ChevronRight
          className={cn(
            "ml-auto size-4 shrink-0 text-muted-foreground transition-transform group-open/phase:rotate-90",
            explain !== null && "sm:ml-0",
          )}
          aria-hidden="true"
        />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 empty:hidden sm:ml-7">
        <PhaseMeta
          phase={phase}
          status={status}
          timestamps={{ ...timestamps, ...artifact?.attributes["status-timestamps"] }}
          logUrl={artifact?.attributes["log-read-url"]}
        />
        {counts}
      </div>
    </summary>
  );
}

export function RunPhase(props: RunPhaseProps): React.JSX.Element {
  const { phase, status, structured, phaseOpen, children } = props;
  const isPlan = phase === "plan";
  const rendered = isPlan ? phaseOpen.planOpenRendered : phaseOpen.applyOpenRendered;
  const setExpanded = isPlan ? phaseOpen.setPlanExpanded : phaseOpen.setApplyExpanded;
  return (
    <details
      aria-labelledby={`${phase}-heading`}
      className={cn(
        "group/phase overflow-hidden rounded-lg border bg-card",
        phaseTone(status) === "danger" && "border-destructive/50",
      )}
      open={isPlan ? phaseOpen.planIsOpen : phaseOpen.applyIsOpen}
      onToggle={(event): void => {
        if (event.currentTarget.open !== rendered.current) setExpanded(event.currentTarget.open);
      }}
    >
      <PhaseSummary {...props} />
      {isPlan && ["errored", "failed", "unreachable"].includes(status) && (
        <div className="border-b border-destructive/20 bg-destructive/5 px-5 py-3">
          <p className="font-medium text-destructive">Plan failed</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Review the plan output below before starting another run.
          </p>
        </div>
      )}
      {structured && <PhaseDiagnostics phase={phase} status={status} log={props.log} />}
      {children}
      <PhaseLog {...props} />
    </details>
  );
}
