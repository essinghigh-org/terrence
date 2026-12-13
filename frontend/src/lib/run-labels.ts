// Keep status keys in lifecycle order. The timeline uses this as its
// tiebreaker when consecutive phases share an API timestamp.
const RUN_STATUS_LABELS = {
  pending: "Pending",
  fetching: "Fetching configuration",
  fetching_completed: "Configuration fetched",
  pre_plan_running: "Running pre-plan tasks",
  pre_plan_completed: "Pre-plan tasks completed",
  queuing: "Queuing plan",
  plan_queued: "Plan queued",
  planning: "Planning",
  planned: "Needs confirmation",
  cost_estimating: "Estimating cost",
  cost_estimated: "Cost estimated",
  policy_checking: "Checking policies",
  policy_override: "Policy override required",
  policy_soft_failed: "Policy override required",
  policy_hard_failed: "Policy check failed",
  policy_checked: "Policy checks passed",
  post_plan_running: "Running post-plan tasks",
  post_plan_completed: "Post-plan tasks completed",
  planned_and_saved: "Plan saved",
  planned_and_finished: "Planned and finished",
  needs_confirmation: "Needs confirmation",
  confirmed: "Confirmed",
  apply_queued: "Apply queued",
  applying: "Applying",
  applied: "Applied",
  errored: "Errored",
  failed: "Failed",
  cancel_requested: "Cancellation requested",
  canceled: "Canceled",
  discarded: "Discarded",
  force_canceled: "Force canceled",
  unreachable: "Unreachable",
  manual: "Manual",
  pull_request: "Pull request",
  push: "Push",
  tag: "Tag",
} as const;

const runTimestampOrder = new Map(
  Object.keys(RUN_STATUS_LABELS).map((status, index): [string, number] => [`${status.replace(/_/g, "-")}-at`, index]),
);

export function compareRunTimestampKeys(a: string, b: string): number {
  const order =
    (runTimestampOrder.get(a) ?? runTimestampOrder.size) - (runTimestampOrder.get(b) ?? runTimestampOrder.size);
  return order === 0 ? a.localeCompare(b) : order;
}

const RUN_SOURCE_LABELS = {
  azure_devops: "Azure DevOps Services",
  bitbucket: "Bitbucket",
  github: "GitHub",
  gitlab: "GitLab",
  "tfe-api": "API",
  "tfe-cli": "CLI",
  "tfe-configuration-version": "VCS",
  "tfe-no-code": "No-code module",
  "tfe-ui": "UI",
} as const;

const VCS_SOURCES = new Set(["azure_devops", "bitbucket", "github", "gitlab"]);
const VCS_TRIGGER_REASONS = new Set(["vcs", "push", "pull_request", "tag"]);

export function formatRunStatus(status: string): string {
  const label = Object.prototype.hasOwnProperty.call(RUN_STATUS_LABELS, status)
    ? RUN_STATUS_LABELS[status as keyof typeof RUN_STATUS_LABELS]
    : undefined;
  return label ?? status.replace(/_/g, " ");
}

// The API lifecycle names are useful in diagnostics but too literal for the
// primary UI. Keep the canonical formatter for detail views and logs, and use
// this shorter vocabulary where operators scan lists and badges.
const RUN_STATUS_UI_LABELS: Readonly<Record<string, string>> = {
  fetching: "Fetching",
  fetching_completed: "Fetched",
  pre_plan_running: "Pre-plan tasks",
  pre_plan_completed: "Pre-plan done",
  post_plan_running: "Post-plan tasks",
  post_plan_completed: "Post-plan done",
  pre_apply_running: "Pre-apply tasks",
  pre_apply_completed: "Pre-apply done",
  post_apply_running: "Post-apply tasks",
  post_apply_completed: "Post-apply done",
  policy_checked: "Policy passed",
  policy_hard_failed: "Policy failed",
  policy_soft_failed: "Needs override",
  policy_override: "Needs override",
  planned_and_finished: "Plan complete",
  errored: "Failed",
  force_canceled: "Canceled",
};

export function formatRunStatusForUi(status: string): string {
  const label = Object.hasOwn(RUN_STATUS_UI_LABELS, status) ? RUN_STATUS_UI_LABELS[status] : undefined;
  return label ?? formatRunStatus(status);
}

export function isVcsRunSource(source: string | undefined, triggerReason?: string): boolean {
  return (
    (source !== undefined && VCS_SOURCES.has(source)) ||
    (source === "tfe-configuration-version" && VCS_TRIGGER_REASONS.has(triggerReason ?? ""))
  );
}

export function formatRunSource(source: string | undefined, triggerReason?: string): string {
  if (source === undefined || source === "") return "Unknown source";
  if (isVcsRunSource(source, triggerReason) && source === "tfe-configuration-version") return "VCS";
  const label = Object.prototype.hasOwnProperty.call(RUN_SOURCE_LABELS, source)
    ? RUN_SOURCE_LABELS[source as keyof typeof RUN_SOURCE_LABELS]
    : undefined;
  return label ?? formatRunStatus(source);
}
