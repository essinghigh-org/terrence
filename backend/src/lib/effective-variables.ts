import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { db } from "../db";
import {
  variableSets,
  variableSetProjects,
  variableSetVariables,
  variableSetWorkspaces,
  workspaceVariables,
} from "../db/schema";
import { variableValueForRead } from "./variable-crypto";
import { compareCodePoints, compareVariableSets } from "./variable-set-precedence";

type WorkspaceVariable = typeof workspaceVariables.$inferSelect;
type ExecutionVariable = {
  key: string;
  value: string;
  category: string;
  hcl: boolean;
  priority: boolean;
  sensitive: boolean;
};
type Override = Readonly<Omit<ExecutionVariable, "priority">>;

type Winner<T> =
  | { readonly source: "workspace"; readonly variable: T }
  | {
      readonly source: "varset";
      readonly variable: typeof variableSetVariables.$inferSelect;
      readonly setId: string;
      readonly setName: string;
      readonly priority: boolean;
    };
export type EffectiveVariable = Winner<WorkspaceVariable>;

// Each link is unique per (set, target), so a set attached by multiple paths
// still yields one row per variable. Never send an unbounded list of set IDs
// back as SQL parameters, or load unrelated organizations' variable values.
async function inheritedVariables(
  workspaceId: string,
  orgId: string,
  projectId: string | null,
  sensitiveOnly: boolean,
) {
  const owner = projectId === null ? undefined : eq(variableSets.parentProjectId, projectId);
  // Project ownership constrains explicit links even after a workspace moves.
  // Redaction is deliberately conservative. A past run may still contain a
  // sensitive value that is no longer available to new execution requests.
  const withinOwner = sensitiveOnly ? undefined : or(isNull(variableSets.parentProjectId), owner);
  const implicit =
    owner === undefined || sensitiveOnly ? owner : and(owner, eq(variableSets.implicitProjectAssignment, true));
  return db
    .select({
      variable: variableSetVariables,
      set: {
        id: variableSets.id,
        name: variableSets.name,
        parentProjectId: variableSets.parentProjectId,
        global: variableSets.global,
        priority: variableSets.priority,
      },
      workspaceLink: variableSetWorkspaces.variableSetId,
      projectLink: variableSetProjects.variableSetId,
    })
    .from(variableSets)
    .leftJoin(
      variableSetWorkspaces,
      and(eq(variableSetWorkspaces.variableSetId, variableSets.id), eq(variableSetWorkspaces.workspaceId, workspaceId)),
    )
    .leftJoin(
      variableSetProjects,
      and(
        eq(variableSetProjects.variableSetId, variableSets.id),
        projectId === null ? sql`false` : eq(variableSetProjects.projectId, projectId),
      ),
    )
    .innerJoin(variableSetVariables, eq(variableSetVariables.variableSetId, variableSets.id))
    .where(
      and(
        eq(variableSets.orgId, orgId),
        sensitiveOnly ? eq(variableSetVariables.sensitive, true) : undefined,
        withinOwner,
        or(
          eq(variableSets.global, true),
          isNotNull(variableSetWorkspaces.variableSetId),
          isNotNull(variableSetProjects.variableSetId),
          implicit,
        ),
      ),
    );
}

async function candidates<T extends Override = never>(
  workspaceId: string,
  orgId: string,
  projectId: string | null,
  sensitiveOnly: boolean,
  overrides?: readonly T[],
) {
  return Promise.all([
    overrides ??
      db.query.workspaceVariables.findMany({
        where: and(
          eq(workspaceVariables.workspaceId, workspaceId),
          sensitiveOnly ? eq(workspaceVariables.sensitive, true) : undefined,
        ),
      }),
    inheritedVariables(workspaceId, orgId, projectId, sensitiveOnly),
  ]);
}

/** The explainer must scrub even shadowed inputs that could appear in an older log. */
export async function sensitiveVariableValues(
  workspaceId: string,
  orgId: string,
  projectId: string | null,
): Promise<string[]> {
  const [workspace, inherited] = await candidates(workspaceId, orgId, projectId, true);
  const values: string[] = [];
  for (const row of workspace) values.push(await variableValueForRead(row));
  for (const row of inherited) values.push(await variableValueForRead(row.variable));
  return values;
}

async function winners<T extends Override = never>(
  workspaceId: string,
  orgId: string,
  projectId: string | null,
  overrides?: readonly T[],
): Promise<Winner<WorkspaceVariable | T>[]> {
  const [workspace, inherited] = await candidates(workspaceId, orgId, projectId, false, overrides);
  const workspaceSetIds = new Set<string>();
  const projectSetIds = new Set<string>();
  const sets = new Map<string, (typeof inherited)[number]["set"]>();
  for (const { set, workspaceLink, projectLink } of inherited) {
    sets.set(set.id, set);
    if (workspaceLink !== null) workspaceSetIds.add(set.id);
    if (projectLink !== null) projectSetIds.add(set.id);
  }
  const ordered = [...sets.values()].sort((a, b) => compareVariableSets(a, b, workspaceSetIds, projectSetIds));
  const rank = new Map(ordered.map((set, i) => [set.id, i]));
  inherited.sort(
    (a, b) => (rank.get(a.set.id) ?? 0) - (rank.get(b.set.id) ?? 0) || compareCodePoints(a.variable.id, b.variable.id),
  );
  const result = new Map<string, Winner<WorkspaceVariable | T>>();
  const overlay = (priority: boolean): void => {
    for (const { variable, set } of inherited) {
      if ((set.priority === true) !== priority) continue;
      result.set(`${variable.category}:${variable.key}`, {
        source: "varset",
        variable,
        setId: set.id,
        setName: set.name,
        priority,
      });
    }
  };
  overlay(false);
  for (const variable of workspace) {
    result.set(`${variable.category}:${variable.key}`, { source: "workspace", variable });
  }
  overlay(true);
  return [...result.values()];
}

/** Display and provenance consume stored rows. No decryption on the API path. */
export async function effectiveWorkspaceVariables(
  workspaceId: string,
  orgId: string,
  projectId: string | null,
): Promise<EffectiveVariable[]> {
  const rows = await winners(workspaceId, orgId, projectId);
  return rows.sort(
    (left, right) =>
      compareCodePoints(left.variable.key, right.variable.key) ||
      compareCodePoints(left.variable.id, right.variable.id),
  );
}

/** Decrypt only the winners. Never expose the stored ciphertext in execution inputs. */
export async function executionVariables(
  workspaceId: string,
  orgId: string,
  projectId: string | null,
  overrides?: readonly Override[],
): Promise<ExecutionVariable[]> {
  const result: ExecutionVariable[] = [];
  for (const entry of await winners(workspaceId, orgId, projectId, overrides)) {
    const variable = entry.variable;
    result.push({
      key: variable.key,
      category: variable.category,
      hcl: variable.hcl === true,
      sensitive: variable.sensitive === true,
      value: await variableValueForRead(variable),
      priority: entry.source === "varset" && entry.priority,
    });
  }
  return result;
}
