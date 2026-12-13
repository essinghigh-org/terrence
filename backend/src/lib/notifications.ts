import { createHmac } from "node:crypto";
import { and, desc, eq, inArray, isNull, lt, or, type SQL } from "drizzle-orm";
import { envFlag } from "./env";
import { db } from "../db";
import {
  assessmentResults,
  explorerBulkActionRecords,
  notificationConfigurations,
  notificationConfigurationWorkspaceExclusions,
  organizations,
  organizationMemberships,
  projects,
  runs,
  configurationVersions,
  teamMemberships,
  teamProjects,
  teams,
  teamWorkspaces,
  users,
  workspaces,
} from "../db/schema";
import type { DeepReadonly } from "./utils";
import { fetchResolvedExternalUrl, resolveExternalUrl } from "./url-safety";
import { decryptSecret } from "./secrets";
import {
  notificationSnoozedForTrigger,
  resetSharedDeliveryStateForTests as resetSharedStateImpl,
  sharedBreakerRecordFailure,
  sharedBreakerRecordSuccess,
  sharedDedupRecord,
  sharedDedupSuppressed,
} from "./notification-state";
import { getSettings } from "./settings";
import { isSmtpEncryption, sendEmail } from "./smtp";
import { enqueueOutboxEvent, enqueueOutboxEventTx, RUN_NOTIFICATION_OUTBOX_TOPIC } from "./outbox";

type NotificationConfiguration = DeepReadonly<
  Omit<typeof notificationConfigurations.$inferSelect, "triggers"> & { triggers: readonly string[] }
>;

async function withoutProjectExclusions(
  configurations: readonly NotificationConfiguration[],
  workspaceId: string,
): Promise<NotificationConfiguration[]> {
  const ids = configurations
    .filter((configuration): boolean => configuration.projectId !== null)
    .map((configuration): string => configuration.id);
  if (ids.length === 0) return [...configurations];
  const exclusions = await db.query.notificationConfigurationWorkspaceExclusions.findMany({
    where: and(
      eq(notificationConfigurationWorkspaceExclusions.workspaceId, workspaceId),
      inArray(notificationConfigurationWorkspaceExclusions.notificationConfigurationId, ids),
    ),
    columns: { notificationConfigurationId: true },
  });
  const excluded = new Set(exclusions.map((row): string => row.notificationConfigurationId));
  return configurations.filter((configuration): boolean => !excluded.has(configuration.id));
}

export type NotificationDelivery = Readonly<{
  body: string;
  code: string;
  headers: Readonly<Record<string, readonly string[]>>;
  sentAt: string;
  successful: boolean;
  url: string;
  attempts: number;
}>;

export type RunNotificationDeliveryOptions = Readonly<{
  /** Stable id propagated to the destination as `event_id`. */
  eventId?: string;
  /** Durable retries must attempt the destination again after a failure. */
  skipDedup?: boolean;
}>;

/** Header names whose values must never be persisted with notification
 * delivery attempts (kanban 17). Response headers can carry upstream
 * credentials (Set-Cookie sessions, Authorization echoes, proxy auth),
 * internal topology (Server, X-Powered-By), and tracing ids that leak
 * infrastructure detail. Matching is lowercase. */
const REDACTED_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "authorization",
  "proxy-authenticate",
  "proxy-authorization",
  "www-authenticate",
  "cookie",
  "x-api-key",
  "server",
  "x-powered-by",
  "forwarded",
  "via",
  "traceparent",
  "tracestate",
  "x-request-id",
  "x-forwarded-for",
  "x-real-ip",
]);

function responseHeaders(headers: Readonly<Headers>): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  headers.forEach((value, key): void => {
    const lower = key.toLowerCase();
    if (REDACTED_RESPONSE_HEADERS.has(lower)) {
      // Record the header's presence without its value: operators can still
      // see the endpoint set a cookie/auth challenge, but never its contents.
      result[lower] = ["[redacted]"];
      return;
    }
    result[lower] = [value];
  });
  return result;
}

/** Test seam for the redaction decision table. */
export function redactedHeaderNamesForTests(): ReadonlySet<string> {
  return REDACTED_RESPONSE_HEADERS;
}

async function resetSharedDeliveryState(): Promise<void> {
  await resetSharedStateImpl();
}

// ---------------------------------------------------------------------------
// Per-destination circuit breaker (kanban 7.8).
//
// A broken endpoint must not generate endless retry pressure. Each
// notification configuration tracks recent consecutive failures; after
// BREAKER_FAILURE_LIMIT trips in a row the breaker "opens" and deliveries are
// skipped (returning a fast, unsuccessful sentinel) until the cooldown
// elapses. A single successful delivery resets the failure count.
// ---------------------------------------------------------------------------
const BREAKER_FAILURE_LIMIT = 3;
const BREAKER_OPEN_MS = 60_000;

type BreakerState = Readonly<{ failures: number; openedAfterSample: number | null }>;
const breakers = new Map<string, BreakerState>();

/** Only exported for tests. */
export function breakerStateForTests(
  configurationId: string,
): Readonly<{ open: boolean; remainingMs: number; failures: number }> {
  const state = breakers.get(configurationId);
  if (state === undefined) return { open: false, remainingMs: 0, failures: 0 };
  const open = state.openedAfterSample !== null && Date.now() < state.openedAfterSample + BREAKER_OPEN_MS;
  if (open)
    return {
      open: true,
      remainingMs: state.openedAfterSample + BREAKER_OPEN_MS - Date.now(),
      failures: state.failures,
    };
  return { open: false, remainingMs: 0, failures: state.failures };
}

function recordBreakerFailure(configurationId: string): void {
  const current = breakers.get(configurationId);
  const failures = (current?.failures ?? 0) + 1;
  const openedAfterSample = failures >= BREAKER_FAILURE_LIMIT ? Date.now() : (current?.openedAfterSample ?? null);
  breakers.set(configurationId, { failures, openedAfterSample });
  // Mirror into the shared store (kanban 15): other replicas must see the
  // breaker trip without waiting for their own three failures. Fire-and-
  // forget: the local map already bounds this replica; shared convergence is
  // eventual and failures here only delay it.
  void sharedBreakerRecordFailure(configurationId).catch((): void => {
    /* shared state is best-effort; local breaker still protects this replica */
  });
}

function recordBreakerSuccess(configurationId: string): void {
  breakers.delete(configurationId);
  void sharedBreakerRecordSuccess(configurationId).catch((): void => {
    /* best-effort, same as failure mirroring */
  });
}

function breakerRefusesDelivery(configurationId: string): boolean {
  const state = breakers.get(configurationId);
  if (state === undefined) return false;
  const open = state.openedAfterSample !== null && Date.now() < state.openedAfterSample + BREAKER_OPEN_MS;
  // Once the cooldown elapses, reopen the breaker by clearing its state so the
  // next attempt re-enters the failure counter fresh.
  if (state.openedAfterSample !== null && !open) {
    breakers.delete(configurationId);
    return false;
  }
  return open;
}

// ---------------------------------------------------------------------------
// Logical-notification dedup (kanban 7.9).
//
// A run's status can be written more than once (retries, reconcile loops,
// webhook replays). These repeatedly call deliverRunNotifications with the
// same (runId, trigger, status). We keep a short in-process TTL so the SAME
// logical notification is emitted at most once per DEDUP_WINDOW_MS. A distinct
// trigger or a status change produces a fresh key and is always delivered.
// ---------------------------------------------------------------------------
const DEDUP_WINDOW_MS = 5_000;
const emittedKeys = new Map<string, number>();

/** Only exported for tests. */
export function resetDedupForTests(reset?: boolean): void {
  if (reset === true) emittedKeys.clear();
}

/** Only exported for tests: clear the replica-shared delivery state so a
 * test's breaker/dedup sequence starts from a clean slate. */
export async function resetSharedDeliveryStateForTests(): Promise<void> {
  return resetSharedDeliveryState();
}

function dedupSuppressed(scope: "run" | "assessment", key: string): boolean {
  const now = Date.now();
  const fullKey = `${scope}:${key}`;
  const prior = emittedKeys.get(fullKey);
  if (prior !== undefined && now - prior < DEDUP_WINDOW_MS) {
    return true;
  }
  // Not suppressed locally — the async wrapper (deliveryDeduplicated) consults
  // the shared store (kanban 16) so another replica's emission inside the
  // window suppresses this one too. The local map stays as the no-I/O fast
  // path.
  return false;
}

/** Record that a logical notification was emitted for a (scope, key). */
function dedupRecord(scope: "run" | "assessment", key: string): void {
  const now = Date.now();
  emittedKeys.set(`${scope}:${key}`, now);
  // Opportunistically prune stale entries so the map never grows unbounded.
  if (emittedKeys.size > 1_000) {
    for (const [mapKey, ts] of emittedKeys) {
      if (now - ts >= DEDUP_WINDOW_MS) emittedKeys.delete(mapKey);
    }
  }
}

/** Async dedup gate: local TTL map first (no I/O), then the shared store. */
export async function deliveryDeduplicated(scope: "run" | "assessment", key: string): Promise<boolean> {
  if (dedupSuppressed(scope, key)) return true;
  try {
    return await sharedDedupSuppressed(scope, key);
  } catch {
    // Shared state unavailable (DB hiccup): fail OPEN so notifications are
    // at-least-once rather than silently lost. Dedup is an optimization.
    return false;
  }
}

/** Record a logical emission in both the local TTL map and the shared store. */
export async function deliveryDedupRecord(scope: "run" | "assessment", key: string): Promise<void> {
  dedupRecord(scope, key);
  await sharedDedupRecord(scope, key).catch((): void => {
    /* best-effort: worst case a duplicate notification on failover */
  });
}

// Last delivery outcome per configuration (issue #633): surfaced on the
// configuration resource so failures are visible without reading server
// logs. In-process like the breaker and ownership state, bounded and
// evicted; a restart simply reports unknown until the next send.
type LastDelivery = Readonly<{ sentAt: string; successful: boolean; code: string; error: string | null }>;
const lastDeliveries = new Map<string, LastDelivery>();
const LAST_DELIVERY_CAP = 500;

function recordLastDelivery(configurationId: string, delivery: NotificationDelivery): void {
  // The surface is readable beyond managers, so the error is a fixed
  // summary keyed by the failure code: upstream bodies can echo secrets
  // back (CodeRabbit review, issue #633 follow-up).
  lastDeliveries.set(configurationId, {
    sentAt: delivery.sentAt,
    successful: delivery.successful,
    code: delivery.code,
    error: delivery.successful ? null : `Delivery failed with code ${delivery.code}.`,
  });
  if (lastDeliveries.size > LAST_DELIVERY_CAP) {
    const oldest = lastDeliveries.keys().next();
    if (!oldest.done) lastDeliveries.delete(oldest.value);
  }
}

/** Last delivery outcome for API surfacing; null when nothing was sent yet. */
export function lastDeliveryForResource(configurationId: string): Record<string, unknown> | null {
  const last = lastDeliveries.get(configurationId) ?? null;
  if (last === null) return null;
  // JSON:API attributes use kebab-case; the frontend reads "sent-at".
  return { "sent-at": last.sentAt, successful: last.successful, code: last.code, error: last.error };
}
export async function postNotification(
  configuration: NotificationConfiguration,
  payload: Readonly<Record<string, unknown>>,
): Promise<NotificationDelivery> {
  if (breakerRefusesDelivery(configuration.id)) {
    const refused: NotificationDelivery = {
      body: `Destination temporarily disabled by circuit breaker (${BREAKER_OPEN_MS / 1000}s cooldown).`,
      code: "0",
      headers: {},
      sentAt: new Date().toISOString(),
      successful: false,
      url: configuration.url,
      attempts: 0,
    };
    recordLastDelivery(configuration.id, refused);
    return refused;
  }
  const delivery = await doPostNotification(configuration, payload);
  recordLastDelivery(configuration.id, delivery);
  return delivery;
}

async function doPostNotification(
  configuration: NotificationConfiguration,
  payload: Readonly<Record<string, unknown>>,
): Promise<NotificationDelivery> {
  if (configuration.destinationType === "email") {
    return deliverEmailNotification(configuration, payload);
  }

  const render = renderPayloadForDestination(configuration, payload);
  const body = render.body;
  const headers: Record<string, string> = { "Content-Type": render.contentType };
  if (configuration.destinationType === "generic" && configuration.token !== null) {
    try {
      headers["X-TFE-Notification-Signature"] = createHmac("sha512", await decryptSecret(configuration.token))
        .update(body)
        .digest("hex");
    } catch (error: unknown) {
      recordBreakerFailure(configuration.id);
      return {
        body: error instanceof Error ? error.message : String(error),
        code: "422",
        headers: {},
        sentAt: new Date().toISOString(),
        successful: false,
        url: configuration.url,
        attempts: 0,
      };
    }
  }

  let lastResponse: Response | undefined;
  let lastError = "";
  const allowPrivate = envFlag("TERRENCE_ALLOW_PRIVATE_URLS");
  const destination = await resolveExternalUrl(configuration.url, allowPrivate);
  if ("error" in destination) {
    return {
      body: destination.error,
      code: "422",
      headers: {},
      sentAt: new Date().toISOString(),
      successful: false,
      url: configuration.url,
      attempts: 0,
    };
  }
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      lastResponse = await fetchResolvedExternalUrl(destination.target, {
        method: "POST",
        headers,
        body,
        timeoutMs: 5_000,
        maxResponseBytes: 16_384,
      });
      const responseBody = await lastResponse.text();
      if (lastResponse.ok || (lastResponse.status < 500 && lastResponse.status !== 429)) {
        // Reachable endpoint: the breaker resets regardless of HTTP status
        // (a 4xx means the destination is up and responding).
        recordBreakerSuccess(configuration.id);
        return {
          body: responseBody.slice(0, 16_384),
          code: String(lastResponse.status),
          headers: responseHeaders(lastResponse.headers),
          sentAt: new Date().toISOString(),
          successful: lastResponse.ok,
          url: configuration.url,
          attempts: attempt,
        };
      }
      lastError = responseBody;
    } catch (error: unknown) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  // Exhausted retries while the endpoint was unreachable, timing out, or
  // consistently 5xx/429 — count this toward opening the circuit breaker.
  recordBreakerFailure(configuration.id);
  return {
    body: lastError.slice(0, 16_384),
    code: lastResponse === undefined ? "0" : String(lastResponse.status),
    headers: lastResponse === undefined ? {} : responseHeaders(lastResponse.headers),
    sentAt: new Date().toISOString(),
    successful: false,
    url: configuration.url,
    attempts: 3,
  };
}

/**
 * Build a human-readable subject/body for email notifications from the
 * generic payload shape shared by run and assessment notifications.
 */
function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character): string =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character] ?? character,
  );
}

function emailContent(
  payload: Readonly<Record<string, unknown>>,
): Readonly<{ subject: string; text: string; html: string }> {
  const notifications = Array.isArray(payload["notifications"]) ? payload["notifications"] : [];
  const first = (notifications[0] ?? {}) as Readonly<Record<string, unknown>>;
  const message =
    typeof first["message"] === "string" && first["message"] !== "" ? first["message"] : "Terrence notification";
  const workspace = typeof payload["workspace_name"] === "string" ? payload["workspace_name"] : undefined;
  const subject = workspace === undefined ? message : `${message} - ${workspace}`;

  const lines: string[] = [];
  if (workspace !== undefined) lines.push(`Workspace: ${workspace}`);
  if (typeof payload["organization_name"] === "string") lines.push(`Organization: ${payload["organization_name"]}`);
  if (typeof payload["run_id"] === "string") lines.push(`Run: ${payload["run_id"]}`);
  if (typeof first["trigger"] === "string") lines.push(`Trigger: ${first["trigger"]}`);
  if (typeof first["run_status"] === "string") lines.push(`Status: ${first["run_status"]}`);
  if (typeof payload["run_message"] === "string" && payload["run_message"] !== "")
    lines.push(`Message: ${payload["run_message"]}`);
  if (typeof payload["run_url"] === "string") lines.push(`Details: ${payload["run_url"]}`);
  const text = lines.join("\n");
  const htmlLines = lines.map((line): string => {
    const separator = line.indexOf(": ");
    if (separator === -1) return `<p>${escapeHtml(line)}</p>`;
    const label = escapeHtml(line.slice(0, separator));
    const value = escapeHtml(line.slice(separator + 2));
    return `<p><strong>${label}:</strong> ${value}</p>`;
  });
  return { subject, text, html: `<html><body>${htmlLines.join("")}</body></html>` };
}

// Resolve against the current subscription owner. A workspace can transfer to
// another organization and membership can be revoked after configuration.
function emailOrganization(configuration: NotificationConfiguration): SQL | undefined {
  if (configuration.workspaceId !== null)
    return inArray(
      organizationMemberships.orgId,
      db.select({ orgId: workspaces.orgId }).from(workspaces).where(eq(workspaces.id, configuration.workspaceId)),
    );
  if (configuration.projectId !== null)
    return inArray(
      organizationMemberships.orgId,
      db.select({ orgId: projects.orgId }).from(projects).where(eq(projects.id, configuration.projectId)),
    );
  if (configuration.teamId !== null)
    return inArray(
      organizationMemberships.orgId,
      db.select({ orgId: teams.orgId }).from(teams).where(eq(teams.id, configuration.teamId)),
    );
  return undefined;
}

function emailAudience(configuration: NotificationConfiguration): SQL | undefined {
  // Older PATCH responses could leave the all-members flag set alongside
  // explicit users. Never expand a selected recipient list into a broadcast.
  const ids = configuration.emailUserIds ?? [];
  if (ids.length > 0) return inArray(organizationMemberships.userId, ids);
  if (!configuration.emailAllMembers) return undefined;
  if (configuration.teamId !== null) {
    return inArray(
      organizationMemberships.userId,
      db
        .select({ userId: teamMemberships.userId })
        .from(teamMemberships)
        .where(eq(teamMemberships.teamId, configuration.teamId)),
    );
  }
  if (configuration.projectId !== null) {
    // Projects have no standalone member table. Include owners and members
    // of assigned teams, without collecting the whole organization in JS.
    const assigned = db
      .select({ userId: teamMemberships.userId })
      .from(teamMemberships)
      .innerJoin(teamProjects, eq(teamProjects.teamId, teamMemberships.teamId))
      .innerJoin(teams, eq(teams.id, teamMemberships.teamId))
      .innerJoin(projects, and(eq(projects.id, teamProjects.projectId), eq(projects.orgId, teams.orgId)))
      .where(eq(teamProjects.projectId, configuration.projectId));
    return or(eq(organizationMemberships.role, "owner"), inArray(organizationMemberships.userId, assigned));
  }
  return undefined;
}

async function emailRecipientList(configuration: NotificationConfiguration): Promise<readonly string[]> {
  const recipients = new Set(configuration.emailAddresses ?? []);
  const audience = emailAudience(configuration);
  if (audience === undefined) return [...recipients];
  const organization = emailOrganization(configuration);
  if (organization === undefined) return [...recipients];
  const rows = await db
    .select({ email: users.email })
    .from(organizationMemberships)
    .innerJoin(users, eq(users.id, organizationMemberships.userId))
    .where(
      and(
        organization,
        audience,
        eq(organizationMemberships.status, "active"),
        isNull(users.deletedAt),
        or(isNull(users.isSuspended), eq(users.isSuspended, false)),
      ),
    );
  for (const row of rows) if (row.email !== null && row.email !== "") recipients.add(row.email);
  return [...recipients];
}

type CompleteEmailConfiguration = Readonly<{ host: string; senderEmail: string }>;

function emailConfigurationOrMissing(
  enabled: boolean,
  host: string | null,
  senderEmail: string | null,
  recipientCount: number,
): string | CompleteEmailConfiguration {
  if (!enabled) return "SMTP is disabled";
  if (host === null) return "SMTP host is not configured";
  if (senderEmail === null) return "SMTP sender email is not configured";
  if (recipientCount === 0) return "no email recipients";
  return { host, senderEmail };
}

async function smtpNotificationSettings(
  smtp: Readonly<Record<string, unknown>>,
  host: string,
  senderEmail: string,
): Promise<Parameters<typeof sendEmail>[0]> {
  return {
    host,
    port: typeof smtp["port"] === "number" ? smtp["port"] : 25,
    username: typeof smtp["username"] === "string" && smtp["username"] !== "" ? smtp["username"] : null,
    password: typeof smtp["password"] === "string" ? smtp["password"] : null,
    senderEmail,
    auth: smtp["auth"] === "none" || smtp["auth"] === "login" || smtp["auth"] === "plain" ? smtp["auth"] : "plain",
    encryption: isSmtpEncryption(smtp["encryption"]) ? smtp["encryption"] : null,
  };
}

/**
 * Deliver an email notification through the organization's SMTP settings.
 * Without configured SMTP the delivery is recorded as unsuccessful, so
 * admins see the failure instead of silently losing notifications.
 */
async function deliverEmailNotification(
  configuration: NotificationConfiguration,
  payload: Readonly<Record<string, unknown>>,
): Promise<NotificationDelivery> {
  const smtp = await getSettings("smtp");
  const enabled = smtp["enabled"] === true;
  const host = typeof smtp["host"] === "string" && smtp["host"] !== "" ? smtp["host"] : null;
  const senderEmail =
    typeof smtp["sender-email"] === "string" && smtp["sender-email"] !== "" ? smtp["sender-email"] : null;
  const recipientList = await emailRecipientList(configuration);
  const now = new Date().toISOString();

  const emailConfiguration = emailConfigurationOrMissing(enabled, host, senderEmail, recipientList.length);
  if (typeof emailConfiguration === "string") {
    return {
      body: `Email delivery skipped: ${emailConfiguration}`,
      code: "0",
      headers: {},
      sentAt: now,
      successful: false,
      url: "",
      attempts: 0,
    };
  }

  const { subject, text, html } = emailContent(payload);
  try {
    await sendEmail(await smtpNotificationSettings(smtp, emailConfiguration.host, emailConfiguration.senderEmail), {
      to: recipientList,
      subject,
      text,
      html,
    });
    recordBreakerSuccess(configuration.id);
    return {
      body: `Sent to ${recipientList.join(", ")}`,
      code: "250",
      headers: {},
      sentAt: new Date().toISOString(),
      successful: true,
      url: "",
      attempts: 1,
    };
  } catch (error: unknown) {
    recordBreakerFailure(configuration.id);
    const message = error instanceof Error ? error.message : String(error);
    return {
      body: message.slice(0, 16_384),
      code: "0",
      headers: {},
      sentAt: new Date().toISOString(),
      successful: false,
      url: "",
      attempts: 1,
    };
  }
}

function runNotificationMessage(trigger: string, status: string): string {
  switch (trigger) {
    case "run:created":
      return "Run Created";
    case "run:planning":
      return "Run Planning";
    case "run:needs_attention":
      return "Run Needs Attention";
    case "run:applying":
      return "Run Applying";
    case "run:completed":
      return "Run Completed";
    case "run:errored":
      return `Run ${status === "canceled" ? "Canceled" : "Errored"}`;
    case "run:confirmed":
      return "Run Confirmed";
    default:
      return trigger;
  }
}

// ---------------------------------------------------------------------------
// Rich destination adapters (kanban 7.11).
//
// Generic webhook destinations receive the raw structured JSON payload. When a
// notification is configured for Slack or Microsoft Teams we instead render a
// destination-native structured payload (Slack blocks / Teams MessageCard) that
// surfaces the same high-signal fields — what happened, which run/workspace,
// who triggered it, and where to look — without the caller needing to choose a
// format. The generic wire contract is untouched (fully additive).
// ---------------------------------------------------------------------------
type DestinationRender = Readonly<{ body: string; contentType: string }>;

type NotificationSummary = {
  title: string;
  subtext: string;
  fields: readonly Readonly<{ label: string; value: string }>[];
  linkLabel: string;
  linkUrl: string;
  status?: string;
};

function safeJson(value: unknown, fallback: string): string {
  try {
    return JSON.stringify(value) ?? fallback;
  } catch {
    return fallback;
  }
}

function stringify(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "object") {
    if (Array.isArray(value)) return value.length === 0 ? "" : String(value.length);
    return safeJson(value, "");
  }
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "symbol") return value.toString();
  if (typeof value === "function") return value.name;
  return "";
}

function firstUrl(payload: Readonly<Record<string, unknown>>): string {
  const candidates = [payload["run_url"], payload["change_request_url"]];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  // Assessment notifications carry the result under `details`.
  const details = payload["details"] as Readonly<Record<string, unknown>> | undefined;
  const newResult = details?.["new_assessment_result"] as Readonly<Record<string, unknown>> | undefined;
  if (typeof newResult?.["url"] === "string" && newResult["url"].length > 0) return newResult["url"];
  return "";
}

type NotificationRecord = Readonly<Record<string, unknown>>;

function notificationMessage(payload: NotificationRecord, notification: NotificationRecord | undefined): string {
  return typeof notification?.["message"] === "string" && notification["message"].length > 0
    ? notification["message"]
    : typeof payload["message"] === "string"
      ? payload["message"]
      : "Terrence notification";
}

function addAssessmentFields(payload: NotificationRecord, addField: (label: string, value: unknown) => void): void {
  const details = payload["details"] as NotificationRecord | null | undefined;
  if (details === undefined || details === null) return;
  const result = details["new_assessment_result"] as NotificationRecord | undefined;
  const drifted = result?.["resources_drifted"];
  if (typeof drifted === "number") addField("Resources drifted", drifted);
  const checksFailed = result?.["checks_failed"] as number | undefined;
  if (typeof checksFailed === "number") addField("Failed checks", checksFailed);
}

function notificationStatus(payload: NotificationRecord, notification: NotificationRecord | undefined): unknown {
  return typeof payload["run_status"] === "string"
    ? payload["run_status"]
    : typeof payload["change_request_status"] === "string"
      ? payload["change_request_status"]
      : notification?.["run_status"];
}

function summarizePayload(payload: Readonly<Record<string, unknown>>): NotificationSummary {
  const notifications = payload["notifications"];
  const notification = (Array.isArray(notifications) ? notifications[0] : notifications) as
    | NotificationRecord
    | undefined;
  const message = notificationMessage(payload, notification);

  const fields: { label: string; value: string }[] = [];

  const addField = (label: string, value: unknown): void => {
    const text = stringify(value);
    if (text.length > 0) fields.push({ label, value: text });
  };

  addField("Organization", payload["organization_name"]);
  addField("Workspace", payload["workspace_name"]);
  addField("Run", payload["run_id"]);
  addField("Change request", payload["change_request_subject"]);
  addField("Triggered by", payload["run_created_by"] ?? payload["run_updated_by"]);
  addField("Status", payload["run_status"] ?? payload["change_request_status"] ?? notification?.["run_status"]);

  addAssessmentFields(payload, addField);

  const linkUrl = firstUrl(payload);
  const linkLabel = typeof payload["run_id"] === "string" ? "Open run" : "Open workspace";
  const status = notificationStatus(payload, notification);
  return {
    title: message,
    subtext: stringify(payload["run_message"] ?? payload["change_request_message"]),
    fields,
    linkLabel,
    linkUrl,
    ...(typeof status === "string" ? { status } : {}),
  };
}

function renderSlack(payload: Readonly<Record<string, unknown>>): string {
  const summary = summarizePayload(payload);
  const blocks: Record<string, unknown>[] = [
    { type: "header", text: { type: "plain_text", text: summary.title.slice(0, 150) } },
  ];
  if (summary.subtext.length > 0) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: summary.subtext.slice(0, 2_900) } });
  }
  if (summary.fields.length > 0) {
    const pairs: Record<string, unknown>[] = [];
    for (const field of summary.fields) {
      pairs.push({ type: "mrkdwn", text: `*${field.label}:* ${field.value.slice(0, 1_900)}` });
    }
    blocks.push({ type: "section", fields: pairs.slice(0, 10) });
  }
  const href = summary.linkUrl.length > 0 ? summary.linkUrl : "https://terrence.local";
  blocks.push({
    type: "actions",
    elements: [{ type: "button", text: { type: "plain_text", text: summary.linkLabel }, url: href }],
  });
  return JSON.stringify({ text: summary.title, blocks });
}

const FAILED_STATUS_COLORS: ReadonlySet<string> = new Set(["canceled", "errored", "force_canceled", "discarded"]);

/** Discord webhook embeds (issue #633): title, description, capped fields,
 * and a red accent for failure statuses, mirroring the Teams card. Field
 * limits are per Discord docs; the running budget enforces the 6,000-char
 * aggregate embed cap (CodeRabbit review) so oversized runs fail closed
 * into truncation instead of a Discord 400. */
function renderDiscord(payload: Readonly<Record<string, unknown>>): string {
  const summary = summarizePayload(payload);
  let budget = 6_000;
  const take = (text: string, perField: number): string => {
    const out = text.slice(0, Math.max(0, Math.min(perField, budget)));
    budget -= out.length;
    return out;
  };
  const title = take(summary.title, 256);
  const description = summary.subtext === "" ? "" : take(summary.subtext, 4096);
  const fields: { name: string; value: string; inline: boolean }[] = [];
  for (const field of summary.fields.slice(0, 10)) {
    if (budget <= 0) break;
    const name = take(field.label, 256);
    const value = take(field.value, 1024);
    if (name !== "" && value !== "") fields.push({ name, value, inline: true });
  }
  const embed: Record<string, unknown> = {
    title,
    color: summary.status !== undefined && FAILED_STATUS_COLORS.has(summary.status) ? 0xc0392b : 0x2b579a,
  };
  if (description !== "") embed["description"] = description;
  if (fields.length > 0) embed["fields"] = fields;
  if (summary.linkUrl !== "") embed["url"] = summary.linkUrl;
  return JSON.stringify({ content: summary.title.slice(0, 2000), embeds: [embed] });
}
function renderTeams(payload: Readonly<Record<string, unknown>>): string {
  const summary = summarizePayload(payload);
  const facts = summary.fields.slice(0, 10).map((field) => ({ name: field.label, value: field.value }));
  const card: Record<string, unknown> = {
    "@type": "MessageCard",
    "@context": "http://schema.org/extensions",
    // Failure states get the alert accent; everything else (including a run
    // with no status yet) keeps the default blue.
    themeColor: summary.status !== undefined && FAILED_STATUS_COLORS.has(summary.status) ? "c0392b" : "2b579a",
    summary: summary.title,
    title: summary.title,
  };
  if (summary.subtext.length > 0) card["text"] = summary.subtext;
  if (facts.length > 0) card["sections"] = [{ facts }];
  if (summary.linkUrl.length > 0) {
    card["potentialAction"] = [
      { "@type": "OpenUri", name: summary.linkLabel, targets: [{ os: "default", uri: summary.linkUrl }] },
    ];
  }
  return JSON.stringify(card);
}

export function renderPayloadForDestination(
  configuration: NotificationConfiguration,
  payload: Readonly<Record<string, unknown>>,
): DestinationRender {
  if (configuration.destinationType === "slack") {
    return { body: renderSlack(payload), contentType: "application/json" };
  }
  if (configuration.destinationType === "discord") {
    return { body: renderDiscord(payload), contentType: "application/json" };
  }
  if (configuration.destinationType === "microsoft-teams") {
    return { body: renderTeams(payload), contentType: "application/json" };
  }
  return { body: safeJson(payload, "{}"), contentType: "application/json" };
}

// ---------------------------------------------------------------------------
// Destination ownership verification (kanban 7.7).
//
// Verifying that a webhook URL actually belongs to the operator prevents both
// mis-configuration and sending orchestration payloads to a URL the operator
// does not control. The flow is a one-time challenge/echo handshake:
//
//   1. The caller requests verification; we POST a payload containing a fresh
//      `ownership_challenge` token to the destination.
//   2. The destination proves ownership by echoing that exact token — either
//      in its HTTP response body or in the `X-Terrence-Ownership-Challenge`
//      response header.
//   3. If the echo matches, the configuration is recorded as ownership-verified
//      (in-process, with a TTL). Verification is OPTIONAL: enabling notifications
//      never depends on it, so existing deployments are unaffected.
//
// The verification outcome is surfaced via a dedicated endpoint and recorded
// in-process purely to let operators confirm, before enablement, that the
// endpoint is genuinely theirs.
// ---------------------------------------------------------------------------
const OWNERSHIP_VERIFIED_TTL_MS = 30 * 60 * 1_000; // 30 minutes
const ownershipVerified = new Map<string, number>();

/** Only exported for tests. */
export function isOwnershipVerified(configurationId: string): boolean {
  const ts = ownershipVerified.get(configurationId);
  if (ts === undefined) return false;
  if (Date.now() - ts < OWNERSHIP_VERIFIED_TTL_MS) return true;
  ownershipVerified.delete(configurationId);
  return false;
}

export function recordOwnershipVerified(configurationId: string): void {
  ownershipVerified.set(configurationId, Date.now());
}

export type OwnershipVerification = Readonly<{
  successful: boolean;
  echoed: string | null;
  bodyLacksEcho: boolean;
  headerLacksEcho: boolean;
}>;

/**
 * POST a one-time `ownership_challenge` to the destination and verify the
 * destination echoes it back (response body or header). Returns a structured
 * result with the echo outcome so the caller can surface a clear error.
 */
export async function verifyDestinationOwnership(
  configuration: NotificationConfiguration,
): Promise<OwnershipVerification> {
  const challenge = crypto.randomUUID();
  const payload: Record<string, unknown> = {
    payload_version: 1,
    notification_configuration_id: configuration.id,
    ownership_challenge: challenge,
    ownership_verification: true,
  };

  const allowPrivate = envFlag("TERRENCE_ALLOW_PRIVATE_URLS");
  const destination = await resolveExternalUrl(configuration.url, allowPrivate);
  if ("error" in destination) {
    return { successful: false, echoed: null, bodyLacksEcho: true, headerLacksEcho: true };
  }

  let response: Response;
  try {
    response = await fetchResolvedExternalUrl(destination.target, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      timeoutMs: 5_000,
      maxResponseBytes: 4_096,
    });
  } catch {
    return { successful: false, echoed: null, bodyLacksEcho: true, headerLacksEcho: true };
  }

  // Reading the response body is bounded so a malicious/hostile endpoint cannot
  // force us to buffer an unbounded payload. An explicit `X-Terrence-Ownership-Challenge`
  // response header is the verification condition; body reflection alone is a
  // weaker proof (a generic echo server echoes anything, including our token)
  // and is not sufficient on its own.
  const boundedBody = await response
    .arrayBuffer()
    .then((buffer): string => new TextDecoder().decode(buffer).slice(0, 4096))
    .catch(() => "");
  const headerEcho = response.headers.get("x-terrence-ownership-challenge") ?? "";
  const bodyLacksEcho = !boundedBody.includes(challenge);
  const headerLacksEcho = headerEcho !== challenge;

  const successful = !headerLacksEcho;
  if (successful) recordOwnershipVerified(configuration.id);
  return { successful, echoed: boundedBody.slice(0, 256), bodyLacksEcho, headerLacksEcho };
}

type NotificationRunRow = DeepReadonly<typeof runs.$inferSelect>;
type NotificationWorkspaceRow = DeepReadonly<typeof workspaces.$inferSelect>;

async function loadNotifiableRun(
  runId: string,
): Promise<{ run: NotificationRunRow; workspace: NotificationWorkspaceRow } | null> {
  const run = await db.query.runs.findFirst({ where: eq(runs.id, runId) });
  if (run === undefined) return null;
  const workspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, run.workspaceId) });
  if (workspace === undefined) return null;

  // the reference format parity: notifications are not delivered for local-execution runs.
  if (workspace.executionMode === "local") {
    return null;
  }

  // the reference format parity: notifications are not delivered for speculative runs
  // (e.g. runs queued from VCS pull-request comments).
  if (run.configurationVersionId !== null) {
    const configurationVersion = await db.query.configurationVersions.findFirst({
      where: eq(configurationVersions.id, run.configurationVersionId),
      columns: { speculative: true },
    });
    if (configurationVersion?.speculative === true) {
      return null;
    }
  }
  return { run, workspace };
}

async function matchingConfigurations(
  configurations: readonly NotificationConfiguration[],
  workspaceId: string,
  trigger: string,
): Promise<NotificationConfiguration[]> {
  const candidates = (await withoutProjectExclusions(configurations, workspaceId)).filter(
    (configuration: NotificationConfiguration): boolean =>
      configuration.enabled === true && configuration.triggers.includes(trigger),
  );
  // Snoozes suppress repetitive low-priority events at the destination, while
  // critical failures remain visible. The state is shared across replicas and
  // expires automatically, so a muted endpoint cannot hide a later incident.
  return (
    await Promise.all(
      candidates.map(
        async (configuration): Promise<NotificationConfiguration | null> =>
          (await notificationSnoozedForTrigger(configuration.id, trigger)) ? null : configuration,
      ),
    )
  ).filter((configuration): configuration is NotificationConfiguration => configuration !== null);
}

function runPageUrl(
  run: NotificationRunRow,
  workspace: NotificationWorkspaceRow,
  organization: Readonly<{ name?: string | null }> | undefined,
): string {
  const baseUrl = process.env["PUBLIC_URL"] ?? "http://localhost";
  return new URL(
    `/app/${encodeURIComponent(organization?.name ?? workspace.orgId)}/workspaces/${encodeURIComponent(workspace.name)}/runs/${encodeURIComponent(run.id)}`,
    baseUrl,
  ).toString();
}

async function postRunNotifications(
  matching: readonly NotificationConfiguration[],
  input: Readonly<{
    run: NotificationRunRow;
    workspace: NotificationWorkspaceRow;
    organization: Readonly<{ name: string | null }> | undefined;
    creator: Readonly<{ username: string | null }> | undefined;
    runUrl: string;
    updatedAt: string;
    runStatus: string;
    trigger: string;
    eventId: string | undefined;
  }>,
): Promise<NotificationDelivery[]> {
  return Promise.all(
    matching.map(
      async (configuration: NotificationConfiguration): Promise<NotificationDelivery> =>
        postNotification(configuration, {
          payload_version: 1,
          ...(input.eventId === undefined ? {} : { event_id: input.eventId }),
          notification_configuration_id: configuration.id,
          run_url: input.runUrl,
          run_id: input.run.id,
          run_message: input.run.message ?? "",
          run_created_at: new Date(input.run.createdAt).toISOString(),
          run_created_by: input.creator?.username ?? null,
          workspace_id: input.workspace.id,
          workspace_name: input.workspace.name,
          organization_name: input.organization?.name ?? input.workspace.orgId,
          notifications: [
            {
              message: runNotificationMessage(input.trigger, input.runStatus),
              trigger: input.trigger,
              run_status: input.runStatus,
              run_updated_at: input.updatedAt,
              run_updated_by: input.creator?.username ?? null,
            },
          ],
        }),
    ),
  );
}

export async function deliverRunNotifications(
  runId: string,
  trigger: string,
  statusOverride?: string,
  options: RunNotificationDeliveryOptions = {},
): Promise<NotificationDelivery[]> {
  const loaded = await loadNotifiableRun(runId);
  if (loaded === null) return [];
  const { run, workspace } = loaded;

  const [organization, creator, configurations] = await Promise.all([
    db.query.organizations.findFirst({ where: eq(organizations.id, workspace.orgId) }),
    run.createdBy === null
      ? Promise.resolve(undefined)
      : db.query.users.findFirst({ where: eq(users.id, run.createdBy) }),
    db.query.notificationConfigurations.findMany({
      where:
        workspace.projectId === null
          ? eq(notificationConfigurations.workspaceId, workspace.id)
          : or(
              eq(notificationConfigurations.workspaceId, workspace.id),
              eq(notificationConfigurations.projectId, workspace.projectId),
            ),
    }),
  ]);

  const matching = await matchingConfigurations(configurations, workspace.id, trigger);
  const runStatus = statusOverride ?? run.status;

  const dedupKey = `${run.id}:${trigger}:${runStatus}`;
  if (options.skipDedup !== true && (await deliveryDeduplicated("run", dedupKey))) {
    return [];
  }
  // Only record the logical emission when there is at least one matching
  // destination and a delivery will actually be attempted, so a config-less
  // or breaker-closed run does not consume the dedup window.
  if (matching.length > 0 && options.skipDedup !== true) {
    await deliveryDedupRecord("run", dedupKey);
  }

  return postRunNotifications(matching, {
    run,
    workspace,
    organization,
    creator,
    runUrl: runPageUrl(run, workspace, organization),
    updatedAt: new Date().toISOString(),
    runStatus,
    trigger,
    eventId: options.eventId,
  });
}

function runNotificationEventId(runId: string, trigger: string, status: string): string {
  return ["run", runId, trigger, status].map(encodeURIComponent).join(":");
}

/**
 * Persist a run notification in the caller's transaction. The event id is
 * derived from the logical transition, so repeated enqueue attempts are safe.
 */
export async function enqueueRunNotificationOutboxTx(
  database: DeepReadonly<typeof db>,
  runId: string,
  trigger: string,
  status: string,
): Promise<void> {
  await enqueueOutboxEventTx(database, {
    id: runNotificationEventId(runId, trigger, status),
    topic: RUN_NOTIFICATION_OUTBOX_TOPIC,
    payload: { runId, trigger, status },
  });
}

/** Persist a run notification outside a larger domain transaction. */
export async function enqueueRunNotificationOutbox(
  runId: string,
  trigger: string,
  statusOverride?: string,
): Promise<void> {
  const run = await db.query.runs.findFirst({ where: eq(runs.id, runId), columns: { status: true } });
  if (run === undefined) return;
  const status = statusOverride ?? run.status;
  await enqueueOutboxEvent({
    id: runNotificationEventId(runId, trigger, status),
    topic: RUN_NOTIFICATION_OUTBOX_TOPIC,
    payload: { runId, trigger, status },
  });
}

export function queueRunNotification(runId: string, trigger: string, status?: string): void {
  void enqueueRunNotificationOutbox(runId, trigger, status).catch((error: unknown): void => {
    console.error(`[terrence] Failed to deliver ${trigger} notification for run ${runId}:`, error);
  });
}

type AssessmentResult = DeepReadonly<typeof assessmentResults.$inferSelect>;

function assessmentNotificationResult(result: AssessmentResult, baseUrl: string): Record<string, unknown> {
  return {
    id: result.id,
    url: new URL(`/api/v2/assessment-results/${encodeURIComponent(result.id)}`, baseUrl).toString(),
    succeeded: result.succeeded === true,
    drifted: result.drifted === true,
    all_checks_succeeded: result.allChecksSucceeded === true,
    resources_drifted: result.resourcesDrifted,
    resources_undrifted: result.resourcesUndrifted,
    checks_passed: result.checksPassed,
    checks_failed: result.checksFailed,
    checks_errored: result.checksErrored,
    checks_unknown: result.checksUnknown,
    created_at: new Date(result.createdAt).toISOString(),
  };
}

export async function deliverAssessmentNotifications(
  assessmentResultId: string,
  trigger: "assessment:drifted" | "assessment:check_failure" | "assessment:failed",
): Promise<NotificationDelivery[]> {
  const result = await db.query.assessmentResults.findFirst({
    where: eq(assessmentResults.id, assessmentResultId),
  });
  if (result === undefined) return [];
  const workspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, result.workspaceId) });
  if (workspace === undefined) return [];

  if (await deliveryDeduplicated("assessment", `${assessmentResultId}:${trigger}`)) {
    return [];
  }

  const [organization, prior, configurations] = await Promise.all([
    db.query.organizations.findFirst({ where: eq(organizations.id, workspace.orgId) }),
    db.query.assessmentResults.findFirst({
      where: and(eq(assessmentResults.workspaceId, workspace.id), lt(assessmentResults.createdAt, result.createdAt)),
      orderBy: [desc(assessmentResults.createdAt)],
    }),
    db.query.notificationConfigurations.findMany({
      where:
        workspace.projectId === null
          ? eq(notificationConfigurations.workspaceId, workspace.id)
          : or(
              eq(notificationConfigurations.workspaceId, workspace.id),
              eq(notificationConfigurations.projectId, workspace.projectId),
            ),
    }),
  ]);

  const candidates = (await withoutProjectExclusions(configurations, workspace.id)).filter(
    (configuration: NotificationConfiguration): boolean =>
      configuration.enabled === true && configuration.triggers.includes(trigger),
  );
  const matching = (
    await Promise.all(
      candidates.map(
        async (configuration): Promise<NotificationConfiguration | null> =>
          (await notificationSnoozedForTrigger(configuration.id, trigger)) ? null : configuration,
      ),
    )
  ).filter((configuration): configuration is NotificationConfiguration => configuration !== null);
  const baseUrl = process.env["PUBLIC_URL"] ?? "http://localhost";
  const messages = {
    "assessment:drifted": "Drift Detected",
    "assessment:check_failure": "Continuous Validation Check Failed",
    "assessment:failed": "Health Assessment Errored",
  } as const;

  if (matching.length > 0) {
    await deliveryDedupRecord("assessment", `${assessmentResultId}:${trigger}`);
  }

  return Promise.all(
    matching.map(
      async (configuration: NotificationConfiguration): Promise<NotificationDelivery> =>
        postNotification(configuration, {
          payload_version: "2",
          notification_configuration_id: configuration.id,
          notification_configuration_url: new URL(
            `/api/v2/notification-configurations/${encodeURIComponent(configuration.id)}`,
            baseUrl,
          ).toString(),
          trigger_scope: "assessment",
          trigger,
          message: messages[trigger],
          details: {
            new_assessment_result: assessmentNotificationResult(result, baseUrl),
            prior_assessment_result: prior === undefined ? null : assessmentNotificationResult(prior, baseUrl),
            workspace_id: workspace.id,
            workspace_name: workspace.name,
            organization_name: organization?.name ?? workspace.orgId,
          },
        }),
    ),
  );
}

export function queueAssessmentNotification(
  assessmentResultId: string,
  trigger: "assessment:drifted" | "assessment:check_failure" | "assessment:failed",
): void {
  void deliverAssessmentNotifications(assessmentResultId, trigger).catch((error: unknown): void => {
    console.error(`[terrence] Failed to deliver ${trigger} notification for assessment ${assessmentResultId}:`, error);
  });
}

async function deliverExplorerBulkActionNotifications(recordId: string): Promise<NotificationDelivery[]> {
  const record = await db.query.explorerBulkActionRecords.findFirst({
    where: eq(explorerBulkActionRecords.id, recordId),
  });
  if (record === undefined) return [];
  const workspace = await db.query.workspaces.findFirst({
    where: eq(workspaces.id, record.workspaceId),
  });
  if (workspace === undefined) return [];

  const [organization, configurations] = await Promise.all([
    db.query.organizations.findFirst({ where: eq(organizations.id, workspace.orgId) }),
    db.query.notificationConfigurations.findMany({
      where: or(
        eq(notificationConfigurations.workspaceId, workspace.id),
        eq(notificationConfigurations.projectId, workspace.projectId ?? ""),
      ),
    }),
  ]);

  // Also find team-scoped notification configurations for teams associated with this workspace.
  const workspaceTeams = await db.query.teamWorkspaces.findMany({
    where: eq(teamWorkspaces.workspaceId, workspace.id),
  });
  const teamIds: string[] = workspaceTeams.map((tw: Readonly<{ teamId: string }>): string => tw.teamId);
  const teamConfigurations =
    teamIds.length > 0
      ? await db.query.notificationConfigurations.findMany({
          where: or(...teamIds.map((id: string) => eq(notificationConfigurations.teamId, id))),
        })
      : [];

  const allConfigurations = await withoutProjectExclusions([...configurations, ...teamConfigurations], workspace.id);
  const matching = allConfigurations.filter(
    (configuration: NotificationConfiguration): boolean =>
      configuration.enabled === true && configuration.triggers.includes("team:change_request"),
  );

  // The field names and trigger value are provider wire compatibility fields.
  // There is no detail page for the Explorer artifact, so the URL is honest null.
  return Promise.all(
    matching.map(
      async (configuration: NotificationConfiguration): Promise<NotificationDelivery> =>
        postNotification(configuration, {
          payload_version: 1,
          notification_configuration_id: configuration.id,
          change_request_id: record.id,
          change_request_subject: record.subject,
          change_request_message: record.message,
          change_request_status: record.status,
          change_request_url: null,
          workspace_id: workspace.id,
          workspace_name: workspace.name,
          organization_name: organization?.name ?? workspace.orgId,
          notifications: [
            {
              message: "Change Request Created",
              trigger: "team:change_request",
              change_request_subject: record.subject,
              change_request_status: record.status,
            },
          ],
        }),
    ),
  );
}

export async function queueExplorerBulkActionNotification(recordId: string): Promise<void> {
  try {
    await deliverExplorerBulkActionNotifications(recordId);
  } catch (error: unknown) {
    console.error(
      `[terrence] Failed to deliver team:change_request notification for Explorer bulk-action record ${recordId}:`,
      error,
    );
  }
}
