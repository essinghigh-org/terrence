import { newResourceId } from "../lib/resource-id";
import { Elysia } from "elysia";
import { db } from "../db";
import {
  teams,
  teamMemberships,
  teamWorkspaces,
  organizationMemberships,
  apiTokens,
  workspaces,
  users,
  scimGroups,
  scimSettings,
  teamScimGroupMappings,
  notificationConfigurations,
} from "../db/schema";
import { eq, and, count, inArray, asc, desc, or, sql, isNull, isNotNull } from "drizzle-orm";
import { generateAuthenticationToken, hashAuthenticationToken } from "../lib/token-service";
import { TOKEN_DESCRIPTION_MAX_LENGTH } from "../lib/constants";
import { resolveTokenExpiryUnderPolicy } from "../lib/token-ttl-policy";
import type { TtlPolicyResolution } from "../lib/token-ttl-policy";

const TWO_YEARS_MS = 2 * 365 * 24 * 60 * 60 * 1000;

// Tokens issued by the singular endpoint before the legacy discriminator was
// introduced have legacy=false from the column default, but—unlike every
// modern team token—have no expiry. Keep recognizing those upgraded rows as
// legacy credentials so rotation and revocation cannot leave them usable.
const legacyTeamTokenWhere = or(eq(apiTokens.legacy, true), isNull(apiTokens.expiresAt));
const modernTeamTokenWhere = and(eq(apiTokens.legacy, false), isNotNull(apiTokens.expiresAt));

import {
  auditLog,
  caseInsensitiveLike,
  checkOrganizationPermission,
  checkOrgPermission,
  checkWorkspacePermission,
  pageRequest,
  pagination,
} from "../lib/utils";
import type { RequestWithUrl } from "../lib/utils";
import { authPlugin } from "../auth";
import { orgMembershipResource } from "../lib/response";
import { cachedOrgByName } from "../lib/cached-lookups";
import { currentTokenScopes } from "../lib/request-scope";

type SetObj = Readonly<{ status?: number | string; headers: Readonly<Record<string, string | number>> }>;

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

type TeamItem = Readonly<{
  readonly id: string;
  readonly orgId: string;
  readonly name: string;
  readonly description: string | null;
  readonly visibility: string;
  readonly ssoTeamId: string | null;
  readonly organizationAccess: Readonly<Record<string, boolean>>;
  readonly allowMemberTokenManagement?: boolean | null;
  readonly policyOverrideDelegationExpiresAt?: number | null;
}>;

type TwItem = Readonly<{
  readonly id: string;
  readonly access: string;
  readonly permissions: Readonly<Record<string, unknown>> | null;
  readonly teamId: string;
  readonly workspaceId: string;
}>;

const organizationAccessKeys = [
  "manage-policies",
  "manage-policy-overrides",
  "delegate-policy-overrides",
  "manage-run-tasks",
  "manage-workspaces",
  "manage-vcs-settings",
  "manage-agent-pools",
  "manage-providers",
  "manage-modules",
  "manage-projects",
  "read-projects",
  "read-workspaces",
  "manage-membership",
  "manage-teams",
  "manage-organization-access",
  "access-secret-teams",
  "allow-member-token-management",
] as const;
// The the reference format team organization-access object also carries these string/non-list
// keys; they are stored on dedicated columns, not in the boolean JSON blob.
const organizationAccessStringKeys = new Set(["visibility", "sso-team-id"]);
const organizationAccessColumnKeys = new Set(["allow-member-token-management"]);

type TeamWorkspaceAccess = "read" | "plan" | "write" | "admin" | "custom";

const teamWorkspaceAccessLevels = new Set(["read", "plan", "write", "admin", "custom"]);
const teamWorkspacePermissionKeys = new Set([
  "runs",
  "variables",
  "state-versions",
  "sentinel-mocks",
  "workspace-locking",
  "run-tasks",
  "policy-overrides",
]);
const teamWorkspaceBooleanPermissionKeys = new Set(["workspace-locking", "run-tasks", "policy-overrides"]);
const teamWorkspaceStringPermissionValues: Readonly<Record<string, readonly string[]>> = {
  runs: ["read", "plan", "apply"],
  variables: ["none", "read", "write"],
  "state-versions": ["none", "read-outputs", "read", "write"],
  "sentinel-mocks": ["none", "read"],
};

type ParsedTeamWorkspaceGrant = Readonly<{
  access: TeamWorkspaceAccess;
  permissions: Record<string, unknown> | null;
}>;

function workspacePermissions(tw: TwItem): Record<string, unknown> {
  const write = tw.access === "admin" || tw.access === "write";
  const read = tw.access === "read" || tw.access === "plan";
  const variables = write ? "write" : read ? "read" : "none";
  return {
    runs: write ? "apply" : tw.access === "plan" ? "plan" : "read",
    variables,
    "state-versions": variables,
    "sentinel-mocks": write ? "read" : "none",
    "workspace-locking": write,
    "run-tasks": tw.access === "admin",
    "policy-overrides": false,
    ...(tw.access === "custom" ? tw.permissions : null),
  };
}

function teamWorkspaceResource(tw: TwItem): Record<string, unknown> {
  const permissions = workspacePermissions(tw);
  return {
    id: tw.id,
    type: "team-workspaces",
    // go-tfe reads the individual attributes. The web editor uses the nested map.
    attributes: { ...permissions, access: tw.access, permissions },
    relationships: {
      team: { data: { id: tw.teamId, type: "teams" } },
      workspace: { data: { id: tw.workspaceId, type: "workspaces" } },
    },
  };
}

function parseTeamWorkspaceGrant(
  attributes: Record<string, unknown>,
  current?: TwItem,
): Readonly<{ value: ParsedTeamWorkspaceGrant }> | Readonly<{ error: string }> {
  const accessInput = attributes["access"] === undefined ? (current?.access ?? "write") : attributes["access"];
  if (typeof accessInput !== "string" || !teamWorkspaceAccessLevels.has(accessInput))
    return { error: "Invalid access level" };
  // The provider only sends changed fields on PATCH, including when switching
  // from a fixed role to custom. The editor submits a replacement map instead.
  const fields = Object.entries(attributes).filter(([key]) => teamWorkspacePermissionKeys.has(key));
  let permissionsInput = attributes["permissions"];
  if (fields.length > 0 && permissionsInput !== undefined)
    return { error: "Use either permissions or individual permission attributes" };
  if (accessInput !== "custom" && fields.length > 0)
    return { error: "Permission attributes are read-only unless access is custom" };
  if (accessInput === "custom" && permissionsInput === undefined) {
    permissionsInput = {
      ...(current === undefined ? {} : workspacePermissions(current)),
      ...Object.fromEntries(fields),
    };
  }
  const result = parseWorkspacePermissions(permissionsInput);
  if ("error" in result) return result;
  return {
    value: { access: accessInput as TeamWorkspaceAccess, permissions: accessInput === "custom" ? result.value : null },
  };
}

function parseWorkspacePermissions(
  permissionsInput: unknown,
): Readonly<{ value: Record<string, unknown> | null }> | Readonly<{ error: string }> {
  if (permissionsInput === undefined || permissionsInput === null) return { value: null };
  if (typeof permissionsInput !== "object" || Array.isArray(permissionsInput))
    return { error: "permissions must be an object or null" };

  const permissions = permissionsInput as Record<string, unknown>;
  for (const [key, value] of Object.entries(permissions)) {
    if (!teamWorkspacePermissionKeys.has(key)) return { error: `permissions.${key} is not supported` };
    if (teamWorkspaceBooleanPermissionKeys.has(key)) {
      if (typeof value !== "boolean") return { error: `permissions.${key} must be a boolean` };
      continue;
    }
    const allowedValues = teamWorkspaceStringPermissionValues[key];
    if (allowedValues === undefined || typeof value !== "string" || !allowedValues.includes(value)) {
      return { error: `permissions.${key} has an invalid value` };
    }
  }

  return { value: permissions };
}

function parseOrganizationAccess(
  input: unknown,
): Readonly<{ value: Record<string, boolean> }> | Readonly<{ error: string }> {
  if (input === undefined) return { value: {} };
  if (input === null || typeof input !== "object" || Array.isArray(input))
    return { error: "organization-access must be an object" };
  const entries = Object.entries(input as Record<string, unknown>);
  const booleans: Record<string, boolean> = {};
  for (const [key, value] of entries) {
    if (
      !organizationAccessKeys.includes(key as (typeof organizationAccessKeys)[number]) &&
      !organizationAccessStringKeys.has(key) &&
      !organizationAccessColumnKeys.has(key)
    ) {
      return { error: "organization-access contains an unknown permission" };
    }
    if (organizationAccessStringKeys.has(key)) {
      if (value !== null && typeof value !== "string")
        return { error: `organization-access.${key} must be a string or null` };
    } else if (organizationAccessColumnKeys.has(key)) {
      if (typeof value !== "boolean") return { error: `organization-access.${key} must be a boolean` };
    } else {
      if (typeof value !== "boolean") return { error: "organization-access contains a non-boolean permission" };
      booleans[key] = value;
    }
  }
  return { value: booleans };
}

function organizationAccessResource(team: TeamItem): Record<string, boolean | string | null> {
  const boolDefaults = Object.fromEntries(organizationAccessKeys.map((key): [string, boolean] => [key, false]));
  return {
    ...boolDefaults,
    ...team.organizationAccess,
    visibility: team.visibility,
    "sso-team-id": team.ssoTeamId,
    "allow-member-token-management": team.allowMemberTokenManagement === true,
  };
}

async function resolveUserIds(rawIds: string[]): Promise<string[]> {
  if (rawIds.length === 0) return [];
  const userList = await db.query.users.findMany({
    where: or(inArray(users.id, rawIds), inArray(users.username, rawIds)),
  });
  const byId = new Map(
    userList.map((u: Readonly<{ readonly id: string; readonly username: string }>): [string, string] => [u.id, u.id]),
  );
  const byUsername = new Map(
    userList.map((u: Readonly<{ readonly username: string; readonly id: string }>): [string, string] => [
      u.username,
      u.id,
    ]),
  );
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const rawId of rawIds) {
    const userId = byId.get(rawId) ?? byUsername.get(rawId);
    if (userId !== undefined && !seen.has(userId)) {
      seen.add(userId);
      resolved.push(userId);
    }
  }
  return resolved;
}

type TeamLinkage = {
  users?: { id: string; type: string }[];
  organizationMemberships?: { id: string; type: string }[];
};

type TeamScim = {
  enabled: boolean;
  mapping: Readonly<{ scimGroupId: string; syncPaused: boolean; updatedAt: number }> | undefined;
  groupName: string | null;
};

type TeamPermissions = Readonly<{ canUpdate: boolean; canDestroy: boolean; canManageTokens: boolean }>;

async function canManageTeamTokens(
  team: TeamItem,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  tokenTeamId: string | null | undefined,
): Promise<boolean> {
  if (await checkOrganizationPermission(team.orgId, userId, tokenOrgId, tokenTeamId, "manage-teams")) return true;
  // Scoped credentials must not gain token-minting authority merely because
  // their backing user belongs to a team. The explicit teams:write grant path
  // above remains available for read/revoke operations, while POST handlers
  // separately reject scoped credentials from minting unscoped team tokens.
  if (currentTokenScopes() !== null || userId === undefined || team.allowMemberTokenManagement !== true) return false;
  const [orgMembership, teamMembership] = await Promise.all([
    db.query.organizationMemberships.findFirst({
      where: and(
        eq(organizationMemberships.orgId, team.orgId),
        eq(organizationMemberships.userId, userId),
        eq(organizationMemberships.status, "active"),
      ),
      columns: { id: true },
    }),
    db.query.teamMemberships.findFirst({
      where: and(eq(teamMemberships.teamId, team.id), eq(teamMemberships.userId, userId)),
      columns: { id: true },
    }),
  ]);
  return orgMembership !== undefined && teamMembership !== undefined;
}

async function resolveTeamDetailAccess(
  team: TeamItem,
  userId: string | undefined,
  tokenOrgId: string | null,
  tokenTeamId: string | null,
): Promise<{ canReadMembers: boolean; permissions: TeamPermissions }> {
  const [canReadMembers, canManageTeams, canManageTokens] = await Promise.all([
    checkOrgPermission(userId, team.orgId, "member", tokenOrgId, tokenTeamId, "members:read"),
    checkOrganizationPermission(team.orgId, userId, tokenOrgId, tokenTeamId, "manage-teams"),
    canManageTeamTokens(team, userId, tokenOrgId, tokenTeamId),
  ]);
  return {
    canReadMembers,
    permissions: {
      canUpdate: canManageTeams,
      canDestroy: canManageTeams,
      canManageTokens,
    },
  };
}

async function teamResource(
  team: TeamItem,
  userCount: number,
  linkage?: TeamLinkage,
  scim?: TeamScim,
  permissions: TeamPermissions = { canUpdate: false, canDestroy: false, canManageTokens: false },
): Promise<Record<string, unknown>> {
  return {
    id: team.id,
    type: "teams",
    attributes: {
      name: team.name,
      description: team.description,
      visibility: team.visibility,
      "sso-team-id": team.ssoTeamId,
      "organization-access": organizationAccessResource(team),
      "allow-member-token-management": team.allowMemberTokenManagement === true,
      "policy-override-delegation-expires-at": team.policyOverrideDelegationExpiresAt ?? null,
      "users-count": userCount,
      permissions: {
        "can-update": permissions.canUpdate,
        "can-destroy": permissions.canDestroy,
        "can-manage-tokens": permissions.canManageTokens,
      },
      ...(scim?.enabled === true
        ? {
            "scim-linked": scim.mapping !== undefined,
            "scim-group-name": scim.groupName ?? null,
            "scim-updated-at": scim.mapping === undefined ? null : new Date(scim.mapping.updatedAt).toISOString(),
            "scim-sync-paused": scim.mapping?.syncPaused ?? false,
          }
        : {}),
    },
    relationships: {
      ...(linkage?.users !== undefined ? { users: { data: linkage.users } } : {}),
      ...(linkage?.organizationMemberships !== undefined
        ? { "organization-memberships": { data: linkage.organizationMemberships } }
        : {}),
      "authentication-token": { meta: {} },
    },
    links: { self: `/api/v2/teams/${team.id}` },
  };
}

async function teamScim(teamId: string, enabled: boolean): Promise<TeamScim | undefined> {
  if (!enabled) return undefined;
  const mapping = await db.query.teamScimGroupMappings.findFirst({ where: eq(teamScimGroupMappings.teamId, teamId) });
  const group =
    mapping === undefined
      ? undefined
      : await db.query.scimGroups.findFirst({ where: eq(scimGroups.id, mapping.scimGroupId) });
  return {
    enabled: true,
    mapping:
      mapping === undefined
        ? undefined
        : { scimGroupId: mapping.scimGroupId, syncPaused: mapping.syncPaused ?? false, updatedAt: mapping.updatedAt },
    groupName: group?.name ?? null,
  };
}

async function scimLinked(teamId: string): Promise<boolean> {
  const settings = await db.query.scimSettings.findFirst({ where: eq(scimSettings.id, "scim") });
  if (settings?.enabled !== true) return false;
  return (
    (await db.query.teamScimGroupMappings.findFirst({
      where: eq(teamScimGroupMappings.teamId, teamId),
      columns: { teamId: true },
    })) !== undefined
  );
}

type TeamPatchError = Readonly<{ status: 404 } | { status: 422; detail?: string }>;

function parseTeamPatchAttributes(body: unknown): Record<string, unknown> {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data = payload["data"] as Record<string, unknown> | undefined;
  return typeof data?.["attributes"] === "object" && data["attributes"] !== null
    ? (data["attributes"] as Record<string, unknown>)
    : {};
}

function applyBasicTeamUpdates(
  attributes: Record<string, unknown>,
  teamName: string,
  linked: boolean,
  updates: Partial<typeof teams.$inferInsert>,
): string | null {
  if (linked && typeof attributes["name"] === "string" && attributes["name"] !== teamName) {
    return "SCIM-linked teams cannot be renamed";
  }
  if (typeof attributes["name"] === "string") updates.name = attributes["name"];
  if (attributes["description"] !== undefined)
    updates.description = typeof attributes["description"] === "string" ? attributes["description"] : null;
  if (typeof attributes["visibility"] === "string") updates.visibility = attributes["visibility"];
  if (!linked && attributes["sso-team-id"] !== undefined)
    updates.ssoTeamId = typeof attributes["sso-team-id"] === "string" ? attributes["sso-team-id"] : null;
  return null;
}

function applyMemberTokenManagement(
  attributes: Record<string, unknown>,
  updates: Partial<typeof teams.$inferInsert>,
): boolean {
  if (attributes["allow-member-token-management"] === undefined) return false;
  if (typeof attributes["allow-member-token-management"] !== "boolean") return true;
  updates.allowMemberTokenManagement = attributes["allow-member-token-management"];
  return false;
}

function applyOrganizationAccessUpdate(
  attributes: Record<string, unknown>,
  organizationAccess: (typeof teams.$inferSelect)["organizationAccess"],
  linked: boolean,
  updates: Partial<typeof teams.$inferInsert>,
): string | null {
  const rawOrgAccess = attributes["organization-access"] as Record<string, unknown> | null;
  const parsed = parseOrganizationAccess(rawOrgAccess);
  if ("error" in parsed) return parsed.error;
  updates.organizationAccess = { ...organizationAccess, ...parsed.value };
  // Legacy clients may carry visibility / sso-team-id / allow-member-token-management
  // inside organization-access; the top-level attribute takes precedence
  // when present (matching the create handler), and sso-team-id is gated by
  // the linked-team guard. Column-backed keys are persisted to their columns.
  if (attributes["visibility"] === undefined && typeof rawOrgAccess?.["visibility"] === "string")
    updates.visibility = rawOrgAccess["visibility"];
  if (!linked && attributes["sso-team-id"] === undefined && rawOrgAccess?.["sso-team-id"] !== undefined)
    updates.ssoTeamId = typeof rawOrgAccess["sso-team-id"] === "string" ? rawOrgAccess["sso-team-id"] : null;
  if (
    attributes["allow-member-token-management"] === undefined &&
    rawOrgAccess?.["allow-member-token-management"] !== undefined
  )
    updates.allowMemberTokenManagement =
      typeof rawOrgAccess["allow-member-token-management"] === "boolean"
        ? rawOrgAccess["allow-member-token-management"]
        : false;
  return null;
}

function applyPolicyOverrideExpiry(
  attributes: Record<string, unknown>,
  updates: Partial<typeof teams.$inferInsert>,
): string | null {
  const rawExpiry = attributes["policy-override-delegation-expires-at"];
  if (rawExpiry === null) {
    updates.policyOverrideDelegationExpiresAt = null;
    return null;
  }
  if (typeof rawExpiry === "number" && Number.isFinite(rawExpiry)) {
    if (rawExpiry <= 0) return "policy-override-delegation-expires-at must be a future epoch-millis timestamp, or null";
    updates.policyOverrideDelegationExpiresAt = Math.floor(rawExpiry);
    return null;
  }
  return "policy-override-delegation-expires-at must be a number or null";
}

async function buildTeamPatchUpdates(
  attributes: Record<string, unknown>,
  team: Readonly<typeof teams.$inferSelect>,
  linked: boolean,
  canManageOrganizationAccess: () => Promise<boolean>,
  updates: Partial<typeof teams.$inferInsert>,
): Promise<TeamPatchError | null> {
  const basicError = applyBasicTeamUpdates(attributes, team.name, linked, updates);
  if (basicError !== null) return { status: 422, detail: basicError };
  if (
    (attributes["organization-access"] !== undefined || attributes["allow-member-token-management"] !== undefined) &&
    !(await canManageOrganizationAccess())
  ) {
    return { status: 404 };
  }
  if (applyMemberTokenManagement(attributes, updates)) return { status: 422 };
  if (attributes["organization-access"] !== undefined) {
    const orgAccessError = applyOrganizationAccessUpdate(attributes, team.organizationAccess, linked, updates);
    if (orgAccessError !== null) return { status: 422, detail: orgAccessError };
  }
  // Time-bounded policy-override delegation (kanban 18.7): epoch-millis
  // expiry (or null/0 to clear and return to a permanent grant). Requires
  // manage-organization-access, same as the delegation grant itself.
  if (attributes["policy-override-delegation-expires-at"] !== undefined) {
    if (!(await canManageOrganizationAccess())) return { status: 404 };
    const expiryError = applyPolicyOverrideExpiry(attributes, updates);
    if (expiryError !== null) return { status: 422, detail: expiryError };
  }
  return null;
}

function teamWorkspaceRelationId(rels: Record<string, unknown>, key: string): string {
  const rel = typeof rels[key] === "object" && rels[key] !== null ? (rels[key] as Record<string, unknown>) : {};
  const relData =
    typeof rel["data"] === "object" && rel["data"] !== null ? (rel["data"] as Record<string, unknown>) : {};
  return typeof relData["id"] === "string" ? relData["id"] : "";
}

function parseTeamWorkspaceRequest(body: unknown): {
  teamId: string;
  workspaceId: string;
  attrs: Record<string, unknown>;
} {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data = payload["data"] as Record<string, unknown> | undefined;
  const rels =
    typeof data?.["relationships"] === "object" && data["relationships"] !== null
      ? (data["relationships"] as Record<string, unknown>)
      : {};
  const attrs =
    typeof data?.["attributes"] === "object" && data["attributes"] !== null
      ? (data["attributes"] as Record<string, unknown>)
      : {};
  return {
    teamId: teamWorkspaceRelationId(rels, "team"),
    workspaceId: teamWorkspaceRelationId(rels, "workspace"),
    attrs,
  };
}

async function requirePolicyOverrideGrant(
  applies: boolean,
  orgId: string,
  userId: string | undefined,
  tokenOrgId: string | null,
  tokenTeamId: string | null,
): Promise<{ status: 403; detail: string } | null> {
  if (
    applies &&
    !(await checkOrganizationPermission(orgId, userId, tokenOrgId, tokenTeamId, "manage-policy-overrides"))
  ) {
    return { status: 403, detail: "manage-policy-overrides is required to grant policy overrides" };
  }
  return null;
}

async function resolveCallerTeamVisibility(
  orgId: string,
  callerUserId: string | null,
  callerIsSiteAdmin: boolean,
  tokenOrgId: string | null,
  tokenTeamId: string | null,
): Promise<{
  callerTeamIds: Set<string> | null;
  callerCanSeeSecret: boolean;
  callerHasActiveOrgMembership: boolean;
}> {
  const callerMembership =
    callerUserId === null
      ? undefined
      : await db.query.organizationMemberships.findFirst({
          where: and(eq(organizationMemberships.orgId, orgId), eq(organizationMemberships.userId, callerUserId)),
          columns: { role: true, status: true },
        });
  const callerHasActiveOrgMembership = callerMembership?.status === "active";
  const callerIsOwner = callerHasActiveOrgMembership && callerMembership?.role === "owner";
  // A team token identifies one team; it is not an organization-wide secret
  // roster token. Keep its visibility limited to public teams plus itself.
  let callerTeamIds: Set<string> | null = tokenTeamId === null ? null : new Set([tokenTeamId]);
  let callerCanSeeSecret = callerIsOwner || callerIsSiteAdmin || (tokenOrgId !== null && tokenOrgId === orgId);
  if (callerUserId !== null) {
    const rows = await db.query.teamMemberships.findMany({
      where: eq(teamMemberships.userId, callerUserId),
      columns: { teamId: true },
    });
    const memberTeamIds = rows.map((r: { teamId: string }): string => r.teamId);
    const callerTeams =
      memberTeamIds.length === 0
        ? []
        : await db.query.teams.findMany({
            where: and(eq(teams.orgId, orgId), inArray(teams.id, memberTeamIds)),
            columns: { id: true, organizationAccess: true },
          });
    callerTeamIds = new Set(callerTeams.map((tm): string => tm.id));
    if (!callerCanSeeSecret) {
      callerCanSeeSecret = callerTeams.some(
        (tm): boolean =>
          (tm.organizationAccess as Record<string, unknown> | undefined)?.["access-secret-teams"] === true,
      );
    }
  }
  return { callerTeamIds, callerCanSeeSecret, callerHasActiveOrgMembership };
}

function buildVisibleTeamWhere(orgId: string, callerCanSeeSecret: boolean, callerTeamIds: Set<string> | null) {
  if (callerCanSeeSecret) return eq(teams.orgId, orgId);
  if (callerTeamIds !== null && callerTeamIds.size > 0) {
    return sql`${eq(teams.orgId, orgId)} AND (${eq(teams.visibility, "organization")} OR ${inArray(teams.id, [...callerTeamIds])})`;
  }
  return sql`${eq(teams.orgId, orgId)} AND ${eq(teams.visibility, "organization")}`;
}

async function canSeeTeam(
  team: TeamItem,
  user: ParamCtx["user"],
  tokenOrgId: string | null,
  tokenTeamId: string | null,
): Promise<boolean> {
  if (team.visibility === "organization") return true;
  const { callerCanSeeSecret, callerTeamIds } = await resolveCallerTeamVisibility(
    team.orgId,
    user?.id ?? null,
    user?.isSiteAdmin === true,
    tokenOrgId,
    tokenTeamId,
  );
  return callerCanSeeSecret || callerTeamIds?.has(team.id) === true;
}

function teamNameFilter(request: RequestWithUrl) {
  const search = new URL(request.url).searchParams;
  const names = search
    .getAll("filter[names]")
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  const query = search.get("q")?.trim();
  return and(
    names.length > 0 ? inArray(teams.name, names) : undefined,
    query ? sql`${caseInsensitiveLike(teams.name, `%${query.replace(/[!%_]/g, "!$&")}%`)} escape '!'` : undefined,
  );
}

async function loadTeamListAssociations(
  teamIds: string[],
  scimEnabled: boolean,
): Promise<{
  membersByTeam: Map<string, { id: string; type: string }[]>;
  mappingByTeam: Map<string, Readonly<{ scimGroupId: string; syncPaused: boolean; updatedAt: number }>>;
  groupById: Map<string, string | null>;
}> {
  const [membershipRows, mappingRows] =
    teamIds.length === 0
      ? [[], []]
      : await Promise.all([
          db.query.teamMemberships.findMany({
            where: inArray(teamMemberships.teamId, teamIds),
            columns: { teamId: true, userId: true },
          }),
          scimEnabled
            ? db.query.teamScimGroupMappings.findMany({ where: inArray(teamScimGroupMappings.teamId, teamIds) })
            : [],
        ]);
  const groupIds = [
    ...new Set(mappingRows.map((m: Readonly<{ readonly scimGroupId: string }>): string => m.scimGroupId)),
  ];
  const groupRows =
    groupIds.length === 0 ? [] : await db.query.scimGroups.findMany({ where: inArray(scimGroups.id, groupIds) });
  const groupById = new Map(
    groupRows.map((g: Readonly<{ readonly id: string; readonly name: string | null }>): [string, string | null] => [
      g.id,
      g.name,
    ]),
  );
  const membersByTeam = new Map<string, { id: string; type: string }[]>();
  for (const m of membershipRows) {
    const refs = membersByTeam.get(m.teamId) ?? [];
    refs.push({ id: m.userId, type: "users" });
    membersByTeam.set(m.teamId, refs);
  }
  const mappingByTeam = new Map(
    mappingRows.map(
      (
        m: Readonly<{
          readonly teamId: string;
          readonly scimGroupId: string;
          readonly syncPaused: boolean | null;
          readonly updatedAt: number;
        }>,
      ): [string, Readonly<{ scimGroupId: string; syncPaused: boolean; updatedAt: number }>] => [
        m.teamId,
        { scimGroupId: m.scimGroupId, syncPaused: m.syncPaused ?? false, updatedAt: m.updatedAt },
      ],
    ),
  );
  return { membersByTeam, mappingByTeam, groupById };
}

async function teamListResponse(
  request: RequestWithUrl,
  number: number,
  size: number,
  countRows: Readonly<{ total: number }>[],
  data: Promise<Record<string, unknown>>[],
): Promise<unknown> {
  return { data: await Promise.all(data), ...pagination(request, number, size, countRows[0]?.total ?? 0) };
}

type NewTeamFields = Readonly<{
  name: string;
  description: string | null;
  visibility: string;
  ssoTeamId: string | null;
  allowMemberTokenManagement: boolean;
  organizationAccess: Record<string, boolean>;
}>;

function resolveNewTeamColumnFields(
  attributes: Record<string, unknown>,
  rawOrgAccess: Record<string, unknown>,
): Omit<NewTeamFields, "name" | "organizationAccess"> {
  return {
    description: typeof attributes["description"] === "string" ? attributes["description"] : null,
    visibility:
      typeof attributes["visibility"] === "string"
        ? attributes["visibility"]
        : typeof rawOrgAccess["visibility"] === "string"
          ? rawOrgAccess["visibility"]
          : "organization",
    ssoTeamId:
      typeof attributes["sso-team-id"] === "string"
        ? attributes["sso-team-id"]
        : typeof rawOrgAccess["sso-team-id"] === "string"
          ? rawOrgAccess["sso-team-id"]
          : null,
    allowMemberTokenManagement:
      typeof attributes["allow-member-token-management"] === "boolean"
        ? attributes["allow-member-token-management"]
        : typeof rawOrgAccess["allow-member-token-management"] === "boolean"
          ? rawOrgAccess["allow-member-token-management"]
          : false,
  };
}

function buildNewTeamFields(
  attributes: Record<string, unknown>,
): Readonly<{ value: NewTeamFields }> | Readonly<{ error: Extract<TeamPatchError, { status: 422 }> }> {
  const name = typeof attributes["name"] === "string" ? attributes["name"] : "";
  if (name === "") return { error: { status: 422, detail: "Name is required" } };
  if (
    attributes["allow-member-token-management"] !== undefined &&
    typeof attributes["allow-member-token-management"] !== "boolean"
  ) {
    return { error: { status: 422 } };
  }
  const rawOrgAccess =
    attributes["organization-access"] !== undefined &&
    typeof attributes["organization-access"] === "object" &&
    attributes["organization-access"] !== null
      ? (attributes["organization-access"] as Record<string, unknown>)
      : {};
  const organizationAccess = parseOrganizationAccess(rawOrgAccess);
  if ("error" in organizationAccess) return { error: { status: 422, detail: organizationAccess.error } };
  return {
    value: {
      name,
      ...resolveNewTeamColumnFields(attributes, rawOrgAccess),
      organizationAccess: organizationAccess.value,
    },
  };
}

async function loadTeamDetailIncludes(
  teamOrgId: string,
  members: Readonly<{ userId: string }>[],
  query: Readonly<Record<string, string>> | undefined,
  canReadMembers: boolean,
): Promise<{ included: Record<string, unknown>[]; linkage: TeamLinkage | undefined }> {
  const includeQuery = query !== undefined ? query["include"] : undefined;
  const includes = typeof includeQuery === "string" ? includeQuery.split(",") : [];
  const includeUsers = canReadMembers && includes.includes("users");
  const includeOrgMemberships = canReadMembers && includes.includes("organization-memberships");
  const userIds = members.map((m): string => m.userId);
  let included: Record<string, unknown>[] = [];
  if (includeUsers && userIds.length > 0) {
    const uList = await db.query.users.findMany({ where: inArray(users.id, userIds) });
    included = uList.map(
      (
        u: Readonly<{ readonly id: string; readonly username: string; readonly email: string | null }>,
      ): Record<string, unknown> => ({ id: u.id, type: "users", attributes: { username: u.username, email: u.email } }),
    );
  }
  if (includeOrgMemberships && userIds.length > 0) {
    const memList = (
      await db.query.organizationMemberships.findMany({ where: inArray(organizationMemberships.userId, userIds) })
    ).filter((m): boolean => m.orgId === teamOrgId);
    const uMap = new Map(
      (await db.query.users.findMany({ where: inArray(users.id, userIds) })).map((u): [string, typeof u] => [u.id, u]),
    );
    included = included.concat(
      await Promise.all(
        memList.map(
          async (m): Promise<Record<string, unknown>> => orgMembershipResource(m, uMap.get(m.userId) ?? null),
        ),
      ),
    );
    const linkage: TeamLinkage = {
      users: members.map((m): { id: string; type: string } => ({ id: m.userId, type: "users" })),
      organizationMemberships: memList.map((m): { id: string; type: string } => ({
        id: m.id,
        type: "organization-memberships",
      })),
    };
    return { included, linkage };
  }
  if (includeUsers) {
    const linkage: TeamLinkage = {
      users: members.map((m): { id: string; type: string } => ({ id: m.userId, type: "users" })),
    };
    return { included, linkage };
  }
  return { included, linkage: undefined };
}

function resolveRequestedTokenExpiry(
  attrs: Record<string, unknown>,
): Readonly<{ expiry: number }> | Readonly<{ error: string }> {
  const expiredAtVal = attrs["expired-at"] ?? attrs["expires-at"] ?? attrs["expiredAt"] ?? attrs["expiresAt"];
  const expiredAtStr = typeof expiredAtVal === "string" ? expiredAtVal : "";
  if (expiredAtStr === "") return { expiry: Date.now() + TWO_YEARS_MS };
  const parsedMs = new Date(expiredAtStr).getTime();
  if (Number.isNaN(parsedMs)) return { error: "expired-at must be a valid ISO-8601 date" };
  if (parsedMs <= Date.now()) return { error: "expired-at must be in the future" };
  return { expiry: parsedMs };
}

function parseTeamTokenRequest(
  attrs: Record<string, unknown>,
): Readonly<{ value: { description: string; expiry: number } }> | Readonly<{ error: string }> {
  // TFE parity: modern team tokens require an explicit description and
  // default to a two-year expiration when none is supplied. The org TTL
  // policy caps or forbids the result (todo 72-74).
  const description = typeof attrs["description"] === "string" ? attrs["description"].trim() : "";
  if (description === "" || description.length > TOKEN_DESCRIPTION_MAX_LENGTH) {
    return {
      error: `Description is required for team tokens and must be at most ${TOKEN_DESCRIPTION_MAX_LENGTH} characters`,
    };
  }
  const expiry = resolveRequestedTokenExpiry(attrs);
  if ("error" in expiry) return expiry;
  return { value: { description, expiry: expiry.expiry } };
}

function teamTokenPolicyError(resolution: TtlPolicyResolution): { status: 422 | 403; detail: string } | null {
  if (resolution.kind === "invalid") return { status: 422, detail: resolution.detail };
  if (resolution.kind === "forbidden") return { status: 403, detail: resolution.detail };
  return null;
}

function teamTokenResponse(tokenId: string, secret: string, description: string, expiresAt: number | null): unknown {
  return {
    data: {
      id: tokenId,
      type: "authentication-tokens",
      attributes: {
        token: secret,
        description,
        "created-at": new Date().toISOString(),
        "expired-at": expiresAt !== null ? new Date(expiresAt).toISOString() : null,
      },
    },
  };
}

// the reference format's Atlas convention lets `data[].id` be either a user UUID or a
// username; the go-tfe v2 client sends usernames.
function parseRelationshipIds(userItems: unknown): string[] {
  if (!Array.isArray(userItems)) return [];
  return userItems
    .map((item: unknown): string =>
      item !== null && typeof item === "object" && typeof (item as Record<string, unknown>)["id"] === "string"
        ? ((item as Record<string, unknown>)["id"] as string)
        : "",
    )
    .filter((s: string): boolean => s !== "");
}

async function addTeamMembersByIds(teamOrgId: string, teamId: string, rawIds: string[]): Promise<void> {
  const userIds = await resolveUserIds(rawIds);
  const memberships =
    userIds.length === 0
      ? new Map<string, typeof organizationMemberships.$inferSelect>()
      : new Map(
          (
            await db.query.organizationMemberships.findMany({
              where: and(
                eq(organizationMemberships.orgId, teamOrgId),
                inArray(organizationMemberships.userId, userIds),
              ),
            })
          ).map((m): [string, typeof organizationMemberships.$inferSelect] => [m.userId, m]),
        );
  const batch: (typeof teamMemberships.$inferInsert)[] = [];
  for (const userId of userIds) {
    const membership = memberships.get(userId);
    if (membership?.status === "active") {
      batch.push({ id: newResourceId("tm"), teamId, userId, createdAt: Date.now() });
    }
  }
  if (batch.length > 0) await db.insert(teamMemberships).values(batch).onConflictDoNothing();
}

async function removeTeamMembersByIds(teamId: string, rawIds: string[]): Promise<void> {
  const userIds = await resolveUserIds(rawIds);
  if (userIds.length > 0)
    await db
      .delete(teamMemberships)
      .where(and(eq(teamMemberships.teamId, teamId), inArray(teamMemberships.userId, userIds)));
}

async function addTeamMembersByOrgMembershipIds(teamOrgId: string, teamId: string, rawIds: string[]): Promise<void> {
  const memberships =
    rawIds.length === 0
      ? new Map<string, typeof organizationMemberships.$inferSelect>()
      : new Map(
          (await db.query.organizationMemberships.findMany({ where: inArray(organizationMemberships.id, rawIds) })).map(
            (m): [string, typeof organizationMemberships.$inferSelect] => [m.id, m],
          ),
        );
  const batch: (typeof teamMemberships.$inferInsert)[] = [];
  for (const memId of rawIds) {
    const mem = memberships.get(memId);
    if (mem?.orgId === teamOrgId) {
      batch.push({ id: newResourceId("tm"), teamId, userId: mem.userId, createdAt: Date.now() });
    }
  }
  if (batch.length > 0) await db.insert(teamMemberships).values(batch).onConflictDoNothing();
}

async function removeTeamMembersByOrgMembershipIds(teamOrgId: string, teamId: string, rawIds: string[]): Promise<void> {
  if (rawIds.length === 0) return;
  const memberships = await db.query.organizationMemberships.findMany({
    where: inArray(organizationMemberships.id, rawIds),
  });
  const userIds = memberships.filter((m): boolean => m.orgId === teamOrgId).map((m): string => m.userId);
  if (userIds.length > 0)
    await db
      .delete(teamMemberships)
      .where(and(eq(teamMemberships.teamId, teamId), inArray(teamMemberships.userId, userIds)));
}

export const teamRoutes = new Elysia({ name: "teams" })
  .use(authPlugin)
  .get(
    "/api/v2/organizations/:org_name/team-tokens",
    async ({
      params,
      request,
      query,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<unknown> => {
      const org = await cachedOrgByName(params["org_name"] ?? "");
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-teams"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const search =
        typeof query?.["q"] === "string"
          ? query["q"].toLowerCase()
          : (new URL(request.url).searchParams.get("q")?.toLowerCase() ?? "");
      const matchingTeams = await db.query.teams.findMany({
        where: eq(teams.orgId, org.id),
        columns: { id: true, name: true },
      });
      const teamIds = matchingTeams
        .filter((team): boolean => search === "" || team.name.toLowerCase().includes(search))
        .map((team): string => team.id);
      const { number, size } = pageRequest(request);
      if (teamIds.length === 0) return { data: [], ...pagination(request, number, size, 0) };
      const tokenWhere = inArray(apiTokens.teamId, teamIds);
      const [page, countRows] = await Promise.all([
        db.query.apiTokens.findMany({
          where: tokenWhere,
          orderBy: [asc(apiTokens.createdAt)],
          limit: size,
          offset: (number - 1) * size,
        }),
        db.select({ total: count() }).from(apiTokens).where(tokenWhere),
      ]);
      const total = countRows[0]?.total ?? 0;
      return {
        data: page.map(
          (token): Record<string, unknown> => ({
            id: token.id,
            type: "authentication-tokens",
            attributes: {
              description: token.description,
              "created-at": new Date(token.createdAt).toISOString(),
              "last-used-at": token.lastUsedAt === null ? null : new Date(token.lastUsedAt).toISOString(),
              "expired-at": token.expiresAt === null ? null : new Date(token.expiresAt).toISOString(),
            },
            relationships: {
              team: { data: token.teamId === null ? null : { id: token.teamId, type: "teams" } },
              "created-by": { data: token.userId === null ? null : { id: token.userId, type: "users" } },
            },
          }),
        ),
        ...pagination(request, number, size, total),
      };
    },
  )
  .get(
    "/api/v2/organizations/:org_name/teams",
    async ({ params, request, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrgPermission(user?.id, org.id, "member", tokenOrgId, tokenTeamId ?? null, "teams:read"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      // Roster (member identifiers) is membership data: only include it when the
      // token also grants members:read.
      const [canReadMembers, canManageTeams] = await Promise.all([
        checkOrgPermission(user?.id, org.id, "member", tokenOrgId, tokenTeamId ?? null, "members:read"),
        checkOrganizationPermission(org.id, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-teams"),
      ]);
      const { number, size } = pageRequest(request);
      const callerUserId = user?.id ?? null;
      const { callerTeamIds, callerCanSeeSecret, callerHasActiveOrgMembership } = await resolveCallerTeamVisibility(
        org.id,
        callerUserId,
        user?.isSiteAdmin === true,
        tokenOrgId,
        tokenTeamId,
      );
      const visibleTeamWhere = and(
        buildVisibleTeamWhere(org.id, callerCanSeeSecret, callerTeamIds),
        teamNameFilter(request),
      );
      const [teamList, countRows] = await Promise.all([
        db.query.teams.findMany({
          where: visibleTeamWhere,
          orderBy: [asc(teams.id)],
          limit: size,
          offset: (number - 1) * size,
        }),
        db.select({ total: count() }).from(teams).where(visibleTeamWhere),
      ]);
      const teamIds = teamList.map((t: TeamItem): string => t.id);
      const scimEnabled =
        (await db.query.scimSettings.findFirst({ where: eq(scimSettings.id, "scim") }))?.enabled === true;
      const { membersByTeam, mappingByTeam, groupById } = await loadTeamListAssociations(teamIds, scimEnabled);
      const memberTokenManagementAllowed = currentTokenScopes() === null && callerHasActiveOrgMembership;
      const data = teamList.map(async (t: TeamItem): Promise<Record<string, unknown>> => {
        const userRefs = canReadMembers ? (membersByTeam.get(t.id) ?? []) : [];
        const mapping = mappingByTeam.get(t.id);
        const scim = scimEnabled
          ? {
              enabled: true,
              mapping,
              groupName: mapping === undefined ? null : (groupById.get(mapping.scimGroupId) ?? null),
            }
          : undefined;
        return teamResource(t, userRefs.length, { users: userRefs }, scim, {
          canUpdate: canManageTeams,
          canDestroy: canManageTeams,
          canManageTokens:
            canManageTeams ||
            (memberTokenManagementAllowed &&
              callerUserId !== null &&
              t.allowMemberTokenManagement === true &&
              callerTeamIds?.has(t.id) === true),
        });
      });
      return teamListResponse(request, number, size, countRows, data);
    },
  )
  .post(
    "/api/v2/organizations/:org_name/teams",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-teams"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const attributes = parseTeamPatchAttributes(body);
      const fields = buildNewTeamFields(attributes);
      if ("error" in fields) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              ...("detail" in fields.error && fields.error.detail !== undefined ? { detail: fields.error.detail } : {}),
            },
          ],
        };
      }
      const id = newResourceId("team");
      if (
        (attributes["organization-access"] !== undefined ||
          attributes["allow-member-token-management"] !== undefined) &&
        !(await checkOrganizationPermission(
          org.id,
          user?.id,
          tokenOrgId,
          tokenTeamId ?? null,
          "manage-organization-access",
        ))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const newTeam = { id, orgId: org.id, ...fields.value, createdAt: Date.now() };
      await db.transaction(async (tx: unknown): Promise<void> => {
        const t = tx as typeof db;
        await t.insert(teams).values(newTeam);
        await t.insert(notificationConfigurations).values({
          id: newResourceId("nc"),
          teamId: id,
          workspaceId: null,
          projectId: null,
          name: "Default email notification",
          destinationType: "email",
          url: "",
          emailAddresses: [],
          emailAllMembers: true,
          emailUserIds: [],
          triggers: [],
          enabled: false,
          token: null,
          createdAt: Date.now(),
        });
      });
      (set as { status: number }).status = 201;
      return {
        data: await teamResource(newTeam, 0, { users: [] }, undefined, {
          canUpdate: true,
          canDestroy: true,
          canManageTokens: true,
        }),
      };
    },
  )
  .get(
    "/api/v2/teams/:team_id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, query, set }: ParamCtx): Promise<unknown> => {
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (
        team === undefined ||
        !(await checkOrgPermission(user?.id, team.orgId, "member", tokenOrgId, tokenTeamId ?? null, "teams:read")) ||
        !(await canSeeTeam(team, user, tokenOrgId, tokenTeamId))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { canReadMembers, permissions } = await resolveTeamDetailAccess(
        team,
        user?.id,
        tokenOrgId,
        tokenTeamId ?? null,
      );
      const members = canReadMembers
        ? await db.query.teamMemberships.findMany({
            where: eq(teamMemberships.teamId, team.id),
            columns: { userId: true },
          })
        : [];
      const scim = await teamScim(
        team.id,
        (await db.query.scimSettings.findFirst({ where: eq(scimSettings.id, "scim") }))?.enabled === true,
      );
      const { included, linkage } = await loadTeamDetailIncludes(team.orgId, members, query, canReadMembers);
      return {
        data: await teamResource(team, members.length, linkage, scim, permissions),
        ...(included.length > 0 ? { included } : {}),
      };
    },
  )
  .patch(
    "/api/v2/teams/:team_id",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (
        team === undefined ||
        !(await checkOrganizationPermission(team.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-teams"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const attributes = parseTeamPatchAttributes(body);
      const updates: Partial<typeof teams.$inferInsert> = {};
      const linked = await scimLinked(teamId);
      const patchError = await buildTeamPatchUpdates(
        attributes,
        team,
        linked,
        async (): Promise<boolean> =>
          checkOrganizationPermission(
            team.orgId,
            user?.id,
            tokenOrgId,
            tokenTeamId ?? null,
            "manage-organization-access",
          ),
        updates,
      );
      if (patchError !== null) {
        if (patchError.status === 404) {
          (set as { status: number }).status = 404;
          return { errors: [{ status: "404", title: "Not Found" }] };
        }
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              ...("detail" in patchError && patchError.detail !== undefined ? { detail: patchError.detail } : {}),
            },
          ],
        };
      }
      if (Object.keys(updates).length > 0) await db.update(teams).set(updates).where(eq(teams.id, teamId));
      const updated = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (updated === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const [memberRefs, scim] = await Promise.all([
        db.query.teamMemberships.findMany({ where: eq(teamMemberships.teamId, teamId), columns: { userId: true } }),
        teamScim(
          teamId,
          (await db.query.scimSettings.findFirst({ where: eq(scimSettings.id, "scim") }))?.enabled === true,
        ),
      ]);
      return {
        data: await teamResource(
          updated,
          memberRefs.length,
          { users: memberRefs.map((m): { id: string; type: string } => ({ id: m.userId, type: "users" })) },
          scim,
          { canUpdate: true, canDestroy: true, canManageTokens: true },
        ),
      };
    },
  )
  .delete(
    "/api/v2/teams/:team_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (
        team === undefined ||
        !(await checkOrganizationPermission(team.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-teams"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (await scimLinked(teamId)) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.delete(apiTokens).where(eq(apiTokens.teamId, teamId));
      await db.delete(teamMemberships).where(eq(teamMemberships.teamId, teamId));
      await db.delete(teamWorkspaces).where(eq(teamWorkspaces.teamId, teamId));
      await db.delete(teams).where(eq(teams.id, teamId));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .post(
    "/api/v2/teams/:team_id/relationships/users",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (
        team === undefined ||
        !(await checkOrganizationPermission(team.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-membership"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (user?.isSiteAdmin !== true && (await scimLinked(teamId))) {
        (set as { status: number }).status = 403;
        return { errors: [{ status: "403", title: "Forbidden" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      await addTeamMembersByIds(team.orgId, teamId, parseRelationshipIds(payload["data"]));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .delete(
    "/api/v2/teams/:team_id/relationships/users",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (
        team === undefined ||
        !(await checkOrganizationPermission(team.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-membership"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (user?.isSiteAdmin !== true && (await scimLinked(teamId))) {
        (set as { status: number }).status = 403;
        return { errors: [{ status: "403", title: "Forbidden" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      await removeTeamMembersByIds(teamId, parseRelationshipIds(payload["data"]));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .get(
    "/api/v2/teams/:team_id/relationships/organization-memberships",
    async ({ params, request, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const team = await db.query.teams.findFirst({ where: eq(teams.id, params["team_id"] ?? "") });
      if (
        team === undefined ||
        !(await checkOrgPermission(user?.id, team.orgId, "member", tokenOrgId, tokenTeamId ?? null, "members:read")) ||
        !(await canSeeTeam(team, user, tokenOrgId, tokenTeamId))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { number, size } = pageRequest(request);
      const match = and(eq(teamMemberships.teamId, team.id), eq(organizationMemberships.orgId, team.orgId));
      const [rows, totals] = await Promise.all([
        db
          .select({ membership: organizationMemberships, user: users })
          .from(organizationMemberships)
          .innerJoin(teamMemberships, eq(teamMemberships.userId, organizationMemberships.userId))
          .innerJoin(users, eq(users.id, organizationMemberships.userId))
          .where(match)
          .orderBy(asc(organizationMemberships.id))
          .limit(size)
          .offset((number - 1) * size),
        db
          .select({ total: count() })
          .from(organizationMemberships)
          .innerJoin(teamMemberships, eq(teamMemberships.userId, organizationMemberships.userId))
          .where(match),
      ]);
      return {
        data: await Promise.all(
          rows.map(async (row): Promise<Record<string, unknown>> => orgMembershipResource(row.membership, row.user)),
        ),
        ...pagination(request, number, size, totals[0]?.total ?? 0),
      };
    },
  )
  .post(
    "/api/v2/teams/:team_id/relationships/organization-memberships",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (
        team === undefined ||
        !(await checkOrganizationPermission(team.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-membership"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (user?.isSiteAdmin !== true && (await scimLinked(teamId))) {
        (set as { status: number }).status = 403;
        return { errors: [{ status: "403", title: "Forbidden" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      await addTeamMembersByOrgMembershipIds(team.orgId, teamId, parseRelationshipIds(payload["data"]));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .delete(
    "/api/v2/teams/:team_id/relationships/organization-memberships",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (
        team === undefined ||
        !(await checkOrganizationPermission(team.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-membership"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (user?.isSiteAdmin !== true && (await scimLinked(teamId))) {
        (set as { status: number }).status = 403;
        return { errors: [{ status: "403", title: "Forbidden" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      await removeTeamMembersByOrgMembershipIds(team.orgId, teamId, parseRelationshipIds(payload["data"]));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- Team Auth Tokens ---
  // TFE parity: the singular legacy endpoints manage ONLY the team's single
  // legacy credential; the plural authentication-tokens endpoints manage
  // modern tokens. Neither may clobber the other (regression-tested).
  .post(
    "/api/v2/teams/:team_id/authentication-token",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      if (currentTokenScopes() !== null) {
        (set as { status: number }).status = 403;
        return {
          errors: [
            { status: "403", title: "Forbidden", detail: "Fine-grained tokens cannot mint unscoped team tokens" },
          ],
        };
      }
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (team === undefined || !(await canManageTeamTokens(team, user?.id, tokenOrgId, tokenTeamId ?? null))) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const rawToken = generateAuthenticationToken("team-tok");
      const id = newResourceId("tok");
      const tokenHash = hashAuthenticationToken(rawToken);
      // The org TTL policy governs the legacy team token too (todo 72-74):
      // a zero-TTL policy forbids rotation, otherwise no expiry is imposed
      // (legacy tokens predate the two-year default).
      const legacyPolicy = await resolveTokenExpiryUnderPolicy(team.orgId, "team-legacy", null);
      if (legacyPolicy.kind === "forbidden") {
        (set as { status: number }).status = 403;
        return { errors: [{ status: "403", title: "Forbidden", detail: legacyPolicy.detail }] };
      }
      await db.transaction(async (tx: unknown): Promise<void> => {
        const t = tx as typeof db;
        // Replace only the legacy token; modern plural tokens must survive.
        await t.delete(apiTokens).where(and(eq(apiTokens.teamId, teamId), legacyTeamTokenWhere));
        await t.insert(apiTokens).values({
          id,
          token: tokenHash,
          teamId,
          orgId: team.orgId,
          description: `Team token for ${team.name}`,
          scopes: null,
          legacy: true,
          createdAt: Date.now(),
        });
      });
      await auditLog("create", "team-authentication-token", id, user?.id ?? null, team.orgId, { teamId, legacy: true });
      (set as { status: number }).status = 201;
      return {
        data: {
          id,
          type: "authentication-tokens",
          attributes: { token: rawToken, "created-at": new Date().toISOString() },
        },
      };
    },
  )
  .get(
    "/api/v2/teams/:team_id/authentication-token",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (team === undefined || !(await canManageTeamTokens(team, user?.id, tokenOrgId, tokenTeamId ?? null))) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const tok = await db.query.apiTokens.findFirst({
        where: and(eq(apiTokens.teamId, teamId), legacyTeamTokenWhere),
      });
      if (tok === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return {
        data: {
          id: tok.id,
          type: "authentication-tokens",
          attributes: { "created-at": new Date(tok.createdAt).toISOString() },
        },
      };
    },
  )
  .delete(
    "/api/v2/teams/:team_id/authentication-token",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (team === undefined || !(await canManageTeamTokens(team, user?.id, tokenOrgId, tokenTeamId ?? null))) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const deleted = await db
        .delete(apiTokens)
        .where(and(eq(apiTokens.teamId, teamId), legacyTeamTokenWhere))
        .returning({ id: apiTokens.id });
      for (const deletedToken of deleted) {
        await auditLog("delete", "team-authentication-token", deletedToken.id, user?.id ?? null, team.orgId, {
          teamId,
          legacy: true,
        });
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .post(
    "/api/v2/teams/:team_id/authentication-tokens",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      if (currentTokenScopes() !== null) {
        (set as { status: number }).status = 403;
        return {
          errors: [
            { status: "403", title: "Forbidden", detail: "Fine-grained tokens cannot mint unscoped team tokens" },
          ],
        };
      }
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (team === undefined || !(await canManageTeamTokens(team, user?.id, tokenOrgId, tokenTeamId ?? null))) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const secret = generateAuthenticationToken("team");
      const tokenId = newResourceId("tok");
      const tokenRequest = parseTeamTokenRequest(parseTeamPatchAttributes(body));
      if ("error" in tokenRequest) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: tokenRequest.error }] };
      }
      const { description, expiry: requestedExpiry } = tokenRequest.value;
      const policyResolution = await resolveTokenExpiryUnderPolicy(team.orgId, "team", requestedExpiry);
      const policyError = teamTokenPolicyError(policyResolution);
      if (policyError !== null) {
        (set as { status: number }).status = policyError.status;
        return {
          errors: [
            {
              status: String(policyError.status),
              title: policyError.status === 403 ? "Forbidden" : "Unprocessable Entity",
              detail: policyError.detail,
            },
          ],
        };
      }
      const expiresAt = policyResolution.kind === "ok" ? policyResolution.expiresAt : null;
      // TFE parity: descriptions must be unique among a team's modern tokens.
      const duplicate = await db.query.apiTokens.findFirst({
        where: and(eq(apiTokens.teamId, teamId), modernTeamTokenWhere, eq(apiTokens.description, description)),
        columns: { id: true },
      });
      if (duplicate !== undefined) {
        (set as { status: number }).status = 409;
        return {
          errors: [{ status: "409", title: "Conflict", detail: "A team token with this description already exists" }],
        };
      }
      const tokenHash = hashAuthenticationToken(secret);
      await db.insert(apiTokens).values({
        id: tokenId,
        token: tokenHash,
        orgId: team.orgId,
        teamId: team.id,
        description,
        createdAt: Date.now(),
        expiresAt,
        legacy: false,
      });
      await auditLog("create", "team-authentication-token", tokenId, user?.id ?? null, team.orgId, {
        teamId,
        description,
      });
      (set as { status: number }).status = 201;
      return teamTokenResponse(tokenId, secret, description, expiresAt);
    },
  )
  .get(
    "/api/v2/teams/:team_id/authentication-tokens",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (team === undefined || !(await canManageTeamTokens(team, user?.id, tokenOrgId, tokenTeamId ?? null))) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      // Modern tokens only: the legacy credential is exposed via the singular
      // endpoint. Deterministic newest-first order (TFE parity).
      const tokenList = await db.query.apiTokens.findMany({
        where: and(eq(apiTokens.teamId, teamId), modernTeamTokenWhere),
        orderBy: [desc(apiTokens.createdAt), desc(apiTokens.id)],
      });
      return {
        data: tokenList.map(
          (t): Record<string, unknown> => ({
            id: t.id,
            type: "authentication-tokens",
            attributes: {
              description: t.description,
              "created-at": new Date(t.createdAt).toISOString(),
              "last-used-at": t.lastUsedAt !== null ? new Date(t.lastUsedAt).toISOString() : null,
              "expired-at": t.expiresAt !== null ? new Date(t.expiresAt).toISOString() : null,
            },
          }),
        ),
      };
    },
  )
  .delete(
    "/api/v2/teams/:team_id/authentication-tokens/:token_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const teamId = params["team_id"] ?? "";
      const tokenId = params["token_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId) });
      if (team === undefined || !(await canManageTeamTokens(team, user?.id, tokenOrgId, tokenTeamId ?? null))) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      // Removing a modern token must never disturb the legacy credential.
      const deleted = await db
        .delete(apiTokens)
        .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.teamId, teamId), modernTeamTokenWhere))
        .returning({ id: apiTokens.id });
      if (deleted.length > 0)
        await auditLog("delete", "team-authentication-token", tokenId, user?.id ?? null, team.orgId, { teamId });
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- Team Workspaces ---
  .get(
    "/api/v2/team-workspaces",
    async ({ request, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const search = new URL(request.url).searchParams;
      const workspaceId = search.get("filter[workspace][id]");
      const teamId = search.get("filter[team][id]");
      const { number, size } = pageRequest(request);
      if (!workspaceId) return { data: [], ...pagination(request, number, size, 0) };
      const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
      if (
        ws === undefined ||
        !(await checkWorkspacePermission(ws, user?.id, tokenOrgId, tokenTeamId ?? null, "admin"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const where = and(
        eq(teamWorkspaces.workspaceId, workspaceId),
        teamId === null ? undefined : eq(teamWorkspaces.teamId, teamId),
        inArray(teamWorkspaces.teamId, db.select({ id: teams.id }).from(teams).where(eq(teams.orgId, ws.orgId))),
      );
      const [list, counts] = await Promise.all([
        db.query.teamWorkspaces.findMany({
          where,
          orderBy: [asc(teamWorkspaces.id)],
          limit: size,
          offset: (number - 1) * size,
        }),
        db.select({ total: count() }).from(teamWorkspaces).where(where),
      ]);
      return {
        data: list.map(teamWorkspaceResource),
        ...pagination(request, number, size, counts[0]?.total ?? 0),
      };
    },
  )
  .post(
    "/api/v2/team-workspaces",
    async ({ body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const { teamId, workspaceId, attrs } = parseTeamWorkspaceRequest(body);
      const grant = parseTeamWorkspaceGrant(attrs);
      if ("error" in grant) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: grant.error }] };
      }
      const { access, permissions } = grant.value;
      if (teamId === "" || workspaceId === "") {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity" }] };
      }
      const [ws, targetTeam] = await Promise.all([
        db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) }),
        db.query.teams.findFirst({ where: eq(teams.id, teamId) }),
      ]);
      if (
        ws === undefined ||
        targetTeam?.orgId !== ws.orgId ||
        !(await checkWorkspacePermission(ws, user?.id, tokenOrgId, tokenTeamId ?? null, "admin"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const grantError = await requirePolicyOverrideGrant(
        permissions?.["policy-overrides"] === true,
        ws.orgId,
        user?.id,
        tokenOrgId,
        tokenTeamId ?? null,
      );
      if (grantError !== null) {
        (set as { status: number }).status = grantError.status;
        return { errors: [{ status: "403", title: "Forbidden", detail: grantError.detail }] };
      }
      const id = newResourceId("tw");
      const relationship = { id, teamId, workspaceId, access, permissions };
      const created = await db
        .insert(teamWorkspaces)
        .values(relationship)
        .onConflictDoNothing()
        .returning({ id: teamWorkspaces.id });
      if (created.length === 0) {
        (set as { status: number }).status = 422;
        return {
          errors: [{ status: "422", title: "Unprocessable Entity", detail: "Team already has workspace access" }],
        };
      }
      (set as { status: number }).status = 201;
      return { data: teamWorkspaceResource(relationship) };
    },
  )
  .get(
    "/api/v2/team-workspaces/:id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const id = params["id"] ?? "";
      const tw = await db.query.teamWorkspaces.findFirst({ where: eq(teamWorkspaces.id, id) });
      if (tw === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.id, tw.workspaceId) });
      if (
        ws === undefined ||
        !(await checkWorkspacePermission(ws, user?.id, tokenOrgId, tokenTeamId ?? null, "admin"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: teamWorkspaceResource(tw) };
    },
  )
  .patch(
    "/api/v2/team-workspaces/:id",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const id = params["id"] ?? "";
      const tw = await db.query.teamWorkspaces.findFirst({ where: eq(teamWorkspaces.id, id) });
      if (tw === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.id, tw.workspaceId) });
      if (
        ws === undefined ||
        !(await checkWorkspacePermission(ws, user?.id, tokenOrgId, tokenTeamId ?? null, "admin"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const attributes = parseTeamPatchAttributes(body);
      const grant = parseTeamWorkspaceGrant(attributes, tw);
      if ("error" in grant) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: grant.error }] };
      }
      const grantError = await requirePolicyOverrideGrant(
        grant.value.permissions?.["policy-overrides"] === true,
        ws.orgId,
        user?.id,
        tokenOrgId,
        tokenTeamId ?? null,
      );
      if (grantError !== null) {
        (set as { status: number }).status = grantError.status;
        return { errors: [{ status: "403", title: "Forbidden", detail: grantError.detail }] };
      }
      const { access, permissions } = grant.value;
      const [updated] = await db
        .update(teamWorkspaces)
        .set({ access, permissions })
        .where(eq(teamWorkspaces.id, id))
        .returning();
      if (updated === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: teamWorkspaceResource(updated) };
    },
  )
  .delete(
    "/api/v2/team-workspaces/:id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const id = params["id"] ?? "";
      const tw = await db.query.teamWorkspaces.findFirst({ where: eq(teamWorkspaces.id, id) });
      if (tw === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.id, tw.workspaceId) });
      if (
        ws === undefined ||
        !(await checkWorkspacePermission(ws, user?.id, tokenOrgId, tokenTeamId ?? null, "admin"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.delete(teamWorkspaces).where(eq(teamWorkspaces.id, id));
      (set as { status: number }).status = 204;
      return {};
    },
  );
