import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  Activity,
  Bookmark,
  Boxes,
  CircleAlert,
  Columns3,
  Download,
  Folder,
  GitBranch,
  LockKeyhole,
  Pencil,
  Plus,
  Rows3,
  Search,
  SlidersHorizontal,
  Star,
  Tags,
  Trash2,
  X,
} from "lucide-react";

import { useSyncedSearchParam } from "@/hooks/useSyncedSearchParam";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { CreateWorkspaceModal } from "@/components/CreateWorkspaceModal";
import { EmptyState } from "@/components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { StatusBadge } from "@/components/ui/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { TableDensity } from "@/components/ui/table";
import { TableSkeleton } from "@/components/ui/table-skeleton";
import { toast } from "@/components/ui/toast";
import { fetchNavigationData } from "@/lib/navigation-data";
import { fetchAllApiPages, fetchApi } from "@/lib/api";
import { getTablePreferences, setTablePreferences } from "@/lib/table-preferences";
import { getPinnedWorkspaces, setWorkspacePinned, subscribeWorkspaceShortcuts } from "@/lib/workspace-shortcuts";
import { deleteView, getSavedViews, saveView, type SavedView } from "@/lib/saved-views";
import { cn, formatDateTime, formatRelativeTime } from "@/lib/utils";
import { PageHeader, PageShell } from "@/components/PageHeader";
import { WorkspaceRepositoryLink } from "@/components/WorkspaceRepositoryLink";

type Project = Readonly<{ id: string; attributes: Readonly<{ name: string }> }>;

/** Toggleable table columns. "workspace" is always shown. */
const WORKSPACE_TABLE_COLUMNS: readonly { id: string; label: string; width: string }[] = [
  { id: "status", label: "Status", width: "w-[11.5rem]" },
  { id: "latest-change", label: "Latest change", width: "w-[20%]" },
  { id: "project", label: "Project", width: "w-[12%]" },
  { id: "repository", label: "Repository", width: "w-[14%]" },
  { id: "tags", label: "Tags", width: "w-[12%]" },
];

function defaultVisibleColumns(): string[] {
  const prefs = getTablePreferences("workspaces");
  // Any stored value, including an empty array (all optional columns hidden),
  // wins over the defaults; only a missing preference falls back.
  if (prefs !== null) return [...prefs.visibleColumns];
  return WORKSPACE_TABLE_COLUMNS.map((column): string => column.id);
}
type Organization = Readonly<{
  attributes: Readonly<{
    permissions?: Readonly<{ "can-manage-workspaces"?: boolean }>;
    "default-iac-binary"?: string;
    "default-terraform-version"?: string;
  }>;
}>;

type Workspace = Readonly<{
  id: string;
  attributes: Readonly<{
    name: string;
    locked?: boolean;
    permissions?: Readonly<{ "can-update"?: boolean }>;
    "tag-names"?: readonly string[];
    "vcs-repo"?: Readonly<{
      identifier: string;
      "github-app-installation-id"?: string | null;
    }> | null;
  }>;
  relationships?: Readonly<{
    project?: Readonly<{ data: Readonly<{ id: string }> | null }>;
    "current-run"?: Readonly<{ data: Readonly<{ id: string }> | null }>;
  }>;
}>;

type TagBinding = Readonly<{
  id: string;
  attributes: Readonly<{ key: string; value?: string }>;
}>;

type RunSummary = Readonly<{
  id: string;
  type: "runs";
  attributes: Readonly<{
    "created-at"?: string;
    message?: string | null;
    status: string;
  }>;
}>;

const WORKSPACE_PAGE_SIZE = 50;
const workspaceFields = new URLSearchParams({
  "fields[workspaces]": "name,locked,permissions,tag-names,vcs-repo,project,current-run",
  "fields[runs]": "created-at,message,status",
}).toString();
type WorkspaceSummary = Readonly<{ total: number; locked: number; "run-statuses": Readonly<Record<string, number>> }>;
type WorkspacePage = Readonly<{
  data: Workspace[];
  included?: RunSummary[];
  meta?: Readonly<{
    pagination?: Readonly<{ "total-count"?: number; "total-pages"?: number }>;
    "workspace-summary"?: WorkspaceSummary;
  }>;
}>;

// The "running" set mirrors the executor's active statuses (worker.ts
// blockerStatuses minus the completed-plan states, which belong to on-hold):
// pre-plan/post-plan task execution, policy phases, queued apply, etc.
// The attention set includes errored runs so the tile count and its
// click-through filter agree (issue #612).
const runStatusFilters = {
  attention: ["policy_soft_failed", "policy_hard_failed", "policy_override", "errored"],
  errored: ["errored"],
  running: [
    "queuing",
    "pending",
    "fetching",
    "fetching_completed",
    "plan_queued",
    "pre_plan_running",
    "pre_plan_completed",
    "planning",
    "cost_estimating",
    "cost_estimated",
    "policy_checking",
    "policy_checked",
    "post_plan_running",
    "post_plan_completed",
    "confirmed",
    "apply_queued",
    "applying",
  ],
  "on-hold": ["planned", "planned_and_saved"],
  completed: ["applied", "planned_and_finished", "discarded", "canceled"],
};

function statusesForFilter(filter: string): readonly string[] | undefined {
  if (!Object.prototype.hasOwnProperty.call(runStatusFilters, filter)) return undefined;
  return runStatusFilters[filter as keyof typeof runStatusFilters];
}

// Resolve each workspace through its own current-run relationship so an
// included run without a workspace relationship can never crash the mapping.
function runsByWorkspace(
  source: Readonly<{ workspaces: Workspace[]; runs: RunSummary[] }>,
): ReadonlyMap<string, RunSummary> {
  const runsById = new Map(source.runs.map((run): [string, RunSummary] => [run.id, run]));
  const byWorkspace = new Map<string, RunSummary>();
  for (const workspace of source.workspaces) {
    const currentRun = workspace.relationships?.["current-run"]?.data;
    if (currentRun === null || currentRun === undefined) continue;
    const run = runsById.get(currentRun.id);
    if (run !== undefined) byWorkspace.set(workspace.id, run);
  }
  return byWorkspace;
}

type ReadyPage = Readonly<{
  workspaces: Workspace[];
  latestRuns: ReadonlyMap<string, RunSummary>;
  matchingCount: number;
  pageCount: number;
  summary: WorkspaceSummary | undefined;
}>;

function resolveWorkspacePage(result: WorkspacePage): ReadyPage {
  if (!Array.isArray(result.data)) throw new Error("The server returned an invalid workspace page.");
  return {
    workspaces: result.data,
    latestRuns: runsByWorkspace({ workspaces: result.data, runs: result.included ?? [] }),
    matchingCount: result.meta?.pagination?.["total-count"] ?? result.data.length,
    pageCount: Math.max(1, result.meta?.pagination?.["total-pages"] ?? 1),
    summary: result.meta?.["workspace-summary"],
  };
}

function WorkspaceRunCells({
  run,
  workspacePath,
  showStatus,
  showChange,
}: Readonly<{
  run: RunSummary | undefined;
  workspacePath: string;
  showStatus: boolean;
  showChange: boolean;
}>): React.JSX.Element {
  if (run === undefined)
    return (
      <>
        {showStatus && (
          <TableCell className="col-span-full text-muted-foreground @xl:@max-4xl:col-start-1 @xl:@max-4xl:col-end-2">
            No runs
          </TableCell>
        )}
        {showChange && <TableCell className="text-muted-foreground @max-4xl:hidden">—</TableCell>}
      </>
    );
  const runPath = `${workspacePath}/runs/${encodeURIComponent(run.id)}`;
  const message = run.attributes.message?.trim() ?? "";
  const created = run.attributes["created-at"];
  const badge = <StatusBadge status={run.attributes.status} />;
  return (
    <>
      {showStatus && (
        <TableCell className="col-span-full @max-4xl:mb-1 @xl:@max-4xl:col-start-1 @xl:@max-4xl:col-end-2">
          {showChange ? (
            badge
          ) : (
            <Link to={runPath} title={message}>
              {badge}
            </Link>
          )}
        </TableCell>
      )}
      {showChange && (
        <TableCell className="col-span-full @max-4xl:mb-1 @xl:@max-4xl:col-start-1 @xl:@max-4xl:col-end-2">
          <Link to={runPath} title={message} className="group/change block">
            <span className="block truncate group-hover/change:text-primary group-hover/change:underline underline-offset-4">
              {message === "" ? "Manual run" : message}
            </span>
            {created !== undefined && created !== "" && (
              <time
                className="block text-xs text-muted-foreground"
                dateTime={created}
                title={formatDateTime(created, "")}
              >
                {formatRelativeTime(created)}
              </time>
            )}
          </Link>
        </TableCell>
      )}
    </>
  );
}

function WorkspaceTagsCell({ tags }: Readonly<{ tags: readonly string[] }>): React.JSX.Element {
  return (
    <TableCell
      className={cn(
        "col-span-full @max-4xl:mt-1 @xl:@max-4xl:col-start-2 @xl:@max-4xl:col-end-3 @xl:@max-4xl:row-start-3",
        tags.length === 0 && "@max-4xl:hidden",
      )}
    >
      <div className="flex flex-wrap gap-1">
        {tags.map(
          (tag): React.JSX.Element => (
            <Badge key={tag} variant="secondary" title={tag}>
              <span className="truncate">{tag}</span>
            </Badge>
          ),
        )}
        {tags.length === 0 && <span className="text-muted-foreground">—</span>}
      </div>
    </TableCell>
  );
}

function getProjectId(workspace: Workspace): string | undefined {
  return workspace.relationships?.project?.data?.id;
}

function WorkspaceMetadataCells({
  workspace,
  orgName,
  projectNames,
  visibleColumns,
}: Readonly<{
  workspace: Workspace;
  orgName: string;
  projectNames: ReadonlyMap<string, string>;
  visibleColumns: readonly string[];
}>): React.JSX.Element {
  const { "vcs-repo": repo, "tag-names": tags = [] } = workspace.attributes;
  const hasRepository = (repo?.identifier ?? "") !== "";
  const projectId = getProjectId(workspace);
  const projectName = projectId === undefined ? undefined : (projectNames.get(projectId) ?? projectId);
  return (
    <>
      {visibleColumns.includes("project") && (
        <TableCell
          className={cn(
            "col-span-full @max-4xl:text-sm @xl:@max-4xl:col-start-2 @xl:@max-4xl:col-end-3 @xl:@max-4xl:row-start-1",
            projectId === undefined && "@max-4xl:hidden",
          )}
        >
          {projectId === undefined ? (
            <span className="text-muted-foreground">—</span>
          ) : (
            <>
              <Folder aria-label="Project" className="mr-2 inline-block size-3.5 text-muted-foreground @4xl:hidden" />
              <Link
                to={`/app/${encodeURIComponent(orgName)}/projects/${encodeURIComponent(projectId)}`}
                className="inline-block max-w-[calc(100%-4rem)] truncate align-bottom text-muted-foreground hover:text-primary hover:underline underline-offset-4 @4xl:max-w-full"
                title={projectName}
              >
                {projectName}
              </Link>
            </>
          )}
        </TableCell>
      )}
      {visibleColumns.includes("repository") && (
        <TableCell
          className={cn(
            "col-span-full @max-4xl:text-sm @xl:@max-4xl:col-start-2 @xl:@max-4xl:col-end-3 @xl:@max-4xl:row-start-2",
            !hasRepository && "@max-4xl:hidden",
          )}
        >
          <div className="flex items-center gap-2">
            <GitBranch aria-label="Repository" className="size-3.5 shrink-0 text-muted-foreground @4xl:hidden" />
            {hasRepository ? <WorkspaceRepositoryLink repo={repo} /> : <span className="text-muted-foreground">—</span>}
          </div>
        </TableCell>
      )}
      {visibleColumns.includes("tags") && <WorkspaceTagsCell tags={tags} />}
    </>
  );
}

const WorkspaceRow = memo(function WorkspaceRow({
  workspace,
  orgName,
  projectNames,
  run,
  visibleColumns,
  pinned,
  onTags,
}: Readonly<{
  workspace: Workspace;
  orgName: string;
  projectNames: ReadonlyMap<string, string>;
  run: RunSummary | undefined;
  visibleColumns: readonly string[];
  pinned: boolean;
  onTags: (workspace: Workspace) => void;
}>): React.JSX.Element {
  const { name, locked, permissions } = workspace.attributes;
  const workspacePath = `/app/${encodeURIComponent(orgName)}/workspaces/${encodeURIComponent(name)}`;
  const canTag = permissions?.["can-update"] === true;

  return (
    <TableRow className="group/row gap-x-5 @max-4xl:grid @max-4xl:grid-cols-[minmax(0,1fr)_auto] @xl:@max-4xl:grid-cols-[minmax(0,1fr)_minmax(0,.85fr)_auto] @max-4xl:items-center @max-4xl:px-4 @max-4xl:[&>td]:min-w-0 @max-4xl:[&>td]:px-0 @max-4xl:[&>td]:py-0.5">
      <TableCell className="row-start-1 col-start-1 @4xl:sticky @4xl:left-0 @4xl:z-10 @4xl:bg-card @4xl:group-hover/row:bg-muted">
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon-sm"
            className="-ml-2 @max-4xl:size-10"
            aria-label={pinned ? `Unpin ${name}` : `Pin ${name}`}
            title={pinned ? "Unpin from sidebar shortcuts" : "Pin to sidebar shortcuts"}
            onClick={(): void => {
              setWorkspacePinned(orgName, name, !pinned);
            }}
          >
            <Star
              className={cn("size-4", pinned ? "fill-warning text-warning-text" : "text-muted-foreground")}
              aria-hidden="true"
            />
          </Button>
          <Link
            to={workspacePath}
            title={name}
            className="min-w-0 font-semibold text-foreground hover:text-primary hover:underline underline-offset-4 @max-4xl:whitespace-normal @max-4xl:[overflow-wrap:anywhere] @4xl:truncate"
          >
            {name}
          </Link>
          {locked === true && (
            <span title="Locked" className="text-warning-text">
              <LockKeyhole className="size-4" aria-hidden="true" />
              <span className="sr-only">Locked</span>
            </span>
          )}
        </div>
      </TableCell>

      <WorkspaceRunCells
        run={run}
        workspacePath={workspacePath}
        showStatus={visibleColumns.includes("status")}
        showChange={visibleColumns.includes("latest-change")}
      />
      <WorkspaceMetadataCells
        workspace={workspace}
        orgName={orgName}
        projectNames={projectNames}
        visibleColumns={visibleColumns}
      />
      <TableCell className="col-start-2 row-start-1 text-right @xl:@max-4xl:col-start-3">
        {canTag && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground @max-4xl:size-10"
            title="Manage tags"
            aria-label={`Manage tags for ${name}`}
            onClick={(): void => {
              onTags(workspace);
            }}
          >
            <Tags aria-hidden="true" />
          </Button>
        )}
      </TableCell>
    </TableRow>
  );
});

const selectedFilterColors =
  "bg-accent text-accent-foreground hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent";

function WorkspaceTotalsBar({
  hasFilters,
  summary,
  statusFilter,
  onClearFilters,
  onToggleStatus,
}: Readonly<{
  hasFilters: boolean;
  summary: WorkspaceSummary | undefined;
  statusFilter: string;
  onClearFilters: () => void;
  onToggleStatus: (status: string) => void;
}>): React.JSX.Element {
  const sum = (statuses: readonly string[]): number =>
    statuses.reduce((count, status): number => count + (summary?.["run-statuses"][status] ?? 0), 0);
  return (
    <div
      role="group"
      aria-label="Organization totals and quick filters"
      className="grid grid-cols-2 gap-1 border-b p-2 @4xl:flex @4xl:gap-2 @4xl:px-4"
    >
      {[
        { label: "Total Workspaces", status: "", count: summary?.total ?? 0, icon: Boxes },
        { label: "Active Runs", status: "running", count: sum(runStatusFilters.running), icon: Activity },
        { label: "Attention Needed", status: "attention", count: sum(runStatusFilters.attention), icon: CircleAlert },
        { label: "Locked Workspaces", status: "locked", count: summary?.locked ?? 0, icon: LockKeyhole },
      ].map(({ label, status, count, icon }): React.JSX.Element => {
        const Icon = icon;
        const alert = status === "attention" && count > 0;
        const selected = status === "" ? !hasFilters : statusFilter === status;
        return (
          <Button
            key={status}
            variant="ghost"
            aria-pressed={selected}
            onClick={
              status === ""
                ? onClearFilters
                : (): void => {
                    onToggleStatus(status);
                  }
            }
            className={cn(
              "h-auto min-h-10 min-w-0 shrink justify-start gap-2 whitespace-normal px-2 py-2 text-left text-xs text-muted-foreground @5xl:px-3 @5xl:text-sm",
              selected && selectedFilterColors,
            )}
          >
            <Icon
              aria-hidden="true"
              className={cn("@max-lg:hidden", alert && !selected && "text-attention stroke-2")}
            />
            <span>{label}</span>
            <span
              className={cn(
                "ml-auto min-w-5 rounded-md bg-muted px-1.5 py-0.5 text-center text-xs tabular-nums font-semibold text-foreground",
                selected && "bg-card text-primary",
                alert && "text-attention font-bold",
                alert && !selected && "bg-destructive/10",
              )}
            >
              {summary === undefined ? "—" : count}
            </span>
          </Button>
        );
      })}
    </div>
  );
}

function WorkspaceFilterBar({
  savedViews,
  activeViewName,
  onApplySavedView,
  onDeleteSavedView,
  search,
  onSearchChange,
  statusFilter,
  onStatusFilterChange,
  projectFilter,
  onProjectFilterChange,
  projects,
  sort,
  onSortChange,
  hasFilters,
  onClearFilters,
  onOpenSaveView,
  density,
  onToggleDensity,
  visibleColumns,
  onToggleColumn,
}: Readonly<{
  savedViews: SavedView[];
  activeViewName: string;
  onApplySavedView: (view: SavedView) => void;
  onDeleteSavedView: (name: string) => void;
  search: string;
  onSearchChange: (value: string) => void;
  statusFilter: string;
  onStatusFilterChange: (value: string) => void;
  projectFilter: string;
  onProjectFilterChange: (value: string) => void;
  projects: Project[];
  sort: string;
  onSortChange: (value: string) => void;
  hasFilters: boolean;
  onClearFilters: () => void;
  onOpenSaveView: () => void;
  density: TableDensity;
  onToggleDensity: () => void;
  visibleColumns: readonly string[];
  onToggleColumn: (columnId: string, checked: boolean) => void;
}>): React.JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const hasSecondaryFilter = statusFilter !== "" || projectFilter !== "" || sort !== "name";
  return (
    <section aria-label="Workspace filters" className="flex flex-wrap items-center gap-2 border-b p-3 @4xl:px-4">
      {savedViews.length > 0 && (
        <div className="flex w-full flex-wrap items-center gap-2">
          <span className="text-sm font-medium">Saved views</span>
          {savedViews.map(
            (view): React.JSX.Element => (
              <span key={view.name} className="inline-flex min-w-0 max-w-full items-center gap-1">
                <Button
                  variant={activeViewName === view.name ? "secondary" : "outline"}
                  size="sm"
                  className="min-w-0 shrink px-2 text-xs"
                  onClick={(): void => {
                    onApplySavedView(view);
                  }}
                  aria-pressed={activeViewName === view.name}
                >
                  <span className="truncate" title={view.name}>
                    {view.name}
                  </span>
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="size-8 p-0 text-muted-foreground hover:text-destructive"
                  aria-label={`Delete saved view ${view.name}`}
                  onClick={(): void => {
                    onDeleteSavedView(view.name);
                  }}
                >
                  <X className="size-3" aria-hidden="true" />
                </Button>
              </span>
            ),
          )}
        </div>
      )}
      <div className="relative min-w-0 flex-1">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          id="workspace-search"
          name="workspace-search"
          type="search"
          autoComplete="off"
          aria-label="Search workspaces"
          placeholder="Find a name or tag"
          className="pl-9"
          value={search}
          onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
            onSearchChange(event.currentTarget.value);
          }}
        />
      </div>
      <Button
        variant={hasSecondaryFilter ? "ghost" : "outline"}
        className={cn("@4xl:hidden px-3", hasSecondaryFilter && selectedFilterColors)}
        aria-expanded={expanded}
        aria-controls="workspace-options"
        aria-label="Filters and display options"
        onClick={(): void => {
          setExpanded(!expanded);
        }}
      >
        <SlidersHorizontal aria-hidden="true" />
        <span className="@max-xs:sr-only">Filters</span>
      </Button>
      <div
        id="workspace-options"
        className={cn(
          "grid w-full grid-cols-2 items-center gap-2 @4xl:flex @4xl:w-auto",
          !expanded && "@max-4xl:hidden",
        )}
      >
        <div className="@max-sm:col-span-full @4xl:w-40">
          <Select
            id="workspace-status-filter"
            name="status"
            aria-label="Status filter"
            value={statusFilter}
            onValueChange={onStatusFilterChange}
          >
            <option value="">All statuses</option>
            <option value="attention">Needs attention</option>
            <option value="errored">Failed</option>
            <option value="running">Running</option>
            <option value="locked">Locked</option>
            <option value="on-hold">On hold</option>
            <option value="completed">Completed</option>
          </Select>
        </div>
        <div className="@max-sm:col-span-full @4xl:w-36">
          <Select
            id="workspace-project-filter"
            name="project"
            aria-label="Project filter"
            value={projectFilter}
            onValueChange={onProjectFilterChange}
          >
            <option value="">All projects</option>
            {projects.map(
              (project): React.JSX.Element => (
                <option key={project.id} value={project.id}>
                  {project.attributes.name}
                </option>
              ),
            )}
          </Select>
        </div>
        <Select aria-label="Workspace sort order" value={sort} onValueChange={onSortChange} className="@4xl:w-28">
          <option value="name">Name A–Z</option>
          <option value="-name">Name Z–A</option>
        </Select>
        <div className="flex justify-end items-center gap-1 @4xl:border-l @4xl:pl-2">
          <Button
            size="icon"
            variant="ghost"
            aria-label="Save current filters as a view"
            title="Save current filters as a named view"
            onClick={onOpenSaveView}
          >
            <Bookmark aria-hidden="true" />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Choose visible columns"
                  title="Choose which columns are visible"
                >
                  <Columns3 aria-hidden="true" />
                </Button>
              }
            />
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuGroup>
                <DropdownMenuLabel>Visible columns</DropdownMenuLabel>
                <DropdownMenuSeparator />
                {WORKSPACE_TABLE_COLUMNS.map(
                  (column): React.JSX.Element => (
                    <DropdownMenuCheckboxItem
                      key={column.id}
                      checked={visibleColumns.includes(column.id)}
                      onCheckedChange={(checked: boolean): void => {
                        onToggleColumn(column.id, checked);
                      }}
                    >
                      {column.label}
                    </DropdownMenuCheckboxItem>
                  ),
                )}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            size="icon"
            variant="ghost"
            aria-label={density === "dense" ? "Switch to comfortable table density" : "Switch to dense table density"}
            aria-pressed={density === "dense"}
            title={density === "dense" ? "Dense rows (click for comfortable)" : "Comfortable rows (click for dense)"}
            onClick={onToggleDensity}
          >
            <Rows3 aria-hidden="true" />
          </Button>
        </div>
      </div>
      {hasFilters && (
        <Button size="sm" variant="ghost" onClick={onClearFilters} className="@max-4xl:order-last @max-4xl:basis-full">
          <X data-icon="inline-start" /> Clear
        </Button>
      )}
    </section>
  );
}

function WorkspaceTable({
  visibleColumns,
  pages,
  visibleWorkspaces,
  renderRow,
  density,
  onClearFilters,
}: Readonly<{
  visibleColumns: readonly string[];
  pages: ReturnType<typeof useWorkspacePage>;
  visibleWorkspaces: readonly Workspace[];
  renderRow: (workspace: Workspace) => React.JSX.Element;
  density: TableDensity;
  onClearFilters: () => void;
}>): React.JSX.Element {
  const {
    loading,
    loadError,
    page,
    setPage,
    refresh,
    results: { pageCount, matchingCount },
  } = pages;
  const columns = WORKSPACE_TABLE_COLUMNS.filter(({ id }): boolean => visibleColumns.includes(id));
  if (loading) return <TableSkeleton label="Loading workspaces" rows={4} cols={columns.length + 2} />;
  if (loadError !== "")
    return (
      <div role="alert" className="[overflow-wrap:anywhere]">
        <EmptyState
          title="Workspace data is unavailable"
          description={loadError}
          actionLabel="Try again"
          onAction={refresh}
        />
      </div>
    );
  if (visibleWorkspaces.length === 0)
    return (
      <EmptyState
        title="No workspaces match the current filters"
        description="Try a different name or tag, or clear all filters."
        actionLabel="Clear filters"
        onAction={onClearFilters}
      />
    );
  return (
    <>
      <Table
        density={density}
        aria-label="Workspaces"
        className="@max-4xl:block @4xl:table-fixed @4xl:[&_:is(td,th)]:px-3"
      >
        <TableHeader className="bg-muted @max-4xl:sr-only">
          <TableRow>
            <TableHead className="sticky left-0 z-10 bg-muted">Workspace</TableHead>
            {columns.map(
              ({ id, label, width }): React.JSX.Element => (
                <TableHead key={id} className={width}>
                  {label}
                </TableHead>
              ),
            )}
            <TableHead className="w-14 text-right">
              <span className="sr-only">Manage</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody
          className={cn("@max-4xl:block", density === "dense" ? "@max-4xl:[&>tr]:py-1" : "@max-4xl:[&>tr]:py-3")}
        >
          {visibleWorkspaces.map(renderRow)}
        </TableBody>
      </Table>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3 text-xs text-muted-foreground">
        <span role="status">
          {pageCount > 1 &&
            `${(page - 1) * WORKSPACE_PAGE_SIZE + 1}–${(page - 1) * WORKSPACE_PAGE_SIZE + visibleWorkspaces.length} of `}
          {matchingCount} {matchingCount === 1 ? "workspace" : "workspaces"}
        </span>
        {pageCount > 1 && (
          <nav aria-label="Workspace pagination" className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={page <= 1}
              onClick={(): void => {
                setPage(page - 1);
              }}
            >
              Previous
            </Button>
            <span aria-current="page">
              Page {page} of {pageCount}
            </span>
            <Button
              variant="ghost"
              size="sm"
              disabled={page >= pageCount}
              onClick={(): void => {
                setPage(page + 1);
              }}
            >
              Next
            </Button>
          </nav>
        )}
      </div>
    </>
  );
}

function TagManagerDialog({
  tagWorkspace,
  onClose,
  onUpdated,
}: Readonly<{ tagWorkspace: Workspace; onClose: () => void; onUpdated: () => void }>): React.JSX.Element {
  const [tagBindings, setTagBindings] = useState<TagBinding[] | null>(null);
  const [tagKey, setTagKey] = useState("");
  const [tagValue, setTagValue] = useState("");
  const [editingTagKey, setEditingTagKey] = useState<string | null>(null);
  const [savingTag, setSavingTag] = useState(false);
  // Pending tag removal, confirmed through a dialog (issue #588).
  const [pendingTagDelete, setPendingTagDelete] = useState<TagBinding | null>(null);

  const [tagError, setTagError] = useState("");
  const [revision, setRevision] = useState(0);
  const refresh = (): void => {
    setRevision((previous): number => previous + 1);
  };

  useEffect((): (() => void) => {
    const controller = new AbortController();
    setTagError("");
    setTagBindings(null);
    void fetchApi<{ data: TagBinding[] }>(`/workspaces/${encodeURIComponent(tagWorkspace.id)}/tag-bindings`, {
      signal: controller.signal,
    })
      .then(({ data }): void => {
        if (!Array.isArray(data)) throw new Error("The server returned an invalid list of tags.");
        if (!controller.signal.aborted) setTagBindings(data);
      })
      .catch((error: unknown): void => {
        if (!controller.signal.aborted) setTagError(error instanceof Error ? error.message : "Check your connection.");
      });
    return (): void => {
      controller.abort();
    };
  }, [tagWorkspace.id, revision]);
  const startEditTag = (tag: TagBinding): void => {
    setEditingTagKey(tag.attributes.key);
    setTagKey(tag.attributes.key);
    setTagValue(tag.attributes.value ?? "");
  };

  const cancelEditTag = (): void => {
    setEditingTagKey(null);
    setTagKey("");
    setTagValue("");
  };

  const handleTagDeleteOpenChange = (open: boolean): void => {
    if (!open) setPendingTagDelete(null);
  };

  const handleConfirmTagDelete = (): void => {
    if (pendingTagDelete !== null) void deleteTag(pendingTagDelete);
  };

  const saveTag = async (event: React.SyntheticEvent): Promise<void> => {
    event.preventDefault();
    if (savingTag || tagKey.trim() === "") return;
    setSavingTag(true);
    try {
      await fetchApi(`/workspaces/${encodeURIComponent(tagWorkspace.id)}/tag-bindings`, {
        method: "PATCH",
        body: JSON.stringify({
          data: [
            {
              type: "tag-bindings",
              attributes: { key: tagKey.trim(), value: tagValue.trim() },
            },
          ],
        }),
      });
      cancelEditTag();
      refresh();
      onUpdated();
      toast.add({ title: editingTagKey === null ? "Tag added" : "Tag updated", type: "success" });
    } catch (error: unknown) {
      toast.add({
        title: "Could not save tag",
        description: error instanceof Error ? error.message : "Unknown error",
        type: "error",
      });
    } finally {
      setSavingTag(false);
    }
  };

  const deleteTag = async (tag: TagBinding): Promise<void> => {
    if (savingTag) return;
    setSavingTag(true);
    try {
      await fetchApi(`/workspaces/${encodeURIComponent(tagWorkspace.id)}/relationships/tags`, {
        method: "DELETE",
        body: JSON.stringify({ data: [{ id: tag.attributes.key, type: "tags" }] }),
      });
      refresh();
      onUpdated();
      if (editingTagKey === tag.attributes.key) cancelEditTag();
      toast.add({ title: "Tag removed", type: "success" });
    } catch (error: unknown) {
      toast.add({
        title: "Could not remove tag",
        description: error instanceof Error ? error.message : "Unknown error",
        type: "error",
      });
    } finally {
      setPendingTagDelete(null);
      setSavingTag(false);
    }
  };

  return (
    <>
      <Dialog
        open
        onOpenChange={(open: boolean): void => {
          if (!open) onClose();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Tags for {tagWorkspace.attributes.name}</DialogTitle>
            <DialogDescription>Add, update, or remove direct workspace tags.</DialogDescription>
          </DialogHeader>
          <form onSubmit={saveTag}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="workspace-tag-key">Key</FieldLabel>
                <Input
                  id="workspace-tag-key"
                  name="tag-key"
                  autoComplete="off"
                  value={tagKey}
                  disabled={savingTag || editingTagKey !== null}
                  onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
                    setTagKey(event.currentTarget.value);
                  }}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="workspace-tag-value">Value</FieldLabel>
                <Input
                  id="workspace-tag-value"
                  name="tag-value"
                  disabled={savingTag}
                  autoComplete="off"
                  value={tagValue}
                  onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
                    setTagValue(event.currentTarget.value);
                  }}
                />
              </Field>
            </FieldGroup>
            <DialogFooter className="mt-4">
              {editingTagKey !== null && (
                <Button type="button" variant="ghost" onClick={cancelEditTag}>
                  Cancel edit
                </Button>
              )}
              <Button type="submit" disabled={tagKey.trim() === "" || savingTag}>
                {savingTag && <Spinner data-icon="inline-start" />}
                {editingTagKey === null ? "Add tag" : "Update tag"}
              </Button>
            </DialogFooter>
          </form>
          {tagError !== "" ? (
            <div role="alert" className="text-sm text-destructive">
              <p>Could not load tags. {tagError}</p>
              <Button variant="outline" size="sm" onClick={refresh}>
                Try again
              </Button>
            </div>
          ) : tagBindings === null ? (
            <TableSkeleton label="Loading tags" rows={2} cols={3} />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Key</TableHead>
                  <TableHead>Value</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tagBindings.map(
                  (tag): React.JSX.Element => (
                    <TableRow key={tag.id}>
                      <TableCell className="font-medium">{tag.attributes.key}</TableCell>
                      <TableCell>{tag.attributes.value ?? ""}</TableCell>
                      <TableCell>
                        <div className="flex justify-end gap-1">
                          <Button
                            disabled={savingTag}
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Edit tag ${tag.attributes.key}`}
                            onClick={(): void => {
                              startEditTag(tag);
                            }}
                          >
                            <Pencil />
                          </Button>
                          <Button
                            disabled={savingTag}
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Delete tag ${tag.attributes.key}`}
                            onClick={(): void => {
                              setPendingTagDelete(tag);
                            }}
                          >
                            <Trash2 />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ),
                )}
                {tagBindings.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={3} className="py-6 text-center text-sm text-muted-foreground">
                      {/* "No direct tags" assumed the reader knew that tags can
                      also be inherited from a project. Say it instead. */}
                      No tags set on this workspace itself. Tags from its project, if any, still apply.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          )}
        </DialogContent>
      </Dialog>
      <DeleteTagDialog
        pendingTagDelete={pendingTagDelete}
        onOpenChange={handleTagDeleteOpenChange}
        onConfirm={handleConfirmTagDelete}
      />
    </>
  );
}

function SaveViewDialog({
  onClose,
  onSave,
}: Readonly<{ onClose: () => void; onSave: (name: string) => void }>): React.JSX.Element {
  const [viewName, setViewName] = useState("");
  const submit = (event: React.SyntheticEvent): void => {
    event.preventDefault();
    const name = viewName.trim();
    if (name !== "") onSave(name);
  };
  return (
    <Dialog
      open
      onOpenChange={(open: boolean): void => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Save view</DialogTitle>
          <DialogDescription>Save the current search, status, and project filters as a named view.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit}>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="saved-view-name">View name</FieldLabel>
              <Input
                id="saved-view-name"
                name="view-name"
                autoComplete="off"
                value={viewName}
                autoFocus
                onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
                  setViewName(event.currentTarget.value);
                }}
                placeholder="Production errors"
              />
            </Field>
          </FieldGroup>
          <DialogFooter className="mt-4">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={viewName.trim() === ""}>
              Save view
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteTagDialog({
  pendingTagDelete,
  onOpenChange,
  onConfirm,
}: Readonly<{
  pendingTagDelete: TagBinding | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}>): React.JSX.Element {
  return (
    <ConfirmDialog
      open={pendingTagDelete !== null}
      onOpenChange={onOpenChange}
      title="Remove tag?"
      description={
        pendingTagDelete === null ? undefined : (
          <>
            Tag <strong className="font-mono">{pendingTagDelete.attributes.key}</strong> will be removed from this
            workspace. Runs that filter on this tag will stop matching it.
          </>
        )
      }
      confirmText="Remove tag"
      confirmVariant="destructive"
      onConfirm={onConfirm}
    />
  );
}

function FirstWorkspaceSection({
  canManageWorkspaces,
  onCreate,
}: Readonly<{
  canManageWorkspaces: boolean;
  onCreate: () => void;
}>): React.JSX.Element {
  return (
    <section className="rounded-xl border bg-card">
      <EmptyState
        title={canManageWorkspaces ? "Create your first workspace" : "No workspaces yet"}
        description={
          canManageWorkspaces
            ? "Keep the state and run history for one part of your setup together. Start with a network, a server, or an app."
            : "Ask an organization owner to create a workspace or give you access to one."
        }
        {...(canManageWorkspaces ? { actionLabel: "New workspace", onAction: onCreate } : {})}
        docsHref="/app/docs/workspaces"
      />
      {canManageWorkspaces && (
        <p className="border-t px-6 py-4 text-center text-sm text-muted-foreground">
          Connect a Git repository or run plans from the Terraform or OpenTofu CLI.
        </p>
      )}
    </section>
  );
}

function hasActiveFilters(
  search: string,
  statusFilter: string,
  projectFilter: string,
  activeViewName: string,
): boolean {
  return search !== "" || statusFilter !== "" || projectFilter !== "" || activeViewName !== "";
}

export function Workspaces(): React.JSX.Element {
  const { orgName = "" } = useParams<{ orgName: string }>();
  // A route change must discard the previous organization's filters, dialogs,
  // pending requests and permissions together.
  return <WorkspaceExplorer key={orgName} orgName={orgName} />;
}

function isFirstWorkspace(
  loading: boolean,
  loadError: string,
  workspaces: readonly Workspace[],
  hasFilters: boolean,
): boolean {
  return !loading && loadError === "" && workspaces.length === 0 && !hasFilters;
}

function canExport(loading: boolean, loadError: string, count: number, progress: number | null): boolean {
  return !loading && loadError === "" && count > 0 && progress === null;
}

const emptyPage = resolveWorkspacePage({ data: [] });

function useWorkspacePage(
  query: string,
  typing: boolean,
  setTyping: (typing: boolean) => void,
): Readonly<{
  results: ReadyPage;
  loading: boolean;
  loadError: string;
  page: number;
  setPage: (page: number) => void;
  refresh: () => void;
}> {
  const [pageState, setPageState] = useState({ query, number: 1 });
  if (pageState.query !== query) setPageState({ query, number: 1 });
  const page = pageState.query === query ? pageState.number : 1;
  const url = `${query}&page[number]=${page}&include=current_run,workspace_summary&${workspaceFields}`;
  const [response, setResponse] = useState({ url: "", results: emptyPage, error: "" });
  const [revision, setRevision] = useState(0);

  useEffect((): (() => void) => {
    if (typing) {
      // Cancel the old page immediately but only scan names and tags once per burst of typing.
      const timer = window.setTimeout((): void => {
        setTyping(false);
      }, 180);
      return (): void => {
        window.clearTimeout(timer);
      };
    }
    const controller = new AbortController();
    void fetchApi<WorkspacePage>(url, { signal: controller.signal })
      .then((result): void => {
        if (controller.signal.aborted) return;
        const resolved = resolveWorkspacePage(result);
        if (page > resolved.pageCount) setPageState({ query, number: resolved.pageCount });
        else setResponse({ url, results: resolved, error: "" });
      })
      .catch((error: unknown): void => {
        if (!controller.signal.aborted)
          setResponse({
            url,
            results: emptyPage,
            error: error instanceof Error ? error.message : "Could not load workspaces",
          });
      });
    return (): void => {
      controller.abort();
    };
  }, [url, query, page, revision, typing, setTyping]);

  // Keep organization totals stable, but never present an older page as a
  // match or show the onboarding panel when clearing an empty search.
  const loading = typing || response.url !== url;
  return {
    results: response.results,
    loading,
    loadError: loading ? "" : response.error,
    page,
    setPage: (number): void => {
      setPageState({ query, number });
    },
    refresh: (): void => {
      if (response.error !== "") setResponse({ url: "", results: emptyPage, error: "" });
      setRevision((value): number => value + 1);
    },
  };
}

function WorkspaceExplorer({ orgName }: Readonly<{ orgName: string }>): React.JSX.Element {
  const navigate = useNavigate();
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectDataError, setProjectDataError] = useState(false);
  const [canManageWorkspaces, setCanManageWorkspaces] = useState(false);
  const [defaultIacBinary, setDefaultIacBinary] = useState("terraform");
  const [defaultTerraformVersion, setDefaultTerraformVersion] = useState("latest");
  const [search, setSearch] = useState("");
  const [typing, setTyping] = useState(false);
  const [statusFilter, setStatusFilter] = useSyncedSearchParam("status", "");
  const [projectFilter, setProjectFilter] = useState("");
  const [sort, setSort] = useState("name");
  const exportController = useRef<AbortController | null>(null);
  const [exportProgress, setExportProgress] = useState<number | null>(null);
  const [density, setDensity] = useState<TableDensity>((): TableDensity => {
    const prefs = getTablePreferences("workspaces");
    return prefs?.density ?? "comfortable";
  });
  const [pinsRevision, setPinsRevision] = useState(0);
  const [savedViews, setSavedViews] = useState<SavedView[]>((): SavedView[] => getSavedViews(orgName));
  const [visibleColumns, setVisibleColumns] = useState<string[]>(defaultVisibleColumns);
  const [activeViewName, setActiveViewName] = useState("");
  const [viewDialogOpen, setViewDialogOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [params, setParams] = useSearchParams();
  useEffect((): void => {
    // Consume the command palette action once, retaining any existing filters.
    // The dialog only mounts after the organization grants creation rights.
    if (params.get("new-workspace") !== "true") return;
    const next = new URLSearchParams(params);
    next.delete("new-workspace");
    setParams(next, { replace: true });
    setCreateOpen(true);
  }, [params, setParams]);
  const [tagWorkspace, setTagWorkspace] = useState<Workspace | null>(null);
  const workspaceQuery = useMemo((): string => {
    const query = new URLSearchParams({ "page[size]": String(WORKSPACE_PAGE_SIZE), sort });
    if (search.trim() !== "") query.set("search[query]", search.trim());
    if (projectFilter !== "") query.set("filter[project][id]", projectFilter);
    if (statusFilter === "locked") query.set("filter[locked]", "true");
    const statuses = statusesForFilter(statusFilter);
    if (statuses !== undefined) query.set("filter[current-run][status]", statuses.join(","));
    return `/organizations/${encodeURIComponent(orgName)}/workspaces?${query}`;
  }, [orgName, projectFilter, search, sort, statusFilter]);

  const pages = useWorkspacePage(workspaceQuery, typing, setTyping);
  const {
    loading,
    loadError,
    refresh,
    results: { workspaces, latestRuns, matchingCount, summary },
  } = pages;

  // Auxiliary metadata must not hold up the first useful workspace page.
  useEffect((): (() => void) => {
    const controller = new AbortController();

    void fetchAllApiPages<Project>(
      `/organizations/${encodeURIComponent(orgName)}/projects?page%5Bsize%5D=100`,
      controller.signal,
    )
      .then((data): void => {
        if (!controller.signal.aborted) setProjects(data);
      })
      .catch((): void => {
        if (!controller.signal.aborted) setProjectDataError(true);
      });
    void fetchNavigationData<{ data?: Organization }>(`/organizations/${encodeURIComponent(orgName)}`, {
      signal: controller.signal,
    })
      .then((response): void => {
        if (controller.signal.aborted) return;
        const attributes = response.data?.attributes;
        setCanManageWorkspaces(attributes?.permissions?.["can-manage-workspaces"] === true);
        setDefaultIacBinary(attributes?.["default-iac-binary"] === "tofu" ? "tofu" : "terraform");
        const version = attributes?.["default-terraform-version"];
        setDefaultTerraformVersion(typeof version === "string" && version !== "" ? version : "latest");
      })
      .catch((): void => {
        /* Creation remains unavailable when authorization cannot load. */
      });
    return (): void => {
      controller.abort();
    };
  }, [orgName]);

  useEffect(
    (): (() => void) => (): void => {
      exportController.current?.abort();
    },
    [orgName],
  );

  const exportWorkspaces = async (): Promise<void> => {
    exportController.current?.abort();
    const controller = new AbortController();
    exportController.current = controller;
    setExportProgress(0);
    try {
      const query = new URL(workspaceQuery, "http://terrence.local");
      query.searchParams.set("page[size]", "100");
      query.searchParams.set("fields[workspaces]", "name,locked,tag-names,project");
      const result = await fetchAllApiPages<Workspace>(`${query.pathname}${query.search}`, controller.signal, {
        onProgress: (records): void => {
          if (!controller.signal.aborted) setExportProgress(records);
        },
      });
      controller.signal.throwIfAborted();
      const blob = new Blob(
        [
          JSON.stringify(
            {
              organization: orgName,
              exportedAt: new Date().toISOString(),
              workspaces: result.map(
                (workspace): Record<string, unknown> => ({
                  id: workspace.id,
                  name: workspace.attributes.name,
                  locked: workspace.attributes.locked === true,
                  projectId: getProjectId(workspace) ?? null,
                  tags: workspace.attributes["tag-names"] ?? [],
                }),
              ),
            },
            null,
            2,
          ),
        ],
        { type: "application/json" },
      );
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${orgName.replace(/[^a-zA-Z0-9._-]/g, "_")}-workspaces.json`;
      document.body.appendChild(anchor);
      try {
        anchor.click();
      } finally {
        anchor.remove();
        URL.revokeObjectURL(url);
      }
    } catch (error: unknown) {
      if (!controller.signal.aborted)
        toast.add({
          title: "Workspace export failed",
          description: error instanceof Error ? error.message : "Could not export workspaces",
          type: "error",
        });
    } finally {
      if (exportController.current === controller) setExportProgress(null);
    }
  };

  // Persist table density and column visibility.
  // An empty column list is a valid choice (all optional columns hidden);
  // it must be persisted as-is, never replaced with the defaults.
  useEffect((): void => {
    setTablePreferences("workspaces", { density, visibleColumns });
  }, [density, visibleColumns]);

  useEffect(
    (): (() => void) =>
      subscribeWorkspaceShortcuts((): void => {
        setPinsRevision((value: number): number => value + 1);
      }),
    [],
  );

  const applySavedView = (view: SavedView): void => {
    setTyping(false);
    setSearch(view.search);
    setStatusFilter(view.statusFilter);
    setProjectFilter(view.projectFilter);
    setActiveViewName(view.name);
  };

  const handleSaveView = (name: string): void => {
    setSavedViews(saveView(orgName, { name, search, statusFilter, projectFilter }));
    setActiveViewName(name);
    setViewDialogOpen(false);
  };

  const handleDeleteView = (name: string): void => {
    const updated = deleteView(orgName, name);
    setSavedViews(updated);
    if (activeViewName === name) setActiveViewName("");
  };

  const pinnedNames = useMemo(
    (): ReadonlySet<string> =>
      new Set(
        getPinnedWorkspaces()
          .filter((entry): boolean => entry.orgName === orgName)
          .map((entry): string => entry.workspaceName),
      ),
    [orgName, pinsRevision],
  );
  const visibleWorkspaces = useMemo((): Workspace[] => {
    if (pinnedNames.size === 0) return workspaces;
    const matches = [...workspaces];
    // Pinned shortcuts float to the top of this page; all other rows retain API order.
    return matches.sort((a, b): number => {
      const aPinned = pinnedNames.has(a.attributes.name);
      const bPinned = pinnedNames.has(b.attributes.name);
      if (aPinned === bPinned) return 0;
      return aPinned ? -1 : 1;
    });
  }, [pinnedNames, workspaces]);

  const projectNames = useMemo(
    (): ReadonlyMap<string, string> =>
      new Map(projects.map(({ id, attributes }): [string, string] => [id, attributes.name])),
    [projects],
  );
  const hasFilters = hasActiveFilters(search, statusFilter, projectFilter, activeViewName);
  const firstWorkspace = isFirstWorkspace(loading, loadError, workspaces, hasFilters);
  const clearFilters = (): void => {
    setTyping(false);
    setSearch("");
    setStatusFilter("");
    setProjectFilter("");
    setActiveViewName("");
  };
  const toggleStatusFilter = (status: string): void => {
    setStatusFilter(statusFilter === status ? "" : status);
    setActiveViewName("");
  };

  const toggleColumn = (columnId: string, checked: boolean): void => {
    setVisibleColumns((current): string[] =>
      checked ? [...current, columnId] : current.filter((id: string): boolean => id !== columnId),
    );
  };

  const toggleDensity = (): void => {
    setDensity((current): TableDensity => (current === "dense" ? "comfortable" : "dense"));
  };

  const renderWorkspaceRow = (workspace: Workspace): React.JSX.Element => (
    <WorkspaceRow
      key={workspace.id}
      workspace={workspace}
      orgName={orgName}
      projectNames={projectNames}
      visibleColumns={visibleColumns}
      run={latestRuns.get(workspace.id)}
      pinned={pinnedNames.has(workspace.attributes.name)}
      onTags={setTagWorkspace}
    />
  );

  return (
    <PageShell variant="wide">
      <PageHeader
        eyebrow={orgName}
        title="Workspaces"
        action={
          !firstWorkspace ? (
            <>
              <Button
                variant="outline"
                aria-label="Export matching workspaces"
                title="Download matching workspaces as JSON"
                disabled={!canExport(loading, loadError, matchingCount, exportProgress)}
                onClick={exportWorkspaces}
              >
                <Download aria-hidden="true" />
                <span className="max-sm:sr-only">Export</span>
              </Button>
              {canManageWorkspaces && (
                <Button
                  onClick={(): void => {
                    setCreateOpen(true);
                  }}
                >
                  <Plus data-icon="inline-start" />
                  New workspace
                </Button>
              )}
            </>
          ) : undefined
        }
      />

      {exportProgress !== null && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span role="status" className="text-sm">
            Exported {exportProgress} workspaces…
          </span>
          <Button
            size="sm"
            variant="outline"
            onClick={(): void => {
              exportController.current?.abort();
              setExportProgress(null);
            }}
          >
            Cancel export
          </Button>
        </div>
      )}

      {firstWorkspace ? (
        <FirstWorkspaceSection
          canManageWorkspaces={canManageWorkspaces}
          onCreate={(): void => {
            setCreateOpen(true);
          }}
        />
      ) : (
        <div className="@container overflow-hidden rounded-xl border bg-card shadow-2xs">
          {/* Organization totals remain visible while filtering. */}
          <WorkspaceTotalsBar
            hasFilters={hasFilters}
            summary={summary}
            statusFilter={statusFilter}
            onClearFilters={clearFilters}
            onToggleStatus={toggleStatusFilter}
          />

          {summary === undefined && !loading && loadError === "" && (
            <p role="status" className="border-y border-warning/30 bg-warning/10 px-4 py-2 text-sm text-warning-text">
              Organization-wide workspace totals are unavailable. Try refreshing the list.
            </p>
          )}

          <WorkspaceFilterBar
            savedViews={savedViews}
            activeViewName={activeViewName}
            onApplySavedView={applySavedView}
            onDeleteSavedView={handleDeleteView}
            search={search}
            onSearchChange={(value: string): void => {
              setTyping(value.trim() !== "");
              setSearch(value);
              setActiveViewName("");
            }}
            statusFilter={statusFilter}
            onStatusFilterChange={(value: string): void => {
              setStatusFilter(value);
              setActiveViewName("");
            }}
            projectFilter={projectFilter}
            onProjectFilterChange={(value: string): void => {
              setProjectFilter(value);
              setActiveViewName("");
            }}
            projects={projects}
            sort={sort}
            onSortChange={setSort}
            hasFilters={hasFilters}
            onClearFilters={clearFilters}
            onOpenSaveView={(): void => {
              setViewDialogOpen(true);
            }}
            density={density}
            onToggleDensity={toggleDensity}
            visibleColumns={visibleColumns}
            onToggleColumn={toggleColumn}
          />

          {projectDataError && (
            <p role="status" className="border-y border-warning/30 bg-warning/10 px-4 py-2 text-sm text-warning-text">
              Projects could not be refreshed. Workspace results are still available.
            </p>
          )}
          <WorkspaceTable
            visibleColumns={visibleColumns}
            pages={pages}
            visibleWorkspaces={visibleWorkspaces}
            renderRow={renderWorkspaceRow}
            density={density}
            onClearFilters={clearFilters}
          />
        </div>
      )}

      {canManageWorkspaces && (
        <CreateWorkspaceModal
          orgName={orgName}
          defaultIacBinary={defaultIacBinary}
          defaultTerraformVersion={defaultTerraformVersion}
          projects={projects}
          open={createOpen}
          onOpenChange={setCreateOpen}
          onCreated={(created): void => {
            void navigate(`/app/${encodeURIComponent(orgName)}/workspaces/${encodeURIComponent(created.name)}`);
          }}
        />
      )}

      {tagWorkspace !== null && (
        <TagManagerDialog
          key={tagWorkspace.id}
          tagWorkspace={tagWorkspace}
          onClose={(): void => {
            setTagWorkspace(null);
          }}
          onUpdated={refresh}
        />
      )}

      {viewDialogOpen && (
        <SaveViewDialog
          onClose={(): void => {
            setViewDialogOpen(false);
          }}
          onSave={handleSaveView}
        />
      )}
    </PageShell>
  );
}
