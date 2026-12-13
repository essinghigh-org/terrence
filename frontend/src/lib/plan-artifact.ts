/* eslint-disable @typescript-eslint/naming-convention -- Terraform plan JSON fields are snake_case. */
import { fetchApi, getAuthToken } from "./api";
import type { JsonObject } from "./json";
import type { Change, ResourceChange } from "./plan-operations";
import { isBoolean, isNumber, isRecord, isString } from "./type-guards";

export type ActionInvocation = {
  address?: string;
  type?: string;
  name?: string;
  provider_name?: string;
  lifecycle_action_trigger?: {
    triggering_resource_address?: string;
    action_trigger_event?: string;
  };
  invoke_action_trigger?: JsonObject;
};

export type PlanJson = {
  action_invocations?: ActionInvocation[];
  configuration?: unknown;
  resource_drift?: ResourceChange[];
  resource_changes?: ResourceChange[];
  output_changes?: Record<string, Change>;
  terraform_version?: string;
  format_version?: string;
};

function isChange(value: unknown): value is Change {
  if (
    !isRecord(value) ||
    !Array.isArray(value["actions"]) ||
    !value["actions"].every((action: unknown): boolean => isString(action))
  )
    return false;
  const importing = value["importing"];
  const replacePaths = value["replace_paths"];
  return (
    (importing === undefined ||
      (isRecord(importing) &&
        (importing["id"] === undefined || isString(importing["id"])) &&
        (importing["unknown"] === undefined || isBoolean(importing["unknown"])))) &&
    (replacePaths === undefined ||
      (Array.isArray(replacePaths) &&
        replacePaths.every(
          (path: unknown): boolean =>
            Array.isArray(path) && path.every((step: unknown): boolean => isString(step) || isNumber(step)),
        )))
  );
}

function hasOptionalStringFields(value: Readonly<Record<string, unknown>>, fields: readonly string[]): boolean {
  return fields.every((field): boolean => value[field] === undefined || isString(value[field]));
}

function isOptionalList(value: unknown, isItem: (item: unknown) => boolean): boolean {
  return value === undefined || (Array.isArray(value) && value.every(isItem));
}

function isOutputChangeRecord(value: unknown): boolean {
  return value === undefined || (isRecord(value) && Object.values(value).every(isChange));
}

const RESOURCE_CHANGE_STRING_FIELDS = [
  "deposed",
  "module_address",
  "mode",
  "name",
  "previous_address",
  "provider_name",
  "action_reason",
];

const ACTION_INVOCATION_STRING_FIELDS = ["address", "type", "name", "provider_name"];

function isResourceChange(value: unknown): value is ResourceChange {
  return (
    isRecord(value) &&
    isString(value["address"]) &&
    isString(value["type"]) &&
    hasOptionalStringFields(value, RESOURCE_CHANGE_STRING_FIELDS) &&
    isChange(value["change"])
  );
}

function isLifecycleTrigger(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return hasOptionalStringFields(value, ["triggering_resource_address", "action_trigger_event"]);
}

function isActionInvocation(value: unknown): value is ActionInvocation {
  if (!isRecord(value)) return false;
  if (!hasOptionalStringFields(value, ACTION_INVOCATION_STRING_FIELDS)) return false;
  if (!isLifecycleTrigger(value["lifecycle_action_trigger"])) return false;
  return value["invoke_action_trigger"] === undefined || isRecord(value["invoke_action_trigger"]);
}

function parsePlanJson(value: unknown): PlanJson | null {
  if (!isRecord(value)) return null;
  // Absent collections are valid for output-only plans. A generic JSON:API
  // envelope or empty object is never evidence of a successful empty plan.
  if (
    ![
      "resource_changes",
      "resource_drift",
      "action_invocations",
      "output_changes",
      "format_version",
      "public_plan_version",
    ].some((key): boolean => Object.hasOwn(value, key))
  )
    return null;
  if (!isOptionalList(value["action_invocations"], isActionInvocation)) return null;
  if (!isOptionalList(value["resource_changes"], isResourceChange)) return null;
  if (!isOptionalList(value["resource_drift"], isResourceChange)) return null;
  if (!isOutputChangeRecord(value["output_changes"])) return null;
  if (!hasOptionalStringFields(value, ["terraform_version", "format_version"])) return null;
  return value;
}

async function requestPlan(runId: string): Promise<PlanJson | null> {
  const data = await fetchApi(`/plans/plan-${encodeURIComponent(runId)}/json-output`);
  if (data === null) return null;
  const plan = parsePlanJson(data);
  if (plan === null) throw new Error("The structured plan response was invalid.");
  return plan;
}

// Plan and apply mount together on completed runs. Share the one decode
// only for sibling requests in this turn. A later retry or ready event
// must get a fresh response even if an older request is still in flight.
const requests = new Map<string, { token: string | null; result: Promise<PlanJson | null> }>();

export async function loadPlanArtifact(runId: string): Promise<PlanJson | null> {
  const token = getAuthToken();
  const request = requests.get(runId);
  if (request?.token === token) return request.result;
  const result = requestPlan(runId);
  requests.set(runId, { token, result });
  queueMicrotask((): void => {
    requests.delete(runId);
  });
  return result;
}
