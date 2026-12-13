import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Check, CheckCircle2, ChevronRight, Copy, FileCode } from "lucide-react";
import { ApiError } from "../lib/api";
import { loadPlanArtifact, type ActionInvocation, type PlanJson } from "../lib/plan-artifact";
import { Button } from "./ui/button";
import { ResourcePager } from "./ResourcePager";
import { ProviderIcon } from "./ProviderIcon";
import { useTerrenceEvent } from "../lib/event-provider";
import { Spinner } from "./ui/spinner";
import { ResourceFilter } from "./OperationFilterDropdown";
import {
  DEFAULT_SELECTED_OPS,
  countOperations,
  resourceMatches,
  OPERATION_OPTIONS,
  operationConfig,
  operationFor,
  operationForResource,
  type Change,
  type Operation,
  type OperationCounts,
  type ResourceChange,
} from "../lib/plan-operations";
import { isBoolean, isNumber, isRecord, isString } from "../lib/type-guards";
import { copyTextToClipboard } from "../lib/utils";

type LoadState =
  | Readonly<{ kind: "loading" }>
  | Readonly<{ kind: "waiting" }>
  | Readonly<{ kind: "unavailable" }>
  | Readonly<{ kind: "error"; message: string }>
  | Readonly<{ kind: "ready"; plan: PlanJson }>;

export type PlanOutputSummary = Readonly<{ actionCount: number; importCount: number }>;

// Degraded-mode cadence: plan readiness normally arrives over the SSE
// `plan.output.ready` event; this slow poll only covers a dead stream.
const DEGRADED_POLL_INTERVAL_MS = 30_000;
const PLAN_PENDING_STATUSES = new Set([
  "pending",
  "fetching",
  "fetching_completed",
  "pre_plan_running",
  "pre_plan_completed",
  "queuing",
  "plan_queued",
  "planning",
]);
const PLANLESS_TERMINAL_STATUSES = new Set([
  "canceled",
  "discarded",
  "errored",
  "failed",
  "force_canceled",
  "unreachable",
]);

function collectionKeys(values: readonly unknown[]): readonly (string | number)[] {
  const arrays = values.filter(Array.isArray);
  if (arrays.length > 0) {
    const length = Math.max(...arrays.map((value): number => value.length), 0);
    return Array.from({ length }, (_, index): number => index);
  }
  const keys = new Set<string>();
  for (const value of values) {
    if (isRecord(value)) {
      for (const key of Object.keys(value)) keys.add(key);
    }
  }
  return [...keys].sort((left, right): number => left.localeCompare(right));
}

function childValue(value: unknown, key: string | number): unknown {
  if (isNumber(key)) return Array.isArray(value) ? value[key] : undefined;
  return isRecord(value) ? value[key] : undefined;
}

function formatPath(path: readonly (string | number)[]): string {
  return path.reduce<string>(
    (value, step): string => (isNumber(step) ? `${value}[${step}]` : value === "" ? step : `${value}.${step}`),
    "",
  );
}

function formatValue(value: unknown): string {
  if (value === undefined) return "—";
  if (value === null) return "null";
  if (isString(value)) return JSON.stringify(value);
  if (isNumber(value) || isBoolean(value)) return String(value);
  return Array.isArray(value) ? "[…]" : "{…}";
}

type DiffNode =
  | Readonly<{
      kind: "leaf";
      key: string | number | null;
      path: string;
      before: unknown;
      after: unknown;
      unchanged: boolean;
      sensitive: boolean;
      unknown: boolean;
    }>
  | Readonly<{
      kind: "object" | "array";
      key: string | number | null;
      path: string;
      before: unknown;
      after: unknown;
      unchanged: boolean;
      added: boolean;
      removed: boolean;
      children: readonly DiffNode[];
    }>;

function buildDiffNode(
  key: string | number | null,
  path: string,
  before: unknown,
  after: unknown,
  beforeSensitive: unknown,
  afterSensitive: unknown,
  afterUnknown: unknown,
): DiffNode {
  const sensitive = beforeSensitive === true || afterSensitive === true;
  const unknown = afterUnknown === true;
  const values = [before, after, beforeSensitive, afterSensitive, afterUnknown];
  const array = values.some(Array.isArray);
  if (sensitive || unknown || (!array && !values.some(isRecord))) {
    // Don't descend into redacted objects. Only compare a protected subtree
    // as a whole, and never treat unknown values as unchanged nulls.
    const unchanged = !unknown && (before === after || (sensitive && JSON.stringify(before) === JSON.stringify(after)));
    return { kind: "leaf", key, path, before, after, unchanged, sensitive, unknown };
  }
  const children = collectionKeys(values).map(
    (childKey): DiffNode =>
      buildDiffNode(
        childKey,
        isNumber(childKey) ? `${path}[${childKey}]` : path === "" ? childKey : `${path}.${childKey}`,
        childValue(before, childKey),
        childValue(after, childKey),
        childValue(beforeSensitive, childKey),
        childValue(afterSensitive, childKey),
        childValue(afterUnknown, childKey),
      ),
  );
  return {
    kind: array ? "array" : "object",
    key,
    path,
    before,
    after,
    unchanged:
      Array.isArray(before) === Array.isArray(after) &&
      isRecord(before) === isRecord(after) &&
      children.every((child): boolean => child.unchanged),
    added: before === undefined || before === null,
    removed: after === undefined || after === null,
    children,
  };
}

function countHidden(node: DiffNode, context: Set<string>): number {
  if (node.kind !== "leaf") {
    return node.children.reduce((sum, child): number => sum + countHidden(child, context), 0);
  }
  if (!node.unchanged) return 0;
  if (!node.sensitive && (node.path === "id" || node.path === "name")) {
    context.add(node.path);
    return 0;
  }
  return 1;
}

type DiffLine = {
  depth: number;
  path: string;
  parts: readonly { text: string; cls: string }[];
  replacement: boolean;
};

function formatActionReason(reason: string): string {
  return reason.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
}

function semanticKeys<T>(values: readonly T[], identity: (value: T) => string): string[] {
  const occurrences = new Map<string, number>();
  return values.map((value): string => {
    const base = identity(value);
    const occurrence = occurrences.get(base) ?? 0;
    occurrences.set(base, occurrence + 1);
    return `${base}:${occurrence}`;
  });
}

type DiffMarker = "add" | "del" | "mod";
const diffMarkerClasses = {
  add: "text-success-text",
  del: "text-destructive",
  mod: "text-info-foreground",
};
const diffMarkerText = {
  add: "+",
  del: "-",
  mod: "~",
};

function diffMarkerFor(node: DiffNode, force: "add" | "del" | null): DiffMarker | null {
  if (force === "add") return "add";
  if (force === "del") return "del";
  if (node.unchanged) return null;
  if (node.kind === "leaf") {
    if (node.before === undefined) return "add";
    if (node.after === undefined) return "del";
    return "mod";
  }
  if (node.added) return "add";
  if (node.removed) return "del";
  return "mod";
}

function maxKeyWidth(children: readonly DiffNode[]): number {
  return children.reduce(
    (width: number, child: DiffNode): number => Math.max(width, child.key === null ? 0 : String(child.key).length),
    0,
  );
}

function padKeyText(key: string | number, width: number): string {
  const text = String(key);
  return text + " ".repeat(Math.max(0, width - text.length));
}

function emitArrayItemBlock(
  node: Extract<DiffNode, { kind: "object" | "array" }>,
  force: "add" | "del",
  context: ReadonlySet<string>,
  depth: number,
  forcesReplacement: (path: string) => boolean,
  lines: DiffLine[],
): void {
  const marker = force === "add" ? "add" : "del";
  const open = node.kind === "array" ? "[" : "{";
  const close = node.kind === "array" ? "]" : "}";
  lines.push({
    depth,
    path: node.path,
    parts: [{ text: `${diffMarkerText[marker]} ${open}`, cls: diffMarkerClasses[marker] }],
    replacement: forcesReplacement(node.path),
  });
  flattenChildNodes(
    node,
    context,
    force,
    depth + 1,
    forcesReplacement,
    lines,
    node.kind === "object" ? maxKeyWidth(node.children) : 0,
  );
  lines.push({
    depth,
    path: node.path,
    parts: [{ text: close, cls: "text-muted-foreground" }],
    replacement: false,
  });
}

function pushLeafReplacementLines(
  node: Extract<DiffNode, { kind: "leaf" }>,
  depth: number,
  forcesReplacement: (path: string) => boolean,
  lines: DiffLine[],
): void {
  lines.push({
    depth,
    path: node.path,
    parts: [
      { text: "- ", cls: diffMarkerClasses.del },
      { text: formatValue(node.before), cls: "text-foreground/85" },
      { text: ",", cls: "text-muted-foreground" },
    ],
    replacement: forcesReplacement(node.path),
  });
  lines.push({
    depth,
    path: node.path,
    parts: [
      { text: "+ ", cls: diffMarkerClasses.add },
      { text: formatValue(node.after), cls: "text-foreground/85" },
      { text: ",", cls: "text-muted-foreground" },
    ],
    replacement: forcesReplacement(node.path),
  });
}

function leafValueParts(
  node: Extract<DiffNode, { kind: "leaf" }>,
  marker: DiffMarker | null,
  keyText: string | null,
): { text: string; cls: string }[] {
  const parts: { text: string; cls: string }[] = [];
  if (marker !== null) parts.push({ text: `${diffMarkerText[marker]} `, cls: diffMarkerClasses[marker] });
  if (keyText !== null) {
    parts.push({ text: keyText, cls: "text-foreground" });
    parts.push({ text: " = ", cls: "text-muted-foreground" });
  }
  if (node.sensitive) {
    parts.push({ text: "Sensitive value", cls: "font-medium italic text-muted-foreground" });
  } else if (node.unknown) {
    parts.push({ text: "Known after apply", cls: "font-medium italic text-info-foreground" });
  } else if (marker === "mod") {
    parts.push({ text: formatValue(node.before), cls: "text-foreground/85" });
    parts.push({ text: " -> ", cls: "text-muted-foreground" });
    parts.push({ text: formatValue(node.after), cls: "text-foreground/85" });
  } else {
    parts.push({
      text: formatValue(marker === "del" ? node.before : node.after),
      cls: node.unchanged ? "text-muted-foreground" : "text-foreground/85",
    });
  }
  return parts;
}

function flattenLeafNode(
  node: Extract<DiffNode, { kind: "leaf" }>,
  context: ReadonlySet<string>,
  force: "add" | "del" | null,
  depth: number,
  keyText: string | null,
  inArray: boolean,
  forcesReplacement: (path: string) => boolean,
  lines: DiffLine[],
): void {
  if (node.unchanged && force === null && !context.has(node.path)) return;
  const marker = diffMarkerFor(node, force);
  if (inArray && marker === "mod" && !node.sensitive && !node.unknown) {
    pushLeafReplacementLines(node, depth, forcesReplacement, lines);
    return;
  }
  const parts = leafValueParts(node, marker, keyText);
  if (inArray) parts.push({ text: ",", cls: "text-muted-foreground" });
  lines.push({ depth, path: node.path, parts, replacement: forcesReplacement(node.path) });
}

function flattenChildNodes(
  node: Extract<DiffNode, { kind: "object" | "array" }>,
  context: ReadonlySet<string>,
  childForce: "add" | "del" | null,
  depth: number,
  forcesReplacement: (path: string) => boolean,
  lines: DiffLine[],
  width: number,
): void {
  for (const child of node.children) {
    flattenDiff(
      child,
      context,
      childForce,
      depth,
      node.kind === "object" && child.key !== null ? padKeyText(child.key, width) : null,
      node.kind === "array",
      forcesReplacement,
      lines,
    );
  }
}

function flattenArrayForcedNode(
  node: Extract<DiffNode, { kind: "object" | "array" }>,
  context: ReadonlySet<string>,
  force: "add" | "del" | null,
  marker: DiffMarker | null,
  childForce: "add" | "del" | null,
  depth: number,
  forcesReplacement: (path: string) => boolean,
  lines: DiffLine[],
): void {
  if (marker === "mod" && force === null) {
    emitArrayItemBlock(node, "del", context, depth, forcesReplacement, lines);
    emitArrayItemBlock(node, "add", context, depth, forcesReplacement, lines);
  } else {
    emitArrayItemBlock(node, childForce ?? "del", context, depth, forcesReplacement, lines);
  }
}

function flattenContainerChildren(
  node: Extract<DiffNode, { kind: "object" | "array" }>,
  context: ReadonlySet<string>,
  childForce: "add" | "del" | null,
  depth: number,
  childDepth: number,
  width: number,
  marker: DiffMarker | null,
  keyText: string | null,
  forcesReplacement: (path: string) => boolean,
  lines: DiffLine[],
): void {
  const open = node.kind === "array" ? "[" : "{";
  const close = node.kind === "array" ? "]" : "}";
  const keyedParts: { text: string; cls: string }[] = [];
  if (marker !== null) keyedParts.push({ text: `${diffMarkerText[marker]} `, cls: diffMarkerClasses[marker] });
  keyedParts.push({ text: keyText ?? "", cls: "text-foreground" });
  keyedParts.push({ text: ` = ${open}`, cls: "text-muted-foreground" });
  lines.push({ depth, path: node.path, parts: keyedParts, replacement: forcesReplacement(node.path) });
  flattenChildNodes(node, context, childForce, childDepth, forcesReplacement, lines, width);
  lines.push({ depth, path: node.path, parts: [{ text: close, cls: "text-muted-foreground" }], replacement: false });
}

function flattenContainerNode(
  node: Extract<DiffNode, { kind: "object" | "array" }>,
  context: ReadonlySet<string>,
  force: "add" | "del" | null,
  depth: number,
  keyText: string | null,
  inArray: boolean,
  forcesReplacement: (path: string) => boolean,
  lines: DiffLine[],
): void {
  const isRoot = node.key === null && keyText === null && !inArray;
  if (!isRoot && node.unchanged && force === null) return;
  const marker = diffMarkerFor(node, force);
  const childForce: "add" | "del" | null = force ?? (node.added ? "add" : node.removed ? "del" : null);
  const childDepth = depth + 1;
  const width = node.kind === "object" ? maxKeyWidth(node.children) : 0;

  if (isRoot) {
    flattenChildNodes(node, context, childForce, depth, forcesReplacement, lines, width);
    return;
  }

  if (inArray) {
    flattenArrayForcedNode(node, context, force, marker, childForce, depth, forcesReplacement, lines);
    return;
  }

  flattenContainerChildren(
    node,
    context,
    childForce,
    depth,
    childDepth,
    width,
    marker,
    keyText,
    forcesReplacement,
    lines,
  );
}

function flattenDiff(
  node: DiffNode,
  context: ReadonlySet<string>,
  force: "add" | "del" | null,
  depth: number,
  keyText: string | null,
  inArray: boolean,
  forcesReplacement: (path: string) => boolean,
  lines: DiffLine[],
): void {
  if (node.kind === "leaf") {
    flattenLeafNode(node, context, force, depth, keyText, inArray, forcesReplacement, lines);
    return;
  }

  flattenContainerNode(node, context, force, depth, keyText, inArray, forcesReplacement, lines);
}

export function AttributeDiff({
  change,
  address,
  type,
  name,
  actionReason,
}: Readonly<{
  change: Change;
  address: string;
  type?: string | undefined;
  name?: string | undefined;
  actionReason?: string | undefined;
}>): React.JSX.Element {
  const root = buildDiffNode(
    null,
    "",
    change.before,
    change.after,
    change.before_sensitive,
    change.after_sensitive,
    change.after_unknown,
  );
  const contextualUnchanged = new Set<string>();
  const hiddenUnchanged = countHidden(root, contextualUnchanged);
  const replacementPaths = (change.replace_paths ?? []).map(formatPath);
  const forcesReplacement = (path: string): boolean =>
    replacementPaths.some(
      (replacementPath): boolean =>
        path === replacementPath || path.startsWith(`${replacementPath}.`) || path.startsWith(`${replacementPath}[`),
    );
  const unchangedSummary =
    hiddenUnchanged > 0 ? `${hiddenUnchanged} unchanged attribute${hiddenUnchanged === 1 ? "" : "s"} hidden` : "";
  if (root.unchanged && contextualUnchanged.size === 0) {
    return (
      <p className="px-4 py-3 text-xs text-muted-foreground">
        No attribute-level changes to show.{unchangedSummary === "" ? "" : ` ${unchangedSummary}.`}
      </p>
    );
  }

  const header =
    type !== undefined && name !== undefined
      ? (() => {
          const op = operationFor(change.actions);
          if (op === "create") return { text: "+", cls: diffMarkerClasses.add };
          if (op === "delete" || op === "remove") return { text: "-", cls: diffMarkerClasses.del };
          if (op === "replace") return { text: "-/", cls: "text-warning-text" };
          return { text: "~", cls: diffMarkerClasses.mod };
        })()
      : null;
  const hasHeader = header !== null;

  const lines: DiffLine[] = [];
  if (hasHeader) {
    lines.push({
      depth: 0,
      path: "",
      parts: [
        { text: `${header.text} resource `, cls: header.cls },
        { text: `"${type}" "${name}" {`, cls: "text-foreground" },
      ],
      replacement: false,
    });
  }
  flattenDiff(
    root,
    contextualUnchanged,
    null,
    hasHeader ? 1 : 0,
    root.kind === "leaf" ? "value" : null,
    false,
    forcesReplacement,
    lines,
  );
  if (unchangedSummary !== "") {
    lines.push({
      depth: 1,
      path: "",
      parts: [{ text: `# (${unchangedSummary})`, cls: "text-info-foreground" }],
      replacement: false,
    });
  }
  if (hasHeader) {
    lines.push({ depth: 0, path: "", parts: [{ text: "}", cls: "text-muted-foreground" }], replacement: false });
  }

  const lineKeys = semanticKeys(lines, (line): string => line.path);
  return (
    <div
      aria-label={`Attribute changes for ${address}`}
      tabIndex={0}
      role="region"
      className="overflow-x-auto border-t border-border bg-muted/50 px-3 py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
    >
      <div className="w-max min-w-full py-1 font-mono text-xs leading-5">
        {lines.map((line, lineIndex): React.JSX.Element => {
          const partKeys = semanticKeys(line.parts, (part): string => part.cls);
          return (
            <div key={lineKeys[lineIndex]} className="flex items-baseline whitespace-pre">
              <code>
                <span className="text-muted-foreground">{" ".repeat(line.depth * 2)}</span>
                {line.parts.map(
                  (part, partIndex): React.JSX.Element => (
                    <span key={partKeys[partIndex]} className={part.cls}>
                      {part.text}
                    </span>
                  ),
                )}
              </code>
              {line.replacement && (
                <span className="ml-2 rounded bg-warning/10 px-1 font-sans text-xs font-medium text-warning-text">
                  <span>Forces replacement</span>
                  {actionReason !== undefined && actionReason !== "" && (
                    <span>{` · ${formatActionReason(actionReason)}`}</span>
                  )}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function resourceIdentity(resource: ResourceChange): string {
  return `${resource.address}:${resource.deposed ?? ""}`;
}

function ResourceName({
  resource,
  operation,
  open,
  showPrevious,
}: Readonly<{
  resource: ResourceChange;
  operation: Operation;
  open: boolean;
  showPrevious: boolean;
}>): React.JSX.Element {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs">
      <code className="break-all font-mono font-medium leading-5 text-foreground" title={resource.provider_name}>
        {resource.address}
      </code>
      {resource.deposed !== undefined && showPrevious && (
        <span className="font-medium text-muted-foreground" title={resource.deposed}>
          Previous object{open && <code className="ml-1">{resource.deposed}</code>}
        </span>
      )}
      {resource.change.importing !== undefined && operation !== "import" && (
        <span className="font-medium capitalize text-muted-foreground">import</span>
      )}
      {resource.previous_address !== undefined && operation !== "move" && (
        <span className="font-medium capitalize text-muted-foreground">move</span>
      )}
    </span>
  );
}

export const ResourceRow = memo(function ResourceRow({
  resource,
  label,
  trailing,
}: Readonly<{ resource: ResourceChange; label?: string; trailing?: React.ReactNode }>): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copiedResetTimerRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  const operation = operationForResource(resource);
  const config = operationConfig[operation];
  useEffect((): (() => void) => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
      if (copiedResetTimerRef.current !== undefined) window.clearTimeout(copiedResetTimerRef.current);
    };
  }, []);
  // Plan JSON always names the resource; fall back to the final address element
  // so the structured header renders for hand-built fixtures too.
  const fallbackName = resource.name ?? resource.address.split(".").pop() ?? undefined;

  const handleCopy = (): void => {
    void copyTextToClipboard(resource.address).then((didCopy): void => {
      if (!didCopy || !mountedRef.current) return;
      setCopied(true);
      if (copiedResetTimerRef.current !== undefined) window.clearTimeout(copiedResetTimerRef.current);
      copiedResetTimerRef.current = window.setTimeout((): void => {
        copiedResetTimerRef.current = undefined;
        setCopied(false);
      }, 1500);
    });
  };

  return (
    <div
      role={label === undefined ? undefined : "group"}
      aria-label={label}
      className="group/resource @container/resource border-b border-border last:border-b-0"
    >
      <div className="flex flex-wrap items-center pr-2 hover:bg-muted/60 focus-within:bg-muted/60">
        <button
          type="button"
          aria-expanded={open}
          onClick={(): void => {
            setOpen(!open);
          }}
          className="group/row order-[-2] @md/resource:order-0 flex min-h-11 min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
        >
          <ChevronRight
            className="size-4 shrink-0 text-muted-foreground transition-transform group-aria-expanded/row:rotate-90"
            aria-hidden="true"
          />
          <span
            title={operation}
            className={`inline-flex size-5 shrink-0 items-center justify-center text-sm font-bold leading-none ${config.className}`}
          >
            <span className="sr-only">{operation}</span>
            {"icon" in config ? (
              <config.icon className="size-3.5" aria-hidden="true" />
            ) : (
              <span aria-hidden="true">{config.symbol}</span>
            )}
          </span>
          <ProviderIcon providerName={resource.provider_name} size={20} />
          <ResourceName resource={resource} operation={operation} open={open} showPrevious={trailing === undefined} />
        </button>
        {trailing}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Copy ${resource.address} address`}
          title={copied ? "Copied address" : "Copy resource address"}
          className="order-[-1] @md/resource:order-0 text-muted-foreground [@media(hover:hover)]:opacity-0 focus-visible:opacity-100 group-hover/resource:opacity-100 group-focus-within/resource:opacity-100"
          onClick={handleCopy}
        >
          {copied ? <Check className="size-3.5 text-success-text" /> : <Copy className="size-3.5" />}
        </Button>
      </div>
      {operation === "unsupported" && (
        <p role="alert" className="px-4 py-2 text-sm text-warning-text">
          {trailing === undefined
            ? "Unsupported operation: review the CLI plan before approval."
            : "Unsupported operation. Review the raw apply log."}{" "}
          Actions: {resource.change.actions.join(" → ") || "missing"}.
        </p>
      )}
      {open && operation === "remove" && (
        <p className="px-4 py-2 text-sm text-muted-foreground">Remove from state without destroying the object.</p>
      )}
      {open && (
        <AttributeDiff
          change={resource.change}
          address={resource.address}
          type={resource.type}
          name={fallbackName}
          actionReason={resource.action_reason}
        />
      )}
    </div>
  );
});

function actionInvocationIdentity(action: ActionInvocation): string {
  return JSON.stringify({
    address: action.address,
    type: action.type,
    name: action.name,
    provider_name: action.provider_name,
    lifecycle_action_trigger: action.lifecycle_action_trigger,
    invoke_action_trigger: action.invoke_action_trigger,
  });
}

function ActionInvocations({ actions }: Readonly<{ actions: readonly ActionInvocation[] }>): React.JSX.Element {
  if (actions.length === 0) return <></>;
  const actionKeys = semanticKeys(actions, actionInvocationIdentity);
  return (
    <details className="border-t border-border">
      <summary className="cursor-pointer px-5 py-3 text-sm font-medium text-foreground/85 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        Actions to invoke <span className="font-normal text-muted-foreground">({actions.length})</span>
      </summary>
      <div className="divide-y divide-border/60 border-t border-border/60">
        <ResourcePager items={actions} label="Actions to invoke">
          {(action, index): React.JSX.Element => {
            const configuredLabel =
              action.address ??
              [action.type, action.name]
                .filter((value): value is string => value !== undefined && value !== "")
                .join(".");
            const label = configuredLabel === "" ? `Action ${index + 1}` : configuredLabel;
            const trigger = action.lifecycle_action_trigger;
            return (
              <div key={actionKeys[index]} className="flex items-start gap-3 px-5 py-3 text-xs">
                <span className="inline-flex items-center gap-1 rounded-md border border-info/30 bg-info/10 px-1.5 py-0.5 text-xs font-semibold leading-5 text-info-foreground">
                  invoke
                </span>
                <div className="min-w-0">
                  <code className="break-all font-mono font-semibold text-foreground">{label}</code>
                  <div className="mt-1 flex flex-wrap gap-x-3 text-2xs text-muted-foreground">
                    {action.provider_name !== undefined && (
                      <span className="inline-flex items-center gap-1.5">
                        <ProviderIcon providerName={action.provider_name} size={14} />
                        <code className="font-mono text-foreground/70">
                          {action.provider_name.split("/").pop() ?? action.provider_name}
                        </code>
                      </span>
                    )}
                    {trigger?.action_trigger_event !== undefined && (
                      <span>{trigger.action_trigger_event.replace(/_/g, " ")}</span>
                    )}
                    {trigger?.triggering_resource_address !== undefined && (
                      <span>
                        Triggered by <code className="font-mono">{trigger.triggering_resource_address}</code>
                      </span>
                    )}
                    {action.invoke_action_trigger !== undefined && <span>Explicit invocation</span>}
                  </div>
                </div>
              </div>
            );
          }}
        </ResourcePager>
      </div>
    </details>
  );
}

/**
 * Render the plan resource summary as a copy-pasteable Markdown block.
 * Mirrors the on-screen summary order: import, create, change, destroy.
 */
export function planSummaryMarkdown(
  counts: Readonly<{
    add: number;
    change: number;
    destroy: number;
    replace: number;
    importCount: number;
    removeCount?: number;
    unsupportedCount?: number;
    moveCount?: number;
  }>,
): string {
  return [
    "## Plan summary",
    "",
    ...(
      [
        { count: counts.importCount, label: "to import" },
        { count: counts.add, label: "to create" },
        { count: counts.change, label: "to change" },
        { count: counts.destroy, label: "to destroy" },
        { count: counts.removeCount ?? 0, label: "to remove from state" },
        { count: counts.unsupportedCount ?? 0, label: "unsupported operations — review the CLI plan before approval" },
        { count: counts.moveCount ?? 0, label: "to move" },
      ] as const
    )
      .filter((item): boolean => item.count > 0)
      .map((item): string => `- ${item.count} ${item.label}`),
    "",
  ].join("\n");
}

function OutputChange({ name, change }: Readonly<{ name: string; change: Change }>): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const operation = operationFor(change.actions);
  const config = operationConfig[operation];
  return (
    <div className="border-b border-border/60 last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={(): void => {
          setOpen(!open);
        }}
        className="group/output flex w-full items-center gap-2 px-4 py-3 text-left text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronRight
          className="size-4 shrink-0 text-muted-foreground transition-transform group-aria-expanded/output:rotate-90"
          aria-hidden="true"
        />
        <span className={config.className}>
          <span className="sr-only">{operation}</span>
          {"icon" in config ? (
            <config.icon className="size-3.5" aria-hidden="true" />
          ) : (
            <span aria-hidden="true">{config.symbol}</span>
          )}
        </span>
        <code className="break-all font-mono text-xs font-medium">{name}</code>
      </button>
      {open && <AttributeDiff change={change} address={`output.${name}`} name={name} />}
    </div>
  );
}

function OutputChanges({ outputs }: Readonly<{ outputs: readonly [string, Change][] }>): React.JSX.Element {
  if (outputs.length === 0) return <></>;
  return (
    <details className="border-t border-border">
      <summary className="cursor-pointer px-5 py-3 text-sm font-medium text-foreground/85 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        Output changes <span className="font-normal text-muted-foreground">({outputs.length})</span>
      </summary>
      <div className="border-t border-border/60">
        <ResourcePager items={outputs} label="Output changes">
          {([name, change]): React.JSX.Element => <OutputChange key={name} name={name} change={change} />}
        </ResourcePager>
      </div>
    </details>
  );
}

function settleLoadFailure(
  reason: unknown,
  shouldPoll: boolean,
  planStatus: string | undefined,
  status: string,
  setLoadState: (state: LoadState) => void,
  scheduleDegraded: () => void,
): void {
  if (reason instanceof ApiError && reason.status === 404 && shouldPoll) {
    setLoadState({ kind: "waiting" });
    scheduleDegraded();
    return;
  }
  if (
    reason instanceof ApiError &&
    reason.status === 404 &&
    PLANLESS_TERMINAL_STATUSES.has(status) &&
    planStatus !== "finished"
  ) {
    setLoadState({ kind: "unavailable" });
    return;
  }
  setLoadState({
    kind: "error",
    message:
      reason instanceof ApiError && reason.status === 404
        ? "Plan output is not available for this run."
        : reason instanceof Error
          ? reason.message
          : "Failed to load structured plan output.",
  });
}

function PlanLoadingState({ planStatus }: Readonly<{ planStatus?: string | undefined }>): React.JSX.Element {
  if (planStatus === "running") return <></>;
  return (
    <div
      role="status"
      className="flex items-center gap-2 border-t border-border px-5 py-4 text-sm text-muted-foreground"
    >
      <Spinner className="size-4" />
      Loading structured plan output…
    </div>
  );
}

function PlanWaitingState({ planStatus }: Readonly<{ planStatus?: string | undefined }>): React.JSX.Element {
  if (planStatus === "running") return <></>;
  return (
    <div
      role="status"
      className="flex items-start gap-3 border-t border-border bg-info/10 px-5 py-4 text-sm text-info-foreground"
    >
      <Spinner className="mt-0.5 size-4" />
      <div>
        <p className="font-medium text-foreground/85">Preparing structured plan output…</p>
        <p className="mt-0.5 text-xs">This view will update automatically when the plan is ready.</p>
      </div>
    </div>
  );
}

function PlanUnavailableState(): React.JSX.Element {
  return (
    <div role="status" className="border-t border-border bg-muted px-5 py-4">
      <p className="text-sm font-medium text-foreground/85">Plan output was not produced for this run.</p>
    </div>
  );
}

function PlanErrorState({ message, onRetry }: Readonly<{ message: string; onRetry: () => void }>): React.JSX.Element {
  return (
    <div role="alert" className="border-t border-border bg-destructive/10 px-5 py-4">
      <p className="text-sm font-medium text-destructive">Could not load plan output</p>
      <p className="mt-1 text-xs text-destructive">{message}</p>
      <button
        type="button"
        className="mt-3 rounded border border-destructive/30 bg-background px-2.5 py-1 text-xs font-medium text-destructive hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onRetry}
      >
        Try again
      </button>
    </div>
  );
}

type PlanDerived = {
  planJson: PlanJson;
  changedResources: ResourceChange[];
  driftResources: ResourceChange[];
  outputs: [string, Change][];
  actionInvocations: ActionInvocation[];
  opCounts: OperationCounts;
};

const summaryOptions = [
  { operation: "remove", label: "to remove from state", symbol: "−" },
  { operation: "unsupported", label: "unsupported operations", symbol: "?" },
  { operation: "move", label: "to move", symbol: "→" },
  { operation: "import", label: "to import", symbol: "&" },
  { operation: "create", label: "to create", symbol: "+" },
  { operation: "update", label: "to change", symbol: "~" },
  { operation: "delete", label: "to destroy", symbol: "−" },
] as const;

// Replacements are counted in both creation and destruction totals.
function summaryCount(counts: Readonly<OperationCounts>, operation: keyof OperationCounts): number {
  return counts[operation] + (operation === "create" || operation === "delete" ? counts.replace : 0);
}

function PlanOperationSummary({
  counts,
  onSelect,
}: Readonly<{
  counts: OperationCounts;
  onSelect: (operation: Operation) => void;
}>): React.JSX.Element | null {
  const items = summaryOptions.filter(({ operation }): boolean => summaryCount(counts, operation) > 0);
  if (items.length === 0) return null;
  return (
    <div
      role="group"
      aria-label="Resource change summary"
      className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-3 sm:px-4"
    >
      {items.map(({ operation, label, symbol }): React.JSX.Element => {
        const count = summaryCount(counts, operation);
        return (
          <button
            type="button"
            key={operation}
            aria-label={`${count} ${label}`}
            aria-controls="plan-resource-list"
            title="Show these changes"
            className={`inline-flex min-h-8 items-center gap-1 rounded-md border border-border bg-card px-2.5 text-sm font-semibold tabular-nums leading-5 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${operationConfig[operation].className}`}
            onClick={(): void => {
              onSelect(operation);
            }}
          >
            <span aria-hidden="true">{symbol}</span>
            {count} <span className="font-normal">{label}</span>
          </button>
        );
      })}
    </div>
  );
}

function PlanExtraCounts({
  replaceCount,
  moveCount,
  driftCount,
  actionCount,
}: Readonly<{
  replaceCount: number;
  moveCount: number;
  driftCount: number;
  actionCount: number;
}>): React.JSX.Element | null {
  if (replaceCount === 0 && moveCount === 0 && driftCount === 0 && actionCount === 0) return null;
  return (
    <div className="flex flex-wrap gap-2 border-b border-border px-4 py-2 text-xs text-muted-foreground">
      {replaceCount > 0 && (
        <span>
          {replaceCount} replacement{replaceCount === 1 ? "" : "s"}
        </span>
      )}
      {moveCount > 0 && (
        <span>
          {moveCount} move{moveCount === 1 ? "" : "s"}
        </span>
      )}
      {driftCount > 0 && (
        <span>
          {driftCount} drifted resource{driftCount === 1 ? "" : "s"}
        </span>
      )}
      {actionCount > 0 && (
        <span>
          {actionCount} action{actionCount === 1 ? "" : "s"} to invoke
        </span>
      )}
    </div>
  );
}

function PlanResourceList({
  hasResourceList,
  filteredResources,
  changedResources,
  driftResources,
  actionInvocations,
  outputs,
  planStatus,
}: Readonly<{
  hasResourceList: boolean;
  filteredResources: PlanDerived["changedResources"];
  changedResources: PlanDerived["changedResources"];
  driftResources: PlanDerived["driftResources"];
  actionInvocations: PlanDerived["actionInvocations"];
  outputs: PlanDerived["outputs"];
  planStatus?: string | undefined;
}>): React.JSX.Element {
  if (filteredResources.length !== 0) {
    return (
      <div id="plan-resource-list" role="group" aria-label={`Resource list, ${filteredResources.length} items`}>
        <ResourcePager items={filteredResources} label="Planned resources">
          {(resource): React.JSX.Element => <ResourceRow key={resourceIdentity(resource)} resource={resource} />}
        </ResourcePager>
      </div>
    );
  }
  const completedWithoutChanges =
    hasResourceList &&
    changedResources.length === 0 &&
    driftResources.length === 0 &&
    actionInvocations.length === 0 &&
    outputs.length === 0 &&
    planStatus === "finished";
  if (completedWithoutChanges) {
    return (
      <p
        id="plan-resource-list"
        role="status"
        className="flex items-center justify-center gap-2 px-5 py-6 text-sm font-medium text-success-text"
      >
        <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
        Plan complete. No changes proposed.
      </p>
    );
  }
  return (
    <div id="plan-resource-list" className="px-5 py-6 text-center text-sm text-muted-foreground">
      <p>
        {!hasResourceList
          ? "This artifact does not include a resource list."
          : changedResources.length === 0
            ? actionInvocations.length === 0
              ? "This plan has no resource changes."
              : `This plan has no resource changes, but it will invoke ${actionInvocations.length} action${actionInvocations.length === 1 ? "" : "s"}.`
            : "No resources match these filters."}
      </p>
    </div>
  );
}

function PlanDriftSection({
  driftResources,
  filteredDrift,
}: Readonly<{
  driftResources: PlanDerived["driftResources"];
  filteredDrift: PlanDerived["driftResources"];
}>): React.JSX.Element | null {
  if (driftResources.length === 0) return null;
  return (
    <details className="border-t border-border">
      <summary className="cursor-pointer px-5 py-3 text-sm font-medium text-foreground/85 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        Resource drift <span className="font-normal text-muted-foreground">({filteredDrift.length})</span>
      </summary>
      {filteredDrift.length === 0 ? (
        <p className="border-t border-border/60 px-5 py-4 text-sm text-muted-foreground">
          No drifted resources match these filters.
        </p>
      ) : (
        <div className="border-t border-border/60">
          <ResourcePager items={filteredDrift} label="Drifted resources">
            {(resource): React.JSX.Element => <ResourceRow key={resourceIdentity(resource)} resource={resource} />}
          </ResourcePager>
        </div>
      )}
    </details>
  );
}

function PlanSummaryHeader({
  planJson,
  summaryCopied,
  onCopySummary,
}: Readonly<{
  planJson: PlanJson;
  summaryCopied: boolean;
  onCopySummary: () => void;
}>): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-2 sm:px-4">
      <div className="flex flex-wrap items-center gap-2">
        <FileCode className="size-4 text-muted-foreground" aria-hidden="true" />
        <span className="text-sm font-semibold text-foreground">Plan output</span>
        <Button
          variant="ghost"
          size="sm"
          aria-label="Copy plan summary as markdown"
          title={summaryCopied ? "Copied!" : "Copy plan summary as markdown"}
          onClick={onCopySummary}
        >
          {summaryCopied ? (
            <Check className="size-3.5" aria-hidden="true" />
          ) : (
            <Copy className="size-3.5" aria-hidden="true" />
          )}
          {summaryCopied ? "Copied" : "Copy summary"}
        </Button>
      </div>
      <span className="text-xs text-muted-foreground">
        Terraform {planJson.terraform_version ?? "unknown"}
        {planJson.format_version !== undefined && ` · JSON ${planJson.format_version}`}
      </span>
    </div>
  );
}

export function PlanOutput({
  runId,
  status,
  planStatus,
  onSummaryChange,
}: Readonly<{
  runId: string;
  status: string;
  planStatus?: string;
  onSummaryChange?: (summary: PlanOutputSummary | null) => void;
}>): React.JSX.Element {
  const [loadState, setLoadState] = useState<LoadState>({ kind: "loading" });
  const [retry, setRetry] = useState(0);
  const [search, setSearch] = useState("");
  const [selectedOps, setSelectedOps] = useState<ReadonlySet<Operation>>(new Set(DEFAULT_SELECTED_OPS));
  const [summaryCopied, setSummaryCopied] = useState(false);
  const summaryCopiedResetTimerRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  const activeRunId = useRef(runId);
  const readyRunId = useRef<string | null>(null);
  const degradedTimerRef = useRef<number | undefined>(undefined);
  // The latest effect's load, so the SSE handler always reloads the current
  // run even while the effect is mid-commit.
  const loadRef = useRef<() => void>(() => undefined);

  useEffect((): (() => void) => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
      if (summaryCopiedResetTimerRef.current !== undefined) window.clearTimeout(summaryCopiedResetTimerRef.current);
    };
  }, []);

  useEffect((): (() => void) => {
    let generation = 0;
    const shouldPoll = PLAN_PENDING_STATUSES.has(status);

    const runChanged = activeRunId.current !== runId;
    if (runChanged) {
      activeRunId.current = runId;
      readyRunId.current = null;
      setLoadState({ kind: "loading" });
      setSearch("");
      setSelectedOps(new Set(DEFAULT_SELECTED_OPS));
    }

    const scheduleDegraded = (): void => {
      if (degradedTimerRef.current !== undefined) window.clearTimeout(degradedTimerRef.current);
      degradedTimerRef.current = window.setTimeout((): void => {
        degradedTimerRef.current = undefined;
        void load();
      }, DEGRADED_POLL_INTERVAL_MS);
    };

    const load = async (): Promise<void> => {
      // A ready event can supersede a pending 204 request. Ignore older responses.
      const request = ++generation;
      // A load supersedes any pending degraded retry: its result decides the
      // next schedule, so a stale timer must not double-fetch afterwards.
      if (degradedTimerRef.current !== undefined) {
        window.clearTimeout(degradedTimerRef.current);
        degradedTimerRef.current = undefined;
      }
      try {
        const plan = await loadPlanArtifact(runId);
        if (request !== generation) return;
        if (plan === null) {
          // 204: plan JSON supported but the plan has not completed (the
          // reference format contract). Wait for the SSE event; the degraded timer is the
          // safety net if the stream is down.
          if (shouldPoll) {
            setLoadState({ kind: "waiting" });
            scheduleDegraded();
          } else {
            setLoadState({ kind: "unavailable" });
          }
          return;
        }
        readyRunId.current = runId;
        setLoadState({ kind: "ready", plan });
      } catch (reason: unknown) {
        if (request !== generation) return;
        settleLoadFailure(reason, shouldPoll, planStatus, status, setLoadState, scheduleDegraded);
      }
    };
    loadRef.current = (): void => {
      void load();
    };

    if (readyRunId.current !== runId) void load();
    return (): void => {
      generation++;
      if (degradedTimerRef.current !== undefined) {
        window.clearTimeout(degradedTimerRef.current);
        degradedTimerRef.current = undefined;
      }
    };
  }, [planStatus, retry, runId, status]);

  // The worker publishes plan.output.ready once the artifact is persisted:
  // fetch it once instead of polling every second while planning runs.
  useTerrenceEvent(
    "plan.output.ready",
    (data): boolean => data["run-id"] === runId,
    (): void => {
      if (readyRunId.current === runId) return;
      loadRef.current();
    },
  );

  const derived = useMemo((): PlanDerived | null => {
    if (loadState.kind !== "ready") return null;
    const planJson = loadState.plan;
    const changedResources = (planJson.resource_changes ?? []).filter(
      (resource): boolean => operationForResource(resource) !== "no-op",
    );
    const driftResources = (planJson.resource_drift ?? []).filter(
      (resource): boolean => operationForResource(resource) !== "no-op",
    );
    const opCounts = countOperations(changedResources);
    const outputs = Object.entries(planJson.output_changes ?? {}).filter(([, change]): boolean =>
      change.actions.some((action): boolean => action !== "no-op"),
    );
    const actionInvocations = planJson.action_invocations ?? [];
    return { planJson, changedResources, driftResources, outputs, actionInvocations, opCounts };
  }, [loadState]);

  const filtered = useMemo(() => {
    if (derived === null) return null;
    const query = search.trim().toLocaleLowerCase();
    const match = (resource: ResourceChange): boolean => resourceMatches(resource, selectedOps, query);
    return {
      filteredResources: derived.changedResources.filter(match),
      filteredDrift: derived.driftResources.filter(match),
    };
  }, [derived, search, selectedOps]);

  useEffect((): void => {
    const ready = activeRunId.current === runId && readyRunId.current === runId && derived !== null;
    onSummaryChange?.(
      ready ? { actionCount: derived.actionInvocations.length, importCount: derived.opCounts.import } : null,
    );
  }, [derived, onSummaryChange, runId]);

  if (activeRunId.current !== runId || loadState.kind === "loading") {
    return <PlanLoadingState planStatus={planStatus} />;
  }

  if (loadState.kind === "waiting") {
    return <PlanWaitingState planStatus={planStatus} />;
  }

  if (loadState.kind === "unavailable") {
    return <PlanUnavailableState />;
  }

  if (loadState.kind === "error") {
    return (
      <PlanErrorState
        message={loadState.message}
        onRetry={(): void => {
          setLoadState({ kind: "loading" });
          setRetry((value): number => value + 1);
        }}
      />
    );
  }

  if (derived === null || filtered === null) return <></>;

  const { filteredResources, filteredDrift } = filtered;

  const { planJson, changedResources, driftResources, outputs, actionInvocations, opCounts } = derived;

  const handleSelectOperation = (operation: Operation): void => {
    setSelectedOps(new Set(operation === "create" || operation === "delete" ? [operation, "replace"] : [operation]));
    document.getElementById("plan-resource-list")?.scrollIntoView({
      behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      block: "start",
    });
  };

  const handleCopySummary = (): void => {
    void copyTextToClipboard(
      planSummaryMarkdown({
        add: summaryCount(opCounts, "create"),
        change: opCounts.update,
        destroy: summaryCount(opCounts, "delete"),
        replace: opCounts.replace,
        importCount: opCounts.import,
        moveCount: opCounts.move,
        removeCount: opCounts.remove,
        unsupportedCount: opCounts.unsupported,
      }),
    ).then((didCopy): void => {
      if (!didCopy || !mountedRef.current) return;
      setSummaryCopied(true);
      if (summaryCopiedResetTimerRef.current !== undefined) window.clearTimeout(summaryCopiedResetTimerRef.current);
      summaryCopiedResetTimerRef.current = window.setTimeout((): void => {
        summaryCopiedResetTimerRef.current = undefined;
        setSummaryCopied(false);
      }, 2_000);
    });
  };

  return (
    <section aria-label="Plan output" className="@container/resources border-t border-border">
      <PlanSummaryHeader planJson={planJson} summaryCopied={summaryCopied} onCopySummary={handleCopySummary} />

      <PlanOperationSummary counts={opCounts} onSelect={handleSelectOperation} />
      <PlanExtraCounts
        replaceCount={opCounts.replace}
        moveCount={opCounts.move}
        driftCount={driftResources.length}
        actionCount={actionInvocations.length}
      />

      <ResourceFilter
        phase="plan"
        query={search}
        onSearch={setSearch}
        count={filteredResources.length}
        total={changedResources.length}
        drift={{ count: filteredDrift.length, total: driftResources.length }}
        options={OPERATION_OPTIONS}
        defaultOps={DEFAULT_SELECTED_OPS}
        selectedOps={selectedOps}
        onChange={setSelectedOps}
        opCounts={opCounts}
      />

      <PlanResourceList
        hasResourceList={planJson.resource_changes !== undefined}
        filteredResources={filteredResources}
        changedResources={changedResources}
        driftResources={driftResources}
        actionInvocations={actionInvocations}
        outputs={outputs}
        planStatus={planStatus}
      />

      <PlanDriftSection driftResources={driftResources} filteredDrift={filteredDrift} />

      <ActionInvocations actions={actionInvocations} />
      <OutputChanges outputs={outputs} />
    </section>
  );
}
