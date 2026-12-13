import { normalizeRunVariables } from "../lib/run-variables";
import { newResourceId } from "../lib/resource-id";
import { Elysia } from "elysia";
import { db } from "../db";
import {
  agentPoolAllowedProjects,
  agentPoolAllowedWorkspaces,
  agentPoolExcludedWorkspaces,
  agentPools,
  agents,
  agentJobs,
  agentPoolTokens,
  configurationVersions,
  projects,
  runs,
  workspaces,
  stackAgentJobs,
  stackRecords,
  stackStateLocks,
  stacks,
  type users,
} from "../db/schema";
import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import {
  checkOrganizationPermission,
  type DeepReadonly,
  auditLog,
  strictAuditEnabled,
  FINAL_RUN_STATUSES,
} from "../lib/utils";
import { organizationName } from "../lib/response";
import { generateAuthenticationToken, hashAuthenticationToken, tokenHashCandidates } from "../lib/token-service";
import { authPlugin } from "../auth";
import {
  appendAgentJobLog,
  authenticateAgent,
  claimAgentJob,
  completeAgentJob,
  findClaimedAgentJob,
  isAgentResultValid,
  MAX_AGENT_RESULT_BYTES,
  markAgentJobPayloadDelivered,
  failAgentJobDelivery,
  parseAgentFencingToken,
  type AgentJobCompletion,
  type ClaimedAgentJob,
} from "../lib/agent-jobs";
import {
  claimStackAgentJob,
  completeStackAgentJob,
  findClaimedStackAgentJob,
  heartbeatStackAgentJob,
  type ClaimedStackAgentJob,
} from "../lib/stack-agent-jobs";
import { isStackStoragePath } from "../lib/stack-worker";
import { refetchConfigurationVersion } from "../lib/webhooks";
import type { PlanJson } from "../lib/plan-json";
import { cachedOrgByName } from "../lib/cached-lookups";
import {
  CLIENT_ENCRYPTED_STATE_ERROR,
  decodeStatePayload,
  isClientEncryptedState,
  tokenExpiry,
} from "../lib/validation";
import { assertSafeTarArchive } from "../lib/archive";
import { resolveTokenExpiryUnderPolicy } from "../lib/token-ttl-policy";
import { AGENT_POOL_TOKEN_DEFAULT_TTL_MS, agentPoolTokenExpiresAt, isAgentPoolTokenActive } from "../lib/agent-token";
import { LEGACY_AGENT_CAPABILITIES, AGENT_PROTOCOL_VERSION } from "../lib/agent-protocol";

const MAX_AGENT_PLAN_JSON_BYTES = 16 * 1024 * 1024;

function getAttrs(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null) return {};
  const data = (body as Record<string, unknown>)["data"];
  if (typeof data !== "object" || data === null) return {};
  const attrs = (data as Record<string, unknown>)["attributes"];
  return typeof attrs === "object" && attrs !== null ? (attrs as Record<string, unknown>) : {};
}

type ScopeRelationship =
  | Readonly<{ value: Readonly<{ provided: boolean; ids: readonly string[] }> }>
  | Readonly<{ error: string }>;

type AgentPoolScopeSelection = Readonly<{ provided: boolean; ids: readonly string[] }>;

function parseAgentPoolScopes(
  body: unknown,
  set: SetObj,
):
  | {
      allowedWorkspaces: AgentPoolScopeSelection;
      allowedProjects: AgentPoolScopeSelection;
      excludedWorkspaces: AgentPoolScopeSelection;
    }
  | { error: unknown } {
  const allowedWorkspacesResult = parseScopeRelationship(body, "allowed-workspaces", "workspaces");
  if ("error" in allowedWorkspacesResult) {
    (set as { status: number }).status = 422;
    return {
      error: { errors: [{ status: "422", title: "Unprocessable Entity", detail: allowedWorkspacesResult.error }] },
    };
  }
  const allowedProjectsResult = parseScopeRelationship(body, "allowed-projects", "projects");
  if ("error" in allowedProjectsResult) {
    (set as { status: number }).status = 422;
    return {
      error: { errors: [{ status: "422", title: "Unprocessable Entity", detail: allowedProjectsResult.error }] },
    };
  }
  const excludedWorkspacesResult = parseScopeRelationship(body, "excluded-workspaces", "workspaces");
  if ("error" in excludedWorkspacesResult) {
    (set as { status: number }).status = 422;
    return {
      error: { errors: [{ status: "422", title: "Unprocessable Entity", detail: excludedWorkspacesResult.error }] },
    };
  }
  return {
    allowedWorkspaces: allowedWorkspacesResult.value,
    allowedProjects: allowedProjectsResult.value,
    excludedWorkspaces: excludedWorkspacesResult.value,
  };
}

function requestedFencingToken(
  request: Readonly<{ headers: Readonly<{ get(name: string): string | null }> }>,
): number | undefined {
  return parseAgentFencingToken(request.headers.get("tfc-agent-fencing-token"));
}

function fencingConflict(set: SetObj): Record<string, unknown> {
  (set as { status: number }).status = 409;
  return { errors: [{ status: "409", title: "Conflict", detail: "Agent job fencing token is missing or stale" }] };
}

function getRelationships(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null) return {};
  const data = (body as Record<string, unknown>)["data"];
  if (typeof data !== "object" || data === null) return {};
  const relationships = (data as Record<string, unknown>)["relationships"];
  return typeof relationships === "object" && relationships !== null ? (relationships as Record<string, unknown>) : {};
}

function parseScopeRelationship(
  body: unknown,
  name: "allowed-workspaces" | "allowed-projects" | "excluded-workspaces",
  type: "workspaces" | "projects",
): ScopeRelationship {
  const relationships = getRelationships(body);
  if (!Object.prototype.hasOwnProperty.call(relationships, name)) {
    return { value: { provided: false, ids: [] } };
  }
  const relationship = relationships[name];
  if (typeof relationship !== "object" || relationship === null) {
    return { error: `${name} relationship must contain a data array` };
  }
  const data = (relationship as Record<string, unknown>)["data"];
  if (!Array.isArray(data)) {
    return { error: `${name} relationship must contain a data array` };
  }
  const ids = new Set<string>();
  for (const item of data) {
    if (typeof item !== "object" || item === null) {
      return { error: `${name} relationship contains an invalid resource identifier` };
    }
    const resource = item as Record<string, unknown>;
    if (resource["type"] !== type || typeof resource["id"] !== "string" || resource["id"] === "") {
      return { error: `${name} relationship must contain ${type} resource identifiers` };
    }
    ids.add(resource["id"]);
  }
  return { value: { provided: true, ids: [...ids] } };
}

type ScopeTarget = Readonly<{ id: string; orgId: string }>;

async function validateScopeTargets(
  orgId: string,
  workspaceIds: readonly string[],
  projectIds: readonly string[],
): Promise<string | undefined> {
  const [workspaceList, projectList] = await Promise.all([
    workspaceIds.length === 0
      ? Promise.resolve<ScopeTarget[]>([])
      : db
          .select({ id: workspaces.id, orgId: workspaces.orgId })
          .from(workspaces)
          .where(inArray(workspaces.id, [...workspaceIds])),
    projectIds.length === 0
      ? Promise.resolve<ScopeTarget[]>([])
      : db
          .select({ id: projects.id, orgId: projects.orgId })
          .from(projects)
          .where(inArray(projects.id, [...projectIds])),
  ]);
  if (
    workspaceList.length !== workspaceIds.length ||
    workspaceList.some((workspace): boolean => workspace.orgId !== orgId)
  ) {
    return "Allowed workspaces must belong to the agent pool organization";
  }
  if (projectList.length !== projectIds.length || projectList.some((project): boolean => project.orgId !== orgId)) {
    return "Allowed projects must belong to the agent pool organization";
  }
  return undefined;
}

type SetObj = Readonly<{ status?: number | string; headers: Readonly<Record<string, string | number>> }>;

type ParamCtx = Readonly<{
  params: Readonly<Record<string, string>>;
  body?: unknown;
  user?: Readonly<typeof users.$inferSelect> | null;
  orgId?: string | null;
  teamId?: string | null;
  request: Readonly<{ headers: Readonly<{ get(name: string): string | null }> }>;
  set: SetObj;
}>;

type AgentItem = Readonly<{
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly ipAddress: string | null;
  readonly version: string | null;
  readonly protocolVersion: string;
  readonly capabilities: readonly string[];
  readonly artifactFormats: readonly string[];
  readonly architecture: string | null;
  readonly iacBinaries: readonly string[];
  readonly lastPingAt: number | null;
}>;

type TokenItem = Readonly<{
  readonly id: string;
  readonly description: string | null;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly expiresAt: number | null;
}>;

function agentJobResource(details: DeepReadonly<ClaimedAgentJob>): Record<string, unknown> {
  const { job, run, workspace, configuration, inputState, planResult, policyEvaluation } = details;
  const basePath = `/api/v2/agents/${job.agentId ?? ""}/jobs/${job.id}`;
  return {
    id: job.id,
    type: "agent-jobs",
    attributes: {
      phase: job.phase,
      status: job.status,
      "fencing-token": job.fencingToken,
      "claimed-at": job.claimedAt === null ? null : new Date(job.claimedAt).toISOString(),
      run: {
        id: run.id,
        message: run.message,
        "terraform-version": run.terraformVersion ?? workspace.terraformVersion,
        "is-destroy": run.isDestroy === true,
        "plan-only": run.planOnly,
        refresh: run.refresh,
        "refresh-only": run.refreshOnly,
        "target-addrs": run.targetAddrs ?? [],
        "replace-addrs": run.replaceAddrs ?? [],
        variables: normalizeRunVariables(run.variables),
      },
      workspace: {
        id: workspace.id,
        name: workspace.name,
        "organization-id": workspace.orgId,
        "working-directory": workspace.workingDirectory,
        "iac-binary": workspace.iacBinary,
      },
      configuration:
        configuration === null
          ? null
          : {
              id: configuration.id,
              status: configuration.status,
              "download-url": `${basePath}/configuration`,
            },
      "input-state":
        inputState === null
          ? null
          : {
              id: inputState.id,
              serial: inputState.serial,
              "download-url": `${basePath}/state`,
            },
      "plan-result": planResult,
      "policy-evaluation":
        policyEvaluation === null
          ? null
          : {
              "policy-sets": policyEvaluation.policySets.map(
                (policySet): Record<string, unknown> => ({
                  id: policySet.id,
                  name: policySet.name,
                  description: policySet.description,
                  kind: policySet.kind,
                  "policy-tool-version": policySet.policyToolVersion,
                  overridable: policySet.overridable,
                  policies: policySet.policies.map(
                    (policy): Record<string, unknown> => ({
                      id: policy.reportId,
                      name: policy.name,
                      description: policy.description,
                      "enforcement-level": policy.enforcementLevel,
                      query: policy.query,
                      source: policy.source,
                    }),
                  ),
                  parameters: policySet.parameters,
                }),
              ),
            },
    },
    relationships: {
      run: { data: { id: run.id, type: "runs" } },
      workspace: { data: { id: workspace.id, type: "workspaces" } },
      "configuration-version": {
        data: configuration === null ? null : { id: configuration.id, type: "configuration-versions" },
      },
      "agent-pool": { data: { id: job.agentPoolId, type: "agent-pools" } },
      agent: { data: { id: job.agentId, type: "agents" } },
    },
  };
}

function stackAgentJobResource(details: ClaimedStackAgentJob): Record<string, unknown> {
  const { job, stack, deploymentRun, step, configuration } = details;
  const basePath = `/api/v2/agents/${job.agentId ?? ""}/stack-jobs/${job.id}`;
  const configurationUrl = `${basePath}/configuration?fencing_token=${String(job.fencingToken)}`;
  return {
    id: job.id,
    type: "agent-jobs",
    attributes: {
      phase: job.phase,
      status: job.status,
      operation: job.phase,
      "fencing-token": job.fencingToken,
      "stack-id": stack.id,
      "deployment-run-id": deploymentRun.id,
      "deployment-step-id": step.id,
      configuration: { id: configuration.id, "download-url": configurationUrl },
    },
    relationships: {
      stack: { data: { id: stack.id, type: "stacks" } },
      "stack-deployment-run": { data: { id: deploymentRun.id, type: "stack-deployment-runs" } },
      "stack-deployment-step": { data: { id: step.id, type: "stack-deployment-steps" } },
      agent: { data: { id: job.agentId, type: "agents" } },
    },
  };
}

function nonNegativeInteger(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function planJsonFrom(value: unknown): PlanJson | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  try {
    const serialized = JSON.stringify(value);
    if (new TextEncoder().encode(serialized).byteLength > MAX_AGENT_PLAN_JSON_BYTES) return undefined;
  } catch {
    return undefined;
  }
  return value as PlanJson;
}

function providedOrExistingIds(selection: AgentPoolScopeSelection, existing: readonly string[]): readonly string[] {
  return selection.provided ? selection.ids : existing;
}

function agentPoolScopeContainmentError(
  organizationScoped: boolean,
  allowedWorkspaceIds: readonly string[],
  allowedProjectIds: readonly string[],
  assignedWorkspaces: readonly Readonly<{ id: string; projectId: string | null }>[],
  defaultProjects: readonly Readonly<{ id: string }>[],
  set: SetObj,
): unknown {
  if (organizationScoped) return null;
  const workspaceIds = new Set(allowedWorkspaceIds);
  const projectIds = new Set(allowedProjectIds);
  const hasDisallowedWorkspace = assignedWorkspaces.some(
    (workspace): boolean =>
      !workspaceIds.has(workspace.id) && (workspace.projectId === null || !projectIds.has(workspace.projectId)),
  );
  const hasDisallowedProjectDefault = defaultProjects.some((project): boolean => !projectIds.has(project.id));
  if (hasDisallowedWorkspace || hasDisallowedProjectDefault) {
    (set as { status: number }).status = 422;
    return {
      errors: [
        {
          status: "422",
          title: "Unprocessable Entity",
          detail: "Agent pool scope must include its assigned workspaces and project defaults",
        },
      ],
    };
  }
  return null;
}

function buildAgentPoolUpdates(attrs: Record<string, unknown>): Partial<typeof agentPools.$inferInsert> {
  const updates: Partial<typeof agentPools.$inferInsert> = {};
  if (typeof attrs["name"] === "string") updates.name = attrs["name"];
  if (typeof attrs["organization-scoped"] === "boolean") updates.organizationScoped = attrs["organization-scoped"];
  return updates;
}

// tfc-agent never sends iac-binaries; a tofu-capable agent (terrence-agent)
// declares it so the claim path only hands it matching jobs. Absent means
// terraform-only, preserving the pre-capability contract.
function parseAgentIacBinaries(
  attrs: Record<string, unknown>,
  set: SetObj,
): { iacBinaries: string[] } | { error: unknown } {
  const rawIacBinaries = attrs["iac-binaries"];
  if (rawIacBinaries === undefined) return { iacBinaries: ["terraform"] };
  if (
    !Array.isArray(rawIacBinaries) ||
    rawIacBinaries.length === 0 ||
    rawIacBinaries.some(
      (binary: unknown): boolean => typeof binary !== "string" || (binary !== "tofu" && binary !== "terraform"),
    )
  ) {
    (set as { status: number }).status = 422;
    return {
      error: {
        errors: [
          {
            status: "422",
            title: "Unprocessable Entity",
            detail: "iac-binaries must be a non-empty array of 'tofu' or 'terraform'",
          },
        ],
      },
    };
  }
  return { iacBinaries: [...new Set(rawIacBinaries as string[])] };
}

function parseStackJobCompletion(
  attrs: Record<string, unknown>,
  set: SetObj,
):
  | { status: "completed" | "errored"; errorMessage: string | null; result: Record<string, unknown> }
  | { error: unknown } {
  const status = attrs["status"];
  if (status !== "completed" && status !== "errored") {
    (set as { status: number }).status = 422;
    return {
      error: {
        errors: [{ status: "422", title: "Unprocessable Entity", detail: "status must be completed or errored" }],
      },
    };
  }
  const rawResult = attrs["result"];
  if (
    rawResult !== null &&
    typeof rawResult === "object" &&
    !Array.isArray(rawResult) &&
    !isAgentResultValid(rawResult)
  ) {
    (set as { status: number }).status = 422;
    return {
      error: {
        errors: [
          {
            status: "422",
            title: "Unprocessable Entity",
            detail: `result exceeds ${MAX_AGENT_RESULT_BYTES} bytes or structural limits`,
          },
        ],
      },
    };
  }
  const result =
    rawResult !== null && typeof rawResult === "object" && !Array.isArray(rawResult)
      ? (rawResult as Record<string, unknown>)
      : {
          hasChanges: attrs["has-changes"] === true,
          deferredChanges: attrs["deferred-changes"] === true,
        };
  const errorMessage =
    attrs["error-message"] === null || attrs["error-message"] === undefined
      ? null
      : typeof attrs["error-message"] === "string"
        ? attrs["error-message"]
        : undefined;
  if (errorMessage === undefined) {
    (set as { status: number }).status = 422;
    return {
      error: {
        errors: [{ status: "422", title: "Unprocessable Entity", detail: "error-message must be a string or null" }],
      },
    };
  }
  return { status, errorMessage, result };
}

function stackJobArchivePath(claimed: ClaimedStackAgentJob | undefined): string | null {
  if (claimed === undefined) return null;
  const runArchivePath =
    typeof (claimed.deploymentRun.payload ?? {})["archivePath"] === "string"
      ? ((claimed.deploymentRun.payload ?? {})["archivePath"] as string)
      : null;
  const configurationArchivePath =
    typeof (claimed.configuration.payload ?? {})["archivePath"] === "string"
      ? ((claimed.configuration.payload ?? {})["archivePath"] as string)
      : null;
  return runArchivePath ?? configurationArchivePath;
}

async function configurationArchiveResponse(archivePath: string, set: SetObj): Promise<unknown> {
  if (!isStackStoragePath(archivePath) || !(await Bun.file(archivePath).exists())) {
    (set as { status: number }).status = 404;
    return { errors: [{ status: "404", title: "Not Found" }] };
  }
  try {
    await assertSafeTarArchive(archivePath);
  } catch {
    (set as { status: number }).status = 422;
    return {
      errors: [
        { status: "422", title: "Unprocessable Entity", detail: "Configuration archive failed safety validation" },
      ],
    };
  }
  (set.headers as Record<string, string>)["Content-Type"] = "application/gzip";
  return Bun.file(archivePath);
}

async function isConfigurationArchiveAvailable(
  configuration: Readonly<{ archivePath: string | null; status: string }>,
): Promise<boolean> {
  if (configuration.archivePath === null) return false;
  if (["backing_data_soft_deleted", "backing_data_permanently_deleted"].includes(configuration.status)) return false;
  return Bun.file(configuration.archivePath).exists();
}

async function refetchConfigurationArchive(
  configuration: typeof configurationVersions.$inferSelect,
): Promise<typeof configurationVersions.$inferSelect | undefined> {
  if (await isConfigurationArchiveAvailable(configuration)) return configuration;
  if (!(await refetchConfigurationVersion(configuration.id))) return undefined;
  return db.query.configurationVersions.findFirst({
    where: eq(configurationVersions.id, configuration.id),
  });
}

async function serveValidatedTarArchive(archivePath: string, set: SetObj): Promise<unknown> {
  try {
    await assertSafeTarArchive(archivePath);
  } catch {
    (set as { status: number }).status = 422;
    return {
      errors: [
        { status: "422", title: "Unprocessable Entity", detail: "Configuration archive failed safety validation" },
      ],
    };
  }
  (set.headers as Record<string, string>)["Content-Type"] = "application/gzip";
  return Bun.file(archivePath);
}

async function resolveAgentPoolTokenExpiry(
  attrs: Record<string, unknown>,
  orgId: string,
  set: SetObj,
): Promise<{ expiresAt: number | null } | { error: unknown }> {
  const expiredAtValue = attrs["expired-at"] ?? attrs["expires-at"] ?? attrs["expiredAt"] ?? attrs["expiresAt"];
  const parsedExpiry = tokenExpiry(expiredAtValue);
  const requestedExpiry = parsedExpiry ?? Date.now() + AGENT_POOL_TOKEN_DEFAULT_TTL_MS;
  const policyResolution = await resolveTokenExpiryUnderPolicy(orgId, "agent", requestedExpiry);
  if (policyResolution.kind === "invalid") {
    (set as { status: number }).status = 422;
    return { error: { errors: [{ status: "422", title: "Unprocessable Entity", detail: policyResolution.detail }] } };
  }
  if (policyResolution.kind === "forbidden") {
    (set as { status: number }).status = 403;
    return { error: { errors: [{ status: "403", title: "Forbidden", detail: policyResolution.detail }] } };
  }
  return { expiresAt: policyResolution.expiresAt ?? Date.now() + AGENT_POOL_TOKEN_DEFAULT_TTL_MS };
}

async function auditAgentPoolTokenCreation(
  tokenId: string,
  userId: string | null | undefined,
  orgId: string,
  poolId: string,
  description: string,
): Promise<void> {
  if (strictAuditEnabled()) {
    await auditLog("create", "agent-pool-token", tokenId, userId ?? null, orgId, {
      agentPoolId: poolId,
      description,
    });
  }
}

function completionResourceCounts(
  attrs: Record<string, unknown>,
  status: string,
):
  | {
      resourceAdditions: number | null;
      resourceChanges: number | null;
      resourceDestructions: number | null;
      resourceImports: number | null;
      planJson: PlanJson | null;
    }
  | undefined {
  const resourceAdditions = nonNegativeInteger(attrs["resource-additions"]);
  const resourceChanges = nonNegativeInteger(attrs["resource-changes"]);
  const resourceDestructions = nonNegativeInteger(attrs["resource-destructions"]);
  const resourceImports = nonNegativeInteger(attrs["resource-imports"]);
  const planJson = planJsonFrom(attrs["plan-json"]);
  if (
    resourceAdditions === undefined ||
    resourceChanges === undefined ||
    resourceDestructions === undefined ||
    resourceImports === undefined ||
    planJson === undefined ||
    (planJson !== null && status !== "completed")
  )
    return undefined;
  return { resourceAdditions, resourceChanges, resourceDestructions, resourceImports, planJson };
}

function nullableStringField(value: unknown, maxLength?: number): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  if (maxLength !== undefined && value.length > maxLength) return undefined;
  return value;
}

function allJsonParseable(values: readonly (string | null)[]): boolean {
  for (const json of values) {
    if (json === null) continue;
    try {
      JSON.parse(json);
    } catch {
      return false;
    }
  }
  return true;
}

function completionResult(attrs: Record<string, unknown>): Record<string, unknown> | undefined {
  const rawResult = attrs["result"];
  if (rawResult !== undefined && rawResult !== null && typeof rawResult === "object") {
    if (!isAgentResultValid(rawResult)) return undefined;
  }
  if (typeof attrs["result"] === "object" && attrs["result"] !== null && !Array.isArray(attrs["result"])) {
    return attrs["result"] as Record<string, unknown>;
  }
  return {};
}

function completionFromBody(body: unknown): AgentJobCompletion | undefined {
  const attrs = getAttrs(body);
  const status = attrs["status"];
  if (status !== "completed" && status !== "errored") return undefined;
  const counts = completionResourceCounts(attrs, status);
  if (counts === undefined) return undefined;
  const errorMessage = nullableStringField(attrs["error-message"], 16_384);
  const statePayload = nullableStringField(attrs["state"]);
  const jsonState = nullableStringField(attrs["json-state"]);
  const jsonStateOutputs = nullableStringField(attrs["json-state-outputs"]);
  if (
    errorMessage === undefined ||
    statePayload === undefined ||
    jsonState === undefined ||
    jsonStateOutputs === undefined
  )
    return undefined;
  if (!allJsonParseable([statePayload, jsonState, jsonStateOutputs])) return undefined;
  const result = completionResult(attrs);
  if (result === undefined) return undefined;
  return {
    status,
    errorMessage,
    resourceAdditions: counts.resourceAdditions,
    resourceChanges: counts.resourceChanges,
    resourceDestructions: counts.resourceDestructions,
    resourceImports: counts.resourceImports,
    planJson: counts.planJson,
    statePayload,
    jsonState,
    jsonStateOutputs,
    result,
  };
}

async function canRegisterAgent(
  pool: Readonly<typeof agentPools.$inferSelect>,
  userId: string | undefined,
  tokenOrgId: string | null,
  tokenTeamId: string | null,
  request: ParamCtx["request"],
): Promise<boolean> {
  if (await checkOrganizationPermission(pool.orgId, userId, tokenOrgId, tokenTeamId, "manage-agent-pools")) return true;
  const authorization = request.headers.get("authorization");
  if (authorization?.startsWith("Bearer agent-") !== true) return false;
  const [tokenHash, legacyTokenHash] = tokenHashCandidates(authorization.slice(7));
  const tokenRows = await db.query.agentPoolTokens.findMany({
    where: and(eq(agentPoolTokens.agentPoolId, pool.id), inArray(agentPoolTokens.token, [tokenHash, legacyTokenHash])),
    limit: 2,
  });
  const token = tokenRows.find((candidate) => candidate.token === tokenHash) ?? tokenRows[0];
  if (token === undefined) return false;
  const now = Date.now();
  if (!isAgentPoolTokenActive(token, now)) return false;
  if (token.token === legacyTokenHash) {
    await db.update(agentPoolTokens).set({ token: tokenHash }).where(eq(agentPoolTokens.id, token.id));
  }
  if (token.lastUsedAt === null || now - token.lastUsedAt >= 60_000) {
    await db.update(agentPoolTokens).set({ lastUsedAt: now }).where(eq(agentPoolTokens.id, token.id));
  }
  return true;
}

async function agentPoolResource(
  pool: Readonly<typeof agentPools.$inferSelect>,
  orgNameOverride?: string | null,
): Promise<Record<string, unknown>> {
  const orgName = orgNameOverride !== undefined ? orgNameOverride : await organizationName(pool.orgId);
  const [
    agentList,
    workspaceList,
    allowedWorkspaceList,
    allowedProjectList,
    excludedWorkspaceList,
    queuedJobList,
    claimedJobList,
  ] = await Promise.all([
    db.query.agents.findMany({ where: eq(agents.agentPoolId, pool.id) }),
    db.query.workspaces.findMany({ where: eq(workspaces.agentPoolId, pool.id) }),
    db.query.agentPoolAllowedWorkspaces.findMany({
      where: eq(agentPoolAllowedWorkspaces.agentPoolId, pool.id),
    }),
    db.query.agentPoolAllowedProjects.findMany({
      where: eq(agentPoolAllowedProjects.agentPoolId, pool.id),
    }),
    db.query.agentPoolExcludedWorkspaces.findMany({
      where: eq(agentPoolExcludedWorkspaces.agentPoolId, pool.id),
    }),
    db.query.agentJobs.findMany({
      where: and(eq(agentJobs.agentPoolId, pool.id), eq(agentJobs.status, "queued")),
      columns: { id: true },
    }),
    db.query.agentJobs.findMany({
      where: and(eq(agentJobs.agentPoolId, pool.id), eq(agentJobs.status, "claimed")),
      columns: { id: true },
    }),
  ]);
  return {
    id: pool.id,
    type: "agent-pools",
    attributes: {
      name: pool.name,
      "created-at": new Date(pool.createdAt).toISOString(),
      "organization-scoped": pool.organizationScoped,
      "agent-count": agentList.length,
      "queued-job-count": queuedJobList.length,
      "claimed-job-count": claimedJobList.length,
    },
    relationships: {
      // go-tfe unmarshals AgentPool.Organization from this relationship (the
      // JSON:API convention: organizations are identified by NAME in data.id);
      // without it the provider's tfe_agent_pool read dereferences nil.
      organization: { data: { id: orgName ?? pool.orgId, type: "organizations" } },
      agents: {
        links: { related: `/api/v2/agent-pools/${pool.id}/agents` },
      },
      "authentication-tokens": {
        links: { related: `/api/v2/agent-pools/${pool.id}/authentication-tokens` },
      },
      workspaces: {
        data: workspaceList
          .map((workspace: Readonly<{ readonly id: string }>): string => workspace.id)
          .sort()
          .map((id): Record<string, string> => ({ id, type: "workspaces" })),
      },
      "allowed-workspaces": {
        data: allowedWorkspaceList
          .map((relationship): string => relationship.workspaceId)
          .sort()
          .map((id): Record<string, string> => ({ id, type: "workspaces" })),
      },
      "allowed-projects": {
        data: allowedProjectList
          .map((relationship): string => relationship.projectId)
          .sort()
          .map((id): Record<string, string> => ({ id, type: "projects" })),
      },
      "excluded-workspaces": {
        data: excludedWorkspaceList
          .map((relationship): string => relationship.workspaceId)
          .sort()
          .map((id): Record<string, string> => ({ id, type: "workspaces" })),
      },
    },
    links: { self: `/api/v2/agent-pools/${pool.id}` },
  };
}

export const agentRoutes = new Elysia({ name: "agents" })
  .use(authPlugin)
  .get(
    "/api/v2/organizations/:org_name/agent-pools",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(
          org.id,
          user?.id,
          tokenOrgId ?? null,
          tokenTeamId ?? null,
          "read-agent-pools",
        ))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const pools = await db.query.agentPools.findMany({ where: eq(agentPools.orgId, org.id) });
      const poolData = await Promise.all(
        pools.map(async (p): Promise<Record<string, unknown>> => agentPoolResource(p, org.name)),
      );
      return { data: poolData };
    },
  )
  .post(
    "/api/v2/organizations/:org_name/agent-pools",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(
          org.id,
          user?.id,
          tokenOrgId ?? null,
          tokenTeamId ?? null,
          "manage-agent-pools",
        ))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const attrs = getAttrs(body);
      const name = typeof attrs["name"] === "string" ? attrs["name"] : "";
      if (name === "") {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity" }] };
      }
      if (attrs["organization-scoped"] !== undefined && typeof attrs["organization-scoped"] !== "boolean") {
        (set as { status: number }).status = 422;
        return {
          errors: [{ status: "422", title: "Unprocessable Entity", detail: "organization-scoped must be a boolean" }],
        };
      }
      const allowedWorkspacesResult = parseScopeRelationship(body, "allowed-workspaces", "workspaces");
      if ("error" in allowedWorkspacesResult) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: allowedWorkspacesResult.error }] };
      }
      const allowedProjectsResult = parseScopeRelationship(body, "allowed-projects", "projects");
      if ("error" in allowedProjectsResult) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: allowedProjectsResult.error }] };
      }
      const allowedWorkspaces = allowedWorkspacesResult.value;
      const allowedProjects = allowedProjectsResult.value;
      const scopeError = await validateScopeTargets(org.id, allowedWorkspaces.ids, allowedProjects.ids);
      if (scopeError !== undefined) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: scopeError }] };
      }
      const id = newResourceId("apool");
      const orgScoped = attrs["organization-scoped"] !== false;
      await db.transaction(async (tx): Promise<void> => {
        await tx
          .insert(agentPools)
          .values({ id, orgId: org.id, name, organizationScoped: orgScoped, createdAt: Date.now() });
        if (allowedWorkspaces.ids.length > 0) {
          await tx.insert(agentPoolAllowedWorkspaces).values(
            allowedWorkspaces.ids.map((workspaceId): typeof agentPoolAllowedWorkspaces.$inferInsert => ({
              id: newResourceId("apws"),
              agentPoolId: id,
              workspaceId,
            })),
          );
        }
        if (allowedProjects.ids.length > 0) {
          await tx.insert(agentPoolAllowedProjects).values(
            allowedProjects.ids.map((projectId): typeof agentPoolAllowedProjects.$inferInsert => ({
              id: newResourceId("apprj"),
              agentPoolId: id,
              projectId,
            })),
          );
        }
      });
      const created = await db.query.agentPools.findFirst({ where: eq(agentPools.id, id) });
      if (created === undefined) {
        (set as { status: number }).status = 500;
        return { errors: [{ status: "500", title: "Internal Server Error" }] };
      }
      (set as { status: number }).status = 201;
      return { data: await agentPoolResource(created, org.name) };
    },
  )
  .get(
    "/api/v2/agent-pools/:pool_id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const poolId = params["pool_id"] ?? "";
      const pool = await db.query.agentPools.findFirst({ where: eq(agentPools.id, poolId) });
      if (
        pool === undefined ||
        !(await checkOrganizationPermission(
          pool.orgId,
          user?.id,
          tokenOrgId ?? null,
          tokenTeamId ?? null,
          "read-agent-pools",
        ))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: await agentPoolResource(pool) };
    },
  )
  .patch(
    "/api/v2/agent-pools/:pool_id",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const poolId = params["pool_id"] ?? "";
      const pool = await db.query.agentPools.findFirst({ where: eq(agentPools.id, poolId) });
      if (
        pool === undefined ||
        !(await checkOrganizationPermission(
          pool.orgId,
          user?.id,
          tokenOrgId ?? null,
          tokenTeamId ?? null,
          "manage-agent-pools",
        ))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const attrs = getAttrs(body);
      if (attrs["organization-scoped"] !== undefined && typeof attrs["organization-scoped"] !== "boolean") {
        (set as { status: number }).status = 422;
        return {
          errors: [{ status: "422", title: "Unprocessable Entity", detail: "organization-scoped must be a boolean" }],
        };
      }
      const scopes = parseAgentPoolScopes(body, set);
      if ("error" in scopes) return scopes.error;
      const { allowedWorkspaces, allowedProjects, excludedWorkspaces } = scopes;
      const [existingAllowedWorkspaces, existingAllowedProjects, assignedWorkspaces, defaultProjects] =
        await Promise.all([
          db.query.agentPoolAllowedWorkspaces.findMany({
            where: eq(agentPoolAllowedWorkspaces.agentPoolId, poolId),
          }),
          db.query.agentPoolAllowedProjects.findMany({
            where: eq(agentPoolAllowedProjects.agentPoolId, poolId),
          }),
          db.query.workspaces.findMany({ where: eq(workspaces.agentPoolId, poolId) }),
          db.query.projects.findMany({ where: eq(projects.defaultAgentPoolId, poolId) }),
        ]);
      const allowedWorkspaceIds = providedOrExistingIds(
        allowedWorkspaces,
        existingAllowedWorkspaces.map((relationship): string => relationship.workspaceId),
      );
      const allowedProjectIds = providedOrExistingIds(
        allowedProjects,
        existingAllowedProjects.map((relationship): string => relationship.projectId),
      );
      const scopeError = await validateScopeTargets(pool.orgId, allowedWorkspaceIds, allowedProjectIds);
      if (scopeError !== undefined) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: scopeError }] };
      }
      const organizationScoped =
        typeof attrs["organization-scoped"] === "boolean"
          ? attrs["organization-scoped"]
          : pool.organizationScoped !== false;
      const containmentError = agentPoolScopeContainmentError(
        organizationScoped,
        allowedWorkspaceIds,
        allowedProjectIds,
        assignedWorkspaces,
        defaultProjects,
        set,
      );
      if (containmentError !== null) return containmentError;
      const updates = buildAgentPoolUpdates(attrs);
      await db.transaction(async (tx): Promise<void> => {
        if (Object.keys(updates).length > 0) await tx.update(agentPools).set(updates).where(eq(agentPools.id, poolId));
        if (allowedWorkspaces.provided) {
          await tx.delete(agentPoolAllowedWorkspaces).where(eq(agentPoolAllowedWorkspaces.agentPoolId, poolId));
          if (allowedWorkspaces.ids.length > 0) {
            await tx.insert(agentPoolAllowedWorkspaces).values(
              allowedWorkspaces.ids.map((workspaceId): typeof agentPoolAllowedWorkspaces.$inferInsert => ({
                id: newResourceId("apws"),
                agentPoolId: poolId,
                workspaceId,
              })),
            );
          }
        }
        if (allowedProjects.provided) {
          await tx.delete(agentPoolAllowedProjects).where(eq(agentPoolAllowedProjects.agentPoolId, poolId));
          if (allowedProjects.ids.length > 0) {
            await tx.insert(agentPoolAllowedProjects).values(
              allowedProjects.ids.map((projectId): typeof agentPoolAllowedProjects.$inferInsert => ({
                id: newResourceId("apprj"),
                agentPoolId: poolId,
                projectId,
              })),
            );
          }
        }
        if (excludedWorkspaces.provided) {
          await tx.delete(agentPoolExcludedWorkspaces).where(eq(agentPoolExcludedWorkspaces.agentPoolId, poolId));
          if (excludedWorkspaces.ids.length > 0) {
            await tx.insert(agentPoolExcludedWorkspaces).values(
              excludedWorkspaces.ids.map((workspaceId): typeof agentPoolExcludedWorkspaces.$inferInsert => ({
                id: newResourceId("apexws"),
                agentPoolId: poolId,
                workspaceId,
              })),
            );
          }
        }
      });
      const updated = await db.query.agentPools.findFirst({ where: eq(agentPools.id, poolId) });
      if (updated === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: await agentPoolResource(updated) };
    },
  )
  .delete(
    "/api/v2/agent-pools/:pool_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const poolId = params["pool_id"] ?? "";
      const pool = await db.query.agentPools.findFirst({ where: eq(agentPools.id, poolId) });
      if (
        pool === undefined ||
        !(await checkOrganizationPermission(
          pool.orgId,
          user?.id,
          tokenOrgId ?? null,
          tokenTeamId ?? null,
          "manage-agent-pools",
        ))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.transaction(async (transaction): Promise<void> => {
        const tx = transaction as unknown as typeof db;
        const poolJobs = await tx.query.agentJobs.findMany({
          where: eq(agentJobs.agentPoolId, poolId),
          columns: { runId: true },
        });
        const poolStackJobs = await tx.query.stackAgentJobs.findMany({
          where: eq(stackAgentJobs.agentPoolId, poolId),
          columns: { stackId: true, deploymentRunId: true, stepId: true },
        });
        const attachedStacks = await tx.query.stacks.findMany({
          where: eq(stacks.agentPoolId, poolId),
          columns: { id: true },
        });
        const attachedStackIds = attachedStacks.map((stack): string => stack.id);
        const activeAttachedStackRuns =
          attachedStackIds.length === 0
            ? []
            : await tx.query.stackRecords.findMany({
                where: and(
                  inArray(stackRecords.stackId, attachedStackIds),
                  eq(stackRecords.recordType, "stack-deployment-runs"),
                  notInArray(stackRecords.status, ["succeeded", "failed", "canceled"]),
                ),
                columns: { id: true },
              });
        const stackRunIds = [
          ...new Set([
            ...poolStackJobs.map((job): string => job.deploymentRunId),
            ...activeAttachedStackRuns.map((run): string => run.id),
          ]),
        ];
        const activeAttachedStackSteps =
          stackRunIds.length === 0
            ? []
            : await tx.query.stackRecords.findMany({
                where: and(
                  inArray(stackRecords.parentId, stackRunIds),
                  eq(stackRecords.recordType, "stack-deployment-steps"),
                  notInArray(stackRecords.status, ["succeeded", "failed", "canceled"]),
                ),
                columns: { id: true },
              });
        const stackStepIds = [
          ...new Set([
            ...poolStackJobs.map((job): string => job.stepId),
            ...activeAttachedStackSteps.map((step): string => step.id),
          ]),
        ];
        const stackRecordsForRuns =
          stackRunIds.length === 0
            ? []
            : await tx.query.stackRecords.findMany({
                where: and(inArray(stackRecords.id, stackRunIds), eq(stackRecords.recordType, "stack-deployment-runs")),
                columns: { id: true, payload: true, status: true },
              });
        const stackRecordsForSteps =
          stackStepIds.length === 0
            ? []
            : await tx.query.stackRecords.findMany({
                where: and(
                  inArray(stackRecords.id, stackStepIds),
                  eq(stackRecords.recordType, "stack-deployment-steps"),
                ),
                columns: { id: true, payload: true, status: true },
              });
        const poolRuns = await tx.query.runs.findMany({
          where: and(eq(runs.agentPoolId, poolId), notInArray(runs.status, FINAL_RUN_STATUSES)),
          columns: { id: true, workspaceId: true, statusTimestamps: true },
        });
        const affectedRuns = new Map(poolRuns.map((run): [string, typeof run] => [run.id, run]));
        const missingRunIds = [
          ...new Set(poolJobs.map((job): string => job.runId).filter((runId): boolean => !affectedRuns.has(runId))),
        ];
        if (missingRunIds.length > 0) {
          const extraRuns = await tx.query.runs.findMany({
            where: and(inArray(runs.id, missingRunIds), notInArray(runs.status, FINAL_RUN_STATUSES)),
            columns: { id: true, workspaceId: true, statusTimestamps: true },
          });
          for (const run of extraRuns) affectedRuns.set(run.id, run);
        }
        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        for (const run of affectedRuns.values()) {
          await tx
            .update(runs)
            .set({
              status: "errored",
              agentPoolId: null,
              agentId: null,
              statusTimestamps: { ...(run.statusTimestamps ?? {}), "errored-at": now },
            })
            .where(and(eq(runs.id, run.id), notInArray(runs.status, FINAL_RUN_STATUSES)));
        }
        for (const record of [...stackRecordsForRuns, ...stackRecordsForSteps]) {
          if (["succeeded", "failed", "canceled"].includes(record.status)) continue;
          await tx
            .update(stackRecords)
            .set({
              status: "failed",
              payload: { ...(record.payload ?? {}), error: "Agent pool was deleted" },
              updatedAt: nowMs,
            })
            .where(
              and(eq(stackRecords.id, record.id), notInArray(stackRecords.status, ["succeeded", "failed", "canceled"])),
            );
        }
        await tx
          .update(agentJobs)
          .set({
            status: "canceled",
            agentId: null,
            completedAt: nowMs,
            errorMessage: "Agent pool was deleted",
          })
          .where(and(eq(agentJobs.agentPoolId, poolId), inArray(agentJobs.status, ["queued", "claimed"])));
        await tx
          .update(stackAgentJobs)
          .set({
            status: "canceled",
            agentId: null,
            completedAt: nowMs,
            updatedAt: nowMs,
            errorMessage: "Agent pool was deleted",
          })
          .where(and(eq(stackAgentJobs.agentPoolId, poolId), inArray(stackAgentJobs.status, ["queued", "claimed"])));
        if (stackRunIds.length > 0) {
          await tx
            .update(stackStateLocks)
            .set({ runId: null, leaseExpiresAt: null, releasedAt: nowMs, updatedAt: nowMs })
            .where(inArray(stackStateLocks.runId, stackRunIds));
        }
        await tx
          .update(stacks)
          .set({ agentPoolId: null, executionMode: "remote", updatedAt: nowMs })
          .where(eq(stacks.agentPoolId, poolId));
        const runIds = [...affectedRuns.keys()];
        if (runIds.length > 0) {
          await tx
            .update(workspaces)
            .set({
              locked: false,
              lockedReason: null,
              lockOwnerType: null,
              lockOwnerId: null,
            })
            .where(
              and(
                inArray(
                  workspaces.id,
                  [...affectedRuns.values()].map((run): string => run.workspaceId),
                ),
                eq(workspaces.locked, true),
                eq(workspaces.lockOwnerType, "agent-run"),
                inArray(workspaces.lockOwnerId, runIds),
              ),
            );
        }
        await tx.delete(agentPools).where(eq(agentPools.id, poolId));
      });
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- Agents ---
  .get(
    "/api/v2/agent-pools/:pool_id/agents",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const poolId = params["pool_id"] ?? "";
      const pool = await db.query.agentPools.findFirst({ where: eq(agentPools.id, poolId) });
      if (
        pool === undefined ||
        !(await checkOrganizationPermission(
          pool.orgId,
          user?.id,
          tokenOrgId ?? null,
          tokenTeamId ?? null,
          "read-agent-pools",
        ))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const agentList = await db.query.agents.findMany({ where: eq(agents.agentPoolId, poolId) });
      return {
        data: agentList.map(
          (a: AgentItem): Record<string, unknown> => ({
            id: a.id,
            type: "agents",
            attributes: {
              name: a.name,
              status: a.status,
              "ip-address": a.ipAddress,
              version: a.version,
              "protocol-version": a.protocolVersion,
              capabilities: a.capabilities,
              "artifact-formats": a.artifactFormats,
              architecture: a.architecture,
              "iac-binaries": a.iacBinaries,
              "last-ping-at": a.lastPingAt !== null ? new Date(a.lastPingAt).toISOString() : null,
            },
            relationships: { "agent-pool": { data: { id: pool.id, type: "agent-pools" } } },
          }),
        ),
      };
    },
  )
  .post(
    "/api/v2/agent-pools/:pool_id/agents",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      request,
      set,
    }: ParamCtx): Promise<unknown> => {
      const poolId = params["pool_id"] ?? "";
      const pool = await db.query.agentPools.findFirst({ where: eq(agentPools.id, poolId) });
      if (
        pool === undefined ||
        !(await canRegisterAgent(pool, user?.id, tokenOrgId ?? null, tokenTeamId ?? null, request))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const attrs = getAttrs(body);
      const name = typeof attrs["name"] === "string" ? attrs["name"] : "";
      if (name === "") {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity" }] };
      }
      const agentId = newResourceId("agent");
      const now = Date.now();
      const status = typeof attrs["status"] === "string" ? attrs["status"] : "idle";
      const ipAddress = typeof attrs["ip-address"] === "string" ? attrs["ip-address"] : null;
      const version = typeof attrs["version"] === "string" ? attrs["version"] : null;
      const architecture = typeof attrs["architecture"] === "string" ? attrs["architecture"] : null;
      const parsedBinaries = parseAgentIacBinaries(attrs, set);
      if ("error" in parsedBinaries) return parsedBinaries.error;
      const iacBinaries = parsedBinaries.iacBinaries;
      await db.insert(agents).values({
        id: agentId,
        agentPoolId: pool.id,
        name,
        status,
        ipAddress,
        version,
        protocolVersion: AGENT_PROTOCOL_VERSION,
        capabilities: [...LEGACY_AGENT_CAPABILITIES],
        artifactFormats: ["tar.gz", "json", "text"],
        architecture,
        iacBinaries,
        lastPingAt: now,
        createdAt: now,
      });
      (set as { status: number }).status = 201;
      return {
        data: {
          id: agentId,
          type: "agents",
          attributes: {
            name,
            status,
            "ip-address": ipAddress,
            version,
            "protocol-version": AGENT_PROTOCOL_VERSION,
            capabilities: [...LEGACY_AGENT_CAPABILITIES],
            "artifact-formats": ["tar.gz", "json", "text"],
            architecture,
            "iac-binaries": iacBinaries,
            "last-ping-at": new Date(now).toISOString(),
          },
          relationships: { "agent-pool": { data: { id: pool.id, type: "agent-pools" } } },
        },
      };
    },
  )
  .get(
    "/api/v2/agents/:agent_id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const agentId = params["agent_id"] ?? "";
      const agent = await db.query.agents.findFirst({ where: eq(agents.id, agentId) });
      if (agent === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const pool = await db.query.agentPools.findFirst({ where: eq(agentPools.id, agent.agentPoolId) });
      if (
        pool === undefined ||
        !(await checkOrganizationPermission(
          pool.orgId,
          user?.id,
          tokenOrgId ?? null,
          tokenTeamId ?? null,
          "read-agent-pools",
        ))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return {
        data: {
          id: agent.id,
          type: "agents",
          attributes: {
            name: agent.name,
            status: agent.status,
            "ip-address": agent.ipAddress,
            version: agent.version,
            "protocol-version": agent.protocolVersion,
            capabilities: agent.capabilities,
            "artifact-formats": agent.artifactFormats,
            architecture: agent.architecture,
            "iac-binaries": agent.iacBinaries,
            "last-ping-at": agent.lastPingAt !== null ? new Date(agent.lastPingAt).toISOString() : null,
          },
          relationships: { "agent-pool": { data: { id: pool.id, type: "agent-pools" } } },
        },
      };
    },
  )
  .delete(
    "/api/v2/agents/:agent_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string; detail?: string }[] }> => {
      const agentId = params["agent_id"] ?? "";
      const agent = await db.query.agents.findFirst({ where: eq(agents.id, agentId) });
      if (agent === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const pool = await db.query.agentPools.findFirst({ where: eq(agentPools.id, agent.agentPoolId) });
      if (
        pool === undefined ||
        !(await checkOrganizationPermission(
          pool.orgId,
          user?.id,
          tokenOrgId ?? null,
          tokenTeamId ?? null,
          "manage-agent-pools",
        ))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const deletion = await db.transaction(async (transaction): Promise<"deleted" | "claimed" | "missing"> => {
        const tx = transaction as unknown as typeof db;
        const deleted = await tx
          .delete(agents)
          .where(
            and(
              eq(agents.id, agentId),
              sql`NOT EXISTS (
          SELECT 1 FROM ${agentJobs}
          WHERE ${agentJobs.agentId} = ${agentId}
            AND ${agentJobs.status} = 'claimed'
        )`,
              sql`NOT EXISTS (
          SELECT 1 FROM ${stackAgentJobs}
          WHERE ${stackAgentJobs.agentId} = ${agentId}
            AND ${stackAgentJobs.status} = 'claimed'
        )`,
            ),
          )
          .returning({ id: agents.id });
        if (deleted.length > 0) return "deleted";
        const [claimedJob, claimedStackJob] = await Promise.all([
          tx.query.agentJobs.findFirst({
            where: and(eq(agentJobs.agentId, agentId), eq(agentJobs.status, "claimed")),
            columns: { id: true },
          }),
          tx.query.stackAgentJobs.findFirst({
            where: and(eq(stackAgentJobs.agentId, agentId), eq(stackAgentJobs.status, "claimed")),
            columns: { id: true },
          }),
        ]);
        return claimedJob !== undefined || claimedStackJob !== undefined ? "claimed" : "missing";
      });
      if (deletion === "missing") {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (deletion === "claimed") {
        (set as { status: number }).status = 409;
        return {
          errors: [{ status: "409", title: "Conflict", detail: "Cannot delete an agent while it has a claimed job" }],
        };
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- Agent execution protocol ---
  .post("/api/v2/agents/:agent_id/jobs/poll", async ({ params, request, set }: ParamCtx): Promise<unknown> => {
    const agentId = params["agent_id"] ?? "";
    const agent = await authenticateAgent(agentId, request.headers.get("authorization"));
    if (agent === undefined) {
      (set as { status: number }).status = 401;
      return { errors: [{ status: "401", title: "Unauthorized" }] };
    }
    const job = await claimAgentJob(agent);
    if (job === undefined) {
      (set as { status: number }).status = 204;
      return {};
    }
    const data = agentJobResource(job);
    try {
      await markAgentJobPayloadDelivered(job.job, job.nativePolicy != null);
    } catch {
      await failAgentJobDelivery(job.job, "Agent payload preparation changed before delivery");
      (set as { status: number }).status = 503;
      return { errors: [{ status: "503", title: "Agent payload unavailable" }] };
    }
    return { data };
  })
  .post("/api/v2/agents/:agent_id/stack-jobs/poll", async ({ params, request, set }: ParamCtx): Promise<unknown> => {
    const agentId = params["agent_id"] ?? "";
    const agent = await authenticateAgent(agentId, request.headers.get("authorization"));
    if (agent === undefined) {
      (set as { status: number }).status = 401;
      return { errors: [{ status: "401", title: "Unauthorized" }] };
    }
    const job = await claimStackAgentJob(agent);
    if (job === undefined) {
      (set as { status: number }).status = 204;
      return {};
    }
    return { data: stackAgentJobResource(job) };
  })
  .post(
    "/api/v2/agents/:agent_id/jobs/:job_id/logs",
    async ({ params, body, request, set }: ParamCtx): Promise<unknown> => {
      const agentId = params["agent_id"] ?? "";
      const jobId = params["job_id"] ?? "";
      const agent = await authenticateAgent(agentId, request.headers.get("authorization"));
      if (agent === undefined) {
        (set as { status: number }).status = 401;
        return { errors: [{ status: "401", title: "Unauthorized" }] };
      }
      const fencingToken = requestedFencingToken(request);
      if (fencingToken === undefined) return fencingConflict(set);
      const attrs = getAttrs(body);
      const outputText = typeof attrs["output-text"] === "string" ? attrs["output-text"] : "";
      if (outputText === "" || outputText.length > 1_048_576) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: "output-text must contain between 1 and 1048576 characters",
            },
          ],
        };
      }
      if (!(await appendAgentJobLog(agent.id, jobId, fencingToken, outputText))) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      (set as { status: number }).status = 201;
      return {
        data: {
          id: newResourceId("log"),
          type: "agent-job-logs",
          attributes: { "output-text": outputText },
        },
      };
    },
  )
  .post(
    "/api/v2/agents/:agent_id/jobs/:job_id/complete",
    async ({ params, body, request, set }: ParamCtx): Promise<unknown> => {
      const agentId = params["agent_id"] ?? "";
      const jobId = params["job_id"] ?? "";
      const agent = await authenticateAgent(agentId, request.headers.get("authorization"));
      if (agent === undefined) {
        (set as { status: number }).status = 401;
        return { errors: [{ status: "401", title: "Unauthorized" }] };
      }
      const fencingToken = requestedFencingToken(request);
      if (fencingToken === undefined) return fencingConflict(set);
      const completion = completionFromBody(body);
      if (completion === undefined) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: "Invalid agent job result" }] };
      }
      if (isClientEncryptedState(completion.statePayload)) {
        (set as { status: number }).status = 422;
        return {
          errors: [{ status: "422", title: "Unsupported state representation", detail: CLIENT_ENCRYPTED_STATE_ERROR }],
        };
      }
      if (completion.planJson !== null) {
        const claimed = await findClaimedAgentJob(agent.id, jobId, fencingToken);
        if (claimed !== undefined && claimed.job.phase !== "plan") {
          (set as { status: number }).status = 422;
          return {
            errors: [
              {
                status: "422",
                title: "Unprocessable Entity",
                detail: "plan-json is only valid for completed plan jobs",
              },
            ],
          };
        }
      }
      const completed = await completeAgentJob(agent.id, jobId, fencingToken, completion);
      if (completed === undefined) {
        (set as { status: number }).status = 409;
        return { errors: [{ status: "409", title: "Conflict", detail: "Agent job is not claimed by this agent" }] };
      }
      return {
        data: {
          id: completed.job.id,
          type: "agent-jobs",
          attributes: {
            status: completed.job.status,
            "run-status": completed.runStatus,
            "completed-at":
              completed.job.completedAt === null ? null : new Date(completed.job.completedAt).toISOString(),
          },
          relationships: {
            run: { data: { id: completed.job.runId, type: "runs" } },
            agent: { data: { id: agent.id, type: "agents" } },
          },
        },
      };
    },
  )
  .post(
    "/api/v2/agents/:agent_id/stack-jobs/:job_id/complete",
    async ({ params, body, request, set }: ParamCtx): Promise<unknown> => {
      const agentId = params["agent_id"] ?? "";
      const jobId = params["job_id"] ?? "";
      const agent = await authenticateAgent(agentId, request.headers.get("authorization"));
      if (agent === undefined) {
        (set as { status: number }).status = 401;
        return { errors: [{ status: "401", title: "Unauthorized" }] };
      }
      const fencingToken = requestedFencingToken(request);
      const attrs = getAttrs(body);
      const parsed = parseStackJobCompletion(attrs, set);
      if ("error" in parsed) return parsed.error;
      const completed = await completeStackAgentJob(
        agent.id,
        jobId,
        { status: parsed.status, errorMessage: parsed.errorMessage, result: parsed.result },
        fencingToken,
      );
      if (completed === undefined) {
        (set as { status: number }).status = 409;
        return {
          errors: [{ status: "409", title: "Conflict", detail: "Stack agent job is not claimed by this agent" }],
        };
      }
      return {
        data: {
          id: completed.job.id,
          type: "agent-jobs",
          attributes: { status: completed.job.status, "run-status": completed.runStatus },
        },
      };
    },
  )
  .post(
    "/api/v2/agents/:agent_id/stack-jobs/:job_id/heartbeat",
    async ({ params, request, set }: ParamCtx): Promise<unknown> => {
      const agentId = params["agent_id"] ?? "";
      const agent = await authenticateAgent(agentId, request.headers.get("authorization"));
      if (agent === undefined) {
        (set as { status: number }).status = 401;
        return { errors: [{ status: "401", title: "Unauthorized" }] };
      }
      const fencingToken = requestedFencingToken(request);
      if (!(await heartbeatStackAgentJob(agent.id, params["job_id"] ?? "", fencingToken))) {
        (set as { status: number }).status = 409;
        return {
          errors: [{ status: "409", title: "Conflict", detail: "Stack agent job is not claimed by this agent" }],
        };
      }
      return {};
    },
  )
  .get(
    "/api/v2/agents/:agent_id/stack-jobs/:job_id/configuration",
    async ({ params, request, set }: ParamCtx): Promise<unknown> => {
      const agentId = params["agent_id"] ?? "";
      const jobId = params["job_id"] ?? "";
      const agent = await authenticateAgent(agentId, request.headers.get("authorization"));
      if (agent === undefined) {
        (set as { status: number }).status = 401;
        return { errors: [{ status: "401", title: "Unauthorized" }] };
      }
      const fencingToken = requestedFencingToken(request);
      const claimed = await findClaimedStackAgentJob(agent.id, jobId, fencingToken);
      const archivePath = stackJobArchivePath(claimed);
      if (claimed === undefined || archivePath === null) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return configurationArchiveResponse(archivePath, set);
    },
  )
  .get(
    "/api/v2/agents/:agent_id/jobs/:job_id/configuration",
    async ({ params, request, set }: ParamCtx): Promise<unknown> => {
      const agentId = params["agent_id"] ?? "";
      const jobId = params["job_id"] ?? "";
      const agent = await authenticateAgent(agentId, request.headers.get("authorization"));
      if (agent === undefined) {
        (set as { status: number }).status = 401;
        return { errors: [{ status: "401", title: "Unauthorized" }] };
      }
      const fencingToken = requestedFencingToken(request);
      if (fencingToken === undefined) return fencingConflict(set);
      const job = await findClaimedAgentJob(agent.id, jobId, fencingToken);
      if (job?.configuration === null || job === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      let configuration = job.configuration;
      const refreshed = await refetchConfigurationArchive(configuration);
      if (refreshed === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      configuration = refreshed;
      const archivePath = configuration.archivePath;
      if (archivePath === null || !(await isConfigurationArchiveAvailable(configuration))) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return serveValidatedTarArchive(archivePath, set);
    },
  )
  .get("/api/v2/agents/:agent_id/jobs/:job_id/state", async ({ params, request, set }: ParamCtx): Promise<unknown> => {
    const agentId = params["agent_id"] ?? "";
    const jobId = params["job_id"] ?? "";
    const agent = await authenticateAgent(agentId, request.headers.get("authorization"));
    if (agent === undefined) {
      (set as { status: number }).status = 401;
      return { errors: [{ status: "401", title: "Unauthorized" }] };
    }
    const fencingToken = requestedFencingToken(request);
    if (fencingToken === undefined) return fencingConflict(set);
    const job = await findClaimedAgentJob(agent.id, jobId, fencingToken);
    if (job?.inputState?.statePayload === null || job?.inputState?.statePayload === undefined) {
      (set as { status: number }).status = 404;
      return { errors: [{ status: "404", title: "Not Found" }] };
    }
    (set.headers as Record<string, string>)["Content-Type"] = "application/json";
    return decodeStatePayload(job.inputState.statePayload);
  })
  // --- Agent Pool Tokens ---
  .get(
    "/api/v2/agent-pools/:pool_id/authentication-tokens",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const poolId = params["pool_id"] ?? "";
      const pool = await db.query.agentPools.findFirst({ where: eq(agentPools.id, poolId) });
      if (
        pool === undefined ||
        !(await checkOrganizationPermission(
          pool.orgId,
          user?.id,
          tokenOrgId ?? null,
          tokenTeamId ?? null,
          "manage-agent-pools",
        ))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const tokenList = await db.query.agentPoolTokens.findMany({
        where: and(eq(agentPoolTokens.agentPoolId, poolId), isNull(agentPoolTokens.revokedAt)),
      });
      return {
        data: tokenList.map(
          (t: TokenItem): Record<string, unknown> => ({
            id: t.id,
            type: "authentication-tokens",
            attributes: {
              description: t.description,
              "created-at": new Date(t.createdAt).toISOString(),
              "last-used-at": t.lastUsedAt !== null ? new Date(t.lastUsedAt).toISOString() : null,
              "expired-at": new Date(agentPoolTokenExpiresAt(t)).toISOString(),
            },
          }),
        ),
      };
    },
  )
  .post(
    "/api/v2/agent-pools/:pool_id/authentication-tokens",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const poolId = params["pool_id"] ?? "";
      const pool = await db.query.agentPools.findFirst({ where: eq(agentPools.id, poolId) });
      if (
        pool === undefined ||
        !(await checkOrganizationPermission(
          pool.orgId,
          user?.id,
          tokenOrgId ?? null,
          tokenTeamId ?? null,
          "manage-agent-pools",
        ))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const attrs = getAttrs(body);
      const description =
        typeof attrs["description"] === "string" ? attrs["description"] : `Agent token for ${pool.name}`;
      const resolvedExpiry = await resolveAgentPoolTokenExpiry(attrs, pool.orgId, set);
      if ("error" in resolvedExpiry) return resolvedExpiry.error;
      const expiresAt = resolvedExpiry.expiresAt;
      const rawToken = generateAuthenticationToken("agent");
      const tokenId = newResourceId("atok");
      await db.insert(agentPoolTokens).values({
        id: tokenId,
        agentPoolId: poolId,
        token: hashAuthenticationToken(rawToken),
        description,
        createdAt: Date.now(),
        expiresAt,
        revokedAt: null,
      });
      await auditAgentPoolTokenCreation(tokenId, user?.id, pool.orgId, poolId, description);
      (set as { status: number }).status = 201;
      return {
        data: {
          id: tokenId,
          type: "authentication-tokens",
          attributes: {
            token: rawToken,
            description,
            "created-at": new Date().toISOString(),
            "expired-at": expiresAt !== null ? new Date(expiresAt).toISOString() : null,
          },
        },
      };
    },
  );
