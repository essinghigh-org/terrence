import { newResourceId } from "../resource-id";
import { asc, eq, sql, and, inArray } from "drizzle-orm";
import { db } from "../../db";
import { projects, teamProjects, workspaces } from "../../db/schema";
import {
  checkOrgPermission,
  checkOrganizationPermission,
  checkProjectPermission,
  projectIdsForPermission,
} from "../utils";
import { READ_ONLY_TOOL, ADDITIVE_TOOL, toolBadRequest, toolError, type McpSession, type McpTool } from "./types";
import { cachedOrgByName } from "../cached-lookups";

/**
 * Project reads use the same organization and project grants as the API.
 * Creating a new project still requires organization-wide management.
 */
export const projectTools: readonly McpTool[] = [
  {
    name: "get_projects",
    description: "List projects within an organization, with optional name search and pagination.",
    annotations: READ_ONLY_TOOL,
    inputSchema: {
      type: "object",
      properties: {
        org: { type: "string", description: "Organization name" },
        search: { type: "string", description: "Optional substring match on project name" },
        limit: { type: "number", description: "Max results (default 50)", default: 50 },
        offset: { type: "number", description: "Pagination offset", default: 0 },
      },
      required: ["org"],
    },
    requires: ["projects:read"],
    handler: async (session: McpSession, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
      const orgName = typeof args["org"] === "string" ? args["org"] : "";
      const org = await cachedOrgByName(orgName);
      if (org === undefined) return toolBadRequest(`Organization "${orgName}" not found`);
      if (!(await checkOrgPermission(session.userId ?? undefined, org.id, "member", session.orgId, session.teamId))) {
        return toolError("Not authorized to access this organization");
      }
      const allowed = await projectIdsForPermission(
        org.id,
        session.userId ?? undefined,
        session.orgId,
        session.teamId,
        "read",
      );
      if (allowed?.length === 0) return [];
      const search = typeof args["search"] === "string" ? args["search"] : undefined;
      const limit = Math.min(Math.max(Number(args["limit"] ?? 50), 1), 200);
      const offset = Math.max(Number(args["offset"] ?? 0), 0);
      const pattern = search === undefined ? undefined : `%${search.replace(/[\\%_]/g, "\\$&")}%`;
      const where = and(
        eq(projects.orgId, org.id),
        allowed === null ? undefined : inArray(projects.id, [...allowed]),
        pattern === undefined ? undefined : sql`${projects.name} LIKE ${pattern} ESCAPE '\\'`,
      );
      const rows = await db.query.projects.findMany({
        where,
        orderBy: [asc(projects.name)],
        limit,
        offset,
        columns: { id: true, name: true, createdAt: true },
      });
      return rows;
    },
  },
  {
    name: "get_project",
    description: "Get a single project by ID, with workspace and team counts.",
    annotations: READ_ONLY_TOOL,
    inputSchema: {
      type: "object",
      properties: { project_id: { type: "string", description: "Project ID" } },
      required: ["project_id"],
    },
    requires: ["projects:read"],
    handler: async (session: McpSession, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
      const projectId = String(args["project_id"]);
      const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId) });
      if (
        project === undefined ||
        !(await checkProjectPermission(
          project.id,
          project.orgId,
          session.userId ?? undefined,
          session.orgId,
          session.teamId,
          "read",
        ))
      ) {
        return toolError("Project not found or not authorized");
      }
      const [workspaceCountRows, teamCountRows] = await Promise.all([
        db.select({ total: sql<number>`count(*)` }).from(workspaces).where(eq(workspaces.projectId, project.id)),
        db.select({ total: sql<number>`count(*)` }).from(teamProjects).where(eq(teamProjects.projectId, project.id)),
      ]);
      return {
        id: project.id,
        name: project.name,
        description: project.description,
        orgId: project.orgId,
        workspaceCount: workspaceCountRows[0]?.total ?? 0,
        teamCount: teamCountRows[0]?.total ?? 0,
        createdAt: project.createdAt,
      };
    },
  },
  {
    name: "create_project",
    description: "Create a project within an organization.",
    annotations: ADDITIVE_TOOL,
    inputSchema: {
      type: "object",
      properties: {
        org: { type: "string", description: "Organization name" },
        name: { type: "string", description: "Project name" },
        description: { type: "string", description: "Optional description" },
      },
      required: ["org", "name"],
    },
    requires: ["projects:write"],
    handler: async (session: McpSession, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
      const orgName = String(args["org"]);
      const name = (typeof args["name"] === "string" ? args["name"] : "").trim();
      const org = await cachedOrgByName(orgName);
      if (org === undefined) return toolBadRequest(`Organization "${orgName}" not found`);
      if (
        !(await checkOrganizationPermission(
          org.id,
          session.userId ?? undefined,
          session.orgId,
          session.teamId,
          "manage-projects",
        ))
      ) {
        return toolError("Not authorized to manage projects in this organization");
      }
      if (name === "" || name.length > 90) return toolBadRequest("Project name must be between 1 and 90 characters");
      const existing = await db.query.projects.findFirst({
        where: and(eq(projects.orgId, org.id), eq(projects.name, name)),
      });
      if (existing !== undefined) return toolBadRequest(`Project "${name}" already exists in this organization`);
      const id = newResourceId("prj");
      const createdAt = Date.now();
      await db.insert(projects).values({
        id,
        orgId: org.id,
        name,
        description:
          typeof args["description"] === "string" && args["description"] !== "" ? args["description"].trim() : null,
        createdAt,
      });
      return {
        id,
        name,
        orgId: org.id,
        createdAt,
        description: typeof args["description"] === "string" ? args["description"].trim() : null,
      };
    },
  },
];
