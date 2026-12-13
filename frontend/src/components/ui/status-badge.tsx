import type { JSX } from "react";
import { AlertCircle, CheckCircle2, Clock, Loader2, PauseCircle, ShieldAlert, XCircle } from "lucide-react";
import { Badge, type BadgeProps } from "./badge";
import { cn } from "@/lib/utils";
import { formatRunStatus, formatRunStatusForUi } from "@/lib/run-labels";

export type RunStatusType =
  | "pending"
  | "fetching"
  | "planning"
  | "planned"
  | "planned_and_saved"
  | "planned_and_finished"
  | "cost_estimating"
  | "cost_estimated"
  | "policy_checking"
  | "policy_override"
  | "policy_soft_failed"
  | "policy_hard_failed"
  | "applying"
  | "applied"
  | "errored"
  | "canceled"
  | "discarded"
  | "needs_confirmation"
  | string;

type Appearance = Readonly<{
  variant: NonNullable<BadgeProps["variant"]>;
  icon: typeof Clock;
  tone?: string;
}>;

function appearance(status: string): Appearance {
  if (
    [
      "planning",
      "applying",
      "fetching",
      "cost_estimating",
      "policy_checking",
      "pending",
      "pre_plan_running",
      "post_plan_running",
      "pre_apply_running",
      "post_apply_running",
    ].includes(status)
  )
    return { variant: "info", icon: Loader2, tone: "animate-spin" };
  if (["applied", "planned_and_finished", "planned_and_saved", "cost_estimated"].includes(status))
    return { variant: "success", icon: CheckCircle2, tone: "text-success" };
  if (["planned", "needs_confirmation", "policy_soft_failed", "policy_override"].includes(status))
    return { variant: "warning", icon: PauseCircle, tone: "text-warning" };
  if (status === "policy_hard_failed") return { variant: "destructive", icon: ShieldAlert };
  if (["errored", "failed", "unreachable", "canceled", "force_canceled"].includes(status))
    return { variant: "destructive", icon: XCircle };
  if (status === "discarded") return { variant: "outline", icon: AlertCircle };
  return { variant: "secondary", icon: Clock, tone: "text-muted-foreground" };
}

export function StatusBadge({
  status,
  className,
}: Readonly<{
  status?: RunStatusType | undefined;
  className?: string | undefined;
}>): JSX.Element {
  if (status === undefined || status === "") {
    return <span className="text-muted-foreground">—</span>;
  }

  const { variant, icon: Icon, tone } = appearance(status);
  return (
    <Badge
      variant={variant}
      title={formatRunStatus(status)}
      className={cn(
        "min-w-0 gap-1.5 whitespace-nowrap font-medium",
        status === "discarded" && "text-muted-foreground",
        className,
      )}
    >
      <Icon aria-hidden="true" className={cn("size-3.5 shrink-0", tone)} />
      <span className="truncate">{formatRunStatusForUi(status)}</span>
    </Badge>
  );
}
