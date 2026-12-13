import { newResourceId } from "../lib/resource-id";
import { Elysia } from "elysia";
import { db } from "../db";
import {
  variableSets,
  variableSetWorkspaces,
  variableSetProjects,
  variableSetVariables,
  stackVariableSets,
  stacks,
  workspaces,
  projects,
  type users,
} from "../db/schema";
import { eq, and, asc, count, inArray, isNull, or, type SQL } from "drizzle-orm";
import { variableSetResource, variableSetVariableResource, variableSetVariableUpdate } from "../lib/response";
import {
  validVariableSetAttributes,
  validVariableSetVariableAttributes,
  isUniqueConstraintError,
} from "../lib/validation";
import { variableValueForWrite } from "../lib/variable-crypto";
import {
  caseInsensitiveLike,
  checkOrganizationPermission,
  checkProjectPermission,
  workspaceIdsForPermission,
  findAuthorizedVariableSet,
  scopedVarsetIds,
} from "../lib/utils";
import { pageRequest, pagination } from "../lib/pagination";
import {
  workspaceRelationshipIds,
  projectRelationshipIds,
  stackRelationshipIds,
  variableRelationshipResources,
} from "../lib/resource-relationships";
import { authPlugin } from "../auth";
import { cachedOrgById, cachedOrgByName } from "../lib/cached-lookups";

type SetObj = Readonly<{ status?: number | string; headers: Readonly<Record<string, string | number>> }>;

type ParamCtx = Readonly<{
  params: Readonly<Record<string, string>>;
  body?: unknown;
  user?: Readonly<typeof users.$inferSelect> | null;
  orgId: string | null;
  teamId: string | null;
  request: Readonly<{ url: string }>;
  set: SetObj;
}>;

type VarSetItem = Readonly<typeof variableSets.$inferSelect>;
type VarItem = Readonly<typeof variableSetVariables.$inferSelect>;

type ResItem = Readonly<{
  readonly id: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
}>;

function varsetListParams(request: ParamCtx["request"]): { search: string; projectFilter: string } {
  const url = new URL(request.url);
  return {
    search: url.searchParams.get("q")?.trim() ?? "",
    projectFilter: url.searchParams.get("filter[project][id]")?.trim() ?? "",
  };
}

function projectAssignments(projectId: string, includeOwned = true): SQL | undefined {
  const applied = db
    .select({ id: variableSetProjects.variableSetId })
    .from(variableSetProjects)
    .where(eq(variableSetProjects.projectId, projectId));
  const owner = eq(variableSets.parentProjectId, projectId);
  return or(
    includeOwned ? owner : and(owner, eq(variableSets.implicitProjectAssignment, true)),
    inArray(variableSets.id, applied),
  );
}

function groupLinks<T extends { variableSetId: string }>(rows: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const existing = groups.get(row.variableSetId);
    if (existing === undefined) groups.set(row.variableSetId, [row]);
    else existing.push(row);
  }
  return groups;
}

type Principal = Readonly<{ userId: string | undefined; orgId: string | null; teamId: string | null }>;

async function includeWorkspaces(
  orgId: string,
  ids: readonly string[],
  principal: Principal,
): Promise<Record<string, unknown>[]> {
  if (ids.length === 0) return [];
  // The provider imports attachments by workspace name. Only resolve names
  // that this principal could read through the workspace API.
  const allowed = await workspaceIdsForPermission(orgId, principal.userId, principal.orgId, principal.teamId, "read");
  const visible = allowed === null ? null : new Set(allowed);
  const selected = [...new Set(ids)].filter((id) => visible === null || visible.has(id));
  if (selected.length === 0) return [];
  const rows = await db.query.workspaces.findMany({
    where: and(eq(workspaces.orgId, orgId), inArray(workspaces.id, selected)),
    columns: { id: true, name: true },
    orderBy: [asc(workspaces.id)],
  });
  return rows.map(({ id, name }) => ({ type: "workspaces", id, attributes: { name } }));
}

async function hydrateVarsetRecords(
  records: readonly VarSetItem[],
  orgName: string,
  mode: "ids" | "expanded" | "restricted",
  principal?: Principal,
): Promise<Record<string, unknown>> {
  // By default load only identifiers, never variable values. Batch every
  // relationship by page so a hundred sets cost the same four queries as one.
  const first = records[0];
  if (first === undefined) return { data: [] };
  const setIds = records.map((r) => r.id);
  const [workspaceRows, projectRows, stackRows, variableRows] = await Promise.all([
    db.query.variableSetWorkspaces.findMany({
      where: inArray(variableSetWorkspaces.variableSetId, setIds),
      columns: { variableSetId: true, workspaceId: true },
    }),
    db.query.variableSetProjects.findMany({
      where: inArray(variableSetProjects.variableSetId, setIds),
      columns: { variableSetId: true, projectId: true },
    }),
    db.query.stackVariableSets.findMany({ where: inArray(stackVariableSets.variableSetId, setIds) }),
    mode === "expanded"
      ? db.query.variableSetVariables.findMany({
          where: inArray(variableSetVariables.variableSetId, setIds),
          columns: { valueEncrypted: false },
          orderBy: [asc(variableSetVariables.key), asc(variableSetVariables.id)],
        })
      : db.query.variableSetVariables.findMany({
          where: inArray(variableSetVariables.variableSetId, setIds),
          columns: { variableSetId: true, id: true },
        }),
  ]);
  const workspaceLinks = groupLinks(workspaceRows);
  const projectLinks = groupLinks(projectRows);
  const stackLinks = groupLinks(stackRows);
  const variables = groupLinks<(typeof variableRows)[number]>(variableRows);
  const data = await Promise.all(
    records.map(async (r) =>
      variableSetResource(r, {
        orgName,
        workspaceLinks: workspaceLinks.get(r.id) ?? [],
        projectLinks: projectLinks.get(r.id) ?? [],
        stackLinks: stackLinks.get(r.id) ?? [],
        variables: variables.get(r.id) ?? [],
        variableAccess: mode,
      }),
    ),
  );
  if (principal === undefined) return { data };
  const included = await includeWorkspaces(
    first.orgId,
    workspaceRows.map((row) => row.workspaceId),
    principal,
  );
  return { data, included };
}

async function variableSetPage(
  request: ParamCtx["request"],
  org: Readonly<{ id: string; name: string }>,
  filters: readonly (SQL | undefined)[],
  principal: Principal,
): Promise<Record<string, unknown>> {
  const { number, size } = pageRequest(request);
  const { search } = varsetListParams(request);
  const where = and(
    eq(variableSets.orgId, org.id),
    await scopedVarsetIds(org.id),
    ...filters,
    search === "" ? undefined : caseInsensitiveLike(variableSets.name, `%${search}%`),
  );

  const [records, countRows] = await Promise.all([
    db
      .select()
      .from(variableSets)
      .where(where)
      .orderBy(asc(variableSets.name), asc(variableSets.id))
      .limit(size)
      .offset((number - 1) * size),
    db.select({ total: count() }).from(variableSets).where(where),
  ]);
  const include = new URL(request.url).searchParams.get("include")?.split(",") ?? [];
  // Reading a workspace's variable metadata does not imply access to the
  // values on the owning sets. Expansion requires the same org grant as /vars.
  const mode = !include.includes("vars")
    ? "ids"
    : (await checkOrganizationPermission(org.id, principal.userId, principal.orgId, principal.teamId, "read-varsets"))
      ? "expanded"
      : "restricted";
  return {
    ...(await hydrateVarsetRecords(records, org.name, mode, include.includes("workspaces") ? principal : undefined)),
    ...pagination(request, number, size, countRows[0]?.total ?? 0),
  };
}

export async function workspaceVariableSetPage(
  request: ParamCtx["request"],
  workspace: Readonly<{ id: string; orgId: string; projectId: string | null }>,
  principal: Principal,
): Promise<Record<string, unknown>> {
  const applied = db
    .select({ id: variableSetWorkspaces.variableSetId })
    .from(variableSetWorkspaces)
    .where(eq(variableSetWorkspaces.workspaceId, workspace.id));
  const org = await cachedOrgById(workspace.orgId);
  const owner = workspace.projectId === null ? undefined : eq(variableSets.parentProjectId, workspace.projectId);
  const inherited = workspace.projectId === null ? undefined : projectAssignments(workspace.projectId, false);
  // An explicit link can outlive a workspace move. Respect the owning project
  // even when the relationship still exists.
  const filter = and(
    or(isNull(variableSets.parentProjectId), owner),
    or(eq(variableSets.global, true), inArray(variableSets.id, applied), inherited),
  );
  return variableSetPage(request, org ?? { id: workspace.orgId, name: workspace.orgId }, [filter], principal);
}

async function projectVariableSetPage({ params, user, orgId, teamId, request, set }: ParamCtx): Promise<unknown> {
  const project = await db.query.projects.findFirst({
    where: eq(projects.id, params["project_id"] ?? ""),
    columns: { id: true, orgId: true },
  });
  if (
    project === undefined ||
    !(await checkProjectPermission(project.id, project.orgId, user?.id, orgId, teamId, "read")) ||
    !(await checkOrganizationPermission(project.orgId, user?.id, orgId, teamId, "read-varsets"))
  ) {
    (set as { status: number }).status = 404;
    return { errors: [{ status: "404", title: "Not Found" }] };
  }
  const org = await cachedOrgById(project.orgId);
  const filter = or(eq(variableSets.global, true), projectAssignments(project.id));
  return variableSetPage(request, org ?? { id: project.orgId, name: project.orgId }, [filter], {
    userId: user?.id,
    orgId,
    teamId,
  });
}

const assignmentReaders = {
  workspaces: workspaceRelationshipIds,
  projects: projectRelationshipIds,
  stacks: stackRelationshipIds,
};
type AssignmentKind = keyof typeof assignmentReaders;
type Assignment = Readonly<{ kind: AssignmentKind; ids: readonly string[] }>;
type Store = Readonly<Pick<typeof db, "select" | "delete" | "insert">>;
type VarsetInput = Readonly<{
  implicitProjectAssignment: boolean;
  attributes: Readonly<Record<string, unknown>>;
  assignments: readonly Assignment[];
  variables: readonly Readonly<Record<string, unknown>>[];
}>;

function invalid(set: SetObj, detail: string): { errors: { status: string; title: string; detail: string }[] } {
  (set as { status: number }).status = 422;
  return { errors: [{ status: "422", title: "Unprocessable Entity", detail }] };
}

function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parentId(parent: unknown, orgName: string): string | null | undefined {
  const ref = object(object(parent)?.["data"]);
  if (ref?.["type"] === "organizations" && ref["id"] === orgName) return null;
  if (ref?.["type"] === "projects" && typeof ref["id"] === "string" && ref["id"] !== "") return ref["id"];
  return undefined;
}

function parseAssignments(relationships: Readonly<Record<string, unknown>>): Assignment[] | undefined {
  const assignments: Assignment[] = [];
  for (const kind of Object.keys(assignmentReaders) as AssignmentKind[]) {
    if (relationships[kind] === undefined) continue;
    const ids = assignmentReaders[kind](relationships[kind]);
    if (ids === undefined) return undefined;
    assignments.push({ kind, ids });
  }
  return assignments;
}

function inlineVariables(relation: unknown): Readonly<Record<string, unknown>>[] | undefined {
  if (relation === undefined) return [];
  const data = object(relation)?.["data"];
  if (!Array.isArray(data)) return undefined;
  const variables = [];
  for (const entry of data) {
    const variable = object(entry);
    const attributes = object(variable?.["attributes"]);
    if (variable?.["type"] !== "vars" || attributes === undefined || !validVariableSetVariableAttributes(attributes))
      return undefined;
    variables.push(attributes);
  }
  return variables;
}

// The provider sends relationships.parent, while existing Terrence clients
// use attributes.parent-project-id. Reject ambiguity and never reparent on PATCH.
function parseVarset(body: unknown, orgName?: string): VarsetInput | string {
  const data = object(object(body)?.["data"]);
  if (data?.["type"] !== "varsets") return "Expected a variable set";
  const relationships = data["relationships"] === undefined ? {} : object(data["relationships"]);
  if (relationships === undefined) return "Invalid variable set relationships";
  const assignments = parseAssignments(relationships);
  const variables = inlineVariables(relationships["vars"]);
  if (assignments === undefined || variables === undefined) return "Invalid variable set relationships";
  const attributes = object(data["attributes"]);
  const partial = orgName === undefined;
  const relationsOnly = partial && data["attributes"] === undefined && (assignments.length > 0 || variables.length > 0);
  if (!relationsOnly && !validVariableSetAttributes(attributes, partial)) return "Invalid variable set attributes";
  const owned = resolveParent(attributes ?? {}, relationships["parent"], orgName);
  if (typeof owned === "string") return owned;
  return {
    attributes: owned,
    assignments,
    variables,
    implicitProjectAssignment: relationships["parent"] === undefined,
  };
}

function resolveParent(
  attributes: Readonly<Record<string, unknown>>,
  parent: unknown,
  orgName?: string,
): Readonly<Record<string, unknown>> | string {
  const rawParent = attributes["parent-project-id"];
  if (orgName === undefined && (parent !== undefined || rawParent !== undefined))
    return "The owning project of a variable set cannot be changed";
  if (parent === undefined || orgName === undefined) return attributes;
  const id = parentId(parent, orgName);
  if (id === undefined || (rawParent !== undefined && rawParent !== id)) return "Invalid variable set parent";
  return { ...attributes, "parent-project-id": id };
}

async function validTargets(store: Store, record: VarSetItem, { kind, ids }: Assignment): Promise<boolean> {
  if (ids.length === 0) return true;
  const target = { workspaces, projects, stacks }[kind];
  const project = { projects: projects.id, stacks: stacks.projectId, workspaces: workspaces.projectId }[kind];
  const [row] = await store
    .select({ total: count() })
    .from(target)
    .where(
      and(
        eq(target.orgId, record.orgId),
        inArray(target.id, [...ids]),
        record.parentProjectId === null ? undefined : eq(project, record.parentProjectId),
      ),
    );
  return row?.total === ids.length;
}

async function removeAssignments(store: Store, id: string, { kind, ids }: Assignment, all: boolean): Promise<void> {
  const table = { workspaces: variableSetWorkspaces, projects: variableSetProjects, stacks: stackVariableSets }[kind];
  const targetId = {
    workspaces: variableSetWorkspaces.workspaceId,
    projects: variableSetProjects.projectId,
    stacks: stackVariableSets.stackId,
  }[kind];
  await store.delete(table).where(and(eq(table.variableSetId, id), all ? undefined : inArray(targetId, [...ids])));
}

async function addAssignments(store: Store, variableSetId: string, { kind, ids }: Assignment): Promise<void> {
  if (ids.length === 0) return;
  if (kind === "workspaces") {
    await store
      .insert(variableSetWorkspaces)
      .values(
        ids.map((workspaceId) => ({
          id: crypto.randomUUID(),
          variableSetId,
          workspaceId,
        })),
      )
      .onConflictDoNothing();
  } else if (kind === "projects") {
    await store
      .insert(variableSetProjects)
      .values(
        ids.map((projectId) => ({
          id: newResourceId("vsp"),
          variableSetId,
          projectId,
        })),
      )
      .onConflictDoNothing();
  } else {
    await store
      .insert(stackVariableSets)
      .values(ids.map((stackId) => ({ variableSetId, stackId })))
      .onConflictDoNothing();
  }
}

async function editAssignments(ctx: ParamCtx, kind: AssignmentKind, action: "add" | "remove"): Promise<unknown> {
  const { params, user, orgId, teamId, body, set } = ctx;
  const record = await findAuthorizedVariableSet(params["varset_id"] ?? "", user?.id, orgId, teamId, "manage-varsets");
  if (record === undefined) {
    (set as { status: number }).status = 404;
    return { errors: [{ status: "404", title: "Not Found" }] };
  }
  const ids = assignmentReaders[kind](body);
  if (ids === undefined) return invalid(set, `Invalid ${kind} relationships`);
  if (ids.length > 0) {
    const assignment = { kind, ids };
    if (action === "remove") await removeAssignments(db, record.id, assignment, false);
    else {
      if (!(await validTargets(db, record, assignment)))
        return invalid(set, "Assignments must belong to the variable set scope");
      await addAssignments(db, record.id, assignment);
    }
  }
  (set as { status: number }).status = 204;
  return {};
}

async function saveVarset(record: VarSetItem, input: VarsetInput, create: boolean, set: SetObj): Promise<unknown> {
  if (record.parentProjectId !== null && record.global === true)
    return invalid(set, "Project-owned variable sets cannot be global");
  const vars = await Promise.all(input.variables.map(async (attrs) => buildVarsetVariable(attrs, record.id)));
  try {
    const saved = await db.transaction(async (tx): Promise<boolean> => {
      if (
        create &&
        record.parentProjectId !== null &&
        !(await validTargets(tx, record, { kind: "projects", ids: [record.parentProjectId] }))
      )
        return false;
      for (const assignment of input.assignments) {
        if (!(await validTargets(tx, record, assignment))) return false;
      }
      if (create) await tx.insert(variableSets).values(record);
      else {
        const { name, description, global, priority } = record;
        await tx
          .update(variableSets)
          .set({ name, description, global, priority })
          .where(eq(variableSets.id, record.id));
      }
      for (const assignment of input.assignments) {
        // Only nested PATCH replaces. An explicit [] clears this relationship,
        // while omitted relationships and empty additive requests stay untouched.
        if (!create) await removeAssignments(tx, record.id, assignment, true);
        await addAssignments(tx, record.id, assignment);
      }
      if (vars.length > 0) await tx.insert(variableSetVariables).values(vars);
      return true;
    });
    if (!saved) return invalid(set, "Parent and assignments must belong to the variable set scope");
  } catch (error: unknown) {
    if (isUniqueConstraintError(error)) return invalid(set, "Variable key already exists in this set");
    throw error;
  }
  if (create) (set as { status: number }).status = 201;
  return { data: await variableSetResource(record) };
}

function buildVarsetUpdate(
  record: Readonly<{ name: string; description: string | null; global: boolean | null; priority: boolean | null }>,
  attributes: Record<string, unknown>,
): { name: string; description: string | null; global: boolean | null; priority: boolean | null } {
  return {
    name: typeof attributes["name"] === "string" ? attributes["name"].trim() : record.name,
    description:
      attributes["description"] === undefined
        ? record.description
        : typeof attributes["description"] === "string"
          ? attributes["description"]
          : null,
    global: typeof attributes["global"] === "boolean" ? attributes["global"] : record.global,
    priority: typeof attributes["priority"] === "boolean" ? attributes["priority"] : record.priority,
  };
}

function parseVarsetVariableAttributes(
  body: unknown,
  set: SetObj,
  partial = false,
): { attributes: Record<string, unknown> | undefined } | { error: unknown } {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data = payload["data"] as Record<string, unknown> | undefined;
  const attributes =
    typeof data?.["attributes"] === "object" && data["attributes"] !== null
      ? (data["attributes"] as Record<string, unknown>)
      : undefined;
  if (data?.["type"] !== "vars" || !validVariableSetVariableAttributes(attributes, partial)) {
    (set as { status: number }).status = 422;
    return {
      error: { errors: [{ status: "422", title: "Unprocessable Entity", detail: "Invalid variable attributes" }] },
    };
  }
  return { attributes };
}

async function buildVarsetVariable(
  attributes: Record<string, unknown> | undefined,
  variableSetId: string,
): Promise<{
  id: string;
  variableSetId: string;
  key: string;
  value: string;
  valueEncrypted: string | null;
  category: string;
  sensitive: boolean;
  hcl: boolean;
  description: string | null;
}> {
  const key = typeof attributes?.["key"] === "string" ? attributes["key"] : "";
  const rawValue = typeof attributes?.["value"] === "string" ? attributes["value"] : "";
  const category = typeof attributes?.["category"] === "string" ? attributes["category"] : "terraform";
  const sensitive = typeof attributes?.["sensitive"] === "boolean" ? attributes["sensitive"] : false;
  const hcl = typeof attributes?.["hcl"] === "boolean" ? attributes["hcl"] : false;
  const description = typeof attributes?.["description"] === "string" ? attributes["description"] : null;
  // Sensitive values are encrypted at rest (todo 167/168).
  const stored = await variableValueForWrite(sensitive, rawValue);
  return {
    id: newResourceId("var"),
    variableSetId,
    key,
    value: stored.value,
    valueEncrypted: stored.valueEncrypted,
    category,
    sensitive,
    hcl,
    description,
  };
}

async function refreshVarsetVariableEncryption(values: Record<string, unknown>, current: VarItem): Promise<void> {
  // Re-encrypt when the value or sensitive flag changed (todo 167-169).
  const sensitiveNow = values["sensitive"] === true;
  const valueChanged = values["value"] !== current.value;
  const sensitiveChanged = sensitiveNow !== (current.sensitive === true);
  if (valueChanged || sensitiveChanged) {
    const stored = await variableValueForWrite(sensitiveNow, values["value"] as string);
    values["value"] = stored.value;
    values["valueEncrypted"] = stored.valueEncrypted;
  } else {
    values["valueEncrypted"] = current.valueEncrypted;
  }
}

export const varsetRoutes = new Elysia({ name: "varsets" })
  .use(authPlugin)
  .get(
    "/api/v2/organizations/:org_name/varsets",
    async ({ params, user, orgId, teamId, request, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (org === undefined || !(await checkOrganizationPermission(org.id, user?.id, orgId, teamId, "read-varsets"))) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { projectFilter } = varsetListParams(request);
      const conditions: (SQL | undefined)[] = [];
      if (projectFilter !== "") conditions.push(projectAssignments(projectFilter));
      return variableSetPage(request, org, conditions, { userId: user?.id, orgId, teamId });
    },
  )
  .get("/api/v2/projects/:project_id/varsets", projectVariableSetPage)
  .post(
    "/api/v2/organizations/:org_name/varsets",
    async ({ params, user, orgId, teamId, body, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, orgId, teamId, "manage-varsets"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const input = parseVarset(body, org.name);
      if (typeof input === "string") return invalid(set, input);
      const parent = input.attributes["parent-project-id"];
      const record = {
        id: newResourceId("varset"),
        orgId: org.id,
        parentProjectId: typeof parent === "string" ? parent : null,
        implicitProjectAssignment: input.implicitProjectAssignment,
        ...buildVarsetUpdate({ name: "", description: null, global: false, priority: false }, input.attributes),
      };
      return saveVarset(record, input, true, set);
    },
  )
  .get("/api/v2/varsets/:varset_id", async ({ params, user, orgId, teamId, set }: ParamCtx): Promise<unknown> => {
    const varsetId = params["varset_id"] ?? "";
    const record = await findAuthorizedVariableSet(varsetId, user?.id, orgId, teamId);
    if (record === undefined) {
      (set as { status: number }).status = 404;
      return { errors: [{ status: "404", title: "Not Found" }] };
    }
    return { data: await variableSetResource(record) };
  })
  .patch(
    "/api/v2/varsets/:varset_id",
    async ({ params, user, orgId, teamId, body, set }: ParamCtx): Promise<unknown> => {
      const varsetId = params["varset_id"] ?? "";
      const record = await findAuthorizedVariableSet(varsetId, user?.id, orgId, teamId, "manage-varsets");
      if (record === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const input = parseVarset(body);
      if (typeof input === "string") return invalid(set, input);
      const updated = { ...record, ...buildVarsetUpdate(record, input.attributes) };
      return saveVarset(updated, input, false, set);
    },
  )
  .delete(
    "/api/v2/varsets/:varset_id",
    async ({
      params,
      user,
      orgId,
      teamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const varsetId = params["varset_id"] ?? "";
      const record = await findAuthorizedVariableSet(varsetId, user?.id, orgId, teamId, "manage-varsets");
      if (record === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.delete(variableSets).where(eq(variableSets.id, record.id));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .post("/api/v2/varsets/:varset_id/relationships/workspaces", async (ctx: ParamCtx) =>
    editAssignments(ctx, "workspaces", "add"),
  )
  .get(
    "/api/v2/varsets/:varset_id/relationships/workspaces",
    async ({ params, user, orgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const varsetId = params["varset_id"] ?? "";
      const record = await findAuthorizedVariableSet(varsetId, user?.id, orgId, teamId);
      if (record === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const links = await db.query.variableSetWorkspaces.findMany({
        where: eq(variableSetWorkspaces.variableSetId, record.id),
        orderBy: [asc(variableSetWorkspaces.workspaceId)],
      });
      return {
        data: links.map(
          (link: { readonly workspaceId: string }): Record<string, string> => ({
            id: link.workspaceId,
            type: "workspaces",
          }),
        ),
      };
    },
  )
  .delete("/api/v2/varsets/:varset_id/relationships/workspaces", async (ctx: ParamCtx) =>
    editAssignments(ctx, "workspaces", "remove"),
  )
  .post("/api/v2/varsets/:varset_id/relationships/projects", async (ctx: ParamCtx) =>
    editAssignments(ctx, "projects", "add"),
  )
  .delete("/api/v2/varsets/:varset_id/relationships/projects", async (ctx: ParamCtx) =>
    editAssignments(ctx, "projects", "remove"),
  )
  .post("/api/v2/varsets/:varset_id/relationships/stacks", async (ctx: ParamCtx) =>
    editAssignments(ctx, "stacks", "add"),
  )
  .delete("/api/v2/varsets/:varset_id/relationships/stacks", async (ctx: ParamCtx) =>
    editAssignments(ctx, "stacks", "remove"),
  )
  // relationships/vars
  .get(
    "/api/v2/varsets/:varset_id/relationships/vars",
    async ({ params, user, orgId, teamId, request, set }: ParamCtx): Promise<unknown> => {
      const varsetId = params["varset_id"] ?? "";
      const record = await findAuthorizedVariableSet(varsetId, user?.id, orgId, teamId);
      if (record === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { number, size } = pageRequest(request);
      const where = eq(variableSetVariables.variableSetId, record.id);
      const [variables, countRows] = await Promise.all([
        db.query.variableSetVariables.findMany({
          where,
          orderBy: [asc(variableSetVariables.key)],
          limit: size,
          offset: (number - 1) * size,
        }),
        db.select({ total: count() }).from(variableSetVariables).where(where),
      ]);
      const totalCount = countRows[0]?.total ?? 0;
      return {
        data: variables.map((v: VarItem): Record<string, unknown> => variableSetVariableResource(v)),
        ...pagination(request, number, size, totalCount),
      };
    },
  )
  .get(
    "/api/v2/varsets/:varset_id/relationships/vars/:var_id",
    async ({ params, user, orgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const varsetId = params["varset_id"] ?? "";
      const varId = params["var_id"] ?? "";
      const record = await findAuthorizedVariableSet(varsetId, user?.id, orgId, teamId);
      const variable =
        record !== undefined
          ? await db.query.variableSetVariables.findFirst({
              where: and(eq(variableSetVariables.id, varId), eq(variableSetVariables.variableSetId, record.id)),
            })
          : undefined;
      if (variable === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: variableSetVariableResource(variable) };
    },
  )
  .post(
    "/api/v2/varsets/:varset_id/relationships/vars",
    async ({ params, user, orgId, teamId, body, set }: ParamCtx): Promise<unknown> => {
      const varsetId = params["varset_id"] ?? "";
      const record = await findAuthorizedVariableSet(varsetId, user?.id, orgId, teamId, "manage-varsets");
      if (record === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const parsed = parseVarsetVariableAttributes(body, set);
      if ("error" in parsed) return parsed.error;
      const variable = await buildVarsetVariable(parsed.attributes, record.id);
      try {
        await db.insert(variableSetVariables).values(variable);
      } catch (error: unknown) {
        if (isUniqueConstraintError(error)) {
          (set as { status: number }).status = 422;
          return {
            errors: [
              { status: "422", title: "Unprocessable Entity", detail: "Variable key already exists in this set" },
            ],
          };
        }
        throw error;
      }
      (set as { status: number }).status = 201;
      return { data: variableSetVariableResource(variable) };
    },
  )
  .patch(
    "/api/v2/varsets/:varset_id/relationships/vars",
    async ({ params, user, orgId, teamId, body, set }: ParamCtx): Promise<unknown> => {
      const varsetId = params["varset_id"] ?? "";
      const record = await findAuthorizedVariableSet(varsetId, user?.id, orgId, teamId, "manage-varsets");
      if (record === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const relationship = variableRelationshipResources(body);
      if (relationship === undefined) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: "Invalid variable resources" }] };
      }
      // JSON:API no-op: an explicit empty bulk PATCH does nothing (the reference format accepts it).
      if (relationship.resources.length === 0) {
        (set as { status: number }).status = 204;
        return {};
      }
      if (
        (relationship.resources as ResItem[]).some(
          (item: ResItem): boolean => !validVariableSetVariableAttributes(item.attributes, true),
        )
      ) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: "Invalid variable resources" }] };
      }
      const ids = (relationship.resources as ResItem[]).map((item: ResItem): string => item.id);
      const variables = await db.query.variableSetVariables.findMany({
        where: and(eq(variableSetVariables.variableSetId, record.id), inArray(variableSetVariables.id, ids)),
      });
      if (variables.length !== ids.length) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const byId = new Map(variables.map((v: VarItem): [string, VarItem] => [v.id, v]));
      const updates = await Promise.all(
        (relationship.resources as ResItem[]).map(
          async (item: ResItem): Promise<{ variable: VarItem; values: Record<string, unknown> }> => {
            const v = byId.get(item.id);
            if (v === undefined) throw new Error("Variable not found");
            const base = variableSetVariableUpdate(
              v,
              item.attributes as Parameters<typeof variableSetVariableUpdate>[1],
            );
            await refreshVarsetVariableEncryption(base, v);
            return { variable: v, values: base };
          },
        ),
      );
      try {
        await db.transaction(async (tx: unknown): Promise<void> => {
          const t = tx as typeof db;
          // Independent same-shaped updates: run them concurrently inside the
          // transaction so a single queue tick is one round-trip, not N.
          await Promise.all(
            updates.map(
              async (u): Promise<unknown> =>
                t.update(variableSetVariables).set(u.values).where(eq(variableSetVariables.id, u.variable.id)),
            ),
          );
        });
      } catch (error: unknown) {
        if (isUniqueConstraintError(error)) {
          (set as { status: number }).status = 422;
          return {
            errors: [
              { status: "422", title: "Unprocessable Entity", detail: "Variable key already exists in this set" },
            ],
          };
        }
        throw error;
      }
      const resources = updates.map(
        (
          u: Readonly<{ readonly variable: VarItem; readonly values: Readonly<Record<string, unknown>> }>,
        ): Record<string, unknown> => variableSetVariableResource({ ...u.variable, ...u.values }),
      );

      return { data: relationship.many ? resources : resources[0] };
    },
  )
  .delete(
    "/api/v2/varsets/:varset_id/relationships/vars",
    async ({
      params,
      user,
      orgId,
      teamId,
      body,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string; detail?: string }[] }> => {
      const varsetId = params["varset_id"] ?? "";
      const record = await findAuthorizedVariableSet(varsetId, user?.id, orgId, teamId, "manage-varsets");
      if (record === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const relationship = variableRelationshipResources(body);
      if (relationship === undefined) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: "Invalid variable resources" }] };
      }
      // JSON:API no-op: an explicit empty bulk DELETE does nothing (the reference format accepts it).
      if (relationship.resources.length === 0) {
        (set as { status: number }).status = 204;
        return {};
      }
      const ids = (relationship.resources as ResItem[]).map((item: ResItem): string => item.id);
      const variables = await db.query.variableSetVariables.findMany({
        where: and(eq(variableSetVariables.variableSetId, record.id), inArray(variableSetVariables.id, ids)),
      });
      if (variables.length !== ids.length) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db
        .delete(variableSetVariables)
        .where(and(eq(variableSetVariables.variableSetId, record.id), inArray(variableSetVariables.id, ids)));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .patch(
    "/api/v2/varsets/:varset_id/relationships/vars/:var_id",
    async ({ params, user, orgId, teamId, body, set }: ParamCtx): Promise<unknown> => {
      const varsetId = params["varset_id"] ?? "";
      const varId = params["var_id"] ?? "";
      const record = await findAuthorizedVariableSet(varsetId, user?.id, orgId, teamId, "manage-varsets");
      const variable =
        record !== undefined
          ? await db.query.variableSetVariables.findFirst({
              where: and(eq(variableSetVariables.id, varId), eq(variableSetVariables.variableSetId, record.id)),
            })
          : undefined;
      if (record === undefined || variable === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const parsed = parseVarsetVariableAttributes(body, set, true);
      if ("error" in parsed) return parsed.error;
      const updated = variableSetVariableUpdate(
        variable,
        parsed.attributes as Parameters<typeof variableSetVariableUpdate>[1],
      );
      await refreshVarsetVariableEncryption(updated, variable);
      try {
        await db.update(variableSetVariables).set(updated).where(eq(variableSetVariables.id, variable.id));
      } catch (error: unknown) {
        if (isUniqueConstraintError(error)) {
          (set as { status: number }).status = 422;
          return {
            errors: [
              { status: "422", title: "Unprocessable Entity", detail: "Variable key already exists in this set" },
            ],
          };
        }
        throw error;
      }
      return { data: variableSetVariableResource({ ...variable, ...updated }) };
    },
  )
  .delete(
    "/api/v2/varsets/:varset_id/relationships/vars/:var_id",
    async ({
      params,
      user,
      orgId,
      teamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const varsetId = params["varset_id"] ?? "";
      const varId = params["var_id"] ?? "";
      const record = await findAuthorizedVariableSet(varsetId, user?.id, orgId, teamId, "manage-varsets");
      const variable =
        record !== undefined
          ? await db.query.variableSetVariables.findFirst({
              where: and(eq(variableSetVariables.id, varId), eq(variableSetVariables.variableSetId, record.id)),
            })
          : undefined;
      if (record === undefined || variable === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.delete(variableSetVariables).where(eq(variableSetVariables.id, variable.id));
      (set as { status: number }).status = 204;
      return {};
    },
  );
