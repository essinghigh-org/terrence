import { and, asc, count, eq, exists, inArray, notExists, notInArray, or, sql, type SQL } from "drizzle-orm";
import { Elysia } from "elysia";
import { authPlugin } from "../auth";
import { db, isPostgres } from "../db";
import {
  organizations,
  projects,
  providerSetProjects,
  providerSets,
  providerSetWorkspaces,
  type users,
  workspaces,
} from "../db/schema";
import { cachedOrgByName } from "../lib/cached-lookups";
import { databaseConstraint } from "../lib/database-errors";
import { pageRequest, pagination, type RequestWithUrl } from "../lib/pagination";
import { currentTokenScopes } from "../lib/request-scope";
import { newResourceId } from "../lib/resource-id";
import { projectRelationshipIds, workspaceRelationshipIds } from "../lib/resource-relationships";
import { apiError, checkOrganizationPermission, notFound, scopeWorkspaceIdsForOrg } from "../lib/utils";

type ParamCtx = Readonly<{
  params: Readonly<Record<string, string>>;
  body?: unknown;
  user?: Readonly<typeof users.$inferSelect> | null;
  orgId: string | null;
  teamId: string | null;
  request: RequestWithUrl & Readonly<{ method: string }>;
  set: { status?: number | string };
}>;

type ProviderSetRow = Readonly<typeof providerSets.$inferSelect>;
type Attributes = Omit<ProviderSetRow, "id" | "orgId" | "createdAt">;
type Store = Readonly<Pick<typeof db, "select" | "insert" | "delete" | "update">>;
type Targets = Readonly<{ workspaces: readonly string[]; projects: readonly string[] }>;
type Scope = Readonly<{ workspaces: ReadonlySet<string>; projects: ReadonlySet<string> }>;
type Access = Readonly<{ id: string; name: string; scope: Scope | null }>;
type Assignments = Readonly<{
  workspaces: readonly string[] | undefined;
  projects: readonly string[] | undefined;
}>;
type Input = Assignments & Readonly<{ attributes: Attributes }>;
const emptyTargets: Targets = { workspaces: [], projects: [] };

async function organizationForSet(id: string): Promise<{ id: string; name: string } | undefined> {
  const [org] = await db
    .select({ id: organizations.id, name: organizations.name })
    .from(providerSets)
    .innerJoin(organizations, eq(organizations.id, providerSets.orgId))
    .where(eq(providerSets.id, id));
  return org;
}

async function authorizedOrganization({ params, user, orgId, teamId }: ParamCtx): Promise<Access | undefined> {
  const id = params["provider_set_id"];
  const org = id === undefined ? await cachedOrgByName(params["org_name"] ?? "") : await organizationForSet(id);
  if (org === undefined || !(await checkOrganizationPermission(org.id, user?.id, orgId, teamId, "manage-providers")))
    return undefined;
  const token = currentTokenScopes();
  const ids = token === null ? null : await scopeWorkspaceIdsForOrg(token, org.id);
  const scope = ids === null ? null : { workspaces: new Set(ids), projects: new Set(token?.projects ?? []) };
  return { id: org.id, name: org.name, scope };
}

// Every endpoint exposes or manages the entire configuration. A restricted
// token must cover every assignment, including when counting and paging sets.
function visibleSets({ id, scope }: Access): SQL | undefined {
  const org = eq(providerSets.orgId, id);
  if (scope === null) return org;
  const ws = eq(providerSetWorkspaces.providerSetId, providerSets.id);
  const prj = eq(providerSetProjects.providerSetId, providerSets.id);
  return and(
    org,
    eq(providerSets.global, false),
    or(
      exists(db.select().from(providerSetWorkspaces).where(ws)),
      exists(db.select().from(providerSetProjects).where(prj)),
    ),
    notExists(
      db
        .select()
        .from(providerSetWorkspaces)
        .where(and(ws, notInArray(providerSetWorkspaces.workspaceId, [...scope.workspaces]))),
    ),
    notExists(
      db
        .select()
        .from(providerSetProjects)
        .where(and(prj, notInArray(providerSetProjects.projectId, [...scope.projects]))),
    ),
  );
}

function scopeAllows(scope: Scope | null, targets: Targets): boolean {
  if (scope === null) return true;
  if (targets.workspaces.length + targets.projects.length === 0) return false;
  return (
    targets.workspaces.every((id) => scope.workspaces.has(id)) && targets.projects.every((id) => scope.projects.has(id))
  );
}

// Load one page in two queries. Keep the organization check on reads too,
// since a workspace can subsequently move to another organization.
async function targetsBySet(store: Store, orgId: string, ids: readonly string[]): Promise<Map<string, Targets>> {
  const bySet = new Map<string, { workspaces: string[]; projects: string[] }>();
  if (ids.length === 0) return bySet;
  for (const id of ids) bySet.set(id, { workspaces: [], projects: [] });
  const [workspaceLinks, projectLinks] = await Promise.all([
    store
      .select({ setId: providerSetWorkspaces.providerSetId, id: providerSetWorkspaces.workspaceId })
      .from(providerSetWorkspaces)
      .innerJoin(workspaces, eq(workspaces.id, providerSetWorkspaces.workspaceId))
      .where(and(eq(workspaces.orgId, orgId), inArray(providerSetWorkspaces.providerSetId, [...ids])))
      .orderBy(asc(providerSetWorkspaces.workspaceId)),
    store
      .select({ setId: providerSetProjects.providerSetId, id: providerSetProjects.projectId })
      .from(providerSetProjects)
      .innerJoin(projects, eq(projects.id, providerSetProjects.projectId))
      .where(and(eq(projects.orgId, orgId), inArray(providerSetProjects.providerSetId, [...ids])))
      .orderBy(asc(providerSetProjects.projectId)),
  ]);
  for (const { setId, id } of workspaceLinks) bySet.get(setId)?.workspaces.push(id);
  for (const { setId, id } of projectLinks) bySet.get(setId)?.projects.push(id);
  return bySet;
}

function providerSetResource(row: ProviderSetRow, orgName: string, targets: Targets): Record<string, unknown> {
  return {
    id: row.id,
    type: "provider-sets",
    attributes: {
      name: row.name,
      description: row.description,
      "provider-source": row.providerSource,
      "configuration-hcl": row.configurationHcl,
      global: row.global === true,
      priority: row.priority,
      "created-at": new Date(row.createdAt).toISOString(),
    },
    relationships: {
      organization: { data: { id: orgName, type: "organizations" } },
      workspaces: { data: targets.workspaces.map((id) => ({ type: "workspaces", id })) },
      projects: { data: targets.projects.map((id) => ({ type: "projects", id })) },
    },
  };
}

async function resources(org: Access, rows: readonly ProviderSetRow[]): Promise<Record<string, unknown>[]> {
  const bySet = await targetsBySet(
    db,
    org.id,
    rows.map((row) => row.id),
  );
  return rows.flatMap((row) => {
    const targets = bySet.get(row.id) ?? emptyTargets;
    // A set may have been reassigned since the page query.
    return scopeAllows(org.scope, targets) ? [providerSetResource(row, org.name, targets)] : [];
  });
}

function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function providerSourceAddress(source: unknown): string | undefined {
  if (typeof source !== "string" || !/^(?:[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(source))
    return undefined;
  return source.split("/").length === 2 ? `registry.terraform.io/${source}` : source;
}

// go-tfe v1 PATCH sends underscored names. Its POST and v2 both use dashes.
function configuration(
  attrs: Readonly<Record<string, unknown>>,
  previous?: ProviderSetRow,
): Pick<Attributes, "providerSource" | "configurationHcl"> | string {
  for (const key of ["provider-source", "configuration-hcl"]) {
    const alias = attrs[key.replace("-", "_")];
    if (alias !== undefined && attrs[key] !== undefined && alias !== attrs[key]) return `Conflicting values for ${key}`;
  }
  const source = attrs["provider-source"] === undefined ? attrs["provider_source"] : attrs["provider-source"];
  const hcl = attrs["configuration-hcl"] === undefined ? attrs["configuration_hcl"] : attrs["configuration-hcl"];
  const providerSource = source === undefined ? previous?.providerSource : providerSourceAddress(source);
  if (providerSource === undefined) return "Invalid provider-source";
  if (previous !== undefined && hcl == null)
    return { providerSource, configurationHcl: hcl === null ? null : previous.configurationHcl };
  if (typeof hcl !== "string" || hcl.trim() === "") return "configuration-hcl is required";
  return { providerSource, configurationHcl: hcl };
}

function attributes(attrs: Readonly<Record<string, unknown>>, previous?: ProviderSetRow): Attributes | string {
  const base = previous ?? { name: "", description: null, global: false, priority: false };
  const {
    name = base.name,
    description = base.description,
    global = base.global === true,
    priority = base.priority,
  } = attrs;
  // PATCH must not require a rename just to edit a set created under the old naming rules.
  if (typeof name !== "string" || (name !== previous?.name && !/^[^/\s]+$/.test(name)))
    return "Invalid provider set name";
  if (description !== null && typeof description !== "string") return "Invalid provider set description";
  if (typeof global !== "boolean" || typeof priority !== "boolean") return "global and priority must be booleans";
  const config = configuration(attrs, previous);
  if (typeof config === "string") return config;
  return { name, description, global, priority, ...config };
}

function assignments(rel: Readonly<Record<string, unknown>>, orgName: string): Assignments | string {
  if (Object.keys(rel).some((key) => !["organization", "workspaces", "projects"].includes(key)))
    return "Invalid provider set relationships";
  if (rel["organization"] !== undefined) {
    const org = object(object(rel["organization"])?.["data"]);
    if (org?.["type"] !== "organizations" || org["id"] !== orgName) return "Invalid provider set organization";
  }
  const ws = workspaceRelationshipIds(rel["workspaces"]);
  const prj = projectRelationshipIds(rel["projects"]);
  if (rel["workspaces"] !== undefined && ws === undefined) return "Invalid Workspaces";
  if (rel["projects"] !== undefined && prj === undefined) return "Invalid Projects";
  return { workspaces: ws?.sort(), projects: prj?.sort() };
}

function parseInput(body: unknown, orgName: string, previous?: ProviderSetRow): Input | string {
  const data = object(object(body)?.["data"]);
  if (data?.["type"] !== "provider-sets") return "Expected a provider set";
  if (data["id"] !== undefined && data["id"] !== previous?.id) return "Invalid provider set ID";
  const attrs = data["attributes"] === undefined ? {} : object(data["attributes"]);
  const rel = data["relationships"] === undefined ? {} : object(data["relationships"]);
  if (attrs === undefined || rel === undefined) return "Invalid provider set attributes or relationships";
  const values = attributes(attrs, previous);
  if (typeof values === "string") return values;
  const targets = assignments(rel, orgName);
  if (typeof targets === "string") return targets;
  return { attributes: values, ...targets };
}

// Limit statements to 900 binds even when replacing thousands of targets.
const batchSize = 300;

async function validTargets(
  store: Store,
  orgId: string,
  kind: keyof Targets,
  ids: readonly string[],
): Promise<boolean> {
  const table = kind === "workspaces" ? workspaces : projects;
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    const batch = ids.slice(offset, offset + batchSize);
    const filter = and(eq(table.orgId, orgId), inArray(table.id, batch));
    const matches = await store
      .select({ id: table.id })
      .from(table)
      .where(isPostgres ? sql`${filter} FOR SHARE` : filter);
    if (matches.length !== batch.length) return false;
  }
  return true;
}

async function replaceTargets(
  store: Store,
  providerSetId: string,
  input: Assignments,
  creating: boolean,
): Promise<void> {
  for (const kind of ["workspaces", "projects"] as const) {
    const ids = input[kind];
    if (ids === undefined) continue;
    const table = kind === "workspaces" ? providerSetWorkspaces : providerSetProjects;
    if (!creating) await store.delete(table).where(eq(table.providerSetId, providerSetId));
    for (let offset = 0; offset < ids.length; offset += batchSize) {
      const batch = ids.slice(offset, offset + batchSize);
      if (kind === "workspaces") {
        await store
          .insert(providerSetWorkspaces)
          .values(batch.map((workspaceId) => ({ id: crypto.randomUUID(), providerSetId, workspaceId })));
      } else {
        await store
          .insert(providerSetProjects)
          .values(batch.map((projectId) => ({ id: crypto.randomUUID(), providerSetId, projectId })));
      }
    }
  }
}

// A partial PATCH keeps omitted relationships. An explicit [] clears one,
// including the last assignment on a non-global set in go-tfe v1.
async function resolvedTargets(store: Store, input: Assignments, previous?: ProviderSetRow): Promise<Targets> {
  let retained = emptyTargets;
  if (previous !== undefined && (input.workspaces === undefined || input.projects === undefined))
    retained = (await targetsBySet(store, previous.orgId, [previous.id])).get(previous.id) ?? emptyTargets;
  return { workspaces: input.workspaces ?? retained.workspaces, projects: input.projects ?? retained.projects };
}

async function saveProviderSet(store: Store, ctx: ParamCtx, org: Access, previous?: ProviderSetRow): Promise<unknown> {
  const { body, set } = ctx;
  const input = parseInput(body, org.name, previous);
  if (typeof input === "string") return apiError(set, 422, "Unprocessable Entity", input);
  const targets = await resolvedTargets(store, input, previous);
  if (!scopeAllows(org.scope, targets)) return notFound(set);
  if (input.attributes.global === true && targets.workspaces.length + targets.projects.length > 0)
    return apiError(
      set,
      422,
      "Unprocessable Entity",
      "Global provider sets cannot have workspace or project assignments",
    );
  if (!(await validTargets(store, org.id, "workspaces", input.workspaces ?? [])))
    return apiError(set, 422, "Unprocessable Entity", "Invalid Workspaces");
  if (!(await validTargets(store, org.id, "projects", input.projects ?? [])))
    return apiError(set, 422, "Unprocessable Entity", "Invalid Projects");

  const base = previous ?? { id: newResourceId("pset"), orgId: org.id, createdAt: Date.now() };
  const row = { ...base, ...input.attributes };
  if (previous === undefined) await store.insert(providerSets).values(row);
  else await store.update(providerSets).set(input.attributes).where(eq(providerSets.id, previous.id));
  // Remove stale links to transferred workspaces as well. They must not
  // reappear on a global set if the workspace later returns.
  await replaceTargets(store, row.id, row.global === true ? emptyTargets : input, previous === undefined);
  if (previous === undefined) set.status = 201;
  return { data: providerSetResource(row, org.name, targets) };
}

async function writeProviderSet(ctx: ParamCtx): Promise<unknown> {
  const org = await authorizedOrganization(ctx);
  if (org === undefined) return notFound(ctx.set);
  const id = ctx.params["provider_set_id"];
  try {
    return await db.transaction(
      async (tx) => {
        if (id === undefined) return saveProviderSet(tx, ctx, org);
        const filter = and(eq(providerSets.id, id), eq(providerSets.orgId, org.id));
        // Lock before checking assignments. In PostgreSQL, a WHERE subquery
        // on the locking statement can still see links from before the wait.
        const [row] = await tx
          .select()
          .from(providerSets)
          .where(isPostgres ? sql`${filter} FOR UPDATE` : filter);
        if (row === undefined) return notFound(ctx.set);
        if (org.scope !== null) {
          const [visible] = await tx
            .select({ id: providerSets.id })
            .from(providerSets)
            .where(and(filter, visibleSets(org)));
          if (visible === undefined) return notFound(ctx.set);
        }
        if (ctx.request.method === "DELETE") {
          await tx.delete(providerSets).where(filter);
          ctx.set.status = 204;
          return;
        }
        return saveProviderSet(tx, ctx, org, row);
      },
      isPostgres ? undefined : { behavior: "immediate" },
    );
  } catch (error) {
    const constraint = databaseConstraint(error);
    if (constraint === "unique")
      return apiError(ctx.set, 422, "Unprocessable Entity", "Provider set name already exists");
    if (constraint === "foreign-key")
      return apiError(ctx.set, 422, "Unprocessable Entity", "Invalid provider set relationships");
    throw error;
  }
}

async function readProviderSet(ctx: ParamCtx): Promise<unknown> {
  const org = await authorizedOrganization(ctx);
  if (org === undefined) return notFound(ctx.set);
  const id = ctx.params["provider_set_id"];
  const byKey = id === undefined ? eq(providerSets.name, ctx.params["name"] ?? "") : eq(providerSets.id, id);
  const rows = await db
    .select()
    .from(providerSets)
    .where(and(visibleSets(org), byKey));
  const [data] = await resources(org, rows);
  return data === undefined ? notFound(ctx.set) : { data };
}

async function listProviderSets(ctx: ParamCtx): Promise<unknown> {
  const org = await authorizedOrganization(ctx);
  if (org === undefined) return notFound(ctx.set);
  const { number, size } = pageRequest(ctx.request);
  const where = visibleSets(org);
  const [rows, [total]] = await Promise.all([
    db
      .select()
      .from(providerSets)
      .where(where)
      .orderBy(asc(providerSets.name))
      .limit(size)
      .offset((number - 1) * size),
    db.select({ total: count() }).from(providerSets).where(where),
  ]);
  return {
    data: await resources(org, rows),
    ...pagination(ctx.request, number, size, total?.total ?? 0),
  };
}

export const providerSetRoutes = new Elysia({ name: "provider-sets" })
  .use(authPlugin)
  .get("/api/v2/organizations/:org_name/provider-sets", listProviderSets)
  .post("/api/v2/organizations/:org_name/provider-sets", writeProviderSet)
  .get("/api/v2/provider-sets/:provider_set_id", readProviderSet)
  .get("/api/v2/organizations/:org_name/provider-sets/:name", readProviderSet)
  .patch("/api/v2/provider-sets/:provider_set_id", writeProviderSet)
  .delete("/api/v2/provider-sets/:provider_set_id", writeProviderSet);
