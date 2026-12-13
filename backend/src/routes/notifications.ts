import { newResourceId } from "../lib/resource-id";
import { Elysia } from "elysia";
import { and, asc, count, eq, gt, inArray, lt, sql, type SQL } from "drizzle-orm";
import { authPlugin } from "../auth";
import { db } from "../db";
import {
  notificationConfigurations,
  notificationConfigurationWorkspaceExclusions,
  notificationWorkspaceCounters,
  organizationMemberships,
  projects,
  teams,
  type users,
  workspaces,
} from "../db/schema";
import {
  isOwnershipVerified,
  lastDeliveryForResource,
  postNotification,
  verifyDestinationOwnership,
  type NotificationDelivery,
} from "../lib/notifications";
import {
  checkOrganizationPermission,
  checkOrgPermission,
  findAuthorizedWorkspace,
  notFound,
  pageRequest,
  pagination,
} from "../lib/utils";
import { isNotificationDestination, isNotificationTrigger } from "../lib/constants";
import { decryptSecret, encryptSecret, isEncryptedSecret } from "../lib/secrets";

type SetObj = Readonly<{ status?: number | string; headers: Readonly<Record<string, string | number>> }>;

type ParamCtx = Readonly<{
  params: Readonly<Record<string, string>>;
  body?: unknown;
  request: Readonly<{ url: string }>;
  user?: Readonly<typeof users.$inferSelect> | null;
  orgId: string | null;
  teamId: string | null;
  set: SetObj;
}>;

type NcItem = Readonly<
  Omit<typeof notificationConfigurations.$inferSelect, "triggers"> & { triggers: readonly string[] }
>;
type Scope = Readonly<{ workspaceId: string } | { projectId: string } | { teamId: string }>;
type Subscription = Readonly<{ id: string; type: "workspaces" | "projects" | "teams"; orgId: string }>;

function attributesFrom(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== "object") return {};
  const data = (body as Record<string, unknown>)["data"];
  if (data === null || typeof data !== "object") return {};
  const attributes = (data as Record<string, unknown>)["attributes"];
  return attributes !== null && typeof attributes === "object" ? (attributes as Record<string, unknown>) : {};
}

function isWebhookUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const EMAIL_ADDRESS_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isEncryptedTokenInput(value: unknown): boolean {
  return typeof value === "string" && isEncryptedSecret(value);
}

function isEmailAddressArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((item): item is string => typeof item === "string" && EMAIL_ADDRESS_RE.test(item))
  );
}

function recordField(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  return (value as Record<string, unknown>)[key];
}

function userResourceId(entry: unknown): string | null {
  if (entry === null || typeof entry !== "object") return null;
  const resource = entry as Record<string, unknown>;
  if (resource["type"] !== "users" || typeof resource["id"] !== "string" || resource["id"] === "") return null;
  return resource["id"];
}

function relationshipUserIds(body: unknown): readonly string[] | false | undefined {
  const data = recordField(body, "data");
  if (data === undefined) return undefined;
  const relationships = recordField(data, "relationships");
  if (relationships === undefined) return undefined;
  if (relationships === null || typeof relationships !== "object" || Array.isArray(relationships)) return false;
  const usersRelationship = (relationships as Record<string, unknown>)["users"];
  if (usersRelationship === undefined) return undefined;
  if (usersRelationship === null || typeof usersRelationship !== "object") return false;
  const usersData = (usersRelationship as Record<string, unknown>)["data"];
  if (!Array.isArray(usersData)) return false;
  const ids: string[] = [];
  for (const user of usersData) {
    const id = userResourceId(user);
    if (id === null) return false;
    ids.push(id);
  }
  return [...new Set(ids)];
}

function notificationUserIds(
  body: unknown,
  attributes: Readonly<Record<string, unknown>>,
): readonly string[] | false | undefined {
  const relationshipIds = relationshipUserIds(body);
  if (relationshipIds !== undefined) return relationshipIds;
  const attributeIds = attributes["email-user-ids"];
  if (attributeIds === undefined) return undefined;
  return Array.isArray(attributeIds) &&
    attributeIds.every((id: unknown): id is string => typeof id === "string" && id !== "")
    ? [...new Set(attributeIds)]
    : false;
}

async function validNotificationUsers(orgId: string, userIds: readonly string[]): Promise<boolean> {
  if (userIds.length === 0) return true;
  const [row] = await db
    .select({ total: count() })
    .from(organizationMemberships)
    .where(
      and(
        eq(organizationMemberships.orgId, orgId),
        eq(organizationMemberships.status, "active"),
        inArray(organizationMemberships.userId, userIds),
      ),
    );
  // Both input forms deduplicate and the database has a unique (orgId, userId) key.
  return row?.total === userIds.length;
}

function fieldError(pointer: string, detail: string) {
  return { status: "422", title: "Unprocessable Entity", detail, source: { pointer: `/data/${pointer}` } };
}

function deliveryResource(delivery: Readonly<NotificationDelivery>): Record<string, unknown> {
  return {
    body: delivery.body,
    code: delivery.code,
    headers: delivery.headers,
    "sent-at": delivery.sentAt,
    successful: delivery.successful,
    url: delivery.url,
  };
}

function notificationResource(
  configuration: NcItem,
  deliveryResponses: readonly NotificationDelivery[] = [],
): Record<string, unknown> {
  const subscribable =
    configuration.workspaceId !== null
      ? { id: configuration.workspaceId, type: "workspaces" }
      : configuration.projectId !== null
        ? { id: configuration.projectId, type: "projects" }
        : { id: configuration.teamId, type: "teams" };
  return {
    id: configuration.id,
    type: "notification-configurations",
    attributes: {
      name: configuration.name,
      "destination-type": configuration.destinationType,
      url: configuration.url,
      "email-addresses": configuration.emailAddresses ?? [],
      triggers: configuration.triggers,
      enabled: configuration.enabled === true,
      token: null,
      "delivery-responses": deliveryResponses.map(deliveryResource),
      "last-delivery": lastDeliveryForResource(configuration.id),
      "email-all-members":
        configuration.emailAllMembers && configuration.workspaceId === null && !configuration.emailUserIds?.length,
      "email-user-ids": configuration.emailUserIds ?? [],
    },
    relationships: {
      subscribable: { data: subscribable },
      "excluded-workspaces": {
        links: { related: `/api/v2/notification-configurations/${configuration.id}/relationships/workspaces` },
      },
      users: {
        data: (configuration.emailUserIds ?? []).map((id): Record<string, string> => ({ id, type: "users" })),
      },
    },
  };
}

async function subscriptionFor(configuration: NcItem): Promise<Subscription | undefined> {
  if (configuration.workspaceId !== null) {
    const workspace = await db.query.workspaces.findFirst({
      where: eq(workspaces.id, configuration.workspaceId),
      columns: { id: true, orgId: true },
    });
    return workspace === undefined ? undefined : { id: workspace.id, type: "workspaces", orgId: workspace.orgId };
  }
  if (configuration.projectId !== null) {
    const project = await db.query.projects.findFirst({
      where: eq(projects.id, configuration.projectId),
      columns: { id: true, orgId: true },
    });
    return project === undefined ? undefined : { id: project.id, type: "projects", orgId: project.orgId };
  }
  if (configuration.teamId !== null) {
    const team = await db.query.teams.findFirst({
      where: eq(teams.id, configuration.teamId),
      columns: { id: true, orgId: true },
    });
    return team === undefined ? undefined : { id: team.id, type: "teams", orgId: team.orgId };
  }
  return undefined;
}

async function authorizeSubscription(
  subscription: Subscription,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  tokenTeamId: string | null | undefined,
  required: "read" | "manage",
): Promise<boolean> {
  if (subscription.type === "workspaces") {
    return (
      (await findAuthorizedWorkspace(
        subscription.id,
        userId,
        tokenOrgId ?? null,
        tokenTeamId ?? null,
        required === "read" ? "read" : "admin",
      )) !== undefined
    );
  }
  if (subscription.type === "projects") {
    return checkOrganizationPermission(
      subscription.orgId,
      userId,
      tokenOrgId ?? null,
      tokenTeamId ?? null,
      required === "read" ? "read-projects" : "manage-projects",
    );
  }
  return required === "read"
    ? checkOrgPermission(userId, subscription.orgId, "member", tokenOrgId, tokenTeamId ?? null)
    : checkOrganizationPermission(subscription.orgId, userId, tokenOrgId ?? null, tokenTeamId ?? null, "manage-teams");
}

export async function authorizedConfiguration(
  id: string,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  tokenTeamId: string | null | undefined,
  required: "read" | "manage",
): Promise<NcItem | undefined> {
  const configuration = await db.query.notificationConfigurations.findFirst({
    where: eq(notificationConfigurations.id, id),
  });
  if (configuration === undefined) return undefined;
  const subscription = await subscriptionFor(configuration);
  if (subscription === undefined) return undefined;
  if (!(await authorizeSubscription(subscription, userId, tokenOrgId, tokenTeamId, required))) return undefined;
  return configuration;
}

function isNotificationPayload(body: unknown): boolean {
  return recordField(recordField(body, "data"), "type") === "notification-configurations";
}

// API documentation uses email_all_members. Existing Terrence clients use
// email-all-members. Treat null and conflicting values as invalid, so a bad
// flag never silently opts a user into a broadcast.
function allMembersAttribute(attributes: Record<string, unknown>): boolean | null | undefined {
  const flag = attributes["email-all-members"];
  const alias = attributes["email_all_members"];
  if (flag !== undefined && alias !== undefined && flag !== alias) return null;
  const value = flag === undefined ? alias : flag;
  return value === undefined || typeof value === "boolean" ? value : null;
}

type PatchUpdates = Partial<typeof notificationConfigurations.$inferInsert>;
type FieldError = ReturnType<typeof fieldError>;
type Fields = { updates: PatchUpdates } | { errors: FieldError[] };

function parseRecipients(
  body: unknown,
  attributes: Record<string, unknown>,
  workspace: boolean,
  existing?: NcItem,
): Fields {
  const ids = notificationUserIds(body, attributes);
  const explicit = allMembersAttribute(attributes);
  if (ids === false)
    return { errors: [fieldError("relationships/users/data", "users must contain valid user resource identifiers")] };
  if (explicit === null)
    return { errors: [fieldError("attributes/email-all-members", "email-all-members must be a boolean")] };
  const addresses = attributes["email-addresses"];
  if (addresses !== undefined && !isEmailAddressArray(addresses))
    return {
      errors: [fieldError("attributes/email-addresses", "email-addresses must contain only valid email addresses")],
    };
  if (existing !== undefined && ids === undefined && addresses === undefined && explicit === undefined)
    return { updates: {} };

  // A provider update replaces the entire users set. Clearing it returns
  // team/project notifications to their default audience when no explicit
  // address remains. A rename or other partial PATCH leaves it untouched.
  const updates: PatchUpdates = { emailAllMembers: allMembersDefault(workspace, ids, addresses, explicit, existing) };
  if (ids !== undefined) updates.emailUserIds = [...ids];
  if (addresses !== undefined) updates.emailAddresses = [...addresses];
  return { updates };
}

function allMembersDefault(
  workspace: boolean,
  ids: readonly string[] | undefined,
  addresses: readonly string[] | undefined,
  explicit: boolean | undefined,
  existing?: NcItem,
): boolean {
  const selected = ids ?? existing?.emailUserIds ?? [];
  const count = (addresses ?? existing?.emailAddresses)?.length ?? 0;
  return !workspace && selected.length === 0 && (explicit ?? count === 0);
}

function parseFields(
  body: unknown,
  attributes: Record<string, unknown>,
  workspace: boolean,
  existing?: NcItem,
): Fields {
  const errors: FieldError[] = [];
  const updates: PatchUpdates = {};
  const name = attributes["name"];
  if (existing === undefined || name !== undefined) {
    if (typeof name !== "string" || !name.trim()) errors.push(fieldError("attributes/name", "Name is required"));
    else updates.name = name.trim();
  }
  const destination = attributes["destination-type"];
  if (existing === undefined || destination !== undefined) {
    if (!isNotificationDestination(destination))
      errors.push(
        fieldError(
          "attributes/destination-type",
          "destination-type must be one of generic, slack, discord, microsoft-teams, or email",
        ),
      );
    else updates.destinationType = destination;
  }
  const url = attributes["url"];
  if (url !== undefined && !(url === null && destination === "email")) {
    if (typeof url !== "string") errors.push(fieldError("attributes/url", "url must be a string"));
    else updates.url = url;
  }
  const contacts = parseRecipients(body, attributes, workspace, existing);
  if ("errors" in contacts) errors.push(...contacts.errors);
  else Object.assign(updates, contacts.updates);
  const options = parseOptions(attributes);
  if ("errors" in options) errors.push(...options.errors);
  else Object.assign(updates, options.updates);
  if (errors.length > 0) return { errors };
  return { updates };
}

function parseOptions(attributes: Record<string, unknown>): Fields {
  const updates: PatchUpdates = {};
  const triggers = attributes["triggers"];
  if (triggers !== undefined) {
    if (!Array.isArray(triggers) || !triggers.every(isNotificationTrigger))
      return { errors: [fieldError("attributes/triggers", "triggers contains an unsupported notification trigger")] };
    updates.triggers = [...triggers];
  }
  if (typeof attributes["enabled"] === "boolean") updates.enabled = attributes["enabled"];
  const token = attributes["token"];
  if (token !== undefined) {
    if (isEncryptedTokenInput(token)) return { errors: [fieldError("attributes/token", "token must be plaintext")] };
    updates.token = typeof token === "string" ? token : null;
  }
  return { updates };
}

function invalidFields(set: SetObj, errors: FieldError[]) {
  (set as { status: number }).status = 422;
  return { errors };
}

function invalidUsers(set: SetObj) {
  return invalidFields(set, [
    fieldError("relationships/users/data", "All notification users must be active organization members"),
  ]);
}

async function insertConfiguration(
  values: typeof notificationConfigurations.$inferInsert,
): Promise<NcItem | undefined> {
  const token = await encryptNotificationToken(values.token);
  if (values.workspaceId === undefined || values.workspaceId === null) {
    const [created] = await db
      .insert(notificationConfigurations)
      .values({ ...values, token })
      .returning();
    return created;
  }
  const workspaceId = values.workspaceId;
  return db.transaction(async (tx: unknown): Promise<NcItem | undefined> => {
    const t = tx as typeof db;
    const rows = await t
      .select({ total: count() })
      .from(notificationConfigurations)
      .where(eq(notificationConfigurations.workspaceId, workspaceId));
    const currentCount = rows[0]?.total ?? 0;
    await t
      .insert(notificationWorkspaceCounters)
      .values({
        workspaceId,
        configurationCount: currentCount,
        updatedAt: Date.now(),
      })
      .onConflictDoNothing();
    await t
      .update(notificationWorkspaceCounters)
      .set({
        configurationCount: currentCount,
        updatedAt: Date.now(),
      })
      .where(
        and(
          eq(notificationWorkspaceCounters.workspaceId, workspaceId),
          lt(notificationWorkspaceCounters.configurationCount, currentCount),
        ),
      );
    const reserved = await t
      .update(notificationWorkspaceCounters)
      .set({
        configurationCount: sql`${notificationWorkspaceCounters.configurationCount} + 1`,
        updatedAt: Date.now(),
      })
      .where(
        and(
          eq(notificationWorkspaceCounters.workspaceId, workspaceId),
          lt(notificationWorkspaceCounters.configurationCount, 20),
        ),
      )
      .returning({ workspaceId: notificationWorkspaceCounters.workspaceId });
    if (reserved.length === 0) return undefined;
    const [created] = await t
      .insert(notificationConfigurations)
      .values({ ...values, token })
      .returning();
    return created;
  });
}

async function encryptNotificationToken(token: string | null | undefined): Promise<string | null | undefined> {
  return token === null || token === undefined ? token : encryptSecret(token);
}

async function verifyDestinationBeforeUpdate(values: typeof notificationConfigurations.$inferInsert): Promise<boolean> {
  if (values.enabled !== true || values.destinationType === "email") return true;
  const delivery = await postNotification(await decryptedNotification(values as NcItem), {
    payload_version: 1,
    notification_configuration_id: values.id,
    message: "Terrence notification verification",
  });
  return delivery.successful;
}

async function decryptedNotification(configuration: NcItem): Promise<NcItem> {
  return configuration.token === null
    ? configuration
    : {
        ...configuration,
        token: isEncryptedSecret(configuration.token) ? await decryptSecret(configuration.token) : configuration.token,
      };
}

function normalizeDestination(updates: PatchUpdates, existing?: NcItem): FieldError | undefined {
  const candidate = { ...existing, ...updates };
  if (candidate.destinationType === "email") {
    if (!candidate.emailAddresses?.length && !candidate.emailUserIds?.length && !candidate.emailAllMembers)
      return fieldError(
        "attributes/email-addresses",
        "Email notifications require users, email-all-members, or email-addresses",
      );
    updates.url = "";
  } else {
    if (!isWebhookUrl(candidate.url ?? "")) return fieldError("attributes/url", "URL must be a valid http(s) webhook");
    updates.emailAddresses = null;
    updates.emailAllMembers = false;
    updates.emailUserIds = [];
  }
  return undefined;
}

async function validatePatchCandidate(
  configuration: NcItem,
  attributes: Record<string, unknown>,
  updates: PatchUpdates,
): Promise<{ error: unknown; status: number } | { ok: true }> {
  // destinationChanged must reflect what the CALLER actually changed, so
  // compute it from the raw request attributes before normalization. The
  // non-email branch below always back-fills email fields into `updates`,
  // so a check against `updates` would be permanently true and would send
  // a live verification POST for any unrelated PATCH (e.g. a rename).
  const destinationChanged = ["destination-type", "url", "email-addresses", "token"].some(
    (key): boolean => attributes[key] !== undefined,
  );
  const invalid = normalizeDestination(updates, configuration);
  if (invalid !== undefined) return { status: 422, error: { errors: [invalid] } };
  const candidate = { ...configuration, ...updates } as typeof notificationConfigurations.$inferInsert;
  if (
    candidate.enabled === true &&
    (updates.enabled === true || destinationChanged) &&
    !(await verifyDestinationBeforeUpdate(candidate))
  ) {
    return {
      status: 400,
      error: {
        errors: [
          {
            status: "400",
            title: "Bad Request",
            detail: "Notification verification did not return a successful response",
          },
        ],
      },
    };
  }
  return { ok: true };
}

async function persistPatchUpdates(
  id: string,
  attributes: Record<string, unknown>,
  updates: PatchUpdates,
): Promise<NcItem | undefined> {
  const persistedUpdates = { ...updates };
  if (attributes["token"] !== undefined)
    persistedUpdates.token = await encryptNotificationToken(persistedUpdates.token);
  const [updated] = await db
    .update(notificationConfigurations)
    .set(persistedUpdates)
    .where(eq(notificationConfigurations.id, id))
    .returning();
  return updated;
}

async function listConfigurations(request: ParamCtx["request"], where: SQL): Promise<unknown> {
  const { number, size } = pageRequest(request);
  const [configurations, countRows] = await Promise.all([
    db.query.notificationConfigurations.findMany({
      where,
      orderBy: [asc(notificationConfigurations.createdAt), asc(notificationConfigurations.id)],
      limit: size,
      offset: (number - 1) * size,
    }),
    db.select({ total: count() }).from(notificationConfigurations).where(where),
  ]);
  const totalCount = countRows[0]?.total ?? 0;
  return {
    data: configurations.map((configuration: NcItem): Record<string, unknown> => notificationResource(configuration)),
    ...pagination(request, number, size, totalCount),
  };
}

async function createConfiguration(body: unknown, scope: Scope, orgId: string, set: SetObj): Promise<unknown> {
  if (!isNotificationPayload(body))
    return invalidFields(set, [fieldError("type", "data.type must be notification-configurations")]);
  const parsed = parseFields(body, attributesFrom(body), "workspaceId" in scope);
  if ("errors" in parsed) return invalidFields(set, parsed.errors);
  const values = parsed.updates;
  const invalid = normalizeDestination(values);
  if (invalid !== undefined) return invalidFields(set, [invalid]);
  if (!(await validNotificationUsers(orgId, values.emailUserIds ?? []))) return invalidUsers(set);
  const created = await insertConfiguration({
    id: newResourceId("nc"),
    ...scope,
    name: values.name ?? "",
    destinationType: values.destinationType ?? "",
    url: values.url ?? "",
    emailAddresses: values.emailAddresses ?? null,
    emailUserIds: values.emailUserIds ?? [],
    emailAllMembers: values.emailAllMembers === true,
    triggers: values.triggers ?? [],
    enabled: values.enabled ?? true,
    token: values.token ?? null,
    createdAt: Date.now(),
  });
  if (created === undefined)
    return invalidFields(set, [
      fieldError("relationships/subscribable", "A workspace can have at most 20 notification configurations"),
    ]);
  (set as { status: number }).status = 201;
  return { data: notificationResource(created) };
}

export const notificationRoutes = new Elysia({ name: "notifications" })
  .use(authPlugin)
  .get(
    "/api/v2/workspaces/:workspace_id/notification-configurations",
    async ({ params, request, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      if ((await findAuthorizedWorkspace(workspaceId, user?.id, tokenOrgId, tokenTeamId ?? null)) === undefined)
        return notFound(set);
      return listConfigurations(request, eq(notificationConfigurations.workspaceId, workspaceId));
    },
  )
  .post(
    "/api/v2/workspaces/:workspace_id/notification-configurations",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const workspace = await findAuthorizedWorkspace(workspaceId, user?.id, tokenOrgId, tokenTeamId ?? null, "admin");
      if (workspace === undefined) return notFound(set);
      return createConfiguration(body, { workspaceId }, workspace.orgId, set);
    },
  )
  .get(
    "/api/v2/projects/:project_id/notification-configurations",
    async ({ params, request, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const projectId = params["project_id"] ?? "";
      const project = await db.query.projects.findFirst({
        where: eq(projects.id, projectId),
        columns: { id: true, orgId: true },
      });
      if (
        project === undefined ||
        !(await checkOrganizationPermission(project.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "read-projects"))
      )
        return notFound(set);
      return listConfigurations(request, eq(notificationConfigurations.projectId, projectId));
    },
  )
  .post(
    "/api/v2/projects/:project_id/notification-configurations",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const projectId = params["project_id"] ?? "";
      const project = await db.query.projects.findFirst({
        where: eq(projects.id, projectId),
        columns: { id: true, orgId: true },
      });
      if (
        project === undefined ||
        !(await checkOrganizationPermission(
          project.orgId,
          user?.id,
          tokenOrgId,
          tokenTeamId ?? null,
          "manage-projects",
        ))
      )
        return notFound(set);
      return createConfiguration(body, { projectId }, project.orgId, set);
    },
  )
  .get(
    "/api/v2/teams/:team_id/notification-configurations",
    async ({ params, request, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId), columns: { id: true, orgId: true } });
      if (
        team === undefined ||
        !(await checkOrgPermission(user?.id, team.orgId, "member", tokenOrgId, tokenTeamId ?? null))
      )
        return notFound(set);
      return listConfigurations(request, eq(notificationConfigurations.teamId, teamId));
    },
  )
  .post(
    "/api/v2/teams/:team_id/notification-configurations",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const teamId = params["team_id"] ?? "";
      const team = await db.query.teams.findFirst({ where: eq(teams.id, teamId), columns: { id: true, orgId: true } });
      if (
        team === undefined ||
        !(await checkOrganizationPermission(team.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-teams"))
      )
        return notFound(set);
      return createConfiguration(body, { teamId }, team.orgId, set);
    },
  )
  .get(
    "/api/v2/notification-configurations/:nc_id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const configuration = await authorizedConfiguration(
        params["nc_id"] ?? "",
        user?.id,
        tokenOrgId,
        tokenTeamId,
        "read",
      );
      return configuration === undefined ? notFound(set) : { data: notificationResource(configuration) };
    },
  )
  .get(
    "/api/v2/notification-configurations/:nc_id/relationships/workspaces",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const configuration = await authorizedConfiguration(
        params["nc_id"] ?? "",
        user?.id,
        tokenOrgId,
        tokenTeamId,
        "read",
      );
      if (configuration === undefined || configuration.projectId === null) return notFound(set);
      const rows = await db.query.notificationConfigurationWorkspaceExclusions.findMany({
        where: eq(notificationConfigurationWorkspaceExclusions.notificationConfigurationId, configuration.id),
      });
      return { data: rows.map((row): Record<string, string> => ({ id: row.workspaceId, type: "workspaces" })) };
    },
  )
  .post(
    "/api/v2/notification-configurations/:nc_id/relationships/workspaces",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const configuration = await authorizedConfiguration(
        params["nc_id"] ?? "",
        user?.id,
        tokenOrgId,
        tokenTeamId,
        "manage",
      );
      if (configuration === undefined || configuration.projectId === null) return notFound(set);
      const project = await db.query.projects.findFirst({
        where: eq(projects.id, configuration.projectId),
        columns: { id: true, orgId: true },
      });
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const raw = Array.isArray(payload["data"]) ? payload["data"] : [];
      const validResources = raw.every(
        (item): boolean =>
          item !== null &&
          typeof item === "object" &&
          (item as Record<string, unknown>)["type"] === "workspaces" &&
          typeof (item as Record<string, unknown>)["id"] === "string",
      );
      const ids = validResources ? raw.map((item): string => (item as Record<string, string>)["id"] ?? "") : [];
      if (project === undefined || ids.length === 0 || !validResources) {
        (set as { status: number }).status = 422;
        return {
          errors: [{ status: "422", title: "Unprocessable Entity", detail: "data must contain workspace resources" }],
        };
      }
      const workspacesInProject = await db.query.workspaces.findMany({
        where: and(eq(workspaces.projectId, project.id), inArray(workspaces.id, ids)),
        columns: { id: true },
      });
      if (workspacesInProject.length !== new Set(ids).size) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: "All excluded workspaces must belong to the notification project",
            },
          ],
        };
      }
      await db
        .insert(notificationConfigurationWorkspaceExclusions)
        .values(
          [...new Set(ids)].map((workspaceId): typeof notificationConfigurationWorkspaceExclusions.$inferInsert => ({
            id: newResourceId("nce"),
            notificationConfigurationId: configuration.id,
            workspaceId,
            createdAt: Date.now(),
          })),
        )
        .onConflictDoNothing();
      return { data: [...new Set(ids)].map((id): Record<string, string> => ({ id, type: "workspaces" })) };
    },
  )
  .delete(
    "/api/v2/notification-configurations/:nc_id/relationships/workspaces",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const configuration = await authorizedConfiguration(
        params["nc_id"] ?? "",
        user?.id,
        tokenOrgId,
        tokenTeamId,
        "manage",
      );
      if (configuration === undefined || configuration.projectId === null) return notFound(set);
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const raw = Array.isArray(payload["data"]) ? payload["data"] : [];
      const validResources = raw.every(
        (item): boolean =>
          item !== null &&
          typeof item === "object" &&
          (item as Record<string, unknown>)["type"] === "workspaces" &&
          typeof (item as Record<string, unknown>)["id"] === "string",
      );
      const ids = validResources ? raw.map((item): string => (item as Record<string, string>)["id"] ?? "") : [];
      if (ids.length === 0 || !validResources) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity" }] };
      }
      await db
        .delete(notificationConfigurationWorkspaceExclusions)
        .where(
          and(
            eq(notificationConfigurationWorkspaceExclusions.notificationConfigurationId, configuration.id),
            inArray(notificationConfigurationWorkspaceExclusions.workspaceId, [...new Set(ids)]),
          ),
        );
      (set as { status: number }).status = 204;
      return new Response(null, { status: 204 });
    },
  )
  .patch(
    "/api/v2/notification-configurations/:nc_id",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const id = params["nc_id"] ?? "";
      const configuration = await authorizedConfiguration(id, user?.id, tokenOrgId, tokenTeamId, "manage");
      if (configuration === undefined) return notFound(set);

      const attributes = attributesFrom(body);
      if (!isNotificationPayload(body))
        return invalidFields(set, [fieldError("type", "data.type must be notification-configurations")]);
      const parsed = parseFields(body, attributes, configuration.workspaceId !== null, configuration);
      if ("errors" in parsed) return invalidFields(set, parsed.errors);
      const updates = parsed.updates;
      if (updates.emailUserIds?.length) {
        const subscription = await subscriptionFor(configuration);
        if (subscription === undefined || !(await validNotificationUsers(subscription.orgId, updates.emailUserIds)))
          return invalidUsers(set);
      }
      if (Object.keys(updates).length === 0) return { data: notificationResource(configuration) };
      const checked = await validatePatchCandidate(configuration, attributes, updates);
      if ("error" in checked) {
        (set as { status: number }).status = checked.status;
        return checked.error;
      }
      const updated = await persistPatchUpdates(id, attributes, updates);
      return updated === undefined ? notFound(set) : { data: notificationResource(updated) };
    },
  )
  .delete(
    "/api/v2/notification-configurations/:nc_id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const id = params["nc_id"] ?? "";
      const configuration = await authorizedConfiguration(id, user?.id, tokenOrgId, tokenTeamId, "manage");
      if (configuration === undefined) return notFound(set);
      await db.transaction(async (tx: unknown): Promise<void> => {
        const t = tx as typeof db;
        // Concurrent deletes can both pass authorization. Release the slot
        // only in the transaction that actually removed the row.
        const [deleted] = await t
          .delete(notificationConfigurations)
          .where(eq(notificationConfigurations.id, id))
          .returning({ workspaceId: notificationConfigurations.workspaceId });
        if (deleted !== undefined && deleted.workspaceId !== null) {
          await t
            .update(notificationWorkspaceCounters)
            .set({
              configurationCount: sql`${notificationWorkspaceCounters.configurationCount} - 1`,
              updatedAt: Date.now(),
            })
            .where(
              and(
                eq(notificationWorkspaceCounters.workspaceId, deleted.workspaceId),
                gt(notificationWorkspaceCounters.configurationCount, 0),
              ),
            );
        }
      });
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .post(
    "/api/v2/notification-configurations/:nc_id/actions/verify",
    async ({
      params,
      query,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx & { query: Record<string, string | undefined> }): Promise<unknown> => {
      const configuration = await authorizedConfiguration(
        params["nc_id"] ?? "",
        user?.id,
        tokenOrgId,
        tokenTeamId,
        "manage",
      );
      if (configuration === undefined) return notFound(set);
      // Send a realistic run sample (7.5) mirroring the production payload
      // shape so a mis-configured adapter surfaces immediately. The sample body
      // is shared with the preview path (7.10) so what you see is what is sent.
      const configuredUrl = process.env["PUBLIC_URL"] ?? "";
      const baseUrl = URL.canParse(configuredUrl) ? configuredUrl : "http://localhost";
      const samplePayload: Record<string, unknown> = {
        payload_version: 1,
        notification_configuration_id: configuration.id,
        run_url: new URL("/app/demo/workspaces/demo/runs/test-notification", baseUrl).toString(),
        run_id: "test-notification",
        run_message: "This is a sample notification from Terrence.",
        run_created_at: new Date().toISOString(),
        run_created_by: "admin",
        workspace_id: "demo",
        workspace_name: "sample-workspace",
        organization_name: "sample-org",
        notifications: [
          {
            message: "Run Errored",
            trigger: "run:errored",
            run_status: "errored",
            run_updated_at: new Date().toISOString(),
            run_updated_by: "admin",
          },
        ],
      };

      // Template preview (7.10): when ?preview=true, return the exact body that
      // would be POSTed without sending it, so the caller can render the webhook
      // template before enabling the destination.
      if (query?.["preview"] === "true") {
        return {
          data: notificationResource(configuration),
          meta: { status: "preview", preview: samplePayload },
        };
      }

      const delivery = await postNotification(await decryptedNotification(configuration), samplePayload);
      if (!delivery.successful) {
        (set as { status: number }).status = 400;
        return {
          errors: [
            { status: "400", title: "Bad Request", detail: `Notification verification returned HTTP ${delivery.code}` },
          ],
        };
      }
      return {
        // Diagnostics (request/response details) surface even on success so
        // the caller can confirm the destination received the right payload.
        data: notificationResource(configuration, [delivery]),
        meta: { status: "verification_sent", verification: deliveryResource(delivery) },
      };
    },
  )
  .post(
    "/api/v2/notification-configurations/:nc_id/actions/verify-ownership",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const configuration = await authorizedConfiguration(
        params["nc_id"] ?? "",
        user?.id,
        tokenOrgId,
        tokenTeamId,
        "manage",
      );
      if (configuration === undefined) return notFound(set);

      // Ownership verification (7.7): POST a one-time challenge token and require
      // the destination to echo it back (response body or header) as proof that
      // the operator controls the endpoint. Optional — it never gates delivery.
      const outcome = await verifyDestinationOwnership(await decryptedNotification(configuration));
      if (!outcome.successful) {
        (set as { status: number }).status = 400;
        const detail =
          outcome.echoed === null
            ? "Destination did not respond to the ownership challenge (unreachable)."
            : "Destination did not echo the ownership challenge token. Confirm the webhook handler returns the `ownership_challenge` value in its response body or the `X-Terrence-Ownership-Challenge` header.";
        return {
          errors: [
            {
              status: "400",
              title: "Ownership Not Verified",
              detail,
              meta: {
                "ownership-verified": false,
                "response-preview": outcome.echoed,
              },
            },
          ],
        };
      }
      return {
        data: {
          ...notificationResource(configuration),
          attributes: {
            ...(notificationResource(configuration)["attributes"] as Record<string, unknown>),
            "ownership-verified": true,
          },
        },
      };
    },
  )
  .get(
    "/api/v2/notification-configurations/:nc_id/ownership-verified",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const configuration = await authorizedConfiguration(
        params["nc_id"] ?? "",
        user?.id,
        tokenOrgId,
        tokenTeamId,
        "read",
      );
      if (configuration === undefined) return notFound(set);
      const resource = notificationResource(configuration);
      return {
        data: {
          ...resource,
          attributes: {
            ...(resource["attributes"] as Record<string, unknown>),
            "ownership-verified": isOwnershipVerified(configuration.id),
          },
        },
      };
    },
  );
