import { memo, useEffect, useMemo, useState } from "react";
import { CheckCircle2, Clock, FileCode, XCircle } from "lucide-react";
import { ApiError } from "../lib/api";
import { loadPlanArtifact, type PlanJson } from "../lib/plan-artifact";
import { Spinner } from "./ui/spinner";
import { Badge } from "./ui/badge";
import { ResourceRow } from "./PlanOutput";
import { ResourcePager } from "./ResourcePager";
import { ResourceFilter } from "./OperationFilterDropdown";
import {
  APPLY_OPERATION_OPTIONS,
  DEFAULT_APPLY_OPS,
  countOperations,
  operationForResource,
  resourceMatches,
  type Operation,
  type OperationCounts,
  type ResourceChange,
} from "../lib/plan-operations";
import { isNumber, isRecord, isString } from "../lib/type-guards";

// Reads are data-source refreshes, not real changes: they never execute
// during an apply, so they are excluded from the apply resource list and
// from the operation filter entirely.
type ExecutionState =
  | "unknown"
  | "pending"
  | "creating"
  | "created"
  | "modifying"
  | "modified"
  | "destroying"
  | "destroyed"
  | "replacing"
  | "replaced"
  | "importing"
  | "imported"
  | "moving"
  | "moved"
  | "removing"
  | "removed"
  | "failed";

type ResourceExecutionProgress = {
  state: ExecutionState;
  elapsed?: string | undefined;
  resourceId?: string | undefined;
};

type ResourceExecutionInfo = ResourceExecutionProgress & {
  deposed?: ReadonlyMap<string, ResourceExecutionProgress>;
};

const APPLY_PROGRESS = /\[(?:id=(.*), )?([^\]]+) elapsed\]/;

type LoadState =
  | Readonly<{ kind: "loading" }>
  | Readonly<{ kind: "unavailable" }>
  | Readonly<{ kind: "error"; message: string }>
  | Readonly<{ kind: "ready"; plan: PlanJson }>;

const EXECUTION_STATES: Partial<Record<Operation, readonly [ExecutionState, ExecutionState]>> = {
  create: ["creating", "created"],
  update: ["modifying", "modified"],
  delete: ["destroying", "destroyed"],
  replace: ["replacing", "replaced"],
  import: ["importing", "imported"],
  move: ["moving", "moved"],
  remove: ["removing", "removed"],
};

function initialState(resource: ResourceChange, completed: boolean): ExecutionState {
  if (!completed) return "pending";
  return EXECUTION_STATES[operationForResource(resource)]?.[1] ?? "unknown";
}

function seedExecMap(
  resources: readonly ResourceChange[],
  applyFinished: boolean,
  applyFailed: boolean,
): Map<string, ResourceExecutionInfo> {
  const map = new Map<string, ResourceExecutionInfo>();
  for (const resource of resources) {
    // An explicit previous instance can share an address with the current one.
    // Its final state must never replace the current resource's outcome.
    if (resource.deposed !== undefined && map.has(resource.address)) continue;
    map.set(resource.address, { state: initialState(resource, applyFinished && !applyFailed) });
  }
  return map;
}

function hookState(action: unknown, completed: boolean): ExecutionState {
  const op = action === "forget" ? "remove" : action;
  if (!isString(op)) return "unknown";
  const operation = APPLY_OPERATION_OPTIONS.find((candidate): boolean => candidate === op);
  return operation === undefined ? "unknown" : (EXECUTION_STATES[operation]?.[completed ? 1 : 0] ?? "unknown");
}

function applyJsonLineToMap(map: Map<string, ResourceExecutionInfo>, line: string): boolean {
  try {
    const json: unknown = JSON.parse(line);
    if (!isRecord(json) || !isRecord(json["hook"])) return true;
    const hook = json["hook"];
    const resource = hook["resource"];
    const addr = isRecord(resource) ? resource["addr"] : undefined;
    if (!isString(addr) || !map.has(addr)) return true;
    const type = json["type"];
    if (type === "apply_start") {
      map.set(addr, { state: hookState(hook["action"], false) });
    } else if (type === "apply_progress") {
      const current = map.get(addr);
      const rawElapsed = hook["elapsed_seconds"];
      const elapsed = isNumber(rawElapsed) ? `${rawElapsed}s` : undefined;
      if (current !== undefined) {
        map.set(addr, { ...current, elapsed });
      }
    } else if (type === "apply_complete") {
      const id = hook["id_value"];
      map.set(addr, { state: hookState(hook["action"], true), resourceId: isString(id) ? id : undefined });
    } else if (type === "apply_errored") {
      map.set(addr, { state: "failed" });
    }
    return true;
  } catch {
    return false;
  }
}

function applyCreationLine(map: Map<string, ResourceExecutionInfo>, address: string, line: string): boolean {
  if (line.includes(": Creating...")) {
    map.set(address, { state: "creating" });
    return true;
  }
  if (line.includes(": Creation complete after")) {
    const match = /Creation complete after ([^[\s]+)/.exec(line);
    const idMatch = /\[id=([^\]]+)\]/.exec(line);
    map.set(address, { state: "created", elapsed: match?.[1], resourceId: idMatch?.[1] });
    return true;
  }
  if (line.includes(": Still creating...")) {
    const match = APPLY_PROGRESS.exec(line);
    map.set(address, { state: "creating", elapsed: match?.[2] });
    return true;
  }
  return false;
}

function applyModificationLine(map: Map<string, ResourceExecutionInfo>, address: string, line: string): boolean {
  if (line.includes(": Modifying...")) {
    map.set(address, { state: "modifying" });
    return true;
  }
  if (line.includes(": Modifications complete after")) {
    const match = /Modifications complete after ([^[\s]+)/.exec(line);
    map.set(address, { state: "modified", elapsed: match?.[1] });
    return true;
  }
  if (line.includes(": Still modifying...")) {
    const match = APPLY_PROGRESS.exec(line);
    map.set(address, { state: "modifying", elapsed: match?.[2] });
    return true;
  }
  return false;
}

function applyDestructionLine(map: Map<string, ResourceExecutionInfo>, address: string, line: string): boolean {
  if (line.includes(": Destroying...")) {
    map.set(address, { state: "destroying", resourceId: /\[id=([^\]]+)\]/.exec(line)?.[1] });
    return true;
  }
  if (line.includes(": Destruction complete after")) {
    const match = /Destruction complete after ([^[\s]+)/.exec(line);
    map.set(address, { state: "destroyed", elapsed: match?.[1] });
    return true;
  }
  if (line.includes(": Still destroying...")) {
    const match = APPLY_PROGRESS.exec(line);
    const current = map.get(address);
    map.set(address, {
      state: "destroying",
      elapsed: match?.[2],
      resourceId: match?.[1] ?? current?.resourceId,
    });
    return true;
  }
  return false;
}

function applyErrorLine(map: Map<string, ResourceExecutionInfo>, address: string, line: string): boolean {
  if (line.includes(": Error") || line.includes("Error: ")) {
    map.set(address, { state: "failed" });
    return true;
  }
  return false;
}

function deposedProgressKey(
  explicitKey: string | undefined,
  progress: string,
  current: Readonly<ResourceExecutionProgress> | undefined,
  instances: ReadonlyMap<string, Readonly<ResourceExecutionProgress>> | undefined,
): string | undefined | null {
  if (explicitKey !== undefined || !progress.startsWith(": Still destroying...") || instances === undefined)
    return explicitKey;
  // Periodic updates omit the deposed suffix. Use the ID captured at the
  // destruction start, and skip updates that could belong to multiple objects.
  const candidates: { key: string | undefined; execution: Readonly<ResourceExecutionProgress> }[] = [];
  if (current?.state === "destroying") candidates.push({ key: undefined, execution: current });
  for (const [key, execution] of instances) {
    if (execution.state === "destroying") candidates.push({ key, execution });
  }
  if (candidates.length === 0) return undefined;
  const resourceId = APPLY_PROGRESS.exec(progress)?.[1];
  const matches = candidates.filter(
    ({ execution }): boolean =>
      resourceId === undefined || execution.resourceId === undefined || execution.resourceId === resourceId,
  );
  return matches.length === 1 ? matches[0]?.key : null;
}

function applyTextLineToMap(
  map: Map<string, ResourceExecutionInfo>,
  line: string,
  deposed: Map<string, Map<string, ResourceExecutionInfo>>,
): void {
  // Match the address once, rather than scanning every planned resource for
  // every line. Quoted instance keys can contain colons and escaped quotes;
  // only the colon outside those keys separates the address from progress.
  const fullAddress = /^((?:[^":]|"(?:\\.|[^"\\])*")+): /.exec(line)?.[1];
  if (fullAddress === undefined) return;
  const suffix = /^(.*) \(deposed object ([0-9a-f]{8})\)$/.exec(fullAddress);
  const address = suffix?.[1] ?? fullAddress;
  if (!map.has(address)) return;
  let target = map;
  let key = address;
  const progress = line.slice(fullAddress.length);
  const deposedKey = deposedProgressKey(suffix?.[2], progress, map.get(address), deposed.get(address));
  if (deposedKey === null) return;
  if (deposedKey !== undefined) {
    key = deposedKey;
    let instances = deposed.get(address);
    if (instances === undefined) {
      instances = new Map();
      deposed.set(address, instances);
    }
    target = instances;
  }
  if (applyCreationLine(target, key, progress)) return;
  if (applyModificationLine(target, key, progress)) return;
  if (applyDestructionLine(target, key, progress)) return;
  applyErrorLine(target, key, progress);
}

function isInProgress(state: ExecutionState): boolean {
  return ["creating", "modifying", "destroying", "replacing", "importing", "moving", "removing"].includes(state);
}

function markInterruptedFailed(map: Map<string, ResourceExecutionInfo>, applyFailed: boolean): void {
  if (!applyFailed) return;
  for (const [address, current] of map.entries()) {
    if (isInProgress(current.state)) {
      map.set(address, { state: "failed" });
    }
  }
}

function updateExecutions(
  logs: string,
  map: Map<string, ResourceExecutionInfo>,
  applyFailed: boolean,
): Map<string, ResourceExecutionInfo> {
  // Old replacement instances can still be destroying after the new one is
  // created. Keep their lifecycle separate so cleanup cannot overwrite it.
  const deposed = new Map<string, Map<string, ResourceExecutionInfo>>();

  if (logs === "" || map.size === 0) return map;

  for (const [address, execution] of map) {
    if (execution.deposed !== undefined) deposed.set(address, new Map(execution.deposed));
  }
  // Avoid allocating a second array of every line of a large apply log.
  let start = 0;
  while (start < logs.length) {
    const end = logs.indexOf("\n", start);
    const line = logs.slice(start, end === -1 ? logs.length : end).trim();
    start = end === -1 ? logs.length : end + 1;
    if (line.startsWith("{") && applyJsonLineToMap(map, line)) continue;
    if (line.includes(": ")) applyTextLineToMap(map, line, deposed);
  }

  markInterruptedFailed(map, applyFailed);
  for (const [address, instances] of deposed) {
    markInterruptedFailed(instances, applyFailed);
    const execution = map.get(address);
    if (execution !== undefined) map.set(address, { ...execution, deposed: instances });
  }

  return map;
}

// Keep one immutable snapshot per mounted plan and status. A tail can be
// replaced, truncated or split mid-line. Reuse it only on an exact append
// at a line boundary, otherwise replay the new snapshot from scratch.
function executionReader(
  resources: readonly ResourceChange[],
  finished: boolean,
  failed: boolean,
): (logs: string) => ReadonlyMap<string, ResourceExecutionInfo> {
  let previousLogs = "";
  let previous: Map<string, ResourceExecutionInfo> | undefined;
  return (logs): ReadonlyMap<string, ResourceExecutionInfo> => {
    if (previous !== undefined && logs === previousLogs) return previous;
    const append =
      previous !== undefined &&
      !failed &&
      (previousLogs.endsWith("\n") || logs[previousLogs.length] === "\n") &&
      logs.startsWith(previousLogs);
    const next = append
      ? updateExecutions(logs.slice(previousLogs.length), new Map(previous), failed)
      : updateExecutions(logs, seedExecMap(resources, finished, failed), failed);
    previousLogs = logs;
    previous = next;
    return next;
  };
}

function ExecutionBadge({ execution }: Readonly<{ execution: ResourceExecutionProgress }>): React.JSX.Element {
  const { state, elapsed } = execution;

  if (state === "unknown") {
    return (
      <Badge variant="outline" className="text-muted-foreground">
        Unknown
      </Badge>
    );
  }

  if (state === "pending") {
    return (
      <Badge variant="secondary" className="gap-1 font-medium text-muted-foreground">
        <Clock className="size-3 text-muted-foreground/70" />
        Pending
      </Badge>
    );
  }

  if (isInProgress(state)) {
    return (
      <Badge variant="info" className="gap-1.5 font-medium">
        <Spinner className="size-3 text-primary" />
        <span className="capitalize">{state}…</span>
        {elapsed !== undefined && <span className="font-mono text-2xs text-primary">[{elapsed}]</span>}
      </Badge>
    );
  }

  if (state === "failed") {
    return (
      <Badge variant="destructive" className="gap-1">
        <XCircle className="size-3 text-destructive" />
        Failed
      </Badge>
    );
  }

  return (
    <Badge variant="success" className="gap-1 font-medium">
      <CheckCircle2 className="size-3 text-success" />
      <span className="capitalize">{state}</span>
      {elapsed !== undefined && <span className="font-mono text-2xs text-success-text">({elapsed})</span>}
    </Badge>
  );
}

const ApplyResourceRow = memo(function ApplyResourceRow({
  resource,
  execution,
  plannedPrevious,
  completed,
}: Readonly<{
  resource: ResourceChange;
  execution: ResourceExecutionInfo;
  plannedPrevious: ReadonlySet<string>;
  completed: boolean;
}>): React.JSX.Element {
  const previous = resource.deposed;
  // A cleanup with its own plan row belongs only there. Other cleanup
  // events are listed under the replacement that triggered them.
  const cleanup: [string, ResourceExecutionProgress][] =
    previous === undefined
      ? Array.from(execution.deposed ?? []).filter(
          ([key]): boolean => !plannedPrevious.has(`${resource.address}:${key}`),
        )
      : [[previous, execution.deposed?.get(previous) ?? { state: initialState(resource, completed) }]];

  return (
    <ResourceRow
      resource={resource}
      label={`Apply details for ${resource.address}${previous === undefined ? "" : ` (deposed object ${previous})`}`}
      trailing={
        <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5 pb-2 pl-16 @md/resource:pt-2 @md/resource:w-auto @md/resource:flex-col @md/resource:items-end @md/resource:pl-0">
          {previous === undefined && <ExecutionBadge execution={execution} />}
          {cleanup.map(
            ([key, progress]): React.JSX.Element => (
              <span
                key={key}
                role="group"
                aria-label={`Cleanup of deposed object ${key}`}
                className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground @md/resource:flex-col @md/resource:items-end @2xl/resource:flex-row @2xl/resource:items-center"
              >
                <span>
                  Previous object <code>{key}</code>
                </span>
                <ExecutionBadge execution={progress} />
              </span>
            ),
          )}
        </div>
      }
    />
  );
});

type ApplyOutputProps = Readonly<{
  runId: string;
  status: string;
  applyStatus: string;
  applyLogs: string;
}>;

export function ApplyOutput(props: ApplyOutputProps): React.JSX.Element {
  return <ApplySession key={props.runId} {...props} />;
}

function ApplySession({ runId, status, applyStatus, applyLogs }: ApplyOutputProps): React.JSX.Element {
  const [loadState, setLoadState] = useState<LoadState>({ kind: "loading" });
  const [retry, setRetry] = useState(0);
  const [search, setSearch] = useState("");
  const [selectedOps, setSelectedOps] = useState<ReadonlySet<Operation>>(DEFAULT_APPLY_OPS);

  useEffect((): (() => void) => {
    let cancelled = false;

    const load = async (): Promise<void> => {
      try {
        const data = await loadPlanArtifact(runId);
        if (cancelled) return;
        if (data === null) {
          // A 204 has no structured plan payload; keep the apply log fallback
          // visible instead of treating null as a plan object.
          setLoadState({ kind: "unavailable" });
          return;
        }
        setLoadState({ kind: "ready", plan: data });
      } catch (reason: unknown) {
        if (cancelled) return;
        setLoadState({
          kind: "error",
          message:
            reason instanceof ApiError && reason.status === 404
              ? "Plan data is unavailable for apply output."
              : "Failed to load apply output.",
        });
      }
    };

    void load();
    return (): void => {
      cancelled = true;
    };
  }, [runId, retry]);

  const changedResources = useMemo((): ResourceChange[] => {
    if (loadState.kind !== "ready") return [];
    return (loadState.plan.resource_changes ?? []).filter((resource): boolean => {
      const op = operationForResource(resource);
      return op !== "no-op" && op !== "read";
    });
  }, [loadState]);
  const plannedPrevious = useMemo((): ReadonlySet<string> => {
    const keys = new Set<string>();
    for (const resource of changedResources) {
      if (resource.deposed !== undefined) keys.add(`${resource.address}:${resource.deposed}`);
    }
    return keys;
  }, [changedResources]);
  const opCounts = useMemo((): OperationCounts => countOperations(changedResources), [changedResources]);
  const query = search.trim().toLocaleLowerCase();
  const filteredResources = useMemo(
    (): ResourceChange[] =>
      changedResources.filter((resource): boolean => resourceMatches(resource, selectedOps, query)),
    [changedResources, query, selectedOps],
  );
  const finished = applyStatus === "finished" || status === "applied";
  const failed = ["errored", "failed", "unreachable"].includes(applyStatus);
  const readExecutions = useMemo(
    (): ReturnType<typeof executionReader> => executionReader(changedResources, finished, failed),
    [changedResources, finished, failed],
  );

  if (loadState.kind === "loading") {
    return (
      <div
        role="status"
        className="flex items-center gap-2 border-t border-border px-5 py-4 text-sm text-muted-foreground"
      >
        <Spinner className="size-4" />
        Loading structured apply output…
      </div>
    );
  }

  if (loadState.kind === "error") {
    return (
      <div role="alert" className="border-t border-border bg-destructive/10 px-5 py-4">
        <p className="text-sm font-medium text-destructive">Could not load apply output</p>
        <p className="mt-1 text-xs text-destructive">{loadState.message}</p>
        <button
          type="button"
          className="mt-3 rounded border border-destructive/30 bg-background px-2.5 py-1 text-xs font-medium text-destructive hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(): void => {
            setLoadState({ kind: "loading" });
            setRetry((value): number => value + 1);
          }}
        >
          Try again
        </button>
      </div>
    );
  }

  if (loadState.kind !== "ready") {
    return (
      <div role="status" className="border-t border-border bg-muted px-5 py-4 text-xs text-muted-foreground">
        Apply view is unavailable. See raw apply logs below.
      </div>
    );
  }

  const planJson = loadState.plan;
  const execMap = readExecutions(applyLogs);

  return (
    <section aria-label="Apply output" className="@container/resources border-t border-border">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-3 sm:px-4">
        <div className="flex flex-wrap items-center gap-2">
          <FileCode className="size-4 text-muted-foreground" aria-hidden="true" />
          <span className="text-sm font-semibold text-foreground">Apply output</span>
          {applyStatus === "running" && (
            <Badge variant="info" className="gap-1 text-2xs">
              <Spinner className="size-3 text-primary" />
              Apply in progress
            </Badge>
          )}
        </div>
        <span className="text-xs text-muted-foreground">
          Terraform {planJson.terraform_version ?? "unknown"}
          {planJson.format_version !== undefined && ` · JSON ${planJson.format_version}`}
          <span className="ml-1.5 text-muted-foreground">
            · {changedResources.length} resource{changedResources.length === 1 ? "" : "s"}
          </span>
        </span>
      </div>

      <ResourceFilter
        phase="apply"
        query={search}
        onSearch={setSearch}
        count={filteredResources.length}
        total={changedResources.length}
        options={APPLY_OPERATION_OPTIONS}
        defaultOps={DEFAULT_APPLY_OPS}
        selectedOps={selectedOps}
        onChange={setSelectedOps}
        opCounts={opCounts}
      />

      {filteredResources.length === 0 ? (
        <p className="px-5 py-6 text-center text-sm text-muted-foreground">
          {changedResources.length === 0 ? "No resources to apply." : "No resources match these filters."}
        </p>
      ) : (
        <div role="group" aria-label={`Apply resource list, ${filteredResources.length} items`}>
          <ResourcePager items={filteredResources} label="Apply resources">
            {(resource): React.JSX.Element => {
              const exec = execMap.get(resource.address) ?? { state: "pending" };
              return (
                <ApplyResourceRow
                  key={`${resource.address}:${resource.deposed ?? ""}`}
                  resource={resource}
                  execution={exec}
                  completed={finished && !failed}
                  plannedPrevious={plannedPrevious}
                />
              );
            }}
          </ResourcePager>
        </div>
      )}
    </section>
  );
}
