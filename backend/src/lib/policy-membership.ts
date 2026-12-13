import { and, asc, eq, getTableColumns, inArray, isNull, isNotNull, notExists, or, sql, type SQL } from "drizzle-orm";
import { type db, isPostgres } from "../db";
import { policies, policySetPolicies, policySets, policySetVersions } from "../db/schema";
import type { DeepReadonly } from "./types";

export type PolicyDatabase = DeepReadonly<Pick<typeof db, "select" | "query" | "insert" | "update" | "delete">>;
type Policy = typeof policies.$inferSelect;
type PolicySet = DeepReadonly<typeof policySets.$inferSelect>;
type Link = { id: string; policySetId: string };

// Older policies may inherit their organization solely from the owning set.
export function policyInOrganization(database: PolicyDatabase, orgId: string): SQL {
  const sets = database.select({ id: policySets.id }).from(policySets).where(eq(policySets.orgId, orgId));
  return sql`${or(eq(policies.orgId, orgId), and(isNull(policies.orgId), inArray(policies.policySetId, sets)))}`;
}

export function shareablePolicy(database: PolicyDatabase, orgId: string): SQL {
  const manualOwners = database
    .select({ id: policySets.id })
    .from(policySets)
    .where(and(eq(policySets.orgId, orgId), isNull(policySets.vcsRepo)));
  return sql`${and(
    isNull(policies.policySetVersionId),
    isNull(policies.sourcePath),
    or(eq(policies.orgId, orgId), isNull(policies.orgId)),
    or(and(isNull(policies.policySetId), eq(policies.orgId, orgId)), inArray(policies.policySetId, manualOwners)),
  )}`;
}

// UNION collapses a legacy direct assignment and a duplicate association before
// pagination, counting or execution. Never copy source text to the junction.
function memberships(
  database: PolicyDatabase,
  orgId: string,
  setIds?: readonly string[],
  policyIds?: readonly string[],
) {
  const fields = { id: policies.id, policySetId: sql<string>`${policySets.id}`.as("membership_set_id") };
  const scope = and(
    eq(policySets.orgId, orgId),
    setIds === undefined ? undefined : inArray(policySets.id, setIds),
    policyIds === undefined ? undefined : inArray(policies.id, policyIds),
  );
  const ownerMatches = or(eq(policies.orgId, orgId), isNull(policies.orgId));
  const linkValid = and(
    shareablePolicy(database, orgId),
    isNull(policySets.vcsRepo),
    eq(policySets.kind, policies.kind),
    notExists(
      database
        .select({ id: policySetVersions.id })
        .from(policySetVersions)
        .where(eq(policySetVersions.policySetId, policySets.id)),
    ),
  );
  const direct = database
    .select({ ...fields, valid: sql<number>`case when ${ownerMatches} then 1 else 0 end`.as("valid") })
    .from(policies)
    .innerJoin(policySets, eq(policySets.id, policies.policySetId))
    .where(scope);
  const linked = database
    .select({ ...fields, valid: sql<number>`case when ${linkValid} then 1 else 0 end`.as("valid") })
    .from(policySetPolicies)
    .innerJoin(policies, eq(policies.id, policySetPolicies.policyId))
    .innerJoin(policySets, eq(policySets.id, policySetPolicies.policySetId))
    .where(scope);
  return direct.union(linked).as("memberships");
}

export async function policiesForSets(
  database: PolicyDatabase,
  policySetIds: readonly string[],
  orgId: string,
): Promise<(Policy & { policySetId: string })[]> {
  if (!policySetIds.length) return [];
  // Evaluation must stop on inconsistent ownership, never silently skip a rule.
  const links = memberships(database, orgId, policySetIds);
  const rows = await database
    .select({ policy: getTableColumns(policies), policySetId: links.policySetId, valid: links.valid })
    .from(policies)
    .innerJoin(links, eq(links.id, policies.id));
  return rows.map(({ policy, policySetId, valid }) => {
    if (valid !== 1) throw new Error("Invalid policy set membership");
    return { ...policy, policySetId };
  });
}

export async function policyLinksForSets(
  database: PolicyDatabase,
  policySetIds: readonly string[],
  orgId: string,
): Promise<Link[]> {
  if (!policySetIds.length) return [];
  const links = memberships(database, orgId, policySetIds);
  return database
    .select({ id: links.id, policySetId: links.policySetId })
    .from(links)
    .where(eq(links.valid, 1))
    .orderBy(asc(links.id));
}

export async function policySetIdsByPolicy(
  database: PolicyDatabase,
  policyIds: readonly string[],
  orgId: string,
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (!policyIds.length) return result;
  const links = memberships(database, orgId, undefined, policyIds);
  for (const row of await database.select().from(links).where(eq(links.valid, 1)).orderBy(asc(links.policySetId))) {
    const ids = result.get(row.id) ?? [];
    ids.push(row.policySetId);
    result.set(row.id, ids);
  }
  return result;
}

export function inPolicySet(database: PolicyDatabase, setId: string, orgId: string): SQL {
  const links = memberships(database, orgId, [setId]);
  return inArray(policies.id, database.select({ id: links.id }).from(links).where(eq(links.valid, 1)));
}

// All competing membership, source and kind changes lock sets first, then
// policies in ID order. SQLite uses an immediate write transaction instead.
export const policyTransactionOptions = isPostgres ? undefined : { behavior: "immediate" as const };

export async function lockPolicySets(
  database: PolicyDatabase,
  ids: readonly string[],
  orgId: string,
): Promise<PolicySet[]> {
  if (!ids.length) return [];
  return database
    .select()
    .from(policySets)
    .where(and(eq(policySets.orgId, orgId), inArray(policySets.id, ids)))
    .orderBy(isPostgres ? sql`${policySets.id} FOR UPDATE` : asc(policySets.id));
}

export async function lockPolicies(
  database: PolicyDatabase,
  ids: readonly string[],
  orgId: string,
): Promise<Pick<Policy, "id" | "kind" | "policySetId">[]> {
  if (!ids.length) return [];
  return database
    .select({ id: policies.id, kind: policies.kind, policySetId: policies.policySetId })
    .from(policies)
    .where(and(inArray(policies.id, ids), shareablePolicy(database, orgId)))
    .orderBy(isPostgres ? sql`${policies.id} FOR UPDATE` : asc(policies.id));
}

export async function versionedPolicySetIds(database: PolicyDatabase, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const versions = database
    .select({ id: policySetVersions.policySetId })
    .from(policySetVersions)
    .where(inArray(policySetVersions.policySetId, ids));
  const sources = database
    .select({ id: sql<string>`${policies.policySetId}` })
    .from(policies)
    .where(
      and(
        inArray(policies.policySetId, ids),
        or(isNotNull(policies.sourcePath), isNotNull(policies.policySetVersionId)),
      ),
    );
  return new Set((await versions.union(sources)).map((row) => row.id));
}

export async function hasManualLinks(database: PolicyDatabase, id: string): Promise<boolean> {
  return (
    (await database.query.policySetPolicies.findFirst({
      where: eq(policySetPolicies.policySetId, id),
      columns: { id: true },
    })) !== undefined
  );
}

export async function detachManualPolicies(
  database: PolicyDatabase,
  set: PolicySet,
  ids?: readonly string[],
): Promise<void> {
  if (set.vcsRepo !== null || ids?.length === 0) return;
  await database
    .update(policies)
    .set({ orgId: set.orgId, policySetId: null })
    .where(
      and(
        eq(policies.policySetId, set.id),
        shareablePolicy(database, set.orgId),
        ids === undefined ? undefined : inArray(policies.id, ids),
      ),
    );
  await database
    .delete(policySetPolicies)
    .where(
      and(
        eq(policySetPolicies.policySetId, set.id),
        ids === undefined ? undefined : inArray(policySetPolicies.policyId, ids),
      ),
    );
}
