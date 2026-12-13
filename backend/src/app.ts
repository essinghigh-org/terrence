import { sitePresentationRoutes } from "./routes/site-presentation";
import { requestHostAllowed } from "./lib/request-host";
import { SettingsValidationError } from "./lib/settings-contract";
import { databaseConstraint } from "./lib/database-errors";
import { executionSetting, integerSetting } from "./lib/runtime-config";
import { Elysia } from "elysia";
import { parseQuery } from "elysia/parse-query";
import { frontendAssets, jsonAsset } from "./lib/frontend-assets";
import { rateLimit, type Context as RateLimitContext } from "elysia-rate-limit";
import { join } from "path";
import { readFileSync } from "node:fs";
import { envFlag } from "./lib/env";
import { authPlugin, authenticatedRateLimitKey } from "./auth";
import { distributedFixedWindowContext } from "./lib/distributed-rate-limit";
import { isPostgres } from "./db/driver";
import { sqliteWritesPaused } from "./db";
import { trustedClientIpForPeer, socketPeerAddress } from "./lib/client-ip";
import { recordRequestPeer } from "./lib/utils";
import { oauthPlugin } from "./oauth";
import { applyLoggingSettings, log } from "./lib/log";
import { parseTokenScopes, type TokenScopes } from "./lib/token-scopes";
import { strongDocumentEtag } from "./lib/utils";
import { setRequestTokenScopes, setRequestSiteAdmin, currentTokenScopes } from "./lib/request-scope";
import { beginAuditRequest, resetAuditRequest, setAuditPrincipal } from "./lib/audit-trail";
import { applySecurityHeaders, HSTS_VALUE, shouldSendHsts } from "./lib/security-headers";
import { recordRequestLatency, requestFinished, requestStarted } from "./lib/process-metrics";
import { API_BODY_LIMIT_BYTES, BodyTooLargeError, readBytesWithLimit, readTextWithLimit } from "./lib/body-limit";
import {
  acceptsJsonApi,
  isJsonApiContentType,
  isJsonApiResponseContentType,
  isJsonContentType,
  JSON_API_MEDIA_TYPE,
} from "./lib/media-types";
import { COMPATIBILITY_PROMISE } from "./lib/constants";
// 464: per-endpoint security/rate/body/audit classifications live in endpoint-policy.ts; app.ts reuses that single registry.
import {
  isUploadPath,
  scimMappingPath,
  scimSettingsPath,
  sensitivePath,
  sensitiveSsoPath,
  serverEndpointPath,
  workspaceRunHistoryPath,
} from "./lib/endpoint-policy";

const FRONTEND_DIR = join(import.meta.dir, "../../frontend/dist");
const FRONTEND_404 = join(FRONTEND_DIR, "404.html");
const FRONTEND_PUBLIC_404 = join(import.meta.dir, "../../frontend/public/404.html");
const serveFrontend = frontendAssets(FRONTEND_DIR);
const serveOpenApi = jsonAsset(join(import.meta.dir, "../openapi.json"));

// Branded server-level error page (built from frontend/public/404.html).
// Loaded once at startup; unknown paths get a real 404 with this page instead
// of a silent 200 empty body. Falls back to public/404.html or plain text when dist is missing.
// NOTE: this must stay synchronous — a top-level await here leaves `app` in
// TDZ for importers in the module graph (broke every test importing app).
let frontend404Html: string | null = null;
try {
  frontend404Html = readFileSync(FRONTEND_404, "utf8");
} catch {
  try {
    frontend404Html = readFileSync(FRONTEND_PUBLIC_404, "utf8");
  } catch {
    frontend404Html = null;
  }
}

// Import route plugins
import { healthRoutes } from "./routes/health";
import { systemHealthRoutes } from "./routes/health";
import { operationsRoutes } from "./routes/operations";
import { operationsIntelligenceRoutes } from "./routes/operations-intelligence";
import { accountRoutes } from "./routes/accounts";
import { userRoutes } from "./routes/users";
import { organizationRoutes } from "./routes/organizations";
import { varsetRoutes } from "./routes/varsets";
import { workspaceRoutes } from "./routes/workspaces";
import { runRoutes } from "./routes/runs";
import { stateVersionRoutes } from "./routes/state-versions";
import { configurationVersionRoutes } from "./routes/configuration-versions";
import { teamRoutes } from "./routes/teams";
import { projectRoutes } from "./routes/projects";
import { gpgKeyRoutes } from "./routes/gpg-keys";
import { registryRoutes } from "./routes/registry";
import { providerSetRoutes } from "./routes/provider-sets";
import { tokenTtlRoutes } from "./routes/token-ttl";
import { oidcConfigRoutes } from "./routes/oidc-configs";
import { hyokRoutes } from "./routes/hyok";
import { stackRoutes } from "./routes/stacks";
import { adminRoutes } from "./routes/admin";
import { scimAdminRoutes } from "./routes/scim-admin";
import { adminRegistrySharingRoutes } from "./routes/admin-registry-sharing";
import { systemAdminRoutes } from "./routes/system-admin";
import { policyRoutes } from "./routes/policies";
import { agentRoutes } from "./routes/agents";
import { agentApiRoutes } from "./routes/agent-api";
import { runTaskRoutes } from "./routes/run-tasks";
import { oauthClientRoutes } from "./routes/oauth-clients";
import { notificationRoutes } from "./routes/notifications";
import { mcpRoutes } from "./routes/mcp";
import { sshKeyRoutes } from "./routes/ssh-keys";
import { githubAppInstallationRoutes } from "./routes/github-app-installations";
import { miscRoutes } from "./routes/misc";
import { assessmentRoutes } from "./routes/assessments";
import { eventsRoutes } from "./routes/events";
import { policyEvaluationRoutes } from "./routes/policy-evaluations";
import { docsRoutes } from "./routes/docs";
import { workspaceTransferRoutes } from "./routes/workspace-transfers";
import { planExportRoutes } from "./routes/plan-exports";
import { cidrRangeRoutes } from "./routes/cidr-ranges";
import { avatarHandler } from "./routes/avatars";
import { scimRoutes } from "./routes/scim";
import { explorerRoutes } from "./routes/explorer";
import { teamProjectRoutes } from "./routes/team-projects";
import { organizationRoleRoutes } from "./routes/organization-roles";
import { organizationInvitationRoutes } from "./routes/organization-invitations";
import { emailVerificationRoutes } from "./routes/email-verification";
import { samlRoutes } from "./routes/saml";
import { oidcRoutes } from "./routes/oidc";
import { workloadIdentityRoutes } from "./routes/workload-identity";
import { credentialDoctorRoutes } from "./routes/credential-doctor";
import { providerIconRoutes } from "./routes/provider-icons";
import { actionsRoutes } from "./routes/actions";
import { registryArtifactTagsRoutes } from "./routes/registry-artifact-tags";
import { registryComponentsRoutes } from "./routes/registry-components";
import { platformRoutes } from "./routes/platform";
import { availableVersions } from "./binaryManager";
import { DurableJobBudgetError } from "./lib/durable-jobs";

// Store request metadata without polluting the set object
const requestMeta = new WeakMap<Request, { startTime: number; method: string; path: string; correlationId: string }>();

/** Collapse high-cardinality path segments (uuids, names, numeric ids) into
 * a stable bucket for aggregation, e.g. /api/v2/workspaces/ws-a-1/runs/run-9
 * -> /api/v2/workspaces/:id/runs/:id. Trailing detail is preserved for
 * known low-cardinality verbs (healthz, metrics). */
function pathnameBucket(path: string): string {
  // A segment is "static" only when it is empty (leading slash), an API
  // version (v1/v2), or a short lowercase word with no digits (healthz,
  // workspaces, runs). Anything else (uuids, names, numeric ids, hashes)
  // collapses to ":id".
  return path
    .split("/")
    .map((segment): string =>
      segment === "" || /^v\d{1,2}$/.test(segment) || /^[a-z][a-z-]{0,30}$/.test(segment) ? segment : ":id",
    )
    .join("/");
}

/** Scrub replayable bearer material out of request paths before they reach
 * log sinks (issue #609): the never-expiring run log capability token (the
 * UI polls these URLs repeatedly, multiplying exposure) and the invitation
 * accept token. Query strings are left for the query-parameter redaction;
 * everything else passes through untouched. */
export function redactPathSecrets(path: string): string {
  return path
    .replace(/(\/api\/v2\/runs\/[^/?#]+\/(?:plan|apply)\/log\/)[^/?#]+/, "$1[REDACTED]")
    .replace(/(\/api\/v2\/organization-invitations\/)[^/?#]+(\/accept)/, "$1[REDACTED]$2");
}

type HeaderGetter = { readonly get: (name: string) => string | null };
type CustomRequest = Readonly<{
  readonly url: string;
  readonly method: string;
  readonly headers: HeaderGetter;
  readonly text: () => Promise<string>;
}>;

type SetObject = Readonly<{ status?: number | string; headers: Readonly<Record<string, string | number>> }>;

type RequestContext = Readonly<{
  request: CustomRequest;
  server: RateLimitServer | null;
  set: SetObject;
}>;

type AfterHandleContext = Readonly<{
  request: CustomRequest;
  response: unknown;
  set: SetObject;
}>;

type ParseContext = Readonly<{
  request: CustomRequest;
  contentType: string;
}>;

type ParsedRequestBody = Record<string, unknown> | string | ArrayBuffer | null | undefined;

function requestHasBody(request: CustomRequest): boolean {
  const requestBody = (request as CustomRequest & { readonly body?: unknown }).body;
  if (requestBody !== undefined) return requestBody !== null;
  return Number(request.headers.get("content-length")) > 0 || request.headers.get("transfer-encoding") !== null;
}

function isRawBoundedTextPath(pathname: string): boolean {
  return (
    pathname === "/api/webhooks/github" ||
    pathname === "/api/webhooks/bitbucket" ||
    pathname === "/api/v2/webhooks/run-approval" ||
    /^\/api\/agent\/jobs\/[^/]+\/log$/.test(pathname)
  );
}

async function parseBoundedJson(request: CustomRequest): Promise<Record<string, unknown> | null> {
  const text = await readTextWithLimit(request as unknown as Request, API_BODY_LIMIT_BYTES);
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function parseJsonApiBody(request: CustomRequest): Promise<Record<string, unknown> | string | null> {
  const text = await readTextWithLimit(request as unknown as Request, API_BODY_LIMIT_BYTES);
  if (!isJsonApiContentType(request.headers.get("content-type"))) return text;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function requestMediaType(request: CustomRequest, contentType: string): string {
  const resolved = contentType === "" ? request.headers.get("content-type") : contentType;
  return (resolved ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

async function parseBoundedGenericBody(
  request: CustomRequest,
  contentType: string,
): Promise<string | ArrayBuffer | Record<string, unknown>> {
  const mediaType = requestMediaType(request, contentType);
  if (mediaType === "application/x-www-form-urlencoded") {
    return parseQuery(await readTextWithLimit(request as unknown as Request, API_BODY_LIMIT_BYTES));
  }
  if (mediaType.startsWith("text/")) {
    return readTextWithLimit(request as unknown as Request, API_BODY_LIMIT_BYTES);
  }
  const bytes = await readBytesWithLimit(request as unknown as Request, API_BODY_LIMIT_BYTES);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function parseBoundedRequestBody({ request, contentType }: ParseContext): Promise<ParsedRequestBody> {
  const pathname = new URL(request.url).pathname;
  const hasBody = requestHasBody(request);
  // State upload checksums bind the exact bytes, including whitespace.
  if (/^\/api\/v2\/state-versions\/[^/]+\/upload$/.test(pathname)) {
    return readTextWithLimit(request as unknown as Request, 100 * 1024 * 1024);
  }
  if (hasBody && isJsonApiRequestPath(pathname)) return parseJsonApiBody(request);
  // HMAC webhooks and agent logs need their exact wire representation.
  if (isRawBoundedTextPath(pathname)) {
    return readTextWithLimit(request as unknown as Request, API_BODY_LIMIT_BYTES);
  }
  if (isJsonContentType(contentType) && !isUploadPath(pathname)) return parseBoundedJson(request);
  if (hasBody && !isUploadPath(pathname)) return parseBoundedGenericBody(request, contentType);
  return undefined;
}

type MediaTypeContext = Readonly<{
  request: CustomRequest;
  body?: unknown;
  set: SetObject;
  user?: unknown;
  token?: unknown;
  orgId?: string | null;
  teamId?: string | null;
  run?: unknown;
  systemToken?: unknown;
}>;

/** True for the Terraform-compatible JSON:API endpoint namespace. */
function isJsonApiEndpointPath(pathname: string): boolean {
  return pathname === "/api/v2" || pathname.startsWith("/api/v2/");
}

/** JSON:API request documents use the strict media type. Raw uploads and the
 * signed approval webhook intentionally have their own wire formats. */
function isJsonApiRequestPath(pathname: string): boolean {
  if (!isJsonApiEndpointPath(pathname)) return false;
  if (pathname === "/api/v2/webhooks/run-approval") return false;
  return (
    !pathname.endsWith("/upload") && !pathname.endsWith("/json-upload") && !pathname.endsWith("/json-outputs-upload")
  );
}

/** Raw policy uploads and the signed approval webhook return non-JSON:API success documents. */
export function isJsonApiResponsePath(pathname: string): boolean {
  if (!isJsonApiEndpointPath(pathname)) return false;
  if (pathname === "/api/v2/webhooks/run-approval") return false;
  // Plan artifacts are ordinary JSON documents consumed by terraform show,
  // not JSON:API resources. Their callers send Accept: application/json.
  if (
    /^\/api\/v2\/(?:plans\/[^/]+|runs\/[^/]+\/plan)\/(?:json-output|json-output-redacted|sanitized-plan)$/.test(
      pathname,
    )
  )
    return false;
  return !/^\/api\/v2\/policies\/[^/]+\/upload$/.test(pathname);
}

/** Account bootstrap/authentication endpoints intentionally work without a user. */
function isPublicJsonApiRequestPath(pathname: string): boolean {
  return (
    pathname === "/api/v2/users" ||
    pathname === "/api/v2/users/login" ||
    pathname === "/api/v2/users/login/mfa" ||
    pathname === "/api/v2/users/login/complete" ||
    pathname === "/api/v2/users/refresh" ||
    pathname === "/api/v2/users/logout"
  );
}

function hasAuthenticatedPrincipal(context: MediaTypeContext): boolean {
  return [context.user, context.token, context.orgId, context.teamId, context.run, context.systemToken].some(
    (value): boolean => value !== undefined && value !== null,
  );
}

function mediaTypeError(
  status: 406 | 415,
  detail: string,
): { errors: { status: string; title: string; detail: string }[] } {
  return {
    errors: [
      {
        status: String(status),
        title: status === 406 ? "Not Acceptable" : "Unsupported Media Type",
        detail,
      },
    ],
  };
}

type OptionsContext = Readonly<{
  set: unknown;
}>;

type ErrorContext = Readonly<{
  code: unknown;
  error: unknown;
  set: unknown;
}>;

type MutableErrorSet = { status?: number | string; headers: Record<string, string | number> };

type AppErrorDocument = { errors: { status: string; title: string; detail?: string }[] };

function applyDurableJobBudgetStatus(error: DurableJobBudgetError, mutableSet: MutableErrorSet): void {
  mutableSet.status = error.status;
  if (error.status === 429 && error.admission.retryAfterMs !== null) {
    mutableSet.headers["Retry-After"] = Math.ceil(error.admission.retryAfterMs / 1_000);
  }
}

function resolveBodyTooLarge(error: unknown, code: unknown): BodyTooLargeError | null {
  // Elysia wraps onParse failures in its own ParseError; the original is
  // preserved as `cause` (elysia/dist/error.js ParseError).
  if (error instanceof BodyTooLargeError) return error;
  if (code === "PARSE" && error instanceof Error && error.cause instanceof BodyTooLargeError) return error.cause;
  return null;
}

function applyAppErrorStatus(
  error: unknown,
  code: unknown,
  mutableSet: MutableErrorSet,
): { constraint: string | null; bodyTooLarge: BodyTooLargeError | null } {
  const constraint = databaseConstraint(error);
  if (constraint !== null) mutableSet.status = 409;
  if (error instanceof SettingsValidationError) mutableSet.status = error.status;
  if (error instanceof DurableJobBudgetError) applyDurableJobBudgetStatus(error, mutableSet);
  return { constraint, bodyTooLarge: resolveBodyTooLarge(error, code) };
}

function settleErrorRequestMetrics(
  request: { url: string },
  code: unknown,
  setStatus: number | string | undefined,
  bodyTooLarge: BodyTooLargeError | null,
): void {
  // Error path: the request never reached onAfterHandle, so settle the
  // in-flight counter here instead (same WeakMap consumption rule). The
  // status mirrors the branch logic below so 404/422/400/413 do not count
  // as 5xx.
  const errored = requestMeta.get(request as unknown as Request);
  if (errored === undefined) return;
  const status =
    code === "NOT_FOUND"
      ? 404
      : code === "VALIDATION"
        ? 422
        : code === "PARSE" || code === "INVALID_COOKIE_SIGNATURE"
          ? bodyTooLarge !== null
            ? 413
            : 400
          : typeof setStatus === "number"
            ? setStatus
            : 500;
  recordRequestLatency(errored.path, Date.now() - errored.startTime);
  requestFinished(status);
  requestMeta.delete(request as unknown as Request);
  resetAuditRequest();
}

function formatKnownAppError(error: unknown): AppErrorDocument | null {
  if (error instanceof SettingsValidationError) {
    return {
      errors: [
        {
          status: String(error.status),
          title: error.status === 422 ? "Unprocessable Entity" : "Service Unavailable",
          detail: error.message,
        },
      ],
    };
  }
  if (error instanceof DurableJobBudgetError) {
    return {
      errors: [
        {
          status: String(error.status),
          title: error.status === 413 ? "Payload Too Large" : "Too Many Requests",
          detail: error.message,
        },
      ],
    };
  }
  return null;
}

function formatNotFoundAppError(pathname: string, mutableSet: MutableErrorSet): AppErrorDocument | string {
  if (!(pathname === "/api" || pathname.startsWith("/api/"))) {
    mutableSet.status = 404;
    mutableSet.headers["Content-Type"] = "text/html; charset=utf-8";
    return frontend404Html ?? "Not Found";
  }
  mutableSet.headers["Content-Type"] = "application/vnd.api+json";
  mutableSet.status = 404;
  // Issue #643: unknown API paths are usually provider clients probing
  // for TFE surface Terrence never promised; say the scope outright.
  return { errors: [{ status: "404", title: "Not Found", detail: COMPATIBILITY_PROMISE }] };
}

function formatClientAppError(code: unknown, mutableSet: MutableErrorSet): AppErrorDocument | null {
  const clientStatus =
    code === "VALIDATION" ? 422 : code === "PARSE" || code === "INVALID_COOKIE_SIGNATURE" ? 400 : null;
  if (clientStatus === null) return null;
  mutableSet.status = clientStatus;
  return {
    errors: [
      {
        status: String(clientStatus),
        title: clientStatus === 422 ? "Unprocessable Content" : "Bad Request",
      },
    ],
  };
}

function formatFallbackAppError(
  code: unknown,
  pathname: string,
  error: unknown,
  mutableSet: MutableErrorSet,
): AppErrorDocument {
  mutableSet.status = 500;
  log.error("Unhandled request error", {
    code,
    path: redactPathSecrets(pathname),
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  return {
    errors: [
      {
        status: "500",
        title: "Internal Server Error",
        detail: "An unexpected error occurred",
      },
    ],
  };
}

function formatAppErrorResponse(
  error: unknown,
  code: unknown,
  pathname: string,
  constraint: string | null,
  bodyTooLarge: BodyTooLargeError | null,
  mutableSet: MutableErrorSet,
): AppErrorDocument | string | undefined {
  const known = formatKnownAppError(error);
  if (known !== null) return known;
  if (constraint !== null) {
    mutableSet.headers["Content-Type"] = "application/vnd.api+json";
    return {
      errors: [
        {
          status: "409",
          title: "Conflict",
          detail:
            constraint === "unique"
              ? "A resource with these unique attributes already exists"
              : "The operation conflicts with a related resource",
        },
      ],
    };
  }
  if (code === "NOT_FOUND") {
    return formatNotFoundAppError(pathname, mutableSet);
  }
  mutableSet.headers["Content-Type"] = "application/vnd.api+json";
  if (bodyTooLarge !== null) {
    mutableSet.status = 413;
    return {
      errors: [
        {
          status: "413",
          title: "Payload Too Large",
          detail: `${bodyTooLarge.message} for this endpoint`,
        },
      ],
    };
  }
  const client = formatClientAppError(code, mutableSet);
  if (client !== null) return client;
  return formatFallbackAppError(code, pathname, error, mutableSet);
}

export function handleAppError(
  context: ErrorContext & { request: { url: string } },
): { errors: { status: string; title: string; detail?: string }[] } | string | undefined {
  const { code, error, set, request } = context;
  const mutableSet = set as MutableErrorSet;
  const pathname = new URL(request.url).pathname;
  if (sqliteWritesPaused && error instanceof Error && "code" in error && error.code === "SQLITE_READONLY") {
    const response = migrationUnavailable(mutableSet);
    settleErrorRequestMetrics(request, code, mutableSet.status, null);
    return response;
  }
  const { constraint, bodyTooLarge } = applyAppErrorStatus(error, code, mutableSet);
  settleErrorRequestMetrics(request, code, mutableSet.status, bodyTooLarge);
  return formatAppErrorResponse(error, code, pathname, constraint, bodyTooLarge, mutableSet);
}

type PasswordGuardContext = Readonly<{
  request: CustomRequest;
  user?: Readonly<{ mustChangePassword?: boolean }> | null;
  set: SetObject;
}>;

type RateLimitServer = Readonly<{
  readonly requestIP?: (request: Request) => Readonly<{ readonly address?: string }> | null;
}>;

const RATE_LIMIT_MAX = integerSetting("RATE_LIMIT_MAX");
const SENSITIVE_RATE_LIMIT = integerSetting("RATE_LIMIT_SENSITIVE_MAX");
const SENSITIVE_RATE_DURATION_MS = 60_000;
// SSO initiation and IdP-initiated logout arrive from browsers/IdPs (shared
// NATs, corporate proxies), so the 5/min credential limiter would break
// legitimate flows; give them their own, higher-bound limiter.
const SSO_GET_RATE_LIMIT = integerSetting("RATE_LIMIT_SSO_GET_MAX");
// SCIM admin settings endpoints: 20 per 1s window per principal (mirrors the
// former hand-rolled fixed-window limiter in scim-admin.ts exactly).
const SCIM_SETTINGS_RATE_LIMIT = integerSetting("RATE_LIMIT_SCIM_SETTINGS_MAX");
// SCIM team-group mapping writes: 10 per 60s per principal.
const SCIM_MAPPING_RATE_LIMIT = integerSetting("RATE_LIMIT_SCIM_MAPPING_MAX");
// the reference format protects workspace run-history separately from the general API bucket.
// Keep the compatibility default deliberately conservative while allowing an
// operator to tune it for a larger deployment.
/**
 * Per-resource rate-limit summary (todo 463 — keep this block in sync with
 * 464's endpoint-policy table):
 *  - general (RATE_LIMIT_MAX / 1s): every server endpoint outside the
 *    specific buckets below; derived from serverEndpointPath()
 *  - workspaceRunHistory (RATE_LIMIT_WORKSPACE_RUN_HISTORY_MAX / RATE_LIMIT_WORKSPACE_RUN_HISTORY_DURATION_MS)
 *  - sensitive (RATE_LIMIT_SENSITIVE_MAX / 60s): login + sensitive writes
 *  - sso-get (RATE_LIMIT_SSO_GET_MAX / 60s): SSO redirect / callback / IdP logout
 *  - scim-settings (RATE_LIMIT_SCIM_SETTINGS_MAX / 1s): SCIM admin settings
 *  - scim-mapping (RATE_LIMIT_SCIM_MAPPING_MAX / 60s): SCIM team mappings
 * Exposed via GET /api/v2/capabilities rate-limit docs block; see that route.
 */
const WORKSPACE_RUN_HISTORY_RATE_LIMIT = integerSetting("RATE_LIMIT_WORKSPACE_RUN_HISTORY_MAX");
const WORKSPACE_RUN_HISTORY_DURATION_MS = integerSetting("RATE_LIMIT_WORKSPACE_RUN_HISTORY_DURATION_MS");

function distributedOrLocal(bucketPrefix: string): ReturnType<typeof fixedWindowContext> {
  return isPostgres ? distributedFixedWindowContext(bucketPrefix) : fixedWindowContext();
}

export function fixedWindowContext(): RateLimitContext {
  type LocalWindow = {
    readonly duration: number;
    readonly counts: Map<string, number>;
    start: number;
    resetAt: number;
  };

  const windows = new Map<number, LocalWindow>();
  let defaultDuration = SENSITIVE_RATE_DURATION_MS;

  const validDuration = (candidate: number | undefined): number =>
    candidate !== undefined && Number.isFinite(candidate) && candidate > 0 ? candidate : defaultDuration;

  const windowFor = (duration: number, now: number): LocalWindow => {
    const existing = windows.get(duration);
    if (existing !== undefined) return existing;
    const created: LocalWindow = {
      duration,
      counts: new Map<string, number>(),
      start: now,
      resetAt: now + duration,
    };
    windows.set(duration, created);
    return created;
  };

  const resetExpiredWindow = (window: LocalWindow, now: number): void => {
    if (now < window.resetAt) return;
    window.counts.clear();
    window.start = now;
    window.resetAt = now + window.duration;
  };

  return {
    init(options): void {
      defaultDuration =
        typeof options.duration === "number" && Number.isFinite(options.duration) && options.duration > 0
          ? options.duration
          : SENSITIVE_RATE_DURATION_MS;
      windows.clear();
    },
    increment(key, requestDuration, requestTime): { count: number; nextReset: Date; start: number } {
      const now = requestTime ?? Date.now();
      const window = windowFor(validDuration(requestDuration), now);
      resetExpiredWindow(window, now);
      const count = (window.counts.get(key) ?? 0) + 1;
      window.counts.set(key, count);
      return { count, nextReset: new Date(window.resetAt), start: window.start };
    },
    decrement(key): void {
      // elysia-rate-limit only supplies the key when refunding a failed
      // request. Each production context has one configured duration; if a
      // caller reuses a context with mixed durations and the key exists in
      // more than one live window, do not refund an arbitrary bucket.
      const targets = [...windows.values()].filter((window): boolean => (window.counts.get(key) ?? 0) > 0);
      if (targets.length !== 1) return;
      const window = targets[0];
      if (window === undefined) return;
      const count = window.counts.get(key);
      if (count === undefined) return;
      window.counts.set(key, count - 1);
    },
    reset(key): void {
      if (key !== undefined) {
        for (const window of windows.values()) window.counts.delete(key);
        return;
      }
      for (const window of windows.values()) {
        const now = Date.now();
        window.counts.clear();
        window.start = now;
        window.resetAt = now + window.duration;
      }
    },
    kill(): void {
      windows.clear();
    },
  };
}

function ipRateLimitKey(request: Request, server: RateLimitServer | null): string {
  // When the admin has opted into trusting forwarded headers (behind Cloudflare
  // etc.), key rate limits on the real client IP instead of the proxy peer.
  const directAddress = typeof server?.requestIP === "function" ? (server.requestIP(request)?.address ?? null) : null;
  const trusted = trustedClientIpForPeer(request, directAddress);
  if (trusted !== null && trusted !== "") return `ip:${trusted}`;
  const forwardedAddress = server === null ? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() : undefined;
  // app.handle() has no socket address; isolate those requests unless a test
  // explicitly supplies a simulated client address.
  const address = directAddress ?? forwardedAddress ?? crypto.randomUUID();
  return `ip:${address}`;
}

function principalRateLimitKey(request: Request, server: RateLimitServer | null): string {
  return authenticatedRateLimitKey(request) ?? ipRateLimitKey(request, server);
}

const RATE_LIMIT_ERROR_RESPONSE = new Response(
  JSON.stringify({
    errors: [{ detail: "You have exceeded the API's rate limit.", status: "429", title: "Too Many Requests" }],
  }),
  { headers: { "content-type": "application/vnd.api+json" }, status: 429 },
);

function classifyResponseDocument(response: AfterHandleContext["response"]): {
  isJsonDocument: boolean;
  isErrorDocument: boolean;
  responseObject: Record<string, unknown> | null;
  responseHeaders: Headers | null;
} {
  const isJsonDocument =
    response !== null &&
    typeof response === "object" &&
    (Array.isArray(response) || Object.getPrototypeOf(response) === Object.prototype);
  const responseObject = isJsonDocument ? (response as Record<string, unknown>) : null;
  const isErrorDocument = responseObject !== null && Array.isArray(responseObject["errors"]);
  const responseHeaders = response instanceof Response ? response.headers : null;
  return { isJsonDocument, isErrorDocument, responseObject, responseHeaders };
}

function resolveResponseContentType(set: AfterHandleContext["set"], responseHeaders: Headers | null): string | null {
  const configuredContentType = set.headers["Content-Type"] ?? set.headers["content-type"];
  return (
    responseHeaders?.get("content-type") ?? (configuredContentType === undefined ? null : String(configuredContentType))
  );
}

function resolveAfterHandleStatus(response: AfterHandleContext["response"], set: AfterHandleContext["set"]): number {
  return response instanceof Response
    ? response.status
    : typeof set.status === "number"
      ? set.status
      : Number.parseInt(String(set.status), 10) || 200;
}

function checkJsonApiResponse(
  pathname: string,
  isJsonDocument: boolean,
  isErrorDocument: boolean,
  declaredContentType: string | null,
  responseStatus: number,
  acceptHeader: string | null,
): { isJsonApiDocument: boolean; isJsonApiResponse: boolean; unacceptable: boolean } {
  const isJsonApiDocument =
    (isJsonApiResponsePath(pathname) || isErrorDocument) &&
    isJsonDocument &&
    (declaredContentType === null || isJsonApiResponseContentType(declaredContentType));
  const isExplicitJsonApiResponse = isJsonApiResponseContentType(declaredContentType);
  const isJsonApiResponse =
    isJsonApiResponsePath(pathname) &&
    responseStatus !== 204 &&
    !(responseStatus >= 300 && responseStatus < 400) &&
    (isJsonApiDocument || isExplicitJsonApiResponse);
  const unacceptable = isJsonApiResponse && !acceptsJsonApi(acceptHeader);
  return { isJsonApiDocument, isJsonApiResponse, unacceptable };
}

function recordAfterHandleMetrics(
  request: AfterHandleContext["request"],
  response: AfterHandleContext["response"],
  set: AfterHandleContext["set"],
  unacceptable: boolean,
): void {
  const meta = requestMeta.get(request as unknown as Request);
  if (meta === undefined) return;
  const duration = Date.now() - meta.startTime;
  const method = meta.method;
  const path = meta.path;
  const status = unacceptable ? 406 : (set.status ?? (response instanceof Response ? response.status : 200));
  const numericStatus = typeof status === "number" ? status : Number.parseInt(status, 10) || 200;
  recordRequestLatency(path, duration);
  requestFinished(numericStatus);
  // Idempotent bookkeeping: the WeakMap entry is consumed here so an
  // error path (onError) can never double-count the same request.
  requestMeta.delete(request as unknown as Request);
  resetAuditRequest();
  if (path.startsWith("/api/")) {
    // Canonical log line (loggingsucks.com wide-event pattern): one
    // context-rich record per request instead of scattered statements.
    log.info("request completed", {
      requestId: meta.correlationId,
      http: {
        method,
        path: redactPathSecrets(path),
        status: numericStatus,
        durationMs: duration,
      },
      // High-cardinality route bucket (no ids) so aggregations group
      // cleanly; the raw path stays available for exact search except
      // for redacted bearer segments (issue #609).
      routeBucket: method + " " + pathnameBucket(path),
      outcome: numericStatus < 400 ? "success" : numericStatus < 500 ? "client-error" : "server-error",
    });
  }
}

function applyTransportSecurityHeaders(
  headers: Record<string, string | number>,
  request: AfterHandleContext["request"],
): void {
  try {
    if (shouldSendHsts(request)) {
      headers["Strict-Transport-Security"] ??= HSTS_VALUE;
    }
  } catch {
    /* HSTS is best-effort */
  }
}

function applyCacheVaryHeaders(
  headers: Record<string, string | number>,
  pathname: string,
  request: AfterHandleContext["request"],
): void {
  if ((pathname === "/api" || pathname.startsWith("/api/")) && headers["Cache-Control"] === undefined) {
    // Control-plane API responses can carry secrets/state; never let a
    // browser or shared cache persist them (avatar images set their own
    // Cache-Control intentionally, so we don't override those).
    headers["Cache-Control"] = "no-store";
  }

  // When an Origin is reflected (or the server may vary by origin), the
  // response MUST advertise that with Vary: Origin or shared caches will
  // serve one origin's CORS decision to everyone.
  const originHeader = request.headers.get("origin");
  const corsConfigured = executionSetting("CORS_ORIGIN").length > 0;
  if (originHeader !== null || corsConfigured) {
    const { Vary: existingVary } = headers;
    headers["Vary"] = existingVary === undefined ? "Origin" : `${String(existingVary)}, Origin`;
  }
}

function applyDeprecationHeaders(headers: Record<string, string | number>, pathname: string): void {
  if (pathname.startsWith("/api/v1/support-bundle-requests")) {
    headers["Deprecation"] ??= "true";
    headers["Sunset"] ??= "Sat, 31 Dec 2028 23:59:59 GMT";
    headers["Link"] ??= '</api/v1/support/bundle-requests>; rel="successor-version"';
  }
}

function enforceJsonApiAccept(
  headers: Record<string, string | number>,
  set: AfterHandleContext["set"],
  isJsonApiDocument: boolean,
  unacceptable: boolean,
): Response | null {
  if (isJsonApiDocument) {
    headers["Content-Type"] = JSON_API_MEDIA_TYPE;
  }
  if (!unacceptable) return null;
  headers["Content-Type"] = JSON_API_MEDIA_TYPE;
  const vary = String(headers["Vary"] ?? "");
  if (!vary.split(",").some((value): boolean => value.trim().toLowerCase() === "accept")) {
    headers["Vary"] = vary === "" ? "Accept" : `${vary}, Accept`;
  }
  (set as { status: number }).status = 406;
  const errorHeaders = new Headers();
  for (const [name, value] of Object.entries(headers)) errorHeaders.set(name, String(value));
  return new Response(JSON.stringify(mediaTypeError(406, `The Accept header must allow ${JSON_API_MEDIA_TYPE}`)), {
    status: 406,
    headers: errorHeaders,
  });
}

function applyRateLimitStandardHeaders(
  headers: Record<string, string | number>,
  set: AfterHandleContext["set"],
  responseHeaders: Headers | null,
): void {
  const limit = responseHeaders?.get("RateLimit-Limit") ?? set.headers["RateLimit-Limit"];
  const remaining = responseHeaders?.get("RateLimit-Remaining") ?? set.headers["RateLimit-Remaining"];
  if (limit !== undefined && limit !== null) headers["X-RateLimit-Limit"] = limit;
  if (remaining !== undefined && remaining !== null) headers["X-RateLimit-Remaining"] = remaining;
}

function passthroughRateLimitRetryAfter(
  headers: Record<string, string | number>,
  responseHeaders: Headers | null,
): void {
  const responseRetryAfter = responseHeaders?.get("Retry-After");
  if (responseRetryAfter !== undefined && responseRetryAfter !== null && headers["Retry-After"] === undefined) {
    headers["Retry-After"] = responseRetryAfter;
  }
}

function resolveRateLimitReset(
  set: AfterHandleContext["set"],
  responseHeaders: Headers | null,
): string | number | null | undefined {
  return (
    responseHeaders?.get("RateLimit-Reset") ??
    set.headers["RateLimit-Reset"] ??
    set.headers["X-RateLimit-Reset"] ??
    set.headers["X-RateLimit-Reset-At"]
  );
}

function resolveRetryAfterSeconds(reset: string | number | null | undefined): number | null {
  if (reset === undefined || reset === null) return null;
  const asNum = Number(reset);
  if (Number.isFinite(asNum) && asNum > 0) {
    return asNum > 1_000_000_000 ? Math.max(1, Math.ceil((asNum - Date.now()) / 1000)) : Math.max(1, Math.ceil(asNum));
  }
  const asDate = Date.parse(String(reset));
  if (!Number.isNaN(asDate)) return Math.max(1, Math.ceil((asDate - Date.now()) / 1000));
  return null;
}

function applyRetryAfterFallback(
  headers: Record<string, string | number>,
  set: AfterHandleContext["set"],
  responseHeaders: Headers | null,
): void {
  if ((set.status === 429 || String(set.status) === "429") && headers["Retry-After"] === undefined) {
    const reset = resolveRateLimitReset(set, responseHeaders);
    headers["Retry-After"] = String(resolveRetryAfterSeconds(reset) ?? 60);
    if (headers["X-RateLimit-Reset"] === undefined && reset !== undefined && reset !== null)
      headers["X-RateLimit-Reset"] = String(reset);
  }
}

function handleIfNoneMatch(
  request: AfterHandleContext["request"],
  headers: Record<string, string | number>,
  etag: string,
): Response | null {
  if (request.method !== "GET") return null;
  const inm = request.headers.get("if-none-match");
  if (inm === null || (inm !== etag && inm !== "*")) return null;
  headers["ETag"] = etag;
  return new Response(null, { status: 304, headers: headers as Record<string, string> });
}

function applyDocumentEtag(
  request: AfterHandleContext["request"],
  headers: Record<string, string | number>,
  pathname: string,
  isJsonDocument: boolean,
  response: AfterHandleContext["response"],
): Response | null {
  if (!isJsonDocument || (pathname !== "/api" && !pathname.startsWith("/api/"))) return null;
  try {
    const etag = strongDocumentEtag(response);
    headers["ETag"] ??= etag;
    return handleIfNoneMatch(request, headers, etag);
  } catch (error: unknown) {
    // ETag generation must never silently mask a failure — log at debug so operators can observe.
    try {
      log.debug("ETag generation failed", { error: String(error) });
    } catch {}
  }
  return null;
}

type AuthBeforeHandleContext = {
  readonly request: Request;
  readonly token: { readonly id?: string; readonly scopes?: string | null } | null;
  readonly user: { readonly id: string; readonly isSiteAdmin: boolean | null } | null;
  readonly orgId?: string | null;
  readonly teamId?: string | null;
  readonly run?: { readonly runId: string } | null;
  readonly systemToken?: { readonly id: string } | null;
  readonly auditToken?: { readonly id: string; readonly orgId: string };
  readonly set: unknown;
};

function publishTokenScopes(
  token: AuthBeforeHandleContext["token"],
  set: AuthBeforeHandleContext["set"],
): Record<string, unknown> | undefined {
  // Publish fine-grained token scopes into request-scoped storage BEFORE
  // handlers run, so permission helpers enforce them automatically. Legacy
  // tokens (scopes null/absent) resolve to null = full permissions.
  // A malformed scopes field is an auth failure: fail closed (401) rather
  // than silently escalating a scoped token to full permissions.
  if (token === null || typeof token.scopes !== "string" || token.scopes === "") {
    setRequestTokenScopes(null);
    return undefined;
  }
  let parsed: TokenScopes | null;
  try {
    parsed = parseTokenScopes(token.scopes);
  } catch {
    (set as Record<string, unknown>)["status"] = 401;
    return { errors: [{ status: "401", title: "Unauthorized", detail: "Token scopes are malformed" }] };
  }
  setRequestTokenScopes(parsed);
  return undefined;
}

function hasAuthPrincipal(
  token: AuthBeforeHandleContext["token"],
  user: AuthBeforeHandleContext["user"],
  orgId: AuthBeforeHandleContext["orgId"],
  teamId: AuthBeforeHandleContext["teamId"],
  run: AuthBeforeHandleContext["run"],
  systemToken: AuthBeforeHandleContext["systemToken"],
): boolean {
  if (token !== null && token !== undefined) return true;
  if (user !== null && user !== undefined) return true;
  if (orgId !== null && orgId !== undefined) return true;
  if (teamId !== null && teamId !== undefined) return true;
  if (run !== null && run !== undefined) return true;
  if (systemToken !== null && systemToken !== undefined) return true;
  return false;
}

function publishAuditPrincipal(
  token: AuthBeforeHandleContext["token"],
  user: AuthBeforeHandleContext["user"],
  orgId: AuthBeforeHandleContext["orgId"],
  teamId: AuthBeforeHandleContext["teamId"],
  run: AuthBeforeHandleContext["run"],
  systemToken: AuthBeforeHandleContext["systemToken"],
): void {
  // The auth derive already read the full user row; hand its site-admin flag
  // to permission helpers so they skip a duplicate users read.
  setRequestSiteAdmin(user?.id ?? null, user?.isSiteAdmin === true);
  setAuditPrincipal({
    userId: user?.id ?? null,
    tokenId: token?.id ?? null,
    orgId: orgId ?? null,
    teamId: teamId ?? null,
    runId: run?.runId ?? null,
    systemTokenId: systemToken?.id ?? null,
    scopes: currentTokenScopes(),
    authenticated: hasAuthPrincipal(token, user, orgId, teamId, run, systemToken),
  });
}

function rejectScopedSiteAdminAccess(
  pathname: string,
  set: AuthBeforeHandleContext["set"],
): Record<string, unknown> | undefined {
  const siteAdminPath =
    pathname === "/api/v2/admin" ||
    pathname.startsWith("/api/v2/admin/") ||
    pathname === "/api/v1/diagnostics" ||
    pathname === "/api/v1/usage/bundle" ||
    pathname === "/api/v1/support/bundle-requests" ||
    pathname.startsWith("/api/v1/support/bundle-requests/") ||
    pathname === "/api/v1/support-bundle-requests" ||
    pathname.startsWith("/api/v1/support-bundle-requests/");
  if (currentTokenScopes() !== null && siteAdminPath) {
    (set as Record<string, unknown>)["status"] = 403;
    return {
      errors: [{ status: "403", title: "Forbidden", detail: "Fine-grained tokens cannot access site-admin routes" }],
    };
  }
  return undefined;
}

function migrationUnavailable(set: SetObject): AppErrorDocument {
  const response = set as MutableErrorSet;
  response.status = 503;
  response.headers["Retry-After"] = "5";
  response.headers["Cache-Control"] = "no-store";
  response.headers["Content-Type"] = JSON_API_MEDIA_TYPE;
  return {
    errors: [
      {
        status: "503",
        title: "Database migration",
        detail: "Writes are paused while switching to PostgreSQL. Retry after Terrence restarts.",
      },
    ],
  };
}

function migrationWriteGuard({ request, set }: Pick<RequestContext, "request" | "set">): AppErrorDocument | undefined {
  if (!sqliteWritesPaused || request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS")
    return;
  if (request.method === "POST" && new URL(request.url).pathname === "/api/v2/admin/db-migration/restart") return;
  return migrationUnavailable(set);
}

export const app = new Elysia()
  .onRequest(({ request, server, set }: RequestContext): Record<string, unknown> | undefined => {
    if (requestHostAllowed(request, server)) return undefined;
    (set as { status: number }).status = 421;
    return { errors: [{ status: "421", title: "Misdirected Request" }] };
  })
  .onRequest(migrationWriteGuard)
  .use(authPlugin)
  // A long upload can start before the pause and finish parsing afterward.
  .onBeforeHandle(migrationWriteGuard)
  .onBeforeHandle(
    ({
      request,
      token,
      user,
      orgId,
      teamId,
      run,
      systemToken,
      auditToken,
      set,
    }: AuthBeforeHandleContext): Record<string, unknown> | undefined => {
      const scopesError = publishTokenScopes(token, set);
      if (scopesError !== undefined) return scopesError;
      publishAuditPrincipal(auditToken ?? token, user, auditToken?.orgId ?? orgId, teamId, run, systemToken);
      const pathname = new URL(request.url).pathname;
      return rejectScopedSiteAdminAccess(pathname, set);
    },
  )
  .onBeforeHandle(({ request, user, set }: PasswordGuardContext): Record<string, unknown> | undefined => {
    if (user?.mustChangePassword !== true) return;
    // Allow-list, not prefix match (issue #570): a forced password change
    // must gate every authenticated surface, including /mcp and /scim/,
    // with only the account-read and password-change endpoints exempt.
    // Logout and session refresh carry no data access, so they stay open:
    // a flagged user can abandon the session or keep the change-password
    // flow alive across an access-token expiry (CodeRabbit P1-sweep review).
    const path = new URL(request.url).pathname;
    if (path === "/api/v2/account/details" || path === "/api/v2/account/password") return;
    if (path === "/api/v2/users/logout" || path === "/api/v2/users/refresh") return;
    (set as { status: number }).status = 403;
    return {
      errors: [
        {
          status: "403",
          title: "Password Change Required",
          detail: "Change the temporary administrator password before continuing",
        },
      ],
    };
  })
  .onBeforeHandle((context: MediaTypeContext): Record<string, unknown> | undefined => {
    const { request, body, set } = context;
    const pathname = new URL(request.url).pathname;
    if (!isJsonApiRequestPath(pathname)) return undefined;
    // Route handlers own most authorization checks. Do not let a malformed
    // media type mask their existing 401/403 response; public auth/bootstrap
    // routes are explicitly listed above and still reject the wrong type.
    if (!isPublicJsonApiRequestPath(pathname) && !hasAuthenticatedPrincipal(context)) return undefined;
    const contentLength = Number(request.headers.get("content-length"));
    const hasBody =
      (body !== undefined && body !== null) ||
      (Number.isFinite(contentLength) && contentLength > 0) ||
      request.headers.get("transfer-encoding") !== null;
    if (!hasBody || isJsonApiContentType(request.headers.get("content-type"))) return undefined;
    (set as { status: number }).status = 415;
    return mediaTypeError(415, `Request bodies on this endpoint must use ${JSON_API_MEDIA_TYPE}`);
  })
  .use(
    rateLimit({
      max: RATE_LIMIT_MAX,
      duration: 1000,
      generator: (request: Request, server: RateLimitServer | null): string => {
        return principalRateLimitKey(request, server);
      },
      // Static content (SPA shell, hashed /assets/* chunks, favicon) is exempt:
      // a page load fetches 30-40 chunks in parallel and would trip the bucket
      // on every cold cache. Only server endpoints are counted; login and other
      // credential-bearing paths get their own tighter limiters below.
      // Workspace run history has its own dedicated bucket (120/min) so it is
      // excluded here to avoid double-counting the same request against the
      // global 60/sec bucket.
      skip: (request: CustomRequest): boolean =>
        serverEndpointPath(request) === undefined || workspaceRunHistoryPath(request) !== undefined,
    }),
  )
  .use(
    rateLimit({
      context: distributedOrLocal("workspace-run-history"),
      duration: WORKSPACE_RUN_HISTORY_DURATION_MS,
      max: WORKSPACE_RUN_HISTORY_RATE_LIMIT,
      generator: (request: Request, server: RateLimitServer | null): string => {
        return `workspace-run-history:${principalRateLimitKey(request, server)}`;
      },
      errorResponse: RATE_LIMIT_ERROR_RESPONSE,
      skip: (request: CustomRequest): boolean => workspaceRunHistoryPath(request) === undefined,
    }),
  )
  .use(
    rateLimit({
      context: distributedOrLocal("sensitive"),
      duration: SENSITIVE_RATE_DURATION_MS,
      max: SENSITIVE_RATE_LIMIT,
      generator: (request: Request, server: RateLimitServer | null): string => {
        return `sensitive:${sensitivePath(request) ?? "unknown"}:${principalRateLimitKey(request, server)}`;
      },
      errorResponse: RATE_LIMIT_ERROR_RESPONSE,
      skip: (request: CustomRequest): boolean => sensitivePath(request) === undefined,
    }),
  )
  .use(
    rateLimit({
      context: distributedOrLocal("sso-get"),
      duration: SENSITIVE_RATE_DURATION_MS,
      max: SSO_GET_RATE_LIMIT,
      generator: (request: Request, server: RateLimitServer | null): string => {
        return `sso-get:${sensitiveSsoPath(request) ?? "unknown"}:${principalRateLimitKey(request, server)}`;
      },
      errorResponse: RATE_LIMIT_ERROR_RESPONSE,
      skip: (request: CustomRequest): boolean => sensitiveSsoPath(request) === undefined,
    }),
  )
  .use(
    rateLimit({
      context: distributedOrLocal("scim-settings"),
      duration: 1_000,
      max: SCIM_SETTINGS_RATE_LIMIT,
      generator: (request: Request, server: RateLimitServer | null): string => {
        return `scim-settings:${scimSettingsPath(request) ?? "unknown"}:${principalRateLimitKey(request, server)}`;
      },
      errorResponse: RATE_LIMIT_ERROR_RESPONSE,
      skip: (request: CustomRequest): boolean => scimSettingsPath(request) === undefined,
    }),
  )
  // SCIM limiters are distributed on Postgres (shared bucket table) so all
  // replicas share the same window; on SQLite they remain process-local (single
  // instance, no cross-replica drift).
  .use(
    rateLimit({
      context: distributedOrLocal("scim-mapping"),
      duration: 60_000,
      max: SCIM_MAPPING_RATE_LIMIT,
      generator: (request: Request, server: RateLimitServer | null): string => {
        return `scim-mapping:${principalRateLimitKey(request, server)}`;
      },
      errorResponse: RATE_LIMIT_ERROR_RESPONSE,
      skip: (request: CustomRequest): boolean => scimMappingPath(request) === undefined,
    }),
  )
  .use(
    rateLimit({
      // 488: /metrics gets its own small bucket so scrape storms don't starve the global limiter.
      context: distributedOrLocal("metrics"),
      duration: 60_000,
      max: integerSetting("RATE_LIMIT_METRICS_MAX"),
      generator: (request: Request, server: RateLimitServer | null): string =>
        `metrics:${principalRateLimitKey(request, server)}`,
      errorResponse: RATE_LIMIT_ERROR_RESPONSE,
      skip: (request: CustomRequest): boolean => {
        const p = new URL(request.url).pathname;
        return p !== "/metrics";
      },
    }),
  )
  .use(oauthPlugin)
  .onRequest(({ request, server, set }: RequestContext): Record<string, unknown> | undefined => {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method;
    const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
    const suppliedId = request.headers.get("x-request-id") ?? request.headers.get("x-correlation-id");
    const correlationId =
      suppliedId !== null && CORRELATION_ID_PATTERN.test(suppliedId) ? suppliedId : crypto.randomUUID();
    requestMeta.set(request as unknown as Request, { startTime: Date.now(), method, path: pathname, correlationId });
    beginAuditRequest(correlationId, method, pathname);
    // Issue #648: remember the socket peer so generated links only honor
    // X-Forwarded-Host/Proto from a configured trusted proxy.
    recordRequestPeer(request, socketPeerAddress(request, server));
    (set.headers as Record<string, string | number>)["X-Request-Id"] = correlationId;
    requestStarted();

    // Body-size guard: upload paths keep the 100 MiB server-level limit, but
    // every other endpoint (login, JSON APIs, webhooks) rejects oversized
    // bodies before Elysia buffers them. Content-Length is checked here (no
    // buffering); chunked bodies are capped during onParse below.
    if (!isUploadPath(pathname)) {
      const contentLength = Number(request.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > API_BODY_LIMIT_BYTES) {
        // Settle the request counters here; a short-circuited onRequest may
        // never reach onAfterHandle. Idempotent if it does (meta is gone).
        requestFinished(413);
        requestMeta.delete(request as unknown as Request);
        resetAuditRequest();
        (set as { status: number }).status = 413;
        return {
          errors: [
            {
              status: "413",
              title: "Payload Too Large",
              detail: `Request body exceeds the ${API_BODY_LIMIT_BYTES} byte limit for this endpoint`,
            },
          ],
        };
      }
    }

    const headers = set.headers as Record<string, string | number>;
    // CORS: never emit a hardcoded allow-origin fallback (a blanket
    // http://localhost:5173 previously exposed the API to any localhost page).
    // If CORS_ORIGIN is set (comma-separated allow-list) we reflect only an
    // Origin that matches it. Otherwise, in non-production builds we reflect a
    // frontend dev Origin explicitly — no origin, no CORS header.
    const origin = request.headers.get("origin");
    const allowedOrigins = executionSetting("CORS_ORIGIN");
    const isDevBuild = process.env.NODE_ENV !== "production";
    if (
      origin !== null &&
      ((allowedOrigins.length > 0 && allowedOrigins.includes(origin)) ||
        (allowedOrigins.length === 0 &&
          isDevBuild &&
          (origin === "http://localhost:5173" || origin === "http://127.0.0.1:5173")))
    ) {
      headers["Access-Control-Allow-Origin"] = origin;
    }
    headers["Access-Control-Allow-Methods"] = "GET,POST,PUT,PATCH,DELETE,OPTIONS";
    headers["Access-Control-Allow-Headers"] =
      "Authorization,Content-Type,Idempotency-Key,If-Match,If-None-Match,MCP-Protocol-Version,Mcp-Method,Mcp-Name";
    headers["Access-Control-Expose-Headers"] =
      "TFP-API-Version,X-RateLimit-Limit,X-RateLimit-Remaining,X-RateLimit-Reset,Retry-After,Idempotency-Replayed,X-Request-Id,ETag,Deprecation,Sunset";
  })
  .onAfterHandle(({ request, response, set }: AfterHandleContext): Response | undefined => {
    const doc = classifyResponseDocument(response);
    const pathname = new URL(request.url).pathname;
    const declaredContentType = resolveResponseContentType(set, doc.responseHeaders);
    const responseStatus = resolveAfterHandleStatus(response, set);
    const api = checkJsonApiResponse(
      pathname,
      doc.isJsonDocument,
      doc.isErrorDocument,
      declaredContentType,
      responseStatus,
      request.headers.get("accept"),
    );
    recordAfterHandleMetrics(request, response, set, api.unacceptable);
    const headers = set.headers as Record<string, string | number>;

    // Browser/document shell hardening (CSP, clickjacking, referrer, robots,
    // permissions). Applies to every response, so static
    // assets and SPA HTML get the same treatment as API responses.
    applySecurityHeaders(headers);
    // HSTS (137): only when Terrence knows it is behind HTTPS, so plain HTTP
    // dev/test deployments are not forced into HTTPS by a cached header.
    applyTransportSecurityHeaders(headers, request);
    applyCacheVaryHeaders(headers, pathname, request);
    // 458: emit deprecation headers for compat-legacy support-bundle path.
    applyDeprecationHeaders(headers, pathname);
    const notAcceptable = enforceJsonApiAccept(headers, set, api.isJsonApiDocument, api.unacceptable);
    if (notAcceptable !== null) return notAcceptable;
    // 461/462: standardize Retry-After + legacy X-RateLimit-Reset on 429; honor any explicit Retry-After already set.
    applyRateLimitStandardHeaders(headers, set, doc.responseHeaders);
    passthroughRateLimitRetryAfter(headers, doc.responseHeaders);
    applyRetryAfterFallback(headers, set, doc.responseHeaders);
    // Always clear the internal precondition marker — it is server-internal state, never a client header.
    // 452-454: ETag + conditional request handling.
    // Generates a 64-bit ETag (Bun.hash) so If-None-Match collisions are negligible;
    // honors If-None-Match with an empty 304 per RFC 9110 (no body), and enforces
    // If-Match via the marker set in onRequest.
    // NOTE: a post-response 412 cannot prevent the lost-update (the handler already wrote the row);
    // real lost-update protection requires the handler to load the current entity and check If-Match
    // before mutating state. This layer provides best-effort enforcement and marker hygiene.
    const etagResponse = applyDocumentEtag(request, headers, pathname, doc.isJsonDocument, response);
    if (etagResponse !== null) return etagResponse;
  })
  .onParse(parseBoundedRequestBody)
  // Keep these routes below authentication, password-change, scope, and rate
  // limit hooks. The version endpoint performs outbound work and must not be
  // an unauthenticated, unbounded escape hatch from the application policy.
  .get("/openapi.json", ({ request }): Response => serveOpenApi(request.headers))
  .get(
    "/api/v2/available-versions",
    async ({
      query,
      user,
      token,
      set,
    }: Readonly<{
      query: Readonly<Record<string, string>>;
      user: unknown;
      token: unknown;
      set: SetObject;
    }>): Promise<unknown> => {
      if ((user === null || user === undefined) && (token === null || token === undefined)) {
        (set as { status: number }).status = 401;
        return { errors: [{ status: "401", title: "Unauthorized" }] };
      }
      const tool = query["tool"] === "terraform" ? "terraform" : "tofu";
      try {
        return { data: await availableVersions(tool) };
      } catch {
        (set as { status: number }).status = 503;
        return {
          errors: [
            { status: "503", title: "Service Unavailable", detail: "Engine versions are temporarily unavailable." },
          ],
        };
      }
    },
  )
  .get(
    "*",
    async ({
      request,
      set,
    }: {
      request: Request;
      set: Record<string, unknown>;
    }): Promise<Response | { errors: { status: string; title: string; detail?: string }[] } | undefined> => {
      const url = new URL(request.url);
      const pathname = url.pathname;
      // Avatar proxy: handled here (the wildcard route is what Elysia matches
      // for `/api/v2/avatars/<key>`) so it can't be shadowed by a `:param` route.
      const avatarMatch = /^\/api\/v2\/avatars\/([0-9a-f]{64})$/.exec(pathname);
      if (avatarMatch !== null && avatarMatch[1] !== undefined) {
        return avatarHandler({
          params: { key: avatarMatch[1] },
          request,
          set: set as { status: number | string; headers: Record<string, string | number> },
        });
      }
      const isApiPath = pathname === "/api" || pathname.startsWith("/api/");
      if (isApiPath) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found", detail: COMPATIBILITY_PROMISE }] };
      }
      const asset = serveFrontend(pathname, request.headers);
      if (asset !== undefined) return asset;
      // Nothing matched: return a real 404 instead of a silent 200 empty body.
      // Missing assets get a bare text 404; navigations get the branded page.
      const mutableSet = set as { status: number; headers: Record<string, string | number> };
      mutableSet.status = 404;
      // Each alternative is independently anchored so a path cannot slip past
      // one branch by matching only the other (e.g. "/x/assets/" or a trailing
      // extension without a leading path separator).
      const isAssetPath = /^\/assets\//i.test(pathname) || /\.[a-z0-9]{1,10}$/i.test(pathname);
      const plainText = isAssetPath || frontend404Html === null;
      mutableSet.headers["Content-Type"] = plainText ? "text/plain; charset=utf-8" : "text/html; charset=utf-8";
      return new Response(plainText ? "Not Found" : frontend404Html, { status: 404 });
    },
  )
  .options("/*", ({ set }: OptionsContext): Record<string, never> => {
    (set as { status: number }).status = 204;
    return {};
  })
  .onError(handleAppError)
  // Route modules
  .use(systemHealthRoutes)
  .use(healthRoutes)
  .use(operationsRoutes)
  .use(operationsIntelligenceRoutes)
  .use(accountRoutes)
  .use(userRoutes)
  .use(organizationRoutes)
  .use(varsetRoutes)
  .use(workspaceRoutes)
  .use(runRoutes)
  .use(stateVersionRoutes)
  .use(configurationVersionRoutes)
  .use(teamRoutes)
  .use(projectRoutes)
  .use(gpgKeyRoutes)
  .use(registryRoutes)
  .use(stackRoutes)
  .use(providerSetRoutes)
  .use(tokenTtlRoutes)
  .use(oidcConfigRoutes)
  .use(hyokRoutes)
  .use(sitePresentationRoutes)
  .use(adminRoutes)
  .use(scimAdminRoutes)
  .use(adminRegistrySharingRoutes)
  .use(policyRoutes)
  .use(agentRoutes)
  .use(agentApiRoutes)
  .use(runTaskRoutes)
  .use(oauthClientRoutes)
  .use(notificationRoutes)
  .use(mcpRoutes)
  .use(sshKeyRoutes)
  .use(githubAppInstallationRoutes)
  .use(miscRoutes)
  .use(assessmentRoutes)
  .use(eventsRoutes)
  .use(workspaceTransferRoutes)
  .use(planExportRoutes)
  .use(cidrRangeRoutes)
  .use(scimRoutes)
  .use(explorerRoutes)
  .use(teamProjectRoutes)
  .use(organizationRoleRoutes)
  .use(organizationInvitationRoutes)
  .use(emailVerificationRoutes)
  .use(samlRoutes)
  .use(oidcRoutes)
  .use(workloadIdentityRoutes)
  .use(credentialDoctorRoutes)
  .use(providerIconRoutes)
  .use(policyEvaluationRoutes)
  .use(docsRoutes)
  .use(actionsRoutes)
  .use(registryComponentsRoutes)
  .use(registryArtifactTagsRoutes)
  .use(platformRoutes);

// The System API has its own listener in production; privileged diagnostics
// are deliberately not mounted on the public application listener.
export const systemApiApp = new Elysia({ name: "system-api-listener" })
  .onRequest(migrationWriteGuard)
  .onParse(parseBoundedRequestBody)
  .onBeforeHandle(migrationWriteGuard)
  .use(systemHealthRoutes)
  .use(systemAdminRoutes)
  // Security-header and error-handling parity with the application listener:
  // the System API exposes node inventory, diagnostics and support bundles,
  // so responses must carry the same hardening and error shapes.
  .onAfterHandle(({ set }): void => {
    applySecurityHeaders(set.headers);
    set.headers["Cache-Control"] ??= "no-store";
  })
  .onError(({ code, error, set, request }) =>
    handleAppError({
      code: String(code),
      error,
      set,
      request: { url: request.url },
    }),
  );

// Start process-level ancillary services after module evaluation. Worker
// ownership lives in backend/index.ts so migrations, reconciliation, and HA
// coordinator election complete before any scheduler can claim work.
setTimeout((): void => {
  let loggingRefreshFailureReported = false;
  const refreshLoggingSettings = (): void => {
    void import("./lib/settings")
      .then(async ({ getSettings }): Promise<void> => getSettings("logging").then(applyLoggingSettings))
      .then((): void => {
        loggingRefreshFailureReported = false;
      })
      .catch((error: unknown): void => {
        if (loggingRefreshFailureReported) return;
        loggingRefreshFailureReported = true;
        log.warn("Failed to load Site Admin logging settings", { error: String(error) });
      });
  };
  // The refresh mutates the process-global logging configuration, so it
  // must not run in test processes: a refresh landing mid-test re-applies
  // persisted/environment defaults over the settings under test (flaky
  // syslog-format assertions). Production never sets the flag.
  if (!envFlag("TERRENCE_DISABLE_WORKER")) {
    refreshLoggingSettings();
    const loggingRefreshTimer = setInterval(refreshLoggingSettings, 1_000);
    (loggingRefreshTimer as unknown as { unref?: () => void }).unref?.();
  }
  // Memory/request observability sampler. Follows the worker switch: tests
  // disable both (TERRENCE_DISABLE_WORKER=1 keeps the process timer-free),
  // production runs both. The ring buffer is what turns the /metrics rss
  // growth figure into a leak trend instead of a steady-state snapshot.
  if (!envFlag("TERRENCE_DISABLE_WORKER")) {
    import("./lib/process-metrics")
      .then(
        ({ startProcessSampler }: { startProcessSampler: (intervalMs?: number, ringMax?: number) => void }): void => {
          startProcessSampler();
        },
      )
      .catch((error: unknown): void => {
        log.error("Failed to start metrics sampler", { error: String(error) });
      });
  }
  // Fire-and-forget sweep of the installed-binary cache (kanban 6.5):
  // removes installs whose executable no longer matches its persisted
  // digest so tampered binaries are re-downloaded before first use.
  import("./binaryManager")
    .then(({ revalidateInstalledBinaries }): void => {
      void revalidateInstalledBinaries().then((removed: string[]): void => {
        if (removed.length > 0) {
          log.warn(
            `[terrence] Removed ${removed.length} binary install(s) failing integrity check: ${removed.join(", ")}`,
          );
        }
      });
    })
    .catch((error: unknown): void => {
      log.warn(`[terrence] Binary integrity sweep unavailable: ${String(error)}`);
    });
}, 0);
