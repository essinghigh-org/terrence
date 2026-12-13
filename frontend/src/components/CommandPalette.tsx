import { Fragment, useEffect, useId, useMemo, useRef, useState, type JSX } from "react";
import { useNavigate } from "react-router-dom";
import {
  Box,
  BookOpen,
  Building2,
  Clipboard,
  CornerDownLeft,
  FolderGit2,
  History,
  LayoutDashboard,
  Lock,
  Package,
  PlayCircle,
  Plus,
  Search,
  Settings,
  UserRound,
  Variable,
  X,
  type LucideIcon,
} from "lucide-react";

import { Dialog, DialogClose, DialogContent, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { toast } from "./ui/toast";
import { fetchApi } from "../lib/api";
import { useDocsIndex, type DocSummary } from "../lib/docs-index";
import { copyTextToClipboard } from "../lib/utils";
import { isRecord, isString } from "../lib/type-guards";
import { getRecentWorkspaces, subscribeWorkspaceShortcuts, type WorkspaceVisit } from "../lib/workspace-shortcuts";

type PaletteProps = Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationNames?: readonly string[] | undefined;
  currentOrgName?: string | undefined;
  currentWorkspaceName?: string | undefined;
  workspace?:
    | Readonly<{
        id: string;
        attributes: Readonly<{ locked?: boolean; permissions?: Readonly<Record<string, boolean>> }>;
      }>
    | undefined;
  canManageWorkspaces: boolean;
  canReadProjects?: boolean;
}>;

type Command = Readonly<{
  category: "Navigation" | "Organizations" | "Workspaces" | "Actions" | "Recent" | "Documentation";
  icon: LucideIcon;
  title: string;
  subtitle?: string;
  destination: string;
  keywords?: string;
}>;

type Results = Readonly<{ names: readonly string[]; failed: boolean }>;
const PREVIEW_LIMIT = 14;
const EMPTY: Results = { names: [], failed: false };

function hasName(name: string | undefined): name is string {
  return name !== undefined && name !== "";
}

// Different groups can link to the same URL (e.g. Workspaces and the
// current organization). Selection identity must still distinguish them.
function commandKey(command: Command): string {
  return `${command.category}:${command.destination}`;
}

function resourcePage(value: unknown): Results & { complete: boolean } {
  if (!isRecord(value) || !Array.isArray(value["data"])) return { names: [], failed: true, complete: false };
  const names = value["data"].flatMap((resource): string[] => {
    if (!isRecord(resource) || !isRecord(resource["attributes"])) return [];
    const name = resource["attributes"]["name"];
    return isString(name) && name !== "" ? [name] : [];
  });
  const meta = value["meta"];
  const page = isRecord(meta) ? meta["pagination"] : undefined;
  // Most homelabs fit into one preview. Only trust an explicit total,
  // never a short page by itself, as proof that local filtering is enough.
  const complete = isRecord(page) && page["total-count"] === names.length;
  return { names, failed: false, complete };
}

/** Keep the unfiltered preview separate. Late previews cannot overwrite a typed search. */
function useNames(endpoint: string | undefined, query: string): Results & { loading: boolean } {
  const [preview, setPreview] = useState<ReturnType<typeof resourcePage>>();
  const [result, setResult] = useState<Results & { query: string }>();
  const term = query.length >= 2 && preview?.complete !== true ? query : "";

  useEffect((): (() => void) | undefined => {
    if (endpoint === undefined) return undefined;
    const controller = new AbortController();
    void fetchApi(endpoint, { signal: controller.signal }).then(
      (data): void => {
        if (!controller.signal.aborted) setPreview(resourcePage(data));
      },
      (): void => {
        if (!controller.signal.aborted) setPreview({ names: [], failed: true, complete: false });
      },
    );
    return (): void => {
      controller.abort();
    };
  }, [endpoint]);

  useEffect((): (() => void) | undefined => {
    if (endpoint === undefined || term === "") return undefined;
    const controller = new AbortController();
    const field = endpoint.startsWith("/organizations?") ? "q" : "search[name]";
    const timer = window.setTimeout((): void => {
      const params = new URLSearchParams({ [field]: term });
      void fetchApi(`${endpoint}&${params}`, { signal: controller.signal }).then(
        (data): void => {
          if (!controller.signal.aborted) setResult({ query: term, ...resourcePage(data) });
        },
        (): void => {
          if (!controller.signal.aborted) setResult({ query: term, names: [], failed: true });
        },
      );
    }, 180);
    return (): void => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [endpoint, term]);

  if (endpoint === undefined) return { ...EMPTY, loading: false };
  const current = term === "" ? preview : result?.query === term ? result : undefined;
  return {
    names: current !== undefined && !current.failed ? current.names : (preview?.names ?? EMPTY.names),
    loading: current === undefined,
    failed: current?.failed === true,
  };
}

function workspaceActions(props: PaletteProps, path: string): Command[] {
  const { workspace, currentWorkspaceName: subtitle } = props;
  if (!hasName(workspace?.id) || !hasName(subtitle)) return [];
  const { locked, permissions } = workspace.attributes;
  const actions: Command[] = [];
  if (permissions?.["can-queue-run"] === true && locked !== true) {
    actions.push({
      category: "Actions",
      icon: PlayCircle,
      title: "New run",
      keywords: "queue plan",
      subtitle,
      destination: `${path}/runs?new-run=true`,
    });
  }
  actions.push(
    { category: "Actions", icon: Clipboard, title: "Copy workspace ID", subtitle, destination: "copy" },
    { category: "Actions", icon: History, title: "Open latest run", subtitle, destination: "latest" },
  );
  if (
    locked === true
      ? permissions?.["can-unlock"] === true || permissions?.["can-force-unlock"] === true
      : permissions?.["can-lock"] === true
  ) {
    actions.push({
      category: "Actions",
      icon: Lock,
      title: "Workspace locking",
      subtitle,
      destination: `${path}/settings/lock`,
    });
  }
  return actions;
}

function navigation(props: PaletteProps, path: string): Command[] {
  const entries: Command[] = [
    {
      category: "Navigation",
      icon: LayoutDashboard,
      title: "All organizations",
      keywords: "dashboard",
      destination: "/app",
    },
    {
      category: "Navigation",
      icon: UserRound,
      title: "Account settings",
      subtitle: "Profile, sessions, security and API tokens",
      destination: "/app/account",
    },
  ];
  const subtitle = props.currentOrgName;
  if (!hasName(subtitle)) return entries;
  entries.push({ category: "Navigation", icon: Box, title: "Workspaces", subtitle, destination: `${path}/workspaces` });
  if (props.canReadProjects === true) {
    entries.push({
      category: "Navigation",
      icon: FolderGit2,
      title: "Projects",
      subtitle,
      destination: `${path}/projects`,
    });
  }
  entries.push({ category: "Navigation", icon: Package, title: "Registry", subtitle, destination: `${path}/registry` });
  if (props.canManageWorkspaces) {
    entries.push({
      category: "Navigation",
      icon: Variable,
      title: "Variable sets",
      subtitle,
      destination: `${path}/variable-sets`,
    });
  }
  entries.push({
    category: "Navigation",
    icon: Settings,
    title: "Organization settings",
    subtitle,
    destination: `${path}/settings`,
  });
  return entries;
}

function workspacesPath(org: string): string {
  return `/app/${encodeURIComponent(org)}/workspaces`;
}

type Directory = Readonly<{
  recent: readonly WorkspaceVisit[];
  organizations: readonly string[];
  workspaces: readonly string[];
  docs: readonly DocSummary[] | null;
}>;

// The shell can already know thousands of organizations. Match the server's
// 20-name search bound, but keep an exact hit even beyond the first page.
function matchingOrganizations(names: readonly string[], query: string): readonly string[] {
  if (query === "") return names.slice(0, PREVIEW_LIMIT);
  const matches: string[] = [];
  const all = "organizations".includes(query);
  for (const name of names) {
    const lower = name.toLowerCase();
    if (lower === query) matches.unshift(name);
    else if (matches.length < 20 && (all || lower.includes(query))) matches.push(name);
  }
  return matches.slice(0, 20);
}

function directoryCommands(directory: Directory, query: string): Command[] {
  const entries: Command[] = [];
  for (const title of matchingOrganizations(directory.organizations, query)) {
    entries.push({ category: "Organizations", icon: Building2, title, destination: workspacesPath(title) });
  }
  for (const doc of directory.docs ?? []) {
    if (query === "" && entries.length >= PREVIEW_LIMIT) break;
    entries.push({
      category: "Documentation",
      icon: BookOpen,
      title: doc.title,
      subtitle: doc.category,
      destination: `/app/docs/${encodeURIComponent(doc.slug)}`,
    });
  }
  return entries;
}

// Build once in display order. Filtering, truncation, ARIA and Enter all
// address the same array, including when a late response adds a group.
function commands(props: PaletteProps, directory: Directory, query: string, workspacePath: string): Command[] {
  const { currentOrgName: org } = props;
  const path = `/app/${encodeURIComponent(org ?? "")}`;
  const entries: Command[] = [];
  const recentPaths = new Set<string>();
  if (query === "") {
    for (const visit of directory.recent) {
      if (!directory.organizations.includes(visit.orgName)) continue;
      const destination = `${workspacesPath(visit.orgName)}/${encodeURIComponent(visit.workspaceName)}`;
      recentPaths.add(destination);
      entries.push({
        category: "Recent",
        icon: History,
        title: visit.workspaceName,
        subtitle: visit.orgName,
        destination,
      });
    }
  }
  if (hasName(org) && props.canManageWorkspaces) {
    entries.push({
      category: "Actions",
      icon: Plus,
      title: "New workspace",
      subtitle: org,
      destination: `${path}/workspaces?new-workspace=true`,
    });
  }
  if (hasName(org)) entries.push(...workspaceActions(props, workspacePath));
  entries.push(...navigation(props, path));
  if (hasName(org)) {
    for (const title of directory.workspaces) {
      const destination = `${path}/workspaces/${encodeURIComponent(title)}`;
      if (!recentPaths.has(destination))
        entries.push({ category: "Workspaces", icon: Box, title, subtitle: org, destination });
    }
  }
  if (query !== "" || entries.length < PREVIEW_LIMIT) entries.push(...directoryCommands(directory, query));
  return query === ""
    ? entries.slice(0, PREVIEW_LIMIT)
    : entries.filter(
        (item): boolean =>
          item.title.toLowerCase().includes(query) ||
          item.keywords?.includes(query) === true ||
          item.subtitle?.toLowerCase().includes(query) === true ||
          item.category.toLowerCase().includes(query),
      );
}

function useSelection(props: PaletteProps, workspacePath: string): (destination: string) => void {
  const navigate = useNavigate();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => (): void => pending.current?.abort(), [props.open, workspacePath]);
  const go = (path: string): void => {
    void navigate(path);
    props.onOpenChange(false);
  };
  return (destination: string): void => {
    pending.current?.abort();
    if (destination.startsWith("/")) {
      go(destination);
      return;
    }
    const id = props.workspace?.id;
    if (!hasName(id)) return;
    if (destination === "copy") {
      void copyTextToClipboard(id).then((copied): void => {
        toast.add(
          copied
            ? { title: "Workspace ID copied", type: "success" }
            : { title: "Could not copy workspace ID", type: "error" },
        );
      });
      props.onOpenChange(false);
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    void fetchApi<{ data?: { id: string }[] }>(
      `/workspaces/${encodeURIComponent(id)}/runs?page[size]=1&sort=-created-at`,
      { signal: controller.signal },
    ).then(
      ({ data }): void => {
        if (controller.signal.aborted) return;
        const runId = data?.[0]?.id;
        if (hasName(runId)) go(`${workspacePath}/runs/${encodeURIComponent(runId)}`);
        else {
          props.onOpenChange(false);
          toast.add({ title: "This workspace has no runs yet", type: "info" });
        }
      },
      (): void => {
        if (controller.signal.aborted) return;
        props.onOpenChange(false);
        toast.add({ title: "Could not load the latest run", type: "error" });
      },
    );
  };
}

function PaletteBody(props: PaletteProps): JSX.Element {
  const { currentOrgName: org, currentWorkspaceName: workspace } = props;
  const path = `${workspacesPath(org ?? "")}/${encodeURIComponent(workspace ?? "")}`;
  const select = useSelection(props, path);
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const [highlight, setHighlight] = useState<string>();
  const listboxId = useId();
  const optionId = (index: number): string => `${listboxId}-option-${index}`;
  const [recent, setRecent] = useState(getRecentWorkspaces);
  useEffect(
    () =>
      subscribeWorkspaceShortcuts((): void => {
        setRecent(getRecentWorkspaces());
      }),
    [],
  );
  const { index: docs, requestIndex, error: docsFailed } = useDocsIndex();
  useEffect(requestIndex, [requestIndex]);

  const organizations = useNames(
    props.organizationNames === undefined ? "/organizations?page[size]=20" : undefined,
    query,
  );
  const workspaces = useNames(
    hasName(org)
      ? `/organizations/${encodeURIComponent(org)}/workspaces?page[size]=20&fields[workspaces]=name`
      : undefined,
    query,
  );
  const names = props.organizationNames ?? organizations.names;
  const loading = organizations.loading || workspaces.loading;
  const failed = organizations.failed || workspaces.failed || docsFailed;
  const rows = useMemo(
    () => commands(props, { recent, organizations: names, workspaces: workspaces.names, docs }, query, path),
    [props, recent, names, workspaces.names, docs, query, path],
  );
  const active = Math.max(
    0,
    rows.findIndex((row): boolean => commandKey(row) === highlight),
  );
  const activeId = rows.length > 0 ? optionId(active) : undefined;
  useEffect((): void => {
    if (activeId !== undefined) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId, query]);

  const highlightRow = (index: number): void => {
    const row = rows[index];
    if (row !== undefined) setHighlight(commandKey(row));
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || rows.length === 0) return;
    const last = rows.length - 1;
    switch (event.key) {
      case "ArrowDown":
        highlightRow(active === last ? 0 : active + 1);
        break;
      case "ArrowUp":
        highlightRow(active === 0 ? last : active - 1);
        break;
      case "Home":
        highlightRow(0);
        break;
      case "End":
        highlightRow(last);
        break;
      case "Enter": {
        const row = rows[active];
        if (row !== undefined) select(row.destination);
        break;
      }
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    <>
      <DialogTitle className="sr-only">Search and commands</DialogTitle>
      <div className="flex items-center gap-2 border-b px-3 py-2 focus-within:border-primary/60 sm:px-4">
        <Search className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <Input
          id="command-palette-search"
          name="command-palette-search"
          type="search"
          autoComplete="off"
          role="combobox"
          aria-expanded
          aria-autocomplete="list"
          aria-controls={listboxId}
          aria-activedescendant={activeId}
          aria-label="Search commands and resources"
          autoFocus
          className="min-w-0 flex-1 border-0 px-1 shadow-none focus-visible:ring-0 sm:text-base"
          placeholder="Type a command…"
          value={search}
          onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
            setSearch(event.currentTarget.value);
            setHighlight(undefined);
          }}
          onKeyDown={onKeyDown}
        />
        <DialogClose
          className="grid size-10 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label="Close search"
        >
          <X className="size-5" aria-hidden="true" />
        </DialogClose>
      </div>
      <div
        id={listboxId}
        role="listbox"
        aria-label="Command results"
        aria-busy={loading}
        className="min-h-0 max-h-[min(55dvh,28rem)] overflow-y-auto overscroll-contain p-2"
      >
        {rows.map(
          ({ category, title, subtitle, icon: Icon, destination }, index): JSX.Element => (
            <Fragment key={`${category}:${destination}`}>
              {rows[index - 1]?.category !== category && (
                <div
                  aria-hidden="true"
                  className="px-3 pb-1 pt-3 text-xs font-semibold text-muted-foreground first:pt-1"
                >
                  {category}
                </div>
              )}
              <button
                id={optionId(index)}
                type="button"
                role="option"
                tabIndex={-1}
                aria-description={category}
                aria-selected={index === active}
                data-highlighted={index === active || undefined}
                className="group flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm hover:bg-muted data-highlighted:bg-accent data-highlighted:text-accent-foreground"
                onMouseDown={(event): void => {
                  event.preventDefault();
                }}
                onMouseMove={(): void => {
                  if (active !== index) highlightRow(index);
                }}
                onClick={(): void => {
                  select(destination);
                }}
              >
                <Icon aria-hidden="true" className="size-4 shrink-0" />
                <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-2">
                  <span className="min-w-0 flex-1 wrap-anywhere font-medium">{title}</span>
                  {subtitle !== undefined &&
                    (category !== "Actions" ||
                      rows[index - 1]?.category !== category ||
                      rows[index - 1]?.subtitle !== subtitle) && (
                      <span className="wrap-anywhere text-xs text-muted-foreground sm:max-w-[48%]">{subtitle}</span>
                    )}
                </span>
                <CornerDownLeft
                  aria-hidden="true"
                  className="invisible hidden size-4 shrink-0 group-aria-selected:visible sm:block"
                />
              </button>
            </Fragment>
          ),
        )}
      </div>
      <div role="status" className="empty:hidden px-4 pb-3 text-sm text-muted-foreground">
        {failed
          ? "Some results are unavailable. Try again in a moment."
          : loading
            ? "Searching…"
            : rows.length === 0
              ? "No results. Try a workspace name or a command."
              : null}
      </div>
      <div className="hidden items-center gap-4 border-t bg-muted/40 px-4 py-2.5 text-xs text-muted-foreground sm:flex [&_kbd]:mr-1 [&_kbd]:rounded [&_kbd]:border [&_kbd]:bg-card [&_kbd]:px-1.5 [&_kbd]:py-0.5 [&_kbd]:font-sans">
        <span>
          <kbd>↑ ↓</kbd> Navigate
        </span>
        <span>
          <kbd>Enter</kbd> Open
        </span>
        <span className="ml-auto">
          <kbd>Esc</kbd> Close
        </span>
      </div>
    </>
  );
}

export function CommandPalette(props: PaletteProps): JSX.Element {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent align="top" hideClose className="max-w-xl gap-0 overflow-hidden p-0 sm:p-0">
        <PaletteBody key={JSON.stringify([props.currentOrgName, props.currentWorkspaceName])} {...props} />
      </DialogContent>
    </Dialog>
  );
}
