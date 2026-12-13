import { Terrence } from "../components/brand/Terrence";
import {
  AlertTriangle,
  Clock3,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  Globe2,
  Package,
  Search,
  SearchX,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { PageHeader, PageShell } from "../components/PageHeader";
import { PublishModuleDialog } from "../components/PublishModuleDialog";
import { ProviderIcon } from "../components/ProviderIcon";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../components/ui/empty";
import { Input } from "../components/ui/input";
import { Select, SelectItem } from "../components/ui/select";
import { Spinner } from "../components/ui/spinner";
import { RelativeTime } from "../components/ui/time";
import { useOrganizationPermissions } from "../hooks/useOrganizationPermissions";
import { fetchApi } from "../lib/api";
import {
  registryModuleFromResource,
  highestUsableRegistryVersion,
  registryModulePath,
  type RegistryModule,
} from "../lib/registry";
import { cn, formatDateTime, formatRelativeTime } from "../lib/utils";
import { isNumber, isRecord, isString } from "../lib/type-guards";

type RegistryProvider = Readonly<{
  id: string;
  name: string;
  namespace: string;
  registryName: string;
  createdAt: string;
}>;

type RegistryTab = "modules" | "providers";
type RegistrySort = "updated" | "name" | "provider";

type ModuleListResponse = Readonly<{
  data?: unknown[];
  meta?: Readonly<{
    pagination?: Readonly<{
      "total-pages"?: number;
      "total-count"?: number;
    }>;
    providers?: unknown[];
  }>;
}>;

type ProviderListResponse = Readonly<{
  data?: unknown[];
  meta?: Readonly<{ "total-count"?: number }>;
}>;

function providerFromResource(resource: unknown): RegistryProvider {
  const raw = isRecord(resource) ? resource : {};
  const attributes = isRecord(raw["attributes"]) ? raw["attributes"] : {};
  return {
    id: isString(raw["id"]) ? raw["id"] : "",
    name: isString(attributes["name"]) ? attributes["name"] : "",
    namespace: isString(attributes["namespace"]) ? attributes["namespace"] : "",
    registryName: isString(attributes["registry-name"]) ? attributes["registry-name"] : "private",
    createdAt: isString(attributes["created-at"]) ? attributes["created-at"] : "",
  };
}

function parsePage(value: string | null): number {
  if (value === null) return 1;
  const page = Number(value);
  return Number.isSafeInteger(page) && page > 0 ? page : 1;
}

function parseSort(value: string | null): RegistrySort {
  return value === "name" || value === "provider" ? value : "updated";
}

function sourceLabel(module: RegistryModule): string {
  if (module.publishingMechanism === "manual") return "Manual / API";
  return module.publishingWorkflow === "branch" ? "Git branch" : "Git tag";
}

function syncLabel(module: RegistryModule): string {
  if (module.lastSyncError !== null) return "Sync failed";
  if (module.lastSuccessfulSyncAt !== null) return `Synced ${formatRelativeTime(module.lastSuccessfulSyncAt)}`;
  if (module.publishingMechanism === "manual") return "Uploaded directly";
  return "Awaiting first sync";
}

function moduleStatusLabel(module: RegistryModule): string {
  if (module.lastSyncError !== null) return "Needs attention";
  if (module.status === "setup_complete") return "Ready";
  if (module.status === "pending") return "Preparing";
  return module.status.replace(/_/g, " ");
}

function moduleRepositoryLabel(module: RegistryModule): string {
  return (
    module.vcsRepo?.displayIdentifier ??
    module.vcsRepo?.identifier ??
    (module.publishingMechanism === "manual" ? "Terrence API" : "Repository pending")
  );
}

const rowLink =
  "group grid min-w-0 items-center gap-x-4 gap-y-2 px-4 py-4 text-sm outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5";

function ModuleRow({ orgName, module }: Readonly<{ orgName: string; module: RegistryModule }>): React.JSX.Element {
  const latest = highestUsableRegistryVersion(module.versions);
  const sync = `${moduleStatusLabel(module)} · ${syncLabel(module)}`;
  const failed = module.lastSyncError !== null;
  const ready = !failed && module.status === "setup_complete";
  const StatusIcon = failed ? AlertTriangle : ready ? CheckCircle2 : Clock3;
  const SourceIcon = module.publishingMechanism === "vcs" ? GitBranch : Upload;

  return (
    <Link
      aria-label={`Open ${module.name} module details`}
      aria-description={`${module.namespace}/${module.name}/${module.provider}, ${sync}`}
      className={cn(
        rowLink,
        "grid-cols-[minmax(0,1fr)_auto] @3xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_auto]",
      )}
      to={registryModulePath(orgName, module)}
    >
      <div className="flex min-w-0 items-center gap-3">
        <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
          <ProviderIcon
            alt={`${module.provider} provider logo`}
            fallback={<Package aria-hidden="true" className="size-5" />}
            providerName={module.providerSource}
            size={22}
          />
        </div>
        <div className="min-w-0">
          <p className="truncate font-semibold group-hover:text-primary">{module.name}</p>
          <p
            className="text-xs text-muted-foreground [overflow-wrap:anywhere] @md:truncate"
            title={`${module.namespace}/${module.name}/${module.provider}`}
          >
            {module.namespace}/{module.name}/{module.provider}
          </p>
        </div>
      </div>
      <div className="col-start-2 row-start-1 max-w-28 justify-self-end text-right @3xl:col-start-4">
        <p className="truncate font-mono text-xs font-medium" title={latest?.version}>
          {latest === undefined ? "No release" : `v${latest.version}`}
        </p>
        {latest?.deprecated === true && <span className="text-xs text-warning-text">Deprecated</span>}
      </div>
      <div className="col-span-2 grid min-w-0 gap-1 text-xs text-muted-foreground @3xl:col-span-1 @3xl:col-start-2 @3xl:row-start-1">
        <div className="flex min-w-0 items-center gap-1.5" title={module.vcsRepo?.repositoryUrl ?? undefined}>
          <SourceIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{moduleRepositoryLabel(module)}</span>
        </div>
        <p className="pl-5">{sourceLabel(module)}</p>
      </div>
      <div className="col-span-2 min-w-0 text-xs text-muted-foreground @3xl:col-span-1 @3xl:col-start-3 @3xl:row-start-1">
        <p
          className={cn(
            "flex items-center gap-1.5",
            failed && "font-medium text-foreground [&_svg]:text-destructive",
            ready && "text-success-text",
          )}
          title={module.lastSyncError ?? formatDateTime(module.lastSuccessfulSyncAt, "")}
        >
          <StatusIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{sync}</span>
        </p>
        <p className="mt-1 pl-5">
          Updated <RelativeTime value={module.updatedAt} />
        </p>
      </div>
      {module.description && (
        <p className="col-span-full line-clamp-2 text-sm text-muted-foreground [overflow-wrap:anywhere] @3xl:pl-12">
          {module.description}
        </p>
      )}
    </Link>
  );
}

function ProviderRow({
  registryPath,
  provider,
}: Readonly<{ registryPath: string; provider: RegistryProvider }>): React.JSX.Element {
  return (
    <Link
      aria-label={`Open ${provider.name} provider details`}
      aria-description={`${provider.registryName}/${provider.namespace}/${provider.name}`}
      className={cn(rowLink, "grid-cols-[auto_minmax(0,1fr)_auto]")}
      to={`${registryPath}/providers/${encodeURIComponent(provider.namespace)}/${encodeURIComponent(provider.name)}`}
    >
      <span className="grid size-9 place-items-center rounded-lg bg-muted text-muted-foreground">
        <Globe2 aria-hidden="true" className="size-5" />
      </span>
      <div className="min-w-0">
        <p className="truncate font-semibold group-hover:text-primary">{provider.name}</p>
        <p className="truncate text-xs text-muted-foreground">
          {provider.registryName}/{provider.namespace}/{provider.name}
        </p>
      </div>
      <span className="flex items-center gap-3 text-xs text-muted-foreground">
        <span className="hidden @md:inline">
          Added <RelativeTime value={provider.createdAt} />
        </span>
        <ChevronRight className="size-4 group-hover:text-primary" aria-hidden="true" />
      </span>
    </Link>
  );
}

function SearchControl({
  activeTab,
  value,
  onChange,
  onClear,
}: Readonly<{
  activeTab: RegistryTab;
  value: string;
  onChange: (value: string) => void;
  onClear: () => void;
}>): React.JSX.Element {
  const [draft, setDraft] = useState(value);
  const onChangeRef = useRef(onChange);

  useEffect((): void => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect((): void => {
    setDraft(value);
  }, [value]);

  useEffect((): (() => void) => {
    const timeout = window.setTimeout((): void => {
      if (draft !== value) onChangeRef.current(draft);
    }, 250);
    return (): void => {
      window.clearTimeout(timeout);
    };
  }, [draft, value]);

  return (
    <div className="relative min-w-0 flex-1">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        aria-label="Search registry"
        className="h-10 bg-card pl-10 pr-10 [&::-webkit-search-cancel-button]:hidden"
        placeholder={activeTab === "modules" ? "Search modules" : "Search providers"}
        type="search"
        value={draft}
        onInput={(event): void => {
          setDraft(event.currentTarget.value);
        }}
      />
      {draft !== "" && (
        <Button
          aria-label="Clear registry search"
          className="absolute right-2 top-1/2 -translate-y-1/2"
          size="icon-xs"
          type="button"
          variant="ghost"
          onClick={(): void => {
            setDraft("");
            onClear();
          }}
        >
          <X aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}

function RegistryTabs({
  activeTab,
  registryPath,
}: Readonly<{ activeTab: RegistryTab; registryPath: string }>): React.JSX.Element {
  const tabs = [
    { id: "modules", to: registryPath, label: "Modules", icon: <Package className="size-4" aria-hidden="true" /> },
    {
      id: "providers",
      to: `${registryPath}?tab=providers`,
      label: "Providers",
      icon: <Globe2 className="size-4" aria-hidden="true" />,
    },
  ];
  return (
    <nav aria-label="Registry sections" className="flex gap-5 border-b">
      {tabs.map(
        ({ id, to, label, icon }): React.JSX.Element => (
          <Link
            key={id}
            aria-current={activeTab === id ? "page" : undefined}
            className={cn(
              "-mb-px flex min-h-11 items-center gap-2 border-b-2 px-1 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
              activeTab === id
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
            to={to}
          >
            {icon} {label}
          </Link>
        ),
      )}
    </nav>
  );
}

function RegistryToolbar({
  activeTab,
  search,
  providerFilter,
  publishingFilter,
  providerOptions,
  sort,
  onBrowseParam,
}: Readonly<{
  activeTab: RegistryTab;
  search: string;
  providerFilter: string;
  publishingFilter: string;
  providerOptions: readonly string[];
  sort: RegistrySort;
  onBrowseParam: (key: string, value: string) => void;
}>): React.JSX.Element {
  return (
    <section
      aria-label="Registry browse controls"
      className={cn("flex flex-col gap-2", activeTab === "modules" ? "@3xl:flex-row" : "@md:flex-row")}
    >
      <SearchControl
        activeTab={activeTab}
        value={search}
        onChange={(value): void => {
          onBrowseParam("q", value);
        }}
        onClear={(): void => {
          onBrowseParam("q", "");
        }}
      />
      <div className={cn("grid gap-2", activeTab === "modules" ? "grid-cols-2 @lg:grid-cols-3 @3xl:flex" : "@md:w-44")}>
        {activeTab === "modules" && (
          <>
            <Select
              aria-label="Filter by provider"
              className="h-10 bg-card @3xl:w-40"
              value={providerFilter}
              onValueChange={(value): void => {
                onBrowseParam("provider", value);
              }}
            >
              <SelectItem value="">All providers</SelectItem>
              {providerOptions.map(
                (provider): React.JSX.Element => (
                  <SelectItem key={provider} value={provider}>
                    {provider}
                  </SelectItem>
                ),
              )}
            </Select>
            <Select
              aria-label="Filter by publishing type"
              className="h-10 bg-card @3xl:w-40"
              value={publishingFilter}
              onValueChange={(value): void => {
                onBrowseParam("publishing", value);
              }}
            >
              <SelectItem value="">All sources</SelectItem>
              <SelectItem value="vcs">VCS</SelectItem>
              <SelectItem value="manual">Manual / API</SelectItem>
            </Select>
          </>
        )}
        <Select
          aria-label={activeTab === "modules" ? "Sort registry" : "Sort providers"}
          className={cn("h-10 bg-card", activeTab === "modules" && "col-span-2 @lg:col-span-1 @3xl:w-44")}
          value={activeTab === "providers" && sort === "provider" ? "name" : sort}
          onValueChange={(value): void => {
            onBrowseParam("sort", value === "updated" ? "" : value);
          }}
        >
          <SelectItem value="updated">{activeTab === "modules" ? "Recently updated" : "Recently added"}</SelectItem>
          <SelectItem value="name">Name</SelectItem>
          {activeTab === "modules" && <SelectItem value="provider">Provider</SelectItem>}
        </Select>
      </div>
    </section>
  );
}

function RegistryPagination({
  page,
  totalPages,
  onPage,
}: Readonly<{
  page: number;
  totalPages: number;
  onPage: (page: number) => void;
}>): React.JSX.Element {
  return (
    <nav aria-label="Registry pagination" className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
      <Button
        disabled={page <= 1}
        type="button"
        variant="outline"
        onClick={(): void => {
          onPage(Math.max(1, page - 1));
        }}
      >
        <ChevronLeft aria-hidden="true" data-icon="inline-start" />
        Previous
      </Button>
      <span className="font-mono text-xs text-muted-foreground">
        Page {page} of {totalPages}
      </span>
      <Button
        disabled={page >= totalPages}
        type="button"
        variant="outline"
        onClick={(): void => {
          onPage(page + 1);
        }}
      >
        Next
        <ChevronRight aria-hidden="true" data-icon="inline-end" />
      </Button>
    </nav>
  );
}

function RegistryLoadError({
  activeTab,
  error,
  onRetry,
}: Readonly<{
  activeTab: RegistryTab;
  error: string;
  onRetry: () => void;
}>): React.JSX.Element {
  return (
    <Empty role="alert" className="min-h-64 border">
      <EmptyHeader>
        <Terrence pose="failed" className="w-36" />
        <EmptyTitle>{activeTab === "modules" ? "Modules" : "Providers"} unavailable</EmptyTitle>
        <EmptyDescription>{error}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button type="button" onClick={onRetry}>
          Try again
        </Button>
      </EmptyContent>
    </Empty>
  );
}

function RegistryEmptyState({
  activeTab,
  activeFilters,
  canPublish,
  moduleCount,
  page,
  onPreviousPage,
}: Readonly<{
  activeTab: RegistryTab;
  activeFilters: boolean;
  canPublish: boolean;
  moduleCount: number | null;
  page: number;
  onPreviousPage: () => void;
}>): React.JSX.Element {
  const pageHasNoResults = activeTab === "modules" && page > 1 && (moduleCount ?? 0) > 0;
  return (
    <Empty className="min-h-64 border">
      <EmptyHeader>
        {!activeFilters && !pageHasNoResults ? (
          <Terrence pose="empty" className="w-40" />
        ) : (
          <EmptyMedia variant="icon">
            <SearchX aria-hidden="true" />
          </EmptyMedia>
        )}
        <EmptyTitle>
          {pageHasNoResults
            ? "No modules on this page"
            : activeFilters
              ? `No ${activeTab} match your filters`
              : `No private ${activeTab}`}
        </EmptyTitle>
        <EmptyDescription>
          {pageHasNoResults
            ? "Return to the previous page to continue browsing."
            : activeFilters
              ? "Try a different search or filter."
              : activeTab === "providers"
                ? "Providers published through the registry API will appear here with their platform builds and checksums."
                : canPublish
                  ? "Publish a module from a repository or upload an archive to reuse it across workspaces."
                  : "Modules shared by your organization will appear here."}
        </EmptyDescription>
      </EmptyHeader>
      {!pageHasNoResults && !activeFilters && (
        <Link to="/app/docs/registry" className="text-sm font-medium text-primary underline-offset-4 hover:underline">
          Read the registry guide
        </Link>
      )}
      {pageHasNoResults && (
        <EmptyContent>
          <Button type="button" variant="outline" onClick={onPreviousPage}>
            <ChevronLeft aria-hidden="true" data-icon="inline-start" />
            Previous page
          </Button>
        </EmptyContent>
      )}
    </Empty>
  );
}

type Collection = Readonly<{
  modules: readonly RegistryModule[];
  providers: readonly RegistryProvider[];
  total: number;
  pages: number;
  options: readonly string[];
}>;

async function loadCollection(endpoint: string, tab: RegistryTab, signal: Readonly<AbortSignal>): Promise<Collection> {
  if (tab === "providers") {
    const body = await fetchApi<ProviderListResponse>(endpoint, { signal });
    const providers = Array.isArray(body.data) ? body.data.map(providerFromResource) : [];
    const count = body.meta?.["total-count"];
    return { modules: [], providers, total: isNumber(count) ? count : providers.length, pages: 1, options: [] };
  }

  const body = await fetchApi<ModuleListResponse>(endpoint, { signal });
  const modules = Array.isArray(body.data) ? body.data.map(registryModuleFromResource) : [];
  const count = body.meta?.pagination?.["total-count"];
  const options = body.meta?.providers;
  return {
    modules,
    providers: [],
    total: isNumber(count) ? count : modules.length,
    pages: Math.max(1, body.meta?.pagination?.["total-pages"] ?? 1),
    options: Array.isArray(options) ? options.filter(isString) : [],
  };
}

function visibleProviders(
  providers: readonly RegistryProvider[],
  search: string,
  sort: RegistrySort,
): RegistryProvider[] {
  const query = search.toLocaleLowerCase();
  return providers
    .filter(
      (provider): boolean =>
        `${provider.namespace} ${provider.name}`.toLocaleLowerCase().includes(query) ||
        `${provider.namespace}/${provider.name}`.toLocaleLowerCase().includes(query),
    )
    .sort((left, right): number => {
      if (sort === "updated") return Date.parse(right.createdAt) - Date.parse(left.createdAt);
      return left.name.localeCompare(right.name) || left.namespace.localeCompare(right.namespace);
    });
}

function RegistryResults({
  collection,
  activeTab,
  orgName,
  search,
  sort,
  activeFilters,
  canPublish,
  page,
  onPage,
  onClear,
}: Readonly<{
  collection: Collection;
  activeTab: RegistryTab;
  orgName: string;
  search: string;
  sort: RegistrySort;
  activeFilters: boolean;
  canPublish: boolean;
  page: number;
  onPage: (page: number) => void;
  onClear: () => void;
}>): React.JSX.Element {
  const { modules, total, pages } = collection;
  const providers = visibleProviders(collection.providers, search, sort);
  const count = activeTab === "modules" ? modules.length : providers.length;
  return (
    <>
      {(total > 0 || activeFilters) && (
        <div className="flex min-h-8 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <p role="status">
            Showing {count} of {total} {total === 1 ? activeTab.slice(0, -1) : activeTab}
          </p>
          {activeFilters && (
            <Button size="sm" type="button" variant="ghost" onClick={onClear}>
              Clear filters <X aria-hidden="true" data-icon="inline-end" />
            </Button>
          )}
        </div>
      )}
      {count === 0 ? (
        <RegistryEmptyState
          activeTab={activeTab}
          activeFilters={activeFilters}
          canPublish={canPublish}
          moduleCount={total}
          page={page}
          onPreviousPage={(): void => {
            onPage(Math.max(1, page - 1));
          }}
        />
      ) : (
        <Card className="gap-0 divide-y py-0">
          {activeTab === "modules"
            ? modules.map(
                (module): React.JSX.Element => <ModuleRow key={module.id} orgName={orgName} module={module} />,
              )
            : providers.map(
                (provider): React.JSX.Element => (
                  <ProviderRow
                    key={provider.id}
                    provider={provider}
                    registryPath={`/app/${encodeURIComponent(orgName)}/registry`}
                  />
                ),
              )}
        </Card>
      )}
      {pages > 1 && count > 0 && <RegistryPagination page={page} totalPages={pages} onPage={onPage} />}
    </>
  );
}

export function Registry(): React.JSX.Element {
  const { orgName = "" } = useParams<{ orgName?: string }>();
  const [params] = useSearchParams();
  const tab = params.get("tab") === "providers" ? "providers" : "modules";
  return <RegistryBrowser key={`${orgName}/${tab}`} orgName={orgName} activeTab={tab} />;
}

function browseQuery(orgName: string, activeTab: RegistryTab, params: Readonly<URLSearchParams>) {
  const search = params.get("q") ?? "";
  const providerFilter = activeTab === "modules" ? (params.get("provider") ?? "") : "";
  const publishingFilter = activeTab === "modules" ? (params.get("publishing") ?? "") : "";
  const sort = parseSort(params.get("sort"));
  const page = parsePage(params.get("page"));
  const normalizedSearch = search.trim();
  const activeFilters = normalizedSearch !== "" || providerFilter !== "" || publishingFilter !== "";
  const query = new URLSearchParams({ "page[number]": String(page), "page[size]": "20", sort });
  if (normalizedSearch !== "") query.set("q", normalizedSearch);
  if (providerFilter !== "") query.set("filter[provider]", providerFilter);
  if (publishingFilter !== "") query.set("filter[publishing_mechanism]", publishingFilter);
  // Providers are a complete collection. Sorting or searching them is entirely local.
  const endpoint = `/organizations/${encodeURIComponent(orgName)}/registry-${activeTab}${activeTab === "modules" ? `?${query.toString()}` : ""}`;

  return { search, normalizedSearch, providerFilter, publishingFilter, sort, page, endpoint, activeFilters };
}

function RegistryBrowser({
  orgName,
  activeTab,
}: Readonly<{
  orgName: string;
  activeTab: RegistryTab;
}>): React.JSX.Element {
  const [params, setParams] = useSearchParams();
  const { search, normalizedSearch, providerFilter, publishingFilter, sort, page, endpoint, activeFilters } =
    browseQuery(orgName, activeTab, params);
  const [collection, setCollection] = useState<Collection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [publishOpen, setPublishOpen] = useState(false);
  const permissions = useOrganizationPermissions(orgName);
  const canPublish = activeTab === "modules" && permissions.loaded && permissions.has("can-manage-modules");

  const [loading, setLoading] = useState(true);
  useEffect((): (() => void) => {
    const controller = new AbortController();
    setError(null);
    setLoading(true);
    void loadCollection(endpoint, activeTab, controller.signal)
      .then((result): void => {
        if (!controller.signal.aborted) setCollection(result);
      })
      .catch((caught: unknown): void => {
        if (!controller.signal.aborted)
          setError(caught instanceof Error ? caught.message : "Registry could not be loaded.");
      })
      .finally((): void => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return (): void => {
      controller.abort();
    };
  }, [activeTab, endpoint, reload]);

  const update = (key: string, value: string): void => {
    const next = new URLSearchParams(params);
    if (value === "") next.delete(key);
    else next.set(key, value);
    if (key !== "page") next.delete("page");
    setParams(next, { replace: true });
  };

  return (
    <PageShell>
      <PageHeader
        title="Private registry"
        action={
          canPublish && (
            <Button
              type="button"
              onClick={(): void => {
                setPublishOpen(true);
              }}
            >
              <Upload aria-hidden="true" data-icon="inline-start" /> Publish module
            </Button>
          )
        }
      />
      {canPublish && <PublishModuleDialog open={publishOpen} orgName={orgName} onOpenChange={setPublishOpen} />}
      <div className="@container space-y-4">
        <RegistryTabs activeTab={activeTab} registryPath={`/app/${encodeURIComponent(orgName)}/registry`} />
        {(collection === null || collection.total > 0 || activeFilters) && (
          <RegistryToolbar
            activeTab={activeTab}
            search={search}
            providerFilter={providerFilter}
            publishingFilter={publishingFilter}
            providerOptions={collection?.options ?? []}
            sort={sort}
            onBrowseParam={update}
          />
        )}
        {error !== null ? (
          <RegistryLoadError
            activeTab={activeTab}
            error={error}
            onRetry={(): void => {
              setReload((value): number => value + 1);
            }}
          />
        ) : loading || collection === null ? (
          <div className="flex min-h-64 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
            <Spinner /> Loading registry…
          </div>
        ) : (
          <RegistryResults
            collection={collection}
            activeTab={activeTab}
            orgName={orgName}
            search={normalizedSearch}
            sort={sort}
            activeFilters={activeFilters}
            canPublish={canPublish}
            page={page}
            onPage={(next): void => {
              update("page", String(next));
            }}
            onClear={(): void => {
              const next = new URLSearchParams(params);
              for (const key of ["q", "provider", "publishing", "page"]) next.delete(key);
              setParams(next, { replace: true });
            }}
          />
        )}
      </div>
    </PageShell>
  );
}
