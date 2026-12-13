import type * as DependencyGraphModule from "@/components/DependencyGraph";
import { Suspense, useEffect, useId, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, FileText, LockKeyhole, Search } from "lucide-react";

import { Button } from "@/components/ui/button";
import type { DependencyGraphResource, ResourceDetails } from "@/components/DependencyGraph";
import { MarkdownContent } from "@/components/MarkdownContent";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { lazyView } from "@/lib/lazy-view";
import { ApiError, fetchApi } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { cn, formatDateTime } from "@/lib/utils";
import { isNumber, isRecord, isString } from "../lib/type-guards";

const PAGE_SIZE = 20;

const DependencyGraph = lazyView(
  async (): Promise<typeof DependencyGraphModule> => import("@/components/DependencyGraph"),
  "DependencyGraph",
);

type Resource = Readonly<{
  id: string;
  attributes: Readonly<{
    address: string;
    module?: string;
    provider?: string;
    "provider-type"?: string;
    "updated-at"?: string;
  }>;
}>;

type Output = Readonly<{
  id: string;
  attributes: Readonly<{
    name: string;
    sensitive?: boolean;
    type?: string;
    value?: unknown;
  }>;
}>;

type Readme = Readonly<{
  content: string;
  "run-id"?: string;
  "created-at"?: string;
}>;

const TABS = ["resources", "outputs", "graph"] as const;
type Tab = (typeof TABS)[number];

type ResourceDocument = Readonly<{
  data: Resource[];
  meta?: { pagination?: { "total-count"?: number } };
}>;
type OutputDocument = Readonly<{ data: Output[] }>;
type GraphDocument = Readonly<{ data?: { attributes?: { nodes?: unknown } } }>;
type ReadmeDocument = Readonly<{ data?: { attributes?: Readme } }>;

type RequestResult<T> = Readonly<{ endpoint: string; value: T | null; error: string | null }>;

/** Keep just the last result for each tab. Never show it under another URL,
 * including the render before React cleans up the previous request. */
function useDocument<T>(
  endpoint: string,
  active: boolean,
  empty?: T | null,
  delay = 0,
): Readonly<{ data: T | null | undefined; error: string | null; retry: () => void }> {
  const [result, setResult] = useState<RequestResult<T>>();
  const current = result?.endpoint === endpoint ? result : undefined;
  useEffect((): (() => void) | undefined => {
    if (!active || current !== undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    const load = async (): Promise<void> => {
      try {
        const value = await fetchApi<T>(endpoint, { signal });
        if (!signal.aborted) setResult({ endpoint, value, error: null });
      } catch (error) {
        if (signal.aborted) return;
        const missing = empty !== undefined && error instanceof ApiError && error.status === 404;
        setResult({
          endpoint,
          value: missing ? empty : null,
          error: missing ? null : error instanceof Error ? error.message : "Request failed",
        });
      }
    };
    const timer =
      delay > 0
        ? window.setTimeout((): void => {
            void load();
          }, delay)
        : undefined;
    if (timer === undefined) void load();
    return (): void => {
      if (timer !== undefined) window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, current, delay, endpoint, empty]);

  return {
    data: current?.value,
    error: current?.error ?? null,
    retry: (): void => {
      setResult(undefined);
    },
  };
}

function outputValue(output: Output): string {
  if (output.attributes.sensitive === true) return "Sensitive value";
  const value = output.attributes.value;
  if (isString(value)) return value;
  if (value === undefined) return "—";
  return JSON.stringify(value);
}

function formatDate(value: string | undefined): string {
  const date = new Date(value ?? "");
  return formatDateTime(date);
}

function ReadmePreview({ readme }: Readonly<{ readme: Readme }>): React.JSX.Element {
  return (
    <section aria-labelledby="workspace-readme-heading" className="border-t p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <FileText className="size-4" aria-hidden="true" />
          </span>
          <div>
            <h3 id="workspace-readme-heading" className="font-semibold">
              README.md
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              From the most recent run
              {readme["created-at"] !== undefined ? ` · ${formatDate(readme["created-at"])} ` : ""}
            </p>
          </div>
        </div>
        {readme["run-id"] !== undefined && <code className="text-xs text-muted-foreground">{readme["run-id"]}</code>}
      </div>
      <div className="mt-4 max-h-[36rem] overflow-auto text-sm leading-6 [overflow-wrap:anywhere]">
        <MarkdownContent markdown={readme.content} />
      </div>
    </section>
  );
}

function PaginationFooter({
  label,
  page,
  pageCount,
  total,
  onPageChange,
}: Readonly<{
  label: string;
  page: number;
  pageCount: number;
  total: number;
  onPageChange: (page: number) => void;
}>): React.JSX.Element | null {
  if (pageCount < 2) return null;
  const first = (page - 1) * PAGE_SIZE + 1;
  const last = Math.min(page * PAGE_SIZE, total);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3 text-xs text-muted-foreground">
      <span>
        Showing{" "}
        <strong className="font-medium text-foreground">
          {first}–{last}
        </strong>{" "}
        of <strong className="font-medium text-foreground">{total}</strong> {label}
      </span>
      <nav aria-label={`${label} pagination`} className="flex items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Previous ${label} page`}
          disabled={page === 1}
          onClick={(): void => {
            onPageChange(page - 1);
          }}
        >
          <ChevronLeft />
          <span className="hidden sm:inline">Previous</span>
        </Button>
        <span aria-current="page" className="min-w-16 text-center font-medium text-foreground">
          Page {page} of {pageCount}
        </span>
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Next ${label} page`}
          disabled={page === pageCount}
          onClick={(): void => {
            onPageChange(page + 1);
          }}
        >
          <span className="hidden sm:inline">Next</span>
          <ChevronRight />
        </Button>
      </nav>
    </div>
  );
}

function ResourcesTable({
  resourcePage,
  resourcesEmpty,
  page,
  pageCount,
  total,
  onPageChange,
}: Readonly<{
  resourcePage: Resource[];
  resourcesEmpty: boolean;
  page: number;
  pageCount: number;
  total: number;
  onPageChange: (page: number) => void;
}>): React.JSX.Element {
  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Address</TableHead>
            <TableHead className="hidden @lg/state:table-cell">Provider</TableHead>
            <TableHead className="hidden @2xl/state:table-cell">Updated</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {resourcePage.map(({ id, attributes }): React.JSX.Element => {
            const updated = attributes["updated-at"];
            const provider = attributes.provider ?? "—";
            const providerType = attributes["provider-type"] ?? "—";
            const date =
              updated === undefined ? "—" : /^\d{4}-\d{2}-\d{2}$/.test(updated) ? updated : formatDate(updated);
            return (
              <TableRow key={id}>
                <TableCell className="whitespace-normal [overflow-wrap:anywhere]">
                  <code className="text-xs font-medium">{attributes.address}</code>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {attributes.module === undefined || attributes.module === "root"
                      ? "Root module"
                      : attributes.module}
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground @lg/state:hidden">
                    {providerType} · {provider}
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground @2xl/state:hidden">
                    Updated <time dateTime={updated}>{date}</time>
                  </div>
                </TableCell>
                <TableCell className="hidden whitespace-normal [overflow-wrap:anywhere] @lg/state:table-cell">
                  <span className="text-xs">{providerType}</span>
                  <div className="mt-1 text-xs text-muted-foreground">{provider}</div>
                </TableCell>
                <TableCell className="hidden text-xs text-muted-foreground @2xl/state:table-cell">
                  <time dateTime={updated}>{date}</time>
                </TableCell>
              </TableRow>
            );
          })}
          {resourcePage.length === 0 && (
            <TableRow>
              <TableCell colSpan={3} className="h-28 whitespace-normal text-center text-muted-foreground">
                {resourcesEmpty ? "No resources are recorded in the current state." : "No resources match this search."}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
      <PaginationFooter label="resources" page={page} pageCount={pageCount} total={total} onPageChange={onPageChange} />
    </>
  );
}

function OutputsTable({
  outputPage,
  outputsEmpty,
  page,
  pageCount,
  total,
  onPageChange,
}: Readonly<{
  outputPage: Output[];
  outputsEmpty: boolean;
  page: number;
  pageCount: number;
  total: number;
  onPageChange: (page: number) => void;
}>): React.JSX.Element {
  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead>Value</TableHead>
            <TableHead>Type</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {outputPage.map(
            (output): React.JSX.Element => (
              <TableRow key={output.id}>
                <TableCell className="whitespace-normal font-mono text-xs [overflow-wrap:anywhere]">
                  {output.attributes.name}
                </TableCell>
                <TableCell
                  className={cn(
                    "max-w-xl whitespace-normal [overflow-wrap:anywhere]",
                    output.attributes.sensitive === true ? "text-xs text-muted-foreground" : "font-mono text-xs",
                  )}
                >
                  {output.attributes.sensitive === true && (
                    <LockKeyhole className="mr-1 inline size-3" aria-hidden="true" />
                  )}
                  {outputValue(output)}
                </TableCell>
                <TableCell>{output.attributes.type ?? "—"}</TableCell>
              </TableRow>
            ),
          )}
          {outputPage.length === 0 && (
            <TableRow>
              <TableCell colSpan={3} className="h-28 whitespace-normal text-center text-muted-foreground">
                {outputsEmpty ? "No outputs are recorded in the current state." : "No outputs match this search."}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
      <PaginationFooter label="outputs" page={page} pageCount={pageCount} total={total} onPageChange={onPageChange} />
    </>
  );
}

function Graph({ document }: Readonly<{ document: GraphDocument | null }>): React.JSX.Element {
  const { nodes, details } = useMemo((): {
    nodes: DependencyGraphResource[];
    details: Record<string, ResourceDetails>;
  } => {
    const nodes: DependencyGraphResource[] = [];
    const details: Record<string, ResourceDetails> = {};
    const values = document?.data?.attributes?.nodes;
    if (Array.isArray(values)) {
      for (const value of values) {
        if (!isRecord(value)) continue;
        const address = value["address"];
        const dependencies = value["dependencies"];
        if (!isString(address) || !Array.isArray(dependencies)) continue;
        nodes.push({ address, dependencies: dependencies.filter(isString) });
        const attributes = value["details"];
        if (!isRecord(attributes)) continue;
        const fields = ["module", "provider", "provider-type", "updated-at"] as const;
        details[address] = Object.fromEntries(
          fields.flatMap((field): [string, string][] =>
            isString(attributes[field]) ? [[field, attributes[field]]] : [],
          ),
        );
      }
    }
    return { nodes, details };
  }, [document]);

  if (nodes.length === 0) {
    return (
      <p className="px-6 py-12 text-center text-sm text-muted-foreground">
        No dependency relationships are recorded in the current state.
      </p>
    );
  }
  return (
    <Suspense fallback={<StateLoading />}>
      <DependencyGraph resources={nodes} details={details} />
    </Suspense>
  );
}

function StateLoading(): React.JSX.Element {
  return (
    <div role="status" className="flex min-h-36 items-center justify-center">
      <Spinner aria-label="Loading current state" />
    </div>
  );
}

function StateTabs({
  tab,
  onChange,
  id,
}: Readonly<{ tab: Tab; onChange: (value: Tab) => void; id: string }>): React.JSX.Element {
  return (
    <div role="tablist" aria-label="Current state views" className="flex max-w-full gap-3 text-sm @md/state:gap-5">
      {TABS.map(
        (value, index): React.JSX.Element => (
          <button
            key={value}
            id={`${id}-${value}`}
            type="button"
            role="tab"
            aria-selected={tab === value}
            tabIndex={tab === value ? 0 : -1}
            aria-controls={`${id}-panel`}
            onClick={(): void => {
              onChange(value);
            }}
            onKeyDown={(event): void => {
              const next =
                event.key === "ArrowRight"
                  ? index + 1
                  : event.key === "ArrowLeft"
                    ? index - 1
                    : event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? TABS.length - 1
                        : null;
              if (next === null) return;
              event.preventDefault();
              const target = TABS[(next + TABS.length) % TABS.length];
              if (target === undefined) return;
              onChange(target);
              document.getElementById(`${id}-${target}`)?.focus();
            }}
            className={cn(
              "min-h-11 border-b-2 text-sm font-medium capitalize outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              tab === value
                ? "border-primary text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {value === "graph" ? (
              <>
                <span className="sr-only @sm/state:not-sr-only">Dependency</span> graph
              </>
            ) : (
              value
            )}
          </button>
        ),
      )}
    </div>
  );
}

function WorkspaceReadme({ path }: Readonly<{ path: string }>): React.JSX.Element {
  const readme = useDocument<ReadmeDocument>(`${path}/readme`, true, null);
  const readmeAttributes = readme.data?.data?.attributes;
  return (
    <>
      {readme.error !== null && (
        <p
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-t px-5 py-4 text-xs text-muted-foreground"
        >
          Could not load README.md. {readme.error}
          <Button variant="outline" size="sm" onClick={readme.retry}>
            Retry README
          </Button>
        </p>
      )}
      {readmeAttributes?.content !== undefined && <ReadmePreview readme={readmeAttributes} />}
    </>
  );
}

function useResources(
  path: string,
  active: boolean,
  page: number,
  needle: string,
): ReturnType<typeof useDocument<ResourceDocument>> & Readonly<{ rows: Resource[]; total: number }> {
  const resourceQuery = `page[size]=${PAGE_SIZE}&page[number]=${page}${needle === "" ? "" : `&search=${encodeURIComponent(needle)}`}`;
  const resources = useDocument<ResourceDocument>(
    `${path}/resources?${resourceQuery}`,
    active,
    undefined,
    needle !== "" && page === 1 ? 180 : 0,
  );
  const totalCount = resources.data?.meta?.pagination?.["total-count"];
  const resourceRows = resources.data?.data ?? [];
  const resourceTotal = isNumber(totalCount) ? totalCount : resourceRows.length;
  return { ...resources, rows: resourceRows, total: resourceTotal };
}

const EMPTY_OUTPUTS: OutputDocument = { data: [] };
function StateExplorer({ workspaceId }: Readonly<{ workspaceId: string }>): React.JSX.Element {
  const id = useId();
  const [tab, setTab] = useState<Tab>("resources");
  const [pages, setPages] = useState({ resources: 1, outputs: 1, graph: 1 });
  const [search, setSearch] = useState({ resources: "", outputs: "", graph: "" });
  const path = `/workspaces/${encodeURIComponent(workspaceId)}`;
  const needle = search.resources.trim();
  const page = pages[tab];
  const resources = useResources(path, tab === "resources", pages.resources, needle);
  const outputs = useDocument<OutputDocument>(
    `${path}/current-state-version-outputs?redact=true`,
    tab === "outputs",
    EMPTY_OUTPUTS,
  );
  const graph = useDocument<GraphDocument>(`${path}/dependency-graph?include=resource_details`, tab === "graph", null);
  const active = { resources, outputs, graph }[tab];
  const visibleOutputs = useMemo((): Output[] => {
    const items = outputs.data?.data ?? [];
    const query = search.outputs.trim().toLowerCase();
    return query === "" ? items : items.filter((item): boolean => item.attributes.name.toLowerCase().includes(query));
  }, [outputs.data, search.outputs]);

  const total = tab === "outputs" ? visibleOutputs.length : resources.total;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const setPage = (next: number): void => {
    setPages((current): Record<Tab, number> => ({ ...current, [tab]: next }));
  };

  // A later state can shrink a collection while we are on the last page.
  useEffect((): void => {
    if (active.data !== undefined && active.error === null && page > pageCount) {
      setPages((current): Record<Tab, number> => ({ ...current, [tab]: pageCount }));
    }
  }, [active.data, active.error, page, pageCount, tab]);

  return (
    <Card role="region" aria-labelledby={`${id}-title`} className="@container/state min-w-0 gap-0 py-0">
      <div className="border-b px-4 pt-4 sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-2">
          <h2 id={`${id}-title`} className="text-base font-semibold">
            Current state
          </h2>
          {tab !== "graph" && (
            <div className="relative w-full @md/state:w-56">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                type="search"
                name="resource-search"
                autoComplete="off"
                aria-label={`Search ${tab}`}
                className="h-9 pl-9"
                value={search[tab]}
                placeholder={`Search ${tab}…`}
                onInput={(event): void => {
                  const value = event.currentTarget.value;
                  setSearch((current): Record<Tab, string> => ({ ...current, [tab]: value }));
                  setPage(1);
                }}
              />
            </div>
          )}
        </div>
        <StateTabs tab={tab} onChange={setTab} id={id} />
      </div>
      <div
        role="tabpanel"
        id={`${id}-panel`}
        aria-labelledby={`${id}-${tab}`}
        tabIndex={0}
        className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {active.data === undefined ? (
          <StateLoading />
        ) : active.error !== null ? (
          <div role="alert" className="min-h-36 p-6 text-center">
            <p className="font-medium text-destructive">Could not load {tab}</p>
            <p className="mt-1 text-sm text-muted-foreground">{active.error}</p>
            <Button className="mt-3" size="sm" variant="outline" onClick={active.retry}>
              Try again
            </Button>
          </div>
        ) : tab === "resources" ? (
          <ResourcesTable
            resourcePage={resources.rows}
            resourcesEmpty={needle === ""}
            page={page}
            pageCount={pageCount}
            total={resources.total}
            onPageChange={setPage}
          />
        ) : tab === "outputs" ? (
          <OutputsTable
            outputPage={visibleOutputs.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)}
            outputsEmpty={outputs.data?.data.length === 0}
            page={page}
            pageCount={pageCount}
            total={visibleOutputs.length}
            onPageChange={setPage}
          />
        ) : (
          <Graph document={graph.data ?? null} />
        )}
      </div>
      <WorkspaceReadme path={path} />
    </Card>
  );
}

export function WorkspaceResources({ workspaceId }: Readonly<{ workspaceId: string }>): React.JSX.Element {
  return <StateExplorer key={workspaceId} workspaceId={workspaceId} />;
}
