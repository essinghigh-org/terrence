/* eslint-disable @typescript-eslint/naming-convention -- Terraform plan/apply JSON fields are snake_case. */
import { Trash2 } from "lucide-react";
import type { DeepReadonly } from "@/lib/utils";

export type Change = {
  actions: string[];
  before: unknown;
  after: unknown;
  after_unknown?: unknown;
  before_sensitive?: unknown;
  after_sensitive?: unknown;
  replace_paths?: readonly (readonly (string | number)[])[];
  importing?: {
    id?: string;
    unknown?: boolean;
  };
};

export type ResourceChange = {
  address: string;
  deposed?: string;
  module_address?: string;
  mode?: string;
  type: string;
  name?: string;
  previous_address?: string;
  provider_name?: string;
  action_reason?: string;
  change: Change;
};

export type Operation =
  | "create"
  | "update"
  | "delete"
  | "replace"
  | "read"
  | "import"
  | "move"
  | "remove"
  | "unsupported"
  | "no-op";

export const OPERATION_OPTIONS: readonly Operation[] = [
  "create",
  "update",
  "delete",
  "replace",
  "move",
  "import",
  "remove",
  "read",
  "unsupported",
];
export const APPLY_OPERATION_OPTIONS: readonly Operation[] = [
  "create",
  "update",
  "delete",
  "replace",
  "move",
  "import",
  "remove",
  "unsupported",
];

// Reads are data-source refreshes, not real changes; everything else is
// selected by default.
export const DEFAULT_SELECTED_OPS: ReadonlySet<Operation> = new Set(
  OPERATION_OPTIONS.filter((op): boolean => op !== "read"),
);
export const DEFAULT_APPLY_OPS: ReadonlySet<Operation> = new Set(APPLY_OPERATION_OPTIONS);

export const operationConfig = {
  create: { symbol: "+", className: "text-success-text" },
  update: { symbol: "~", className: "text-info-foreground" },
  delete: { icon: Trash2, className: "text-destructive" },
  replace: { symbol: "±", className: "text-warning-text" },
  read: { symbol: "◎", className: "text-info-foreground" },
  import: { symbol: "&", className: "text-foreground" },
  move: { symbol: "→", className: "text-foreground/85" },
  remove: { icon: Trash2, className: "text-muted-foreground" },
  unsupported: { symbol: "?", className: "text-warning-text" },
  "no-op": { symbol: "·", className: "text-muted-foreground" },
} satisfies Record<Operation, Readonly<{ symbol?: string; icon?: typeof Trash2; className: string }>>;

export function operationFor(actions: readonly string[]): Operation {
  // Action reasons explain why; only the action says whether an object is destroyed.
  if (actions.length === 2 && actions.includes("create") && actions.includes("delete")) return "replace";
  if (actions.length !== 1) return "unsupported";
  const action = actions[0];
  if (action === "forget") return "remove";
  if (action === "create" || action === "delete" || action === "update" || action === "read" || action === "no-op")
    return action;
  return "unsupported";
}

export function operationForResource(resource: DeepReadonly<ResourceChange>): Operation {
  const operation = operationFor(resource.change.actions);
  if (operation !== "no-op") return operation;
  if (resource.change.importing !== undefined) return "import";
  if (resource.previous_address !== undefined) return "move";
  return "no-op";
}

export type OperationCounts = Record<Exclude<Operation, "no-op">, number>;

// Import and move can accompany a change to the same object. Count each
// dimension once, even when a resource is both imported and moved.
export function countOperations(resources: readonly DeepReadonly<ResourceChange>[]): OperationCounts {
  const counts: OperationCounts = {
    create: 0,
    update: 0,
    delete: 0,
    replace: 0,
    read: 0,
    import: 0,
    move: 0,
    remove: 0,
    unsupported: 0,
  };
  for (const resource of resources) {
    const op = operationForResource(resource);
    if (op !== "no-op" && op !== "import" && op !== "move") counts[op]++;
    if (resource.change.importing !== undefined) counts.import++;
    if (resource.previous_address !== undefined) counts.move++;
  }
  return counts;
}

export function resourceMatches(
  resource: DeepReadonly<ResourceChange>,
  selectedOps: Readonly<Pick<ReadonlySet<Operation>, "has">>,
  query: string,
): boolean {
  const primaryOp = operationForResource(resource);
  const matchesOp =
    selectedOps.has(primaryOp) ||
    (resource.previous_address !== undefined && selectedOps.has("move")) ||
    (resource.change.importing !== undefined && selectedOps.has("import"));
  if (!matchesOp) return false;
  if (query === "") return true;
  return [
    resource.address,
    resource.deposed,
    resource.previous_address,
    resource.type,
    resource.name,
    resource.module_address,
    resource.provider_name,
  ].some((value): boolean => value?.toLocaleLowerCase().includes(query) === true);
}
