import { memo, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  ChevronDown,
  Copy,
  GitBranch,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react";
import { UserAvatar } from "../components/ui/avatar";
import { DegradedBanner } from "../components/DegradedBanner";
import { EmptyState } from "../components/EmptyState";
import { Button } from "../components/ui/button";
import { ConfirmDialog } from "../components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { Disclosure } from "../components/ui/disclosure";
import { Input } from "../components/ui/input";
import { ErrorPanel } from "../components/ui/error-panel";
import { StatusBadge } from "../components/ui/status-badge";
import { RelativeTime } from "../components/ui/time";
import { toast } from "../components/ui/toast";
import { fetchApi } from "../lib/api";
import { runHistoryPageUrl } from "../lib/run-history";
import { useTerrenceEvent } from "../lib/event-provider";
import { isNumber, isString } from "../lib/type-guards";
import { safeHttpUrl } from "../lib/safe-url";
import { formatRunSource, isVcsRunSource } from "../lib/run-labels";
import { isSettledPlanOnly, type RunResource } from "../lib/run-view-state";
import { cn } from "../lib/utils";
import type { JsonObject } from "../lib/json";

type RunItem = RunResource & {
  attributes: {
    "target-addrs"?: readonly string[] | null;
    "replace-addrs"?: readonly string[] | null;
  };
};

type IncludedUser = {
  id: string;
  type: string;
  attributes: { username: string; "avatar-url"?: string };
};

type RunSortColumn = "created-at" | "status";
type RunSort = "" | RunSortColumn | `-${RunSortColumn}`;

type RunPage = {
  items: RunItem[];
  users: Map<string, IncludedUser>;
  next: number | null;
  total: number;
};

async function readPage(url: string, signal: AbortSignal): Promise<RunPage> {
  // SAFETY: the workspace runs endpoint returns a JSON:API collection.
  const response = (await fetchApi(url, { signal })) as {
    data?: RunItem[];
    included?: IncludedUser[];
    meta?: { pagination?: JsonObject };
  };
  if (!Array.isArray(response.data)) throw new Error("Missing run history in the server response.");
  const items = response.data;
  const users = new Map<string, IncludedUser>();
  for (const user of response.included ?? []) {
    if (user.type === "users") users.set(user.id, user);
  }
  const total = response.meta?.pagination?.["total-count"];
  const next = response.meta?.pagination?.["next-page"];
  return {
    items,
    users,
    total: isNumber(total) ? total : items.length,
    next: isNumber(next) && Number.isSafeInteger(next) && next > 0 ? next : null,
  };
}

function appendPage(previous: RunPage, page: RunPage): RunPage {
  // New arrivals can shift the offset between requests. A run should never
  // appear twice, even when the boundary moved during a page fetch.
  const items = new Map(previous.items.map((run) => [run.id, run]));
  for (const run of page.items) items.set(run.id, run);
  return { ...page, items: [...items.values()], users: new Map([...previous.users, ...page.users]) };
}

type HistoryAction = "more" | "refresh" | "event";
type HistoryState = {
  page: RunPage | null;
  expanded: boolean;
  busy: boolean;
  error: { cause: unknown; more: boolean } | null;
};
const INITIAL_HISTORY: HistoryState = { page: null, expanded: false, busy: true, error: null };

function useRunHistory(workspaceId: string, sort: RunSort, search: string) {
  const [history, setHistory] = useState(INITIAL_HISTORY);
  const dispatch = useRef<(action: HistoryAction) => void>(() => undefined);

  useEffect(() => {
    // A single owner serializes the timer, SSE, and paging. Changing the
    // query cancels every pending request, including user-triggered appends.
    const controller = new AbortController();
    let current = INITIAL_HISTORY;
    let inFlight = false;
    let timer: number | undefined;
    let due = 0;
    const publish = (next: HistoryState): void => {
      current = next;
      setHistory(next);
    };
    // The 30s fallback sleeps in a hidden tab. On return, only refresh if
    // the deadline passed or a workspace event advanced it while hidden.
    const schedule = (): void => {
      window.clearTimeout(timer);
      if (controller.signal.aborted || inFlight || document.hidden || current.expanded) return;
      timer = window.setTimeout(
        () => {
          void load(false);
        },
        Math.max(0, due - Date.now()),
      );
    };
    const load = async (more: boolean): Promise<void> => {
      if (inFlight || controller.signal.aborted) return;
      const previous = current.page;
      const number = more ? (previous?.next ?? null) : null;
      if (more && number === null) return;
      window.clearTimeout(timer);
      due = 0;
      inFlight = true;
      publish({ ...current, busy: true });
      try {
        const page = await readPage(runHistoryPageUrl(workspaceId, number, sort, search), controller.signal);
        if (controller.signal.aborted) return;
        publish({
          page: more && previous !== null ? appendPage(previous, page) : page,
          expanded: more,
          busy: false,
          error: null,
        });
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        publish({ ...current, busy: false, error: { cause: error, more } });
      } finally {
        inFlight = false;
        if (due === 0) due = Date.now() + 30_000;
        schedule();
      }
    };

    dispatch.current = (action): void => {
      if (action === "event") {
        // Bound coalescing even when events keep arriving.
        const next = Date.now() + 500;
        due = due === 0 ? next : Math.min(due, next);
        schedule();
      } else if (action === "refresh" && inFlight) {
        due = Date.now();
      } else void load(action === "more");
    };
    document.addEventListener("visibilitychange", schedule);
    void load(false);
    return (): void => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [workspaceId, sort, search]);

  useTerrenceEvent(
    "run.status",
    (data) => data["workspace-id"] === workspaceId,
    () => {
      dispatch.current("event");
    },
  );
  return {
    ...history,
    loadMore: () => {
      dispatch.current("more");
    },
    reload: () => {
      dispatch.current("refresh");
    },
  };
}

function shortRunId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 10)}…${id.slice(-4)}` : id;
}

function RunRevision({ run }: Readonly<{ run: RunItem }>): React.JSX.Element | null {
  const { branch, source, "trigger-reason": reason, "commit-sha": sha, "commit-url": url } = run.attributes;
  if (!isVcsRunSource(source, reason)) return null;
  const href = isString(url) ? safeHttpUrl(url) : null;
  return (
    <>
      {isString(branch) && branch !== "" && (
        <span className="inline-flex min-w-0 items-center gap-1" title={branch}>
          <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="sr-only">Branch </span>
          <span className="truncate">{branch}</span>
        </span>
      )}
      {isString(sha) &&
        sha !== "" &&
        (href !== null ? (
          <a
            href={href}
            target="_blank"
            rel="noreferrer"
            title={sha}
            className="inline-flex items-center gap-0.5 rounded font-mono text-2xs text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            {sha.slice(0, 7)}
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </a>
        ) : (
          <span className="font-mono text-2xs" title={sha}>
            {sha.slice(0, 7)}
          </span>
        ))}
    </>
  );
}

// The heading and articles share tracks. Narrow workspaces pair the status
// with the timestamp above the title, without requiring horizontal scroll.
const rowLayout =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 px-4 @3xl/history:gap-x-4 @3xl/history:grid-cols-[12rem_minmax(0,1fr)_8rem_7rem_auto]";

function RunAuthor({ run, user }: Readonly<{ run: RunItem; user: IncludedUser | undefined }>): React.JSX.Element {
  const { attributes } = run;
  const username = user?.attributes.username ?? attributes["triggered-by"] ?? "System";
  const avatarUrl = user?.attributes["avatar-url"] ?? attributes["triggered-by-avatar-url"];
  const source = formatRunSource(attributes.source, attributes["trigger-reason"]);
  return (
    <div className="col-span-full flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground @xl/history:col-span-1 @xl/history:col-start-2 @xl/history:row-start-2 @3xl/history:col-start-3 @3xl/history:row-start-1">
      <UserAvatar
        name={username}
        src={avatarUrl}
        vcs={avatarUrl === attributes["triggered-by-avatar-url"]}
        compact
        className="size-4 text-2xs @3xl/history:size-6 @3xl/history:text-xs"
      />
      <div className="flex min-w-0 items-baseline gap-1 @3xl/history:block">
        <span className="block truncate font-medium text-foreground @3xl/history:text-sm" title={username}>
          {username}
        </span>
        <span className="block truncate" title={source}>
          via {source}
        </span>
      </div>
    </div>
  );
}

const RunRow = memo(function RunRow({
  run,
  path,
  user,
  onClone,
}: Readonly<{
  run: RunItem;
  path: string;
  user: IncludedUser | undefined;
  onClone: ((run: RunItem) => void) | undefined;
}>): React.JSX.Element {
  const { attributes } = run;
  const name = attributes.message?.trim() ?? "";
  const message = name !== "" ? name : `Run ${shortRunId(run.id)}`;
  const operation = attributes["is-destroy"] === true ? "destroy" : attributes.operation;
  return (
    <article
      className={cn(
        rowLayout,
        "py-3 transition-colors hover:bg-muted/40 @xl/history:@max-3xl/history:grid-cols-[11rem_minmax(0,1fr)_auto]",
      )}
    >
      <div className="col-span-full flex items-center justify-between gap-2 @xl/history:contents">
        <span aria-live="polite" aria-atomic="true" className="min-w-0">
          <span className="sr-only">
            Run {shortRunId(run.id)} ({message}):{" "}
          </span>
          <StatusBadge status={isSettledPlanOnly(attributes) ? "planned_and_finished" : attributes.status} />
        </span>
        <RelativeTime
          value={attributes["created-at"]}
          className="shrink-0 text-right text-xs tabular-nums text-muted-foreground @xl/history:col-start-1 @xl/history:row-start-2 @xl/history:text-left @3xl/history:col-start-4 @3xl/history:row-start-1 @3xl/history:text-right"
        />
      </div>
      <div className="col-start-1 row-start-2 min-w-0 @xl/history:col-start-2 @xl/history:row-start-1">
        <Link
          to={`${path}/${encodeURIComponent(run.id)}`}
          title={message}
          className="line-clamp-2 w-fit max-w-full wrap-anywhere rounded text-sm font-semibold text-foreground hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {message}
        </Link>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span className="font-mono text-2xs" title={run.id}>
            {shortRunId(run.id)}
          </span>
          {operation !== undefined && operation !== "plan_and_apply" && (
            <span className={cn("first-letter:uppercase", operation === "destroy" && "font-medium text-destructive")}>
              {operation.replace(/_/g, " ")}
            </span>
          )}
          <RunRevision run={run} />
        </div>
      </div>
      <RunAuthor run={run} user={user} />
      {onClone !== undefined && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="col-start-2 row-start-2 justify-self-end text-muted-foreground @xl/history:col-start-3 @xl/history:row-start-1 @3xl/history:col-start-5"
          onClick={() => {
            onClone(run);
          }}
          aria-label={`Clone run ${shortRunId(run.id)}`}
          title="Clone this run's settings"
        >
          <Copy className="size-4" aria-hidden="true" />
        </Button>
      )}
    </article>
  );
});

function RunSortButton({
  column,
  sort,
  onSort,
}: Readonly<{
  column: RunSortColumn;
  sort: RunSort;
  onSort: (sort: RunSort) => void;
}>): React.JSX.Element {
  const ascending = sort === column;
  const descending = sort === `-${column}`;
  const direction = ascending ? "ascending" : descending ? "descending" : "not sorted";
  const Icon = ascending ? ArrowUp : descending ? ArrowDown : ArrowUpDown;
  return (
    <button
      type="button"
      onClick={() => {
        onSort(descending ? column : ascending ? "" : `-${column}`);
      }}
      aria-label={`Sort runs by ${column === "status" ? "status" : "created date"}, currently ${direction}`}
      className={cn(
        "inline-flex min-h-9 w-fit items-center gap-1.5 rounded-md px-2 font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        (ascending || descending) && "text-primary",
        column === "created-at" ? "@3xl/history:-mr-2 @3xl/history:justify-self-end" : "@3xl/history:-ml-2",
      )}
    >
      {column === "status" ? "Status" : "Created"}
      <Icon className="size-3.5" aria-hidden="true" />
    </button>
  );
}

function RunSearch({ onSearch }: Readonly<{ onSearch: (filter: string) => void }>): React.JSX.Element {
  // Keep keystrokes local. Only a settled query should re-render the list.
  const timer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
    },
    [],
  );
  return (
    <div className="relative min-w-0 flex-1 @xl/history:max-w-sm">
      <label htmlFor="run-filter" className="sr-only">
        Filter runs
      </label>
      <Search
        className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
        aria-hidden="true"
      />
      <Input
        id="run-filter"
        name="run-filter"
        autoComplete="off"
        type="search"
        onInput={(event) => {
          const query = event.currentTarget.value.trim();
          window.clearTimeout(timer.current);
          if (query === "") {
            onSearch("");
            return;
          }
          timer.current = window.setTimeout(() => {
            onSearch(query);
          }, 300);
        }}
        placeholder="Search run history"
        className="pl-9"
        aria-describedby="run-filter-help"
      />
      <span id="run-filter-help" className="sr-only">
        Search all runs by ID, message, status, source or creator.
      </span>
    </div>
  );
}

const runTypes = [
  { value: "standard", label: "Plan and apply", description: "Prepare changes for apply." },
  { value: "plan", label: "Plan only", description: "Preview changes without applying." },
  { value: "refresh", label: "Refresh state", description: "Sync state with existing resources." },
  { value: "empty", label: "Allow empty apply", description: "Apply even if nothing changes." },
] as const;
type RunType = (typeof runTypes)[number]["value"];

function initialRunType(source: RunItem | null): RunType {
  const attributes = source?.attributes;
  if (attributes?.["plan-only"] === true) return "plan";
  if (attributes?.["refresh-only"] === true) return "refresh";
  if (attributes?.["allow-empty-apply"] === true) return "empty";
  return "standard";
}

// Only split separators outside a quoted for_each key. A clone must preserve
// e.g. resource.example["lab,blue"] as one CLI argument.
function parseAddressList(value: string): string[] | null {
  let quoted = false;
  let start = 0;
  const parts = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    if (quoted && value[i] === "\\") {
      i++;
      continue;
    }
    if (value[i] === '"') quoted = !quoted;
    if (!quoted && /[\s,]/.test(value.charAt(i))) {
      if (start !== i) parts.add(value.slice(start, i));
      start = i + 1;
    }
  }
  if (start < value.length) parts.add(value.slice(start));
  return parts.size > 0 ? [...parts] : null;
}

function cloneAddresses(addresses: readonly string[] | null | undefined): string {
  return addresses?.join(", ") ?? "";
}

function AddressFields({
  targets,
  replace,
  setTargets,
  setReplace,
}: Readonly<{
  targets: string;
  replace: string;
  setTargets: (value: string) => void;
  setReplace: (value: string) => void;
}>): React.JSX.Element {
  const [expanded, setExpanded] = useState(targets !== "" || replace !== "");
  return (
    <Disclosure
      label="Target and replace resources"
      open={expanded}
      onToggle={setExpanded}
      bodyClassName="grid gap-4 p-4"
      meta={
        !expanded && (targets.trim() !== "" || replace.trim() !== "") ? (
          <span className="text-xs text-primary">Configured</span>
        ) : undefined
      }
    >
      <div className="grid min-w-0 gap-1.5">
        <label htmlFor="run-targets" className="text-sm font-medium">
          Target addresses
        </label>
        <Input
          id="run-targets"
          name="run-targets"
          autoComplete="off"
          spellCheck={false}
          aria-describedby="run-targets-help"
          placeholder="aws_instance.web, aws_instance.db"
          value={targets}
          onChange={(event) => {
            setTargets(event.target.value);
          }}
        />
        <p id="run-targets-help" className="text-xs text-muted-foreground">
          Limit this run to these addresses and their dependencies. Separate addresses with commas.
        </p>
      </div>
      <div className="grid min-w-0 gap-1.5">
        <label htmlFor="run-replace" className="text-sm font-medium">
          Replace addresses
        </label>
        <Input
          id="run-replace"
          name="run-replace"
          autoComplete="off"
          spellCheck={false}
          aria-describedby="run-replace-help"
          placeholder="aws_instance.web"
          value={replace}
          onChange={(event) => {
            setReplace(event.target.value);
          }}
        />
        <p id="run-replace-help" className="text-xs text-muted-foreground">
          Force replacement of these resources. Separate addresses with commas.
        </p>
      </div>
    </Disclosure>
  );
}

function RunForm({
  source,
  workspaceId,
  workspace,
  onClose,
  onCreated,
}: Readonly<{
  source: RunItem | null;
  workspaceId: string;
  workspace: string;
  onClose: () => void;
  onCreated: (id: string | null) => void;
}>): React.JSX.Element {
  const messageInput = useRef<HTMLInputElement>(null);
  const [type, setType] = useState<RunType>(() => initialRunType(source));
  const [destroy, setDestroy] = useState(source?.attributes["is-destroy"] === true);
  const [confirming, setConfirming] = useState(false);
  const [targets, setTargets] = useState(cloneAddresses(source?.attributes["target-addrs"]));
  const [replace, setReplace] = useState(cloneAddresses(source?.attributes["replace-addrs"]));
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");

  async function startRun(): Promise<void> {
    if (creating) return;
    setCreating(true);
    setError("");
    const message = messageInput.current?.value.trim() ?? "";
    try {
      // SAFETY: the create-run endpoint returns a JSON:API resource.
      const response = (await fetchApi("/api/v2/runs", {
        method: "POST",
        body: JSON.stringify({
          data: {
            type: "runs",
            attributes: {
              message: message === "" ? undefined : message,
              "plan-only": type === "plan",
              "refresh-only": type === "refresh",
              "allow-empty-apply": type === "empty",
              "auto-apply": destroy || type === "plan" ? false : undefined,
              "is-destroy": destroy,
              "target-addrs": parseAddressList(targets),
              "replace-addrs": parseAddressList(replace),
            },
            relationships: { workspace: { data: { type: "workspaces", id: workspaceId } } },
          },
        }),
      })) as { data?: { id?: unknown } };
      toast.add({ title: "Run started", type: "success" });
      onCreated(isString(response.data?.id) && response.data.id !== "" ? response.data.id : null);
    } catch (error: unknown) {
      setError(error instanceof Error ? error.message : "Failed to start run");
    } finally {
      setCreating(false);
    }
  }

  return (
    <>
      <Dialog
        open
        onOpenChange={(visible) => {
          if (!visible && !creating) onClose();
        }}
      >
        <DialogContent className="grid-cols-[minmax(0,1fr)] p-4 sm:max-w-xl sm:p-6" hideClose={creating}>
          <DialogHeader className="min-w-0 text-left">
            <DialogTitle>Start new run</DialogTitle>
            <DialogDescription>
              <span className="sr-only">Configure and start a new run for this workspace.</span>
              <span className="block wrap-anywhere">{workspace}</span>
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid min-w-0 gap-3 sm:gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (destroy) setConfirming(true);
              else void startRun();
            }}
          >
            <div className="grid min-w-0 gap-1.5">
              <label htmlFor="run-message" className="text-sm font-medium">
                Run name
              </label>
              <Input
                id="run-message"
                name="run-message"
                autoComplete="off"
                placeholder="Describe this run (optional)"
                ref={messageInput}
                defaultValue={source?.attributes.message ?? ""}
              />
            </div>
            <fieldset className="grid min-w-0 gap-2 sm:grid-cols-2">
              <legend className="mb-2 text-sm font-medium">Run type</legend>
              {runTypes.map((option) => (
                <label
                  key={option.value}
                  className={cn(
                    "flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 transition-colors sm:p-3",
                    option.value === type ? "border-primary bg-primary/5" : "hover:border-input hover:bg-muted/50",
                  )}
                >
                  <input
                    type="radio"
                    name="run-type"
                    value={option.value}
                    checked={option.value === type}
                    onChange={() => {
                      setType(option.value);
                    }}
                    aria-label={option.label}
                    aria-describedby={`run-type-${option.value}`}
                    className="mt-0.5 size-4 shrink-0 accent-primary"
                  />
                  <span>
                    <span className="block text-sm font-medium">{option.label}</span>
                    <span
                      id={`run-type-${option.value}`}
                      className="mt-0.5 block text-xs leading-relaxed text-muted-foreground"
                    >
                      {option.description}
                    </span>
                  </span>
                </label>
              ))}
            </fieldset>
            <AddressFields targets={targets} replace={replace} setTargets={setTargets} setReplace={setReplace} />
            <label
              className={cn(
                "flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 transition-colors sm:p-3",
                destroy ? "border-destructive/50 bg-destructive/5" : "hover:border-input",
              )}
            >
              <input
                type="checkbox"
                name="run-destroy"
                checked={destroy}
                onChange={(event) => {
                  setDestroy(event.target.checked);
                }}
                aria-label="Destroy infrastructure"
                aria-describedby="run-destroy-help"
                className="mt-0.5 size-4 shrink-0 accent-destructive"
              />
              <span>
                <span className="block text-sm font-medium text-destructive">Destroy infrastructure</span>
                <span id="run-destroy-help" className="mt-0.5 block text-xs text-muted-foreground">
                  {type === "plan"
                    ? "Preview destruction without applying changes."
                    : "Plan resource removal. Applying it requires separate confirmation."}
                </span>
              </span>
            </label>
            {error !== "" && (
              <p role="alert" className="wrap-anywhere text-sm text-destructive">
                {error}
              </p>
            )}
            <DialogFooter className="flex-row flex-wrap justify-end pt-1">
              <Button type="button" variant="outline" disabled={creating} onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" variant={destroy ? "destructive" : "default"} disabled={creating}>
                {creating ? "Starting…" : "Start run"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Destroy infrastructure?"
        description={
          <>
            This run plans resource removal in <strong className="wrap-anywhere">{workspace}</strong>.
            {targets.trim() !== "" && " Review the target addresses before proceeding."}
            {type === "plan"
              ? " This is a preview only. You cannot apply it."
              : " Applying the plan requires separate confirmation. Destroyed resources may be unrecoverable."}
          </>
        }
        confirmText="Start destroy run"
        confirmVariant="destructive"
        loading={creating}
        onConfirm={() => {
          setConfirming(false);
          void startRun();
        }}
      />
    </>
  );
}

type HistoryProps = Readonly<{
  history: ReturnType<typeof useRunHistory>;
  path: string;
  search: string;
  sort: RunSort;
  setSort: (sort: RunSort) => void;
  onClone: ((run: RunItem) => void) | undefined;
}>;

function RunHistory({ history, path, search, sort, setSort, onClone }: HistoryProps): React.JSX.Element {
  const { page, busy, expanded, reload, loadMore } = history;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-3">
        <h2 className="text-base font-semibold">Run history</h2>
        {page !== null && (
          <p className="min-w-0 wrap-anywhere text-xs tabular-nums text-muted-foreground">
            Showing {page.items.length} of {page.total} {page.total === 1 ? "run" : "runs"}
            {search !== "" && ` matching "${search}"`}
          </p>
        )}
      </div>
      {expanded && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2 text-xs text-muted-foreground">
          Updates paused while browsing older runs.
          <Button size="sm" variant="outline" disabled={busy} onClick={reload}>
            <RefreshCw aria-hidden="true" />
            Show latest runs
          </Button>
        </div>
      )}
      <div
        className={cn(
          rowLayout,
          "flex flex-wrap justify-start gap-x-1 border-y bg-muted/40 text-xs font-medium text-muted-foreground @3xl/history:grid @3xl/history:gap-x-4",
        )}
      >
        <span className="@3xl/history:hidden">Sort by</span>
        <RunSortButton column="status" sort={sort} onSort={setSort} />
        <span className="hidden @3xl/history:block">Run</span>
        <span className="hidden @3xl/history:block">Started by</span>
        <RunSortButton column="created-at" sort={sort} onSort={setSort} />
        {onClone !== undefined && <span className="hidden w-8 @3xl/history:block" />}
      </div>
      {page === null && busy && (
        <div role="status" className="p-6 text-center text-sm text-muted-foreground">
          Loading runs…
        </div>
      )}
      {page?.items.length === 0 && search !== "" && (
        <EmptyState
          compact
          title="No matching runs"
          description="Try a different ID, message, status, source or creator."
          headingLevel="h3"
        />
      )}
      <div className="divide-y" aria-busy={busy}>
        {page?.items.map((run) => (
          <RunRow
            key={run.id}
            run={run}
            path={path}
            user={page.users.get(run.relationships?.["created-by"]?.data?.id ?? "")}
            onClone={onClone}
          />
        ))}
      </div>
      {page?.next != null && (
        <div className="flex justify-center border-t p-3">
          <Button variant="outline" disabled={busy} onClick={loadMore}>
            <ChevronDown aria-hidden="true" />
            {busy ? "Loading…" : `Load more (${page.items.length} of ${page.total} shown)`}
          </Button>
        </div>
      )}
    </>
  );
}

function HistoryError({ history }: Readonly<{ history: ReturnType<typeof useRunHistory> }>): React.JSX.Element | null {
  const { page, error, reload, loadMore } = history;
  if (error === null) return null;
  if (page === null)
    return <ErrorPanel title="Could not load runs" error={error.cause} onRetry={reload} retryLabel="Try again" />;
  return (
    <DegradedBanner
      title={error.more ? "Could not load older runs." : "Run history may be out of date."}
      actionLabel="Try again"
      onAction={error.more ? loadMore : reload}
    />
  );
}

function isFirstRun({ page, error }: HistoryState, search: string): boolean {
  return page?.items.length === 0 && search === "" && error === null;
}

function FirstRun({ onStart }: Readonly<{ onStart: (() => void) | undefined }>): React.JSX.Element {
  return (
    <EmptyState
      title={onStart !== undefined ? "Choose “Plan only” to preview changes" : "No runs yet"}
      description={
        onStart !== undefined
          ? "There is no run history for this workspace."
          : "There is no run history for this workspace, and you do not have permission to start one."
      }
      {...(onStart !== undefined ? { actionLabel: "Start new run", onAction: onStart } : {})}
      docsHref="/app/docs/runs"
    />
  );
}

export function RunList({
  workspaceId,
  orgName: propOrgName,
  workspaceName: propWorkspaceName,
  canStartRun = true,
}: Readonly<{
  workspaceId: string;
  orgName?: string;
  workspaceName?: string;
  canStartRun?: boolean;
}>): React.JSX.Element {
  const params = useParams<{ orgName: string; workspaceName: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const orgName = propOrgName ?? params.orgName ?? "";
  const workspaceName = propWorkspaceName ?? params.workspaceName ?? "";
  const path = `/app/${encodeURIComponent(orgName)}/workspaces/${encodeURIComponent(workspaceName)}/runs`;
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<RunSort>("");
  const history = useRunHistory(workspaceId, sort, search);
  // Undefined closes the dialog. Null starts from defaults, a resource clones its settings.
  const [draft, setDraft] = useState<RunItem | null | undefined>();
  const open = draft !== undefined || searchParams.get("new-run") === "true";

  const close = (): void => {
    setDraft(undefined);
    if (searchParams.has("new-run")) {
      const next = new URLSearchParams(searchParams);
      next.delete("new-run");
      setSearchParams(next, { replace: true });
    }
  };
  const onCreated = (id: string | null): void => {
    close();
    history.reload();
    if (id !== null) void navigate(`${path}/${encodeURIComponent(id)}`);
  };

  const empty = isFirstRun(history, search);
  const newRun = (): void => {
    setDraft(null);
  };
  return (
    <div className="@container/history space-y-4">
      {!empty && (
        <div className="flex flex-col gap-3 @xl/history:flex-row @xl/history:items-center @xl/history:justify-between">
          <RunSearch onSearch={setSearch} />
          {canStartRun && (
            <Button onClick={newRun}>
              <Plus aria-hidden="true" />
              Start new run
            </Button>
          )}
        </div>
      )}
      <HistoryError history={history} />
      <section aria-label="Run history" className="overflow-hidden rounded-xl border bg-card">
        {empty ? (
          <FirstRun onStart={canStartRun ? newRun : undefined} />
        ) : (
          <RunHistory
            history={history}
            path={path}
            search={search}
            sort={sort}
            setSort={setSort}
            onClone={canStartRun ? setDraft : undefined}
          />
        )}
      </section>
      {canStartRun && open && (
        <RunForm
          source={draft ?? null}
          workspaceId={workspaceId}
          workspace={`${orgName} / ${workspaceName}`}
          onClose={close}
          onCreated={onCreated}
        />
      )}
    </div>
  );
}
