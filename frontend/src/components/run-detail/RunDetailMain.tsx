import type { ExplainKind } from "@/lib/api";
import type { TerraformDiagnostic } from "@/lib/diagnostics";
import type { CostModel, PlanCountSource } from "@/lib/run-detail-model";
import type { PhaseOpen } from "@/lib/use-phase-open";
import type { AssessmentCheck, PhaseResource, PolicyCheck, RunAttributes } from "@/lib/run-view-state";
import { PlanOutput, type PlanOutputSummary } from "../PlanOutput";
import { RecoveryWorkbench } from "../RecoveryWorkbench";
import { ApplyOutput } from "../ApplyOutput";
import { AssessmentSection } from "./AssessmentSection";
import { CostSection } from "./CostSection";
import { RunPhase, ResourceCounts } from "./phase-bits";
import { PolicySection } from "./PolicySection";

export type RunDetailMainProps = Readonly<{
  attributes: RunAttributes;
  runId: string;
  status: string;
  plan: PhaseResource | null;
  apply: PhaseResource | null;
  planStatus: string;
  applyStatus: string;
  planExplainerEnabled: boolean;
  onExplain: (kind: ExplainKind, refresh: boolean) => void;
  timestamps: Readonly<Record<string, string>>;
  planWarnings: readonly TerraformDiagnostic[];
  planErrors: readonly TerraformDiagnostic[];
  planLogs: string;
  planRawLogMessage: string;
  planLogTruncated: boolean;
  applyWarnings: readonly TerraformDiagnostic[];
  applyErrors: readonly TerraformDiagnostic[];
  applyLogs: string;
  applyRawLogMessage: string;
  applyLogTruncated: boolean;
  logWrap: boolean;
  onToggleWrap: () => void;
  onOpenFullscreen: (phase: "plan" | "apply") => void;
  onSummaryChange: (summary: PlanOutputSummary | null) => void;
  planCounts: PlanCountSource;
  planImportCount: number | null;
  applyWaitingReason: string | null;
  showApply: boolean;
  cost: CostModel;
  policyChecks: readonly PolicyCheck[];
  policySummary: string;
  hasFailedPolicy: boolean;
  showPolicyChecks: boolean;
  assessmentChecks: readonly AssessmentCheck[];
  refreshAll: () => void;
  onRerunCurrent: () => void;
  phaseOpen: PhaseOpen;
}>;

function ApplyCounts({
  apply,
  status,
  planImports,
}: Readonly<{ apply: PhaseResource | null; status: string; planImports: number | null }>): React.JSX.Element | null {
  if (status === "finished") return null;
  const counts = apply?.attributes;
  return (
    <ResourceCounts
      additions={counts?.["resource-additions"]}
      changes={counts?.["resource-changes"]}
      destructions={counts?.["resource-destructions"]}
      imports={counts?.["resource-imports"] ?? planImports}
      status={status}
    />
  );
}

/** The run page's main column: recovery, plan, cost, policy, health, apply. */
export function RunDetailMain(props: RunDetailMainProps): React.JSX.Element {
  const { attributes, runId, status, plan, apply, planStatus, applyStatus } = props;
  const shared = {
    timestamps: props.timestamps,
    wrap: props.logWrap,
    onToggleWrap: props.onToggleWrap,
    showApply: props.showApply,
    phaseOpen: props.phaseOpen,
    onOpenFullscreen: props.onOpenFullscreen,
  };
  const explainPlan = props.planExplainerEnabled && ["finished", "planned_and_saved"].includes(planStatus);
  const explainFailure = props.planExplainerEnabled && ["errored", "unreachable"].includes(applyStatus);
  return (
    <div className="order-2 min-w-0 space-y-4 @min-[58rem]/run:order-1">
      {attributes["has-recovery-state"] === true && (
        <RecoveryWorkbench
          runId={runId}
          formatSupported={attributes["recovery-state-format-supported"] !== false}
          onRecoveryComplete={props.refreshAll}
          onFreshPlan={props.onRerunCurrent}
        />
      )}

      <RunPhase
        key={`plan-${runId}`}
        {...shared}
        phase="plan"
        status={planStatus}
        artifact={plan}
        errors={props.planErrors}
        warnings={props.planWarnings}
        log={props.planLogs}
        fallback={props.planRawLogMessage}
        truncated={props.planLogTruncated}
        explain={
          explainPlan
            ? (): void => {
                props.onExplain("plan", false);
              }
            : null
        }
        counts={
          applyStatus === "finished" && (
            <ResourceCounts
              additions={props.planCounts["resource-additions"]}
              changes={props.planCounts["resource-changes"]}
              destructions={props.planCounts["resource-destructions"]}
              imports={props.planImportCount}
              status={planStatus}
            />
          )
        }
      >
        <PlanOutput runId={runId} status={status} planStatus={planStatus} onSummaryChange={props.onSummaryChange} />
      </RunPhase>

      {props.cost.showCostEstimate && <CostSection cost={props.cost} />}

      {props.showPolicyChecks && (
        <PolicySection
          policyChecks={props.policyChecks}
          policySummary={props.policySummary}
          hasFailedPolicy={props.hasFailedPolicy}
        />
      )}

      {props.assessmentChecks.length > 0 && <AssessmentSection assessmentChecks={props.assessmentChecks} />}

      {props.showApply && (
        <RunPhase
          key={`apply-${runId}`}
          {...shared}
          phase="apply"
          status={applyStatus}
          artifact={apply}
          errors={props.applyErrors}
          warnings={props.applyWarnings}
          log={props.applyLogs}
          fallback={props.applyRawLogMessage}
          truncated={props.applyLogTruncated}
          explain={
            explainFailure
              ? (): void => {
                  props.onExplain("apply", false);
                }
              : null
          }
          counts={<ApplyCounts apply={apply} status={applyStatus} planImports={props.planImportCount} />}
        >
          {props.applyWaitingReason !== null && (
            <p className="bg-muted/50 px-5 py-3 text-sm text-muted-foreground">{props.applyWaitingReason}</p>
          )}
          {applyStatus !== "pending" && (
            <ApplyOutput runId={runId} status={status} applyStatus={applyStatus} applyLogs={props.applyLogs} />
          )}
        </RunPhase>
      )}
    </div>
  );
}
