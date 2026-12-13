import { newResourceId } from "../lib/resource-id";
import { Elysia } from "elysia";
import { tokenHashCandidates } from "../lib/token-service";
import { db } from "../db";
import {
  apiTokens,
  identityLinks,
  organizationInvitations,
  refreshSessions,
  scimGroups,
  scimGroupMemberships,
  scimTokens,
  scimUserIdentities,
  scimSettings,
  teamMemberships,
  teamScimGroupMappings,
  teams,
  users,
} from "../db/schema";
import { and, asc, count, eq, gte, inArray, isNull, notInArray, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { isUniqueConstraintError } from "../lib/validation";
import { hashPassword } from "../lib/password-hashing";
import { lockScimSiteRoleReconciliation, reconcileScimSiteAdmins, reconcileTeam } from "./scim-admin";

type SetObj = Readonly<{ status?: number | string; headers: Record<string, string | number> }>;

type RequestCtx = Readonly<{
  params: Readonly<Record<string, string>>;
  query?: Readonly<Record<string, string>>;
  body?: unknown;
  request: Readonly<{ headers: { get(name: string): string | null }; url: string }>;
  set: SetObj;
}>;

async function validateScimToken(
  request: { headers: { get(name: string): string | null } },
  set: SetObj,
): Promise<boolean> {
  const auth = request.headers.get("authorization");
  const match = auth === null ? null : /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (match === null) {
    (set as { status: number }).status = 401;
    return false;
  }
  const rawToken = match[1] ?? "";
  const [hash, legacyHash] = tokenHashCandidates(rawToken);
  const now = Date.now();
  const tokenRows = await db.query.scimTokens.findMany({
    where: inArray(scimTokens.tokenHash, [hash, legacyHash]),
    limit: 2,
  });
  const token = tokenRows.find((candidate) => candidate.tokenHash === hash) ?? tokenRows[0];
  if (!token || token.expiresAt < now) {
    (set as { status: number }).status = 401;
    return false;
  }
  if (token.tokenHash === legacyHash) {
    await db.update(scimTokens).set({ tokenHash: hash }).where(eq(scimTokens.id, token.id));
  }
  const settings = await db.query.scimSettings.findFirst({ where: eq(scimSettings.id, "scim") });
  if (!settings?.enabled || settings.paused === true) {
    (set as { status: number }).status = 401;
    return false;
  }
  await db.update(scimTokens).set({ lastUsedAt: now }).where(eq(scimTokens.id, token.id));
  return true;
}

function scimError(set: SetObj, status: number, detail: string): Record<string, unknown> {
  (set as { status: number }).status = status;
  set.headers["Content-Type"] = "application/scim+json";
  return {
    schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
    status: String(status),
    detail,
  };
}

type ScimPayload = Record<string, unknown>;

const SCIM_DEFAULT_COUNT = 100;
const SCIM_MAX_COUNT = 200;

type ScimFilter = Readonly<{ attribute: string; value: string | boolean }>;
type ScimListQuery = Readonly<{ filter?: ScimFilter; startIndex: number; count: number }>;

function parseScimFilter(raw: string | null): ScimFilter | { error: string } | undefined {
  if (raw === null) return undefined;
  if (raw.trim() === "") return { error: "filter must not be empty" };
  const match = /^\s*([A-Za-z][A-Za-z0-9_.-]*)\s+eq\s+(?:"((?:\\.|[^"\\])*)"|(true|false))\s*$/i.exec(raw);
  if (match === null) return { error: "filter must use an equality expression with a quoted string or boolean" };
  const attribute = match[1] ?? "";
  const stringValue = match[2];
  if (stringValue !== undefined) {
    try {
      const decoded: unknown = JSON.parse(`"${stringValue}"`);
      return typeof decoded === "string" ? { attribute, value: decoded } : { error: "filter string value is invalid" };
    } catch {
      return { error: "filter string value is invalid" };
    }
  }
  return { attribute, value: (match[3] ?? "").toLowerCase() === "true" };
}

function parseScimInteger(
  raw: string | null,
  name: string,
  defaultValue: number,
  minimum: number,
): number | { error: string } {
  if (raw === null) return defaultValue;
  if (!/^\d+$/.test(raw)) return { error: `${name} must be an integer` };
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= minimum ? value : { error: `${name} is out of range` };
}

function parseScimListQuery(request: RequestCtx["request"]): ScimListQuery | { error: string } {
  const params = new URL(request.url).searchParams;
  const startIndex = parseScimInteger(params.get("startIndex"), "startIndex", 1, 1);
  if (typeof startIndex !== "number") return startIndex;
  const requestedCount = parseScimInteger(params.get("count"), "count", SCIM_DEFAULT_COUNT, 0);
  if (typeof requestedCount !== "number") return requestedCount;
  const parsedFilter = parseScimFilter(params.get("filter"));
  if (parsedFilter !== undefined && "error" in parsedFilter) return parsedFilter;
  return {
    startIndex,
    count: Math.min(requestedCount, SCIM_MAX_COUNT),
    ...(parsedFilter === undefined ? {} : { filter: parsedFilter }),
  };
}

function scimCaseInsensitiveEquals(column: AnyColumn, value: string): SQL {
  return sql`lower(${column}) = lower(${value})`;
}

function scimUserWhere(filter: ScimFilter | undefined): SQL | { error: string } | undefined {
  if (filter === undefined) return undefined;
  switch (filter.attribute.toLowerCase()) {
    case "id":
      return typeof filter.value === "string"
        ? eq(scimUserIdentities.id, filter.value)
        : { error: "id filter value must be a string" };
    case "username":
      return typeof filter.value === "string"
        ? sql`lower(coalesce(${users.username}, ${scimUserIdentities.username})) = lower(${filter.value})`
        : { error: "userName filter value must be a string" };
    case "externalid":
      return typeof filter.value === "string"
        ? scimCaseInsensitiveEquals(scimUserIdentities.externalId, filter.value)
        : { error: "externalId filter value must be a string" };
    case "emails.value":
      return typeof filter.value === "string"
        ? sql`lower(nullif(${users.email}, '')) = lower(${filter.value})`
        : { error: "emails.value filter value must be a string" };
    case "active":
      if (typeof filter.value !== "boolean") return { error: "active filter value must be a boolean" };
      return filter.value
        ? or(isNull(users.id), isNull(users.isSuspended), eq(users.isSuspended, false))
        : eq(users.isSuspended, true);
    default:
      return { error: `Unsupported User filter attribute: ${filter.attribute}` };
  }
}

function scimGroupWhere(filter: ScimFilter | undefined): SQL | { error: string } | undefined {
  if (filter === undefined) return undefined;
  switch (filter.attribute.toLowerCase()) {
    case "id":
      return typeof filter.value === "string"
        ? eq(scimGroups.id, filter.value)
        : { error: "id filter value must be a string" };
    case "displayname":
      return typeof filter.value === "string"
        ? scimCaseInsensitiveEquals(scimGroups.name, filter.value)
        : { error: "displayName filter value must be a string" };
    case "externalid":
      return typeof filter.value === "string"
        ? scimCaseInsensitiveEquals(scimGroups.externalId, filter.value)
        : { error: "externalId filter value must be a string" };
    default:
      return { error: `Unsupported Group filter attribute: ${filter.attribute}` };
  }
}

function parseScimActive(payload: ScimPayload): boolean | undefined | null {
  const value = payload["active"];
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return null;
}

type ScimPatchFailure = { status: number; detail: string };

function scimPatchOp(operation: ScimPayload): { op: string; rawPath: string; path: string } {
  const op = typeof operation["op"] === "string" ? operation["op"].toLowerCase() : "";
  const rawPath = typeof operation["path"] === "string" ? operation["path"] : "";
  return { op, rawPath, path: rawPath.toLowerCase() };
}

function applyUserPatchOperation(updates: ScimPayload, rawOperation: unknown): ScimPatchFailure | null {
  if (rawOperation === null || typeof rawOperation !== "object")
    return { status: 400, detail: "Invalid PATCH operation" };
  const operation = rawOperation as ScimPayload;
  const { op, path } = scimPatchOp(operation);
  if (!["add", "replace", "remove"].includes(op)) return { status: 400, detail: "Unsupported PATCH operation" };
  if (op === "remove") {
    if (path !== "externalid") return { status: 400, detail: "Only externalId can be removed" };
    updates["externalId"] = null;
    return null;
  }
  if (path === "") {
    if (operation["value"] === null || typeof operation["value"] !== "object")
      return { status: 400, detail: "PATCH value must be an object" };
    Object.assign(updates, operation["value"] as ScimPayload);
  } else if (["active", "username", "externalid", "emails"].includes(path)) {
    updates[path === "username" ? "userName" : path === "externalid" ? "externalId" : path] = operation["value"];
  } else return { status: 400, detail: "Unsupported PATCH path" };
  return null;
}

function parseUserPatchOperations(payload: ScimPayload): { updates: ScimPayload } | { failure: ScimPatchFailure } {
  const operations = Array.isArray(payload["Operations"]) ? payload["Operations"] : [];
  if (operations.length > 100) return { failure: { status: 400, detail: "Too many operations" } };
  const updates: ScimPayload = {};
  for (const rawOperation of operations) {
    const failure = applyUserPatchOperation(updates, rawOperation);
    if (failure !== null) return { failure };
  }
  return { updates };
}

function resolveUserPatchFields(
  updates: ScimPayload,
  currentUser: typeof users.$inferSelect,
): { userName: string; email: string | null } | { failure: ScimPatchFailure } {
  const userName =
    typeof updates["userName"] === "string" && updates["userName"].trim() !== ""
      ? updates["userName"].trim()
      : currentUser.username;
  const email = updates["emails"] === undefined ? currentUser.email : scimEmail({ emails: updates["emails"] });
  if (updates["emails"] !== undefined && email === null)
    return { failure: { status: 400, detail: "emails cannot be cleared" } };
  return { userName, email };
}

async function persistUserPatch(
  identity: typeof scimUserIdentities.$inferSelect,
  currentUser: typeof users.$inferSelect,
  userName: string,
  email: string | null,
  active: boolean | undefined,
  externalId: unknown,
  updatedAt: number,
): Promise<{ ok: true } | { failure: ScimPatchFailure }> {
  try {
    await db.transaction(async (tx): Promise<void> => {
      await lockScimSiteRoleReconciliation(tx);
      await tx
        .update(users)
        .set({
          username: userName,
          email,
          ...(email !== currentUser.email ? { emailVerifiedAt: null } : {}),
          ...(active !== undefined ? { isSuspended: !active } : {}),
        })
        .where(eq(users.id, currentUser.id));
      if (active === false) {
        await tx.delete(apiTokens).where(eq(apiTokens.userId, currentUser.id));
        await tx
          .update(refreshSessions)
          .set({ revokedAt: Date.now() })
          .where(and(eq(refreshSessions.userId, currentUser.id), isNull(refreshSessions.revokedAt)));
      }
      await tx
        .update(scimUserIdentities)
        .set({
          username: userName,
          ...(externalId !== undefined ? { externalId: typeof externalId === "string" ? externalId : null } : {}),
          updatedAt,
        })
        .where(eq(scimUserIdentities.id, identity.id));
      await tx
        .update(identityLinks)
        .set({ emailAtLinkTime: email })
        .where(
          and(
            eq(identityLinks.userId, currentUser.id),
            eq(identityLinks.provider, "scim"),
            eq(identityLinks.externalId, identity.id),
          ),
        );
      await reconcileScimSiteAdmins(tx);
    });
  } catch (error: unknown) {
    if (!isUniqueConstraintError(error)) throw error;
    return { failure: { status: 409, detail: "userName or email is already in use" } };
  }
  return { ok: true };
}

type GroupPatchState = {
  name: string;
  externalId: string | null | undefined;
  memberIds: Set<string>;
  membersChanged: boolean;
};

function applyGroupWholeValue(state: GroupPatchState, value: ScimPayload): ScimPatchFailure | null {
  if (typeof value["displayName"] === "string" && value["displayName"].trim() !== "")
    state.name = value["displayName"].trim();
  if (value["externalId"] !== undefined)
    state.externalId = typeof value["externalId"] === "string" ? value["externalId"] : null;
  if (value["members"] === undefined) return null;
  const ids = scimMemberIds(value["members"]);
  if (ids === null) return { status: 400, detail: "members must be an array of SCIM user identifiers" };
  state.memberIds = ids;
  state.membersChanged = true;
  return null;
}

function applyGroupMembersPath(state: GroupPatchState, op: string, value: unknown): ScimPatchFailure | null {
  const ids = scimMemberIds(value);
  if (ids === null) return { status: 400, detail: "members must be an array of SCIM user identifiers" };
  if (op === "replace") state.memberIds = ids;
  else {
    for (const id of ids) {
      if (op === "remove") state.memberIds.delete(id);
      else state.memberIds.add(id);
    }
  }
  state.membersChanged = true;
  return null;
}

function applyGroupMemberFilter(state: GroupPatchState, rawPath: string): ScimPatchFailure | null {
  const match = /value\s+eq\s+['"]([^'"]+)['"]/i.exec(rawPath);
  if (match?.[1] === undefined) return { status: 400, detail: "Invalid member filter" };
  state.memberIds.delete(match[1]);
  state.membersChanged = true;
  return null;
}

function applyGroupDisplayName(state: GroupPatchState, op: string, value: unknown): ScimPatchFailure | null {
  if (op === "remove" || typeof value !== "string" || value.trim() === "")
    return { status: 400, detail: "displayName is required" };
  state.name = value.trim();
  return null;
}

function applyGroupPatchOperation(state: GroupPatchState, rawOperation: unknown): ScimPatchFailure | null {
  if (rawOperation === null || typeof rawOperation !== "object")
    return { status: 400, detail: "Invalid PATCH operation" };
  const operation = rawOperation as ScimPayload;
  const { op, rawPath, path } = scimPatchOp(operation);
  if (!["add", "replace", "remove"].includes(op)) return { status: 400, detail: "Unsupported PATCH operation" };
  if (path === "" && operation["value"] !== null && typeof operation["value"] === "object") {
    return applyGroupWholeValue(state, operation["value"] as ScimPayload);
  }
  if (path === "displayname") {
    return applyGroupDisplayName(state, op, operation["value"]);
  } else if (path === "externalid") {
    state.externalId = op === "remove" ? null : typeof operation["value"] === "string" ? operation["value"] : null;
  } else if (path === "members") {
    return applyGroupMembersPath(state, op, operation["value"]);
  } else if (op === "remove" && path.startsWith("members[")) {
    return applyGroupMemberFilter(state, rawPath);
  } else return { status: 400, detail: "Unsupported PATCH path" };
  return null;
}

function applyGroupPatchOperations(state: GroupPatchState, payload: ScimPayload): ScimPatchFailure | null {
  const operations = Array.isArray(payload["Operations"]) ? payload["Operations"] : [];
  if (operations.length > 100) return { status: 400, detail: "Too many operations" };
  for (const rawOperation of operations) {
    const failure = applyGroupPatchOperation(state, rawOperation);
    if (failure !== null) return failure;
  }
  return null;
}

async function updateScimGroup({ params, body, request, set }: RequestCtx, method: "PATCH" | "PUT"): Promise<unknown> {
  if (!(await validateScimToken(request, set))) return scimError(set, 401, "Unauthorized");
  set.headers["Content-Type"] = "application/scim+json";
  const payload = body !== null && typeof body === "object" ? (body as ScimPayload) : {};
  const result = await db.transaction(async (tx): Promise<typeof scimGroups.$inferSelect | ScimPatchFailure> => {
    // Snapshot membership under the same lock as the write. Otherwise concurrent
    // patches can both read the old group and overwrite each other's changes.
    await lockScimSiteRoleReconciliation(tx);
    const group = await tx.query.scimGroups.findFirst({ where: eq(scimGroups.id, params["id"] ?? "") });
    if (group === undefined) return { status: 404, detail: "Group not found" };
    const previous = new Set(
      (
        await tx.query.scimGroupMemberships.findMany({
          where: eq(scimGroupMemberships.groupId, group.id),
          columns: { scimUserId: true },
        })
      ).map((row) => row.scimUserId),
    );
    const state: GroupPatchState = {
      name: group.name,
      externalId: undefined,
      memberIds: new Set(previous),
      membersChanged: false,
    };
    const failure = method === "PUT" ? applyGroupWholeValue(state, payload) : applyGroupPatchOperations(state, payload);
    if (failure !== null) return failure;
    if (state.membersChanged) {
      if (!(await replaceScimGroupMembers(group.id, state.memberIds, previous, tx)))
        return { status: 404, detail: "Referenced SCIM user not found" };
      await reconcileMappedTeams(group.id, tx);
    }
    await reconcileScimSiteAdmins(tx);
    const [updated] = await tx
      .update(scimGroups)
      .set({
        name: state.name,
        ...(state.externalId === undefined ? {} : { externalId: state.externalId }),
        updatedAt: Date.now(),
      })
      .where(eq(scimGroups.id, group.id))
      .returning();
    return updated ?? { status: 500, detail: "Group was not updated" };
  });
  return "status" in result ? scimError(set, result.status, result.detail) : scimGroupResource(result);
}

function scimUserResource(
  identity: typeof scimUserIdentities.$inferSelect,
  user: typeof users.$inferSelect | undefined,
): Record<string, unknown> {
  const created = new Date(identity.createdAt ?? identity.updatedAt).toISOString();
  const lastModified = new Date(identity.updatedAt).toISOString();
  return {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
    id: identity.id,
    externalId: identity.externalId ?? null,
    userName: user?.username ?? identity.username,
    name: { formatted: user?.username ?? identity.username },
    emails: user?.email ? [{ value: user.email, primary: true }] : [],
    active: user?.isSuspended !== true,
    meta: { resourceType: "User", created, lastModified },
  };
}

type ScimMember = { value: string; display: string };

async function scimGroupResource(group: typeof scimGroups.$inferSelect): Promise<Record<string, unknown>> {
  return buildScimGroupResource(group, await membersByGroup([group.id]));
}

async function membersByGroup(groupIds: readonly string[]): Promise<Map<string, ScimMember[]>> {
  const byGroup = new Map<string, ScimMember[]>();
  if (groupIds.length === 0) return byGroup;
  // Resolve display names in SQL. Only the bounded page of group IDs is bound,
  // even when the directory contains more identities than the DB parameter limit.
  const rows = await db
    .select({
      groupId: scimGroupMemberships.groupId,
      value: scimGroupMemberships.scimUserId,
      display: sql<string>`coalesce(${users.username}, ${scimUserIdentities.username}, ${scimGroupMemberships.scimUserId})`,
    })
    .from(scimGroupMemberships)
    .leftJoin(scimUserIdentities, eq(scimGroupMemberships.scimUserId, scimUserIdentities.id))
    .leftJoin(users, eq(scimUserIdentities.userId, users.id))
    .where(inArray(scimGroupMemberships.groupId, [...groupIds]))
    .orderBy(asc(scimGroupMemberships.id));
  for (const { groupId, value, display } of rows) {
    const members = byGroup.get(groupId) ?? [];
    members.push({ value, display });
    byGroup.set(groupId, members);
  }
  return byGroup;
}

function buildScimGroupResource(
  group: typeof scimGroups.$inferSelect,
  members: ReadonlyMap<string, ScimMember[]>,
): Record<string, unknown> {
  return {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
    id: group.id,
    externalId: group.externalId ?? null,
    displayName: group.name,
    members: members.get(group.id) ?? [],
    meta: {
      resourceType: "Group",
      created: new Date(group.createdAt).toISOString(),
      lastModified: new Date(group.updatedAt).toISOString(),
    },
  };
}

function scimEmail(payload: ScimPayload): string | null {
  const emails: readonly unknown[] = Array.isArray(payload["emails"]) ? (payload["emails"] as readonly unknown[]) : [];
  const primary = emails.find(
    (email): boolean =>
      email !== null && typeof email === "object" && (email as Record<string, unknown>)["primary"] === true,
  );
  const first = primary ?? emails[0];
  const value = first !== null && typeof first === "object" ? (first as Record<string, unknown>)["value"] : undefined;
  // Lowercase to the canonical form used by every other identity path (SSO,
  // invitations, membership add). Without this, a mixed-case SCIM email
  // bypasses the exact-match lookups and provisions duplicate users.
  if (typeof value !== "string" || value.trim() === "") return null;
  return value.trim().toLowerCase();
}

function scimMemberIds(value: unknown): Set<string> | null {
  if (!Array.isArray(value)) return null;
  const ids = new Set<string>();
  for (const item of value) {
    const id = item !== null && typeof item === "object" ? (item as ScimPayload)["value"] : null;
    if (typeof id !== "string" || id === "") return null;
    ids.add(id);
  }
  return ids;
}

// Each membership insert binds three values. Keep even large syncs below
// SQLite and PostgreSQL statement parameter limits.
const SCIM_MEMBER_BATCH = 1000;

async function adoptLegacyMemberships(tx: typeof db, groupId: string): Promise<void> {
  const mappings = await tx.query.teamScimGroupMappings.findMany({
    where: eq(teamScimGroupMappings.scimGroupId, groupId),
  });
  // Adopt pre-provenance links before removing anyone from the group. Older
  // manual grants and grants from other sources must survive directory sync.
  const previousUsers = tx
    .select({ id: scimUserIdentities.userId })
    .from(scimGroupMemberships)
    .innerJoin(scimUserIdentities, eq(scimUserIdentities.id, scimGroupMemberships.scimUserId))
    .where(eq(scimGroupMemberships.groupId, groupId));
  for (const mapping of mappings) {
    await tx
      .update(teamMemberships)
      .set({ ssoSource: "scim" })
      .where(
        and(
          eq(teamMemberships.teamId, mapping.teamId),
          inArray(teamMemberships.userId, previousUsers),
          isNull(teamMemberships.ssoSource),
          gte(teamMemberships.createdAt, mapping.updatedAt),
        ),
      );
  }
}

async function replaceScimGroupMembers(
  groupId: string,
  ids: ReadonlySet<string>,
  previous: ReadonlySet<string> = new Set(),
  transaction?: unknown,
): Promise<boolean> {
  const replace = async (transactionContext: unknown): Promise<boolean> => {
    const tx = transactionContext as typeof db;
    const added = [...ids].filter((id) => !previous.has(id));
    // Validate every batch before writing. A missing identity returns a 404
    // to the caller, which does not roll back an otherwise valid transaction.
    for (let i = 0; i < added.length; i += SCIM_MEMBER_BATCH) {
      const batch = added.slice(i, i + SCIM_MEMBER_BATCH);
      const [found] = await tx
        .select({ total: count() })
        .from(scimUserIdentities)
        .where(inArray(scimUserIdentities.id, batch));
      if (found?.total !== batch.length) return false;
    }
    if (previous.size > 0) await adoptLegacyMemberships(tx, groupId);
    const removed = [...previous].filter((id) => !ids.has(id));
    const group = eq(scimGroupMemberships.groupId, groupId);
    // A bulk removal may retain only a few members. The complement is safe
    // to bind only if it fits in one statement, unlike a list of removals.
    if (ids.size < removed.length && ids.size <= SCIM_MEMBER_BATCH) {
      const keep = ids.size > 0 ? notInArray(scimGroupMemberships.scimUserId, [...ids]) : undefined;
      await tx.delete(scimGroupMemberships).where(and(group, keep));
    } else {
      for (let i = 0; i < removed.length; i += SCIM_MEMBER_BATCH) {
        await tx
          .delete(scimGroupMemberships)
          .where(and(group, inArray(scimGroupMemberships.scimUserId, removed.slice(i, i + SCIM_MEMBER_BATCH))));
      }
    }
    for (let i = 0; i < added.length; i += SCIM_MEMBER_BATCH) {
      await tx.insert(scimGroupMemberships).values(
        added.slice(i, i + SCIM_MEMBER_BATCH).map((scimUserId): typeof scimGroupMemberships.$inferInsert => ({
          id: newResourceId("scimmember"),
          groupId,
          scimUserId,
        })),
      );
    }
    return true;
  };
  return transaction === undefined ? db.transaction(replace) : replace(transaction);
}

async function reconcileMappedTeams(groupId: string, transaction?: unknown): Promise<void> {
  const reconcile = async (transactionContext: unknown): Promise<void> => {
    const tx = transactionContext as typeof db;
    const mappings = await tx.query.teamScimGroupMappings.findMany({
      where: eq(teamScimGroupMappings.scimGroupId, groupId),
    });
    if (mappings.length === 0) return;
    const mappedTeams = await tx.query.teams.findMany({
      where: inArray(
        teams.id,
        mappings.map((mapping): string => mapping.teamId),
      ),
      columns: { id: true, orgId: true },
    });
    const teamsById = new Map(mappedTeams.map((team): [string, { id: string; orgId: string }] => [team.id, team]));
    for (const mapping of mappings) {
      if (mapping.syncPaused === true) continue;
      const team = teamsById.get(mapping.teamId);
      if (team !== undefined) await reconcileTeam(team, groupId, tx);
    }
  };
  if (transaction !== undefined) return reconcile(transaction);
  await db.transaction(reconcile);
}

async function removeMappedTeamRows(groupIds: readonly string[]): Promise<void> {
  if (groupIds.length === 0) return;
  const mappings = await db.query.teamScimGroupMappings.findMany({
    where: inArray(teamScimGroupMappings.scimGroupId, [...groupIds]),
    columns: { teamId: true },
  });
  if (mappings.length === 0) return;
  await db.delete(teamMemberships).where(
    and(
      eq(teamMemberships.ssoSource, "scim"),
      inArray(
        teamMemberships.teamId,
        mappings.map((mapping): string => mapping.teamId),
      ),
    ),
  );
}

export const scimRoutes = new Elysia({ name: "scim" })
  // Service Discovery
  .get("/scim/v2/ServiceProviderConfig", ({ set }: RequestCtx): Record<string, unknown> => {
    set.headers["Content-Type"] = "application/scim+json";
    return {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
      documentationUri: "https://developer.hashicorp.com/terraform/enterprise/api-docs/scim",
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 200 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        { name: "OAuth Bearer Token", description: "Authentication via SCIM Bearer Token", type: "oauthbearertoken" },
      ],
    };
  })
  .get("/scim/v2/Schemas", ({ set }: RequestCtx): Record<string, unknown> => {
    set.headers["Content-Type"] = "application/scim+json";
    return {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
      totalResults: 2,
      startIndex: 1,
      itemsPerPage: 2,
      Resources: [
        { id: "urn:ietf:params:scim:schemas:core:2.0:User", name: "User", description: "User Account" },
        { id: "urn:ietf:params:scim:schemas:core:2.0:Group", name: "Group", description: "Group" },
      ],
    };
  })
  .get("/scim/v2/ResourceTypes", ({ set }: RequestCtx): Record<string, unknown> => {
    set.headers["Content-Type"] = "application/scim+json";
    return {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
      totalResults: 2,
      startIndex: 1,
      itemsPerPage: 2,
      Resources: [
        { id: "User", name: "User", endpoint: "/Users", schema: "urn:ietf:params:scim:schemas:core:2.0:User" },
        { id: "Group", name: "Group", endpoint: "/Groups", schema: "urn:ietf:params:scim:schemas:core:2.0:Group" },
      ],
    };
  })

  // Users
  .get("/scim/v2/Users", async ({ request, set }: RequestCtx): Promise<unknown> => {
    if (!(await validateScimToken(request, set))) return scimError(set, 401, "Unauthorized");
    set.headers["Content-Type"] = "application/scim+json";
    const parsed = parseScimListQuery(request);
    if ("error" in parsed) return scimError(set, 400, parsed.error);
    const filterWhere = scimUserWhere(parsed.filter);
    if (filterWhere !== undefined && "error" in filterWhere) return scimError(set, 400, filterWhere.error);
    const where = filterWhere;
    const userRowsQuery = db
      .select({ identity: scimUserIdentities, user: users })
      .from(scimUserIdentities)
      .leftJoin(users, eq(users.id, scimUserIdentities.userId));
    const userCountQuery = db
      .select({ total: count() })
      .from(scimUserIdentities)
      .leftJoin(users, eq(users.id, scimUserIdentities.userId));
    const [rows, countRows] = await Promise.all([
      (where === undefined ? userRowsQuery : userRowsQuery.where(where))
        .orderBy(asc(scimUserIdentities.id))
        .limit(parsed.count)
        .offset(parsed.startIndex - 1),
      where === undefined ? userCountQuery : userCountQuery.where(where),
    ]);
    const resources = rows.map((row): Record<string, unknown> => scimUserResource(row.identity, row.user ?? undefined));
    return {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
      totalResults: countRows[0]?.total ?? 0,
      startIndex: parsed.startIndex,
      itemsPerPage: resources.length,
      Resources: resources,
    };
  })
  .post("/scim/v2/Users", async ({ request, body, set }: RequestCtx): Promise<unknown> => {
    if (!(await validateScimToken(request, set))) return scimError(set, 401, "Unauthorized");
    set.headers["Content-Type"] = "application/scim+json";
    const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const userName = typeof payload["userName"] === "string" ? payload["userName"].trim() : "";
    if (userName === "") return scimError(set, 400, "userName is required");

    const active = parseScimActive(payload);
    if (active === null) return scimError(set, 400, "active must be a boolean");
    const email = scimEmail(payload);
    if (email === null) return scimError(set, 400, "emails is required");

    const userId = newResourceId("user");
    const passwordHash = await hashPassword(crypto.randomUUID());
    const scimIdentityId = newResourceId("scimuser");
    let rejectedExistingAccount = false;
    try {
      await db.transaction(async (tx): Promise<void> => {
        const existing = await tx.query.users.findFirst({ where: sql`lower(${users.email}) = lower(${email})` });
        if (existing?.isSiteAdmin === true) {
          rejectedExistingAccount = true;
          return;
        }
        const linkedUserId = existing?.id ?? userId;
        if (existing === undefined) {
          await tx.insert(users).values({
            id: userId,
            username: userName,
            email,
            passwordHash,
            isSiteAdmin: false,
            isSuspended: active === false,
            mustChangePassword: false,
          });
        } else {
          if (active !== undefined) {
            await tx.update(users).set({ isSuspended: !active }).where(eq(users.id, existing.id));
            if (active === false) {
              await tx.delete(apiTokens).where(eq(apiTokens.userId, existing.id));
              await tx
                .update(refreshSessions)
                .set({ revokedAt: Date.now() })
                .where(and(eq(refreshSessions.userId, existing.id), isNull(refreshSessions.revokedAt)));
            }
          }
        }
        await tx.insert(scimUserIdentities).values({
          id: scimIdentityId,
          userId: linkedUserId,
          username: userName,
          externalId: typeof payload["externalId"] === "string" ? payload["externalId"] : null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        await tx
          .insert(identityLinks)
          .values({
            id: newResourceId("idlink"),
            userId: linkedUserId,
            provider: "scim",
            externalId: scimIdentityId,
            emailAtLinkTime: email,
            createdAt: Date.now(),
          })
          .onConflictDoNothing();
        // Converge pending invitation for same canonical email (todo #11: merge not duplicate)
        if (email !== null) {
          const pending = await tx.query.organizationInvitations.findFirst({
            where: and(
              eq(organizationInvitations.emailNormalized, email.toLowerCase()),
              eq(organizationInvitations.status, "pending"),
              gte(organizationInvitations.expiresAt, Date.now()),
            ),
          });
          if (pending !== undefined) {
            const { organizationMemberships } = await import("../db/schema");
            await tx
              .insert(organizationMemberships)
              .values({
                id: newResourceId("orgmem"),
                orgId: pending.orgId,
                userId: linkedUserId,
                role: pending.role,
                status: "active",
              })
              .onConflictDoNothing();
            await tx
              .update(organizationInvitations)
              .set({ status: "accepted", acceptedBy: linkedUserId, updatedAt: Date.now() })
              .where(eq(organizationInvitations.id, pending.id));
          }
        }
      });
    } catch (error: unknown) {
      if (!isUniqueConstraintError(error)) throw error;
      return scimError(set, 409, "userName or email is already in use");
    }
    if (rejectedExistingAccount)
      return scimError(set, 409, "Existing site administrator accounts cannot be linked through SCIM");
    const identity = await db.query.scimUserIdentities.findFirst({ where: eq(scimUserIdentities.id, scimIdentityId) });
    const created =
      identity === undefined ? undefined : await db.query.users.findFirst({ where: eq(users.id, identity.userId) });
    (set as { status: number }).status = 201;
    return identity === undefined
      ? scimError(set, 500, "User identity was not created")
      : scimUserResource(identity, created);
  })
  .get("/scim/v2/Users/:id", async ({ params, request, set }: RequestCtx): Promise<unknown> => {
    if (!(await validateScimToken(request, set))) return scimError(set, 401, "Unauthorized");
    set.headers["Content-Type"] = "application/scim+json";
    const identity = await db.query.scimUserIdentities.findFirst({
      where: eq(scimUserIdentities.id, params["id"] ?? ""),
    });
    if (!identity) return scimError(set, 404, "User not found");
    const u = await db.query.users.findFirst({ where: eq(users.id, identity.userId) });

    return scimUserResource(identity, u);
  })
  .delete("/scim/v2/Users/:id", async ({ params, request, set }: RequestCtx): Promise<unknown> => {
    if (!(await validateScimToken(request, set))) return scimError(set, 401, "Unauthorized");
    set.headers["Content-Type"] = "application/scim+json";
    const identity = await db.query.scimUserIdentities.findFirst({
      where: eq(scimUserIdentities.id, params["id"] ?? ""),
    });
    if (!identity) return scimError(set, 404, "User not found");

    await db.transaction(async (tx): Promise<void> => {
      await lockScimSiteRoleReconciliation(tx);
      const groupLinks = await tx.query.scimGroupMemberships.findMany({
        where: eq(scimGroupMemberships.scimUserId, identity.id),
        columns: { groupId: true },
      });
      const mappedTeams =
        groupLinks.length === 0
          ? []
          : await tx.query.teamScimGroupMappings.findMany({
              where: inArray(
                teamScimGroupMappings.scimGroupId,
                groupLinks.map((link): string => link.groupId),
              ),
              columns: { teamId: true },
            });
      if (mappedTeams.length > 0) {
        await tx.delete(teamMemberships).where(
          and(
            eq(teamMemberships.userId, identity.userId),
            eq(teamMemberships.ssoSource, "scim"),
            inArray(
              teamMemberships.teamId,
              mappedTeams.map((mapping): string => mapping.teamId),
            ),
          ),
        );
      }
      await tx.delete(scimGroupMemberships).where(eq(scimGroupMemberships.scimUserId, identity.id));
      await tx.delete(scimUserIdentities).where(eq(scimUserIdentities.id, identity.id));
      await tx.update(users).set({ isSuspended: true }).where(eq(users.id, identity.userId));
      await tx.delete(apiTokens).where(eq(apiTokens.userId, identity.userId));
      await tx
        .update(refreshSessions)
        .set({ revokedAt: Date.now() })
        .where(and(eq(refreshSessions.userId, identity.userId), isNull(refreshSessions.revokedAt)));
      await reconcileScimSiteAdmins(tx);
    });

    (set as { status: number }).status = 204;
    return {};
  })
  .put("/scim/v2/Users/:id", async ({ params, body, request, set }: RequestCtx): Promise<unknown> => {
    if (!(await validateScimToken(request, set))) return scimError(set, 401, "Unauthorized");
    set.headers["Content-Type"] = "application/scim+json";
    const identity = await db.query.scimUserIdentities.findFirst({
      where: eq(scimUserIdentities.id, params["id"] ?? ""),
    });
    if (identity === undefined) return scimError(set, 404, "User not found");
    const payload = body !== null && typeof body === "object" ? (body as ScimPayload) : {};
    const userName =
      typeof payload["userName"] === "string" && payload["userName"].trim() !== ""
        ? payload["userName"].trim()
        : identity.username;
    const active = parseScimActive(payload);
    if (active === null) return scimError(set, 400, "active must be a boolean");
    const email = scimEmail(payload);
    if (email === null) return scimError(set, 400, "emails is required");
    const currentUser = await db.query.users.findFirst({ where: eq(users.id, identity.userId) });
    if (currentUser === undefined) return scimError(set, 404, "User not found");
    const updatedAt = Date.now();
    try {
      await db.transaction(async (tx): Promise<void> => {
        await lockScimSiteRoleReconciliation(tx);
        await tx
          .update(users)
          .set({
            username: userName,
            email,
            ...(email !== currentUser.email ? { emailVerifiedAt: null } : {}),
            ...(active !== undefined ? { isSuspended: !active } : {}),
          })
          .where(eq(users.id, identity.userId));
        if (active === false) {
          await tx.delete(apiTokens).where(eq(apiTokens.userId, identity.userId));
          await tx
            .update(refreshSessions)
            .set({ revokedAt: Date.now() })
            .where(and(eq(refreshSessions.userId, identity.userId), isNull(refreshSessions.revokedAt)));
        }
        await tx
          .update(scimUserIdentities)
          .set({
            username: userName,
            externalId: typeof payload["externalId"] === "string" ? payload["externalId"] : null,
            updatedAt,
          })
          .where(eq(scimUserIdentities.id, identity.id));
        await tx
          .update(identityLinks)
          .set({ emailAtLinkTime: email })
          .where(
            and(
              eq(identityLinks.userId, identity.userId),
              eq(identityLinks.provider, "scim"),
              eq(identityLinks.externalId, identity.id),
            ),
          );
        await reconcileScimSiteAdmins(tx);
      });
    } catch (error: unknown) {
      if (!isUniqueConstraintError(error)) throw error;
      return scimError(set, 409, "userName or email is already in use");
    }
    const updatedIdentity = await db.query.scimUserIdentities.findFirst({
      where: eq(scimUserIdentities.id, identity.id),
    });
    const updatedUser = await db.query.users.findFirst({ where: eq(users.id, identity.userId) });
    return updatedIdentity === undefined
      ? scimError(set, 500, "User identity was not updated")
      : scimUserResource(updatedIdentity, updatedUser);
  })
  .patch("/scim/v2/Users/:id", async ({ params, body, request, set }: RequestCtx): Promise<unknown> => {
    if (!(await validateScimToken(request, set))) return scimError(set, 401, "Unauthorized");
    set.headers["Content-Type"] = "application/scim+json";
    const identity = await db.query.scimUserIdentities.findFirst({
      where: eq(scimUserIdentities.id, params["id"] ?? ""),
    });
    if (identity === undefined) return scimError(set, 404, "User not found");
    const payload = body !== null && typeof body === "object" ? (body as ScimPayload) : {};
    const parsed = parseUserPatchOperations(payload);
    if ("failure" in parsed) return scimError(set, parsed.failure.status, parsed.failure.detail);
    const updates = parsed.updates;
    const currentUser = await db.query.users.findFirst({ where: eq(users.id, identity.userId) });
    if (currentUser === undefined) return scimError(set, 404, "User not found");
    const fields = resolveUserPatchFields(updates, currentUser);
    if ("failure" in fields) return scimError(set, fields.failure.status, fields.failure.detail);
    const active = parseScimActive(updates);
    if (active === null) return scimError(set, 400, "active must be a boolean");
    const persisted = await persistUserPatch(
      identity,
      currentUser,
      fields.userName,
      fields.email,
      active,
      updates["externalId"],
      Date.now(),
    );
    if ("failure" in persisted) return scimError(set, persisted.failure.status, persisted.failure.detail);
    const updatedIdentity = await db.query.scimUserIdentities.findFirst({
      where: eq(scimUserIdentities.id, identity.id),
    });
    const updatedUser = await db.query.users.findFirst({ where: eq(users.id, identity.userId) });
    return updatedIdentity === undefined
      ? scimError(set, 500, "User identity was not updated")
      : scimUserResource(updatedIdentity, updatedUser);
  })

  // Groups
  .get("/scim/v2/Groups", async ({ request, set }: RequestCtx): Promise<unknown> => {
    if (!(await validateScimToken(request, set))) return scimError(set, 401, "Unauthorized");
    set.headers["Content-Type"] = "application/scim+json";
    const parsed = parseScimListQuery(request);
    if ("error" in parsed) return scimError(set, 400, parsed.error);
    const filterWhere = scimGroupWhere(parsed.filter);
    if (filterWhere !== undefined && "error" in filterWhere) return scimError(set, 400, filterWhere.error);
    const where = filterWhere;
    const groupRowsQuery = db.select().from(scimGroups);
    const groupCountQuery = db.select({ total: count() }).from(scimGroups);
    const [groupsList, countRows] = await Promise.all([
      (where === undefined ? groupRowsQuery : groupRowsQuery.where(where))
        .orderBy(asc(scimGroups.id))
        .limit(parsed.count)
        .offset(parsed.startIndex - 1),
      where === undefined ? groupCountQuery : groupCountQuery.where(where),
    ]);
    const members = await membersByGroup(groupsList.map((group) => group.id));
    const resources = groupsList.map((group) => buildScimGroupResource(group, members));
    return {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
      totalResults: countRows[0]?.total ?? 0,
      startIndex: parsed.startIndex,
      itemsPerPage: resources.length,
      Resources: resources,
    };
  })
  .post("/scim/v2/Groups", async ({ request, body, set }: RequestCtx): Promise<unknown> => {
    if (!(await validateScimToken(request, set))) return scimError(set, 401, "Unauthorized");
    set.headers["Content-Type"] = "application/scim+json";
    const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const displayName = typeof payload["displayName"] === "string" ? payload["displayName"].trim() : "";
    if (displayName === "") return scimError(set, 400, "displayName is required");

    const id = newResourceId("scimgroup");
    const memberIds = payload["members"] === undefined ? new Set<string>() : scimMemberIds(payload["members"]);
    if (memberIds === null) return scimError(set, 400, "members must be an array of SCIM user identifiers");
    const createdAt = Date.now();
    await db.insert(scimGroups).values({
      id,
      name: displayName,
      externalId: typeof payload["externalId"] === "string" ? payload["externalId"] : null,
      createdAt,
      updatedAt: createdAt,
    });
    if (!(await replaceScimGroupMembers(id, memberIds))) {
      await db.delete(scimGroups).where(eq(scimGroups.id, id));
      return scimError(set, 404, "Referenced SCIM user not found");
    }
    await db.transaction(reconcileScimSiteAdmins);

    (set as { status: number }).status = 201;
    const group = await db.query.scimGroups.findFirst({ where: eq(scimGroups.id, id) });
    return group === undefined ? scimError(set, 500, "Group was not created") : scimGroupResource(group);
  })
  .get("/scim/v2/Groups/:id", async ({ params, request, set }: RequestCtx): Promise<unknown> => {
    if (!(await validateScimToken(request, set))) return scimError(set, 401, "Unauthorized");
    set.headers["Content-Type"] = "application/scim+json";
    const g = await db.query.scimGroups.findFirst({ where: eq(scimGroups.id, params["id"] ?? "") });
    if (!g) return scimError(set, 404, "Group not found");

    return scimGroupResource(g);
  })
  .delete("/scim/v2/Groups/:id", async ({ params, request, set }: RequestCtx): Promise<unknown> => {
    if (!(await validateScimToken(request, set))) return scimError(set, 401, "Unauthorized");
    set.headers["Content-Type"] = "application/scim+json";
    const g = await db.query.scimGroups.findFirst({ where: eq(scimGroups.id, params["id"] ?? "") });
    if (!g) {
      (set as { status: number }).status = 204;
      return {};
    }
    const settings = await db.query.scimSettings.findFirst({ where: eq(scimSettings.id, "scim") });
    const clearsSiteAdmin = settings?.siteAdminGroupScimId === g.id;
    const clearsSiteAuditor = settings?.siteAuditorGroupScimId === g.id;
    if (clearsSiteAdmin || clearsSiteAuditor) {
      await db
        .update(scimSettings)
        .set({
          ...(clearsSiteAdmin ? { siteAdminGroupScimId: null } : {}),
          ...(clearsSiteAuditor ? { siteAuditorGroupScimId: null } : {}),
          updatedAt: Date.now(),
        })
        .where(eq(scimSettings.id, "scim"));
    }
    await removeMappedTeamRows([g.id]);
    await db.delete(scimGroups).where(eq(scimGroups.id, g.id));
    await db.transaction(reconcileScimSiteAdmins);
    (set as { status: number }).status = 204;
    return {};
  })
  .put("/scim/v2/Groups/:id", async (context: RequestCtx) => updateScimGroup(context, "PUT"))
  .patch("/scim/v2/Groups/:id", async (context: RequestCtx) => updateScimGroup(context, "PATCH"));
