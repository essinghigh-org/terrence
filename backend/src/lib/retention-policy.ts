import { db } from "../db";
import { dataRetentionPolicies, organizationDataRetentionPolicies } from "../db/schema";
import { newResourceId } from "./resource-id";

type Policy = Readonly<
  typeof dataRetentionPolicies.$inferSelect | typeof organizationDataRetentionPolicies.$inferSelect
>;
type Limits = Partial<Pick<typeof dataRetentionPolicies.$inferInsert, "stateVersionsCount" | "deleteOlderThanNDays">>;
type Scope = Readonly<{ workspaceId: string } | { organizationId: string }>;
type Invalid = { error: string };
const agePolicy = "data-retention-policy-delete-olders";
const noAgePolicy = "data-retention-policy-dont-deletes";

function record(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseLimits(attrs: Readonly<Record<string, unknown>>, type: unknown): Limits | Invalid {
  const limits: Limits = {};
  const count = attrs["state-versions-count"];
  if (count !== undefined) {
    if (count !== null && !(typeof count === "number" && Number.isSafeInteger(count) && count >= 0)) {
      return { error: "state-versions-count must be a non-negative integer or null" };
    }
    limits.stateVersionsCount = count;
  }
  const days = "delete-older-than-n-days" in attrs ? attrs["delete-older-than-n-days"] : attrs["deleteOlderThanNDays"];
  if (type === noAgePolicy || (days === null && type !== agePolicy)) {
    limits.deleteOlderThanNDays = null;
  } else if (type === agePolicy || days !== undefined) {
    if (typeof days !== "number" || !Number.isSafeInteger(days) || days <= 0) {
      return { error: "delete-older-than-n-days must be a positive integer for an age limit" };
    }
    limits.deleteOlderThanNDays = days;
  }
  return limits;
}

function workspacePatch(
  attrs: Readonly<Record<string, unknown>>,
  limits: Readonly<Limits>,
): Partial<typeof dataRetentionPolicies.$inferInsert> {
  const patch: Partial<typeof dataRetentionPolicies.$inferInsert> = { ...limits };
  const at = attrs["auto-destroy-at"];
  const duration = attrs["auto-destroy-activity-duration"];
  if (typeof at === "string" || at === null) patch.autoDestroyAt = at;
  if (typeof duration === "string" || duration === null) patch.autoDestroyActivityDuration = duration;
  return patch;
}

// A policy write starts cleanup immediately. Validate before writing and update
// only supplied fields so clearing one rule cannot restore a stale second rule.
export async function saveRetentionPolicy(
  scope: Scope,
  body: unknown,
): Promise<{ policy: Policy; created: boolean } | Invalid> {
  const data = record(body) ? body["data"] : undefined;
  if (!record(data)) return { error: "data is required" };
  const raw = data["attributes"];
  if (raw !== undefined && !record(raw)) return { error: "data.attributes must be an object" };
  const attrs = raw ?? {};
  const limits = parseLimits(attrs, data["type"]);
  if ("error" in limits) return limits;
  const id = newResourceId("drp");
  let policy: Policy | undefined;
  if ("workspaceId" in scope) {
    const patch = workspacePatch(attrs, limits);
    if (!Object.keys(patch).length) return { error: "Specify a retention policy or a limit" };
    [policy] = await db
      .insert(dataRetentionPolicies)
      .values({ id, ...scope, ...patch })
      .onConflictDoUpdate({ target: dataRetentionPolicies.workspaceId, set: patch })
      .returning();
  } else {
    if (!Object.keys(limits).length) return { error: "Specify a retention policy or a limit" };
    [policy] = await db
      .insert(organizationDataRetentionPolicies)
      .values({ id, ...scope, ...limits })
      .onConflictDoUpdate({ target: organizationDataRetentionPolicies.organizationId, set: limits })
      .returning();
  }
  if (policy === undefined) throw new Error("Failed to save retention policy");
  return { policy, created: policy.id === id };
}

export function retentionResource(policy: Policy, gc?: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return {
    id: policy.id,
    type: policy.deleteOlderThanNDays === null ? noAgePolicy : agePolicy,
    attributes: {
      "state-versions-count": policy.stateVersionsCount,
      "delete-older-than-n-days": policy.deleteOlderThanNDays,
      ...("workspaceId" in policy
        ? {
            "auto-destroy-at": policy.autoDestroyAt,
            "auto-destroy-activity-duration": policy.autoDestroyActivityDuration,
          }
        : {}),
    },
    ...(gc === undefined ? {} : { meta: { gc } }),
  };
}
