import { azureDevOpsBaseUrl, azureDevOpsOrganization, azureDevOpsPatAuthorization } from "../lib/azure-devops";
import { newResourceId } from "../lib/resource-id";
import { Elysia } from "elysia";
import { createSign } from "node:crypto";
import { db, isPostgres } from "../db";
import {
  agentPools,
  oauthClientProjects,
  oauthClients,
  oauthTokens,
  organizations,
  projects,
  type users,
} from "../db/schema";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import { decryptSecret, encryptSecret, isEncryptedSecret } from "../lib/secrets";
import { organizationName } from "../lib/response";
import {
  apiURL,
  checkOrganizationPermission,
  checkOrganizationVcsReadPermission,
  pageRequest,
  pagination,
  serviceProviderDisplayName,
  validateExternalUrl,
} from "../lib/utils";
import { authPlugin } from "../auth";
import {
  findVcsIntegrationUsage,
  isVcsIntegrationReferenceConflict,
  vcsIntegrationUsageDetail,
  type VcsIntegrationUsage,
} from "../lib/vcs-integration-usage";
import { cachedOrgByName } from "../lib/cached-lookups";
import { forwardFetch } from "../lib/agent-forwarding";
import { envFlag } from "../lib/env";
import { fetchResolvedExternalUrl, resolveExternalUrl } from "../lib/url-safety";
import {
  pruneExpiredOAuthHandshakeStates,
  putOAuthHandshakeState,
  takeOAuthHandshakeState,
} from "../lib/oauth-handshake";

type SetObj = Readonly<{ status?: number | string; headers: Readonly<Record<string, string | number>> }>;

type ParamCtx = Readonly<{
  params: Readonly<Record<string, string>>;
  query?: Readonly<Record<string, unknown>>;
  body?: unknown;
  request: Readonly<{ headers: Readonly<Headers>; url: string }>;
  user?: Readonly<typeof users.$inferSelect> | null;
  orgId: string | null;
  teamId: string | null;
  set: SetObj;
}>;

type OcItem = Readonly<typeof oauthClients.$inferSelect>;

async function storedClientSecret(value: string): Promise<string> {
  return isEncryptedSecret(value) ? decryptSecret(value) : value;
}

function normalizeOAuthRequestBody(rawBody: unknown): { body: string | undefined } | { error: string } {
  if (rawBody === undefined || rawBody === null) return { body: undefined };
  if (typeof rawBody === "string") return { body: rawBody };
  if (rawBody instanceof URLSearchParams) return { body: rawBody.toString() };
  return { error: "Unsupported request body" };
}

async function oauthFetch(oc: OcItem, url: string, init?: RequestInit): Promise<Response> {
  if (!oauthUrlProtocolAllowed(url)) return new Response("OAuth endpoints must use HTTPS", { status: 422 });
  if (oc.agentPoolId !== null) return forwardFetch(oc.agentPoolId, url, init);
  const destination = await resolveExternalUrl(url, envFlag("TERRENCE_ALLOW_PRIVATE_VCS_URLS"));
  if ("error" in destination) return new Response(destination.error, { status: 422 });
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  const normalized = normalizeOAuthRequestBody(init?.body);
  if ("error" in normalized) return new Response(normalized.error, { status: 422 });
  const body = normalized.body;
  const requestInit: {
    method: string;
    headers: Record<string, string>;
    timeoutMs: number;
    maxResponseBytes: number;
    body?: string;
  } = {
    method: init?.method ?? "GET",
    headers,
    timeoutMs: 15_000,
    maxResponseBytes: 16 * 1024 * 1024,
  };
  if (body !== undefined) requestInit.body = body;
  return fetchResolvedExternalUrl(destination.target, requestInit);
}

function oauthTokenResource(token: Readonly<typeof oauthTokens.$inferSelect>): Record<string, unknown> {
  return {
    id: token.id,
    type: "oauth-tokens",
    attributes: {
      "service-provider-user": token.serviceProviderUser,
      "has-ssh-key": token.hasSshKey,
      "created-at": new Date(token.createdAt).toISOString(),
    },
    relationships: {
      "oauth-client": {
        data: { id: token.oauthClientId, type: "oauth-clients" },
        links: { related: `/api/v2/oauth-clients/${token.oauthClientId}` },
      },
    },
    links: { self: `/api/v2/oauth-tokens/${token.id}` },
  };
}

type OAuth2Endpoints = Readonly<{
  authorization: URL;
  token: URL;
  user: URL;
  scope?: string;
  basicTokenAuth?: boolean;
}>;

type OAuth1Endpoints = Readonly<{
  requestToken: URL;
  authorization: URL;
  accessToken: URL;
  user: URL;
}>;

type OAuthHandshakeStateBase = Readonly<{
  clientId: string;
  expiresAt: number;
  projectId: string | null;
  redirectUri: string;
  tokenOrgId: string | null;
  tokenTeamId: string | null;
  userId: string | null;
}>;

type OAuthHandshakeState = OAuthHandshakeStateBase &
  (Readonly<{ flow: "oauth2" }> | Readonly<{ flow: "oauth1"; requestToken: string; requestTokenSecret: string }>);

type OAuth1HandshakeState = OAuthHandshakeStateBase &
  Readonly<{ flow: "oauth1"; requestToken: string; requestTokenSecret: string }>;

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
// ponytail (resolved): handshake state is now persisted in the database
// (oauth_handshake_states) via src/lib/oauth-handshake.ts, so a callback can
// land on any replica in a multi-instance deployment. The in-memory Map this
// supersedes was replica-local.

// Keep the established storage/adapter names while honoring go-tfe's wire enum.
const PROVIDER_STORAGE_NAMES: Record<string, string> = {
  gitlab_hosted: "gitlab",
  bitbucket_hosted: "bitbucket",
  gitlab_community_edition: "gitlab_ce",
  gitlab_enterprise_edition: "gitlab_ee",
  ado_server: "azure_devops_server",
};
function storedProvider(provider: string): string {
  return PROVIDER_STORAGE_NAMES[provider] ?? provider;
}
function wireProvider(provider: string): string {
  return Object.entries(PROVIDER_STORAGE_NAMES).find(([, stored]) => stored === provider)?.[0] ?? provider;
}

const SERVICE_PROVIDERS = new Set([
  "github",
  "gitlab",
  "bitbucket",
  "github_enterprise",
  "gitlab_ce",
  "gitlab_ee",
  "azure_devops_server",
  "bitbucket_data_center",
  "bitbucket_server",
  "ado_services",
]);

function stringQuery(query: Readonly<Record<string, unknown>> | undefined, name: string): string {
  const value = query?.[name];
  return typeof value === "string" ? value : "";
}

function endpoint(base: string, suffix: string): URL | null {
  try {
    const url = new URL(base);
    if (!["http:", "https:"].includes(url.protocol) || url.username !== "" || url.password !== "") return null;
    url.pathname = `${url.pathname.replace(/\/$/, "")}${suffix}`;
    url.search = "";
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function insecureOAuthUrlsAllowed(): boolean {
  return (
    process.env.NODE_ENV === "test" ||
    (process.env.NODE_ENV === "development" && envFlag("TERRENCE_ALLOW_INSECURE_OAUTH_URLS"))
  );
}

function oauthUrlProtocolAllowed(value: string | URL): boolean {
  try {
    const protocol = typeof value === "string" ? new URL(value).protocol : value.protocol;
    return protocol === "https:" || (protocol === "http:" && insecureOAuthUrlsAllowed());
  } catch {
    return false;
  }
}

function configuredExternalUrlError(value: unknown, field: string): string | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  if (typeof value !== "string") return `${field} must be a valid HTTP or HTTPS URL`;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return `${field} must be a valid HTTP or HTTPS URL`;
  }
  if (parsed.username !== "" || parsed.password !== "") return `${field} must not contain embedded credentials`;
  if (!oauthUrlProtocolAllowed(parsed)) return `${field} must use HTTPS`;
  const reason = validateExternalUrl(value, envFlag("TERRENCE_ALLOW_PRIVATE_VCS_URLS"));
  return reason === null ? undefined : `${field} is unsafe: ${reason}`;
}

function configuredVcsUrlError(apiUrl: unknown, httpUrl: unknown): string | undefined {
  return configuredExternalUrlError(apiUrl, "api-url") ?? configuredExternalUrlError(httpUrl, "http-url");
}

function normalizedConfiguredUrl(value: unknown): unknown {
  return value === "" ? null : value;
}

function configuredUrlOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function configuredUrlOriginChanged(previous: unknown, next: unknown): boolean {
  return configuredUrlOrigin(previous) !== configuredUrlOrigin(next);
}

function validatedOAuth2Endpoints(
  authorization: URL | null,
  token: URL | null,
  user: URL | null,
  extra: Readonly<{ scope: string }> | Readonly<{ basicTokenAuth: boolean }>,
): OAuth2Endpoints | null {
  if (authorization === null || token === null || user === null) return null;
  if (!oauthUrlProtocolAllowed(authorization) || !oauthUrlProtocolAllowed(token) || !oauthUrlProtocolAllowed(user))
    return null;
  return { authorization, token, user, ...extra };
}

function providerDefaultUrls(serviceProvider: string): { httpUrl: string; apiUrl: string } {
  if (serviceProvider === "github") return { httpUrl: "https://github.com", apiUrl: "https://api.github.com" };
  if (serviceProvider === "gitlab") return { httpUrl: "https://gitlab.com", apiUrl: "https://gitlab.com/api/v4" };
  return { httpUrl: "", apiUrl: "" };
}

function oauth2Endpoints(oc: OcItem): OAuth2Endpoints | null {
  if (oc.serviceProvider === "github" || oc.serviceProvider === "github_enterprise") {
    const defaults = providerDefaultUrls(oc.serviceProvider);
    const httpUrl = oc.httpUrl ?? defaults.httpUrl;
    const apiUrl = oc.apiUrl ?? defaults.apiUrl;
    const authorization = endpoint(httpUrl, "/login/oauth/authorize");
    const token = endpoint(httpUrl, "/login/oauth/access_token");
    const user = endpoint(apiUrl, "/user");
    return validatedOAuth2Endpoints(authorization, token, user, { scope: "repo user:email" });
  }
  if (["gitlab", "gitlab_ce", "gitlab_ee"].includes(oc.serviceProvider)) {
    const defaults = providerDefaultUrls(oc.serviceProvider);
    const httpUrl = oc.httpUrl ?? defaults.httpUrl;
    const apiUrl = oc.apiUrl ?? defaults.apiUrl;
    const authorization = endpoint(httpUrl, "/oauth/authorize");
    const token = endpoint(httpUrl, "/oauth/token");
    const user = endpoint(apiUrl, "/user");
    return validatedOAuth2Endpoints(authorization, token, user, { scope: "api" });
  }
  if (oc.serviceProvider === "bitbucket") {
    const authorization = endpoint(oc.httpUrl ?? "https://bitbucket.org", "/site/oauth2/authorize");
    const token = endpoint(oc.httpUrl ?? "https://bitbucket.org", "/site/oauth2/access_token");
    const user = endpoint(oc.apiUrl ?? "https://api.bitbucket.org/2.0", "/user");
    return validatedOAuth2Endpoints(authorization, token, user, { basicTokenAuth: true });
  }
  return null;
}

function oauth1Endpoints(oc: OcItem): OAuth1Endpoints | null {
  if (oc.serviceProvider !== "bitbucket_data_center" || oc.httpUrl === null) return null;
  const requestToken = endpoint(oc.httpUrl, "/plugins/servlet/oauth/request-token");
  const authorization = endpoint(oc.httpUrl, "/plugins/servlet/oauth/authorize");
  const accessToken = endpoint(oc.httpUrl, "/plugins/servlet/oauth/access-token");
  const user = endpoint(oc.httpUrl, "/plugins/servlet/applinks/whoami");
  return requestToken !== null &&
    authorization !== null &&
    accessToken !== null &&
    user !== null &&
    oauthUrlProtocolAllowed(requestToken) &&
    oauthUrlProtocolAllowed(authorization) &&
    oauthUrlProtocolAllowed(accessToken) &&
    oauthUrlProtocolAllowed(user)
    ? { requestToken, authorization, accessToken, user }
    : null;
}

function oauthPercentEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character: string): string => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function oauthSignatureBase(
  method: string,
  rawUrl: string,
  parameters: readonly (readonly [string, string])[],
): string {
  const url = new URL(rawUrl);
  const normalizedParameters = [...url.searchParams.entries(), ...parameters]
    .map(([key, value]): readonly [string, string] => [oauthPercentEncode(key), oauthPercentEncode(value)])
    .sort(([leftKey, leftValue], [rightKey, rightValue]): number =>
      leftKey === rightKey
        ? leftValue < rightValue
          ? -1
          : leftValue > rightValue
            ? 1
            : 0
        : leftKey < rightKey
          ? -1
          : 1,
    )
    .map(([key, value]): string => `${key}=${value}`)
    .join("&");
  const baseUrl = `${url.protocol}//${url.host}${url.pathname === "" ? "/" : url.pathname}`;
  return [method.toUpperCase(), oauthPercentEncode(baseUrl), oauthPercentEncode(normalizedParameters)].join("&");
}

async function oauth1Authorization(
  method: "GET" | "POST",
  url: string,
  consumerKey: string,
  consumerSecret: string,
  token?: string,
  tokenSecret = "",
  extraParameters: Readonly<Record<string, string>> = {},
): Promise<string> {
  const rsa = /-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(consumerSecret);
  const oauthParameters: [string, string][] = [
    ["oauth_consumer_key", consumerKey],
    ["oauth_nonce", crypto.randomUUID().replaceAll("-", "")],
    ["oauth_signature_method", rsa ? "RSA-SHA1" : "HMAC-SHA1"],
    ["oauth_timestamp", Math.floor(Date.now() / 1000).toString()],
    ["oauth_version", "1.0"],
    ...Object.entries(extraParameters),
  ];
  if (token !== undefined) oauthParameters.push(["oauth_token", token]);

  const signatureBase = oauthSignatureBase(method, url, oauthParameters);
  let signature: string;
  if (rsa) {
    const signer = createSign("RSA-SHA1");
    signer.update(signatureBase);
    signer.end();
    signature = signer.sign(consumerSecret, "base64");
  } else {
    // RFC 5849 section 3.4.2 mandates HMAC-SHA1 for this OAuth 1 flow. This is
    // request-message authentication, not password hashing. Web Crypto models
    // that distinction directly while preserving the required wire signature.
    const encoder = new TextEncoder();
    const signingKey = await crypto.subtle.importKey(
      "raw",
      encoder.encode(`${oauthPercentEncode(consumerSecret)}&${oauthPercentEncode(tokenSecret)}`),
      { name: "HMAC", hash: "SHA-1" },
      false,
      ["sign"],
    );
    signature = Buffer.from(await crypto.subtle.sign("HMAC", signingKey, encoder.encode(signatureBase))).toString(
      "base64",
    );
  }
  oauthParameters.push(["oauth_signature", signature]);

  return `OAuth ${oauthParameters
    .sort(([left], [right]): number => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]): string => `${oauthPercentEncode(key)}="${oauthPercentEncode(value)}"`)
    .join(", ")}`;
}

async function oauth1TokenRequest(
  oc: OcItem,
  url: string,
  extraParameters: Readonly<Record<string, string>>,
  token?: string,
  tokenSecret = "",
): Promise<{ token: string; tokenSecret: string; callbackConfirmed: boolean } | null> {
  if (oc.key === null || oc.key === "" || oc.secret === null || oc.secret === "") return null;
  const secret = await storedClientSecret(oc.secret);
  const response = await oauthFetch(oc, url, {
    method: "POST",
    headers: {
      Accept: "application/x-www-form-urlencoded",
      Authorization: await oauth1Authorization("POST", url, oc.key, secret, token, tokenSecret, extraParameters),
    },
  });
  if (!response.ok) return null;
  const payload = providerPayload(await response.text());
  return typeof payload["oauth_token"] === "string" &&
    payload["oauth_token"] !== "" &&
    typeof payload["oauth_token_secret"] === "string"
    ? {
        token: payload["oauth_token"],
        tokenSecret: payload["oauth_token_secret"],
        callbackConfirmed: payload["oauth_callback_confirmed"] === "true",
      }
    : null;
}

async function oauth1ProviderUser(oc: OcItem, url: string, token: string, tokenSecret: string): Promise<string | null> {
  if (oc.key === null || oc.key === "" || oc.secret === null || oc.secret === "") return null;
  const secret = await storedClientSecret(oc.secret);
  const response = await oauthFetch(oc, url, {
    headers: {
      Accept: "application/json, text/plain",
      Authorization: await oauth1Authorization("GET", url, oc.key, secret, token, tokenSecret),
    },
  });
  if (!response.ok) return null;
  const text = (await response.text()).trim();
  const payload = providerPayload(text);
  const username = [payload["name"], payload["username"], payload["slug"], payload["displayName"]].find(
    (value: unknown): value is string => typeof value === "string" && value !== "",
  );
  return username ?? (text !== "" && !text.startsWith("{") ? text : null);
}

async function pruneOAuthStates(now = Date.now()): Promise<void> {
  await pruneExpiredOAuthHandshakeStates(now);
}

async function validHandshakeProjectScope(oc: OcItem, projectId: string | null): Promise<boolean> {
  const scopedProjects = await db.query.oauthClientProjects.findMany({
    where: eq(oauthClientProjects.oauthClientId, oc.id),
  });
  if (scopedProjects.length > 0 && projectId === null) return false;
  if (projectId === null) return true;
  const project = await db.query.projects.findFirst({
    where: and(eq(projects.id, projectId), eq(projects.orgId, oc.orgId)),
  });
  return (
    project !== undefined &&
    (scopedProjects.length === 0 || scopedProjects.some((scope): boolean => scope.projectId === projectId))
  );
}

function providerPayload(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return Object.fromEntries(new URLSearchParams(text));
  }
}

async function exchangeAuthorizationCode(
  oc: OcItem,
  tokenUrl: string,
  userUrl: string,
  basicTokenAuth: boolean,
  code: string,
  redirectUri: string,
): Promise<{ accessToken: string; serviceProviderUser: string | null } | null> {
  if (oc.key === null || oc.key === "" || oc.secret === null || oc.secret === "") return null;
  const secret = await storedClientSecret(oc.secret);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
  });
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/x-www-form-urlencoded",
  };
  if (basicTokenAuth) {
    headers["Authorization"] = `Basic ${Buffer.from(`${oc.key}:${secret}`).toString("base64")}`;
  } else {
    body.set("client_id", oc.key);
    body.set("client_secret", secret);
  }

  const tokenResponse = await oauthFetch(oc, tokenUrl, { method: "POST", headers, body });
  if (!tokenResponse.ok) return null;
  const tokenPayload = providerPayload(await tokenResponse.text());
  const accessToken = tokenPayload["access_token"];
  if (typeof accessToken !== "string" || accessToken === "") return null;

  const userResponse = await oauthFetch(oc, userUrl, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
  });
  const userPayload = userResponse.ok ? providerPayload(await userResponse.text()) : {};
  const username = [
    userPayload["login"],
    userPayload["username"],
    userPayload["nickname"],
    userPayload["display_name"],
  ].find((value: unknown): value is string => typeof value === "string" && value !== "");
  return { accessToken, serviceProviderUser: username ?? null };
}

function parseProjectIdentifiers(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = new Set<string>();
  for (const item of value) {
    if (item === null || typeof item !== "object") return null;
    const identifier = item as Record<string, unknown>;
    if (identifier["type"] !== "projects" || typeof identifier["id"] !== "string" || identifier["id"] === "")
      return null;
    ids.add(identifier["id"]);
  }
  return [...ids];
}

function relationshipProjectIds(data: Readonly<Record<string, unknown>> | undefined): string[] | null | undefined {
  if (data?.["relationships"] === undefined) return undefined;
  if (data["relationships"] === null || typeof data["relationships"] !== "object") return null;
  const relationships = data["relationships"] as Record<string, unknown>;
  if (!Object.hasOwn(relationships, "projects")) return undefined;
  const projectRelationship = relationships["projects"];
  if (projectRelationship === null || typeof projectRelationship !== "object") return null;
  return parseProjectIdentifiers((projectRelationship as Record<string, unknown>)["data"]);
}

function relationshipAgentPoolId(
  data: Readonly<Record<string, unknown>> | undefined,
): string | null | undefined | false {
  if (data?.["relationships"] === undefined) return undefined;
  if (data["relationships"] === null || typeof data["relationships"] !== "object") return false;
  const relationships = data["relationships"] as Record<string, unknown>;
  if (!Object.hasOwn(relationships, "agent-pool")) return undefined;
  const relationship = relationships["agent-pool"];
  if (relationship === null || typeof relationship !== "object") return false;
  const identifier = (relationship as Record<string, unknown>)["data"];
  if (identifier === null) return null;
  if (typeof identifier !== "object") return false;
  const resource = identifier as Record<string, unknown>;
  return resource["type"] === "agent-pools" && typeof resource["id"] === "string" && resource["id"] !== ""
    ? resource["id"]
    : false;
}

async function validProjectScope(projectIds: readonly string[], orgId: string): Promise<boolean> {
  if (projectIds.length === 0) return true;
  const matchingProjects = await db.query.projects.findMany({
    where: and(eq(projects.orgId, orgId), inArray(projects.id, [...projectIds])),
  });
  return matchingProjects.length === projectIds.length;
}

async function validAgentPool(agentPoolId: string, orgId: string): Promise<boolean> {
  return (
    (await db.query.agentPools.findFirst({
      where: and(eq(agentPools.id, agentPoolId), eq(agentPools.orgId, orgId)),
    })) !== undefined
  );
}

async function replaceProjectScope(oauthClientId: string, projectIds: readonly string[]): Promise<void> {
  await db.transaction(async (tx: unknown): Promise<void> => {
    const t = tx as typeof db;
    await t.delete(oauthClientProjects).where(eq(oauthClientProjects.oauthClientId, oauthClientId));
    if (projectIds.length > 0) {
      await t.insert(oauthClientProjects).values(
        projectIds.map((projectId: string): typeof oauthClientProjects.$inferInsert => ({
          id: newResourceId("ocp"),
          oauthClientId,
          projectId,
        })),
      );
    }
  });
}

async function oauthClientResource(
  oc: OcItem,
  request: Readonly<{ url: string }>,
  orgNameOverride?: string | null,
): Promise<Record<string, unknown>> {
  const [projectLinks, orgName, tokenLinks] = await Promise.all([
    db.query.oauthClientProjects.findMany({
      where: eq(oauthClientProjects.oauthClientId, oc.id),
    }),
    orgNameOverride !== undefined ? Promise.resolve(orgNameOverride) : organizationName(oc.orgId),
    db.query.oauthTokens.findMany({ where: eq(oauthTokens.oauthClientId, oc.id), columns: { id: true } }),
  ]);
  return {
    id: oc.id,
    type: "oauth-clients",
    attributes: {
      name: oc.name,
      "service-provider": wireProvider(oc.serviceProvider),
      "ado-org-name": oc.adoOrgName,
      "service-provider-display-name": serviceProviderDisplayName(oc.serviceProvider),
      "api-url": oc.apiUrl,
      "http-url": oc.httpUrl,
      "rsa-public-key": oc.rsaPublicKey,
      "organization-scoped": oc.organizationScoped === true,
      "callback-url": apiURL(request, `/api/v2/oauth-clients/${oc.id}/callback`),
      "connect-path": `/api/v2/oauth-clients/${oc.id}/connect`,
    },
    relationships: {
      // go-tfe unmarshals OAuthClient.Organization from this relationship;
      // without it the provider's tfe_oauth_client read dereferences nil.
      organization: { data: { id: orgName ?? oc.orgId, type: "organizations" } },
      projects: {
        data: projectLinks.map((link): Record<string, string> => ({ id: link.projectId, type: "projects" })),
      },
      "oauth-tokens": {
        data: tokenLinks.map((token): Record<string, string> => ({ id: token.id, type: "oauth-tokens" })),
        links: { related: `/api/v2/oauth-clients/${oc.id}/oauth-tokens` },
      },
      "agent-pool": {
        data: oc.agentPoolId === null ? null : { id: oc.agentPoolId, type: "agent-pools" },
        links: oc.agentPoolId === null ? {} : { related: `/api/v2/agent-pools/${oc.agentPoolId}` },
      },
    },
  };
}

function unprocessable(set: SetObj, detail: string): { errors: { status: string; title: string; detail: string }[] } {
  (set as { status: number }).status = 422;
  return { errors: [{ status: "422", title: "Unprocessable Entity", detail }] };
}

function oauthFlowError(
  set: SetObj,
  status: number,
  title: string,
  detail: string,
): { errors: { status: string; title: string; detail: string }[] } {
  (set as { status: number }).status = status;
  return { errors: [{ status: String(status), title, detail }] };
}

function redirect(location: string, status: 302 | 303): Response {
  return new Response(null, {
    status,
    headers: {
      "Cache-Control": "no-store",
      Location: location,
      "Referrer-Policy": "no-referrer",
    },
  });
}

function authorizationResponse(
  request: Readonly<{ headers: Readonly<Headers> }>,
  state: string,
  location: string,
): Response {
  const acceptsJson = (request.headers.get("accept") ?? "").split(",").some((value: string): boolean => {
    const mediaType = value.split(";", 1)[0]?.trim().toLowerCase();
    return mediaType === "application/json" || mediaType === "application/vnd.api+json";
  });
  if (!acceptsJson) return redirect(location, 302);
  return Response.json(
    {
      data: {
        id: state,
        type: "vcs-authorization-requests",
        attributes: { "authorization-url": location },
      },
    },
    {
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "application/vnd.api+json",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}

async function completeOAuthHandshake(
  oc: OcItem,
  storedToken: string,
  serviceProviderUser: string | null,
  request: Readonly<{ url: string }>,
): Promise<Response> {
  const tokenId = newResourceId("ot");
  await db.insert(oauthTokens).values({
    id: tokenId,
    oauthClientId: oc.id,
    serviceProviderUser,
    token: await encryptSecret(storedToken),
    createdAt: Date.now(),
  });
  const org = await db.query.organizations.findFirst({ where: eq(organizations.id, oc.orgId) });
  const destination = new URL(`/app/${encodeURIComponent(org?.name ?? oc.orgId)}/settings/vcs`, request.url);
  destination.searchParams.set("oauth_token_id", tokenId);
  return redirect(destination.toString(), 303);
}

function oauthClientPatchDocument(body: unknown): {
  data: Record<string, unknown> | undefined;
  attributes: Record<string, unknown>;
} {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data = payload["data"] as Record<string, unknown> | undefined;
  const attributes =
    typeof data?.["attributes"] === "object" && data["attributes"] !== null
      ? (data["attributes"] as Record<string, unknown>)
      : {};
  return { data, attributes };
}

/** go-tfe uses oauth-token-string for Azure PATs; the UI uses oauth-token. */
function normalizeOAuthTokenAttributes(attributes: Record<string, unknown>): string | undefined {
  const token = attributes["oauth-token"];
  const tokenString = attributes["oauth-token-string"];
  if (
    (token !== undefined && typeof token !== "string") ||
    (tokenString !== undefined && typeof tokenString !== "string")
  )
    return "oauth-token and oauth-token-string must be strings";
  if (token !== undefined && tokenString !== undefined && token !== tokenString)
    return "oauth-token and oauth-token-string must match when both are supplied";
  if (tokenString !== undefined) attributes["oauth-token"] = tokenString;
  return undefined;
}

function hasOAuthClientUpdates(
  credentialsInvalidated: boolean,
  updates: Readonly<Partial<typeof oauthClients.$inferInsert>>,
  token: unknown,
): boolean {
  return credentialsInvalidated || Object.keys(updates).length > 0 || token !== undefined;
}

function applyOAuthClientFieldUpdates(
  attributes: Record<string, unknown>,
  updates: Partial<typeof oauthClients.$inferInsert>,
  set: SetObj,
): unknown {
  if (attributes["organization-scoped"] !== undefined) {
    if (typeof attributes["organization-scoped"] !== "boolean")
      return unprocessable(set, "organization-scoped must be a boolean");
    updates.organizationScoped = attributes["organization-scoped"];
  }
  if (typeof attributes["name"] === "string") updates.name = attributes["name"];
  if (attributes["service-provider"] !== undefined) {
    if (
      typeof attributes["service-provider"] !== "string" ||
      !SERVICE_PROVIDERS.has(storedProvider(attributes["service-provider"]))
    )
      return unprocessable(set, "Unsupported service provider");
    updates.serviceProvider = storedProvider(attributes["service-provider"]);
  }
  if (attributes["ado-org-name"] !== undefined) {
    if (attributes["ado-org-name"] !== null && typeof attributes["ado-org-name"] !== "string")
      return unprocessable(set, "ado-org-name must be a string or null");
    updates.adoOrgName = attributes["ado-org-name"];
  }
  return null;
}

type OAuthConnectContext = {
  projectId: string | null;
  tokenOrgId: string | null;
  tokenTeamId: string | null;
  userId: string | null;
};

async function resolveOAuthClientScope(
  data: Record<string, unknown> | undefined,
  orgId: string,
  updates: Partial<typeof oauthClients.$inferInsert>,
  set: SetObj,
): Promise<{ projectIds: string[] | undefined } | { error: unknown }> {
  const projectIds = relationshipProjectIds(data);
  if (projectIds === null) return { error: unprocessable(set, "Projects must be valid project resource identifiers") };
  if (projectIds !== undefined && !(await validProjectScope(projectIds, orgId)))
    return { error: unprocessable(set, "One or more projects do not belong to the organization") };
  const agentPoolId = relationshipAgentPoolId(data);
  if (agentPoolId === false)
    return { error: unprocessable(set, "Agent pool must be a valid agent-pools resource identifier") };
  if (typeof agentPoolId === "string" && !(await validAgentPool(agentPoolId, orgId))) {
    return { error: unprocessable(set, "Agent pool does not belong to the organization") };
  }
  if (agentPoolId !== undefined) updates.agentPoolId = agentPoolId;
  return { projectIds };
}

function setNullableString(
  updates: Partial<typeof oauthClients.$inferInsert>,
  column: "apiUrl" | "httpUrl" | "key" | "rsaPublicKey",
  present: boolean,
  value: unknown,
): void {
  if (present) updates[column] = typeof value === "string" ? value : null;
}

async function applyOAuthClientCredentialUpdates(
  attributes: Record<string, unknown>,
  oc: typeof oauthClients.$inferSelect,
  updates: Partial<typeof oauthClients.$inferInsert>,
  set: SetObj,
): Promise<{ credentialsInvalidated: boolean } | { error: unknown }> {
  const requestedApiUrl =
    attributes["api-url"] !== undefined ? normalizedConfiguredUrl(attributes["api-url"]) : oc.apiUrl;
  const requestedHttpUrl =
    attributes["http-url"] !== undefined ? normalizedConfiguredUrl(attributes["http-url"]) : oc.httpUrl;
  const urlError = configuredVcsUrlError(
    attributes["api-url"] !== undefined ? requestedApiUrl : null,
    attributes["http-url"] !== undefined ? requestedHttpUrl : null,
  );
  if (urlError !== undefined) return { error: unprocessable(set, urlError) };
  setNullableString(updates, "apiUrl", attributes["api-url"] !== undefined, requestedApiUrl);
  setNullableString(updates, "httpUrl", attributes["http-url"] !== undefined, requestedHttpUrl);
  setNullableString(updates, "key", attributes["key"] !== undefined, attributes["key"]);
  if (attributes["secret"] !== undefined)
    updates.secret = typeof attributes["secret"] === "string" ? await encryptSecret(attributes["secret"]) : null;
  setNullableString(updates, "rsaPublicKey", attributes["rsa-public-key"] !== undefined, attributes["rsa-public-key"]);
  const serviceProviderChanged =
    updates.serviceProvider !== undefined && updates.serviceProvider !== oc.serviceProvider;
  const endpointOriginChanged =
    configuredUrlOriginChanged(oc.apiUrl, requestedApiUrl) || configuredUrlOriginChanged(oc.httpUrl, requestedHttpUrl);
  const adoOrgChanged =
    updates.adoOrgName !== undefined &&
    azureDevOpsOrganization(updates.adoOrgName) !== azureDevOpsOrganization(oc.adoOrgName);
  const credentialsInvalidated = serviceProviderChanged || endpointOriginChanged || adoOrgChanged;
  if (credentialsInvalidated && attributes["secret"] === undefined) updates.secret = null;
  return { credentialsInvalidated };
}

function azureDevOpsClientError(
  client: Readonly<{
    serviceProvider: string;
    adoOrgName?: string | null;
    apiUrl?: string | null;
    httpUrl?: string | null;
  }>,
  token: unknown,
): string | undefined {
  if (client.serviceProvider !== "ado_services") return undefined;
  if (token !== undefined && (typeof token !== "string" || azureDevOpsPatAuthorization(token) === undefined))
    return "oauth-token must be a nonempty Azure DevOps personal access token";
  // Empty compatibility records remain valid, but cannot acquire credentials until scoped.
  if (token === undefined && (client.adoOrgName === undefined || client.adoOrgName === null)) return undefined;
  if (
    azureDevOpsBaseUrl(client.adoOrgName, client.apiUrl) === undefined ||
    azureDevOpsBaseUrl(client.adoOrgName, client.httpUrl) === undefined
  )
    return "Azure DevOps Services requires ado-org-name and HTTPS dev.azure.com URLs for that organization";
  return undefined;
}

async function saveAzureDevOpsPat(
  tx: Readonly<Pick<typeof db, "query" | "insert" | "update">>,
  clientId: string,
  token: string,
): Promise<void> {
  if (isPostgres) {
    const database = tx as unknown as { execute: (query: unknown) => Promise<unknown> };
    await database.execute(sql`SELECT id FROM oauth_clients WHERE id = ${clientId} FOR UPDATE`);
  }
  const encrypted = await encryptSecret(token);
  const existing = await tx.query.oauthTokens.findFirst({ where: eq(oauthTokens.oauthClientId, clientId) });
  if (existing === undefined) {
    await tx.insert(oauthTokens).values({
      id: newResourceId("ot"),
      oauthClientId: clientId,
      token: encrypted,
      serviceProviderUser: null,
      createdAt: Date.now(),
    });
  } else {
    // Preserve every referenced token ID when rotating a PAT.
    await tx.update(oauthTokens).set({ token: encrypted }).where(eq(oauthTokens.oauthClientId, clientId));
  }
}

async function unchangedOAuthClientCredentialScope(
  tx: Readonly<Pick<typeof db, "query">>,
  previous: OcItem,
): Promise<boolean> {
  if (isPostgres) {
    const database = tx as unknown as { execute: (query: unknown) => Promise<unknown> };
    await database.execute(sql`SELECT id FROM oauth_clients WHERE id = ${previous.id} FOR UPDATE`);
  }
  const current = await tx.query.oauthClients.findFirst({ where: eq(oauthClients.id, previous.id) });
  return (
    current !== undefined &&
    current.serviceProvider === previous.serviceProvider &&
    current.apiUrl === previous.apiUrl &&
    current.httpUrl === previous.httpUrl &&
    azureDevOpsOrganization(current.adoOrgName) === azureDevOpsOrganization(previous.adoOrgName)
  );
}

function azureDevOpsUpdateError(
  client: OcItem,
  updates: Partial<typeof oauthClients.$inferInsert>,
  token: unknown,
): string | undefined {
  return azureDevOpsClientError(
    {
      serviceProvider: updates.serviceProvider ?? client.serviceProvider,
      adoOrgName: updates.adoOrgName === undefined ? client.adoOrgName : updates.adoOrgName,
      apiUrl: updates.apiUrl === undefined ? client.apiUrl : updates.apiUrl,
      httpUrl: updates.httpUrl === undefined ? client.httpUrl : updates.httpUrl,
    },
    token,
  );
}

function azureDevOpsCreateError(serviceProvider: string, attributes: Record<string, unknown>): string | undefined {
  if (
    attributes["ado-org-name"] !== undefined &&
    attributes["ado-org-name"] !== null &&
    typeof attributes["ado-org-name"] !== "string"
  )
    return "ado-org-name must be a string or null";
  const apiUrl = normalizedConfiguredUrl(attributes["api-url"]);
  const httpUrl = normalizedConfiguredUrl(attributes["http-url"]);
  return azureDevOpsClientError(
    {
      serviceProvider,
      adoOrgName: typeof attributes["ado-org-name"] === "string" ? attributes["ado-org-name"] : null,
      apiUrl: typeof apiUrl === "string" ? apiUrl : null,
      httpUrl: typeof httpUrl === "string" ? httpUrl : null,
    },
    attributes["oauth-token"],
  );
}

function validateOAuthClientCreate(
  attributes: Record<string, unknown>,
  set: SetObj,
): { name: string; serviceProvider: string } | { error: unknown } {
  const name = typeof attributes["name"] === "string" ? attributes["name"] : "";
  if (name === "") return { error: unprocessable(set, "Name is required") };
  const rawServiceProvider = attributes["service-provider"];
  if (rawServiceProvider !== undefined && typeof rawServiceProvider !== "string")
    return { error: unprocessable(set, "Unsupported service provider") };
  const serviceProvider = storedProvider(rawServiceProvider ?? "github");
  if (!SERVICE_PROVIDERS.has(serviceProvider)) return { error: unprocessable(set, "Unsupported service provider") };
  const urlError = configuredVcsUrlError(
    normalizedConfiguredUrl(attributes["api-url"]) ?? null,
    normalizedConfiguredUrl(attributes["http-url"]) ?? null,
  );
  if (urlError !== undefined) return { error: unprocessable(set, urlError) };
  if (attributes["organization-scoped"] !== undefined && typeof attributes["organization-scoped"] !== "boolean") {
    return { error: unprocessable(set, "organization-scoped must be a boolean") };
  }
  const adoError = azureDevOpsCreateError(serviceProvider, attributes);
  if (adoError !== undefined) return { error: unprocessable(set, adoError) };
  return { name, serviceProvider };
}

function resolveOAuthClientSecretFields(attributes: Record<string, unknown>): {
  apiUrl: string | null;
  httpUrl: string | null;
  key: string | null;
  secret: string | null;
  rsaPublicKey: string | null;
  organizationScoped: boolean;
} {
  const apiUrlValue = normalizedConfiguredUrl(attributes["api-url"]);
  const httpUrlValue = normalizedConfiguredUrl(attributes["http-url"]);
  return {
    apiUrl: typeof apiUrlValue === "string" ? apiUrlValue : null,
    httpUrl: typeof httpUrlValue === "string" ? httpUrlValue : null,
    key: typeof attributes["key"] === "string" ? attributes["key"] : null,
    secret: typeof attributes["secret"] === "string" ? attributes["secret"] : null,
    rsaPublicKey: typeof attributes["rsa-public-key"] === "string" ? attributes["rsa-public-key"] : null,
    organizationScoped: attributes["organization-scoped"] === true,
  };
}

function oauthClientCredentialsError(
  oc: Readonly<{ key: string | null; secret: string | null }>,
  set: SetObj,
): unknown {
  if (oc.key === null || oc.key === "" || oc.secret === null || oc.secret === "") {
    return unprocessable(set, "OAuth client key and secret are required");
  }
  return null;
}

async function connectOAuth1Flow(
  oc: typeof oauthClients.$inferSelect,
  oauth1: OAuth1Endpoints,
  redirectUri: string,
  state: string,
  ctx: OAuthConnectContext,
  request: ParamCtx["request"],
  set: SetObj,
): Promise<unknown> {
  const callback = new URL(redirectUri);
  callback.searchParams.set("state", state);
  let requestToken: { token: string; tokenSecret: string; callbackConfirmed: boolean } | null;
  try {
    requestToken = await oauth1TokenRequest(oc, oauth1.requestToken.toString(), {
      oauth_callback: callback.toString(),
    });
  } catch {
    requestToken = null;
  }
  if (requestToken?.callbackConfirmed !== true) {
    return oauthFlowError(
      set,
      502,
      "VCS Provider Error",
      "Bitbucket Data Center did not return a usable request token",
    );
  }
  await putOAuthHandshakeState(state, Date.now() + OAUTH_STATE_TTL_MS, {
    clientId: oc.id,
    flow: "oauth1",
    projectId: ctx.projectId,
    redirectUri: callback.toString(),
    requestToken: requestToken.token,
    requestTokenSecret: requestToken.tokenSecret,
    tokenOrgId: ctx.tokenOrgId,
    tokenTeamId: ctx.tokenTeamId,
    userId: ctx.userId,
  });
  oauth1.authorization.searchParams.set("oauth_token", requestToken.token);
  return authorizationResponse(request, state, oauth1.authorization.toString());
}

async function connectOAuth2Flow(
  clientId: string,
  clientKey: string,
  oauth2: OAuth2Endpoints,
  redirectUri: string,
  state: string,
  ctx: OAuthConnectContext,
  request: ParamCtx["request"],
): Promise<unknown> {
  await putOAuthHandshakeState(state, Date.now() + OAUTH_STATE_TTL_MS, {
    clientId,
    flow: "oauth2",
    projectId: ctx.projectId,
    redirectUri,
    tokenOrgId: ctx.tokenOrgId,
    tokenTeamId: ctx.tokenTeamId,
    userId: ctx.userId,
  });
  oauth2.authorization.searchParams.set("client_id", clientKey);
  oauth2.authorization.searchParams.set("redirect_uri", redirectUri);
  oauth2.authorization.searchParams.set("response_type", "code");
  oauth2.authorization.searchParams.set("state", state);
  if (oauth2.scope !== undefined) oauth2.authorization.searchParams.set("scope", oauth2.scope);
  return authorizationResponse(request, state, oauth2.authorization.toString());
}

async function resolveConnectClient(
  params: ParamCtx["params"],
  user: ParamCtx["user"],
  tokenOrgId: string | null | undefined,
  tokenTeamId: string | null | undefined,
  set: SetObj,
): Promise<{ oc: typeof oauthClients.$inferSelect } | { error: unknown }> {
  const ocId = params["oc_id"] ?? "";
  const oc = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, ocId) });
  if (
    oc === undefined ||
    !(await checkOrganizationPermission(oc.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-vcs-settings"))
  ) {
    (set as { status: number }).status = 404;
    return { error: { errors: [{ status: "404", title: "Not Found" }] } };
  }
  return { oc };
}

async function resolveHandshakeProject(
  oc: typeof oauthClients.$inferSelect,
  query: ParamCtx["query"],
  set: SetObj,
): Promise<{ projectId: string | null } | { error: unknown }> {
  const rawProjectId = stringQuery(query, "project_id");
  const projectId = rawProjectId === "" ? null : rawProjectId;
  if (!(await validHandshakeProjectScope(oc, projectId))) {
    return { error: oauthFlowError(set, 403, "Forbidden", "The OAuth client is not available to that project") };
  }
  return { projectId };
}

async function resolveCallbackHandshake(
  params: ParamCtx["params"],
  query: ParamCtx["query"],
  set: SetObj,
): Promise<{ state: OAuthHandshakeState; oc: typeof oauthClients.$inferSelect } | { error: unknown }> {
  await pruneOAuthStates();
  const stateId = stringQuery(query, "state");
  const state = await takeOAuthHandshakeState<OAuthHandshakeState>(stateId);
  if (state?.clientId !== (params["oc_id"] ?? "")) {
    return { error: oauthFlowError(set, 400, "Invalid OAuth Callback", "OAuth state is missing, expired, or invalid") };
  }
  if (stringQuery(query, "error") !== "") {
    return {
      error: oauthFlowError(
        set,
        400,
        "OAuth Authorization Failed",
        "The VCS provider did not authorize the connection",
      ),
    };
  }
  const oc = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, state.clientId) });
  const stillAuthorized = await checkOrganizationPermission(
    oc?.orgId ?? "",
    state.userId ?? undefined,
    state.tokenOrgId,
    state.tokenTeamId,
    "manage-vcs-settings",
  );
  if (oc === undefined || !stillAuthorized || !(await validHandshakeProjectScope(oc, state.projectId))) {
    return { error: oauthFlowError(set, 403, "Forbidden", "OAuth client authorization is no longer valid") };
  }
  return { state, oc };
}

async function completeOAuth1Callback(
  oc: typeof oauthClients.$inferSelect,
  state: OAuth1HandshakeState,
  query: ParamCtx["query"],
  request: ParamCtx["request"],
  set: SetObj,
): Promise<unknown> {
  const callbackToken = stringQuery(query, "oauth_token");
  const verifier = stringQuery(query, "oauth_verifier");
  if (callbackToken !== state.requestToken || verifier === "") {
    return oauthFlowError(set, 400, "Invalid OAuth Callback", "OAuth request token or verifier is invalid");
  }
  const endpoints = oauth1Endpoints(oc);
  if (endpoints === null) return unprocessable(set, "This VCS provider does not support the OAuth 1.0 flow");

  let exchanged: { token: string; tokenSecret: string } | null;
  try {
    exchanged = await oauth1TokenRequest(
      oc,
      endpoints.accessToken.toString(),
      { oauth_verifier: verifier },
      state.requestToken,
      state.requestTokenSecret,
    );
  } catch {
    exchanged = null;
  }
  if (exchanged === null) {
    return oauthFlowError(set, 502, "VCS Provider Error", "Bitbucket Data Center did not return a usable access token");
  }
  let serviceProviderUser: string | null = null;
  try {
    serviceProviderUser = await oauth1ProviderUser(
      oc,
      endpoints.user.toString(),
      exchanged.token,
      exchanged.tokenSecret,
    );
  } catch {
    // The token is still usable when Bitbucket's optional identity endpoint is unavailable.
  }
  return completeOAuthHandshake(
    oc,
    JSON.stringify({
      oauth_token: exchanged.token,
      oauth_token_secret: exchanged.tokenSecret,
    }),
    serviceProviderUser,
    request,
  );
}

async function completeOAuth2Callback(
  oc: typeof oauthClients.$inferSelect,
  state: OAuthHandshakeState,
  query: ParamCtx["query"],
  request: ParamCtx["request"],
  set: SetObj,
): Promise<unknown> {
  const code = stringQuery(query, "code");
  if (code === "") return oauthFlowError(set, 400, "Invalid OAuth Callback", "Authorization code is required");
  const endpoints = oauth2Endpoints(oc);
  if (endpoints === null)
    return unprocessable(set, "This VCS provider does not support the OAuth2 authorization-code flow");

  let exchanged: { accessToken: string; serviceProviderUser: string | null } | null;
  try {
    exchanged = await exchangeAuthorizationCode(
      oc,
      endpoints.token.toString(),
      endpoints.user.toString(),
      endpoints.basicTokenAuth === true,
      code,
      state.redirectUri,
    );
  } catch {
    exchanged = null;
  }
  if (exchanged === null) {
    return oauthFlowError(set, 502, "VCS Provider Error", "The VCS provider did not return a usable access token");
  }
  return completeOAuthHandshake(oc, exchanged.accessToken, exchanged.serviceProviderUser, request);
}

function parseOAuthTokenSshKey(
  attributes: Record<string, unknown>,
  set: SetObj,
): { sshKey: string | undefined } | { error: unknown } {
  if (attributes["ssh-key"] !== undefined && typeof attributes["ssh-key"] !== "string") {
    (set as { status: number }).status = 422;
    return {
      error: { errors: [{ status: "422", title: "Unprocessable Entity", detail: "ssh-key must be a string" }] },
    };
  }
  const sshKey = typeof attributes["ssh-key"] === "string" ? attributes["ssh-key"].trim() : undefined;
  return { sshKey };
}

async function applyOAuthTokenSshKey(
  ot: typeof oauthTokens.$inferSelect,
  sshKey: string | undefined,
  otId: string,
): Promise<typeof oauthTokens.$inferSelect | undefined> {
  if (sshKey === undefined) return ot;
  return (
    await db
      .update(oauthTokens)
      .set({
        sshKey: sshKey === "" ? null : await encryptSecret(sshKey),
        hasSshKey: sshKey !== "",
      })
      .where(eq(oauthTokens.id, otId))
      .returning()
  )[0];
}

export const oauthClientRoutes = new Elysia({ name: "oauthClients" })
  .use(authPlugin)
  .get(
    "/api/v2/organizations/:org_name/oauth-clients",
    async ({ params, request, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationVcsReadPermission(org.id, user?.id, tokenOrgId, tokenTeamId ?? null))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const clientList = await db.query.oauthClients.findMany({ where: eq(oauthClients.orgId, org.id) });
      return {
        data: await Promise.all(
          clientList.map(
            async (oc: OcItem): Promise<Record<string, unknown>> => oauthClientResource(oc, request, org.name),
          ),
        ),
      };
    },
  )
  .post(
    "/api/v2/organizations/:org_name/oauth-clients",
    async ({
      params,
      body,
      request,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-vcs-settings"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { data, attributes } = oauthClientPatchDocument(body);
      const tokenError = normalizeOAuthTokenAttributes(attributes);
      if (tokenError !== undefined) return unprocessable(set, tokenError);
      const validated = validateOAuthClientCreate(attributes, set);
      if ("error" in validated) return validated.error;
      const { name, serviceProvider } = validated;
      const id = newResourceId("oc");
      const scopeUpdates: Partial<typeof oauthClients.$inferInsert> = {};
      const scope = await resolveOAuthClientScope(data, org.id, scopeUpdates, set);
      if ("error" in scope) return scope.error;
      const { projectIds } = scope;
      const agentPoolId = scopeUpdates.agentPoolId ?? null;
      const { apiUrl, httpUrl, key, secret, rsaPublicKey, organizationScoped } =
        resolveOAuthClientSecretFields(attributes);
      await db.transaction(async (tx: unknown): Promise<void> => {
        const t = tx as typeof db;
        await t.insert(oauthClients).values({
          id,
          orgId: org.id,
          agentPoolId,
          name,
          serviceProvider,
          adoOrgName: typeof attributes["ado-org-name"] === "string" ? attributes["ado-org-name"] : null,
          organizationScoped,
          apiUrl,
          httpUrl,
          key,
          secret: secret === null ? null : await encryptSecret(secret),
          rsaPublicKey,
          createdAt: Date.now(),
        });
        if (typeof attributes["oauth-token"] === "string") await saveAzureDevOpsPat(t, id, attributes["oauth-token"]);
        if (projectIds !== undefined && projectIds.length > 0) {
          await t.insert(oauthClientProjects).values(
            projectIds.map((projectId: string): typeof oauthClientProjects.$inferInsert => ({
              id: newResourceId("ocp"),
              oauthClientId: id,
              projectId,
            })),
          );
        }
      });
      const created = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, id) });
      if (created === undefined) throw new Error("OAuth client was not created");
      (set as { status: number }).status = 201;
      return { data: await oauthClientResource(created, request) };
    },
  )
  .get(
    "/api/v2/oauth-clients/:oc_id",
    async ({ params, request, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const ocId = params["oc_id"] ?? "";
      const oc = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, ocId) });
      if (
        oc === undefined ||
        !(await checkOrganizationVcsReadPermission(oc.orgId, user?.id, tokenOrgId, tokenTeamId ?? null))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: await oauthClientResource(oc, request) };
    },
  )
  .patch(
    "/api/v2/oauth-clients/:oc_id",
    async ({
      params,
      body,
      request,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<unknown> => {
      const ocId = params["oc_id"] ?? "";
      const oc = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, ocId) });
      if (
        oc === undefined ||
        !(await checkOrganizationPermission(oc.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-vcs-settings"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { data, attributes } = oauthClientPatchDocument(body);
      const tokenError = normalizeOAuthTokenAttributes(attributes);
      if (tokenError !== undefined) return unprocessable(set, tokenError);
      const updates: Partial<typeof oauthClients.$inferInsert> = {};
      const fieldError = applyOAuthClientFieldUpdates(attributes, updates, set);
      if (fieldError !== null) return fieldError;
      const scope = await resolveOAuthClientScope(data, oc.orgId, updates, set);
      if ("error" in scope) return scope.error;
      const credentials = await applyOAuthClientCredentialUpdates(attributes, oc, updates, set);
      if ("error" in credentials) return credentials.error;
      const { projectIds } = scope;
      const { credentialsInvalidated } = credentials;
      const adoError = azureDevOpsUpdateError(oc, updates, attributes["oauth-token"]);
      if (adoError !== undefined) return unprocessable(set, adoError);
      if (hasOAuthClientUpdates(credentialsInvalidated, updates, attributes["oauth-token"])) {
        const saved = await db.transaction(async (tx): Promise<boolean> => {
          // Validation used the earlier connection scope. Lock and recheck before
          // a concurrent organization/provider change can redirect its credential.
          if (!(await unchangedOAuthClientCredentialScope(tx, oc))) return false;
          if (credentialsInvalidated) await tx.delete(oauthTokens).where(eq(oauthTokens.oauthClientId, ocId));
          if (Object.keys(updates).length > 0)
            await tx.update(oauthClients).set(updates).where(eq(oauthClients.id, ocId));
          if (
            (updates.serviceProvider ?? oc.serviceProvider) === "ado_services" &&
            typeof attributes["oauth-token"] === "string"
          )
            await saveAzureDevOpsPat(tx, ocId, attributes["oauth-token"]);
          return true;
        });
        if (!saved) {
          (set as { status: number }).status = 409;
          return { errors: [{ status: "409", title: "VCS connection changed; reload before updating credentials" }] };
        }
      }
      if (projectIds !== undefined) await replaceProjectScope(ocId, projectIds);
      const updated = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, ocId) });
      if (updated === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: await oauthClientResource(updated, request) };
    },
  )
  .post(
    "/api/v2/oauth-clients/:oc_id/relationships/projects",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const ocId = params["oc_id"] ?? "";
      const oc = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, ocId) });
      if (
        oc === undefined ||
        !(await checkOrganizationPermission(oc.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-vcs-settings"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const projectIds = parseProjectIdentifiers(payload["data"]);
      if (projectIds === null) return unprocessable(set, "Projects must be valid project resource identifiers");
      if (!(await validProjectScope(projectIds, oc.orgId)))
        return unprocessable(set, "One or more projects do not belong to the organization");
      if (projectIds.length > 0) {
        await db
          .insert(oauthClientProjects)
          .values(
            projectIds.map((projectId: string): typeof oauthClientProjects.$inferInsert => ({
              id: newResourceId("ocp"),
              oauthClientId: ocId,
              projectId,
            })),
          )
          .onConflictDoNothing();
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .delete(
    "/api/v2/oauth-clients/:oc_id/relationships/projects",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const ocId = params["oc_id"] ?? "";
      const oc = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, ocId) });
      if (
        oc === undefined ||
        !(await checkOrganizationPermission(oc.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-vcs-settings"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const projectIds = parseProjectIdentifiers(payload["data"]);
      if (projectIds === null) return unprocessable(set, "Projects must be valid project resource identifiers");
      if (!(await validProjectScope(projectIds, oc.orgId)))
        return unprocessable(set, "One or more projects do not belong to the organization");
      if (projectIds.length > 0) {
        await db
          .delete(oauthClientProjects)
          .where(and(eq(oauthClientProjects.oauthClientId, ocId), inArray(oauthClientProjects.projectId, projectIds)));
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .delete(
    "/api/v2/oauth-clients/:oc_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string; detail?: string }[] }> => {
      const ocId = params["oc_id"] ?? "";
      const oc = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, ocId) });
      if (
        oc === undefined ||
        !(await checkOrganizationPermission(oc.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-vcs-settings"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      // Serialize against workspace API writes, which take matching shared row
      // locks while validating their JSON-backed VCS references.
      const conflict = await db.transaction(async (tx): Promise<VcsIntegrationUsage | null> => {
        if (isPostgres) {
          // The sqlite transaction type has no execute(); the pg
          // runtime instance does (the db interface is sqlite-typed by design).
          await (tx as unknown as { execute: (query: unknown) => Promise<unknown> }).execute(
            sql`SELECT id FROM oauth_clients WHERE id = ${ocId} FOR UPDATE`,
          );
        }
        const usage = await findVcsIntegrationUsage(oc.orgId, { kind: "oauth-client", id: oc.id }, tx);
        if (usage.workspaces.length > 0 || usage.policySets.length > 0) return usage;
        try {
          await tx.transaction(async (savepoint): Promise<void> => {
            await savepoint.delete(oauthClients).where(eq(oauthClients.id, ocId));
          });
        } catch (error: unknown) {
          if (!isVcsIntegrationReferenceConflict(error)) throw error;
          return findVcsIntegrationUsage(oc.orgId, { kind: "oauth-client", id: oc.id }, tx);
        }
        return null;
      });
      if (conflict !== null) {
        (set as { status: number }).status = 409;
        return { errors: [{ status: "409", title: "Conflict", detail: vcsIntegrationUsageDetail(conflict) }] };
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .get(
    "/api/v2/oauth-clients/:oc_id/connect",
    async ({
      params,
      query,
      request,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<unknown> => {
      const resolved = await resolveConnectClient(params, user, tokenOrgId, tokenTeamId, set);
      if ("error" in resolved) return resolved.error;
      const { oc } = resolved;
      const scoped = await resolveHandshakeProject(oc, query, set);
      if ("error" in scoped) return scoped.error;
      const ctx: OAuthConnectContext = {
        projectId: scoped.projectId,
        tokenOrgId: tokenOrgId ?? null,
        tokenTeamId: tokenTeamId ?? null,
        userId: user?.id ?? null,
      };
      const oauth2 = oauth2Endpoints(oc);
      const oauth1 = oauth1Endpoints(oc);
      if (oauth2 === null && oauth1 === null)
        return unprocessable(set, "This VCS provider does not support an OAuth handshake");
      const credentialsError = oauthClientCredentialsError(oc, set);
      if (credentialsError !== null) return credentialsError;

      await pruneOAuthStates();
      const state = crypto.randomUUID();
      const redirectUri = apiURL(request, `/api/v2/oauth-clients/${oc.id}/callback`);
      if (oauth1 !== null) {
        return connectOAuth1Flow(oc, oauth1, redirectUri, state, ctx, request, set);
      }
      if (oauth2 === null)
        return unprocessable(set, "This VCS provider does not support the OAuth2 authorization-code flow");

      return connectOAuth2Flow(oc.id, oc.key ?? "", oauth2, redirectUri, state, ctx, request);
    },
  )
  .get("/api/v2/oauth-clients/:oc_id/callback", async ({ params, query, request, set }: ParamCtx): Promise<unknown> => {
    const resolved = await resolveCallbackHandshake(params, query, set);
    if ("error" in resolved) return resolved.error;
    const { state, oc } = resolved;
    if (state.flow === "oauth1") {
      return completeOAuth1Callback(oc, state, query, request, set);
    }

    return completeOAuth2Callback(oc, state, query, request, set);
  })
  .get(
    "/api/v2/oauth-clients/:oc_id/oauth-tokens",
    async ({ params, request, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const ocId = params["oc_id"] ?? "";
      const oc = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, ocId) });
      if (
        oc === undefined ||
        !(await checkOrganizationVcsReadPermission(oc.orgId, user?.id, tokenOrgId, tokenTeamId ?? null))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const url = new URL(request.url);
      if (!url.searchParams.has("page[number]") && !url.searchParams.has("page[size]")) {
        const tokenList = await db.query.oauthTokens.findMany({
          where: eq(oauthTokens.oauthClientId, ocId),
          orderBy: [asc(oauthTokens.createdAt)],
        });
        return { data: tokenList.map(oauthTokenResource) };
      }
      const { number, size } = pageRequest(request);
      const where = eq(oauthTokens.oauthClientId, ocId);
      const [tokenList, countRows] = await Promise.all([
        db.query.oauthTokens.findMany({
          where,
          orderBy: [asc(oauthTokens.createdAt)],
          limit: size,
          offset: (number - 1) * size,
        }),
        db.select({ total: count() }).from(oauthTokens).where(where),
      ]);
      return {
        data: tokenList.map(oauthTokenResource),
        ...pagination(request, number, size, countRows[0]?.total ?? 0),
      };
    },
  )
  .get(
    "/api/v2/oauth-tokens/:ot_id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const otId = params["ot_id"] ?? "";
      const ot = await db.query.oauthTokens.findFirst({ where: eq(oauthTokens.id, otId) });
      if (ot === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const oc = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, ot.oauthClientId) });
      if (
        oc === undefined ||
        !(await checkOrganizationPermission(oc.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-vcs-settings"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: oauthTokenResource(ot) };
    },
  )
  .patch(
    "/api/v2/oauth-tokens/:ot_id",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const otId = params["ot_id"] ?? "";
      const ot = await db.query.oauthTokens.findFirst({ where: eq(oauthTokens.id, otId) });
      if (ot === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const oc = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, ot.oauthClientId) });
      if (
        oc === undefined ||
        !(await checkOrganizationPermission(oc.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-vcs-settings"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { attributes } = oauthClientPatchDocument(body);
      const parsed = parseOAuthTokenSshKey(attributes, set);
      if ("error" in parsed) return parsed.error;
      const updated = await applyOAuthTokenSshKey(ot, parsed.sshKey, otId);
      if (updated === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: oauthTokenResource(updated) };
    },
  )
  .delete(
    "/api/v2/oauth-tokens/:ot_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string; detail?: string }[] }> => {
      const otId = params["ot_id"] ?? "";
      const ot = await db.query.oauthTokens.findFirst({ where: eq(oauthTokens.id, otId) });
      if (ot === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const oc = await db.query.oauthClients.findFirst({ where: eq(oauthClients.id, ot.oauthClientId) });
      if (
        oc === undefined ||
        !(await checkOrganizationPermission(oc.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-vcs-settings"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      // Same serialization as the oauth-client delete.
      const conflict = await db.transaction(async (tx): Promise<VcsIntegrationUsage | null> => {
        if (isPostgres) {
          await (tx as unknown as { execute: (query: unknown) => Promise<unknown> }).execute(
            sql`SELECT id FROM oauth_tokens WHERE id = ${otId} FOR UPDATE`,
          );
        }
        const usage = await findVcsIntegrationUsage(oc.orgId, { kind: "oauth-token", id: ot.id }, tx);
        if (usage.workspaces.length > 0 || usage.policySets.length > 0) return usage;
        try {
          await tx.transaction(async (savepoint): Promise<void> => {
            await savepoint.delete(oauthTokens).where(eq(oauthTokens.id, otId));
          });
        } catch (error: unknown) {
          if (!isVcsIntegrationReferenceConflict(error)) throw error;
          return findVcsIntegrationUsage(oc.orgId, { kind: "oauth-token", id: ot.id }, tx);
        }
        return null;
      });
      if (conflict !== null) {
        (set as { status: number }).status = 409;
        return { errors: [{ status: "409", title: "Conflict", detail: vcsIntegrationUsageDetail(conflict) }] };
      }
      (set as { status: number }).status = 204;
      return {};
    },
  );
