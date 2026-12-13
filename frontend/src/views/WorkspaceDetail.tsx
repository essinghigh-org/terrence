import type * as WorkspaceConnectionsModule from "../components/WorkspaceConnections";
import type * as WorkspaceNotificationsModule from "../components/WorkspaceNotifications";
import type * as WorkspaceSettingsModule from "../components/WorkspaceSettings";
import type * as WorkspaceTeamAccessModule from "../components/WorkspaceTeamAccess";
import type * as WorkspaceVariablesModule from "../components/WorkspaceVariables";
import type * as WorkspacePolicySetsModule from "../components/WorkspacePolicySets";
import type * as WorkspaceConfigurationVersionsModule from "../components/WorkspaceConfigurationVersions";
import type * as WorkspaceVcsModule from "../components/WorkspaceVcs";
import type * as WorkspaceRunTasksModule from "../components/WorkspaceRunTasks";
import type * as WorkspaceRetentionModule from "../components/WorkspaceRetention";
import type * as WorkspaceDestructionModule from "../components/WorkspaceDestruction";
import type * as StateHistoryModule from "./StateHistory";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useParams, Link, useLocation, useNavigate } from "react-router-dom";
import { lazyView } from "../lib/lazy-view";
import { RunList } from "../lib/workspace-views";
import { Spinner } from "../components/ui/spinner";
import { fetchApi, ApiError } from "../lib/api";
import { fetchNavigationData } from "../lib/navigation-data";
import { removeWorkspaceVisit } from "../lib/workspace-shortcuts";
import { Button, buttonVariants } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import { WorkspaceGettingStarted } from "../components/WorkspaceGettingStarted";
import { ConfirmDialog } from "../components/ui/confirm-dialog";
import { Card, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { toast } from "../components/ui/toast";
import { WorkspaceResources } from "../components/WorkspaceResources";
import type { BreadcrumbItem } from "../components/Breadcrumbs";
import { PageHeader, PageShell, SettingsSection, type PageShellVariant } from "../components/PageHeader";
import { LegacyUrlNotice } from "../components/LegacyUrlNotice";
import { Play, Lock, LockOpen, ShieldAlert, ArrowRight, Copy, Timer } from "lucide-react";
import { HelpTooltip } from "@/components/ui/help-tooltip";
import { copyTextToClipboard } from "../lib/utils";
import { formatDate, formatDateTime, formatRelativeTime } from "../lib/utils";
import { resolveRunDisplay } from "../lib/run-status";
import { formatRunSource } from "../lib/run-labels";
import { StatusBadge } from "../components/ui/status-badge";
import { useTerrenceEvent } from "../lib/event-provider";
import { WorkspaceRepositoryLink } from "../components/WorkspaceRepositoryLink";
import { isNumber, isString } from "../lib/type-guards";
import type { JsonValue } from "@/lib/json";

const WorkspaceHealth = lazyView(
  async (): Promise<typeof WorkspaceConnectionsModule> => import("../components/WorkspaceConnections"),
  "WorkspaceHealth",
);
const WorkspaceRunTriggers = lazyView(
  async (): Promise<typeof WorkspaceConnectionsModule> => import("../components/WorkspaceConnections"),
  "WorkspaceRunTriggers",
);
const WorkspaceSshKey = lazyView(
  async (): Promise<typeof WorkspaceConnectionsModule> => import("../components/WorkspaceConnections"),
  "WorkspaceSshKey",
);
const WorkspaceNotifications = lazyView(
  async (): Promise<typeof WorkspaceNotificationsModule> => import("../components/WorkspaceNotifications"),
  "WorkspaceNotifications",
);
const WorkspaceSettings = lazyView(
  async (): Promise<typeof WorkspaceSettingsModule> => import("../components/WorkspaceSettings"),
  "WorkspaceSettings",
);
const WorkspaceTeamAccess = lazyView(
  async (): Promise<typeof WorkspaceTeamAccessModule> => import("../components/WorkspaceTeamAccess"),
  "WorkspaceTeamAccess",
);
const WorkspaceVariables = lazyView(
  async (): Promise<typeof WorkspaceVariablesModule> => import("../components/WorkspaceVariables"),
  "WorkspaceVariables",
);
const WorkspacePolicySets = lazyView(
  async (): Promise<typeof WorkspacePolicySetsModule> => import("../components/WorkspacePolicySets"),
  "WorkspacePolicySets",
);
const WorkspaceConfigurationVersions = lazyView(
  async (): Promise<typeof WorkspaceConfigurationVersionsModule> =>
    import("../components/WorkspaceConfigurationVersions"),
  "WorkspaceConfigurationVersions",
);
const WorkspaceVcs = lazyView(
  async (): Promise<typeof WorkspaceVcsModule> => import("../components/WorkspaceVcs"),
  "WorkspaceVcs",
);
const WorkspaceRunTasks = lazyView(
  async (): Promise<typeof WorkspaceRunTasksModule> => import("../components/WorkspaceRunTasks"),
  "WorkspaceRunTasks",
);
const RetentionSettings = lazyView(
  async (): Promise<typeof WorkspaceRetentionModule> => import("../components/WorkspaceRetention"),
  "RetentionSettings",
);
const WorkspaceDestruction = lazyView(
  async (): Promise<typeof WorkspaceDestructionModule> => import("../components/WorkspaceDestruction"),
  "WorkspaceDestruction",
);
const StateHistory = lazyView(async (): Promise<typeof StateHistoryModule> => import("./StateHistory"), "StateHistory");

export type WorkspaceSection =
  | "overview"
  | "runs"
  | "states"
  | "variables"
  | "team-access"
  | "notifications"
  | "webhooks"
  | "policy-sets"
  | "run-tasks"
  | "run-triggers"
  | "configuration-versions"
  | "ssh-key"
  | "vcs"
  | "health"
  | "retention"
  | "settings"
  | "locking"
  | "destruction";

/**
 * Every settings section names itself. Previously all fourteen shared the
 * breadcrumb "… / Settings" and the workspace name as their heading, so the
 * page never told you which setting you had opened — only the sidebar did.
 *
 * `layout` is per-section rather than "settings means narrow": half of these
 * destinations are forms and want the form measure, and half are collections
 * of rows that want room for their columns.
 */
type SettingsSectionMeta = Readonly<{
  description: string;
  layout: PageShellVariant;
  title: string;
}>;

const SETTINGS_SECTIONS: Partial<Record<WorkspaceSection, SettingsSectionMeta>> = {
  settings: {
    title: "General",
    description: "Name, description, execution mode and remote state sharing for this workspace.",
    layout: "form",
  },
  locking: {
    title: "Locking",
    description: "Lock the workspace to stop new plans and applies while you work on it.",
    layout: "form",
  },
  retention: {
    title: "Data retention",
    description: "Choose when workspace history expires.",
    layout: "form",
  },
  destruction: {
    title: "Destruction and deletion",
    description: "Queue a destroy run, or remove the workspace and its history entirely.",
    layout: "form",
  },
  vcs: {
    title: "Version control",
    description: "Connect a repository so commits queue runs automatically.",
    layout: "form",
  },
  "ssh-key": {
    title: "SSH key",
    description: "Private key used to clone Git-based module sources during a run.",
    layout: "form",
  },
  "configuration-versions": {
    title: "Configuration versions",
    description: "Configuration bundles uploaded or pulled for this workspace.",
    layout: "standard",
  },
  "run-triggers": {
    title: "Run triggers",
    description: "Queue a run here whenever another workspace finishes an apply.",
    layout: "standard",
  },
  "run-tasks": {
    title: "Run tasks",
    description: "Call external services at set points during a run.",
    layout: "standard",
  },
  "policy-sets": {
    title: "Policies",
    description: "Policy sets evaluated against every plan in this workspace.",
    layout: "standard",
  },
  health: {
    title: "Health assessments",
    description: "Scheduled drift detection and continuous validation checks.",
    layout: "standard",
  },
  "team-access": {
    title: "Team access",
    description: "Which teams can read, plan, apply or administer this workspace.",
    layout: "standard",
  },
  notifications: {
    title: "Notifications",
    description: "Where this workspace announces run events.",
    layout: "standard",
  },
  webhooks: {
    title: "Webhooks",
    description: "Generic HTTP endpoints called when run events fire.",
    layout: "standard",
  },
};

const TERMINAL_RUN_STATUSES = new Set([
  "applied",
  "canceled",
  "discarded",
  "errored",
  "failed",
  "force_canceled",
  "planned_and_finished",
  "unreachable",
]);

const noop = (): void => undefined;

type Workspace = {
  id: string;
  attributes: {
    name: string;
    "vcs-repo"?: {
      identifier?: string | null;
      "github-app-installation-id"?: string | null;
    } | null;
    "working-directory"?: string | null;
    locked?: boolean;
    "locked-reason"?: string | null;
    "locked-at"?: string | null;
    "locked-by-type"?: string | null;
    "locked-by-id"?: string | null;
    description?: string | null;
    "owned-by-type"?: "team" | "user" | "service" | null;
    "owned-by-id"?: string | null;
    "contact-email"?: string | null;
    source?: string;
    "execution-mode"?: string;
    "iac-binary"?: string;
    "terraform-version"?: string;
    "auto-apply"?: boolean;
    "created-at"?: string;
    permissions?: {
      "can-lock"?: boolean;
      "can-force-delete"?: boolean;
      "can-manage-run-tasks"?: boolean;
      "can-queue-run"?: boolean;
      "can-read-state-versions"?: boolean;
      "can-write-state-versions"?: boolean;
      "can-read-variable"?: boolean;
      "can-unlock"?: boolean;
      "can-force-unlock"?: boolean;
      "can-update"?: boolean;
      "can-update-variable"?: boolean;
    };
    [key: string]: JsonValue;
  };
  relationships?: {
    project?: { data: { id: string; type: string } | null };
    "ssh-key"?: { data: { id: string; type: string } | null };
    "data-retention-policy"?: { data: { id: string } | null };
    [key: string]: JsonValue;
  };
};

type RunSummary = {
  id?: string;
  attributes: {
    "created-at"?: string;
    message?: string | null;
    "resource-additions"?: number;
    "resource-changes"?: number;
    "resource-destructions"?: number;
    source?: string;
    "trigger-reason"?: string;
    "execution-mode"?: string | null;
    "position-in-queue"?: number | null;
    "plan-only"?: boolean | null;
    "waiting-reason"?: string | null;
    "scheduled-at"?: string | null;
    "status-timestamps"?: Readonly<Record<string, string>> | null;
    status: string;
    [key: string]: JsonValue;
  };
};

/**
 * Failure title with the server's reason (issue #568): ApiError already
 * carries the JSON:API error detail (e.g. "Only the lock owner can unlock
 * this workspace"), so surface it instead of a generic failure toast.
 */
function lockFailureTitle(action: string, err: unknown): string {
  const detail = err instanceof ApiError ? err.message : "";
  return detail !== "" ? `${action}: ${detail}` : action;
}

type WorkspacePermissions = Readonly<{
  canStartRun: boolean;
  canUpdate: boolean;
  canReadStateVersions: boolean;
  canWriteStateVersions: boolean;
  canReadVariable: boolean;
  canToggleLock: boolean;
  canManageRunTasks: boolean;
  canUpdateVariable: boolean;
}>;

function projectIdFor(workspace: Workspace | null): string | undefined {
  return workspace?.relationships?.project?.data?.id;
}

function workspacePermissions(workspace: Workspace): WorkspacePermissions {
  const permissions = workspace.attributes.permissions;
  const canQueueRun = permissions?.["can-queue-run"] === true;
  return {
    canStartRun: canQueueRun && workspace.attributes.locked !== true,
    canUpdate: permissions?.["can-update"] === true,
    canReadStateVersions: permissions?.["can-read-state-versions"] === true,
    canWriteStateVersions: permissions?.["can-write-state-versions"] === true,
    canReadVariable: permissions?.["can-read-variable"] === true,
    canToggleLock:
      workspace.attributes.locked === true ? permissions?.["can-unlock"] === true : permissions?.["can-lock"] === true,
    canManageRunTasks: permissions?.["can-manage-run-tasks"] === true,
    canUpdateVariable: permissions?.["can-update-variable"] === true,
  };
}

// Issue #568: lock holder summary for the banner and unlock dialogs.
// Owner type/id come from the lock principal (user/team/service); age
// from locked-at. All three are nullable for legacy ownerless locks.
function buildLockSummary(workspace: Workspace): string | null {
  if (workspace.attributes.locked !== true) return null;
  const lockedByType = workspace.attributes["locked-by-type"];
  const lockedById = workspace.attributes["locked-by-id"];
  const holderName =
    isString(lockedByType) && lockedByType !== ""
      ? isString(lockedById) && lockedById !== ""
        ? `${lockedByType} ${lockedById}`
        : lockedByType
      : null;
  const reasonAttr = workspace.attributes["locked-reason"];
  const reasonText = isString(reasonAttr) && reasonAttr !== "" ? reasonAttr : null;
  const lockedAtAttr = workspace.attributes["locked-at"];
  const ageText =
    isString(lockedAtAttr) && lockedAtAttr !== "" && !Number.isNaN(Date.parse(lockedAtAttr))
      ? formatRelativeTime(lockedAtAttr)
      : null;
  return [holderName !== null ? `Locked by ${holderName}` : "Locked", reasonText, ageText]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

function buildSectionCrumbs(
  orgPath: string,
  workspacePath: string,
  workspaceName: string,
  isSettingsSection: boolean,
  settingsTitle?: string,
): readonly BreadcrumbItem[] {
  // Settings is a real level of the IA, not a label to collapse: the
  // organization pages spell out "… / Settings / Agent pools" and the
  // workspace trail reads the same way.
  return [
    { label: "Workspaces", to: `${orgPath}/workspaces` },
    ...(isSettingsSection
      ? [
          { label: workspaceName, to: workspacePath },
          { label: "Settings", to: `${workspacePath}/settings` },
          { label: settingsTitle ?? "Settings" },
        ]
      : [{ label: workspaceName }]),
  ];
}

function latestRunTitle(latestRun: RunSummary): string {
  const message = latestRun.attributes.message;
  return message?.trim() === "" ? (latestRun.id ?? "") : (message ?? latestRun.id ?? "");
}

function LoadErrorPanel({
  loadError,
  onRetry,
}: Readonly<{
  loadError: string;
  onRetry: () => void;
}>): React.JSX.Element {
  return (
    <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-5 text-sm text-destructive">
      <p className="font-medium">Could not load workspace</p>
      <p className="mt-1">{loadError !== "" ? loadError : "Workspace not found"}</p>
      <Button className="mt-3" variant="outline" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

function UnlockDescription({
  lockSummaryLine,
}: Readonly<{
  lockSummaryLine: string | null;
}>): React.JSX.Element {
  return (
    <>
      {lockSummaryLine !== null && <span className="mb-2 block text-sm text-muted-foreground">{lockSummaryLine}</span>}
      <span className="block">
        Unlocking this workspace will allow other users to run Terraform. Be careful: if a remote Terraform run is still
        using the lock, this may lead to inconsistent state.
      </span>
      <span className="mt-4 block">
        This operation <strong className="font-semibold text-foreground">cannot be undone</strong>. Are you sure?
      </span>
    </>
  );
}

function ForceUnlockDescription({
  lockSummaryLine,
}: Readonly<{
  lockSummaryLine: string | null;
}>): React.JSX.Element {
  return (
    <>
      {lockSummaryLine !== null && (
        <span className="mb-2 block text-sm text-muted-foreground">Current lock: {lockSummaryLine}</span>
      )}
      <span className="block">
        This overrides a lock held by someone else (a CI run, a teammate, or a crashed run that can no longer release
        it). Only force-unlock when you have confirmed nothing is actively writing state.
      </span>
      <span className="mt-4 block">
        This operation <strong className="font-semibold text-foreground">cannot be undone</strong>. Are you sure?
      </span>
    </>
  );
}

function LockToggleButtons({
  workspace,
  canToggleLock,
  togglingLock,
  onLock,
  onForceUnlock,
}: Readonly<{
  workspace: Workspace;
  canToggleLock: boolean;
  togglingLock: boolean;
  onLock: () => void;
  onForceUnlock: () => void;
}>): React.JSX.Element {
  return (
    <>
      {canToggleLock && (
        <Button variant="outline" disabled={togglingLock} onClick={onLock}>
          {workspace.attributes.locked === true ? (
            <>
              <LockOpen data-icon="inline-start" /> {togglingLock ? "Unlocking…" : "Unlock"}
            </>
          ) : (
            <>
              <Lock data-icon="inline-start" /> {togglingLock ? "Locking…" : "Lock"}
            </>
          )}
        </Button>
      )}
      {workspace.attributes.locked === true && workspace.attributes.permissions?.["can-force-unlock"] === true && (
        <Button variant="outline" disabled={togglingLock} onClick={onForceUnlock}>
          <ShieldAlert data-icon="inline-start" /> {togglingLock ? "Unlocking…" : "Force unlock"}
        </Button>
      )}
    </>
  );
}

function WorkspaceOwner({ workspace }: Readonly<{ workspace: Workspace }>): React.JSX.Element | null {
  const owner = workspace.attributes["owned-by-type"];
  const contact = workspace.attributes["contact-email"];
  if (owner == null && contact == null) return null;
  return (
    <span className="text-xs">
      <span className="font-medium text-foreground">Owner </span>
      {owner != null && `${owner} ${workspace.attributes["owned-by-id"] ?? ""}`}
      {owner != null && contact != null && " · "}
      {contact}
    </span>
  );
}

function WorkspaceHeader({
  workspace,
  workspacePath,
  crumbs,
  isSettingsSection,
  settingsSection,
  activeSection,
  canToggleLock,
  canStartRun,
  togglingLock,
  onLock,
  onForceUnlock,
  onCopyWorkspaceId,
}: Readonly<{
  workspace: Workspace;
  workspacePath: string;
  crumbs: readonly BreadcrumbItem[];
  isSettingsSection: boolean;
  settingsSection: SettingsSectionMeta | undefined;
  activeSection: WorkspaceSection;
  canToggleLock: boolean;
  canStartRun: boolean;
  togglingLock: boolean;
  onLock: () => void;
  onForceUnlock: () => void;
  onCopyWorkspaceId: (identifier: string) => void;
}>): React.JSX.Element {
  const createRun = canStartRun && activeSection === "overview";
  return (
    <PageHeader
      breadcrumbs={crumbs}
      title={
        <span className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {settingsSection?.title ?? workspace.attributes.name}
          </span>
          {workspace.attributes.locked === true && (
            <span className="inline-flex items-center gap-1 rounded-md bg-warning/10 px-2 py-1 text-xs font-medium tracking-normal text-warning-text">
              <Lock aria-hidden="true" className="size-3" /> Locked
            </span>
          )}
        </span>
      }
      description={
        settingsSection?.description ?? (
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1 [overflow-wrap:anywhere]">
            {workspace.attributes.description}
            <span className="inline-flex min-w-0 items-center gap-1 text-xs">
              <span className="sr-only">Workspace ID</span>
              <code className="select-all">{workspace.id}</code>
              <Button
                variant="ghost"
                size="icon-xs"
                type="button"
                aria-label="Copy workspace ID"
                title="Copy workspace ID"
                onClick={(): void => {
                  onCopyWorkspaceId(workspace.id);
                }}
              >
                <Copy aria-hidden="true" />
              </Button>
            </span>
            <WorkspaceOwner workspace={workspace} />
          </span>
        )
      }
      action={
        <div className="flex flex-wrap items-center gap-2">
          <LockToggleButtons
            workspace={workspace}
            canToggleLock={canToggleLock}
            togglingLock={togglingLock}
            onLock={onLock}
            onForceUnlock={onForceUnlock}
          />
          {activeSection !== "runs" && (
            <Link
              to={`${workspacePath}/runs${createRun ? "?new-run=true" : ""}`}
              className={buttonVariants({ variant: isSettingsSection ? "outline" : "default" })}
            >
              <Play data-icon="inline-start" />
              {createRun ? "New run" : "View runs"}
            </Link>
          )}
        </div>
      }
    />
  );
}

function LockBanner({
  activeSection,
  lockSummaryLine,
}: Readonly<{
  activeSection: WorkspaceSection;
  lockSummaryLine: string | null;
}>): React.JSX.Element | null {
  if (activeSection !== "overview" && activeSection !== "runs") return null;
  if (lockSummaryLine === null) return null;
  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning-text"
    >
      <Lock aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {lockSummaryLine === "Locked" ? "Unlock this workspace to queue new runs." : lockSummaryLine}
      </span>
    </div>
  );
}

function LatestRunMeta({
  latestRun,
  workspacePath,
  latestRunPath,
  latestRunError,
}: Readonly<{
  latestRun: RunSummary;
  workspacePath: string;
  latestRunPath: string | null;
  latestRunError: boolean;
}>): React.JSX.Element {
  const createdAt = latestRun.attributes["created-at"];
  const source = latestRun.attributes.source;
  const triggerReason = latestRun.attributes["trigger-reason"];
  const counts = latestRun.attributes;
  const display = resolveRunDisplay(counts);
  return (
    <>
      <div aria-live="polite" aria-atomic="true" className="flex flex-wrap items-center justify-between gap-3">
        <Link
          to={latestRunPath ?? `${workspacePath}/runs`}
          className="min-w-0 text-base font-semibold text-primary hover:underline [overflow-wrap:anywhere]"
        >
          {latestRunTitle(latestRun)}
        </Link>
        <StatusBadge status={latestRun.attributes.status} />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
        {isString(createdAt) && createdAt !== "" && (
          <time dateTime={createdAt} title={formatDateTime(createdAt)}>
            {formatRelativeTime(createdAt)}
          </time>
        )}
        {source !== undefined && <span>via {formatRunSource(source, triggerReason)}</span>}
        {isNumber(counts["resource-additions"]) &&
          isNumber(counts["resource-changes"]) &&
          isNumber(counts["resource-destructions"]) && (
            <span className="flex items-center gap-3 font-mono font-medium tabular-nums">
              <span className="text-success-text">
                +{counts["resource-additions"]}
                <span className="sr-only"> to add</span>
              </span>
              <span className="text-primary">
                ~{counts["resource-changes"]}
                <span className="sr-only"> to change</span>
              </span>
              <span className="text-destructive">
                −{counts["resource-destructions"]}
                <span className="sr-only"> to destroy</span>
              </span>
            </span>
          )}
        {latestRun.id !== latestRunTitle(latestRun) && (
          <code className="select-all [overflow-wrap:anywhere]">{latestRun.id}</code>
        )}
      </div>
      {display.outcome === "waiting" && display.waitingLabel !== null && (
        <p className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
          <Timer className="size-4" aria-hidden="true" />
          {display.waitingLabel}
        </p>
      )}
      {latestRunError && (
        <p role="status" className="mt-2 text-xs text-warning-text">
          Run status may be out of date.
        </p>
      )}
    </>
  );
}

function LatestRunPanel({
  workspace,
  orgName,
  workspacePath,
  latestRun,
  latestRunLoading,
  latestRunError,
  canUpdate,
  canReadVariable,
}: Readonly<{
  workspace: Workspace;
  orgName: string;
  workspacePath: string;
  latestRun: RunSummary | null;
  latestRunLoading: boolean;
  latestRunError: boolean;
  canUpdate: boolean;
  canReadVariable: boolean;
}>): React.JSX.Element {
  const runPath = latestRun?.id === undefined ? null : `${workspacePath}/runs/${encodeURIComponent(latestRun.id)}`;
  const firstRun = !latestRunLoading && !latestRunError && latestRun === null;
  return (
    <Card role="region" aria-labelledby="latest-run-heading" className="min-w-0 gap-3 px-4 sm:px-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="latest-run-heading" className="text-base font-semibold">
          {firstRun ? "Plan your first change" : "Latest run"}
        </h2>
        {!firstRun && (
          <Link
            to={`${workspacePath}/runs`}
            className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
          >
            View all runs <ArrowRight aria-hidden="true" className="size-3.5" />
          </Link>
        )}
      </div>
      <div className="min-w-0">
        {latestRunLoading ? (
          <p className="text-sm text-muted-foreground">Loading run history…</p>
        ) : latestRun === null ? (
          <>
            {latestRunError ? (
              <>
                <p className="font-medium text-foreground">Run history unavailable</p>
                <p className="mt-1 text-sm text-muted-foreground">
                  Could not refresh this workspace’s run history. It will retry automatically.
                </p>
              </>
            ) : (
              <WorkspaceGettingStarted
                workspaceId={workspace.id}
                orgName={orgName}
                workspaceName={workspace.attributes.name}
                engine={workspace.attributes["iac-binary"] ?? "terraform"}
                source={workspace.attributes.source}
                executionMode={workspace.attributes["execution-mode"]}
                agentPoolConfigured={
                  isString(workspace.attributes["agent-pool-id"]) && workspace.attributes["agent-pool-id"] !== ""
                }
                hasRepository={Boolean(workspace.attributes["vcs-repo"]?.identifier)}
                localExecution={workspace.attributes["execution-mode"] === "local"}
                canQueueRun={workspace.attributes.permissions?.["can-queue-run"] === true}
                canUpdate={canUpdate}
                canReadVariable={canReadVariable}
                locked={workspace.attributes.locked === true}
              />
            )}
          </>
        ) : (
          <LatestRunMeta
            latestRun={latestRun}
            workspacePath={workspacePath}
            latestRunPath={runPath}
            latestRunError={latestRunError}
          />
        )}
      </div>
    </Card>
  );
}

function WorkspaceFact({
  label,
  help,
  children,
}: Readonly<{ label: string; help?: string; children: React.ReactNode }>): React.JSX.Element {
  return (
    <div className="min-w-0">
      <dt className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        {label}
        {help !== undefined && <HelpTooltip title={label} icon="info" content={help} />}
      </dt>
      <dd className="mt-1 min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function WorkspaceDetailsCard({
  workspace,
  orgPath,
  projectId,
  projectName,
}: Readonly<{
  workspace: Workspace;
  orgPath: string;
  projectId: string | undefined;
  projectName: string | null;
}>): React.JSX.Element {
  const workingDirectory = workspace.attributes["working-directory"];
  const displayedWorkingDirectory =
    isString(workingDirectory) && workingDirectory.trim() !== "" ? workingDirectory.trim() : "Repository root";
  const executionMode = workspace.attributes["execution-mode"] ?? "remote";
  const iacBinary = workspace.attributes["iac-binary"] ?? "terraform";
  const iacBinaryLabel = iacBinary === "tofu" ? "OpenTofu" : iacBinary === "terraform" ? "Terraform" : iacBinary;
  const engineVersion = workspace.attributes["terraform-version"] ?? "latest";
  const createdAt = workspace.attributes["created-at"];
  return (
    <Card className="min-w-0 gap-4 overflow-visible px-4 sm:px-5 @4xl/overview:col-start-2 @4xl/overview:row-span-2 @4xl/overview:row-start-1">
      <h2 className="text-base font-semibold">Workspace details</h2>
      <dl className="grid min-w-0 grid-cols-1 gap-4 @[17rem]/overview:grid-cols-2 @2xl/overview:grid-cols-3 @4xl/overview:grid-cols-1">
        <WorkspaceFact label="Project">
          {projectId === undefined ? (
            "No project"
          ) : projectName === null ? (
            "Loading project…"
          ) : projectName === "" ? (
            "Project unavailable"
          ) : (
            <Link to={`${orgPath}/projects/${encodeURIComponent(projectId)}`} className="text-primary hover:underline">
              {projectName}
            </Link>
          )}
        </WorkspaceFact>
        <WorkspaceFact label="Repository">
          <WorkspaceRepositoryLink repo={workspace.attributes["vcs-repo"]} />
        </WorkspaceFact>
        <WorkspaceFact label="Working directory">
          <code className="text-xs">{displayedWorkingDirectory}</code>
        </WorkspaceFact>
        <WorkspaceFact
          label="Execution engine"
          help="The tool and version this workspace uses to run plans and applies."
        >
          <span>{iacBinaryLabel}</span> <code className="text-xs">{engineVersion}</code>
        </WorkspaceFact>
        <WorkspaceFact
          label="Execution mode"
          help="Remote runs use the Terrence worker. Agent runs use an agent pool. Local runs use your CLI."
        >
          <span className="capitalize">{executionMode}</span>
        </WorkspaceFact>
        <WorkspaceFact label="Auto-apply">
          {workspace.attributes["auto-apply"] === true ? "Enabled" : "Disabled"}
        </WorkspaceFact>
        <WorkspaceFact label="Created">
          <time dateTime={createdAt}>{formatDate(createdAt)}</time>
        </WorkspaceFact>
      </dl>
    </Card>
  );
}

function OverviewSection({
  activeSection,
  workspace,
  orgName,
  orgPath,
  workspacePath,
  latestRun,
  latestRunLoading,
  latestRunError,
  canUpdate,
  canReadVariable,
  canReadStateVersions,
  projectId,
  projectName,
}: Readonly<{
  activeSection: WorkspaceSection;
  workspace: Workspace;
  orgName: string;
  orgPath: string;
  workspacePath: string;
  latestRun: RunSummary | null;
  latestRunLoading: boolean;
  latestRunError: boolean;
  canUpdate: boolean;
  canReadVariable: boolean;
  canReadStateVersions: boolean;
  projectId: string | undefined;
  projectName: string | null;
}>): React.JSX.Element | null {
  if (activeSection !== "overview") return null;
  return (
    <div className="@container/overview">
      <div className="grid min-w-0 grid-cols-1 items-start gap-5 @4xl/overview:grid-cols-[minmax(0,1fr)_18rem] @6xl/overview:grid-cols-[minmax(0,1fr)_21rem]">
        <LatestRunPanel
          workspace={workspace}
          orgName={orgName}
          workspacePath={workspacePath}
          latestRun={latestRun}
          latestRunLoading={latestRunLoading}
          latestRunError={latestRunError}
          canUpdate={canUpdate}
          canReadVariable={canReadVariable}
        />
        <WorkspaceDetailsCard workspace={workspace} orgPath={orgPath} projectId={projectId} projectName={projectName} />
        {canReadStateVersions && <WorkspaceResources workspaceId={workspace.id} />}
      </div>
    </div>
  );
}

const EDITOR_SECTIONS = [
  "team-access",
  "notifications",
  "webhooks",
  "run-triggers",
  "configuration-versions",
  "ssh-key",
  "retention",
] as const;
type EditorSection = (typeof EDITOR_SECTIONS)[number];
function isEditorSection(section: WorkspaceSection): section is EditorSection {
  return EDITOR_SECTIONS.some((candidate): boolean => candidate === section);
}

function EditorContent({
  section,
  workspace,
  orgName,
  canUpdate,
  onWorkspaceSaved,
}: Readonly<{
  section: EditorSection;
  workspace: Workspace;
  orgName: string;
  canUpdate: boolean;
  onWorkspaceSaved: (saved: Workspace) => void;
}>): React.JSX.Element {
  if (!canUpdate) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Workspace administrator access required</CardTitle>
          <CardDescription>You do not have permission to manage this workspace setting.</CardDescription>
        </CardHeader>
      </Card>
    );
  }
  const workspaceId = workspace.id;
  switch (section) {
    case "team-access":
      return <WorkspaceTeamAccess orgName={orgName} workspaceId={workspaceId} />;
    case "notifications":
      return <WorkspaceNotifications workspaceId={workspaceId} />;
    case "webhooks":
      return <WorkspaceNotifications mode="webhooks" workspaceId={workspaceId} />;
    case "run-triggers":
      return <WorkspaceRunTriggers orgName={orgName} workspaceId={workspaceId} />;
    case "configuration-versions":
      return <WorkspaceConfigurationVersions workspaceId={workspaceId} />;
    case "ssh-key":
      return (
        <WorkspaceSshKey
          orgName={orgName}
          workspaceId={workspaceId}
          initialSshKeyId={workspace.relationships?.["ssh-key"]?.data?.id ?? null}
        />
      );
    case "retention":
      return (
        <RetentionSettings
          scope="workspace"
          name={workspace.attributes.name}
          endpoint={`/workspaces/${encodeURIComponent(workspaceId)}`}
          relation={workspace.relationships?.["data-retention-policy"]?.data}
          canUpdate={canUpdate}
          onSaved={(data): void => {
            onWorkspaceSaved({
              ...workspace,
              relationships: { ...workspace.relationships, "data-retention-policy": { data } },
            });
          }}
        />
      );
  }
}

function WorkspaceContent({
  section,
  permissions,
  workspace,
  orgName,
  onWorkspaceSaved,
  onDeleted,
}: Readonly<{
  section: WorkspaceSection;
  permissions: WorkspacePermissions;
  workspace: Workspace;
  orgName: string;
  onWorkspaceSaved: (saved: Workspace) => void;
  onDeleted: () => void;
}>): React.JSX.Element | null {
  const workspaceId = workspace.id;
  if (isEditorSection(section))
    return (
      <EditorContent
        section={section}
        workspace={workspace}
        orgName={orgName}
        canUpdate={permissions.canUpdate}
        onWorkspaceSaved={onWorkspaceSaved}
      />
    );
  switch (section) {
    case "overview":
    case "locking":
      return null;
    case "runs":
      return <RunList workspaceId={workspaceId} canStartRun={permissions.canStartRun} />;
    case "variables":
    case "states": {
      const canRead = { variables: permissions.canReadVariable, states: permissions.canReadStateVersions }[section];
      if (!canRead)
        return (
          <Card>
            <CardHeader>
              <CardTitle>Workspace data access required</CardTitle>
              <CardDescription>You do not have permission to view this workspace data.</CardDescription>
            </CardHeader>
          </Card>
        );
      return section === "variables" ? (
        <WorkspaceVariables
          workspaceId={workspaceId}
          projectId={projectIdFor(workspace)}
          orgName={orgName}
          canUpdate={permissions.canUpdateVariable}
        />
      ) : (
        <StateHistory
          workspaceId={workspaceId}
          orgName={orgName}
          workspaceName={workspace.attributes.name}
          canUpload={permissions.canWriteStateVersions}
          canRollback={permissions.canWriteStateVersions}
        />
      );
    }
    case "policy-sets":
      return <WorkspacePolicySets workspaceId={workspaceId} />;
    case "run-tasks":
      return (
        <WorkspaceRunTasks orgName={orgName} workspaceId={workspaceId} canManage={permissions.canManageRunTasks} />
      );
    case "health":
      return <WorkspaceHealth workspace={workspace} onSaved={onWorkspaceSaved} />;
    case "vcs":
      return <WorkspaceVcs workspace={workspace} onSaved={onWorkspaceSaved} />;
    case "settings":
      return <WorkspaceSettings orgName={orgName} workspace={workspace} onSaved={onWorkspaceSaved} />;
    case "destruction":
      return <WorkspaceDestruction workspace={workspace} onDeleted={onDeleted} />;
  }
}

function LockingSection({
  activeSection,
  workspace,
  canToggleLock,
  togglingLock,
  onLock,
}: Readonly<{
  activeSection: WorkspaceSection;
  workspace: Workspace;
  canToggleLock: boolean;
  togglingLock: boolean;
  onLock: () => void;
}>): React.JSX.Element | null {
  if (activeSection !== "locking") return null;
  return (
    <SettingsSection
      title="Workspace lock"
      description="While locked, no plan or apply can start. Existing runs finish normally."
      footer={
        canToggleLock && (
          <Button variant="outline" disabled={togglingLock} onClick={onLock}>
            {workspace.attributes.locked === true ? (
              <>
                <LockOpen data-icon="inline-start" /> {togglingLock ? "Unlocking…" : "Unlock workspace"}
              </>
            ) : (
              <>
                <Lock data-icon="inline-start" /> {togglingLock ? "Locking…" : "Lock workspace"}
              </>
            )}
          </Button>
        )
      }
    >
      <p className="text-sm text-foreground">
        This workspace is currently {workspace.attributes.locked === true ? "locked" : "unlocked"}.
      </p>
      {workspace.attributes.locked === true && isString(workspace.attributes["locked-reason"]) && (
        <p className="mt-2 text-sm text-muted-foreground">Reason: {workspace.attributes["locked-reason"]}</p>
      )}
    </SettingsSection>
  );
}

/**
 * Drop a sidebar recent whose detail fetch 404s: the URL names no workspace
 * (renamed, deleted, or never existed), so the visit Layout recorded from
 * the route would otherwise linger forever. Other failures (403, 500,
 * offline) leave the entry alone: the workspace may still exist.
 */
function pruneMissingWorkspaceVisit(
  error: unknown,
  orgName: string | undefined,
  workspaceName: string | undefined,
): void {
  if (!(error instanceof ApiError) || error.status !== 404) return;
  if (orgName === undefined || orgName === "" || workspaceName === undefined || workspaceName === "") return;
  removeWorkspaceVisit(orgName, workspaceName);
}

export function WorkspaceDetail({ section }: Readonly<{ readonly section?: WorkspaceSection }>): React.JSX.Element {
  const { orgName, workspaceName } = useParams<{
    orgName: string;
    workspaceName: string;
  }>();
  // A confirmation dialog or a partly edited form belongs to one workspace.
  // Reset it synchronously on navigation, before any new network request.
  return (
    <WorkspacePage
      key={JSON.stringify([orgName, workspaceName])}
      orgName={orgName ?? ""}
      workspaceName={workspaceName ?? ""}
      activeSection={section ?? "overview"}
    />
  );
}

function WorkspacePage({
  orgName,
  workspaceName,
  activeSection,
}: Readonly<{
  orgName: string;
  workspaceName: string;
  activeSection: WorkspaceSection;
}>): React.JSX.Element {
  const location = useLocation();
  const navigate = useNavigate();

  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [latestRun, setLatestRun] = useState<RunSummary | null>(null);
  const [latestRunLoading, setLatestRunLoading] = useState(true);
  const [latestRunError, setLatestRunError] = useState(false);
  const [projectName, setProjectName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [togglingLock, setTogglingLock] = useState(false);
  const [lockDialogOpen, setLockDialogOpen] = useState(false);
  const [unlockDialogOpen, setUnlockDialogOpen] = useState(false);
  const [forceUnlockDialogOpen, setForceUnlockDialogOpen] = useState(false);
  const [lockReason, setLockReason] = useState("");
  const activeWorkspaceId = useRef<string | null>(null);
  const workspaceRequest = useRef<AbortController | null>(null);
  const latestRunRequest = useRef<AbortController | null>(null);
  const latestRunRequestGeneration = useRef(0);
  const latestRunRefreshRef = useRef<() => void>(noop);
  const projectId = projectIdFor(workspace);

  const loadLatestRun = useCallback(
    async (workspaceId: string, signal: AbortSignal, requestGeneration: number): Promise<RunSummary | null> => {
      try {
        const runs = await fetchApi<{ data: RunSummary[] }>(
          `/api/v2/workspaces/${encodeURIComponent(workspaceId)}/runs?page[size]=1`,
          { signal },
        );
        if (
          signal.aborted ||
          activeWorkspaceId.current !== workspaceId ||
          latestRunRequestGeneration.current !== requestGeneration
        )
          return null;
        if (!Array.isArray(runs.data)) throw new Error("Invalid run history");
        const latest = runs.data[0] ?? null;
        if (runs.data.length > 0 && !isString(latest?.attributes.status)) throw new Error("Invalid run status");
        setLatestRun(latest);
        setLatestRunLoading(false);
        setLatestRunError(false);
        return latest;
      } catch {
        if (
          !signal.aborted &&
          activeWorkspaceId.current === workspaceId &&
          latestRunRequestGeneration.current === requestGeneration
        ) {
          setLatestRunLoading(false);
          setLatestRunError(true);
        }
        return null;
      }
    },
    [],
  );

  const loadWorkspace = useCallback(async (): Promise<void> => {
    workspaceRequest.current?.abort();
    latestRunRequest.current?.abort();
    const controller = new AbortController();
    workspaceRequest.current = controller;
    setLoading(true);
    setLoadError("");
    try {
      const data = await fetchNavigationData<{ data: Workspace }>(
        `/organizations/${encodeURIComponent(orgName)}/workspaces/${encodeURIComponent(workspaceName)}`,
        { signal: controller.signal },
      );
      if (controller.signal.aborted || workspaceRequest.current !== controller) return;
      if (activeWorkspaceId.current !== data.data.id) {
        activeWorkspaceId.current = data.data.id;
        setLatestRun(null);
        setLatestRunLoading(true);
        setLatestRunError(false);
      }
      setWorkspace(data.data);
    } catch (error: unknown) {
      if (controller.signal.aborted || workspaceRequest.current !== controller) return;
      activeWorkspaceId.current = null;
      setWorkspace(null);
      setLoadError(error instanceof Error ? error.message : "Could not load workspace");
      pruneMissingWorkspaceVisit(error, orgName, workspaceName);
    } finally {
      if (!controller.signal.aborted && workspaceRequest.current === controller) {
        setLoading(false);
      }
    }
  }, [orgName, workspaceName]);

  useEffect((): (() => void) => {
    void loadWorkspace();
    return (): void => {
      workspaceRequest.current?.abort();
      latestRunRequest.current?.abort();
    };
  }, [loadWorkspace]);

  useEffect((): (() => void) | undefined => {
    if (workspace === null || activeSection !== "overview") {
      latestRunRefreshRef.current = noop;
      return undefined;
    }
    let timer: number | undefined;
    let idleDelay = 5000;
    let stopped = false;
    const controller = new AbortController();
    latestRunRequest.current?.abort();
    latestRunRequest.current = controller;
    const clearTimer = (): void => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    };
    const shouldStop = (): boolean => stopped || controller.signal.aborted || document.hidden;
    const refresh = async (): Promise<void> => {
      if (shouldStop()) return;
      const requestGeneration = latestRunRequestGeneration.current + 1;
      latestRunRequestGeneration.current = requestGeneration;
      const latest = await loadLatestRun(workspace.id, controller.signal, requestGeneration);
      if (requestGeneration !== latestRunRequestGeneration.current) return;
      if (latest !== null && TERMINAL_RUN_STATUSES.has(latest.attributes.status)) return;
      if (shouldStop()) return;
      // Empty histories and failed reads still get an occasional fallback.
      // Stream events and tab visibility changes bypass this delay.
      const delay = latest === null ? idleDelay : 5000;
      idleDelay = latest === null ? Math.min(idleDelay * 2, 60_000) : 5000;
      timer = window.setTimeout((): void => {
        void refresh();
      }, delay);
    };
    const requestRefresh = (): void => {
      clearTimer();
      idleDelay = 5000;
      void refresh();
    };
    const onVisibilityChange = (): void => {
      if (document.hidden) {
        clearTimer();
      } else if (!stopped) {
        requestRefresh();
      }
    };
    latestRunRefreshRef.current = requestRefresh;
    document.addEventListener("visibilitychange", onVisibilityChange);
    if (!document.hidden) requestRefresh();
    return (): void => {
      stopped = true;
      controller.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (latestRunRequest.current === controller) latestRunRequest.current = null;
      if (latestRunRefreshRef.current === requestRefresh) latestRunRefreshRef.current = noop;
      clearTimer();
    };
  }, [activeSection, loadLatestRun, workspace]);

  useTerrenceEvent(
    "run.status",
    (data): boolean => activeSection === "overview" && data["workspace-id"] === workspace?.id,
    (): void => {
      latestRunRefreshRef.current();
    },
  );

  useEffect((): (() => void) | undefined => {
    setProjectName(null);
    if (projectId === undefined || activeSection !== "overview") return undefined;
    const controller = new AbortController();
    void fetchApi<{ data?: { attributes?: { name?: unknown } } }>(`/projects/${encodeURIComponent(projectId)}`, {
      signal: controller.signal,
    })
      .then((response): void => {
        if (controller.signal.aborted) return;
        const name = response.data?.attributes?.name;
        setProjectName(isString(name) && name !== "" ? name : "");
      })
      .catch((): void => {
        if (!controller.signal.aborted) setProjectName("");
      });
    return (): void => {
      controller.abort();
    };
  }, [activeSection, projectId]);

  function handleLock(): void {
    if (workspace == null || togglingLock) return;
    const canToggle =
      workspace.attributes.locked === true
        ? workspace.attributes.permissions?.["can-unlock"] === true
        : workspace.attributes.permissions?.["can-lock"] === true;
    if (!canToggle) return;
    if (workspace.attributes.locked === true) {
      setUnlockDialogOpen(true);
    } else {
      setLockReason("");
      setLockDialogOpen(true);
    }
  }

  async function submitLock(): Promise<void> {
    if (workspace == null || togglingLock || workspace.attributes.locked === true) return;
    setTogglingLock(true);
    try {
      await fetchApi(`/workspaces/${workspace.id}/actions/lock`, {
        method: "POST",
        body: JSON.stringify({ reason: lockReason.trim() }),
      });
      setLockDialogOpen(false);
      setLockReason("");
      if (workspaceRequest.current?.signal.aborted !== true) void loadWorkspace();
      toast.add({ title: "Workspace locked", type: "success" });
    } catch (err) {
      toast.add({ title: lockFailureTitle("Failed to lock workspace", err), type: "error" });
    } finally {
      setTogglingLock(false);
    }
  }

  async function submitUnlock(force = false): Promise<void> {
    if (workspace == null || togglingLock || workspace.attributes.locked !== true) return;
    if (force && workspace.attributes.permissions?.["can-force-unlock"] !== true) return;
    setTogglingLock(true);
    const action = force ? "force-unlock" : "unlock";
    try {
      await fetchApi(`/workspaces/${workspace.id}/actions/${action}`, { method: "POST" });
      setUnlockDialogOpen(false);
      setForceUnlockDialogOpen(false);
      if (workspaceRequest.current?.signal.aborted !== true) void loadWorkspace();
      toast.add({ title: force ? "Workspace force-unlocked" : "Workspace unlocked", type: "success" });
    } catch (err) {
      toast.add({
        title: lockFailureTitle(force ? "Failed to force-unlock workspace" : "Failed to unlock workspace", err),
        type: "error",
      });
    } finally {
      setTogglingLock(false);
    }
  }

  async function handleCopyWorkspaceId(identifier: string): Promise<void> {
    const didCopy = await copyTextToClipboard(identifier);
    if (didCopy) {
      toast.add({ title: "Workspace ID copied", type: "success" });
      return;
    }
    toast.add({ title: "Could not copy workspace ID", type: "error" });
  }

  function handleWorkspaceSaved(saved: Workspace): void {
    setWorkspace(saved);
    if (saved.attributes.name === workspace?.attributes.name) return;
    const renamedWorkspacePath = `${orgPath}/workspaces/${encodeURIComponent(saved.attributes.name)}`;
    const pathname =
      location.pathname === workspacePath || location.pathname.startsWith(`${workspacePath}/`)
        ? `${renamedWorkspacePath}${location.pathname.slice(workspacePath.length)}`
        : renamedWorkspacePath;
    void navigate({ pathname, search: location.search, hash: location.hash }, { replace: true });
  }

  if (loading)
    return (
      <div role="status" aria-label="Loading workspace" className="flex flex-col gap-6">
        <div className="flex flex-col gap-3">
          <div className="h-3 w-32 animate-pulse rounded bg-muted" />
          <div className="h-9 w-64 animate-pulse rounded bg-muted" />
          <div className="h-4 w-96 max-w-full animate-pulse rounded bg-muted" />
        </div>
        <div className="grid gap-6 xl:grid-cols-3">
          <div className="h-48 animate-pulse rounded-md border bg-muted/50 xl:col-span-2" />
          <div className="h-48 animate-pulse rounded-md border bg-muted/50" />
        </div>
      </div>
    );
  if (workspace == null) {
    return (
      <LoadErrorPanel
        loadError={loadError}
        onRetry={(): void => {
          void loadWorkspace();
        }}
      />
    );
  }

  const permissions = workspacePermissions(workspace);
  const lockSummaryLine = buildLockSummary(workspace);
  const orgPath = `/app/${encodeURIComponent(orgName)}`;
  const workspacePath = `${orgPath}/workspaces/${encodeURIComponent(workspaceName)}`;
  const settingsSection = SETTINGS_SECTIONS[activeSection];
  const isSettingsSection = settingsSection !== undefined;

  // Settings is a real level of the IA, not a label to collapse: the
  // organization pages spell out "… / Settings / Agent pools" and the
  // workspace trail reads the same way.
  const sectionCrumbs: readonly BreadcrumbItem[] = buildSectionCrumbs(
    orgPath,
    workspacePath,
    workspace.attributes.name,
    isSettingsSection,
    settingsSection?.title,
  );

  return (
    <PageShell variant={settingsSection?.layout ?? "wide"}>
      <LegacyUrlNotice />
      <WorkspaceHeader
        workspace={workspace}
        workspacePath={workspacePath}
        crumbs={sectionCrumbs}
        isSettingsSection={isSettingsSection}
        settingsSection={settingsSection}
        activeSection={activeSection}
        canToggleLock={permissions.canToggleLock}
        canStartRun={permissions.canStartRun}
        togglingLock={togglingLock}
        onLock={handleLock}
        onForceUnlock={(): void => {
          setForceUnlockDialogOpen(true);
        }}
        onCopyWorkspaceId={(identifier): void => {
          void handleCopyWorkspaceId(identifier);
        }}
      />

      <LockBanner activeSection={activeSection} lockSummaryLine={lockSummaryLine} />

      <Dialog
        open={lockDialogOpen}
        onOpenChange={(open: boolean): void => {
          if (!open && !togglingLock) {
            setLockDialogOpen(false);
            setLockReason("");
          }
        }}
      >
        <DialogContent className="sm:max-w-[720px]">
          <form
            onSubmit={(event): void => {
              event.preventDefault();
              void submitLock();
            }}
          >
            <DialogHeader>
              <DialogTitle>Lock workspace</DialogTitle>
              <DialogDescription>
                Lock this workspace to prevent new plans and applies while you perform maintenance.
              </DialogDescription>
            </DialogHeader>
            <div className="mt-4 space-y-2">
              <label htmlFor="workspace-lock-reason" className="text-sm font-medium text-foreground">
                Reason <span className="font-normal text-muted-foreground">(Optional)</span>
              </label>
              <Textarea
                id="workspace-lock-reason"
                name="lock-reason"
                autoComplete="off"
                spellCheck={false}
                rows={4}
                maxLength={300}
                autoFocus
                value={lockReason}
                onInput={(event): void => {
                  setLockReason(event.currentTarget.value);
                }}
                placeholder="Maintenance reason…"
              />
              <p className="text-sm text-muted-foreground">300 characters allowed</p>
            </div>
            <DialogFooter className="mt-6 gap-2">
              <Button type="submit" disabled={togglingLock}>
                {togglingLock ? "Locking…" : "Lock workspace"}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={togglingLock}
                onClick={(): void => {
                  setLockDialogOpen(false);
                  setLockReason("");
                }}
              >
                Cancel
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={unlockDialogOpen}
        onOpenChange={(open: boolean): void => {
          if (!open && !togglingLock) setUnlockDialogOpen(false);
        }}
        title={`Unlock workspace ${workspace.attributes.name}`}
        description={<UnlockDescription lockSummaryLine={lockSummaryLine} />}
        confirmText="Yes, unlock workspace"
        cancelText="Cancel"
        confirmVariant="destructive"
        onConfirm={submitUnlock}
        loading={togglingLock}
      />

      <ConfirmDialog
        open={forceUnlockDialogOpen}
        onOpenChange={(open: boolean): void => {
          if (!open && !togglingLock) setForceUnlockDialogOpen(false);
        }}
        title={`Force unlock workspace ${workspace.attributes.name}`}
        description={<ForceUnlockDescription lockSummaryLine={lockSummaryLine} />}
        confirmText="Yes, force unlock"
        cancelText="Cancel"
        confirmVariant="destructive"
        onConfirm={async (): Promise<void> => submitUnlock(true)}
        loading={togglingLock}
      />

      {/* Section content */}
      <div>
        <OverviewSection
          activeSection={activeSection}
          workspace={workspace}
          orgName={orgName}
          orgPath={orgPath}
          workspacePath={workspacePath}
          latestRun={latestRun}
          latestRunLoading={latestRunLoading}
          latestRunError={latestRunError}
          canUpdate={permissions.canUpdate}
          canReadVariable={permissions.canReadVariable}
          canReadStateVersions={permissions.canReadStateVersions}
          projectId={projectId}
          projectName={projectName}
        />

        <Suspense fallback={<Spinner aria-label="Loading workspace section" />}>
          <WorkspaceContent
            key={workspace.id}
            section={activeSection}
            permissions={permissions}
            workspace={workspace}
            orgName={orgName}
            onWorkspaceSaved={handleWorkspaceSaved}
            onDeleted={(): void => {
              void navigate(`${orgPath}/workspaces`, { replace: true });
            }}
          />
        </Suspense>
        <LockingSection
          activeSection={activeSection}
          workspace={workspace}
          canToggleLock={permissions.canToggleLock}
          togglingLock={togglingLock}
          onLock={handleLock}
        />
      </div>
    </PageShell>
  );
}
