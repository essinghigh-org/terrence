import { useEffect, useState } from "react";
import { ArrowRight, LockKeyhole, Search } from "lucide-react";
import { Link } from "react-router-dom";

import { EmptyState } from "@/components/EmptyState";
import { WorkspaceRepositoryLink } from "@/components/WorkspaceRepositoryLink";
import { Button } from "@/components/ui/button";
import { ErrorPanel } from "@/components/ui/error-panel";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { StatusBadge } from "@/components/ui/status-badge";
import { TableSkeleton } from "@/components/ui/table-skeleton";
import { toast } from "@/components/ui/toast";
import { fetchApi } from "@/lib/api";
import { formatDateTime, formatRelativeTime } from "@/lib/utils";

type Workspace = Readonly<{
  id: string;
  attributes: Readonly<{
    name: string;
    locked?: boolean;
    "vcs-repo"?: Readonly<{
      identifier: string;
      "github-app-installation-id"?: string | null;
    }> | null;
  }>;
  relationships?: Readonly<{
    "current-run"?: Readonly<{ data: Readonly<{ id: string }> | null }>;
    project?: Readonly<{ data: Readonly<{ id: string }> | null }>;
  }>;
}>;

type RunSummary = Readonly<{
  id: string;
  attributes: Readonly<{ "created-at"?: string; message?: string | null; status: string }>;
}>;

type WorkspacePage = Readonly<{
  data: readonly Workspace[];
  included?: readonly RunSummary[];
  meta?: Readonly<{ pagination?: Readonly<{ "total-pages"?: number }> }>;
}>;

type Assignment = Readonly<{
  projects: readonly { id: string; attributes: { name: string } }[];
  onMove: (from: string | undefined, to: string) => void;
}>;

export function ProjectPager({
  page,
  pages,
  onPage,
  disabled = false,
}: Readonly<{
  page: number;
  pages: number;
  onPage: (page: number) => void;
  disabled?: boolean;
}>): React.JSX.Element | null {
  if (pages <= 1) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3">
      <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
        Page {page} of {pages}
      </span>
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || page <= 1}
          onClick={(): void => {
            onPage(page - 1);
          }}
        >
          Previous
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || page >= pages}
          onClick={(): void => {
            onPage(page + 1);
          }}
        >
          Next
        </Button>
      </div>
    </div>
  );
}

function CurrentRun({
  workspace,
  path,
  runs,
}: Readonly<{ workspace: Workspace; path: string; runs: ReadonlyMap<string, RunSummary> }>): React.JSX.Element {
  const current = workspace.relationships?.["current-run"]?.data;
  const run = current === null || current === undefined ? undefined : runs.get(current.id);
  if (run === undefined) {
    return (
      <span className="text-sm text-muted-foreground">{current === null ? "No runs" : "Run details unavailable"}</span>
    );
  }
  const createdAt = run.attributes["created-at"];
  return (
    <Link
      className="group flex min-w-0 items-center justify-between gap-3 rounded-sm text-sm focus-visible:ring-2 focus-visible:ring-ring @max-sm/workspaces:flex-col @max-sm/workspaces:items-start @max-sm/workspaces:gap-1"
      to={`${path}/runs/${encodeURIComponent(run.id)}`}
    >
      <div className="min-w-0 max-w-full">
        <span className="sr-only">Current run for {workspace.attributes.name}</span>
        <p
          className="truncate group-hover:text-primary group-hover:underline"
          title={run.attributes.message ?? undefined}
        >
          {run.attributes.message ?? "Manual run"}
        </p>
        {createdAt !== undefined && createdAt !== "" && (
          <time dateTime={createdAt} className="text-xs text-muted-foreground" title={formatDateTime(createdAt, "")}>
            {formatRelativeTime(createdAt)}
          </time>
        )}
      </div>
      <StatusBadge status={run.attributes.status} className="shrink-0" />
    </Link>
  );
}

type BrowserProps = Readonly<{ orgName: string }> &
  (
    | Readonly<{ mode: "overview" | "workspaces"; projectId: string }>
    | Readonly<{ mode: "assign"; assignment: Assignment }>
  );

function pageCount(result: WorkspacePage): number {
  return Math.max(1, result.meta?.pagination?.["total-pages"] ?? 1);
}

function workspaceEndpoint(props: BrowserProps, page: number, search: string): string {
  const query = new URLSearchParams({ "page[size]": props.mode === "workspaces" ? "25" : "10" });
  if (props.mode !== "assign") {
    query.set("filter[project][id]", props.projectId);
    query.set("include", "current_run");
    query.set("fields[workspaces]", "name,locked,vcs-repo,current-run");
    query.set("fields[runs]", "status,message,created-at");
  } else {
    query.set("fields[workspaces]", "name,locked,project");
  }
  if (page > 1) query.set("page[number]", String(page));
  if (search !== "") query.set("search[query]", search);
  return `/organizations/${encodeURIComponent(props.orgName)}/workspaces?${query.toString()}`;
}

function WorkspaceEmpty({
  mode,
  filtered,
  orgPath,
  onClear,
}: Readonly<{
  mode: BrowserProps["mode"];
  filtered: boolean;
  orgPath: string;
  onClear: () => void;
}>): React.JSX.Element {
  return filtered ? (
    <EmptyState
      compact
      title="No matching workspaces"
      description="Try a different name or tag."
      actionLabel="Clear search"
      onAction={onClear}
    />
  ) : (
    <EmptyState
      compact
      illustration="empty"
      title={mode === "assign" ? "No workspaces to assign" : "No workspaces in this project yet"}
      description={
        mode === "assign"
          ? "Create a workspace before assigning it to a project."
          : "Choose this project when creating a workspace, or move one from the Projects page."
      }
      actionLabel="Go to workspaces"
      actionHref={`${orgPath}/workspaces`}
    />
  );
}

export function ProjectWorkspaces(props: BrowserProps): React.JSX.Element {
  const { orgName, mode } = props;
  const orgPath = `/app/${encodeURIComponent(orgName)}`;
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<WorkspacePage | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [retry, setRetry] = useState(0);
  const [moving, setMoving] = useState<string | null>(null);
  const endpoint = workspaceEndpoint(props, page, search.trim());

  useEffect((): (() => void) => {
    const controller = new AbortController();
    setError(null);
    setResult(null);
    const load = async (): Promise<void> => {
      try {
        const response = await fetchApi<WorkspacePage>(endpoint, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!Array.isArray(response.data)) throw new Error("Missing workspace list.");
        const pages = pageCount(response);
        if (page > pages) setPage(pages);
        else setResult(response);
      } catch (caught: unknown) {
        if (!controller.signal.aborted)
          setError(caught instanceof Error ? caught : new Error("Workspace request failed."));
      }
    };
    const timer = setTimeout(
      (): void => {
        void load();
      },
      search.trim() === "" ? 0 : 180,
    );
    return (): void => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [endpoint, page, retry, search]);

  const move = async (workspace: Workspace, projectId: string): Promise<void> => {
    if (props.mode !== "assign" || moving !== null) return;
    const previous = workspace.relationships?.project?.data?.id;
    if (projectId === previous || projectId === "") return;
    setMoving(workspace.id);
    try {
      const project = { data: { id: projectId, type: "projects" } };
      await fetchApi(`/workspaces/${encodeURIComponent(workspace.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ data: { id: workspace.id, type: "workspaces", relationships: { project } } }),
      });
      setResult((current): WorkspacePage | null =>
        current === null
          ? null
          : {
              ...current,
              data: current.data.map(
                (item): Workspace =>
                  item.id === workspace.id ? { ...item, relationships: { ...item.relationships, project } } : item,
              ),
            },
      );
      props.assignment.onMove(previous, projectId);
      toast.add({ title: `${workspace.attributes.name} reassigned`, type: "success" });
    } catch (caught: unknown) {
      toast.add({
        title: "Could not assign workspace",
        description: caught instanceof Error ? caught.message : "Try again.",
        type: "error",
      });
    } finally {
      setMoving(null);
    }
  };

  const runs = new Map(result?.included?.map((run): [string, RunSummary] => [run.id, run]));
  const isOverview = mode === "overview";
  const hasRows = result !== null && result.data.length > 0;
  return (
    <div className="@container/workspaces min-w-0">
      {!isOverview && (
        <div className={mode === "assign" ? "pb-3" : "px-5 pb-4"}>
          <div className="relative max-w-md">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              aria-label="Find a workspace by name or tag"
              placeholder="Find by name or tag"
              className="pl-9"
              disabled={moving !== null}
              value={search}
              onInput={(event): void => {
                setPage(1);
                setSearch(event.currentTarget.value);
              }}
            />
          </div>
        </div>
      )}
      {error !== null ? (
        <ErrorPanel
          title="Could not load workspaces"
          error={error}
          onRetry={(): void => {
            setRetry(retry + 1);
          }}
        />
      ) : result === null ? (
        <TableSkeleton label="Loading workspaces" rows={3} cols={2} />
      ) : result.data.length === 0 ? (
        <WorkspaceEmpty
          mode={mode}
          filtered={search.trim() !== ""}
          orgPath={orgPath}
          onClear={(): void => {
            setSearch("");
          }}
        />
      ) : (
        <ul className="divide-y border-t" aria-label="Workspaces">
          {result.data.map((workspace): React.JSX.Element => {
            const path = `${orgPath}/workspaces/${encodeURIComponent(workspace.attributes.name)}`;
            const selected = workspace.relationships?.project?.data?.id;
            return (
              <li
                key={workspace.id}
                className={`grid items-center gap-2 py-3 text-sm @md/workspaces:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] @md/workspaces:gap-6 ${mode === "assign" ? "" : "px-5 hover:bg-muted/30"}`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Link
                      className="font-semibold text-foreground [overflow-wrap:anywhere] hover:text-primary hover:underline"
                      to={path}
                    >
                      {workspace.attributes.name}
                    </Link>
                    {workspace.attributes.locked === true && (
                      <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                        <LockKeyhole className="size-3" />
                        Locked
                      </span>
                    )}
                  </div>
                  {mode !== "assign" && workspace.attributes["vcs-repo"] != null && (
                    <div className="truncate text-xs text-muted-foreground">
                      <WorkspaceRepositoryLink repo={workspace.attributes["vcs-repo"]} />
                    </div>
                  )}
                </div>
                {props.mode === "assign" ? (
                  <Select
                    aria-label={`Project for ${workspace.attributes.name}`}
                    value={selected ?? ""}
                    disabled={moving !== null}
                    onValueChange={(id): void => {
                      void move(workspace, id);
                    }}
                  >
                    {selected === undefined && (
                      <option disabled value="">
                        Choose project
                      </option>
                    )}
                    {selected !== undefined &&
                      !props.assignment.projects.some((project): boolean => project.id === selected) && (
                        <option disabled value={selected}>
                          Current project unavailable
                        </option>
                      )}
                    {props.assignment.projects.map(
                      (project): React.JSX.Element => (
                        <option key={project.id} value={project.id}>
                          {project.attributes.name}
                        </option>
                      ),
                    )}
                  </Select>
                ) : (
                  <CurrentRun workspace={workspace} path={path} runs={runs} />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {result !== null && !isOverview && (
        <ProjectPager page={page} pages={pageCount(result)} onPage={setPage} disabled={moving !== null} />
      )}
      {props.mode === "overview" && hasRows && (
        <Link
          to={`${orgPath}/projects/${encodeURIComponent(props.projectId)}/workspaces`}
          className="flex items-center justify-center gap-2 border-t px-5 py-3 text-sm font-medium text-primary hover:bg-accent hover:underline"
        >
          View all workspaces <ArrowRight aria-hidden="true" className="size-4" />
        </Link>
      )}
    </div>
  );
}
