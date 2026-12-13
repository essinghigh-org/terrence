import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  GitCommitHorizontal,
  RotateCcw,
  ShieldAlert,
  Upload,
} from "lucide-react";
import { EmptyState } from "../components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ErrorPanel } from "@/components/ui/error-panel";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { TableSkeleton } from "@/components/ui/table-skeleton";
import { toast } from "@/components/ui/toast";
import { ApiError, fetchApi, fetchApiBlob } from "@/lib/api";
import type { JsonObject } from "@/lib/json";
import { formatRunStatusForUi } from "@/lib/run-labels";
import { safeHttpUrl } from "@/lib/safe-url";
import { isNumber, isRecord, isString } from "@/lib/type-guards";
import { formatDateTime } from "@/lib/utils";

type StateItem = Readonly<{
  id: string;
  attributes: JsonObject;
  relationships?: {
    run?: { data: { id: string; type: string } | null };
  };
}>;

type StateHistoryProps = Readonly<{
  workspaceId: string;
  orgName?: string | undefined;
  workspaceName?: string | undefined;
  canUpload?: boolean;
  canRollback?: boolean;
}>;

type StatePage = Readonly<{
  states: readonly StateItem[];
  page: number;
  next: number | null;
  pages: number | null;
}>;

type LoadState = Readonly<{
  loading: boolean;
  result?: StatePage;
  latest?: StateMarkers | undefined;
  error?: unknown;
}>;

type StateMarkers = Readonly<{ serial: number | null; lineage: string | null }>;
type PendingStateUpload = StateMarkers & Readonly<{ fileName: string; rawText: string }>;

function stateMarkers(attrs: JsonObject | undefined): StateMarkers {
  const serial = attrs?.["serial"];
  const lineage = attrs?.["lineage"];
  return {
    serial: isNumber(serial) && Number.isSafeInteger(serial) ? serial : null,
    lineage: isString(lineage) && lineage !== "" ? lineage : null,
  };
}

function inspectUpload(fileName: string, rawText: string): PendingStateUpload {
  // Encoded payloads can be valid server inputs. Never reserialize the file or
  // pretend an unreadable serial is a match for the latest saved state.
  let state: unknown;
  try {
    state = JSON.parse(rawText);
  } catch {
    return { fileName, rawText, serial: null, lineage: null };
  }
  return { fileName, rawText, ...stateMarkers(isRecord(state) ? state : undefined) };
}

async function loadPage(workspaceId: string, page: number, signal: AbortSignal): Promise<StatePage> {
  const query = page === 1 ? "" : `?${new URLSearchParams({ "page[number]": String(page) })}`;
  const response = await fetchApi<{ data?: StateItem[]; meta?: { pagination?: JsonObject } }>(
    `/workspaces/${encodeURIComponent(workspaceId)}/state-versions${query}`,
    { signal },
  );
  if (!Array.isArray(response.data)) throw new Error("The server returned an invalid state collection.");
  const pagination = response.meta?.pagination;
  const next = pagination?.["next-page"] ?? null;
  const pages = pagination?.["total-pages"];
  if (next !== null && next !== page + 1) throw new Error("The server returned an invalid next page.");
  return {
    states: response.data,
    page,
    next: isNumber(next) ? next : null,
    pages: isNumber(pages) && Number.isSafeInteger(pages) && pages >= page ? pages : null,
  };
}

function stateStatus(value: unknown): string {
  if (!isString(value) || value === "" || value.toLowerCase() === "finalized") return "Saved";
  return value.replace(/_/g, " ").replace(/\b\w/g, (c: string): string => c.toUpperCase());
}

function formatDate(value: unknown): string {
  return isString(value) ? formatDateTime(value) : "—";
}

function shortStateId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 10)}…${id.slice(-4)}` : id;
}

function stateSerial(value: unknown): string {
  return isNumber(value) ? `#${String(value)}` : "Unknown serial";
}

function finalized(item: StateItem): boolean {
  const status = item.attributes["status"];
  return isString(status) && status.toLowerCase() === "finalized";
}

function latestFinalizedMarkers(page: StatePage): StateMarkers | undefined {
  const version = page.states.find(finalized);
  return version === undefined ? undefined : stateMarkers(version.attributes);
}

function StateSource({
  item,
  orgName,
  workspaceName,
}: Readonly<{
  item: StateItem;
  orgName: string | undefined;
  workspaceName: string | undefined;
}>): React.JSX.Element {
  const runId = item.relationships?.run?.data?.id;
  const message = item.attributes["run-message"];
  const runStatus = item.attributes["run-status"];
  const sha = item.attributes["vcs-commit-sha"];
  const commit = safeHttpUrl(item.attributes["vcs-commit-url"]);
  const label = isString(message) && message !== "" ? message : runId;
  return (
    <div className="min-w-0 space-y-1">
      {runId === undefined ? (
        <span className="text-sm">Manual or imported state</span>
      ) : orgName !== undefined && workspaceName !== undefined ? (
        <Link
          to={`/app/${encodeURIComponent(orgName)}/workspaces/${encodeURIComponent(workspaceName)}/runs/${encodeURIComponent(runId)}`}
          className="block truncate font-medium text-primary hover:underline"
          title={label}
        >
          {label}
        </Link>
      ) : (
        <span className="block truncate" title={label}>
          {label}
        </span>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {runId !== undefined && (
          <span>{isString(runStatus) ? formatRunStatusForUi(runStatus) : "Run status unknown"}</span>
        )}
        {isString(sha) && sha !== "" && (
          <span className="inline-flex items-center gap-1 font-mono">
            <GitCommitHorizontal className="size-3.5" aria-hidden="true" />
            {commit === null ? (
              sha.slice(0, 8)
            ) : (
              <a href={commit} target="_blank" rel="noreferrer" className="text-primary hover:underline" title={sha}>
                {sha.slice(0, 8)}
              </a>
            )}
          </span>
        )}
      </div>
    </div>
  );
}

function VersionInfo({ item, current }: Readonly<{ item: StateItem; current: boolean }>): React.JSX.Element {
  const attrs = item.attributes;
  const count = attrs["resource-count"];
  const lineage = attrs["lineage"];
  const summary = attrs["summary-status"];
  return (
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-semibold tabular-nums">{stateSerial(attrs["serial"])}</h3>
        {current ? (
          <Badge variant="info">Current</Badge>
        ) : (
          <span className="text-xs text-muted-foreground">
            {attrs["intermediate"] === true ? "Intermediate" : stateStatus(attrs["status"])}
          </span>
        )}
        <span title={item.id} className="font-mono text-xs text-muted-foreground">
          {shortStateId(item.id)}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="tabular-nums">{formatDate(attrs["created-at"])}</span>
        {isNumber(count) && (
          <span>
            {count} {count === 1 ? "resource" : "resources"}
          </span>
        )}
        {isString(summary) && summary !== "ready" && summary !== "opaque" && (
          <span>Summary {stateStatus(summary).toLowerCase()}</span>
        )}
        <span title={isString(lineage) ? lineage : undefined}>Lineage {stateLineage(lineage)}</span>
      </div>
    </div>
  );
}

type ActionProps = Readonly<{
  item: StateItem;
  loadingStateId: string | null;
  canRollback: boolean;
  writing: boolean;
  onView: (item: StateItem) => void;
  onDownload: (item: StateItem) => void;
  onRollback: (item: StateItem) => void;
}>;

function StateActions({
  item,
  loadingStateId,
  canRollback,
  writing,
  onView,
  onDownload,
  onRollback,
}: ActionProps): React.JSX.Element {
  const encrypted = item.attributes["state-representation"] === "opentofu-encrypted";
  const status = item.attributes["status"];
  const unavailable =
    isString(status) && ["backing_data_soft_deleted", "backing_data_permanently_deleted", "discarded"].includes(status);
  if (unavailable)
    return (
      <p className="text-xs text-muted-foreground @2xl/history:col-start-2 @2xl/history:row-span-2 @2xl/history:row-start-1 @4xl/history:col-start-3 @4xl/history:row-span-1">
        State data unavailable
      </p>
    );
  return (
    <>
      <div
        className="flex flex-wrap items-center gap-1 @max-sm/history:[&_button]:h-10 @max-sm/history:[&_button]:px-1.5 @max-sm/history:[&_svg]:hidden @2xl/history:col-start-2 @2xl/history:row-span-2 @2xl/history:row-start-1 @4xl/history:col-start-3 @4xl/history:row-span-1"
        role="group"
        aria-label={`Actions for state ${stateSerial(item.attributes["serial"])}`}
      >
        <Button
          variant="outline"
          size="sm"
          disabled={loadingStateId !== null || encrypted}
          onClick={(): void => {
            onView(item);
          }}
        >
          <Eye className="size-3.5" aria-hidden="true" />
          {loadingStateId === item.id ? "Loading…" : "View JSON"}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          title="Download raw state"
          aria-label="Download raw state"
          aria-describedby="state-download-warning"
          onClick={(): void => {
            onDownload(item);
          }}
        >
          <Download className="size-3.5" aria-hidden="true" />
          Download
        </Button>
        {canRollback && (
          <Button
            variant="ghost"
            size="sm"
            disabled={writing || encrypted || !finalized(item)}
            title="Rollback as new current"
            aria-label="Rollback as new current"
            onClick={(): void => {
              onRollback(item);
            }}
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            Rollback
          </Button>
        )}
      </div>
      {encrypted && (
        <p className="col-span-full text-xs text-muted-foreground">
          Client-encrypted state: structured inspection is unavailable. Keep the client keys with your recovery copy.
        </p>
      )}
    </>
  );
}

function previewText(payload: unknown): string {
  if (payload == null || payload === "") throw new Error("This version has no state payload.");
  if (!isString(payload)) return JSON.stringify(payload, null, 2);
  // Large or malformed files stay raw. Avoid ballooning memory with a second copy.
  if (payload.length > 1_000_000) return payload;
  try {
    const parsed: unknown = JSON.parse(payload, (_key: string, value: unknown): unknown => {
      if (isNumber(value) && !Number.isSafeInteger(value)) throw new Error("Preserve raw numeric values");
      return value;
    });
    return JSON.stringify(parsed, null, 2);
  } catch {
    return payload;
  }
}

function isClientRejection(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}

type StateWrite = "upload" | "rollback";
type WriteFailure = Readonly<{ operation: StateWrite; error: unknown }>;

function WriteErrorPanel({
  failure,
  workspaceId,
  onRetry,
}: Readonly<{
  failure: WriteFailure | null;
  workspaceId: string;
  onRetry: () => void;
}>): React.JSX.Element | null {
  if (failure === null) return null;
  const { operation, error } = failure;
  const action = operation === "upload" ? "State upload" : "State promotion";
  return (
    <ErrorPanel
      title={isClientRejection(error) ? `${action} was rejected` : `${action} needs reconciliation`}
      message={
        isClientRejection(error)
          ? `${error.message} No state change was committed.`
          : "The server did not confirm whether the state changed. Refresh state history before trying again."
      }
      error={error}
      retryLabel="Refresh state history"
      onRetry={onRetry}
      diagnosticContext={{ screen: "state-history", workspaceId, operation }}
    />
  );
}

function markerSummary(markers: StateMarkers): string {
  return `serial ${markers.serial ?? "unknown"} · Lineage ${markers.lineage ?? "unknown"}`;
}

function uploadDescriptionContent(
  pending: PendingStateUpload | null,
  latest: StateMarkers | undefined,
  target: string,
): React.ReactNode {
  if (pending === null) return null;
  const { serial, lineage } = latest ?? stateMarkers(undefined);
  const unexpectedSerial = serial !== null && pending.serial !== null && pending.serial !== serial + 1;
  const mismatch = lineage !== null && pending.lineage !== null && pending.lineage !== lineage;
  return (
    <span className="block space-y-2 [overflow-wrap:anywhere]">
      <span className="block">
        Upload <strong>{pending.fileName}</strong> as the latest state of <strong>{target}</strong>. You must hold the
        workspace lock.
      </span>
      <span className="block">File {markerSummary(pending)}</span>
      {(pending.serial === null || pending.lineage === null) && (
        <span className="block font-medium text-warning-text">
          This file could not be verified locally. Check the source and workspace before uploading.
        </span>
      )}
      {latest !== undefined && <span className="block">Last saved {markerSummary(latest)}</span>}
      {unexpectedSerial && (
        <span className="block font-medium text-destructive">
          The next serial in this history is {serial + 1}. Check the file or refresh the history before uploading.
        </span>
      )}
      {mismatch && (
        <span className="block font-medium text-destructive">
          The lineage does not match the last saved state. Check the workspace and file before uploading.
        </span>
      )}
    </span>
  );
}

function stateLineage(value: unknown): string {
  return isString(value) && value !== "" ? shortStateId(value) : "unknown";
}

type StateTask = "reading" | StateWrite | null;

type PageControls = Readonly<{
  result: StatePage | undefined;
  busy: boolean;
  refresh: (page: number) => void;
}>;

function HistoryPages({ result, busy, refresh }: PageControls): React.JSX.Element | null {
  if (result === undefined || (result.page === 1 && result.next === null)) return null;
  return (
    <nav aria-label="State history pages" className="flex items-center gap-1">
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Newer versions"
        title="Newer versions"
        disabled={busy || result.page === 1}
        onClick={(): void => {
          refresh(result.page - 1);
        }}
      >
        <ChevronLeft aria-hidden="true" />
      </Button>
      <span className="flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground" aria-live="polite">
        <span className="@max-sm/history:sr-only">Page</span>
        {result.pages !== null && result.pages > 3 ? (
          <Input
            key={result.page}
            type="number"
            inputMode="numeric"
            enterKeyHint="go"
            aria-label="Jump to history page"
            title="Enter a page number and press Enter"
            defaultValue={result.page}
            min={1}
            max={result.pages}
            disabled={busy}
            className="h-8 w-14 px-1 text-center text-xs sm:text-xs"
            onFocus={(event): void => {
              event.currentTarget.select();
            }}
            onBlur={(event): void => {
              event.currentTarget.value = String(result.page);
            }}
            onKeyDown={(event): void => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              const page = event.currentTarget.valueAsNumber;
              if (Number.isSafeInteger(page) && event.currentTarget.reportValidity() && page !== result.page) {
                refresh(page);
              }
            }}
          />
        ) : (
          result.page
        )}
        {result.pages !== null && ` of ${result.pages}`}
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Older versions"
        title="Older versions"
        disabled={busy || result.next === null}
        onClick={(): void => {
          if (result.next !== null) refresh(result.next);
        }}
      >
        <ChevronRight aria-hidden="true" />
      </Button>
    </nav>
  );
}

function HistoryHeader({
  result,
  busy,
  refresh,
  canUpload,
  task,
  onUpload,
}: PageControls &
  Readonly<{
    canUpload: boolean;
    task: StateTask;
    onUpload: (event: React.ChangeEvent<HTMLInputElement>) => Promise<void>;
  }>): React.JSX.Element {
  const fileInputRef = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b px-(--card-spacing) pb-4">
      <div className="space-y-1">
        <h2 className="font-heading text-base font-semibold">State version history</h2>
        <p id="state-download-warning" className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
          Raw downloads may contain secrets.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <HistoryPages result={result} busy={busy} refresh={refresh} />
        {canUpload && (
          <>
            <input
              ref={fileInputRef}
              name="state-upload"
              className="hidden"
              type="file"
              accept=".tfstate,.json,application/json"
              aria-label="Upload Terraform/OpenTofu state"
              onChange={(event): void => {
                void onUpload(event);
              }}
            />
            <Button
              variant="outline"
              className="@max-sm/history:px-2 @max-sm/history:text-xs"
              disabled={busy || result === undefined}
              onClick={(): void => {
                fileInputRef.current?.click();
              }}
            >
              {task === "upload" || task === "reading" ? (
                <Spinner className="size-4" />
              ) : (
                <Upload className="size-4" aria-hidden="true" />
              )}
              {task === "upload" ? "Uploading…" : task === "reading" ? "Reading…" : "Upload state"}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

function HistoryList({
  workspaceId,
  orgName,
  workspaceName,
  loadState,
  requestedPage,
  refresh,
  ...actions
}: StateHistoryProps &
  Omit<ActionProps, "item"> &
  Readonly<{
    loadState: LoadState;
    requestedPage: number;
    refresh: (page?: number) => void;
  }>): React.JSX.Element {
  const { result, loading, error } = loadState;
  // History is ordered by descending serial. Only page one can identify the
  // current state, which excludes temporary snapshots and discarded records.
  const currentId =
    result?.page === 1
      ? result.states.find((state): boolean => finalized(state) && state.attributes["intermediate"] === false)?.id
      : undefined;

  return (
    <>
      {loading && result === undefined && (
        <TableSkeleton rows={4} cols={3} label="Loading state versions" className="py-2" />
      )}
      {error !== undefined && (
        <ErrorPanel
          title={
            result === undefined ? "Could not load state version history" : "Could not refresh state version history"
          }
          error={error}
          retryLabel="Try again"
          onRetry={(): void => {
            refresh(requestedPage);
          }}
          diagnosticContext={{ screen: "state-history", workspaceId, operation: "refresh" }}
          className="m-4"
        />
      )}
      {loading && result !== undefined && (
        <div role="status" className="px-5 py-2 text-xs text-muted-foreground">
          Loading state versions…
        </div>
      )}
      {result?.states.length === 0 &&
        (result.page === 1 ? (
          <EmptyState
            compact
            headingLevel="h3"
            title="No state versions recorded yet."
            description="State versions appear after an apply or a state upload."
            docsHref="/app/docs/state"
          />
        ) : (
          <Button
            variant="link"
            className="my-3 self-center"
            onClick={(): void => {
              refresh();
            }}
          >
            Return to latest versions
          </Button>
        ))}
      {result !== undefined && result.states.length > 0 && (
        <ol
          aria-label="State versions"
          className="grid divide-y gap-x-4 @2xl/history:grid-cols-[minmax(0,1fr)_auto] @4xl/history:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto]"
          aria-busy={loading}
        >
          {result.states.map(
            (item): React.JSX.Element => (
              <li
                key={item.id}
                className="relative col-span-full grid min-w-0 grid-cols-subgrid items-center gap-y-2 py-4 pr-4 pl-10 before:absolute before:inset-y-0 before:left-[1.3rem] before:w-px before:bg-border first:before:top-6 last:before:bottom-auto last:before:h-6 only:before:hidden"
              >
                <span
                  aria-hidden="true"
                  className={`absolute left-4 top-6 size-2.5 rounded-full ${item.id === currentId ? "bg-primary ring-4 ring-primary/10" : "border-2 border-muted-foreground/60 bg-card"}`}
                />
                <VersionInfo item={item} current={item.id === currentId} />
                <StateSource item={item} orgName={orgName} workspaceName={workspaceName} />
                <StateActions item={item} {...actions} />
              </li>
            ),
          )}
        </ol>
      )}
    </>
  );
}

// A workspace switch must discard pending files, confirmations and any open JSON.
export function StateHistory(props: StateHistoryProps): React.JSX.Element {
  return <WorkspaceHistory key={props.workspaceId} {...props} />;
}

function WorkspaceHistory({
  workspaceId,
  orgName,
  workspaceName,
  canUpload = true,
  canRollback = false,
}: StateHistoryProps): React.JSX.Element {
  const [loadState, setLoadState] = useState<LoadState>({ loading: true });
  const [request, setRequest] = useState({ page: 1 });
  const [selectedState, setSelectedState] = useState<{ version: string; text: string } | null>(null);
  const [loadingStateId, setLoadingStateId] = useState<string | null>(null);
  const [task, setTask] = useState<StateTask>(null);
  const [pendingRollback, setPendingRollback] = useState<StateItem | null>(null);
  const [writeError, setWriteError] = useState<WriteFailure | null>(null);
  const [pendingUpload, setPendingUpload] = useState<PendingStateUpload | null>(null);
  const target =
    orgName === undefined ? (workspaceName ?? workspaceId) : `${orgName} / ${workspaceName ?? workspaceId}`;
  const { result, latest, loading } = loadState;
  const busy = task !== null || loading || loadingStateId !== null;
  const uncertain = writeError !== null && !isClientRejection(writeError.error);

  useEffect((): (() => void) => {
    const controller = new AbortController();
    void loadPage(workspaceId, request.page, controller.signal)
      .then((page): void => {
        if (controller.signal.aborted) return;
        if (page.page === 1) setWriteError(null);
        // The upload endpoint compares against the latest finalized serial (including
        // intermediate records). A page of older results cannot replace that baseline.
        setLoadState(
          (previous): LoadState => ({
            loading: false,
            result: page,
            latest: page.page === 1 ? latestFinalizedMarkers(page) : previous.latest,
          }),
        );
      })
      .catch((error: unknown): void => {
        if (controller.signal.aborted) return;
        setLoadState((current): LoadState => ({ ...current, loading: false, error }));
      });
    return (): void => {
      controller.abort();
    };
  }, [request, workspaceId]);

  function refresh(page = 1): void {
    setLoadState((previous): LoadState => ({ ...previous, loading: true, error: undefined }));
    setRequest({ page });
  }

  function addVersion(item: StateItem | undefined): void {
    if (item === undefined || result?.page !== 1 || result.next !== null) {
      refresh();
      return;
    }
    setLoadState({
      loading: false,
      result: { ...result, states: [item, ...result.states] },
      latest: stateMarkers(item.attributes),
    });
  }

  const handleViewJson = async (item: StateItem): Promise<void> => {
    setLoadingStateId(item.id);
    try {
      const payload =
        item.attributes["state"] ??
        (await fetchApi<{ data?: { attributes?: JsonObject } }>(`/state-versions/${encodeURIComponent(item.id)}`)).data
          ?.attributes?.["state"];
      setSelectedState({ version: stateSerial(item.attributes["serial"]), text: previewText(payload) });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to load state version JSON";
      toast.add({ title: "Could not load state", description: msg, type: "error" });
    } finally {
      setLoadingStateId(null);
    }
  };

  const handleDownload = async (s: StateItem): Promise<void> => {
    try {
      const blob = await fetchApiBlob(`/state-versions/${encodeURIComponent(s.id)}/download`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const serial = isNumber(s.attributes["serial"]) ? s.attributes["serial"] : "unknown";
      a.download = `terraform-state-v${serial}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast.add({ title: "State downloaded", type: "success" });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to download state version";
      toast.add({ title: "Could not download state", description: msg, type: "error" });
    }
  };

  const handleUpload = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (file === undefined) return;
    if (file.size > 100 * 1024 * 1024) {
      toast.add({ title: "State file exceeds the 100 MiB limit", type: "error" });
      return;
    }
    setTask("reading");
    try {
      setPendingUpload(inspectUpload(file.name, await file.text()));
    } catch {
      toast.add({
        title: "Could not read state file",
        description: "Check that the file is accessible and try again.",
        type: "error",
      });
    } finally {
      setTask(null);
    }
  };

  const performWrite = async (operation: StateWrite): Promise<void> => {
    if (busy || uncertain) return;
    let path: string;
    let body: string | null = null;
    if (operation === "upload") {
      if (!canUpload || pendingUpload === null) return;
      path = `/workspaces/${encodeURIComponent(workspaceId)}/state-versions/upload`;
      body = pendingUpload.rawText;
      setPendingUpload(null);
    } else {
      if (!canRollback || pendingRollback === null) return;
      path = `/state-versions/${encodeURIComponent(pendingRollback.id)}/actions/rollback`;
      setPendingRollback(null);
    }
    setWriteError(null);
    setTask(operation);
    try {
      const response = await fetchApi<{ data?: StateItem }>(path, { method: "POST", body });
      addVersion(response.data);
      toast.add({
        title: operation === "upload" ? "State uploaded" : "State version promoted",
        description: "The selected state is now current. Review the next plan before applying.",
        type: "success",
      });
    } catch (error: unknown) {
      setWriteError({ operation, error });
    } finally {
      setTask(null);
    }
  };

  return (
    <Card className="@container/history gap-0 pb-0">
      <HistoryHeader
        result={result}
        busy={busy || uncertain}
        refresh={refresh}
        canUpload={canUpload}
        task={task}
        onUpload={handleUpload}
      />
      <WriteErrorPanel
        failure={writeError}
        workspaceId={workspaceId}
        onRetry={(): void => {
          refresh();
        }}
      />
      <HistoryList
        workspaceId={workspaceId}
        orgName={orgName}
        workspaceName={workspaceName}
        loadState={loadState}
        requestedPage={request.page}
        refresh={refresh}
        loadingStateId={loadingStateId}
        canRollback={canRollback}
        writing={busy || uncertain}
        onView={handleViewJson}
        onDownload={handleDownload}
        onRollback={setPendingRollback}
      />
      <Dialog
        open={selectedState !== null}
        onOpenChange={(open): void => {
          if (!open) setSelectedState(null);
        }}
      >
        <DialogContent className="max-w-3xl grid-rows-[auto_minmax(0,1fr)]">
          <DialogHeader className="min-w-0 pr-5">
            <DialogTitle>State {selectedState?.version} JSON</DialogTitle>
            <DialogDescription className="[overflow-wrap:anywhere]">
              {target} · This preview may contain secrets. Use the raw download for recovery.
            </DialogDescription>
          </DialogHeader>
          <pre
            tabIndex={0}
            role="region"
            aria-label="State JSON"
            className="max-h-[65dvh] min-w-0 overflow-auto rounded-md bg-code-background p-4 font-mono text-xs leading-relaxed text-code-foreground"
          >
            {selectedState?.text}
          </pre>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={canUpload && pendingUpload !== null}
        onOpenChange={(open): void => {
          if (!open) setPendingUpload(null);
        }}
        title="Upload state version?"
        description={uploadDescriptionContent(pendingUpload, latest, target)}
        confirmText="Upload state"
        confirmVariant="destructive"
        onConfirm={(): void => {
          void performWrite("upload");
        }}
      />
      <ConfirmDialog
        open={canRollback && pendingRollback !== null}
        onOpenChange={(open): void => {
          if (!open) setPendingRollback(null);
        }}
        title="Rollback this state as a new current version?"
        description={((): React.ReactNode => {
          if (pendingRollback === null) return null;
          const runId = pendingRollback.relationships?.run?.data?.id;
          return (
            <span className="block space-y-2 [overflow-wrap:anywhere]">
              <span className="block">
                Source version in <strong>{target}</strong> ·{" "}
                <strong>{stateSerial(pendingRollback.attributes["serial"])}</strong> ·{" "}
                {shortStateId(pendingRollback.id)}
              </span>
              <span className="block">
                Lineage: {stateLineage(pendingRollback.attributes["lineage"])} · Processing:{" "}
                {stateStatus(pendingRollback.attributes["summary-status"] ?? pendingRollback.attributes["status"])}
              </span>
              <span className="block">
                Created: {formatDate(pendingRollback.attributes["created-at"])} · Source run:{" "}
                {runId ?? "manual or imported"}
              </span>
              <span className="mt-2 block font-medium text-foreground">
                This creates a new current state version with a new serial. It does not change cloud resources. Review
                the next plan before applying.
              </span>
              <span className="block">
                Promotion requires this workspace to be locked by you. Lock it before confirming.
              </span>
            </span>
          );
        })()}
        requireCheckbox="I understand that promotion changes the current state record and the next plan may propose infrastructure changes."
        confirmText="Rollback as new current"
        confirmVariant="destructive"
        loading={task === "rollback"}
        onConfirm={(): void => {
          void performWrite("rollback");
        }}
      />
    </Card>
  );
}
