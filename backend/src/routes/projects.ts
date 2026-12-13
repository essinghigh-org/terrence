import { newResourceId } from "../lib/resource-id";
import { Elysia } from "elysia";
import { db, isPostgres } from "../db";
import { jsonExtract } from "../lib/db-json";
import {
  addProjectTags,
  includedProjectTags,
  projectTagFilters,
  projectTagReplacement,
  replaceProjectTags,
} from "../lib/project-tags";
import {
  agentPools,
  organizations,
  projects,
  projectTags,
  reservedTagKeys,
  workspaceTags,
  workspaces,
  teamWorkspaces,
  type users,
} from "../db/schema";
import { eq, and, inArray, count, countDistinct, asc, isNotNull, sql } from "drizzle-orm";
import { projectResource, projectTagBindingResource } from "../lib/response";
import {
  apiError,
  caseInsensitiveLike,
  notFound,
  checkOrgPermission,
  checkOrganizationPermission,
  checkProjectPermission,
  checkProjectWorkspaceOperation,
  projectIdsForPermission,
  pageRequest,
  pagination,
} from "../lib/utils";
import { agentPoolAllowsProject } from "../lib/agent-pool-scope";
import { isExecutionMode } from "../lib/constants";
import { authPlugin } from "../auth";
import { cachedOrgByName } from "../lib/cached-lookups";
import { isUniqueConstraintError } from "../lib/validation";

type SetObj = Readonly<{ status?: number | string; headers: Readonly<Record<string, string | number>> }>;

async function countsByProject(
  projectIds: readonly string[],
): Promise<Map<string, { workspaceCount: number; teamCount: number }>> {
  const result = new Map<string, { workspaceCount: number; teamCount: number }>();
  if (projectIds.length === 0) return result;
  const workspaceRows = await db
    .select({ projectId: workspaces.projectId, total: count() })
    .from(workspaces)
    .where(and(inArray(workspaces.projectId, [...projectIds]), isNotNull(workspaces.projectId)))
    .groupBy(workspaces.projectId);
  const teamRows = await db
    .select({ projectId: workspaces.projectId, total: countDistinct(teamWorkspaces.teamId) })
    .from(workspaces)
    .innerJoin(teamWorkspaces, eq(teamWorkspaces.workspaceId, workspaces.id))
    .where(and(inArray(workspaces.projectId, [...projectIds]), isNotNull(workspaces.projectId)))
    .groupBy(workspaces.projectId);
  for (const projectId of projectIds) {
    result.set(projectId, { workspaceCount: 0, teamCount: 0 });
  }
  for (const row of workspaceRows) {
    if (row.projectId === null) continue;
    const current = result.get(row.projectId);
    if (current !== undefined) current.workspaceCount = row.total;
  }
  for (const row of teamRows) {
    if (row.projectId === null) continue;
    const current = result.get(row.projectId);
    if (current !== undefined) current.teamCount = row.total;
  }
  return result;
}

type ParamCtx = Readonly<{
  params: Readonly<Record<string, string>>;
  body?: unknown;
  user?: Readonly<typeof users.$inferSelect> | null;
  orgId: string | null;
  teamId: string | null;
  request: Readonly<{ url: string }>;
  set: SetObj;
}>;

type ProjectSettings = Readonly<{
  defaultExecutionMode: string;
  defaultAgentPoolId: string | null;
  autoDestroyActivityDuration: string | null;
  settingOverwrites: Record<string, boolean>;
}>;

type ExistingProjectSettings = Readonly<{
  defaultExecutionMode: string | null;
  defaultAgentPoolId: string | null;
  autoDestroyActivityDuration: string | null;
  settingOverwrites: Readonly<Record<string, boolean>> | null;
}>;

const autoDestroyDuration = /^[1-9]\d{0,3}[dh]$/;

export function isAutoDestroyDuration(value: unknown): value is string {
  return typeof value === "string" && autoDestroyDuration.test(value);
}

export function parseSettingOverwrites(
  input: unknown,
  existing: Readonly<Record<string, boolean>> | null | undefined,
): Readonly<{ value: Record<string, boolean> }> | Readonly<{ error: string }> {
  if (input === undefined) return { value: { "execution-mode": false, ...existing } };
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { error: "setting-overwrites must be an object of boolean values" };
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.some(([, value]): boolean => typeof value !== "boolean")) {
    return { error: "setting-overwrites must be an object of boolean values" };
  }
  return {
    value: {
      "execution-mode": false,
      ...existing,
      ...(Object.fromEntries(entries) as Record<string, boolean>),
    },
  };
}

function parseDefaultAgentPool(
  data: Readonly<Record<string, unknown>> | undefined,
  attributes: Readonly<Record<string, unknown>>,
): Readonly<{ provided: boolean; value: string | null }> | Readonly<{ error: string }> {
  const relationships =
    typeof data?.["relationships"] === "object" && data["relationships"] !== null
      ? (data["relationships"] as Record<string, unknown>)
      : {};
  if (Object.prototype.hasOwnProperty.call(relationships, "default-agent-pool")) {
    const relationship = relationships["default-agent-pool"];
    if (relationship === null || typeof relationship !== "object") {
      return { error: "default-agent-pool relationship is invalid" };
    }
    const poolData = (relationship as Record<string, unknown>)["data"];
    if (poolData === null) return { provided: true, value: null };
    if (typeof poolData !== "object") {
      return { error: "default-agent-pool relationship is invalid" };
    }
    const resource = poolData as Record<string, unknown>;
    if (typeof resource["id"] !== "string" || (resource["type"] !== undefined && resource["type"] !== "agent-pools")) {
      return { error: "default-agent-pool relationship is invalid" };
    }
    return { provided: true, value: resource["id"] };
  }
  return poolFromAttributes(attributes);
}

function poolFromAttributes(
  attributes: Readonly<Record<string, unknown>>,
): { provided: boolean; value: string | null } | { error: string } {
  if (!("default-agent-pool" in attributes) && !("default-agent-pool-id" in attributes)) {
    return { provided: false, value: null };
  }
  const value =
    "default-agent-pool-id" in attributes ? attributes["default-agent-pool-id"] : attributes["default-agent-pool"];
  if (value === "") return { provided: true, value: null };
  return typeof value === "string" || value === null
    ? { provided: true, value }
    : { error: "default-agent-pool must be an agent pool ID or null" };
}

function resolveExecutionMode(
  attributes: Readonly<Record<string, unknown>>,
  existing?: ExistingProjectSettings,
): { mode: string } | { error: string } {
  const rawMode = attributes["default-execution-mode"];
  const defaultExecutionMode =
    rawMode === undefined ? (existing?.defaultExecutionMode ?? "remote") : typeof rawMode === "string" ? rawMode : "";
  if (!isExecutionMode(defaultExecutionMode)) {
    return { error: "default-execution-mode must be remote, local, or agent" };
  }
  return { mode: defaultExecutionMode };
}

// go-tfe names these flags default-*, while our UI uses the shorter keys.
// Store one pair and return both spellings to keep all clients in sync.
async function projectOverrides(
  orgId: string,
  attributes: Readonly<Record<string, unknown>>,
  existing: ExistingProjectSettings | undefined,
): Promise<{ attributes: Readonly<Record<string, unknown>>; flags: Record<string, boolean> } | { error: string }> {
  const input = attributes["setting-overwrites"];
  const parsed = parseSettingOverwrites(input, existing?.settingOverwrites);
  if ("error" in parsed) return parsed;
  const { "default-execution-mode": legacyMode, "default-agent-pool": legacyPool, ...flags } = parsed.value;
  const explicit = (input ?? {}) as Readonly<Record<string, boolean>>;
  const mode = explicit["default-execution-mode"] ?? explicit["execution-mode"];
  const pool = explicit["default-agent-pool"] ?? explicit["agent-pool"] ?? mode;
  const provided = attributes["default-execution-mode"] !== undefined;
  const flag = (explicitValue: boolean | undefined, previous: boolean | undefined) =>
    explicitValue ?? (provided || previous === true);
  flags["execution-mode"] = flag(mode, legacyMode ?? flags["execution-mode"]);
  flags["agent-pool"] = flag(pool, legacyPool ?? flags["agent-pool"]);
  return {
    flags,
    attributes: await inheritedProjectAttributes(orgId, attributes, existing, mode === false, pool === false),
  };
}

async function inheritedProjectAttributes(
  orgId: string,
  attributes: Readonly<Record<string, unknown>>,
  existing: ExistingProjectSettings | undefined,
  resetMode: boolean,
  resetPool: boolean,
): Promise<Readonly<Record<string, unknown>>> {
  const inherit = existing === undefined && attributes["default-execution-mode"] === undefined;
  if (!resetMode && !resetPool && !inherit) return attributes;
  const org = await db.query.organizations.findFirst({
    where: eq(organizations.id, orgId),
    columns: { defaultExecutionMode: true, defaultAgentPoolId: true },
  });
  const mode =
    resetMode || inherit
      ? (org?.defaultExecutionMode ?? "remote")
      : (attributes["default-execution-mode"] ?? existing?.defaultExecutionMode);
  const pool = mode === "agent" ? org?.defaultAgentPoolId : null;
  return {
    ...(inherit ? { "default-agent-pool-id": pool } : {}),
    ...attributes,
    "default-execution-mode": mode,
    ...(resetPool ? { "default-agent-pool-id": pool } : {}),
  };
}

function resolveAutoDestroyDuration(
  attributes: Readonly<Record<string, unknown>>,
  existing?: ExistingProjectSettings,
): { duration: string | null } | { error: string } {
  const rawDuration = attributes["auto-destroy-activity-duration"];
  const autoDestroyActivityDuration =
    rawDuration === undefined ? (existing?.autoDestroyActivityDuration ?? null) : rawDuration;
  if (autoDestroyActivityDuration !== null && !isAutoDestroyDuration(autoDestroyActivityDuration)) {
    return { error: "auto-destroy-activity-duration must be null or a duration such as 14d or 24h" };
  }
  return { duration: autoDestroyActivityDuration };
}

async function resolveAgentPoolId(
  orgId: string,
  projectId: string,
  defaultExecutionMode: string,
  data: Readonly<Record<string, unknown>> | undefined,
  attributes: Readonly<Record<string, unknown>>,
  existing?: ExistingProjectSettings,
): Promise<{ poolId: string | null } | { error: string }> {
  const parsedPool = parseDefaultAgentPool(data, attributes);
  if ("error" in parsedPool) return parsedPool;
  const defaultAgentPoolId = parsedPool.provided
    ? parsedPool.value
    : defaultExecutionMode === "agent"
      ? (existing?.defaultAgentPoolId ?? null)
      : null;
  if (defaultExecutionMode === "agent" && defaultAgentPoolId === null) {
    return { error: "default-agent-pool is required for agent execution mode" };
  }
  if (defaultExecutionMode !== "agent" && defaultAgentPoolId !== null) {
    return { error: "default-agent-pool is only valid for agent execution mode" };
  }
  if (defaultAgentPoolId !== null) {
    const pool = await db.query.agentPools.findFirst({ where: eq(agentPools.id, defaultAgentPoolId) });
    if (pool?.orgId !== orgId) {
      return { error: "default-agent-pool must belong to the project organization" };
    }
    if (!(await agentPoolAllowsProject(pool, projectId))) {
      return { error: "default-agent-pool is not allowed for this project" };
    }
  }
  return { poolId: defaultAgentPoolId };
}

async function projectSettings(
  orgId: string,
  projectId: string,
  data: Readonly<Record<string, unknown>> | undefined,
  attributes: Readonly<Record<string, unknown>>,
  existing?: ExistingProjectSettings,
): Promise<Readonly<{ value: ProjectSettings }> | Readonly<{ error: string }>> {
  const overwrites = await projectOverrides(orgId, attributes, existing);
  if ("error" in overwrites) return overwrites;
  const mode = resolveExecutionMode(overwrites.attributes, existing);
  if ("error" in mode) return mode;

  const duration = resolveAutoDestroyDuration(attributes, existing);
  if ("error" in duration) return duration;

  const pool = await resolveAgentPoolId(orgId, projectId, mode.mode, data, overwrites.attributes, existing);
  if ("error" in pool) return pool;

  return {
    value: {
      defaultExecutionMode: mode.mode,
      defaultAgentPoolId: pool.poolId,
      autoDestroyActivityDuration: duration.duration,
      settingOverwrites: overwrites.flags,
    },
  };
}

export function defaultProjectValues(orgId: string, defaultExecutionMode = "remote"): typeof projects.$inferInsert {
  return {
    id: newResourceId("prj"),
    orgId,
    name: "Default Project",
    description: "Default Project for Organization",
    defaultExecutionMode,
    settingOverwrites: { "execution-mode": false },
    isDefault: true,
    createdAt: Date.now(),
  };
}

export async function ensureDefaultProject(orgId: string): Promise<typeof projects.$inferSelect> {
  let project = await db.query.projects.findFirst({
    where: and(eq(projects.orgId, orgId), eq(projects.isDefault, true)),
  });
  if (project !== undefined) return project;
  await db.insert(projects).values(defaultProjectValues(orgId)).onConflictDoNothing();
  project = await db.query.projects.findFirst({
    where: and(eq(projects.orgId, orgId), eq(projects.isDefault, true)),
  });
  if (project === undefined) throw new Error("Unable to create the default project");
  return project;
}

function projectFields(body: unknown): {
  data: Record<string, unknown> | undefined;
  attributes: Record<string, unknown>;
  name: string;
} {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data = payload["data"] as Record<string, unknown> | undefined;
  const attributes =
    typeof data?.["attributes"] === "object" && data["attributes"] !== null
      ? (data["attributes"] as Record<string, unknown>)
      : {};
  return { data, attributes, name: typeof attributes["name"] === "string" ? attributes["name"] : "" };
}

function projectConflict(set: SetObj, error: unknown) {
  if (!isUniqueConstraintError(error)) throw error;
  return apiError(set, 409, "Conflict", "A project with this name already exists in the organization");
}

function projectPatchUpdates(
  attributes: Record<string, unknown>,
  settings: ProjectSettings,
  previous: ExistingProjectSettings,
) {
  const updates: Partial<typeof projects.$inferInsert> = {};
  if (typeof attributes["name"] === "string") updates.name = attributes["name"];
  if (attributes["description"] !== undefined)
    updates.description = typeof attributes["description"] === "string" ? attributes["description"] : null;
  if (
    settings.defaultExecutionMode !== previous.defaultExecutionMode ||
    settings.defaultAgentPoolId !== previous.defaultAgentPoolId
  ) {
    updates.defaultExecutionMode = settings.defaultExecutionMode;
    updates.defaultAgentPoolId = settings.defaultAgentPoolId;
  }
  if (settings.autoDestroyActivityDuration !== previous.autoDestroyActivityDuration)
    updates.autoDestroyActivityDuration = settings.autoDestroyActivityDuration;
  if (attributes["setting-overwrites"] !== undefined || attributes["default-execution-mode"] !== undefined) {
    updates.settingOverwrites = settings.settingOverwrites;
  }
  // A tags-only PATCH still serializes with other tag writers without
  // writing stale settings from a concurrent request back to this row.
  return Object.keys(updates).length ? updates : { name: sql`${projects.name}` };
}

// Apply defaults in SQL against current membership and overrides. A metadata
// PATCH must neither load every workspace nor rewrite inherited settings.
function workspaceOverride(key: string) {
  return sql`coalesce(${jsonExtract(workspaces.settingOverwrites, `$.${key}`)} = ${isPostgres ? "true" : 1}, false)`;
}

function inheritedWorkspaceUpdates(settings: ExistingProjectSettings) {
  const explicitMode = workspaceOverride("execution-mode");
  const explicitPool = workspaceOverride("agent-pool");
  const mode = settings.defaultExecutionMode ?? "remote";
  const keepPool = mode === "agent" ? sql`${workspaces.agentPoolId} is not null` : sql`false`;
  const pool =
    mode === "agent"
      ? sql`case when ${explicitPool} and ${keepPool} then ${workspaces.agentPoolId} else ${settings.defaultAgentPoolId} end`
      : sql`null`;
  // A provider may send agent-pool-id="" on a remote workspace. With no
  // actual pool to preserve, remove its stale flag so later rotations apply.
  const withoutPool = isPostgres
    ? sql`${workspaces.settingOverwrites} - 'agent-pool'`
    : sql`json_remove(${workspaces.settingOverwrites}, '$.agent-pool')`;
  return {
    settingOverwrites: sql`case when ${explicitPool} and not ${explicitMode} and not (${keepPool}) then ${withoutPool} else ${workspaces.settingOverwrites} end`,
    executionMode: sql`case when ${explicitMode} then ${workspaces.executionMode} else ${mode} end`,
    agentPoolId: sql`case when ${explicitMode} then ${workspaces.agentPoolId} else ${pool} end`,
    autoDestroyActivityDuration: sql`case when ${workspaces.inheritsProjectAutoDestroy} then ${settings.autoDestroyActivityDuration} else ${workspaces.autoDestroyActivityDuration} end`,
  };
}

async function moveProjectWorkspaces(
  destination: ExistingProjectSettings & Readonly<{ id: string; orgId: string }>,
  workspaceIds: readonly string[],
): Promise<string | undefined> {
  const scope = and(eq(workspaces.orgId, destination.orgId), inArray(workspaces.id, [...workspaceIds]));
  return db.transaction(
    async (tx) => {
      const [row] = await tx.select({ total: count() }).from(workspaces).where(scope);
      if (row?.total !== workspaceIds.length) return "Workspaces must belong to the project organization";
      // A bulk move cannot bypass the same reserved-key check used by a
      // single workspace PATCH. Reject the batch before changing any row.
      const [locked] = await tx
        .select({ key: reservedTagKeys.key })
        .from(reservedTagKeys)
        .innerJoin(projectTags, eq(projectTags.key, reservedTagKeys.key))
        .innerJoin(workspaceTags, eq(workspaceTags.key, reservedTagKeys.key))
        .innerJoin(workspaces, eq(workspaces.id, workspaceTags.workspaceId))
        .where(
          and(
            scope,
            eq(reservedTagKeys.orgId, destination.orgId),
            eq(reservedTagKeys.disableOverrides, true),
            eq(projectTags.projectId, destination.id),
            sql`(${workspaces.projectId} is null or ${workspaces.projectId} <> ${destination.id})`,
          ),
        )
        .limit(1);
      if (locked) return `Tag key "${locked.key}" cannot override its inherited project tag`;
      await tx
        .update(workspaces)
        .set({ projectId: destination.id, ...inheritedWorkspaceUpdates(destination) })
        .where(scope);
      return undefined;
    },
    isPostgres ? undefined : { behavior: "immediate" },
  );
}

async function authorizedProject({ params, user, orgId, teamId }: ParamCtx, permission: "read" | "update" | "delete") {
  const project = await db.query.projects.findFirst({ where: eq(projects.id, params["project_id"] ?? "") });
  if (project && (await checkProjectPermission(project.id, project.orgId, user?.id, orgId, teamId, permission)))
    return project;
  return undefined;
}

async function readProjectTags(context: ParamCtx, effective: boolean): Promise<unknown> {
  const project = await authorizedProject(context, "read");
  if (!project) return notFound(context.set);
  const tags = await db.query.projectTags.findMany({
    where: eq(projectTags.projectId, project.id),
    orderBy: [asc(projectTags.key)],
  });
  return { data: tags.map((tag) => projectTagBindingResource(tag, effective)) };
}

async function writeProjectTags(context: ParamCtx, create: boolean): Promise<unknown> {
  const { set, body } = context;
  const project = await authorizedProject(context, "update");
  if (!project) return notFound(set);
  const result = await addProjectTags(project.id, body, create);
  if ("error" in result) return apiError(set, 422, "Unprocessable Entity", result.error);
  (set as { status: number }).status = create ? 201 : 200;
  return result;
}

// Audit finding 11: the CLI lists with filter[names] and scans only the
// returned page for an exact match. Accept repeated params and
// comma-separated values (both go-tfe encodings) so lookups hit past
// page one instead of falling through to a duplicate create.
function projectNameFilter(search: Readonly<Pick<URLSearchParams, "getAll" | "get">>) {
  const names = search
    .getAll("filter[names]")
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  if (names.length) return inArray(projects.name, names);
  const query = search.get("q")?.trim();
  if (!query) return undefined;
  const literal = query.replace(/[!%_]/g, "!$&");
  return sql`${caseInsensitiveLike(projects.name, `%${literal}%`)} escape '!'`;
}

export const projectRoutes = new Elysia({ name: "projects" })
  .use(authPlugin)
  .get(
    "/api/v2/organizations/:org_name/projects",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, request, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (org === undefined) return notFound(set);
      if (!(await checkOrgPermission(user?.id, org.id, "member", tokenOrgId, tokenTeamId))) return notFound(set);
      const { number, size } = pageRequest(request);
      const allowedProjectIds = await projectIdsForPermission(
        org.id,
        user?.id,
        tokenOrgId,
        tokenTeamId ?? null,
        "read",
      );
      if (allowedProjectIds !== null && allowedProjectIds.length === 0) {
        return { data: [], ...pagination(request, number, size, 0) };
      }
      const search = new URL(request.url).searchParams;
      const accessScope =
        allowedProjectIds === null
          ? eq(projects.orgId, org.id)
          : and(eq(projects.orgId, org.id), inArray(projects.id, [...allowedProjectIds]));
      const scope = and(accessScope, projectNameFilter(search), ...projectTagFilters(search));
      const [projList, countRows] = await Promise.all([
        db
          .select()
          .from(projects)
          .where(scope)
          .orderBy(asc(projects.name))
          .limit(size)
          .offset((number - 1) * size),
        db.select({ total: count() }).from(projects).where(scope),
      ]);
      const totalCount = countRows[0]?.total ?? 0;
      const ids = projList.map((p): string => p.id);
      const [counts, tags] = await Promise.all([countsByProject(ids), includedProjectTags(search, ids)]);
      return {
        data: await Promise.all(
          projList.map(async (project): Promise<Record<string, unknown>> => {
            const projectCounts = counts.get(project.id) ?? { workspaceCount: 0, teamCount: 0 };
            return projectResource(
              project,
              projectCounts.workspaceCount,
              projectCounts.teamCount,
              undefined,
              org.name,
              tags?.byProject.get(project.id),
            );
          }),
        ),
        ...(tags ? { included: tags.included } : {}),
        ...pagination(request, number, size, totalCount),
      };
    },
  )
  .post(
    "/api/v2/organizations/:org_name/projects",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-projects"))
      )
        return notFound(set);
      const fields = projectFields(body);
      if (fields.data?.["type"] !== undefined && fields.data["type"] !== "projects")
        return apiError(set, 422, "Unprocessable Entity", "Invalid type");
      if (fields.name.trim() === "") return apiError(set, 422, "Unprocessable Entity", "Name is required");
      const tags = projectTagReplacement(fields.data);
      if ("error" in tags) return apiError(set, 422, "Unprocessable Entity", tags.error);
      await ensureDefaultProject(org.id);
      const id = newResourceId("prj");
      const settings = await projectSettings(org.id, id, fields.data, fields.attributes);
      if ("error" in settings) return apiError(set, 422, "Unprocessable Entity", settings.error);
      const description =
        typeof fields.attributes["description"] === "string" ? fields.attributes["description"] : null;
      try {
        const created = await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(projects)
            .values({ id, orgId: org.id, name: fields.name, description, ...settings.value, createdAt: Date.now() })
            .returning();
          if (!row) throw new Error("Unable to create project");
          if (tags.entries?.length) await replaceProjectTags(tx, id, tags.entries);
          return row;
        });
        (set as { status: number }).status = 201;
        return { data: await projectResource(created, 0, 0, undefined, org.name) };
      } catch (error: unknown) {
        return projectConflict(set, error);
      }
    },
  )
  .get("/api/v2/projects/:project_id", async (context: ParamCtx): Promise<unknown> => {
    const { user, orgId: tokenOrgId, teamId: tokenTeamId, request, set } = context;
    const project = await authorizedProject(context, "read");
    if (!project) return notFound(set);
    const projectId = project.id;
    const tags = await includedProjectTags(new URL(request.url).searchParams, [projectId]);
    const projectCounts = (await countsByProject([projectId])).get(projectId) ?? { workspaceCount: 0, teamCount: 0 };
    const canUpdate = await checkProjectPermission(
      project.id,
      project.orgId,
      user?.id,
      tokenOrgId,
      tokenTeamId ?? null,
      "update",
    );
    const canDestroy = await checkProjectPermission(
      project.id,
      project.orgId,
      user?.id,
      tokenOrgId,
      tokenTeamId ?? null,
      "delete",
    );
    const canCreateWorkspace = await checkProjectWorkspaceOperation(
      project.id,
      project.orgId,
      user?.id,
      tokenOrgId,
      tokenTeamId ?? null,
      "create",
    );
    return {
      data: await projectResource(
        project,
        projectCounts.workspaceCount,
        projectCounts.teamCount,
        {
          "can-update": canUpdate,
          "can-destroy": canDestroy && !project.isDefault && projectCounts.workspaceCount === 0,
          "can-create-workspace": canCreateWorkspace,
        },
        undefined,
        tags?.byProject.get(project.id),
      ),
      ...(tags ? { included: tags.included } : {}),
    };
  })
  .patch("/api/v2/projects/:project_id", async (context: ParamCtx): Promise<unknown> => {
    const { body, set } = context;
    const project = await authorizedProject(context, "update");
    if (!project) return notFound(set);
    const projectId = project.id;
    const parsed = projectFields(body);
    if (parsed.data?.["type"] !== undefined && parsed.data["type"] !== "projects")
      return apiError(set, 422, "Unprocessable Entity", "Invalid type");
    if (parsed.attributes["name"] !== undefined && parsed.name.trim() === "")
      return apiError(set, 422, "Unprocessable Entity", "Name is required");
    const settings = await projectSettings(project.orgId, projectId, parsed.data, parsed.attributes, project);
    if ("error" in settings) return apiError(set, 422, "Unprocessable Entity", settings.error);
    const updates = projectPatchUpdates(parsed.attributes, settings.value, project);
    const tags = projectTagReplacement(parsed.data);
    if ("error" in tags) return apiError(set, 422, "Unprocessable Entity", tags.error);
    let updated;
    try {
      updated = await db.transaction(async (tx) => {
        const [row] = await tx.update(projects).set(updates).where(eq(projects.id, projectId)).returning();
        if (!row) return undefined;
        if (tags.entries !== undefined) await replaceProjectTags(tx, projectId, tags.entries);
        const next = settings.value;
        if (
          next.defaultExecutionMode !== project.defaultExecutionMode ||
          next.defaultAgentPoolId !== project.defaultAgentPoolId
        ) {
          const { agentPoolId, settingOverwrites } = inheritedWorkspaceUpdates(next);
          await tx
            .update(workspaces)
            .set({ executionMode: next.defaultExecutionMode, agentPoolId, settingOverwrites })
            .where(and(eq(workspaces.projectId, projectId), sql`not ${workspaceOverride("execution-mode")}`));
        }
        if (next.autoDestroyActivityDuration !== project.autoDestroyActivityDuration) {
          await tx
            .update(workspaces)
            .set({ autoDestroyActivityDuration: next.autoDestroyActivityDuration })
            .where(and(eq(workspaces.projectId, projectId), eq(workspaces.inheritsProjectAutoDestroy, true)));
        }
        return row;
      });
    } catch (error: unknown) {
      return projectConflict(set, error);
    }
    if (updated === undefined) return notFound(set);
    const updatedCounts = (await countsByProject([projectId])).get(projectId) ?? {
      workspaceCount: 0,
      teamCount: 0,
    };
    return { data: await projectResource(updated, updatedCounts.workspaceCount, updatedCounts.teamCount) };
  })
  .delete("/api/v2/projects/:project_id", async (context: ParamCtx): Promise<unknown> => {
    const { set } = context;
    const project = await authorizedProject(context, "delete");
    if (!project) return notFound(set);
    const projectId = project.id;
    if (project.isDefault) return apiError(set, 409, "Conflict", "The default project cannot be deleted");
    const workspace = await db.query.workspaces.findFirst({
      where: eq(workspaces.projectId, projectId),
      columns: { id: true },
    });
    if (workspace) return apiError(set, 409, "Conflict", "Project must be empty before it can be deleted");
    await db.delete(projects).where(eq(projects.id, projectId));
    (set as { status: number }).status = 204;
    return {};
  })
  // --- Project Tag Bindings ---
  .get("/api/v2/projects/:project_id/tag-bindings", async (context: ParamCtx) => readProjectTags(context, false))
  .get("/api/v2/projects/:project_id/effective-tag-bindings", async (context: ParamCtx) =>
    readProjectTags(context, true),
  )
  .patch("/api/v2/projects/:project_id/tag-bindings", async (context: ParamCtx) => writeProjectTags(context, false))
  .post("/api/v2/projects/:project_id/tag-bindings", async (context: ParamCtx) => writeProjectTags(context, true))
  .delete("/api/v2/projects/:project_id/tag-bindings", async (context: ParamCtx): Promise<unknown> => {
    const { body, set } = context;
    const project = await authorizedProject(context, "update");
    if (!project) return notFound(set);
    const projectId = project.id;
    const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const items = payload["data"];
    const tagList = Array.isArray(items) ? items : [items];
    const keys = tagList
      .map((item: unknown): string => {
        const i = item !== null && typeof item === "object" ? (item as Record<string, unknown>) : {};
        const attrs =
          typeof i["attributes"] === "object" && i["attributes"] !== null
            ? (i["attributes"] as Record<string, unknown>)
            : {};
        return typeof attrs["key"] === "string" ? attrs["key"] : typeof i["key"] === "string" ? i["key"] : "";
      })
      .filter((k: string): boolean => k !== "");
    if (keys.length > 0)
      await db.delete(projectTags).where(and(eq(projectTags.projectId, projectId), inArray(projectTags.key, keys)));
    (set as { status: number }).status = 204;
    return {};
  })
  .post(
    "/api/v2/projects/:project_id/relationships/workspaces",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const projectId = params["project_id"] ?? "";
      const destination = await db.query.projects.findFirst({ where: eq(projects.id, projectId) });
      if (destination === undefined) return notFound(set);
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const items = Array.isArray(payload["data"]) ? payload["data"] : [];
      const workspaceIds = items
        .map((item): string => {
          if (item === null || typeof item !== "object") return "";
          const value = item as Record<string, unknown>;
          return typeof value["id"] === "string" && (value["type"] === undefined || value["type"] === "workspaces")
            ? value["id"]
            : "";
        })
        .filter((id): boolean => id !== "");
      if (workspaceIds.length !== items.length || !workspaceIds.length)
        return apiError(set, 422, "Unprocessable Entity", "data must contain workspace resource identifiers");
      if (
        !(await checkProjectWorkspaceOperation(
          destination.id,
          destination.orgId,
          user?.id,
          tokenOrgId,
          tokenTeamId ?? null,
          "move",
          workspaceIds,
        ))
      )
        return notFound(set);
      const error = await moveProjectWorkspaces(destination, workspaceIds);
      if (error !== undefined) return apiError(set, 422, "Unprocessable Entity", error);
      (set as { status: number }).status = 204;
      return {};
    },
  );
