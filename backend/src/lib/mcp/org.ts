import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "../../db";
import { organizations } from "../../db/schema";
import { checkOrgPermission, principalOrganizationIds } from "../utils";
import { READ_ONLY_TOOL, toolBadRequest, toolError, type McpSession, type McpTool } from "./types";

export const orgTools: readonly McpTool[] = [
  {
    name: "list_organizations",
    description: "List organizations accessible by the authenticated token.",
    annotations: READ_ONLY_TOOL,
    inputSchema: { type: "object", properties: {}, required: [] },
    requires: [],
    handler: async (session: McpSession): Promise<unknown> => {
      const membership = principalOrganizationIds(session.userId ?? undefined, session.orgId, session.teamId);
      if (membership === null) return [];
      const scope = session.scopes === null ? undefined : inArray(organizations.id, [...session.scopes.orgs]);
      return db
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(and(inArray(organizations.id, membership), scope))
        .orderBy(asc(organizations.name));
    },
  },
  {
    name: "get_org_settings",
    description: "Get an organization's settings by name.",
    annotations: READ_ONLY_TOOL,
    inputSchema: {
      type: "object",
      properties: { org: { type: "string", description: "Organization name" } },
      required: ["org"],
    },
    requires: ["settings:read"],
    handler: async (session: McpSession, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
      const orgName = typeof args["org"] === "string" ? args["org"] : "";
      const org = await db.query.organizations.findFirst({
        where: eq(organizations.name, orgName),
      });
      if (org === undefined) return toolBadRequest(`Organization "${orgName}" not found`);
      if (
        !(await checkOrgPermission(
          session.userId ?? undefined,
          org.id,
          "member",
          session.orgId,
          session.teamId,
          "settings:read",
        ))
      ) {
        return toolError("Not authorized to access this organization's settings");
      }
      return {
        id: org.id,
        name: org.name,
        email: org.email,
        defaultIacBinary: org.defaultIacBinary,
        defaultTerraformVersion: org.defaultTerraformVersion,
        defaultExecutionMode: org.defaultExecutionMode,
        assessmentsEnforced: org.assessmentsEnforced,
        globalModuleSharing: org.globalModuleSharing,
        globalProviderSharing: org.globalProviderSharing,
        samlEnabled: org.samlEnabled,
        allowForceDeleteWorkspaces: org.allowForceDeleteWorkspaces,
        stacksEnabled: org.stacksEnabled,
        showPreReleases: org.showPreReleases,
        aggregatedCommitStatusEnabled: org.aggregatedCommitStatusEnabled,
        sendPassingStatusesForUntriggeredSpeculativePlans: org.sendPassingStatusesForUntriggeredSpeculativePlans,
      };
    },
  },
];
