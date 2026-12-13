import { newResourceId } from "../lib/resource-id";
import { Elysia } from "elysia";
import { db } from "../db";
import { teamProjects, teams, projects, type users } from "../db/schema";
import { and, asc, count, eq, inArray, isNull, or } from "drizzle-orm";
import { authPlugin } from "../auth";
import { checkProjectPermission, pageRequest, pagination } from "../lib/utils";

type SetObj = Readonly<{ status?: number | string; headers: Record<string, string | number> }>;

type ParamCtx = Readonly<{
  params: Readonly<Record<string, string>>;
  query?: Readonly<Record<string, string>>;
  body?: unknown;
  user?: Readonly<typeof users.$inferSelect> | null;
  orgId: string | null;
  teamId: string | null;
  request: Readonly<{ url: string }>;
  set: SetObj;
}>;

type TeamProjectItem = Readonly<typeof teamProjects.$inferSelect>;

type AccessLevel = {
  readonly projectAccess: Record<string, string>;
  readonly workspaceAccess: Record<string, unknown>;
};
const defaultAccessLevels: Record<string, AccessLevel> = {
  read: {
    projectAccess: { settings: "read", teams: "none" },
    workspaceAccess: {
      create: false,
      move: false,
      locking: false,
      delete: false,
      runs: "read",
      variables: "read",
      "state-versions": "read",
      "sentinel-mocks": "none",
      "run-tasks": false,
      "policy-overrides": false,
    },
  },
  write: {
    projectAccess: { settings: "read", teams: "none" },
    workspaceAccess: {
      create: false,
      move: false,
      locking: true,
      delete: false,
      runs: "apply",
      variables: "write",
      "state-versions": "write",
      "sentinel-mocks": "read",
      "run-tasks": false,
      "policy-overrides": false,
    },
  },
  maintain: {
    projectAccess: { settings: "read", teams: "none" },
    workspaceAccess: {
      create: true,
      move: false,
      locking: true,
      delete: true,
      runs: "apply",
      variables: "write",
      "state-versions": "write",
      "sentinel-mocks": "read",
      "run-tasks": true,
      "policy-overrides": true,
    },
  },
  admin: {
    projectAccess: { settings: "delete", teams: "manage" },
    workspaceAccess: {
      create: true,
      move: true,
      locking: true,
      delete: true,
      runs: "apply",
      variables: "write",
      "state-versions": "write",
      "sentinel-mocks": "read",
      "run-tasks": true,
      "policy-overrides": true,
    },
  },
};

const FALLBACK_ACCESS: AccessLevel = {
  projectAccess: { settings: "read", teams: "none", "variable-sets": "none" },
  workspaceAccess: {
    create: false,
    move: false,
    locking: false,
    delete: false,
    runs: "read",
    variables: "none",
    "state-versions": "none",
    "sentinel-mocks": "none",
    "run-tasks": false,
    "policy-overrides": false,
  },
};
const ACCESS_LEVELS = new Set(["read", "write", "maintain", "admin", "custom"]);
const PROJECT_ACCESS_KEYS = new Set(["settings", "teams", "variable-sets"]);
const WORKSPACE_ACCESS_KEYS = new Set([
  "create",
  "move",
  "locking",
  "delete",
  "runs",
  "variables",
  "state-versions",
  "sentinel-mocks",
  "run-tasks",
  "policy-overrides",
]);

type AccessFailure = { status: number; body: unknown };

function accessFailure(status: number, detail: string): AccessFailure {
  return {
    status,
    body: {
      errors: [{ status: String(status), title: status === 422 ? "Unprocessable Entity" : "Not Found", detail }],
    },
  };
}

function optionalAccessLevel(value: unknown, allowed: readonly string[]): boolean {
  return value === undefined || (typeof value === "string" && allowed.includes(value));
}

function validProjectAccessMap(project: Record<string, unknown>): boolean {
  return (
    Object.keys(project).every((key): boolean => PROJECT_ACCESS_KEYS.has(key)) &&
    optionalAccessLevel(project["settings"], ["read", "update", "delete"]) &&
    optionalAccessLevel(project["teams"], ["none", "read", "manage"]) &&
    optionalAccessLevel(project["variable-sets"], ["none", "read", "write"])
  );
}

const WORKSPACE_BOOLEAN_KEYS = ["create", "move", "locking", "delete", "run-tasks", "policy-overrides"];

function validWorkspaceAccessMap(workspace: Record<string, unknown>): boolean {
  return (
    Object.keys(workspace).every((key): boolean => WORKSPACE_ACCESS_KEYS.has(key)) &&
    !WORKSPACE_BOOLEAN_KEYS.some(
      (key): boolean => workspace[key] !== undefined && typeof workspace[key] !== "boolean",
    ) &&
    optionalAccessLevel(workspace["runs"], ["read", "plan", "apply"]) &&
    optionalAccessLevel(workspace["variables"], ["none", "read", "write"]) &&
    optionalAccessLevel(workspace["state-versions"], ["none", "read-outputs", "read", "write"]) &&
    optionalAccessLevel(workspace["sentinel-mocks"], ["none", "read"])
  );
}

function normalizedCustomAccess(
  projectAccess: unknown,
  workspaceAccess: unknown,
  current?: TeamProjectItem,
): AccessLevel | undefined {
  const rawProject = projectAccess ?? {};
  const rawWorkspace = workspaceAccess ?? {};
  if (
    typeof rawProject !== "object" ||
    Array.isArray(rawProject) ||
    typeof rawWorkspace !== "object" ||
    Array.isArray(rawWorkspace)
  )
    return undefined;
  const project = rawProject as Record<string, unknown>;
  const workspace = rawWorkspace as Record<string, unknown>;
  if (!validProjectAccessMap(project) || !validWorkspaceAccessMap(workspace)) return undefined;
  // go-tfe sends both maps on PATCH, often with one empty. Keep omitted
  // fields, including explicit false values, until the caller clears a map.
  return {
    projectAccess: {
      ...FALLBACK_ACCESS.projectAccess,
      ...(projectAccess === null ? null : current?.projectAccess),
      ...project,
    } as Record<string, string>,
    workspaceAccess: {
      ...FALLBACK_ACCESS.workspaceAccess,
      ...(workspaceAccess === null ? null : current?.workspaceAccess),
      ...workspace,
    },
  };
}

function teamProjectRelId(rels: Record<string, unknown>, key: string, type: string): string {
  const rel = rels[key] as Record<string, unknown> | undefined;
  const data = rel?.["data"] as Record<string, unknown> | undefined;
  return data?.["type"] === type && typeof data["id"] === "string" ? data["id"] : "";
}

function teamProjectPatchUpdates(resolved: {
  access: string;
  customAccess: AccessLevel | undefined;
}): Record<string, unknown> {
  return {
    access: resolved.access,
    projectAccess: resolved.customAccess?.projectAccess ?? null,
    workspaceAccess: resolved.customAccess?.workspaceAccess ?? null,
  };
}

function parseTeamProjectCreate(
  body: unknown,
): { teamId: string; projectId: string; attributes: Record<string, unknown> } | { failure: AccessFailure } {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data = payload["data"] as Record<string, unknown> | undefined;
  if (data?.["type"] !== "team-projects") {
    return { failure: accessFailure(422, "data.type must be team-projects") };
  }
  const attributes = (data?.["attributes"] as Record<string, unknown>) ?? {};
  const rels = (data?.["relationships"] as Record<string, unknown>) ?? {};
  return {
    teamId: teamProjectRelId(rels, "team", "teams"),
    projectId: teamProjectRelId(rels, "project", "projects"),
    attributes,
  };
}

function resolveTeamProjectAccess(
  attributes: Record<string, unknown>,
  current?: TeamProjectItem,
): { access: string; customAccess: AccessLevel | undefined } | { failure: AccessFailure } {
  const access = attributes["access"] === undefined ? current?.access : attributes["access"];
  if (typeof access !== "string" || !ACCESS_LEVELS.has(access)) {
    return { failure: accessFailure(422, "Invalid access level") };
  }
  const customAccess =
    access === "custom"
      ? normalizedCustomAccess(
          attributes["project-access"],
          attributes["workspace-access"],
          current?.access === "custom" ? current : undefined,
        )
      : undefined;
  if (access === "custom" && customAccess === undefined) {
    return { failure: accessFailure(422, "Invalid custom permission map") };
  }
  return { access, customAccess };
}

async function findOrCreateTeamProject(
  team: typeof teams.$inferSelect,
  project: typeof projects.$inferSelect,
  access: string,
  customAccess: AccessLevel | undefined,
  set: SetObj,
): Promise<unknown> {
  // The (team_id, project_id) pair is unique. A second POST for the same
  // pair would hit the constraint and surface as a 500 through the global
  // error handler; return the existing record instead so the request is
  // idempotent.
  const existing = await db.query.teamProjects.findFirst({
    where: and(eq(teamProjects.teamId, team.id), eq(teamProjects.projectId, project.id)),
  });
  if (existing !== undefined) {
    (set as { status: number }).status = 200;
    return { data: teamProjectResource(existing) };
  }

  const id = newResourceId("tprj");
  const tp: TeamProjectItem = {
    id,
    teamId: team.id,
    projectId: project.id,
    organizationId: project.orgId,
    access,
    projectAccess: customAccess?.projectAccess ?? null,
    workspaceAccess: customAccess?.workspaceAccess ?? null,
    createdAt: Date.now(),
  };

  await db.insert(teamProjects).values(tp);
  (set as { status: number }).status = 200;
  return { data: teamProjectResource(tp) };
}

function teamProjectResource(tp: TeamProjectItem): Record<string, unknown> {
  const defaults = defaultAccessLevels[tp.access] ?? FALLBACK_ACCESS;
  return {
    id: tp.id,
    type: "team-projects",
    attributes: {
      access: tp.access,
      "project-access": tp.projectAccess ?? defaults.projectAccess,
      "workspace-access": tp.workspaceAccess ?? defaults.workspaceAccess,
    },
    relationships: {
      team: {
        data: { id: tp.teamId, type: "teams" },
        links: { related: `/api/v2/teams/${tp.teamId}` },
      },
      project: {
        data: { id: tp.projectId, type: "projects" },
        links: { related: `/api/v2/projects/${tp.projectId}` },
      },
    },
  };
}

export const teamProjectRoutes = new Elysia({ name: "team-projects" })
  .use(authPlugin)
  .get(
    "/api/v2/team-projects",
    async ({ request, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const url = new URL(request.url);
      const projectId = url.searchParams.get("filter[project][id]");
      if (!projectId) {
        (set as { status: number }).status = 422;
        return {
          errors: [{ status: "422", title: "Unprocessable Entity", detail: "filter[project][id] is required" }],
        };
      }
      const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId) });
      if (!project) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (!(await checkProjectPermission(project.id, project.orgId, user?.id, tokenOrgId, tokenTeamId, "read"))) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { number, size } = pageRequest(request);
      const teamId = url.searchParams.get("filter[team][id]");
      const where = and(
        eq(teamProjects.projectId, project.id),
        teamId === null ? undefined : eq(teamProjects.teamId, teamId),
        or(isNull(teamProjects.organizationId), eq(teamProjects.organizationId, project.orgId)),
        inArray(teamProjects.teamId, db.select({ id: teams.id }).from(teams).where(eq(teams.orgId, project.orgId))),
      );
      const [list, counts] = await Promise.all([
        db.query.teamProjects.findMany({
          where,
          orderBy: [asc(teamProjects.id)],
          limit: size,
          offset: (number - 1) * size,
        }),
        db.select({ total: count() }).from(teamProjects).where(where),
      ]);
      return {
        data: list.map(teamProjectResource),
        ...pagination(request, number, size, counts[0]?.total ?? 0),
      };
    },
  )
  .post(
    "/api/v2/team-projects",
    async ({ body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const parsed = parseTeamProjectCreate(body);
      if ("failure" in parsed) {
        (set as { status: number }).status = parsed.failure.status;
        return parsed.failure.body;
      }

      const [team, project] = await Promise.all([
        db.query.teams.findFirst({ where: eq(teams.id, parsed.teamId) }),
        db.query.projects.findFirst({ where: eq(projects.id, parsed.projectId) }),
      ]);

      if (!team || !project) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (team.orgId !== project.orgId) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: "team and project must belong to the same organization",
            },
          ],
        };
      }
      if (
        !(await checkProjectPermission(project.id, project.orgId, user?.id, tokenOrgId, tokenTeamId, "manage-teams"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }

      const resolved = resolveTeamProjectAccess(parsed.attributes);
      if ("failure" in resolved) {
        (set as { status: number }).status = resolved.failure.status;
        return resolved.failure.body;
      }

      return findOrCreateTeamProject(team, project, resolved.access, resolved.customAccess, set);
    },
  )
  .get(
    "/api/v2/team-projects/:id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const tp = await db.query.teamProjects.findFirst({ where: eq(teamProjects.id, params["id"] ?? "") });
      if (!tp) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const [project, team] = await Promise.all([
        db.query.projects.findFirst({ where: eq(projects.id, tp.projectId) }),
        db.query.teams.findFirst({ where: eq(teams.id, tp.teamId) }),
      ]);
      if (
        !project ||
        team?.orgId !== project.orgId ||
        (tp.organizationId !== null && tp.organizationId !== project.orgId) ||
        !(await checkProjectPermission(project.id, project.orgId, user?.id, tokenOrgId, tokenTeamId, "read"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: teamProjectResource(tp) };
    },
  )
  .patch(
    "/api/v2/team-projects/:id",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const tp = await db.query.teamProjects.findFirst({ where: eq(teamProjects.id, params["id"] ?? "") });
      if (!tp) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const [project, team] = await Promise.all([
        db.query.projects.findFirst({ where: eq(projects.id, tp.projectId) }),
        db.query.teams.findFirst({ where: eq(teams.id, tp.teamId) }),
      ]);
      if (
        !project ||
        team?.orgId !== project.orgId ||
        (tp.organizationId !== null && tp.organizationId !== project.orgId) ||
        !(await checkProjectPermission(project.id, project.orgId, user?.id, tokenOrgId, tokenTeamId, "manage-teams"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const parsed = parseTeamProjectCreate(body);
      if ("failure" in parsed) {
        (set as { status: number }).status = parsed.failure.status;
        return parsed.failure.body;
      }
      const resolved = resolveTeamProjectAccess(parsed.attributes, tp);
      if ("failure" in resolved) {
        (set as { status: number }).status = resolved.failure.status;
        return resolved.failure.body;
      }

      const updates = teamProjectPatchUpdates(resolved);

      await db.update(teamProjects).set(updates).where(eq(teamProjects.id, tp.id));
      const updated = await db.query.teamProjects.findFirst({ where: eq(teamProjects.id, tp.id) });
      if (updated === undefined) {
        (set as { status: number }).status = 500;
        return { errors: [{ status: "500", title: "Internal Server Error" }] };
      }
      return { data: teamProjectResource(updated) };
    },
  )
  .delete(
    "/api/v2/team-projects/:id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const tp = await db.query.teamProjects.findFirst({ where: eq(teamProjects.id, params["id"] ?? "") });
      if (!tp) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const [project, team] = await Promise.all([
        db.query.projects.findFirst({ where: eq(projects.id, tp.projectId) }),
        db.query.teams.findFirst({ where: eq(teams.id, tp.teamId) }),
      ]);
      if (
        !project ||
        team?.orgId !== project.orgId ||
        (tp.organizationId !== null && tp.organizationId !== project.orgId) ||
        !(await checkProjectPermission(project.id, project.orgId, user?.id, tokenOrgId, tokenTeamId, "manage-teams"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.delete(teamProjects).where(eq(teamProjects.id, tp.id));
      (set as { status: number }).status = 204;
      return {};
    },
  );
