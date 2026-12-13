import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  MCP_CLIENT_CAPABILITIES_META_KEY,
  MCP_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION_META_KEY,
} from "../src/lib/mcp/protocol";

const pkg = JSON.parse(await Bun.file(join(import.meta.dir, "../../package.json")).text()) as { version?: string };

const version = pkg.version ?? "0.0.0";

// Importing the application can run migrations. Never use deployment storage,
// including when Bun has already loaded DATABASE_URL from a .env file.
const scratch = mkdtempSync(join(tmpdir(), "terrence-openapi-"));
process.on("exit", (): void => {
  rmSync(scratch, { recursive: true, force: true });
});
process.env.DATABASE_URL = `file:${join(scratch, "terrence.db")}`;
process.env.STORAGE_DIR = scratch;
process.env.TERRENCE_BINARY_CACHE_DIR = join(scratch, "binaries");
process.env.TERRENCE_DISABLE_WORKER = "1";
const checkOnly = process.argv.includes("--check");
if (checkOnly) {
  // The tracked contract has relative servers. Do this before loading the
  // listeners, which would otherwise validate the deployment's TLS files.
  delete process.env.PUBLIC_URL;
  delete process.env.PORT;
  delete process.env.SYSTEM_API_HOST;
  delete process.env.SYSTEM_API_PORT;
  delete process.env.SYSTEM_API_TLS_CERT;
  delete process.env.SYSTEM_API_TLS_KEY;
}

const { app, systemApiApp, isJsonApiResponsePath } = await import("../src/app");
const { systemAuthError } = await import("../src/lib/system-api");

// Collect every registered route from both listeners. The public application
// owns the shared contract for overlapping paths; system-only routes are
// included without mounting them on the public listener.
type Route = Readonly<{
  method: string;
  path: string;
  handler?: unknown;
  hooks?: unknown;
  listener: "application" | "system";
}>;
const routes = [
  ...(app as unknown as { routes: Omit<Route, "listener">[] }).routes.map((route) => ({
    ...route,
    listener: "application" as const,
  })),
  ...(systemApiApp as unknown as { routes: Omit<Route, "listener">[] }).routes.map((route) => ({
    ...route,
    listener: "system" as const,
  })),
];

const statusDescriptions: Readonly<Record<number, string>> = {
  200: "Success",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  206: "Partial Content",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  304: "Not Modified",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  406: "Not Acceptable",
  408: "Request Timeout",
  409: "Conflict",
  410: "Gone",
  411: "Length Required",
  412: "Precondition Failed",
  413: "Payload Too Large",
  415: "Unsupported Media Type",
  416: "Range Not Satisfiable",
  422: "Unprocessable Entity",
  423: "Locked",
  424: "Failed Dependency",
  426: "Upgrade Required",
  428: "Precondition Required",
  429: "Too Many Requests",
  431: "Request Header Fields Too Large",
  451: "Unavailable For Legal Reasons",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

const statusCodePattern = /\b([1-5]\d{2})\b/g;

function addStatusCodes(target: Set<number>, source: string): void {
  for (const match of source.matchAll(statusCodePattern)) {
    const status = Number(match[1]);
    if (statusDescriptions[status] !== undefined) target.add(status);
  }
}

function collectFunctionSources(value: unknown, seen = new Set<unknown>()): string[] {
  if (value === null || value === undefined || seen.has(value)) return [];
  if (typeof value === "function") return [Function.prototype.toString.call(value)];
  if (typeof value !== "object") return [];
  seen.add(value);
  if (Array.isArray(value)) return value.flatMap((item) => collectFunctionSources(item, seen));
  return Object.values(value).flatMap((item) => collectFunctionSources(item, seen));
}

/**
 * Infer codes from the executable route and hook functions rather than
 * assigning the same fabricated 200/401/404 response set to every operation.
 * Elysia composes handlers into functions, so this intentionally recognizes
 * the status mutations and response/helper calls that survive composition.
 */
function responseStatusCodes(source: string): Set<number> {
  const statuses = new Set<number>();
  const add = (fragment: string): void => {
    addStatusCodes(statuses, fragment);
  };

  // `===` must not be mistaken for an assignment. The negative lookahead is
  // important because composed hooks contain comparisons such as
  // `set.status === "number"`.
  for (const match of source.matchAll(/\b(?:set|mutableSet|context\.set)\.status\s*=(?!=)\s*([^;\n}]*)/g)) {
    add(match[1]);
  }
  // Capture literal response/status object fields, including conditional
  // expressions such as `status: hasErrors ? 503 : 200`, without treating
  // unrelated numeric values elsewhere in the object as HTTP codes.
  for (const match of source.matchAll(/(?:\bstatus\b|["']status["'])\s*:\s*([^,\n}]*)/g)) {
    add(match[1]);
  }
  // A few handlers return shared helpers whose implementation is outside the
  // composed function. Capture explicit numeric helper arguments and infer
  // the fixed-code helpers from their names.
  for (const match of source.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*(?:Error|Response|error))\(([^)]*)\)/g)) {
    add(match[2]);
  }
  for (const match of source.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\(\s*set\b[^)]*/g)) {
    const helper = match[1];
    if (/(?:notFound|NotFound|hidden|denied|providerIconNotFound)/.test(helper)) statuses.add(404);
    if (/(?:unauthorized|Unauthorized|webhookUnauthorized|refreshUnauthorized)/.test(helper)) statuses.add(401);
    if (/(?:unprocessable|Unprocessable|invalid[^\s(]*Input|loggingSettingError)/.test(helper)) statuses.add(422);
    if (/(?:conflict|Conflict|fencing)/.test(helper)) statuses.add(409);
  }
  // App-level validation/parse handling is not inlined into each route
  // handler, but it is part of the executable contract for API routes.
  for (const match of source.matchAll(/\b(?:clientStatus|statusCode|httpStatus)\s*=(?!=)\s*([^;\n}]*)/g)) {
    add(match[1]);
  }
  return statuses;
}

// The compiled handlers delegate these branches. Inspecting a wrapper alone
// loses the status, or sees a DELETE branch shared by POST and PATCH. Key the
// contract by verb and path, then require every key to resolve to a live route.
const delegated = new Map<string, readonly number[]>([
  ["get /api/agent/jobs", [200, 204, 503]],
  ["get /users/saml/slo", [200, 302]],
  ["get /users/oidc/auth", [200, 302]],
  ["get /api/v2/runs/{run_id}/explain", [502]],
  ["post /api/v2/runs/{run_id}/explain", [202, 503]],
  ["post /api/v2/runs/{run_id}/actions/discard", [202]],
  ["post /api/v2/runs/{run_id}/actions/cancel", [202]],
  ["post /api/v2/runs/{run_id}/actions/force-cancel", [202]],
  ["post /api/v2/users/login", [503]],
  ["post /api/v2/admin/smtp-settings/test", [502]],
  ["post /api/v2/admin/twilio-settings/verify", [503]],
  ["get /api/v2/admin/support-bundles/{id}", [410]],
  ["post /api/v2/admin/users/actions/unimpersonate", [204]],
  ["get /api/v2/oauth-clients/{oc_id}/callback", [502]],
  ["get /api/v2/oauth-clients/{oc_id}/connect", [502]],
  ["patch /api/v2/organizations/{org_name}/workspaces/{workspace_name}", [412]],
  ["patch /api/v2/workspaces/{workspace_id}", [412]],
  ["patch /api/v2/provider-sets/{provider_set_id}", [200]],
]);
for (const path of [
  "registry-modules",
  "organizations/{org_name}/registry-modules/vcs",
  "organizations/{org_name}/explorer/bulk-actions",
  "organizations/{org_name}/fleet-operations",
  "organizations/{org_name}/policies",
  "organizations/{org_name}/provider-sets",
  "organizations/{org_name}/varsets",
  "policy-sets/{policy_set_id}/policies",
  "projects/{project_id}/notification-configurations",
  "projects/{project_id}/tag-bindings",
  "teams/{team_id}/notification-configurations",
  "workspaces/{workspace_id}/notification-configurations",
  "workspaces/{workspace_id}/configuration-versions",
  "workspaces/{workspace_id}/state-versions",
  "cidr-ranges",
])
  delegated.set(`post /api/v2/${path}`, [201]);
for (const verb of ["post", "delete"]) {
  for (const target of ["projects", "stacks", "workspaces"]) {
    delegated.set(`${verb} /api/v2/varsets/{varset_id}/relationships/${target}`, [204]);
  }
  for (const target of ["policies", "stacks", "stack-exclusions"]) {
    delegated.set(`${verb} /api/v2/policy-sets/{policy_set_id}/relationships/${target}`, [204]);
  }
}
for (const prefix of ["", "organizations/{org_name}/"]) {
  for (const action of ["credential-doctor", "diagnostics"]) {
    delegated.set(`post /api/v2/${prefix}oidc-configurations/{oidc_id}/${action}`, [503]);
  }
}

// These handlers run outside the route body. Their public contract survives
// extraction into helpers, which Function.toString cannot follow.
const sharedErrors = [400, 401, 404, 409, 413, 422, 500];
const systemAuthStatusCodes = responseStatusCodes(String(systemAuthError));

type Server = Readonly<{ url: string; description: string }>;
const configuredPublicUrl = process.env.PUBLIC_URL?.trim();
const applicationServer: Server = {
  // Paths below contain their complete registered prefixes (/api/v2, /api),
  // so the server must not repeat one of those prefixes.
  url: configuredPublicUrl === undefined || configuredPublicUrl === "" ? "/" : configuredPublicUrl,
  description: "Terrence application API",
};
const loopbackOrWildcardHosts = new Set(["127.0.0.1", "::1", "localhost", "0.0.0.0", "::"]);
const configuredSystemHost = process.env.SYSTEM_API_HOST?.trim();
const configuredSystemTlsCert = process.env.SYSTEM_API_TLS_CERT?.trim();
const configuredSystemPort = process.env.SYSTEM_API_PORT?.trim();
const systemServerUrl =
  configuredSystemHost === undefined || configuredSystemHost === "" || loopbackOrWildcardHosts.has(configuredSystemHost)
    ? "/"
    : `${configuredSystemTlsCert === undefined || configuredSystemTlsCert === "" ? "http" : "https"}://${configuredSystemHost.includes(":") && !configuredSystemHost.startsWith("[") ? `[${configuredSystemHost}]` : configuredSystemHost}:${configuredSystemPort === undefined || configuredSystemPort === "" ? "8443" : configuredSystemPort}`;
const systemServer: Server = {
  // The default system listener is loopback-only and is not a client-reachable
  // URL. Use a same-origin relative server for reverse-proxied deployments;
  // explicit non-loopback configuration advertises the actual listener.
  url: systemServerUrl,
  description: "Terrence System API",
};

function tagForPath(path: string): string[] {
  if (path.startsWith("/api/v2/")) {
    const seg = path.slice("/api/v2/".length).split("/")[0] ?? "misc";
    return [seg];
  }
  if (path.startsWith("/api/v1/")) return ["system"];
  if (path.startsWith("/api/")) return ["api"];
  if (path === "/openapi.json") return [];
  return [];
}

// Build a minimal valid OAS 3.1 document. Response keys come from the
// executable route/handler and app-level hook code; per-route schemas can be
// added incrementally while the generated contract remains tied to routing.
const paths: Record<string, Record<string, unknown>> = {};
const usedOperationIds = new Set<string>();

function uniqueOperationId(base: string): string {
  if (!usedOperationIds.has(base)) {
    usedOperationIds.add(base);
    return base;
  }
  let suffix = 2;
  while (usedOperationIds.has(`${base}-${String(suffix)}`)) suffix += 1;
  const id = `${base}-${String(suffix)}`;
  usedOperationIds.add(id);
  return id;
}

function jsonApiBody(data: Readonly<Record<string, unknown>>, required = true): Record<string, unknown> {
  return {
    required,
    content: {
      "application/vnd.api+json": {
        schema: { type: "object", ...(required ? { required: ["data"] } : {}), properties: { data } },
      },
    },
  };
}

function describeMcp(operation: Record<string, unknown>, responses: Record<string, unknown>, method: string): void {
  const content = { "application/json": { schema: { type: "object" } } };
  if (method === "get") {
    operation.description = "Terrence accepts MCP over POST. Standalone SSE is unavailable.";
    delete responses["200"];
    responses["405"] = {
      description: "Use POST",
      headers: { Allow: { schema: { type: "string", const: "POST" } } },
      content,
    };
    return;
  }
  operation.description =
    "Send a JSON-RPC 2.0 request. Accept must allow application/json and text/event-stream. Match each MCP header to its request field.";
  const methods = ["server/discover", "tools/list", "tools/call"];
  operation.parameters = [
    {
      in: "header",
      name: "MCP-Protocol-Version",
      required: true,
      schema: { type: "string", const: MCP_PROTOCOL_VERSION },
    },
    { in: "header", name: "Mcp-Method", required: true, schema: { type: "string", enum: methods } },
    {
      in: "header",
      name: "Mcp-Name",
      description: "Required for tools/call. Matches params.name.",
      schema: { type: "string" },
    },
  ];
  operation.requestBody = {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["jsonrpc", "id", "method", "params"],
          properties: {
            jsonrpc: { type: "string", const: "2.0" },
            id: { type: ["string", "number"] },
            method: { type: "string", enum: methods },
            params: {
              type: "object",
              required: ["_meta"],
              properties: {
                _meta: {
                  type: "object",
                  required: [MCP_PROTOCOL_VERSION_META_KEY, MCP_CLIENT_CAPABILITIES_META_KEY],
                  properties: {
                    [MCP_PROTOCOL_VERSION_META_KEY]: { type: "string", const: MCP_PROTOCOL_VERSION },
                    [MCP_CLIENT_CAPABILITIES_META_KEY]: { type: "object" },
                  },
                },
                name: { type: "string" },
                arguments: { type: "object" },
              },
            },
          },
        },
      },
    },
  };
  // Errors from the shared request pipeline retain their normal envelope.
  for (const code of [200, 400, 401, 403, 404, 406, 415]) {
    responses[code] = { description: code === 200 ? "JSON-RPC result or error" : statusDescriptions[code], content };
  }
}

for (const route of routes) {
  const { method, path } = route;
  // Exclude frontend shell / static fallbacks and the internal static wildcard.
  if (
    path === "/" ||
    path === "/login" ||
    path === "/register" ||
    path === "/app" ||
    path === "/app/*" ||
    path === "*" ||
    path === "/*"
  ) {
    continue;
  }
  // Keep only the verbs that are actually declared; drop auto-registered ones.
  const m = method.toLowerCase();
  if (!["get", "post", "put", "patch", "delete"].includes(m)) continue;
  // Skip internal plugin routes (openapi's own /openapi/json if present).
  if (path.startsWith("/openapi")) continue;

  // Convert Elysia :param syntax to OAS {param} and declare path parameters.
  const paramNames: string[] = [];
  const openApiPath = path.replaceAll(/:([A-Za-z0-9_]+)/g, (_m: string, name: string): string => {
    paramNames.push(name);
    return `{${name}}`;
  });
  const slug = openApiPath.replaceAll(/[^a-zA-Z0-9]+/g, "-").replaceAll(/^-|-$/g, "");
  const operationId = uniqueOperationId(slug === "" ? `${m}-root` : `${m}-${slug}`);
  const tags = tagForPath(openApiPath);
  const handlerSource = typeof route.handler === "function" ? Function.prototype.toString.call(route.handler) : "";
  const hookSource = collectFunctionSources(route.hooks).join("\n");
  const responseStatuses = responseStatusCodes(handlerSource);
  const key = `${m} ${openApiPath}`;
  const contract = delegated.get(key);
  if (contract) {
    if (contract.some((code) => code >= 200 && code < 300)) {
      for (const status of responseStatuses) {
        if (status >= 200 && status < 300) responseStatuses.delete(status);
      }
    }
    for (const status of contract) responseStatuses.add(status);
    delegated.delete(key);
  }
  for (const status of responseStatusCodes(hookSource)) {
    // A composed hook can contain the default 200 fallback used while
    // serializing a response. It is not a route declaration, unlike all
    // non-200 codes found in the hook.
    if (status === 304 && m !== "get") continue;
    if (status !== 200) responseStatuses.add(status);
  }
  if (route.listener === "system") {
    for (const status of systemAuthStatusCodes) responseStatuses.add(status);
  }
  for (const status of sharedErrors) responseStatuses.add(status);
  if (route.listener === "application") {
    if (isJsonApiResponsePath(path)) responseStatuses.add(406);
    if (m === "get" && (path === "/api" || path.startsWith("/api/"))) responseStatuses.add(304);
  }
  const isPlanArtifact =
    m === "get" &&
    /^\/api\/v2\/(plans\/\{[^}]+\}|runs\/\{[^}]+\}\/plan)\/(json-output|json-output-redacted|sanitized-plan)$/.test(
      openApiPath,
    );
  const isSupportBundleDownload =
    m === "get" &&
    [
      "/api/v1/support/bundle-requests/{id}/download",
      "/api/v1/support-bundle-requests/{id}/download",
      "/api/v2/admin/support-bundles/{id}/download",
    ].includes(openApiPath);
  const hasSuccessStatus = [...responseStatuses].some((status) => status >= 200 && status < 300);
  if (isPlanArtifact || !hasSuccessStatus) {
    responseStatuses.add(200);
  }
  // The shared artifact responder is called from the handler and therefore
  // does not appear in its composed source. Keep its executable 204 branch in
  // the generated contract alongside the inferred 200/404 codes.
  if (isPlanArtifact) responseStatuses.add(204);
  const responseCodes = [...responseStatuses].sort((left, right) => left - right);

  paths[openApiPath] ??= {};
  // If two handlers share the same path+method (overlapping plugins), keep the first.
  if (paths[openApiPath][m] !== undefined) continue;

  const responses: Record<string, unknown> = Object.fromEntries(
    responseCodes.map((status) => [
      String(status),
      {
        description: statusDescriptions[status] ?? `HTTP ${String(status)}`,
        ...(status >= 200 && status < 300 && status !== 204
          ? { content: { "application/vnd.api+json": { schema: { type: "object" } } } }
          : {}),
      },
    ]),
  );
  const operation: Record<string, unknown> = {
    operationId,
    ...(tags.length > 0 ? { tags } : {}),
    ...(route.listener === "system" ? { servers: [systemServer] } : {}),
    ...(paramNames.length > 0
      ? {
          parameters: paramNames.map((name) => ({
            name,
            in: "path",
            required: true,
            schema: { type: "string" },
          })),
        }
      : {}),
    summary: `${m.toUpperCase()} ${openApiPath}`,
    responses,
  };
  if (/^\/api\/agent\/jobs\/\{job_id\}\/native-(policy|result)$/.test(openApiPath)) {
    operation.description =
      "Private native-policy transport for the owning authenticated agent with operation.native-policy.v2 and a current job lease. Signed artifact URLs alone do not authorize access. Requires the agent session token, tfc-agent-id header and fencing_token query parameter (or tfc-agent-fencing-token header).";
    operation.security = [{ agentSessionToken: [] }];
    operation.parameters = [
      ...(operation.parameters as Record<string, unknown>[]),
      { name: "tfc-agent-id", in: "header", required: true, schema: { type: "string" } },
      { name: "fencing_token", in: "query", schema: { type: "integer", minimum: 1 } },
      { name: "tfc-agent-fencing-token", in: "header", schema: { type: "integer", minimum: 1 } },
    ];
    responses["200"] = {
      description: m === "get" ? "Private native execution manifest; Cache-Control: no-store" : "Evidence accepted",
      content: { "application/json": { schema: { type: "object" } } },
    };
    responses["409"] = { description: "The job lease is no longer current" };
    if (m === "put")
      operation.requestBody = {
        required: true,
        description: "Signed receipt and captured evidence; maximum aggregate size 64 MiB",
        content: { "application/json": { schema: { type: "object" } } },
      };
  }
  if (m === "get" && openApiPath === "/api/agent/jobs/{job_id}/status") {
    operation.description =
      "Poll the owning agent's current job lease. Requires the agent session token, tfc-agent-id, and the exact fencing_token query parameter or tfc-agent-fencing-token header. A stale or malformed fence returns 409. Native-capable agents and native jobs also reject a missing fence; legacy non-native agents may omit it for read-only status compatibility. Only claimed is active; terminal states or loss of authority require the agent to stop execution and retain recovery state.";
    operation.security = [{ agentSessionToken: [] }];
    operation.parameters = [
      ...(operation.parameters as Record<string, unknown>[]),
      { name: "tfc-agent-id", in: "header", required: true, schema: { type: "string" } },
      { name: "fencing_token", in: "query", schema: { type: "integer", minimum: 0 } },
      { name: "tfc-agent-fencing-token", in: "header", schema: { type: "integer", minimum: 0 } },
    ];
    responses["409"] = { description: "The fencing token is missing or the job lease is no longer current" };
  }
  if (m === "get" && openApiPath === "/api/v2/admin/github-app/manifest/redirect") {
    operation.parameters = [{ name: "state", in: "query", required: true, schema: { type: "string" } }];
    const redirectResponse = responses["200"] as Record<string, unknown> | undefined;
    if (redirectResponse !== undefined) {
      redirectResponse.content = {
        "text/html": { schema: { type: "string" } },
      };
    }
  }
  if (m === "get" && openApiPath === "/api/v2/provider-icons/{hostname}/{namespace}/{name}") {
    const providerIconResponse = responses["200"] as Record<string, unknown> | undefined;
    if (providerIconResponse !== undefined) {
      providerIconResponse.description = "Provider icon image";
      providerIconResponse.content = Object.fromEntries(
        ["image/gif", "image/jpeg", "image/png", "image/svg+xml", "image/webp"].map((mediaType) => [
          mediaType,
          { schema: { type: "string", format: "binary" } },
        ]),
      );
    }
  }
  if (isSupportBundleDownload) {
    const bundleResponse = responses["200"] as Record<string, unknown> | undefined;
    if (bundleResponse !== undefined) {
      bundleResponse.description = "Support bundle gzip archive";
      bundleResponse.content = {
        "application/gzip": { schema: { type: "string", format: "binary" } },
      };
    }
  }
  // Plan artifacts are ordinary JSON documents (terraform show sends
  // Accept: application/json), not JSON:API resources: they answer 200 with
  // application/json and 204 while the plan is still running.
  if (isPlanArtifact) {
    const planResponse = responses["200"] as Record<string, unknown> | undefined;
    if (planResponse !== undefined) {
      planResponse.content = {
        "application/json": { schema: { type: "object" } },
      };
    }
    const pendingResponse = responses["204"] as Record<string, unknown> | undefined;
    if (pendingResponse !== undefined) pendingResponse.description = "Plan accepted but not completed yet";
  }
  if (openApiPath === "/api/v2/admin/policy-enforcement") {
    responses["500"] = { description: "Persistence or audit failure; no change committed" };
    responses["503"] = { description: "Policy enforcement settings are unavailable or invalid" };
    operation.description =
      "Site-administrator-only OPA and Sentinel enforcement controls. Both engines enforce by default. Changes require a reason and current revision, commit atomically with an immutable audit event, and take effect at the next policy gate without restart. Disabling is an intentional site-wide bypass, not an advisory policy result.";
    responses["200"] = {
      description: "Current policy enforcement settings",
      content: {
        "application/vnd.api+json": {
          schema: {
            type: "object",
            required: ["data"],
            properties: {
              data: {
                type: "object",
                required: ["id", "type", "attributes"],
                properties: {
                  id: { const: "policy-enforcement" },
                  type: { const: "policy-enforcement" },
                  attributes: {
                    type: "object",
                    required: ["revision", "opa", "sentinel"],
                    properties: {
                      revision: { type: "integer", minimum: 0 },
                      opa: { type: "boolean" },
                      sentinel: { type: "boolean" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    if (m === "patch") {
      responses["409"] = { description: "Stale revision; reload and review before retrying" };
      responses["422"] = { description: "Missing reason, revision, or valid OPA/Sentinel boolean" };
      operation.requestBody = jsonApiBody({
        type: "object",
        required: ["attributes"],
        properties: {
          type: { const: "policy-enforcement" },
          attributes: {
            type: "object",
            additionalProperties: false,
            required: ["revision", "reason"],
            anyOf: [{ required: ["opa"] }, { required: ["sentinel"] }],
            properties: {
              revision: { type: "integer", minimum: 0 },
              reason: { type: "string", minLength: 1, maxLength: 2000, pattern: "\\S" },
              opa: { type: "boolean" },
              sentinel: { type: "boolean" },
            },
          },
        },
      });
    }
  }
  if (m === "post" && openApiPath === "/api/v2/users/login/complete") {
    operation.description =
      "Exchange a short-lived, single-use browser login handoff for an access token and HttpOnly refresh cookie. Invalid handoffs do not alter existing cookies.";
    operation.security = [];
    operation.requestBody = jsonApiBody({
      type: "object",
      required: ["attributes"],
      properties: {
        attributes: {
          type: "object",
          required: ["session-commit-token"],
          properties: { "session-commit-token": { type: "string", minLength: 1, maxLength: 512 } },
        },
      },
    });
  }
  if (m === "post" && openApiPath === "/api/v1/nodes/{id}/drain") {
    operation.requestBody = jsonApiBody(
      {
        type: "object",
        properties: {
          type: { type: "string", const: "node-drains" },
          attributes: { type: "object", properties: { reason: { type: "string" } } },
        },
      },
      false,
    );
  }
  if (openApiPath === "/mcp") describeMcp(operation, responses, m);
  if (m === "patch" && openApiPath === "/api/v2/admin/operations-center/settings") {
    operation.requestBody = jsonApiBody({
      type: "object",
      required: ["attributes"],
      properties: {
        attributes: {
          type: "object",
          additionalProperties: false,
          required: ["rehearsal-max-age-days"],
          properties: {
            "rehearsal-max-age-days": { type: "integer", minimum: 1, maximum: 3650 },
          },
        },
      },
    });
  }
  if (m === "patch" && openApiPath === "/api/v2/organization-memberships/{id}") {
    operation.requestBody = jsonApiBody({
      type: "object",
      required: ["attributes"],
      properties: {
        attributes: {
          type: "object",
          anyOf: [{ required: ["status"] }, { required: ["role"] }],
          properties: {
            status: { type: "string", enum: ["active", "invited"] },
            role: { type: "string", enum: ["owner", "member"] },
          },
        },
      },
    });
  }
  if (m === "post" && openApiPath === "/api/v2/admin/users/{user_id}/actions/reset_password") {
    operation.requestBody = jsonApiBody({
      type: "object",
      required: ["attributes"],
      properties: {
        attributes: {
          type: "object",
          required: ["password", "password-confirmation"],
          properties: {
            password: { type: "string", format: "password" },
            "password-confirmation": { type: "string", format: "password" },
          },
        },
      },
    });
  }
  if (m === "post" && openApiPath === "/api/webhooks/azure-devops/{clientId}") {
    operation.security = [{ azureDevOpsWebhookBasic: [] }];
    operation.description =
      "Azure DevOps Services service hook. Use the OAuth client ID as the Basic username and its separate webhook secret as the password, never the PAT. Configure subscriptions manually with full resource details.";
    operation.requestBody = {
      required: true,
      content: { "application/json": { schema: { type: "object" } } },
    };
  }
  paths[openApiPath][m] = operation;
}

if (delegated.size > 0) throw new Error(`Unknown delegated routes: ${[...delegated.keys()].join(", ")}`);

const document = {
  openapi: "3.1.0",
  info: {
    title: "Terrence API",
    description:
      "Machine-readable contract generated from the registered route table. Per-route request/response schemas are added incrementally.",
    version,
  },
  servers: [applicationServer],
  paths,
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      agentSessionToken: { type: "http", scheme: "bearer" },
      azureDevOpsWebhookBasic: { type: "http", scheme: "basic" },
    },
  },
  security: [{ bearerAuth: [] }],
};

const outPath = join(import.meta.dir, "../openapi.json");
// A plugin reorder should not move thousands of unrelated lines in reviews.
// Use only the old key order, never old definitions or old response codes.
function ordered<T>(generated: Record<string, T>, previous: object = {}): Record<string, T> {
  const keys = new Set([...Object.keys(previous), ...Object.keys(generated)]);
  return Object.fromEntries(
    [...keys].filter((key) => Object.hasOwn(generated, key)).map((key) => [key, generated[key]]),
  );
}
let previous: typeof document | undefined;
try {
  previous = JSON.parse(readFileSync(outPath, "utf8")) as typeof document;
} catch (error: unknown) {
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
}
if (checkOnly) {
  if (!isDeepStrictEqual(previous, document)) {
    throw new Error(
      "OpenAPI is stale. Run bun --no-env-file backend/scripts/generate-openapi.ts and review the changes.",
    );
  }
  console.log(`Verified ${Object.keys(paths).length} OpenAPI paths`);
} else {
  document.paths = ordered(paths, previous?.paths);
  for (const [path, methods] of Object.entries(paths)) {
    document.paths[path] = ordered(methods, previous?.paths[path]);
  }
  // Replace the complete file atomically, including when two builds overlap.
  const directory = mkdtempSync(outPath + ".");
  try {
    const output = join(directory, "openapi.json");
    writeFileSync(output, `${JSON.stringify(document, null, 2)}\n`, { flag: "wx" });
    renameSync(output, outPath);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  console.log(`Wrote ${Object.keys(paths).length} paths to ${outPath} (v${version})`);
}
process.exit(0);
