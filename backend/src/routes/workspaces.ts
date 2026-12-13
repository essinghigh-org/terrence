import { azureDevOpsBaseUrl, parseAzureDevOpsRepository } from "../lib/azure-devops";
import { newResourceId } from "../lib/resource-id";
import { currentTokenScopes } from "../lib/request-scope";
import { scopeGrants } from "../lib/token-scopes";
import { Elysia } from "elysia";
import { db, isPostgres, rawQueryAll } from "../db";
import {
  agentPools,
  projects,
  workspaces,
  workspaceTags,
  projectTags,
  workspaceVariables,
  runs,
  configurationVersions,
  remoteStateConsumers,
  dataRetentionPolicies,
  githubAppInstallations,
  oauthClients,
  oauthTokens,
  stateVersions,
  sshKeys,
  type users,
} from "../db/schema";
import { eq, and, asc, desc, count, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import {
  workspaceResource,
  workspaceListResource,
  workspaceOutputResources,
  workspaceVariableResource,
  variableSetVariableResource,
  tagBindingResource,
  type WorkspaceResourcePermissions,
} from "../lib/response";
import {
  CLIENT_ENCRYPTED_STATE_ERROR,
  isClientEncryptedState,
  isEncryptedStateEnvelope,
  isUniqueConstraintError,
  validVariableAttributes,
} from "../lib/validation";
import { variableValueForWrite, variableValueForRead } from "../lib/variable-crypto";
import {
  validateVersion,
  caseInsensitiveLike,
  checkOrgPermission,
  checkOrganizationPermission,
  checkProjectWorkspaceOperation,
  checkWorkspacePermission,
  workspacePermissionSets,
  type WorkspacePermissionSets,
  workspaceAllows,
  findAuthorizedWorkspace,
  findWorkspaceByName,
  findLockedInheritedTagKey,
  parseTagBindings,
  parseStatePayload,
  auditLog,
  strictAuditEnabled,
  lockPrincipal,
  ownsWorkspaceLock,
  ifMatchSatisfied,
  type DeepReadonly,
  type LockPrincipal,
} from "../lib/utils";
import { pageRequest, pagination } from "../lib/pagination";
import {
  applyDataRetentionGarbageCollection,
  promoteIntermediateStateVersion,
  safeDeleteWorkspace,
  deleteWorkspace,
} from "../lib/lifecycle";

import {
  archiveContainsWorkingDir,
  MAX_TRIGGER_PATTERNS,
  MAX_TRIGGER_PATTERN_LENGTH,
  MAX_TRIGGER_PREVIEW_COMPARISONS,
  invalidTriggerPatternIndexes,
  invalidTriggerPrefixIndexes,
  listArchiveMembers,
  MAX_ARCHIVE_METADATA_BYTES,
  normalizeWorkingDirectory,
  readBoundedProcessOutput,
  summarizeTopLevelEntries,
} from "../workspace";
import { authPlugin } from "../auth";
import { agentPoolAllowsWorkspace } from "../lib/agent-pool-scope";
import { ensureDefaultProject, isAutoDestroyDuration, parseSettingOverwrites } from "./projects";
import { cachedOrgByName, cachedOrgById } from "../lib/cached-lookups";
import { isExecutionMode } from "../lib/constants";
import { scheduleExplorerInventory } from "../lib/explorer-inventory";
import { isValidTagsRegex } from "../lib/vcs-repo";
import { workspaceVariableSetPage } from "./varsets";
import { effectiveWorkspaceVariables } from "../lib/effective-variables";

type SetObj = Readonly<{ status?: number | string; headers: Readonly<Record<string, string | number>> }>;

type ParamCtx = Readonly<{
  readonly params: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly user?: DeepReadonly<typeof users.$inferSelect> | null;
  readonly orgId?: string | null;
  readonly teamId?: string | null;
  readonly run?: { runId: string; workspaceId: string; organizationId: string } | null;
  readonly request: Readonly<{
    readonly url: string;
    readonly headers: Readonly<{ get(name: string): string | null }>;
  }>;
  readonly set: SetObj;
}>;

type WsItem = DeepReadonly<typeof workspaces.$inferSelect>;
type TagItem = DeepReadonly<typeof workspaceTags.$inferSelect>;
type VarItem = DeepReadonly<typeof workspaceVariables.$inferSelect>;
type WorkspaceVcsRepo = NonNullable<typeof workspaces.$inferSelect.vcsRepo>;
type ResourceDetails = Readonly<{ module: string; provider: string; "provider-type": string; "updated-at": string }>;
type DependencyGraphNode = Readonly<{ address: string; dependencies: readonly string[]; details?: ResourceDetails }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function addDependencies(dependencies: Set<string>, value: unknown): void {
  if (typeof value === "string") dependencies.add(value);
  if (Array.isArray(value)) {
    for (const item of value) if (typeof item === "string") dependencies.add(item);
  }
}

function stateResourceAddress(resource: Record<string, unknown>, type: string, name: string): string {
  const module = typeof resource["module"] === "string" && resource["module"] !== "" ? `${resource["module"]}.` : "";
  const mode = resource["mode"] === "data" ? "data." : "";
  return `${module}${mode}${type}.${name}`;
}

function dependencyGraphFromState(values: readonly unknown[], updatedAt?: string): readonly DependencyGraphNode[] {
  const resources = new Map<string, { dependencies: Set<string>; details?: ResourceDetails }>();
  const addressLengths = new Set<number>();
  for (const value of values) {
    if (!isRecord(value) || typeof value["type"] !== "string" || typeof value["name"] !== "string") continue;
    const address = stateResourceAddress(value, value["type"], value["name"]);
    const node = resources.get(address) ?? { dependencies: new Set<string>() };
    if (updatedAt !== undefined) node.details = resourceDetails(value, updatedAt);
    addressLengths.add(address.length);
    addDependencies(node.dependencies, value["dependencies"]);
    if (Array.isArray(value["instances"])) {
      for (const instance of value["instances"]) {
        if (isRecord(instance)) addDependencies(node.dependencies, instance["dependencies"]);
      }
    }
    resources.set(address, node);
  }

  // Try the longest address first, stripping attribute and index suffixes.
  // An indexed or missing dependency should never scan every graph node.
  const resolve = (reference: string): string | undefined => {
    if (resources.has(reference)) return reference;
    for (let i = reference.length - 1; i > 0; i -= 1) {
      if ((reference[i] !== "." && reference[i] !== "[") || !addressLengths.has(i)) continue;
      const candidate = reference.slice(0, i);
      if (resources.has(candidate)) return candidate;
    }
    return undefined;
  };
  return Array.from(resources, ([address, node]): DependencyGraphNode => {
    const dependencies = new Set<string>();
    for (const reference of node.dependencies) {
      const dependency = resolve(reference);
      if (dependency !== undefined && dependency !== address) dependencies.add(dependency);
    }
    return {
      address,
      dependencies: [...dependencies],
      ...(node.details === undefined ? {} : { details: node.details }),
    };
  });
}

function resourceProviderName(rObj: Readonly<Record<string, unknown>>): string {
  let provider = "hashicorp/provider";
  if (typeof rObj["provider"] === "string") {
    const match = /provider\["([^"]+)"\]/.exec(rObj["provider"]);
    const providerName = match?.[1];
    if (typeof providerName === "string" && providerName !== "") provider = providerName;
  }
  return provider;
}

function resourceDetails(resource: Record<string, unknown>, updatedAt: string): ResourceDetails {
  return {
    module: typeof resource["module"] === "string" && resource["module"] !== "" ? resource["module"] : "root",
    provider: resourceProviderName(resource),
    "provider-type": typeof resource["type"] === "string" ? resource["type"] : "resource",
    "updated-at": updatedAt,
  };
}

type ResourceState = Readonly<{ id: string; createdAt: number; serial: number; resources: readonly unknown[] }>;

async function workspaceResourceState(workspaceId: string): Promise<ResourceState | undefined | "encrypted"> {
  const state = await db.query.stateVersions.findFirst({
    columns: { id: true, createdAt: true, serial: true, statePayload: true, jsonState: true },
    where: and(
      eq(stateVersions.workspaceId, workspaceId),
      eq(stateVersions.status, "finalized"),
      eq(stateVersions.intermediate, false),
    ),
    orderBy: [desc(stateVersions.serial)],
  });
  if (state === undefined) return undefined;
  // Always check the uploaded state, even if a separate JSON rendering exists.
  // Older versions have only the payload. Reuse its parsed document in that case.
  const raw = parseStatePayload(state.statePayload);
  if (isEncryptedStateEnvelope(raw)) return "encrypted";
  const parsed =
    state.jsonState === null || state.jsonState === state.statePayload ? raw : parseStatePayload(state.jsonState);
  const resources: unknown = parsed?.["resources"];
  return {
    id: state.id,
    serial: state.serial,
    createdAt: state.createdAt,
    resources: Array.isArray(resources) ? resources : [],
  };
}

function workspaceResourcePage(
  state: ResourceState,
  workspaceId: string,
  search: string,
  offset: number,
  size: number,
): { data: Record<string, unknown>[]; total: number } {
  const updatedAt = new Date(state.createdAt).toISOString().slice(0, 10);
  const data: Record<string, unknown>[] = [];
  let total = 0;
  for (const resource of state.resources) {
    if (!isRecord(resource)) continue;
    // With no search, off-page records need only be counted.
    if (search === "" && (total < offset || data.length >= size)) {
      total += 1;
      continue;
    }
    const details = resourceDetails(resource, updatedAt);
    const name = typeof resource["name"] === "string" ? resource["name"] : "unnamed";
    const address = stateResourceAddress(resource, details["provider-type"], name);
    if (
      search !== "" &&
      ![address, details.module, details.provider, details["provider-type"]].some((field): boolean =>
        field.toLowerCase().includes(search),
      )
    )
      continue;
    total += 1;
    if (total <= offset || data.length >= size) continue;
    data.push({
      id: `wsr-${Bun.hash(`${workspaceId}:${address}`).toString(36)}`,
      type: "resources",
      attributes: {
        address,
        name,
        "created-at": updatedAt,
        ...details,
        "modified-by-state-version-id": state.id,
        "name-index": null,
      },
    });
  }
  return { data, total };
}

const MAX_README_BYTES = 256 * 1024;
const README_ARCHIVE_TIMEOUT_MS = 5_000;

// Bound tar output so malformed archives cannot make the API buffer unbounded data.
async function readProcessOutput(
  process: Readonly<{
    exited: Promise<number>;
    stdout: Readonly<ReadableStream<Uint8Array>>;
    kill: (exitCode?: number | NodeJS.Signals) => void;
  }>,
  maxBytes: number,
): Promise<string | null> {
  return readBoundedProcessOutput(process, maxBytes, README_ARCHIVE_TIMEOUT_MS);
}

async function readmeFromArchive(archivePath: string): Promise<string | null> {
  const listing = await readProcessOutput(
    Bun.spawn(["tar", "-tzf", archivePath], { stdout: "pipe", stderr: "ignore" }),
    MAX_ARCHIVE_METADATA_BYTES,
  );
  if (listing === null) return null;
  const member = listing
    .split("\n")
    .map((entry: string): string => entry.trim())
    .find((entry: string): boolean => entry === "README.md" || entry.endsWith("/README.md"));
  if (member === undefined) return null;

  const details = await readProcessOutput(
    Bun.spawn(["tar", "-tvzf", archivePath], { stdout: "pipe", stderr: "ignore" }),
    MAX_ARCHIVE_METADATA_BYTES,
  );
  if (details === null) return null;
  const detail = details.split("\n").find((entry: string): boolean => entry.trimEnd().endsWith(` ${member}`));
  if (detail?.trimStart().charAt(0) !== "-") return null;

  return readProcessOutput(
    Bun.spawn(["tar", "-xOzf", archivePath, "--", member], { stdout: "pipe", stderr: "ignore" }),
    MAX_README_BYTES,
  );
}

type WorkspaceAccess = WorkspaceResourcePermissions & Readonly<{ canReadRuns: boolean }>;

async function resourcePermissions(
  workspace: WsItem,
  userId: string | undefined,
  principalOrgId: string | null,
  teamId: string | null,
): Promise<WorkspaceAccess> {
  // One access-base load for the whole permission matrix instead of one per
  // level (the per-level derivation is pure in-memory afterwards).
  const sets = await workspacePermissionSets(workspace.orgId, userId, principalOrgId, teamId);
  const canManageOrgRunTasks = await checkOrganizationPermission(
    workspace.orgId,
    userId,
    principalOrgId,
    teamId,
    "manage-run-tasks",
  );
  return permissionsForWorkspace(sets, workspace.id, canManageOrgRunTasks);
}

function permissionsForWorkspace(
  sets: WorkspacePermissionSets,
  id: string,
  canManageOrgRunTasks: boolean,
): WorkspaceAccess {
  return {
    canReadRuns: workspaceAllows(sets.runRead, id),
    canPlan: workspaceAllows(sets.plan, id),
    canApply: workspaceAllows(sets.apply, id),
    canLock: workspaceAllows(sets.lock, id),
    canAdmin: workspaceAllows(sets.admin, id),
    canWriteVariables: workspaceAllows(sets.variablesWrite, id),
    canReadVariables: workspaceAllows(sets.variablesRead, id),
    canReadStateVersions: workspaceAllows(sets.stateRead, id),
    canWriteStateVersions: workspaceAllows(sets.stateWrite, id),
    canManageRunTasks: workspaceAllows(sets.runTasks, id) && canManageOrgRunTasks,
  };
}

/** Audit finding 9: single-workspace GETs must honor include=current_run
 * like the list endpoint does. Bounded to one row (newest run for this
 * workspace); undefined when not requested so the relationship stays out. */
async function currentRunForWorkspace(
  workspaceId: string,
  include: string,
): Promise<{ id: string } | null | undefined> {
  const wantsCurrentRun = include
    .split(",")
    .map((value: string): string => value.trim())
    .includes("current_run");
  if (!wantsCurrentRun) return undefined;
  const latest = await db.query.runs.findFirst({
    where: eq(runs.workspaceId, workspaceId),
    orderBy: [desc(runs.createdAt), asc(runs.id)],
    columns: { id: true },
  });
  return latest === undefined ? null : { id: latest.id };
}

async function workspaceDetail(
  ws: WsItem,
  org: Readonly<{ name: string; defaultIacBinary: string | null }> | undefined,
  actor: ActorScope,
  url: string,
): Promise<{ data: Record<string, unknown>; included?: Record<string, unknown>[] }> {
  const include = new URL(url).searchParams.get("include") ?? "";
  const access = await resourcePermissions(ws, actor.actorId, actor.actorOrgId, actor.actorTeamId);
  const currentRun = access.canReadRuns ? await currentRunForWorkspace(ws.id, include) : undefined;
  const data = await workspaceResource(ws, org?.defaultIacBinary, access, {
    orgName: org?.name ?? null,
    ...(currentRun === undefined ? {} : { currentRun }),
  });
  return maybeAttachOutputs(data, ws, include);
}

function parseLockReason(body: unknown): Readonly<{ reason: string | null; error: string | null }> {
  if (body === undefined || body === null) return { reason: null, error: null };
  if (typeof body !== "object" || Array.isArray(body)) return { reason: null, error: "Lock reason must be a string" };
  const { attributes } = updateBodySections(body);
  const value = (body as Record<string, unknown>)["reason"] ?? attributes["reason"];
  if (value === undefined || value === null) return { reason: null, error: null };
  if (typeof value !== "string") return { reason: null, error: "Lock reason must be a string" };
  const reason = value.trim();
  if (reason.length > 300) return { reason: null, error: "Lock reason must be at most 300 characters" };
  return { reason: reason === "" ? null : reason, error: null };
}

function resolveVcsIdentifier(
  raw: Readonly<Record<string, unknown>>,
  existing: DeepReadonly<WorkspaceVcsRepo> | undefined,
): { identifier: string } | { error: string } {
  const identifierValue = raw["identifier"];
  const identifier =
    identifierValue === undefined
      ? (existing?.identifier ?? "")
      : typeof identifierValue === "string"
        ? identifierValue.trim()
        : "";
  if (identifier === "") return { error: "Repository identifier is required" };
  return { identifier };
}

function resolveVcsCredential(
  raw: Readonly<Record<string, unknown>>,
  existing: DeepReadonly<WorkspaceVcsRepo> | undefined,
  dashedKey: string,
  field: "githubAppInstallationId" | "oauthTokenId",
): { id: string | undefined } | { error: string } {
  const value = Object.hasOwn(raw, dashedKey) ? raw[dashedKey] : raw[field];
  if (value !== undefined && value !== null && typeof value !== "string") {
    return { error: `${dashedKey} must be a string or null` };
  }
  return { id: value === null ? undefined : typeof value === "string" ? value.trim() : existing?.[field] };
}

function checkVcsCredentialPair(installationId: string | undefined, oauthTokenId: string | undefined): string | null {
  if (installationId !== undefined && installationId !== "" && oauthTokenId !== undefined && oauthTokenId !== "") {
    return "A vcs-repo may contain either a GitHub App installation or an OAuth token, not both";
  }
  if ((installationId === undefined || installationId === "") && (oauthTokenId === undefined || oauthTokenId === "")) {
    return "A GitHub App installation or OAuth token is required";
  }
  return null;
}

async function checkVcsInstallation(
  database: typeof db,
  installationId: string | undefined,
  orgId: string,
): Promise<string | null> {
  if (installationId === undefined || installationId === "") return null;
  const installation = await database.query.githubAppInstallations.findFirst({
    where: and(eq(githubAppInstallations.id, installationId), eq(githubAppInstallations.orgId, orgId)),
  });
  if (installation === undefined) return "GitHub App installation is not registered in this organization";
  return null;
}

async function checkVcsOauthToken(
  database: typeof db,
  oauthTokenId: string | undefined,
  orgId: string,
  repository: Readonly<{ identifier: string; ingressSubmodules: unknown }>,
): Promise<string | null> {
  if (oauthTokenId === undefined || oauthTokenId === "") return null;
  let token = await database.query.oauthTokens.findFirst({ where: eq(oauthTokens.id, oauthTokenId) });
  if (token !== undefined && isPostgres) {
    const execute = (database as unknown as { execute: (query: unknown) => Promise<unknown> }).execute.bind(database);
    // Match deletion's client-before-token lock order, then re-read after
    // waiting so a delete that won the race cannot leave a JSON reference.
    await execute(sql`SELECT id FROM oauth_clients WHERE id = ${token.oauthClientId} FOR KEY SHARE`);
    await execute(sql`SELECT id FROM oauth_tokens WHERE id = ${oauthTokenId} FOR KEY SHARE`);
    token = await database.query.oauthTokens.findFirst({ where: eq(oauthTokens.id, oauthTokenId) });
  }
  const client =
    token === undefined
      ? undefined
      : await database.query.oauthClients.findFirst({
          where: and(eq(oauthClients.id, token.oauthClientId), eq(oauthClients.orgId, orgId)),
        });
  if (client === undefined) return "OAuth token is not registered in this organization";
  return azureDevOpsWorkspaceSourceError(client, repository);
}

function azureDevOpsWorkspaceSourceError(
  client: Readonly<typeof oauthClients.$inferSelect>,
  repository: Readonly<{ identifier: string; ingressSubmodules: unknown }>,
): string | null {
  if (client.serviceProvider !== "ado_services") return null;
  if (
    azureDevOpsBaseUrl(client.adoOrgName, client.apiUrl) === undefined ||
    azureDevOpsBaseUrl(client.adoOrgName, client.httpUrl) === undefined ||
    parseAzureDevOpsRepository(repository.identifier, client.adoOrgName ?? "") === undefined
  )
    return "Azure DevOps repository identifier must match the connection organization (organization/project/_git/repository)";
  return null;
}

function resolveVcsTagsRegex(
  raw: Readonly<Record<string, unknown>>,
  existing: DeepReadonly<WorkspaceVcsRepo> | undefined,
): { tagsRegex: string | undefined } | { error: string } {
  const tagsRegexValue = raw["tags-regex"] ?? raw["tagsRegex"];
  if (tagsRegexValue !== undefined && tagsRegexValue !== null && typeof tagsRegexValue !== "string") {
    return { error: "tags-regex must be a string or null" };
  }
  const tagsRegex =
    tagsRegexValue === null ? undefined : typeof tagsRegexValue === "string" ? tagsRegexValue : existing?.tagsRegex;
  if (tagsRegex === undefined) return { tagsRegex };
  if (tagsRegex.length > 256) return { error: "tags-regex must be at most 256 characters" };
  if (!isValidTagsRegex(tagsRegex)) return { error: "tags-regex must be a valid, non-pathological regular expression" };
  return { tagsRegex };
}

function validateVcsBranchField(branchValue: unknown): string | null {
  if (branchValue !== undefined && branchValue !== null && typeof branchValue !== "string") {
    return "branch must be a string or null";
  }
  return null;
}

function validateVcsIngressField(ingressValue: unknown): string | null {
  if (ingressValue !== undefined && typeof ingressValue !== "boolean") {
    return "ingress-submodules must be a boolean";
  }
  return null;
}

function assembleVcsRepoValue(
  args: Readonly<{
    identifier: string;
    branchValue: unknown;
    ingressValue: unknown;
    oauthTokenId: string | undefined;
    installationId: string | undefined;
    tagsRegex: string | undefined;
    existing: DeepReadonly<WorkspaceVcsRepo> | undefined;
  }>,
): WorkspaceVcsRepo {
  const value: WorkspaceVcsRepo = { identifier: args.identifier };
  const branch =
    args.branchValue === null
      ? undefined
      : typeof args.branchValue === "string"
        ? args.branchValue
        : args.existing?.branch;
  const ingressSubmodules =
    typeof args.ingressValue === "boolean" ? args.ingressValue : args.existing?.ingressSubmodules;
  if (branch !== undefined) value.branch = branch;
  if (args.oauthTokenId !== undefined && args.oauthTokenId !== "") value.oauthTokenId = args.oauthTokenId;
  if (args.installationId !== undefined && args.installationId !== "")
    value.githubAppInstallationId = args.installationId;
  if (ingressSubmodules !== undefined) value.ingressSubmodules = ingressSubmodules;
  if (args.tagsRegex !== undefined) value.tagsRegex = args.tagsRegex;
  const cloneUrl: unknown = args.existing?.cloneUrl;
  if (typeof cloneUrl === "string") value.cloneUrl = cloneUrl;
  return value;
}

function effectiveVcsIngress(
  raw: Readonly<Record<string, unknown>>,
  existing: DeepReadonly<WorkspaceVcsRepo> | undefined,
): unknown {
  return raw["ingress-submodules"] ?? raw["ingressSubmodules"] ?? existing?.ingressSubmodules;
}

async function normalizeVcsRepo(
  input: unknown,
  orgId: string,
  existing?: DeepReadonly<WorkspaceVcsRepo>,
  database: typeof db = db,
): Promise<Readonly<{ value: WorkspaceVcsRepo | null }> | Readonly<{ error: string }>> {
  if (input === null) return { value: null };
  if (typeof input !== "object") return { error: "vcs-repo must be an object or null" };
  const raw = input as Record<string, unknown>;

  const identifier = resolveVcsIdentifier(raw, existing);
  if ("error" in identifier) return identifier;
  const installation = resolveVcsCredential(raw, existing, "github-app-installation-id", "githubAppInstallationId");
  if ("error" in installation) return installation;
  const oauth = resolveVcsCredential(raw, existing, "oauth-token-id", "oauthTokenId");
  if ("error" in oauth) return oauth;
  const pairError = checkVcsCredentialPair(installation.id, oauth.id);
  if (pairError !== null) return { error: pairError };
  const installationError = await checkVcsInstallation(database, installation.id, orgId);
  if (installationError !== null) return { error: installationError };
  const oauthError = await checkVcsOauthToken(database, oauth.id, orgId, {
    identifier: identifier.identifier,
    ingressSubmodules: effectiveVcsIngress(raw, existing),
  });
  if (oauthError !== null) return { error: oauthError };

  const branchValue = raw["branch"];
  const branchError = validateVcsBranchField(branchValue);
  if (branchError !== null) return { error: branchError };
  const tags = resolveVcsTagsRegex(raw, existing);
  if ("error" in tags) return tags;
  const ingressValue = raw["ingress-submodules"] ?? raw["ingressSubmodules"];
  const ingressError = validateVcsIngressField(ingressValue);
  if (ingressError !== null) return { error: ingressError };

  return {
    value: assembleVcsRepoValue({
      identifier: identifier.identifier,
      branchValue,
      ingressValue,
      oauthTokenId: oauth.id,
      installationId: installation.id,
      tagsRegex: tags.tagsRegex,
      existing,
    }),
  };
}

// Attach the workspace's latest state outputs (type "workspace-outputs") to a
// workspace resource when the caller requests ?include=outputs (go-tfe's
// tfe_outputs data source). Returns the enriched resource plus included docs.
// Ordinary workspace readers can request non-sensitive outputs (go-tfe).
// Fine-grained tokens also need the state read grant.
async function maybeAttachOutputs(
  data: Record<string, unknown>,
  workspace: WsItem,
  includeParam: string,
): Promise<{ data: Record<string, unknown>; included?: Record<string, unknown>[] }> {
  const includes = includeParam.split(",").map((s): string => s.trim());
  if (!includes.includes("outputs")) return { data };
  const scopes = currentTokenScopes();
  if (scopes !== null && !scopeGrants(scopes, "state:read")) return { data };
  const sv = await db.query.stateVersions.findFirst({
    where: and(
      eq(stateVersions.workspaceId, workspace.id),
      eq(stateVersions.status, "finalized"),
      eq(stateVersions.intermediate, false),
    ),
    orderBy: [desc(stateVersions.serial)],
  });
  if (sv === undefined) return { data };
  if (isClientEncryptedState(sv.statePayload)) {
    return {
      data: {
        ...data,
        relationships: {
          ...(data["relationships"] as Record<string, unknown>),
          outputs: { data: null, meta: { "unavailable-reason": CLIENT_ENCRYPTED_STATE_ERROR } },
        },
      },
    };
  }
  const outputs = workspaceOutputResources(sv);
  const dataWithRels = data as { relationships?: Record<string, unknown> };
  dataWithRels.relationships = {
    ...(dataWithRels.relationships ?? {}),
    outputs: {
      data: outputs.map(
        (o: Record<string, unknown>): Record<string, string> => ({ id: String(o["id"]), type: "workspace-outputs" }),
      ),
      links: { related: `/api/v2/workspaces/${workspace.id}/current-state-version-outputs` },
    },
  };
  return { data: dataWithRels, included: outputs };
}

function isRelationshipIdentifier(value: unknown, expectedType: string): value is { id: string; type: string } {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Record<string, unknown>)["id"] === "string" &&
    (value as Record<string, unknown>)["id"] !== "" &&
    (value as Record<string, unknown>)["type"] === expectedType
  );
}

async function validatedRemoteStateConsumerIds(
  workspaceId: string,
  orgId: string,
  items: readonly unknown[],
): Promise<string[] | null> {
  const ids: string[] = [];
  for (const item of items) {
    if (!isRelationshipIdentifier(item, "workspaces")) return null;
    ids.push(item.id);
  }
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return [];
  const candidates = await db.query.workspaces.findMany({
    where: inArray(workspaces.id, uniqueIds),
    columns: { id: true, orgId: true },
  });
  const byId = new Map(
    candidates.map((candidate): [string, Readonly<{ id: string; orgId: string }>] => [candidate.id, candidate]),
  );
  return uniqueIds.every((id): boolean => id !== workspaceId && byId.get(id)?.orgId === orgId) ? uniqueIds : null;
}
type LatestRunRow = Readonly<
  Pick<typeof runs.$inferSelect, "id" | "workspaceId" | "status" | "message" | "isDestroy" | "createdAt" | "autoApply">
>;

function csvParam(searchParams: URLSearchParams, name: string): string[] {
  return [...new Set(searchParams.get(name)?.split(",").filter(Boolean) ?? [])];
}

function workspaceListOptions(
  searchParams: URLSearchParams,
):
  | { order: SQL[]; locked: string | null; includeSummary: boolean; includeCurrentRun: boolean; namesOnly: boolean }
  | { error: string } {
  const sort = searchParams.get("sort") ?? "name";
  const locked = searchParams.get("filter[locked]");
  if (!["name", "-name"].includes(sort) || (locked !== null && locked !== "true" && locked !== "false")) {
    return { error: "sort must be name or -name; filter[locked] must be true or false." };
  }
  const include = (searchParams.get("include") ?? "").split(",").map((value) => value.trim());
  return {
    order: [sort === "-name" ? desc(workspaces.name) : asc(workspaces.name), asc(workspaces.id)],
    locked,
    includeSummary: include.includes("workspace_summary"),
    includeCurrentRun: include.includes("current_run"),
    namesOnly: searchParams.get("fields[workspaces]") === "name" && !searchParams.has("include"),
  };
}

// Picker requests need only identity. Use the same visibility, filters and
// order as full workspace pages without hydrating settings or related rows.
async function workspaceNames(
  request: ParamCtx["request"],
  where: SQL | undefined,
  order: SQL[],
): Promise<Record<string, unknown>> {
  const { number, size } = pageRequest(request);
  const [rows, counts] = await Promise.all([
    db
      .select({ id: workspaces.id, name: workspaces.name })
      .from(workspaces)
      .where(where)
      .orderBy(...order)
      .limit(size)
      .offset((number - 1) * size),
    db.select({ total: count() }).from(workspaces).where(where),
  ]);
  return {
    data: rows.map(({ id, name }) => ({
      id,
      type: "workspaces",
      attributes: { name },
      links: { self: `/api/v2/workspaces/${id}` },
    })),
    ...pagination(request, number, size, counts[0]?.total ?? 0),
  };
}

function collectListTextFilters(searchParams: URLSearchParams): SQL[] {
  const found: SQL[] = [];
  const query = searchParams.get("search[query]")?.trim();
  if (query !== undefined && query !== "") {
    // An escaped literal substring matches the same names/tags as the list UI.
    const pattern = `%${query.replace(/[!%_]/g, "!$&")}%`;
    const match = isPostgres ? sql`ILIKE` : sql`LIKE`;
    found.push(sql`(${workspaces.name} ${match} ${pattern} ESCAPE '!'
      OR EXISTS (SELECT 1 FROM workspace_tags WHERE workspace_id = ${workspaces.id}
        AND key ${match} ${pattern} ESCAPE '!'))`);
  }
  const search = searchParams.get("search[name]")?.trim() ?? searchParams.get("q")?.trim();
  if (search !== undefined && search !== "") found.push(caseInsensitiveLike(workspaces.name, `%${search}%`));
  return found;
}

// The unique (workspace_id, key) index lets the database test one workspace
// at a time. Never materialize every matching workspace ID across tenants.
function collectListTagFilters(searchParams: URLSearchParams): SQL[] {
  const found: SQL[] = [];
  const tags = csvParam(searchParams, "search[tags]");
  if (tags.length > 0) {
    found.push(sql`(SELECT COUNT(*) FROM workspace_tags WHERE workspace_id = ${workspaces.id}
      AND ${inArray(workspaceTags.key, tags)}) = ${tags.length}`);
  }
  const excludeTags = csvParam(searchParams, "search[exclude-tags]");
  if (excludeTags.length > 0) {
    found.push(sql`NOT EXISTS (SELECT 1 FROM workspace_tags WHERE workspace_id = ${workspaces.id}
      AND ${inArray(workspaceTags.key, excludeTags)})`);
  }
  const projectIds = csvParam(searchParams, "filter[project][id]");
  if (projectIds.length > 0) found.push(inArray(workspaces.projectId, projectIds));

  const tagged = new Map<number, { key?: string; value?: string }>();
  for (const [name, value] of searchParams) {
    const match = /^filter\[tagged\]\[(\d+)\]\[(key|value)\]$/.exec(name);
    if (match === null) continue;
    const index = Number(match[1]);
    const field = match[2];
    if (!Number.isSafeInteger(index) || (field !== "key" && field !== "value")) continue;
    tagged.set(index, { ...tagged.get(index), [field]: value });
  }
  for (const { key, value } of tagged.values()) {
    if (key === undefined || key === "" || value === undefined) continue;
    found.push(sql`EXISTS (SELECT 1 FROM workspace_tags WHERE workspace_id = ${workspaces.id}
      AND key = ${key} AND COALESCE(value, '') = ${value})`);
  }
  return found;
}

// A single tie-break rule for filtering, summary and inclusion. The ordered
// lookup can stop at the newest timestamp instead of ranking the entire history.
function latestRunField(field: "status" | "id"): SQL<string | null> {
  return sql<string | null>`(SELECT ${sql.identifier(field)} FROM runs WHERE workspace_id = ${workspaces.id}
      ORDER BY created_at DESC, id ASC LIMIT 1)`;
}

// A workspace grant can be broader than a run grant. Apply the same
// visibility to summary groups and status filters as to included resources.
function visibleRunStatus({ read, runRead }: WorkspacePermissionSets): SQL<string | null> {
  if (runRead === null || (read !== null && [...read].every((id) => runRead.has(id)))) return latestRunField("status");
  if (runRead.size === 0) return sql`NULL`;
  return sql`CASE WHEN ${inArray(workspaces.id, [...runRead])} THEN ${latestRunField("status")} END`;
}

function listFilters(params: URLSearchParams, locked: string | null, status: SQL<string | null>): SQL[] {
  const filters = [...collectListTextFilters(params), ...collectListTagFilters(params)];
  if (locked !== null) filters.push(eq(workspaces.locked, locked === "true"));
  const statuses = csvParam(params, "filter[current-run][status]");
  if (statuses.length > 0) filters.push(inArray(status, statuses));
  return filters;
}

// Project only already-authorized JSON:API fields. Request keys never
// select database columns, and unknown fields cannot expose storage details.
function listFieldset(
  params: URLSearchParams,
  type: "workspaces" | "runs",
): (resource: Record<string, unknown>) => Record<string, unknown> {
  const raw = params.get(`fields[${type}]`);
  if (raw === null) return (resource) => resource;
  const names = new Set(raw.split(",").map((name) => name.trim()));
  return (resource) => {
    const { attributes, relationships, ...result } = resource;
    for (const [key, values] of [
      ["attributes", attributes],
      ["relationships", relationships],
    ] as const) {
      if (!isRecord(values)) continue;
      const selected = Object.entries(values).filter(([name]) => names.has(name));
      if (selected.length > 0) result[key] = Object.fromEntries(selected);
    }
    return result;
  };
}

function includedRun(run: LatestRunRow): Record<string, unknown> {
  return {
    id: run.id,
    type: "runs",
    attributes: {
      status: run.status,
      message: run.message,
      "created-at": new Date(run.createdAt).toISOString(),
      "is-destroy": run.isDestroy === true,
      "auto-apply": run.autoApply === true,
    },
    relationships: { workspace: { data: { id: run.workspaceId, type: "workspaces" } } },
  };
}

async function loadWorkspaceListPageData(
  ids: string[],
  runWorkspaceIds: string[],
): Promise<{
  latestRunRows: LatestRunRow[];
  tagNames: ReadonlyMap<string, readonly string[]>;
}> {
  const tagNames = new Map<string, string[]>();
  if (ids.length === 0) return { latestRunRows: [], tagNames };
  const [tags, latestRunRows] = await Promise.all([
    db.query.workspaceTags.findMany({
      where: inArray(workspaceTags.workspaceId, ids),
      columns: { workspaceId: true, key: true },
      orderBy: [asc(workspaceTags.key)],
    }),
    runWorkspaceIds.length > 0
      ? db
          .select({
            id: runs.id,
            workspaceId: runs.workspaceId,
            status: runs.status,
            message: runs.message,
            isDestroy: runs.isDestroy,
            createdAt: runs.createdAt,
            autoApply: runs.autoApply,
          })
          .from(workspaces)
          .innerJoin(runs, eq(runs.id, latestRunField("id")))
          .where(inArray(workspaces.id, runWorkspaceIds))
          .orderBy(asc(runs.workspaceId))
      : [],
  ]);
  for (const tag of tags) {
    const list = tagNames.get(tag.workspaceId) ?? [];
    list.push(tag.key);
    tagNames.set(tag.workspaceId, list);
  }
  return { latestRunRows, tagNames };
}

function summarizeWorkspaceList(
  summaryRows: readonly { locked: boolean | number; status: string | null; total: number | string }[],
): { total: number; locked: number; "run-statuses": Record<string, number> } {
  const summary = { total: 0, locked: 0, "run-statuses": {} as Record<string, number> };
  for (const row of summaryRows) {
    const total = Number(row.total);
    summary.total += total;
    if (row.locked === true || row.locked === 1) summary.locked += total;
    if (row.status !== null) summary["run-statuses"][row.status] = (summary["run-statuses"][row.status] ?? 0) + total;
  }
  return summary;
}

export const workspaceRoutes = new Elysia({ name: "workspaces" })
  .use(authPlugin)
  // --- Organization Workspaces ---
  .get(
    "/api/v2/organizations/:org_name/workspaces",
    async ({ params, user, orgId: principalOrgId, teamId, request, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (org === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const actor = actorScope(user, principalOrgId, teamId);
      if (!(await checkOrgPermission(actor.actorId, org.id, "member", actor.actorOrgId, actor.actorTeamId))) {
        (set as { status: number }).status = 403;
        return { errors: [{ status: "403", title: "Forbidden" }] };
      }
      const searchParams = new URL(request.url).searchParams;
      const options = workspaceListOptions(searchParams);
      if ("error" in options) return failWorkspaceUpdate(set, 400, options.error);
      const { order, includeSummary, includeCurrentRun } = options;
      const permSets = await workspacePermissionSets(org.id, actor.actorId, actor.actorOrgId, actor.actorTeamId);
      const authorizedWhere = and(
        eq(workspaces.orgId, org.id),
        permSets.read === null ? undefined : inArray(workspaces.id, [...permSets.read]),
      );
      const status = visibleRunStatus(permSets);
      const conditions = listFilters(searchParams, options.locked, status);
      const where = and(authorizedWhere, ...conditions);
      if (options.namesOnly) return workspaceNames(request, where, order);
      const { number, size } = pageRequest(request);
      const workspaceFields = listFieldset(searchParams, "workspaces");
      const runFields = listFieldset(searchParams, "runs");
      const [wsList, countRows, summaryRows] = await Promise.all([
        db
          .select({
            workspace: workspaces,
            retention: {
              id: dataRetentionPolicies.id,
              deleteOlderThanNDays: dataRetentionPolicies.deleteOlderThanNDays,
            },
          })
          .from(workspaces)
          .leftJoin(dataRetentionPolicies, eq(workspaces.id, dataRetentionPolicies.workspaceId))
          .where(where)
          .orderBy(...order)
          .limit(size)
          .offset((number - 1) * size),
        // Without filters the authorized summary already contains the total.
        includeSummary && conditions.length === 0 ? [] : db.select({ total: count() }).from(workspaces).where(where),
        includeSummary
          ? rawQueryAll<{ locked: boolean | number; status: string | null; total: number | string }>(sql`
            SELECT locked, status, COUNT(*) AS total FROM (
              SELECT ${workspaces.locked} AS locked, ${status} AS status
              FROM workspaces WHERE ${authorizedWhere}
            ) AS visible_workspaces GROUP BY locked, status
          `)
          : Promise.resolve([]),
      ]);
      const summary = summarizeWorkspaceList(summaryRows);
      const totalCount = countRows[0]?.total ?? summary.total;
      const ids = wsList.map(({ workspace }) => workspace.id);
      const runWorkspaceIds = includeCurrentRun ? ids.filter((id) => workspaceAllows(permSets.runRead, id)) : [];
      const [canManageOrgRunTasks, { latestRunRows, tagNames }] = await Promise.all([
        checkOrganizationPermission(org.id, actor.actorId, actor.actorOrgId, actor.actorTeamId, "manage-run-tasks"),
        loadWorkspaceListPageData(ids, runWorkspaceIds),
      ]);
      const currentRuns = new Map(latestRunRows.map((run) => [run.workspaceId, run] as const));
      const data = wsList.map(({ workspace, retention }) =>
        workspaceFields(
          workspaceListResource(
            workspace,
            org.defaultIacBinary,
            permissionsForWorkspace(permSets, workspace.id, canManageOrgRunTasks),
            {
              orgName: org.name,
              tagNames: tagNames.get(workspace.id) ?? [],
              retention,
              ...(includeCurrentRun && workspaceAllows(permSets.runRead, workspace.id)
                ? { currentRun: currentRuns.get(workspace.id) ?? null }
                : {}),
            },
          ),
        ),
      );
      const page = pagination(request, number, size, totalCount);
      return {
        data,
        ...(includeCurrentRun ? { included: latestRunRows.map((run) => runFields(includedRun(run))) } : {}),
        ...page,
        meta: { ...page.meta, ...(includeSummary ? { "workspace-summary": summary } : {}) },
      };
    },
  )
  .post(
    "/api/v2/organizations/:org_name/workspaces",
    async ({ params, body, user, orgId: principalOrgId, teamId, request, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (org === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const actor = actorScope(user, principalOrgId, teamId);
      const parsed = parseWorkspaceUpdateBody(body);
      const attributes = parsed.attributes;
      const preambleError = validateCreatePreamble(attributes);
      if (preambleError !== null) return failWorkspaceUpdate(set, 422, preambleError);
      const fieldTypesError = validateCreateFieldTypes(attributes, parsed.executionMode);
      if (fieldTypesError !== null) return failWorkspaceUpdate(set, 422, fieldTypesError);
      const project = await resolveAuthorizedCreateProject(parsed.rels, org.id, actor);
      if ("error" in project) {
        return project.status === 403
          ? failWorkspaceUpdate(set, 403, project.error)
          : failWorkspaceUpdate(set, 422, project.error);
      }
      const nameResult = await resolveCreateNameAndDup(parsed, org.id);
      if ("error" in nameResult) return failWorkspaceUpdate(set, nameResult.status, nameResult.error);
      const workingDirAndTags = await resolveCreateWorkingDirAndTags(attributes, parsed.rels);
      if ("error" in workingDirAndTags) return failWorkspaceUpdate(set, 422, workingDirAndTags.error);
      const id = newResourceId("ws");
      const execution = await resolveCreateExecutionChain({
        project: project.project,
        orgId: org.id,
        rawSettingOverwrites: attributes["setting-overwrites"],
        executionMode: parsed.executionMode,
        rawAgentPoolId: parsed.rawAgentPoolId,
        workspaceId: id,
      });
      if ("error" in execution) return failWorkspaceUpdate(set, 422, execution.error);
      const durationError = validateCreateDuration(attributes);
      if (durationError !== null) return failWorkspaceUpdate(set, 422, durationError);
      // Boundary narrowing: validateCreatePreamble/validateCreateDuration
      // already rejected non-string ownership and duration values.
      const autoDestroyDuration = attributes["auto-destroy-activity-duration"] as string | null | undefined;
      const ownedById = attributes["owned-by-id"] as string | null | undefined;
      const contactEmail = attributes["contact-email"] as string | null | undefined;
      const inheritsProjectAutoDestroy = autoDestroyDuration === undefined;
      const lockedTagKey = await findLockedInheritedTagKey(
        org.id,
        execution.project.id,
        tagBindingKeys(workingDirAndTags.tagBindings),
      );
      if (lockedTagKey !== undefined)
        return failWorkspaceUpdate(set, 422, `Tag key "${lockedTagKey}" cannot override its inherited project tag`);
      const row = buildWorkspaceCreateRow({
        attributes,
        id,
        orgId: org.id,
        name: nameResult.name,
        project: execution.project,
        mode: execution.mode,
        poolId: execution.poolId,
        settingOverwrites: execution.settingOverwrites,
        dir: workingDirAndTags.dir,
        inheritsProjectAutoDestroy,
        autoDestroyDuration,
        ownedById,
        contactEmail,
        terraformVersionHeader: request.headers.get("terraform-version"),
        orgDefaultIacBinary: org.defaultIacBinary,
      });
      const vcsError = await db.transaction(
        async (tx): Promise<string | null> =>
          insertWorkspaceTx(tx, {
            row,
            vcsRepo: attributes["vcs-repo"],
            orgId: org.id,
            workspaceId: id,
            tagBindings: workingDirAndTags.tagBindings,
          }),
      );
      if (vcsError !== null) return failWorkspaceUpdate(set, 422, vcsError);
      const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.id, id) });
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      scheduleExplorerInventory(ws.id);
      await auditLog("create", "workspaces", id, actor.actorId ?? null, org.id, {
        name: ws.name,
        projectId: ws.projectId,
      });
      (set as { status: number }).status = 201;
      return {
        data: await workspaceResource(
          ws,
          org.defaultIacBinary,
          await resourcePermissions(ws, actor.actorId, actor.actorOrgId, actor.actorTeamId),
          { orgName: org.name },
        ),
      };
    },
  )
  .get(
    "/api/v2/organizations/:org_name/workspaces/:workspace_name",
    async ({ params, user, orgId: principalOrgId, teamId, run, request, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const workspaceName = params["workspace_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (org === undefined) return failWorkspaceUpdate(set, 404);
      const actor = actorScope(user, principalOrgId, teamId);
      const ws = await db.query.workspaces.findFirst({
        where: and(eq(workspaces.orgId, org.id), eq(workspaces.name, workspaceName)),
      });
      if (ws === undefined) return failWorkspaceUpdate(set, 404);
      const runScoped = run !== undefined && run !== null && run.workspaceId === ws.id;
      if (
        !runScoped &&
        !(await checkWorkspacePermission(ws, actor.actorId, actor.actorOrgId, actor.actorTeamId, "read"))
      )
        return failWorkspaceUpdate(set, 404);
      return workspaceDetail(ws, org, actor, request.url);
    },
  )
  .patch(
    "/api/v2/organizations/:org_name/workspaces/:workspace_name",
    async ({ params, body, user, orgId: principalOrgId, teamId, request, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const workspaceName = params["workspace_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (org === undefined) return failWorkspaceUpdate(set, 404);
      const actor = actorScope(user, principalOrgId, teamId);
      const ws = await findNamedWorkspace(org.id, workspaceName, actor);
      if (ws === undefined) return failWorkspaceUpdate(set, 404);
      if (!(await checkWorkspacePermission(ws, actor.actorId, actor.actorOrgId, actor.actorTeamId, "admin")))
        return failWorkspaceUpdate(set, 403);
      const ifMatchFailure = await workspaceIfMatchFailure(request, ws, org, actor, set);
      if (ifMatchFailure !== null) return ifMatchFailure;
      return updateWorkspaceResponse(
        ws,
        org.defaultIacBinary,
        { userId: actor.actorId, principalOrgId: actor.actorOrgId, teamId: actor.actorTeamId },
        body,
        set,
        org.name,
      );
    },
  )
  .delete(
    "/api/v2/organizations/:org_name/workspaces/:workspace_name",
    async ({ params, user, orgId: principalOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const workspaceName = params["workspace_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (org === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const ws = await db.query.workspaces.findFirst({
        where: and(eq(workspaces.orgId, org.id), eq(workspaces.name, workspaceName)),
      });
      if (
        ws === undefined ||
        !(await checkWorkspacePermission(ws, user?.id, principalOrgId ?? null, teamId ?? null, "read"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (!(await checkWorkspacePermission(ws, user?.id, principalOrgId ?? null, teamId ?? null, "admin"))) {
        (set as { status: number }).status = 403;
        return { errors: [{ status: "403", title: "Forbidden" }] };
      }
      await deleteWorkspace(ws.id);
      (set as { status: number }).status = 204;
      return new Response(null, { status: 204 });
    },
  )
  .post(
    "/api/v2/organizations/:org_name/workspaces/:workspace_name/actions/safe-delete",
    async ({ params, user, orgId: principalOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const workspaceName = params["workspace_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (org === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const ws = await db.query.workspaces.findFirst({
        where: and(eq(workspaces.orgId, org.id), eq(workspaces.name, workspaceName)),
      });
      if (
        ws === undefined ||
        !(await checkWorkspacePermission(ws, user?.id, principalOrgId ?? null, teamId ?? null, "read"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (!(await checkWorkspacePermission(ws, user?.id, principalOrgId ?? null, teamId ?? null, "admin"))) {
        (set as { status: number }).status = 403;
        return { errors: [{ status: "403", title: "Forbidden" }] };
      }
      const ok = await safeDeleteWorkspace(ws.id);
      if (!ok) {
        (set as { status: number }).status = 409;
        return { errors: [{ status: "409", title: "Conflict", detail: "Workspace contains managed resources" }] };
      }
      (set as { status: number }).status = 204;
      return new Response(null, { status: 204 });
    },
  )
  .get(
    "/api/v2/workspaces/:workspace_id",
    async ({ params, user, orgId: principalOrgId, teamId, run, request, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const actor = actorScope(user, principalOrgId, teamId);
      const runScoped = run !== undefined && run !== null && run.workspaceId === workspaceId;
      const ws = runScoped
        ? await db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) })
        : await findAuthorizedWorkspace(workspaceId, actor.actorId, actor.actorOrgId, actor.actorTeamId);
      if (ws === undefined) return failWorkspaceUpdate(set, 404);
      const org = await cachedOrgById(ws.orgId);
      return workspaceDetail(ws, org, actor, request.url);
    },
  )
  .get(
    "/api/v2/workspaces/:workspace_id/resources",
    async ({ params, user, orgId: principalOrgId, teamId, request, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const actor = actorScope(user, principalOrgId, teamId);
      const ws = await findAuthorizedWorkspace(
        workspaceId,
        actor.actorId,
        actor.actorOrgId,
        actor.actorTeamId,
        "state-read",
      );
      if (ws === undefined) return failWorkspaceUpdate(set, 404);
      const state = await workspaceResourceState(ws.id);
      if (state === "encrypted") {
        (set as { status: number }).status = 422;
        return {
          errors: [{ status: "422", title: "Unsupported state representation", detail: CLIENT_ENCRYPTED_STATE_ERROR }],
        };
      }
      const { number, size } = pageRequest(request);
      if (state === undefined) return { data: [], ...pagination(request, number, size, 0) };
      const search = new URL(request.url).searchParams.get("search")?.trim().toLowerCase() ?? "";
      const { data, total } = workspaceResourcePage(state, ws.id, search, (number - 1) * size, size);
      return { data, ...pagination(request, number, size, total) };
    },
  )
  .get(
    "/api/v2/workspaces/:workspace_id/dependency-graph",
    async ({ params, user, orgId: principalOrgId, teamId, request, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(
        workspaceId,
        user?.id,
        principalOrgId ?? null,
        teamId ?? null,
        "state-read",
      );
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const state = await workspaceResourceState(ws.id);
      if (state === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (state === "encrypted") {
        (set as { status: number }).status = 422;
        return {
          errors: [{ status: "422", title: "Unsupported state representation", detail: CLIENT_ENCRYPTED_STATE_ERROR }],
        };
      }
      const includeDetails =
        new URL(request.url).searchParams.get("include")?.split(",").includes("resource_details") === true;
      const createdAt = new Date(state.createdAt).toISOString();
      const nodes = dependencyGraphFromState(state.resources, includeDetails ? createdAt.slice(0, 10) : undefined);
      const edges = nodes.flatMap((node): readonly { from: string; to: string }[] =>
        node.dependencies.map((dependency): { from: string; to: string } => ({ from: dependency, to: node.address })),
      );
      return {
        data: {
          id: `dependency-graph-${state.id}`,
          type: "dependency-graphs",
          attributes: {
            nodes,
            edges,
            "state-version-id": state.id,
            serial: state.serial,
            "created-at": createdAt,
          },
        },
      };
    },
  )
  .get(
    "/api/v2/workspaces/:workspace_id/readme",
    async ({ params, user, orgId: principalOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const actor = actorScope(user, principalOrgId, teamId);
      const ws = await findAuthorizedWorkspace(
        workspaceId,
        actor.actorId,
        actor.actorOrgId,
        actor.actorTeamId,
        "state-read",
      );
      if (ws === undefined) return failWorkspaceUpdate(set, 404);
      const latestRun = await db.query.runs.findFirst({
        where: eq(runs.workspaceId, workspaceId),
        orderBy: [desc(runs.createdAt), asc(runs.id)],
      });
      const configurationVersionId = latestRun?.configurationVersionId;
      if (latestRun === undefined || configurationVersionId === null || configurationVersionId === undefined) {
        return failWorkspaceUpdate(set, 404);
      }
      const archivePath = await readmeArchivePath(configurationVersionId);
      if (archivePath === null) return failWorkspaceUpdate(set, 404);
      const content = await readmeFromArchive(archivePath);
      if (content === null) return failWorkspaceUpdate(set, 404);
      return {
        data: {
          id: `readme-${latestRun.id}`,
          type: "readmes",
          attributes: {
            content,
            "run-id": latestRun.id,
            "created-at": new Date(latestRun.createdAt).toISOString(),
          },
        },
      };
    },
  )
  .patch(
    "/api/v2/workspaces/:workspace_id",
    async ({ params, body, user, orgId: principalOrgId, teamId, request, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const actor = actorScope(user, principalOrgId, teamId);
      const ws = await findAuthorizedWorkspace(workspaceId, actor.actorId, actor.actorOrgId, actor.actorTeamId);
      if (ws === undefined) return failWorkspaceUpdate(set, 404);
      if (!(await checkWorkspacePermission(ws, actor.actorId, actor.actorOrgId, actor.actorTeamId, "admin")))
        return failWorkspaceUpdate(set, 403);
      const org = await cachedOrgById(ws.orgId);
      const ifMatchFailure = await workspaceIfMatchFailure(request, ws, org, actor, set);
      if (ifMatchFailure !== null) return ifMatchFailure;
      return updateWorkspaceResponse(
        ws,
        org?.defaultIacBinary,
        { userId: actor.actorId, principalOrgId: actor.actorOrgId, teamId: actor.actorTeamId },
        body,
        set,
        org?.name ?? null,
      );
    },
  )
  .delete(
    "/api/v2/workspaces/:workspace_id",
    async ({ params, user, orgId: principalOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, principalOrgId ?? null, teamId ?? null);
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (!(await checkWorkspacePermission(ws, user?.id, principalOrgId ?? null, teamId ?? null, "admin"))) {
        (set as { status: number }).status = 403;
        return { errors: [{ status: "403", title: "Forbidden" }] };
      }
      await deleteWorkspace(ws.id);
      (set as { status: number }).status = 204;
      return new Response(null, { status: 204 });
    },
  )
  .post(
    "/api/v2/workspaces/:workspace_id/actions/safe-delete",
    async ({ params, user, orgId: principalOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, principalOrgId ?? null, teamId ?? null);
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (!(await checkWorkspacePermission(ws, user?.id, principalOrgId ?? null, teamId ?? null, "admin"))) {
        (set as { status: number }).status = 403;
        return { errors: [{ status: "403", title: "Forbidden" }] };
      }
      const ok = await safeDeleteWorkspace(ws.id);
      if (!ok) {
        (set as { status: number }).status = 409;
        return { errors: [{ status: "409", title: "Conflict", detail: "Workspace contains managed resources" }] };
      }
      (set as { status: number }).status = 204;
      return new Response(null, { status: 204 });
    },
  )
  // --- Tags ---
  .get(
    "/api/v2/workspaces/:workspace_id/tag-bindings",
    async ({ params, user, orgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, orgId ?? null, teamId ?? null);
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const tags = await db.query.workspaceTags.findMany({
        where: eq(workspaceTags.workspaceId, workspaceId),
        orderBy: [asc(workspaceTags.key)],
      });
      return { data: tags.map((t: TagItem): Record<string, unknown> => tagBindingResource(t)) };
    },
  )
  .get(
    "/api/v2/workspaces/:workspace_id/effective-tag-bindings",
    async ({ params, user, orgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, orgId ?? null, teamId ?? null);
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const [tags, inheritedTags] = await Promise.all([
        db.query.workspaceTags.findMany({ where: eq(workspaceTags.workspaceId, workspaceId) }),
        ws.projectId === null
          ? Promise.resolve([])
          : db.query.projectTags.findMany({ where: eq(projectTags.projectId, ws.projectId) }),
      ]);
      const effective = new Map<string, TagItem>();
      for (const tag of inheritedTags) {
        effective.set(tag.key, { id: tag.id, workspaceId, key: tag.key, value: tag.value });
      }
      for (const tag of tags) effective.set(tag.key, tag);
      return {
        data: [...effective.values()]
          .sort((a: TagItem, b: TagItem): number => a.key.localeCompare(b.key))
          .map((tag: TagItem): Record<string, unknown> => tagBindingResource(tag, true)),
      };
    },
  )
  .patch(
    "/api/v2/workspaces/:workspace_id/tag-bindings",
    async ({ params, body, user, orgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, orgId ?? null, teamId ?? null, "admin");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const data = payload["data"];
      const tags = Array.isArray(data) ? data : data !== null && data !== undefined ? [data] : [];
      const entries = tags
        .map((t: unknown): { key: string; value: string } => {
          const item = t !== null && typeof t === "object" ? (t as Record<string, unknown>) : {};
          const attrs =
            typeof item["attributes"] === "object" && item["attributes"] !== null
              ? (item["attributes"] as Record<string, unknown>)
              : {};
          const key = typeof attrs["key"] === "string" ? attrs["key"] : "";
          const value = typeof attrs["value"] === "string" ? attrs["value"] : "";
          return { key, value };
        })
        .filter((e: Readonly<{ readonly key: string; readonly value: string }>): boolean => e.key !== "");
      const lockedTagKey = await findLockedInheritedTagKey(
        ws.orgId,
        ws.projectId,
        entries.map((entry): string => entry.key),
      );
      if (lockedTagKey !== undefined) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: `Tag key "${lockedTagKey}" cannot override its inherited project tag`,
            },
          ],
        };
      }
      // Single upsert: insert new tag keys and update values for existing ones
      // in one statement, replacing the per-entry INSERT/UPDATE loop.
      await db
        .insert(workspaceTags)
        .values(
          entries.map(
            (entry: Readonly<{ readonly key: string; readonly value: string }>): typeof workspaceTags.$inferInsert => ({
              id: crypto.randomUUID(),
              workspaceId,
              key: entry.key,
              value: entry.value,
            }),
          ),
        )
        .onConflictDoUpdate({
          target: [workspaceTags.workspaceId, workspaceTags.key],
          set: { value: sql`excluded.value` },
        });

      const updatedTags = await db.query.workspaceTags.findMany({
        where: eq(workspaceTags.workspaceId, workspaceId),
        orderBy: [asc(workspaceTags.key)],
      });
      return { data: updatedTags.map((t: TagItem): Record<string, unknown> => tagBindingResource(t)) };
    },
  )
  .get(
    "/api/v2/workspaces/:workspace_id/relationships/tags",
    async ({ params, user, orgId: principalOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, principalOrgId ?? null, teamId ?? null);
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const tags = await db.query.workspaceTags.findMany({ where: eq(workspaceTags.workspaceId, workspaceId) });
      return { data: tags.map((t: TagItem): Record<string, string> => ({ id: t.key, type: "tags" })) };
    },
  )
  .post(
    "/api/v2/workspaces/:workspace_id/relationships/tags",
    async ({ params, body, user, orgId: principalOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const actor = actorScope(user, principalOrgId, teamId);
      const ws = await findAuthorizedWorkspace(
        workspaceId,
        actor.actorId,
        actor.actorOrgId,
        actor.actorTeamId,
        "admin",
      );
      if (ws === undefined) return failWorkspaceUpdate(set, 404);
      const entries = parseTagEntries(body);
      const lockedRefusal = await rejectLockedInheritedTag(ws, entries, set);
      if (lockedRefusal !== null) return lockedRefusal;
      if (entries.size > 0) {
        await db
          .insert(workspaceTags)
          .values(
            [...entries].map(([key, value]): typeof workspaceTags.$inferInsert => ({
              id: crypto.randomUUID(),
              workspaceId,
              key,
              value,
            })),
          )
          .onConflictDoNothing();
      }
      const keys = [...entries.keys()];
      const tags =
        keys.length === 0
          ? []
          : await db.query.workspaceTags.findMany({
              where: and(eq(workspaceTags.workspaceId, workspaceId), inArray(workspaceTags.key, keys)),
              orderBy: [asc(workspaceTags.key)],
            });
      (set as { status: number }).status = 201;
      return { data: tags.map((tag: TagItem): Record<string, string> => ({ id: tag.key, type: "tags" })) };
    },
  )
  .delete(
    "/api/v2/workspaces/:workspace_id/relationships/tags",
    async ({ params, body, user, orgId: principalOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, principalOrgId ?? null, teamId ?? null, "admin");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const items = payload["data"];
      if (Array.isArray(items)) {
        const keys = items
          .map((i: unknown): string =>
            i !== null && typeof i === "object" && typeof (i as Record<string, unknown>)["id"] === "string"
              ? ((i as Record<string, unknown>)["id"] as string)
              : "",
          )
          .filter((s: string): boolean => s !== "");
        if (keys.length > 0)
          await db
            .delete(workspaceTags)
            .where(and(eq(workspaceTags.workspaceId, workspaceId), inArray(workspaceTags.key, keys)));
      }
      (set as { status: number }).status = 204;
      return new Response(null, { status: 204 });
    },
  )
  // --- Workspace Variables ---
  .get(
    "/api/v2/workspaces/:workspace_id/vars",
    async ({ params, user, orgId, teamId, request, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, orgId ?? null, teamId ?? null, "variables-read");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { number, size } = pageRequest(request);
      const where = eq(workspaceVariables.workspaceId, workspaceId);
      const [vars, countRows] = await Promise.all([
        db.query.workspaceVariables.findMany({
          where,
          orderBy: [asc(workspaceVariables.key)],
          limit: size,
          offset: (number - 1) * size,
        }),
        db.select({ total: count() }).from(workspaceVariables).where(where),
      ]);
      const totalCount = countRows[0]?.total ?? 0;
      if (strictAuditEnabled()) {
        const sensitiveCount = vars.filter(
          (v: { readonly sensitive: boolean | null }): boolean => v.sensitive === true,
        ).length;
        if (sensitiveCount > 0) {
          await auditLog("read", "workspace-variable", workspaceId, user?.id ?? null, ws.orgId, {
            workspaceId,
            scope: "list",
            "sensitive-count": sensitiveCount,
          });
        }
      }
      return {
        data: vars.map((v: VarItem): Record<string, unknown> => workspaceVariableResource(v)),
        ...pagination(request, number, size, totalCount),
      };
    },
  )
  // Effective variable list including variable-set inheritance (what the CLI
  // needs via Variables.ListAll). Same precedence as executionVariables, but
  // stored rows only: serializers null sensitive values, so no decryption
  // happens on the API path.
  .get(
    "/api/v2/workspaces/:workspace_id/all-vars",
    async ({ params, user, orgId, teamId, request, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, orgId ?? null, teamId ?? null, "variables-read");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { number, size } = pageRequest(request);
      const effective = await effectiveWorkspaceVariables(workspaceId, ws.orgId, ws.projectId ?? null);
      const totalCount = effective.length;
      const page = effective.slice((number - 1) * size, number * size);
      if (strictAuditEnabled()) {
        const sensitiveCount = page.filter((entry): boolean => entry.variable.sensitive === true).length;
        if (sensitiveCount > 0) {
          await auditLog("read", "workspace-variable", workspaceId, user?.id ?? null, ws.orgId, {
            workspaceId,
            scope: "all-vars-list",
            "sensitive-count": sensitiveCount,
          });
        }
      }
      return {
        data: page.map((entry): Record<string, unknown> => {
          if (entry.source === "workspace") return workspaceVariableResource(entry.variable);
          // Issue #627: name the winning set on inherited rows so clients can
          // show which set won a duplicated key (additive attributes).
          const base = variableSetVariableResource(entry.variable);
          const baseAttributes = base["attributes"];
          return {
            ...base,
            attributes: {
              ...(typeof baseAttributes === "object" && baseAttributes !== null ? baseAttributes : {}),
              "variable-set-id": entry.setId,
              "variable-set-name": entry.setName,
            },
          };
        }),
        ...pagination(request, number, size, totalCount),
      };
    },
  )
  // Dry-run trigger-pattern preview (issue #628): match the saved patterns
  // against the latest uploaded configuration file list so authors see what
  // would (and would not) trigger a run before pushing. Same normalization
  // as the webhook matcher, so the preview agrees with live behavior.
  .get(
    "/api/v2/workspaces/:workspace_id/trigger-preview",
    async ({ params, user, orgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, orgId ?? null, teamId ?? null);
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const latestCv = await db.query.configurationVersions.findFirst({
        where: and(eq(configurationVersions.workspaceId, workspaceId), eq(configurationVersions.status, "uploaded")),
        orderBy: [desc(configurationVersions.createdAt)],
        columns: { id: true, archivePath: true },
      });
      const cvArchivePath = latestCv?.archivePath;
      if (
        latestCv === undefined ||
        typeof cvArchivePath !== "string" ||
        cvArchivePath === "" ||
        !(await Bun.file(cvArchivePath).exists())
      ) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: "Trigger preview needs an uploaded configuration version with a readable archive",
            },
          ],
        };
      }
      const members = await listArchiveMembers(cvArchivePath);
      if (members === null) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: "Trigger preview could not list the latest configuration archive",
            },
          ],
        };
      }
      const files = [...members]
        .map((member): string => member.replace(/^\.\//, ""))
        .filter((file): boolean => file !== "" && !file.endsWith("/"));
      const patterns = Array.isArray(ws.triggerPatterns)
        ? [
            ...new Set(
              ws.triggerPatterns.filter((pattern): pattern is string => typeof pattern === "string" && pattern !== ""),
            ),
          ]
        : [];
      if (!triggerPreviewWorkAllowed(patterns, files.length)) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail:
                "Trigger preview exceeds the pattern or comparison budget; narrow the saved patterns or configuration file list.",
            },
          ],
        };
      }
      const previews = patterns.map((pattern): Record<string, unknown> => {
        let matched: string[] = [];
        try {
          const glob = new Bun.Glob(pattern.replace(/^\/+/, ""));
          matched = files.filter((file): boolean => {
            try {
              return glob.match(file);
            } catch {
              return false;
            }
          });
        } catch {
          matched = [];
        }
        return {
          pattern,
          matches: matched.length,
          "matched-files": matched.slice(0, 10),
          truncated: matched.length > 10,
        };
      });
      return {
        data: {
          id: workspaceId,
          type: "trigger-preview",
          attributes: {
            "configuration-version-id": latestCv.id,
            "files-checked": files.length,
            patterns: previews,
          },
        },
      };
    },
  )
  .post(
    "/api/v2/workspaces/:workspace_id/vars",
    async ({ params, body, user, orgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const actor = actorScope(user, orgId, teamId);
      const ws = await findAuthorizedWorkspace(
        workspaceId,
        actor.actorId,
        actor.actorOrgId,
        actor.actorTeamId,
        "variables-write",
      );
      if (ws === undefined) return failWorkspaceUpdate(set, 404);
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const data = payload["data"] as Record<string, unknown> | undefined;
      const { attributes } = updateBodySections(body);
      if (data?.["type"] !== "vars" || !validVariableAttributes(attributes)) {
        return failWorkspaceUpdate(set, 422, "Invalid variable attributes");
      }
      const varId = newResourceId("wsvar");
      const { key, value, category, sensitive, hcl, description } = resolveVariableCreateFields(attributes);
      // Sensitive values are encrypted at rest (todo 167/168).
      const stored = await variableValueForWrite(sensitive, value);
      try {
        await db.insert(workspaceVariables).values({
          id: varId,
          workspaceId,
          key,
          value: stored.value,
          valueEncrypted: stored.valueEncrypted,
          category,
          sensitive,
          hcl,
          description,
        });
      } catch (error: unknown) {
        if (isUniqueConstraintError(error)) {
          return failWorkspaceUpdate(set, 422, "Variable key already exists in this workspace");
        }
        throw error;
      }
      (set as { status: number }).status = 201;
      return {
        data: workspaceVariableResource({
          id: varId,
          workspaceId,
          key,
          value: stored.value,
          valueEncrypted: stored.valueEncrypted,
          category,
          sensitive,
          hcl,
          description,
        }),
      };
    },
  )
  .get(
    "/api/v2/workspaces/:workspace_id/vars/:var_id",
    async ({ params, user, orgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const varId = params["var_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, orgId ?? null, teamId ?? null, "variables-read");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const variable = await db.query.workspaceVariables.findFirst({
        where: and(eq(workspaceVariables.id, varId), eq(workspaceVariables.workspaceId, workspaceId)),
      });
      if (variable === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (strictAuditEnabled() && variable.sensitive === true) {
        await auditLog("read", "workspace-variable", varId, user?.id ?? null, ws.orgId, {
          workspaceId,
          key: variable.key,
          sensitive: true,
        });
      }
      return { data: workspaceVariableResource(variable) };
    },
  )
  .patch(
    "/api/v2/workspaces/:workspace_id/vars/:var_id",
    async ({ params, body, user, orgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const varId = params["var_id"] ?? "";
      const actor = actorScope(user, orgId, teamId);
      const ws = await findAuthorizedWorkspace(
        workspaceId,
        actor.actorId,
        actor.actorOrgId,
        actor.actorTeamId,
        "variables-write",
      );
      if (ws === undefined) return failWorkspaceUpdate(set, 404);
      const variable = await db.query.workspaceVariables.findFirst({
        where: and(eq(workspaceVariables.id, varId), eq(workspaceVariables.workspaceId, workspaceId)),
      });
      if (variable === undefined) return failWorkspaceUpdate(set, 404);
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const data = payload["data"] as Record<string, unknown> | undefined;
      const { attributes: attrs } = updateBodySections(body);
      if (data?.["type"] !== "vars" || !validVariableAttributes(attrs, true)) {
        return failWorkspaceUpdate(set, 422, "Invalid variable attributes");
      }
      const { sensitive, suppliedValue } = resolveVariableSensitive(attrs, variable);
      const stored = await resolveVariableStored(sensitive, suppliedValue, variable);
      const { key, category, hcl, description } = resolveVariableFields(attrs, variable);
      const updated = {
        key,
        value: stored.value,
        valueEncrypted: stored.valueEncrypted,
        category,
        sensitive,
        hcl,
        description,
      };
      try {
        await db.update(workspaceVariables).set(updated).where(eq(workspaceVariables.id, varId));
      } catch (error: unknown) {
        if (isUniqueConstraintError(error)) {
          return failWorkspaceUpdate(set, 422, "Variable key already exists in this workspace");
        }
        throw error;
      }
      return { data: workspaceVariableResource({ ...variable, ...updated }) };
    },
  )
  .delete(
    "/api/v2/workspaces/:workspace_id/vars/:var_id",
    async ({ params, user, orgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const varId = params["var_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, orgId ?? null, teamId ?? null, "variables-write");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const variable = await db.query.workspaceVariables.findFirst({
        where: and(eq(workspaceVariables.id, varId), eq(workspaceVariables.workspaceId, workspaceId)),
      });
      if (variable === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.delete(workspaceVariables).where(eq(workspaceVariables.id, varId));
      (set as { status: number }).status = 204;
      return new Response(null, { status: 204 });
    },
  )
  // Variable sets attached to this workspace (the reference format model: inherited variables
  // stay on their variable set — the workspace-variable list never flattens them).
  .get(
    "/api/v2/workspaces/:workspace_id/varsets",
    async ({ params, user, orgId, teamId, request, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, orgId ?? null, teamId ?? null, "variables-read");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return workspaceVariableSetPage(request, ws, { userId: user?.id, orgId: orgId ?? null, teamId: teamId ?? null });
    },
  )
  // --- Lock/Unlock ---
  .post(
    "/api/v2/workspaces/:workspace_id/actions/lock",
    async ({ params, body, user, orgId: principalOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const actor = actorScope(user, principalOrgId, teamId);
      const ws = await findAuthorizedWorkspace(workspaceId, actor.actorId, actor.actorOrgId, actor.actorTeamId);
      if (ws === undefined) return failWorkspaceUpdate(set, 404);
      if (!(await checkWorkspacePermission(ws, actor.actorId, actor.actorOrgId, actor.actorTeamId, "lock")))
        return failWorkspaceUpdate(set, 403);
      if (ws.locked === true) return failWorkspaceUpdate(set, 409, "Workspace is already locked");
      const lockReason = parseLockReason(body);
      if (lockReason.error !== null) {
        return failWorkspaceUpdate(set, 422, lockReason.error);
      }

      const principal = lockPrincipal(actor.actorId, actor.actorOrgId, actor.actorTeamId);
      const lockedAt = Date.now();
      const locked = await db
        .update(workspaces)
        .set({
          locked: true,
          lockedReason: lockReason.reason,
          lockOwnerType: principal.type,
          lockOwnerId: principal.id,
          lockedAt,
        })
        .where(and(eq(workspaces.id, workspaceId), or(eq(workspaces.locked, false), isNull(workspaces.locked))))
        .returning({ id: workspaces.id });
      if (locked.length === 0) return failWorkspaceUpdate(set, 409, "Workspace is already locked");
      await auditLog(
        "lock",
        "workspaces",
        workspaceId,
        actor.actorId ?? null,
        ws.orgId,
        actor.actorTeamId !== null ? { teamId: actor.actorTeamId } : undefined,
      );
      const org = await cachedOrgById(ws.orgId);
      return {
        data: await lockedWorkspaceResource(ws, org, actor, {
          locked: true,
          lockedReason: lockReason.reason,
          lockOwnerType: principal.type,
          lockOwnerId: principal.id,
          lockedAt,
        }),
      };
    },
  )

  .post(
    "/api/v2/workspaces/:workspace_id/actions/unlock",
    async ({ params, user, orgId: principalOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const actor = actorScope(user, principalOrgId, teamId);
      const ws = await findAuthorizedWorkspace(workspaceId, actor.actorId, actor.actorOrgId, actor.actorTeamId);
      if (ws === undefined) return failWorkspaceUpdate(set, 404);
      if (!(await checkWorkspacePermission(ws, actor.actorId, actor.actorOrgId, actor.actorTeamId, "lock")))
        return failWorkspaceUpdate(set, 403);
      if (ws.locked !== true) return failWorkspaceUpdate(set, 409, "Workspace is not locked");
      const principal = lockPrincipal(actor.actorId, actor.actorOrgId, actor.actorTeamId);
      const owner = resolveUnlockOwner(ws, principal);
      if ("error" in owner) return failWorkspaceUpdate(set, 403, owner.error);
      const ownerPredicate = owner.ownerless
        ? and(isNull(workspaces.lockOwnerType), isNull(workspaces.lockOwnerId))
        : and(eq(workspaces.lockOwnerType, principal.type), eq(workspaces.lockOwnerId, principal.id));
      const unlocked = await db
        .update(workspaces)
        .set({ locked: false, lockedReason: null, lockOwnerType: null, lockOwnerId: null, lockedAt: null })
        .where(and(eq(workspaces.id, workspaceId), eq(workspaces.locked, true), ownerPredicate))
        .returning({ id: workspaces.id });
      if (unlocked.length === 0) return failWorkspaceUpdate(set, 409, "Workspace lock changed while unlocking");
      await promoteIntermediateStateVersion(workspaceId);
      const org = await cachedOrgById(ws.orgId);
      return {
        data: await lockedWorkspaceResource(ws, org, actor, {
          locked: false,
          lockedReason: null,
          lockOwnerType: null,
          lockOwnerId: null,
          lockedAt: null,
        }),
      };
    },
  )
  .post(
    "/api/v2/workspaces/:workspace_id/actions/force-unlock",
    async ({ params, user, orgId: principalOrgId, teamId, set, body }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const actor = actorScope(user, principalOrgId, teamId);
      const ws = await findAuthorizedWorkspace(
        workspaceId,
        actor.actorId,
        actor.actorOrgId,
        actor.actorTeamId,
        "admin",
      );
      if (ws === undefined) return failWorkspaceUpdate(set, 404);
      if (ws.locked !== true) return failWorkspaceUpdate(set, 409, "Workspace is not locked");
      const refusal = await forceUnlockRefusal(body, ws, set);
      if (refusal !== null) return refusal;
      const unlocked = await db
        .update(workspaces)
        .set({ locked: false, lockedReason: null, lockOwnerType: null, lockOwnerId: null, lockedAt: null })
        .where(and(eq(workspaces.id, workspaceId), eq(workspaces.locked, true)))
        .returning({ id: workspaces.id });
      if (unlocked.length === 0) return failWorkspaceUpdate(set, 409, "Workspace lock changed while unlocking");
      await promoteIntermediateStateVersion(workspaceId);
      const org = await cachedOrgById(ws.orgId);
      return {
        data: await lockedWorkspaceResource(ws, org, actor, {
          locked: false,
          lockedReason: null,
          lockOwnerType: null,
          lockOwnerId: null,
          lockedAt: null,
        }),
      };
    },
  )
  // --- Remote State Consumers ---
  .get(
    "/api/v2/workspaces/:workspace_id/relationships/remote-state-consumers",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, tokenOrgId ?? null, teamId ?? null, "admin");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const consumers = await db.query.remoteStateConsumers.findMany({
        where: eq(remoteStateConsumers.workspaceId, workspaceId),
      });
      return {
        data: consumers.map(
          (c: Readonly<{ consumerWorkspaceId: string }>): Record<string, string> => ({
            id: c.consumerWorkspaceId,
            type: "workspaces",
          }),
        ),
      };
    },
  )
  .post(
    "/api/v2/workspaces/:workspace_id/relationships/remote-state-consumers",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, tokenOrgId ?? null, teamId ?? null, "admin");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const items = payload["data"];
      const list = Array.isArray(items) ? items : items !== null && items !== undefined ? [items] : [];
      const consumerWorkspaceIds = await validatedRemoteStateConsumerIds(workspaceId, ws.orgId, list);
      if (consumerWorkspaceIds === null) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: "Remote state consumers must reference existing workspaces in the same organization",
            },
          ],
        };
      }
      const batch = consumerWorkspaceIds.map(
        (consumerWorkspaceId: string): { id: string; workspaceId: string; consumerWorkspaceId: string } => ({
          id: newResourceId("rsc"),
          workspaceId,
          consumerWorkspaceId,
        }),
      );
      if (batch.length > 0) await db.insert(remoteStateConsumers).values(batch).onConflictDoNothing();
      (set as { status: number }).status = 204;
      return new Response(null, { status: 204 });
    },
  )
  .patch(
    "/api/v2/workspaces/:workspace_id/relationships/remote-state-consumers",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, tokenOrgId ?? null, teamId ?? null, "admin");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const items = payload["data"];
      if (!Array.isArray(items)) {
        (set as { status: number }).status = 422;
        return {
          errors: [{ status: "422", title: "Unprocessable Entity", detail: "Remote state consumers must be an array" }],
        };
      }
      const list = items;
      const consumerWorkspaceIds = await validatedRemoteStateConsumerIds(workspaceId, ws.orgId, list);
      if (consumerWorkspaceIds === null) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: "Remote state consumers must reference existing workspaces in the same organization",
            },
          ],
        };
      }
      const batch = consumerWorkspaceIds.map(
        (consumerWorkspaceId: string): { id: string; workspaceId: string; consumerWorkspaceId: string } => ({
          id: newResourceId("rsc"),
          workspaceId,
          consumerWorkspaceId,
        }),
      );
      await db.transaction(async (tx: unknown): Promise<void> => {
        const t = tx as typeof db;
        await t.delete(remoteStateConsumers).where(eq(remoteStateConsumers.workspaceId, workspaceId));
        if (batch.length > 0) await t.insert(remoteStateConsumers).values(batch).onConflictDoNothing();
      });
      (set as { status: number }).status = 204;
      return new Response(null, { status: 204 });
    },
  )
  .delete(
    "/api/v2/workspaces/:workspace_id/relationships/remote-state-consumers",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, tokenOrgId ?? null, teamId ?? null, "admin");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const items = payload["data"];
      const list = Array.isArray(items) ? items : items !== null && items !== undefined ? [items] : [];
      const consumerWorkspaceIds = await validatedRemoteStateConsumerIds(workspaceId, ws.orgId, list);
      if (consumerWorkspaceIds === null) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: "Remote state consumers must reference existing workspaces in the same organization",
            },
          ],
        };
      }
      if (consumerWorkspaceIds.length > 0) {
        await db
          .delete(remoteStateConsumers)
          .where(
            and(
              eq(remoteStateConsumers.workspaceId, workspaceId),
              inArray(remoteStateConsumers.consumerWorkspaceId, consumerWorkspaceIds),
            ),
          );
      }
      (set as { status: number }).status = 204;
      return new Response(null, { status: 204 });
    },
  )
  // --- Data Retention ---
  .get(
    "/api/v2/workspaces/:workspace_id/relationships/data-retention-policy",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, tokenOrgId ?? null, teamId ?? null, "admin");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const policy = await db.query.dataRetentionPolicies.findFirst({
        where: eq(dataRetentionPolicies.workspaceId, workspaceId),
      });
      if (policy === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return {
        data: {
          id: policy.id,
          type:
            policy.deleteOlderThanNDays === null
              ? "data-retention-policy-dont-deletes"
              : "data-retention-policy-delete-olders",
          attributes: {
            "state-versions-count": policy.stateVersionsCount,
            "delete-older-than-n-days": policy.deleteOlderThanNDays,
            "auto-destroy-at": policy.autoDestroyAt,
            "auto-destroy-activity-duration": policy.autoDestroyActivityDuration,
          },
        },
      };
    },
  )
  .post(
    "/api/v2/workspaces/:workspace_id/relationships/data-retention-policy",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const actor = actorScope(user, tokenOrgId, teamId);
      const ws = await findAuthorizedWorkspace(
        workspaceId,
        actor.actorId,
        actor.actorOrgId,
        actor.actorTeamId,
        "admin",
      );
      if (ws === undefined) return failWorkspaceUpdate(set, 404);
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const data = payload["data"] as Record<string, unknown> | undefined;
      const { attributes: attrs } = updateBodySections(body);
      const existing = await db.query.dataRetentionPolicies.findFirst({
        where: eq(dataRetentionPolicies.workspaceId, workspaceId),
      });
      const values = resolveRetentionValues(attrs, data, existing, workspaceId);
      if (existing !== undefined) {
        await db.update(dataRetentionPolicies).set(values).where(eq(dataRetentionPolicies.id, values.id));
      } else {
        await db.insert(dataRetentionPolicies).values(values);
      }
      const gcSummary = await applyDataRetentionGarbageCollection(workspaceId);
      (set as { status: number }).status = existing !== undefined ? 200 : 201;
      return {
        data: {
          id: values.id,
          type:
            values.deleteOlderThanNDays === null
              ? "data-retention-policy-dont-deletes"
              : "data-retention-policy-delete-olders",
          attributes: {
            "state-versions-count": values.stateVersionsCount,
            "delete-older-than-n-days": values.deleteOlderThanNDays,
            "auto-destroy-at": values.autoDestroyAt,
            "auto-destroy-activity-duration": values.autoDestroyActivityDuration,
          },
          meta: { gc: gcSummary },
        },
      };
    },
  )
  .post(
    "/api/v2/workspaces/:workspace_id/actions/gc",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, tokenOrgId ?? null, teamId ?? null, "admin");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const gcSummary = await applyDataRetentionGarbageCollection(workspaceId);
      return { data: { status: "ok", ...gcSummary } };
    },
  )
  .delete(
    "/api/v2/workspaces/:workspace_id/relationships/data-retention-policy",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, tokenOrgId ?? null, teamId ?? null, "admin");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.delete(dataRetentionPolicies).where(eq(dataRetentionPolicies.workspaceId, workspaceId));
      (set as { status: number }).status = 204;
      return new Response(null, { status: 204 });
    },
  )
  // --- SSH Key assignment ---
  .patch(
    "/api/v2/workspaces/:workspace_id/relationships/ssh-key",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const ws = await findAuthorizedWorkspace(workspaceId, user?.id, tokenOrgId ?? null, teamId ?? null, "admin");
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const rawSshKeyData = payload["data"];
      let sshKeyId: string | null = null;
      if (rawSshKeyData !== null) {
        if (!isRelationshipIdentifier(rawSshKeyData, "ssh-keys")) {
          (set as { status: number }).status = 422;
          return {
            errors: [
              {
                status: "422",
                title: "Unprocessable Entity",
                detail: "SSH key must be a valid ssh-keys resource identifier",
              },
            ],
          };
        }
        const sshKey = await db.query.sshKeys.findFirst({
          where: and(eq(sshKeys.id, rawSshKeyData.id), eq(sshKeys.orgId, ws.orgId)),
        });
        if (sshKey === undefined) {
          (set as { status: number }).status = 422;
          return {
            errors: [
              { status: "422", title: "Unprocessable Entity", detail: "SSH key does not belong to the organization" },
            ],
          };
        }
        sshKeyId = rawSshKeyData.id;
      }
      await db.update(workspaces).set({ sshKeyId }).where(eq(workspaces.id, workspaceId));
      return {
        data: {
          id: workspaceId,
          type: "workspaces",
          relationships: { "ssh-key": { data: sshKeyId !== null ? { id: sshKeyId, type: "ssh-keys" } : null } },
        },
      };
    },
  );

function validateCreatePreamble(attributes: Readonly<Record<string, unknown>>): string | null {
  const globalRemoteState = attributes["global-remote-state"] === true;
  const projectRemoteState = attributes["project-remote-state"] === true;
  if (globalRemoteState && projectRemoteState) {
    return "global-remote-state and project-remote-state cannot both be true";
  }
  const hyokError = validateHyokField(attributes);
  return hyokError ?? validateOwnershipFields(attributes);
}

type ActorScope = Readonly<{
  actorId: string | undefined;
  actorOrgId: string | null;
  actorTeamId: string | null;
}>;

function actorScope(
  user: { readonly id: string } | null | undefined,
  principalOrgId: string | null | undefined,
  teamId: string | null | undefined,
): ActorScope {
  return { actorId: user?.id, actorOrgId: principalOrgId ?? null, actorTeamId: teamId ?? null };
}

function tagBindingKeys(bindings: readonly { key: string; value: string }[] | undefined): string[] {
  return bindings?.map((binding): string => binding.key) ?? [];
}

async function resolveCreateNameAndDup(
  parsed: ParsedWorkspaceUpdate,
  orgId: string,
): Promise<{ name: string } | { error: string; status: 422 | 409 }> {
  if (parsed.name === undefined || parsed.name === "" || !/^[A-Za-z0-9_-]+$/.test(parsed.name)) {
    return { error: "Invalid workspace name", status: 422 };
  }
  if ((await findWorkspaceByName(orgId, parsed.name)) !== undefined) {
    return { error: "Workspace name already exists in this organization", status: 409 };
  }
  return { name: parsed.name };
}

function validateCreateVersionFields(
  attributes: Readonly<Record<string, unknown>>,
  executionMode: unknown,
): string | null {
  const terraformVersion = attributes["terraform-version"];
  if (terraformVersion !== undefined && (typeof terraformVersion !== "string" || !validateVersion(terraformVersion))) {
    return "Invalid terraformVersion format";
  }
  if (executionMode !== undefined && !isExecutionMode(executionMode))
    return "execution-mode must be remote, local, or agent";
  const iacBinary = attributes["iac-binary"];
  if (
    iacBinary !== undefined &&
    iacBinary !== null &&
    typeof iacBinary === "string" &&
    !["tofu", "terraform"].includes(iacBinary)
  ) {
    return "iac-binary must be tofu or terraform";
  }
  return null;
}

function validateCreateFieldTypes(
  attributes: Readonly<Record<string, unknown>>,
  executionMode: unknown,
): string | null {
  const descriptionError = validateDescriptionField(attributes);
  if (descriptionError !== null) return descriptionError;
  return validateCreateVersionFields(attributes, executionMode);
}

async function resolveCreateWorkingDirAndTags(
  attributes: Readonly<Record<string, unknown>>,
  rels: Readonly<Record<string, unknown>>,
): Promise<{ dir: string | null; tagBindings: { key: string; value: string }[] | undefined } | { error: string }> {
  const workingDirectory = attributes["working-directory"];
  let dir: string | null = null;
  if (workingDirectory !== undefined && workingDirectory !== null && typeof workingDirectory === "string") {
    try {
      dir = normalizeWorkingDirectory(workingDirectory);
    } catch (error: unknown) {
      return { error: error instanceof Error ? error.message : "Invalid working directory" };
    }
  }
  const rawTagBindings = rels["tag-bindings"] as Record<string, unknown> | undefined;
  const tagBindingsData = rawTagBindings?.["data"];
  const tagBindings = tagBindingsData === undefined ? undefined : parseTagBindings(tagBindingsData);
  if (tagBindingsData !== undefined && tagBindings === undefined) return { error: "Invalid tag bindings" };
  return { dir, tagBindings };
}

type CreateProjectReference =
  | Readonly<{ projectId: null; useDefault: true }>
  | Readonly<{ projectId: string; useDefault: false }>;

function createProjectReference(rels: Readonly<Record<string, unknown>>): CreateProjectReference | { error: string } {
  const projectRel = rels["project"];
  if (
    projectRel === undefined ||
    (typeof projectRel === "object" && projectRel !== null && (projectRel as Record<string, unknown>)["data"] === null)
  ) {
    return { projectId: null, useDefault: true };
  }
  const relationship =
    typeof projectRel === "object" && projectRel !== null ? (projectRel as Record<string, unknown>) : {};
  const projectData =
    typeof relationship["data"] === "object" && relationship["data"] !== null
      ? (relationship["data"] as Record<string, unknown>)
      : {};
  const projectId = typeof projectData["id"] === "string" ? projectData["id"] : "";
  if (projectId === "" || (projectData["type"] !== undefined && projectData["type"] !== "projects")) {
    return { error: "Project must belong to the workspace organization" };
  }
  return { projectId, useDefault: false };
}

async function resolveAuthorizedCreateProject(
  rels: Readonly<Record<string, unknown>>,
  orgId: string,
  actor: ActorScope,
): Promise<{ project: typeof projects.$inferSelect } | { error: string; status: 403 | 422 }> {
  const reference = createProjectReference(rels);
  if ("error" in reference) return { error: reference.error, status: 422 };

  if (reference.useDefault) {
    const existingDefault = await db.query.projects.findFirst({
      where: and(eq(projects.orgId, orgId), eq(projects.isDefault, true)),
    });
    if (
      !(await checkProjectWorkspaceOperation(
        existingDefault?.id ?? null,
        orgId,
        actor.actorId,
        actor.actorOrgId,
        actor.actorTeamId,
        "create",
      ))
    ) {
      return { error: "Forbidden", status: 403 };
    }
    return { project: existingDefault ?? (await ensureDefaultProject(orgId)) };
  }

  if (
    !(await checkProjectWorkspaceOperation(
      reference.projectId,
      orgId,
      actor.actorId,
      actor.actorOrgId,
      actor.actorTeamId,
      "create",
    ))
  ) {
    return { error: "Forbidden", status: 403 };
  }
  const found = await db.query.projects.findFirst({
    where: and(eq(projects.id, reference.projectId), eq(projects.orgId, orgId)),
  });
  return found === undefined
    ? { error: "Project must belong to the workspace organization", status: 422 }
    : { project: found };
}

function validateCreateExecutionRequirements(
  executionOverride: boolean,
  executionMode: unknown,
  rawAgentPoolId: unknown,
): string | null {
  if (executionOverride && executionMode === undefined) {
    return "execution-mode is required when setting-overwrites.execution-mode is true";
  }
  if (rawAgentPoolId !== undefined && rawAgentPoolId !== null && typeof rawAgentPoolId !== "string") {
    return "agent-pool-id must be a string or null";
  }
  return null;
}

function resolveCreateExecutionState(
  args: Readonly<{
    executionMode: unknown;
    executionOverride: boolean;
    projectDefaultMode: string | null;
    agentPoolOverride: boolean;
    rawAgentPoolId: unknown;
    projectDefaultPoolId: string | null;
  }>,
): Readonly<{ mode: string; poolId: string | null }> {
  const mode = args.executionOverride
    ? typeof args.executionMode === "string"
      ? args.executionMode
      : "remote"
    : (args.projectDefaultMode ?? "remote");
  const poolId =
    mode === "agent"
      ? args.agentPoolOverride
        ? typeof args.rawAgentPoolId === "string"
          ? args.rawAgentPoolId
          : null
        : args.projectDefaultPoolId
      : null;
  return { mode, poolId };
}

type ResolvedCreateExecution = Readonly<{
  project: typeof projects.$inferSelect;
  mode: string;
  poolId: string | null;
  settingOverwrites: Record<string, boolean>;
}>;

async function resolveCreateExecutionChain(
  args: Readonly<{
    project: typeof projects.$inferSelect;
    orgId: string;
    rawSettingOverwrites: unknown;
    executionMode: unknown;
    rawAgentPoolId: unknown;
    workspaceId: string;
  }>,
): Promise<ResolvedCreateExecution | { error: string }> {
  const project = args.project;
  const parsedOverwrites = parseSettingOverwrites(args.rawSettingOverwrites, undefined);
  if ("error" in parsedOverwrites) return { error: parsedOverwrites.error };
  const suppliedOverwrites = args.rawSettingOverwrites as Record<string, unknown> | undefined;
  const executionOverride = args.executionMode !== undefined || suppliedOverwrites?.["execution-mode"] === true;
  const agentPoolOverride =
    (suppliedOverwrites?.["agent-pool"] as boolean | undefined) ?? args.rawAgentPoolId !== undefined;
  const settingOverwrites = {
    ...parsedOverwrites.value,
    "execution-mode": executionOverride,
    "agent-pool": agentPoolOverride,
  };
  const requirementsError = validateCreateExecutionRequirements(
    executionOverride,
    args.executionMode,
    args.rawAgentPoolId,
  );
  if (requirementsError !== null) return { error: requirementsError };
  const execution = resolveCreateExecutionState({
    executionMode: args.executionMode,
    executionOverride,
    projectDefaultMode: project.defaultExecutionMode,
    agentPoolOverride,
    rawAgentPoolId: args.rawAgentPoolId,
    projectDefaultPoolId: project.defaultAgentPoolId,
  });
  if (execution.mode === "agent" && execution.poolId === null) {
    return { error: "An agent pool is required for agent execution mode" };
  }
  if (execution.mode !== "agent" && typeof args.rawAgentPoolId === "string") {
    return { error: "agent-pool-id is only valid for agent execution mode" };
  }
  const poolError = await checkAgentPoolAccess(execution.poolId, args.orgId, args.workspaceId, project.id);
  if (poolError !== null) return { error: poolError };
  return { project, mode: execution.mode, poolId: execution.poolId, settingOverwrites };
}

function validateCreateDuration(attributes: Readonly<Record<string, unknown>>): string | null {
  const rawAutoDestroyActivityDuration = attributes["auto-destroy-activity-duration"];
  if (
    rawAutoDestroyActivityDuration !== undefined &&
    rawAutoDestroyActivityDuration !== null &&
    !isAutoDestroyDuration(rawAutoDestroyActivityDuration)
  ) {
    return "auto-destroy-activity-duration must be null or a duration such as 14d or 24h";
  }
  return null;
}

type WorkspaceCreateRowArgs = Readonly<{
  attributes: Readonly<Record<string, unknown>>;
  id: string;
  orgId: string;
  name: string;
  project: typeof projects.$inferSelect;
  mode: string;
  poolId: string | null;
  settingOverwrites: Record<string, boolean>;
  dir: string | null;
  inheritsProjectAutoDestroy: boolean;
  autoDestroyDuration: string | null | undefined;
  ownedById: string | null | undefined;
  contactEmail: string | null | undefined;
  terraformVersionHeader: string | null;
  orgDefaultIacBinary: string | null | undefined;
}>;

function buildWorkspaceCreateRow(args: WorkspaceCreateRowArgs): typeof workspaces.$inferInsert {
  const { attributes } = args;
  const description = attributes["description"];
  const terraformVersion = attributes["terraform-version"];
  const iacBinary = attributes["iac-binary"];
  const ownedByType = attributes["owned-by-type"];
  return {
    id: args.id,
    name: args.name,
    orgId: args.orgId,
    description: typeof description === "string" ? description : null,
    projectId: args.project.id,
    hyokEnabled: attributes["hyok-enabled"] === true,
    autoApply: booleanUpdateField(attributes["auto-apply"], false),
    terraformVersion: typeof terraformVersion === "string" ? terraformVersion : "latest",
    workingDirectory: args.dir,
    sourceName: nullableStringUpdateField(attributes["source-name"], null),
    sourceUrl: nullableStringUpdateField(attributes["source-url"], null),
    source: typeof attributes["source"] === "string" ? attributes["source"] : "tfe-api",
    iacBinary:
      typeof iacBinary === "string"
        ? iacBinary
        : args.terraformVersionHeader !== null
          ? "terraform"
          : (args.orgDefaultIacBinary ?? null),
    vcsRepo: undefined,
    executionMode: args.mode,
    agentPoolId: args.poolId,
    autoDestroyActivityDuration: args.inheritsProjectAutoDestroy
      ? args.project.autoDestroyActivityDuration
      : args.autoDestroyDuration,
    inheritsProjectAutoDestroy: args.inheritsProjectAutoDestroy,
    settingOverwrites: args.settingOverwrites,
    ownedByType:
      ownedByType === undefined || ownedByType === null ? null : (ownedByType as "team" | "user" | "service"),
    ownedById: args.ownedById ?? null,
    contactEmail: args.contactEmail ?? null,
    createdAt: Date.now(),
  };
}

async function insertWorkspaceTx(
  tx: unknown,
  args: Readonly<{
    row: typeof workspaces.$inferInsert;
    vcsRepo: unknown;
    orgId: string;
    workspaceId: string;
    tagBindings: { key: string; value: string }[] | undefined;
  }>,
): Promise<string | null> {
  const database = tx as typeof db;
  let vcsRepo: typeof workspaces.$inferInsert.vcsRepo;
  if (args.vcsRepo !== undefined && args.vcsRepo !== null) {
    const normalized = await normalizeVcsRepo(args.vcsRepo, args.orgId, undefined, database);
    if ("error" in normalized) return normalized.error;
    vcsRepo = normalized.value;
  }
  await database.insert(workspaces).values({ ...args.row, vcsRepo });
  if (args.tagBindings !== undefined && args.tagBindings.length > 0) {
    await database.insert(workspaceTags).values(
      args.tagBindings.map((binding): typeof workspaceTags.$inferInsert => ({
        id: crypto.randomUUID(),
        workspaceId: args.workspaceId,
        key: binding.key,
        value: binding.value,
      })),
    );
  }
  return null;
}

type WorkspaceUpdateFailure = Readonly<{
  errors: readonly Readonly<{ status: string; title: string; detail?: string }>[];
}>;

function failWorkspaceUpdate(set: SetObj, status: 422 | 409, detail: string): WorkspaceUpdateFailure;
function failWorkspaceUpdate(set: SetObj, status: 400 | 403 | 404, detail?: string): WorkspaceUpdateFailure;
function failWorkspaceUpdate(
  set: SetObj,
  status: 400 | 403 | 404 | 409 | 422,
  detail?: string,
): WorkspaceUpdateFailure {
  (set as { status: number }).status = status;
  const title =
    status === 422
      ? "Unprocessable Entity"
      : status === 409
        ? "Conflict"
        : status === 403
          ? "Forbidden"
          : status === 404
            ? "Not Found"
            : "Bad Request";
  if (detail === undefined) return { errors: [{ status: String(status), title }] };
  return { errors: [{ status: String(status), title, detail }] };
}

type ParsedWorkspaceUpdate = Readonly<{
  attributes: Record<string, unknown>;
  rels: Record<string, unknown>;
  tagBindingsData: unknown;
  tagBindings: { key: string; value: string }[] | undefined;
  rawAgentPoolId: unknown;
  executionMode: unknown;
  name: string | undefined;
}>;

function updateBodySections(body: unknown): Readonly<{
  attributes: Record<string, unknown>;
  rels: Record<string, unknown>;
}> {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data = payload["data"] as Record<string, unknown> | undefined;
  const attributes =
    typeof data?.["attributes"] === "object" && data["attributes"] !== null
      ? (data["attributes"] as Record<string, unknown>)
      : {};
  const rels =
    typeof data?.["relationships"] === "object" && data["relationships"] !== null
      ? (data["relationships"] as Record<string, unknown>)
      : {};
  return { attributes, rels };
}

function resolveVariableCreateFields(attributes: Readonly<Record<string, unknown>>): Readonly<{
  key: string;
  value: string;
  category: string;
  sensitive: boolean;
  hcl: boolean;
  description: string | null;
}> {
  const key = typeof attributes["key"] === "string" ? attributes["key"] : "";
  const value = typeof attributes["value"] === "string" ? attributes["value"] : "";
  const category = typeof attributes["category"] === "string" ? attributes["category"] : "terraform";
  const sensitive = typeof attributes["sensitive"] === "boolean" ? attributes["sensitive"] : false;
  const hcl = typeof attributes["hcl"] === "boolean" ? attributes["hcl"] : false;
  const description = typeof attributes["description"] === "string" ? attributes["description"] : null;
  return { key, value, category, sensitive, hcl, description };
}

function resolveVariableSensitive(
  attrs: Readonly<Record<string, unknown>>,
  variable: VarItem,
): Readonly<{ sensitive: boolean; suppliedValue: string | null }> {
  let sensitive = typeof attrs["sensitive"] === "boolean" ? attrs["sensitive"] : (variable.sensitive ?? false);
  if ((variable.sensitive ?? false) && !sensitive && attrs["value"] === undefined) sensitive = true;
  const suppliedValue = typeof attrs["value"] === "string" ? attrs["value"] : null;
  return { sensitive, suppliedValue };
}

async function resolveVariableStored(
  sensitive: boolean,
  suppliedValue: string | null,
  variable: VarItem,
): Promise<Readonly<{ value: string; valueEncrypted: string | null }>> {
  const unchangedSensitive =
    suppliedValue === null && sensitive && variable.sensitive === true && variable.valueEncrypted !== null;
  if (unchangedSensitive) return { value: variable.value, valueEncrypted: variable.valueEncrypted };
  // A value supplied in the PATCH is authoritative; otherwise keep the
  // stored value (decrypting an encrypted one). Flipping sensitive on
  // encrypts the existing plaintext (todo 169).
  return variableValueForWrite(
    sensitive,
    suppliedValue ?? (sensitive ? await variableValueForRead(variable) : variable.value),
  );
}

function resolveVariableFields(
  attrs: Readonly<Record<string, unknown>>,
  variable: VarItem,
): Readonly<{ key: string; category: string; hcl: boolean; description: string | null }> {
  const key = typeof attrs["key"] === "string" ? attrs["key"] : variable.key;
  const category = typeof attrs["category"] === "string" ? attrs["category"] : variable.category;
  const hcl = typeof attrs["hcl"] === "boolean" ? attrs["hcl"] : (variable.hcl ?? false);
  const description = typeof attrs["description"] === "string" ? attrs["description"] : variable.description;
  return { key, category, hcl, description };
}

type RetentionPolicyRow = typeof dataRetentionPolicies.$inferSelect;

function resolveRetentionCounts(
  attrs: Readonly<Record<string, unknown>>,
  existing: RetentionPolicyRow | undefined,
  policyType: string | null,
): Readonly<{ stateVersionsCount: number | null; deleteOlderThanNDays: number | null }> {
  const stateVersionsCount =
    typeof attrs["state-versions-count"] === "number"
      ? attrs["state-versions-count"]
      : (existing?.stateVersionsCount ?? null);
  const rawDeleteOlderThanNDays = attrs["delete-older-than-n-days"] ?? attrs["deleteOlderThanNDays"];
  const deleteOlderThanNDays =
    policyType === "data-retention-policy-dont-deletes"
      ? null
      : typeof rawDeleteOlderThanNDays === "number" &&
          Number.isInteger(rawDeleteOlderThanNDays) &&
          rawDeleteOlderThanNDays > 0
        ? rawDeleteOlderThanNDays
        : (existing?.deleteOlderThanNDays ?? null);
  return { stateVersionsCount, deleteOlderThanNDays };
}

function resolveRetentionAutoDestroy(
  attrs: Readonly<Record<string, unknown>>,
  existing: RetentionPolicyRow | undefined,
): Readonly<{ autoDestroyAt: string | null; autoDestroyActivityDuration: string | null }> {
  const autoDestroyAt =
    typeof attrs["auto-destroy-at"] === "string" ? attrs["auto-destroy-at"] : (existing?.autoDestroyAt ?? null);
  const autoDestroyActivityDuration =
    typeof attrs["auto-destroy-activity-duration"] === "string"
      ? attrs["auto-destroy-activity-duration"]
      : (existing?.autoDestroyActivityDuration ?? null);
  return { autoDestroyAt, autoDestroyActivityDuration };
}

function resolveRetentionValues(
  attrs: Readonly<Record<string, unknown>>,
  data: Record<string, unknown> | undefined,
  existing: RetentionPolicyRow | undefined,
  workspaceId: string,
) {
  const pid = existing?.id ?? newResourceId("drp");
  const policyType = typeof data?.["type"] === "string" ? data["type"] : null;
  const { stateVersionsCount, deleteOlderThanNDays } = resolveRetentionCounts(attrs, existing, policyType);
  const { autoDestroyAt, autoDestroyActivityDuration } = resolveRetentionAutoDestroy(attrs, existing);
  return {
    id: pid,
    workspaceId,
    stateVersionsCount,
    deleteOlderThanNDays,
    autoDestroyAt,
    autoDestroyActivityDuration,
    createdAt: existing?.createdAt ?? Date.now(),
  };
}

function parseWorkspaceUpdateBody(body: unknown): ParsedWorkspaceUpdate {
  const { attributes, rels } = updateBodySections(body);
  const rawTagBindings = rels["tag-bindings"] as Record<string, unknown> | undefined;
  const tagBindingsData = rawTagBindings !== undefined ? rawTagBindings["data"] : undefined;
  const tagBindings = tagBindingsData === undefined ? undefined : parseTagBindings(tagBindingsData);
  const rawAgentPoolId = attributes["agent-pool-id"] === "" ? null : attributes["agent-pool-id"];
  let executionMode = attributes["execution-mode"];
  if (executionMode === undefined && typeof attributes["operations"] === "boolean") {
    executionMode = attributes["operations"] ? "remote" : "local";
  }
  const name = typeof attributes["name"] === "string" ? attributes["name"] : undefined;
  return { attributes, rels, tagBindingsData, tagBindings, rawAgentPoolId, executionMode, name };
}

type WorkspaceUpdateScalars = Readonly<{
  attributes: Readonly<Record<string, unknown>>;
  workspace: DeepReadonly<typeof workspaces.$inferSelect>;
  tagBindingsData: unknown;
  tagBindings: readonly { key: string; value: string }[] | undefined;
  rawAgentPoolId: unknown;
  executionMode: unknown;
  name: string | undefined;
}>;

function validateRemoteStateFlags(
  attributes: Readonly<Record<string, unknown>>,
  workspace: DeepReadonly<typeof workspaces.$inferSelect>,
): string | null {
  const newGlobal =
    typeof attributes["global-remote-state"] === "boolean"
      ? attributes["global-remote-state"]
      : workspace.globalRemoteState;
  const newProject =
    typeof attributes["project-remote-state"] === "boolean"
      ? attributes["project-remote-state"]
      : workspace.projectRemoteState;
  if (newGlobal === true && newProject === true)
    return "global-remote-state and project-remote-state cannot both be true";
  return null;
}

function validateWorkspaceNameField(name: string | undefined): string | null {
  if (name !== undefined && !/^[A-Za-z0-9_-]+$/.test(name)) return "Invalid workspace name";
  return null;
}

function validateDescriptionField(attributes: Readonly<Record<string, unknown>>): string | null {
  const description = attributes["description"];
  if (description !== undefined && description !== null && typeof description !== "string")
    return "description must be a string or null";
  return null;
}

function validateSourceFields(attributes: Readonly<Record<string, unknown>>): string | null {
  const sourceName = attributes["source-name"];
  const sourceUrl = attributes["source-url"];
  if (
    (sourceName !== undefined && sourceName !== null && typeof sourceName !== "string") ||
    (sourceUrl !== undefined && sourceUrl !== null && typeof sourceUrl !== "string")
  ) {
    return "source-name and source-url must be strings or null";
  }
  return null;
}

function validateVersionAndBinaries(
  attributes: Readonly<Record<string, unknown>>,
  rawAgentPoolId: unknown,
  executionMode: unknown,
): string | null {
  const terraformVersion =
    typeof attributes["terraform-version"] === "string" ? attributes["terraform-version"] : undefined;
  if (terraformVersion !== undefined && !validateVersion(terraformVersion)) return "Invalid terraformVersion format";
  if (executionMode !== undefined && !isExecutionMode(executionMode))
    return "execution-mode must be remote, local, or agent";
  const iacBinary = attributes["iac-binary"];
  if (
    iacBinary !== undefined &&
    iacBinary !== null &&
    typeof iacBinary === "string" &&
    !["tofu", "terraform"].includes(iacBinary)
  ) {
    return "iac-binary must be tofu or terraform";
  }
  if (rawAgentPoolId !== undefined && rawAgentPoolId !== null && typeof rawAgentPoolId !== "string") {
    return "agent-pool-id must be a string or null";
  }
  return null;
}

function validateAutoDestroyFields(attributes: Readonly<Record<string, unknown>>): string | null {
  const rawAutoDestroyActivityDuration = attributes["auto-destroy-activity-duration"];
  if (
    rawAutoDestroyActivityDuration !== undefined &&
    rawAutoDestroyActivityDuration !== null &&
    !isAutoDestroyDuration(rawAutoDestroyActivityDuration)
  ) {
    return "auto-destroy-activity-duration must be null or a duration such as 14d or 24h";
  }
  const rawInheritsProjectAutoDestroy = attributes["inherits-project-auto-destroy"];
  if (rawInheritsProjectAutoDestroy !== undefined && typeof rawInheritsProjectAutoDestroy !== "boolean") {
    return "inherits-project-auto-destroy must be a boolean";
  }
  if (rawAutoDestroyActivityDuration !== undefined && rawInheritsProjectAutoDestroy === true) {
    return "An auto-destroy override cannot also inherit from the project";
  }
  return null;
}

function validateVersionExecutionAndDestroy(
  attributes: Readonly<Record<string, unknown>>,
  rawAgentPoolId: unknown,
  executionMode: unknown,
): string | null {
  const binariesError = validateVersionAndBinaries(attributes, rawAgentPoolId, executionMode);
  if (binariesError !== null) return binariesError;
  return validateAutoDestroyFields(attributes);
}

function validateOwnershipFields(attributes: Readonly<Record<string, unknown>>): string | null {
  const rawOwnedByType = attributes["owned-by-type"];
  if (
    rawOwnedByType !== undefined &&
    rawOwnedByType !== null &&
    !["team", "user", "service"].includes(rawOwnedByType as string)
  ) {
    return "owned-by-type must be team, user, or service";
  }
  const rawOwnedById = attributes["owned-by-id"];
  if (rawOwnedById !== undefined && rawOwnedById !== null && typeof rawOwnedById !== "string") {
    return "owned-by-id must be a string or null";
  }
  const rawContactEmail = attributes["contact-email"];
  if (
    rawContactEmail !== undefined &&
    rawContactEmail !== null &&
    (typeof rawContactEmail !== "string" || rawContactEmail.length > 254)
  ) {
    return "contact-email must be a string under 255 characters";
  }
  return null;
}

function validateHyokField(attributes: Readonly<Record<string, unknown>>): string | null {
  const value = attributes["hyok-enabled"];
  if (value !== undefined && typeof value !== "boolean") return "hyok-enabled must be a boolean";
  return null;
}

function validateWorkspaceUpdateScalars(args: WorkspaceUpdateScalars): string | null {
  const hyokError = validateHyokField(args.attributes);
  if (hyokError !== null) return hyokError;
  if (args.attributes["hyok-enabled"] === false && args.workspace.hyokEnabled)
    return "HYOK enablement cannot be disabled";
  const flagsError = validateRemoteStateFlags(args.attributes, args.workspace);
  if (flagsError !== null) return flagsError;
  if (args.tagBindingsData !== undefined && args.tagBindings === undefined) return "Invalid tag bindings";
  const nameError = validateWorkspaceNameField(args.name);
  if (nameError !== null) return nameError;
  const descriptionError = validateDescriptionField(args.attributes);
  if (descriptionError !== null) return descriptionError;
  const sourceError = validateSourceFields(args.attributes);
  if (sourceError !== null) return sourceError;
  const versionError = validateVersionExecutionAndDestroy(args.attributes, args.rawAgentPoolId, args.executionMode);
  if (versionError !== null) return versionError;
  return validateOwnershipFields(args.attributes);
}

async function resolveUpdateWorkingDirectory(
  attributes: Readonly<Record<string, unknown>>,
  workspace: DeepReadonly<typeof workspaces.$inferSelect>,
): Promise<{ dir: string | null } | { error: string }> {
  const workingDirectory = attributes["working-directory"];
  let dir = workspace.workingDirectory;
  if (workingDirectory !== undefined && typeof workingDirectory === "string") {
    try {
      dir = normalizeWorkingDirectory(workingDirectory);
    } catch (error: unknown) {
      return { error: error instanceof Error ? error.message : "Invalid working directory" };
    }
  }
  if (workingDirectory === undefined || dir === null) return { dir };
  const latestCv = await db.query.configurationVersions.findFirst({
    where: and(eq(configurationVersions.workspaceId, workspace.id), eq(configurationVersions.status, "uploaded")),
    orderBy: [desc(configurationVersions.createdAt)],
    columns: { archivePath: true },
  });
  const cvArchivePath = latestCv?.archivePath;
  if (typeof cvArchivePath !== "string" || cvArchivePath === "" || !(await Bun.file(cvArchivePath).exists()))
    return { dir };
  const members = await listArchiveMembers(cvArchivePath);
  if (members === null) {
    return { error: "working-directory could not be validated: the latest configuration archive cannot be listed" };
  }
  // Issue #628: fail at save when an explicitly set directory matches
  // nothing in the latest configuration instead of failing mid-plan.
  // Skipped when no readable configuration exists yet; drift after save
  // still surfaces the worker error naming the directory.
  if (!archiveContainsWorkingDir(members, dir)) {
    const tops = summarizeTopLevelEntries(members);
    return {
      error:
        "working-directory " +
        JSON.stringify(dir) +
        " matches no directory in the latest configuration version" +
        (tops.length === 0 ? "." : " (top-level entries: " + tops.join(", ") + ")"),
    };
  }
  return { dir };
}

async function checkDuplicateWorkspaceName(
  name: string | undefined,
  workspace: DeepReadonly<typeof workspaces.$inferSelect>,
): Promise<string | null> {
  if (name === undefined || name === workspace.name) return null;
  const duplicate = await findWorkspaceByName(workspace.orgId, name);
  if (duplicate !== undefined && duplicate.id !== workspace.id)
    return "Workspace name already exists in this organization";
  return null;
}

async function resolveCurrentProject(
  orgId: string,
  projectId: string,
): Promise<{ project: typeof projects.$inferSelect } | { error: string }> {
  const current = await db.query.projects.findFirst({
    where: and(eq(projects.id, projectId), eq(projects.orgId, orgId)),
  });
  if (current === undefined) return { error: "Project must belong to the workspace organization" };
  return { project: current };
}

function updateProjectIdFromRel(projectRel: unknown): { id: string } | { error: string } {
  const relationship =
    typeof projectRel === "object" && projectRel !== null ? (projectRel as Record<string, unknown>) : {};
  const projectData =
    typeof relationship["data"] === "object" && relationship["data"] !== null
      ? (relationship["data"] as Record<string, unknown>)
      : {};
  if (projectData["type"] !== undefined && projectData["type"] !== "projects") {
    return { error: "Invalid project relationship" };
  }
  return { id: typeof projectData["id"] === "string" ? projectData["id"] : "" };
}

async function resolveUpdateProject(
  rels: Readonly<Record<string, unknown>>,
  workspace: DeepReadonly<typeof workspaces.$inferSelect>,
): Promise<{ project: typeof projects.$inferSelect } | { error: string }> {
  const projectRel = rels["project"];
  if (projectRel === undefined && workspace.projectId !== null) {
    return resolveCurrentProject(workspace.orgId, workspace.projectId);
  }
  if (
    projectRel === undefined ||
    (typeof projectRel === "object" && projectRel !== null && (projectRel as Record<string, unknown>)["data"] === null)
  ) {
    return { project: await ensureDefaultProject(workspace.orgId) };
  }
  const idOrError = updateProjectIdFromRel(projectRel);
  if ("error" in idOrError) return idOrError;
  const found = await db.query.projects.findFirst({
    where: and(eq(projects.id, idOrError.id), eq(projects.orgId, workspace.orgId)),
  });
  if (found === undefined) return { error: "Project must belong to the workspace organization" };
  return { project: found };
}

type ResolvedEffectiveExecution = Readonly<{
  mode: string;
  poolId: string | null;
}>;

function resolveEffectiveExecution(
  args: Readonly<{
    executionMode: unknown;
    rawAgentPoolId: string | null | undefined;
    overwritesExecutionMode: boolean;
    overwritesAgentPool: boolean;
    workspace: DeepReadonly<typeof workspaces.$inferSelect>;
    project: typeof projects.$inferSelect;
  }>,
): ResolvedEffectiveExecution | { error: string } {
  const mode = args.overwritesExecutionMode
    ? typeof args.executionMode === "string"
      ? args.executionMode
      : args.workspace.executionMode
    : (args.project.defaultExecutionMode ?? "remote");
  const poolId =
    mode === "agent"
      ? args.overwritesAgentPool
        ? args.rawAgentPoolId !== undefined
          ? args.rawAgentPoolId
          : args.workspace.agentPoolId
        : args.project.defaultAgentPoolId
      : null;
  if (mode === "agent" && poolId === null) return { error: "An agent pool is required for agent execution mode" };
  if (mode !== "agent" && typeof args.rawAgentPoolId === "string")
    return { error: "agent-pool-id is only valid for agent execution mode" };
  return { mode, poolId };
}

async function checkAgentPoolAccess(
  poolId: string | null,
  orgId: string,
  workspaceId: string,
  projectId: string,
): Promise<string | null> {
  if (poolId === null) return null;
  const pool = await db.query.agentPools.findFirst({ where: eq(agentPools.id, poolId) });
  if (pool?.orgId !== orgId) return "Agent pool must belong to the workspace organization";
  if (!(await agentPoolAllowsWorkspace(pool, workspaceId, projectId)))
    return "Agent pool is not allowed for this workspace or project";
  return null;
}

type ResolvedAutoDestroy = Readonly<{
  inherits: boolean;
  duration: string | null | undefined;
}>;

function resolveAutoDestroyFields(
  rawDuration: string | null | undefined,
  rawInherits: unknown,
  workspace: DeepReadonly<typeof workspaces.$inferSelect>,
  project: typeof projects.$inferSelect,
): ResolvedAutoDestroy {
  const inherits =
    rawDuration !== undefined
      ? false
      : rawInherits === true
        ? true
        : rawInherits === false
          ? false
          : workspace.inheritsProjectAutoDestroy;
  const duration =
    rawDuration !== undefined
      ? rawDuration
      : inherits
        ? project.autoDestroyActivityDuration
        : workspace.autoDestroyActivityDuration;
  return { inherits, duration };
}

async function checkLockedInheritedTag(
  workspace: DeepReadonly<typeof workspaces.$inferSelect>,
  newProjectId: string,
  tagBindings: readonly { key: string; value: string }[] | undefined,
): Promise<string | null> {
  const overrideKeys =
    tagBindings !== undefined
      ? tagBindings.map((binding): string => binding.key)
      : newProjectId !== workspace.projectId
        ? (
            await db.query.workspaceTags.findMany({
              where: eq(workspaceTags.workspaceId, workspace.id),
              columns: { key: true },
            })
          ).map((tag: Readonly<{ key: string }>): string => tag.key)
        : [];
  const lockedTagKey = await findLockedInheritedTagKey(workspace.orgId, newProjectId, overrideKeys);
  if (lockedTagKey !== undefined) return `Tag key "${lockedTagKey}" cannot override its inherited project tag`;
  return null;
}

function triggerPreviewWorkAllowed(patterns: readonly string[], fileCount: number): boolean {
  return (
    patterns.length <= MAX_TRIGGER_PATTERNS &&
    !patterns.some((pattern): boolean => pattern.length > MAX_TRIGGER_PATTERN_LENGTH) &&
    patterns.length * fileCount <= MAX_TRIGGER_PREVIEW_COMPARISONS
  );
}

function validateTriggerFields(attributes: Readonly<Record<string, unknown>>): string | null {
  // Issue #628: fail at save on trigger entries that can never match
  // (non-strings, blanks) instead of silently matching nothing at webhook
  // time. Well-typed patterns stay accepted: preview them below.
  if (Array.isArray(attributes["trigger-prefixes"])) {
    const badPrefixes = invalidTriggerPrefixIndexes(attributes["trigger-prefixes"] as unknown[]);
    if (badPrefixes.length > 0) {
      return "trigger-prefixes entries must be non-blank strings (indexes: " + badPrefixes.join(", ") + ")";
    }
  }
  if (Array.isArray(attributes["trigger-patterns"])) {
    if (attributes["trigger-patterns"].length > MAX_TRIGGER_PATTERNS)
      return `trigger-patterns must contain at most ${MAX_TRIGGER_PATTERNS} entries`;
    const badPatterns = invalidTriggerPatternIndexes(attributes["trigger-patterns"] as unknown[]);
    if (badPatterns.length > 0) {
      return (
        `trigger-patterns entries must be non-blank strings of at most ${MAX_TRIGGER_PATTERN_LENGTH} characters (indexes: ` +
        badPatterns.join(", ") +
        ")"
      );
    }
  }
  return null;
}

function booleanUpdateField(value: unknown, fallback: boolean | null): boolean | null {
  return typeof value === "boolean" ? value : fallback;
}

function nullableStringUpdateField(value: unknown, fallback: string | null): string | null {
  if (typeof value === "string") return value;
  if (value === null) return null;
  return fallback;
}

function stringArrayUpdateField(value: unknown, fallback: readonly string[] | null): string[] | null {
  if (Array.isArray(value)) return value as string[];
  if (fallback === null) return null;
  return [...fallback];
}

type WorkspaceUpdateRowArgs = Readonly<{
  attributes: Readonly<Record<string, unknown>>;
  workspace: DeepReadonly<typeof workspaces.$inferSelect>;
  name: string | undefined;
  executionMode: string;
  agentPoolId: string | null;
  newProjectId: string;
  autoDestroy: ResolvedAutoDestroy;
  workspaceSettingOverwrites: Record<string, boolean>;
  normalizedWorkingDirectory: string | null;
}>;

function buildWorkspaceUpdateRow(args: WorkspaceUpdateRowArgs): Partial<typeof workspaces.$inferInsert> {
  const { attributes, workspace } = args;
  return {
    name: args.name ?? workspace.name,
    description: nullableStringUpdateField(attributes["description"], workspace.description),
    projectId: args.newProjectId,
    // Never copy a stale false flag into an unrelated concurrent update.
    ...(attributes["hyok-enabled"] === true ? { hyokEnabled: true } : {}),
    autoApply: booleanUpdateField(attributes["auto-apply"], workspace.autoApply),
    autoApplyRunTrigger: booleanUpdateField(attributes["auto-apply-run-trigger"], workspace.autoApplyRunTrigger),
    fileTriggersEnabled: booleanUpdateField(attributes["file-triggers-enabled"], workspace.fileTriggersEnabled),
    triggerPrefixes: stringArrayUpdateField(attributes["trigger-prefixes"], workspace.triggerPrefixes),
    triggerPatterns: stringArrayUpdateField(attributes["trigger-patterns"], workspace.triggerPatterns),
    vcsRepo: workspace.vcsRepo,
    queueAllRuns: booleanUpdateField(attributes["queue-all-runs"], workspace.queueAllRuns),
    speculativeEnabled: booleanUpdateField(attributes["speculative-enabled"], workspace.speculativeEnabled),
    allowDestroyPlan: booleanUpdateField(attributes["allow-destroy-plan"], workspace.allowDestroyPlan),
    globalRemoteState: booleanUpdateField(attributes["global-remote-state"], workspace.globalRemoteState),
    projectRemoteState: booleanUpdateField(attributes["project-remote-state"], workspace.projectRemoteState),
    executionMode: args.executionMode,
    agentPoolId: args.agentPoolId,
    assessmentsEnabled: booleanUpdateField(attributes["assessments-enabled"], workspace.assessmentsEnabled),
    autoDestroyAt:
      typeof attributes["auto-destroy-at"] === "string" ? attributes["auto-destroy-at"] : workspace.autoDestroyAt,
    autoDestroyActivityDuration: args.autoDestroy.duration,
    inheritsProjectAutoDestroy: args.autoDestroy.inherits,
    settingOverwrites: args.workspaceSettingOverwrites,
    terraformVersion:
      typeof attributes["terraform-version"] === "string"
        ? attributes["terraform-version"]
        : workspace.terraformVersion,
    workingDirectory: args.normalizedWorkingDirectory,
    sourceName: nullableStringUpdateField(attributes["source-name"], workspace.sourceName),
    sourceUrl: nullableStringUpdateField(attributes["source-url"], workspace.sourceUrl),
    source: typeof attributes["source"] === "string" ? attributes["source"] : workspace.source,
    iacBinary: nullableStringUpdateField(attributes["iac-binary"], workspace.iacBinary),
    ownedByType: nullableStringUpdateField(attributes["owned-by-type"], workspace.ownedByType),
    ownedById: nullableStringUpdateField(attributes["owned-by-id"], workspace.ownedById),
    contactEmail: nullableStringUpdateField(attributes["contact-email"], workspace.contactEmail),
  };
}

type WorkspaceUpdateTxArgs = Readonly<{
  row: Partial<typeof workspaces.$inferInsert>;
  vcsRepo: unknown;
  orgId: string;
  vcsRepoFallback: DeepReadonly<WorkspaceVcsRepo> | null | undefined;
  tagBindings: readonly { key: string; value: string }[] | undefined;
  workspaceId: string;
  rejectsEnabledHyok: boolean;
}>;

async function applyWorkspaceUpdateTx(tx: unknown, args: WorkspaceUpdateTxArgs): Promise<string | null> {
  const database = tx as typeof db;
  if (args.vcsRepo !== undefined) {
    const normalized = await normalizeVcsRepo(args.vcsRepo, args.orgId, args.vcsRepoFallback ?? undefined, database);
    if ("error" in normalized) return normalized.error;
    args.row.vcsRepo = normalized.value;
  }
  const changed = await database
    .update(workspaces)
    .set(args.row)
    .where(
      and(eq(workspaces.id, args.workspaceId), args.rejectsEnabledHyok ? eq(workspaces.hyokEnabled, false) : undefined),
    )
    .returning({ id: workspaces.id });
  if (changed.length === 0) return "HYOK enablement cannot be disabled";
  if (args.tagBindings !== undefined) {
    await database.delete(workspaceTags).where(eq(workspaceTags.workspaceId, args.workspaceId));
    if (args.tagBindings.length > 0) {
      await database.insert(workspaceTags).values(
        args.tagBindings.map(
          (
            b: Readonly<{ key: string; value: string }>,
          ): { id: string; workspaceId: string; key: string; value: string } => ({
            id: crypto.randomUUID(),
            workspaceId: args.workspaceId,
            ...b,
          }),
        ),
      );
    }
  }
  return null;
}

async function persistWorkspaceUpdate(
  args: WorkspaceUpdateTxArgs,
): Promise<{ saved: typeof workspaces.$inferSelect } | { error: string }> {
  const vcsError = await db.transaction(async (tx): Promise<string | null> => applyWorkspaceUpdateTx(tx, args));
  if (vcsError !== null) return { error: vcsError };
  const saved = await db.query.workspaces.findFirst({ where: eq(workspaces.id, args.workspaceId) });
  if (saved === undefined) throw new Error("Unable to update workspace");
  scheduleExplorerInventory(saved.id);
  return { saved };
}

function applyExecutionOverwrites(
  overwrites: Record<string, boolean>,
  executionMode: unknown,
  rawAgentPoolId: unknown,
  suppliedOverwrites: Record<string, unknown> | undefined,
): void {
  if (executionMode !== undefined) overwrites["execution-mode"] = true;
  if (rawAgentPoolId !== undefined && suppliedOverwrites?.["agent-pool"] === undefined) overwrites["agent-pool"] = true;
}

function workspaceOrgOption(orgName: string | null | undefined): Readonly<{ orgName: string | null }> {
  // exactOptionalPropertyTypes: the resource options omit orgName when it is
  // undefined but reject an explicit undefined, so normalize it here.
  return { orgName: orgName ?? null };
}

function tagEntryFromItem(item: unknown): Readonly<{ key: string; value: string }> | null {
  if (item === null || typeof item !== "object") return null;
  const itemObj = item as Record<string, unknown>;
  const attrs =
    typeof itemObj["attributes"] === "object" && itemObj["attributes"] !== null
      ? (itemObj["attributes"] as Record<string, unknown>)
      : {};
  const keyVal = attrs["key"] ?? itemObj["id"];
  const key = typeof keyVal === "string" ? keyVal : "";
  if (key === "") return null;
  return { key, value: typeof attrs["value"] === "string" ? attrs["value"] : "" };
}

function parseTagEntries(body: unknown): Map<string, string> {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const items = payload["data"];
  const entries = new Map<string, string>();
  for (const item of Array.isArray(items) ? items : []) {
    const entry = tagEntryFromItem(item);
    if (entry !== null) entries.set(entry.key, entry.value);
  }
  return entries;
}

async function rejectLockedInheritedTag(
  ws: WsItem,
  entries: ReadonlyMap<string, string>,
  set: SetObj,
): Promise<WorkspaceUpdateFailure | null> {
  const lockedTagKey = await findLockedInheritedTagKey(ws.orgId, ws.projectId, [...entries.keys()]);
  if (lockedTagKey === undefined) return null;
  return failWorkspaceUpdate(set, 422, `Tag key "${lockedTagKey}" cannot override its inherited project tag`);
}

async function readmeArchivePath(configurationVersionId: string): Promise<string | null> {
  const configuration = await db.query.configurationVersions.findFirst({
    where: eq(configurationVersions.id, configurationVersionId),
  });
  const archivePath = configuration?.archivePath;
  if (archivePath === null || archivePath === undefined || !(await Bun.file(archivePath).exists())) return null;
  return archivePath;
}

async function findNamedWorkspace(
  orgId: string,
  workspaceName: string,
  actor: ActorScope,
): Promise<WsItem | undefined> {
  const ws = await db.query.workspaces.findFirst({
    where: and(eq(workspaces.orgId, orgId), eq(workspaces.name, workspaceName)),
  });
  if (ws === undefined) return undefined;
  const hasRead = await checkWorkspacePermission(ws, actor.actorId, actor.actorOrgId, actor.actorTeamId, "read");
  return hasRead ? ws : undefined;
}

async function workspaceIfMatchFailure(
  request: ParamCtx["request"],
  ws: WsItem,
  org: Awaited<ReturnType<typeof cachedOrgById>>,
  actor: ActorScope,
  set: SetObj,
): Promise<WorkspaceUpdateFailure | null> {
  const ifMatch = request.headers.get("if-match");
  if (ifMatch === null || ifMatch.trim() === "*") return null;
  const currentResource = await workspaceResource(
    ws,
    org?.defaultIacBinary,
    await resourcePermissions(ws, actor.actorId, actor.actorOrgId, actor.actorTeamId),
    { orgName: org?.name ?? null },
  );
  if (ifMatchSatisfied(request, { data: currentResource })) return null;
  (set as { status: number }).status = 412;
  return { errors: [{ status: "412", title: "Precondition Failed" }] };
}

function resolveUnlockOwner(
  ws: WsItem,
  principal: LockPrincipal,
): Readonly<{ ownerless: boolean } | { error: string }> {
  const ownerlessLegacyLock = ws.lockOwnerType === null && ws.lockOwnerId === null;
  if (!ownerlessLegacyLock && !ownsWorkspaceLock(ws, principal)) {
    return { error: "Only the lock owner can unlock this workspace" };
  }
  return { ownerless: ownerlessLegacyLock };
}

async function forceUnlockRefusal(body: unknown, ws: WsItem, set: SetObj): Promise<WorkspaceUpdateFailure | null> {
  // Issue #617: a lock held by a live run must not be swept away silently —
  // a second apply could be handed the workspace while the first is still
  // writing. Require an explicit force flag for those; stale and manual
  // locks unlock as before.
  const payload =
    body !== null && typeof body === "object" ? (body as { data?: { attributes?: Record<string, unknown> } }) : {};
  const force = payload.data?.attributes?.["force"] === true;
  if (force) return null;
  const { isLiveRunLock } = await import("../lib/agent-jobs");
  if (await isLiveRunLock(ws)) {
    return failWorkspaceUpdate(
      set,
      422,
      `Workspace lock is held by a live run (${ws.lockOwnerId ?? "unknown"}); cancel or discard the run first, or retry with force to override`,
    );
  }
  return null;
}

async function lockedWorkspaceResource(
  ws: WsItem,
  org: Awaited<ReturnType<typeof cachedOrgById>>,
  actor: ActorScope,
  lock: Readonly<{
    locked: boolean;
    lockedReason: string | null;
    lockOwnerType: string | null;
    lockOwnerId: string | null;
    lockedAt: number | null;
  }>,
): Promise<Record<string, unknown>> {
  return workspaceResource(
    {
      ...ws,
      locked: lock.locked,
      lockedReason: lock.lockedReason,
      lockOwnerType: lock.lockOwnerType,
      lockOwnerId: lock.lockOwnerId,
      lockedAt: lock.lockedAt,
    },
    org?.defaultIacBinary,
    await resourcePermissions(ws, actor.actorId, actor.actorOrgId, actor.actorTeamId),
    { orgName: org?.name ?? null },
  );
}

async function persistHyokOnlyUpdate(
  attributes: Readonly<Record<string, unknown>>,
  relationships: Readonly<Record<string, unknown>>,
  workspaceId: string,
): Promise<{ saved: typeof workspaces.$inferSelect } | { error: string } | null> {
  const hyokEnabled = attributes["hyok-enabled"];
  if (
    typeof hyokEnabled !== "boolean" ||
    Object.keys(attributes).length !== 1 ||
    Object.keys(relationships).length !== 0
  )
    return null;
  // The provider manages enablement separately from workspace settings.
  // Write only its column so a concurrent settings PATCH keeps its values.
  const [saved] = await db
    .update(workspaces)
    .set({ hyokEnabled })
    .where(and(eq(workspaces.id, workspaceId), hyokEnabled ? undefined : eq(workspaces.hyokEnabled, false)))
    .returning();
  return saved === undefined ? { error: "HYOK enablement cannot be disabled" } : { saved };
}

type WorkspaceUpdatePrincipal = Readonly<{
  userId: string | undefined;
  principalOrgId: string | null;
  teamId: string | null;
}>;

async function workspaceUpdateResultResponse(
  result: DeepReadonly<{ saved: typeof workspaces.$inferSelect } | { error: string }>,
  defaultIacBinary: string | null | undefined,
  principal: WorkspaceUpdatePrincipal,
  set: SetObj,
  orgName?: string | null,
): Promise<unknown> {
  if ("error" in result) return failWorkspaceUpdate(set, 422, result.error);
  return {
    data: await workspaceResource(
      result.saved,
      defaultIacBinary,
      await resourcePermissions(result.saved, principal.userId, principal.principalOrgId, principal.teamId),
      workspaceOrgOption(orgName),
    ),
  };
}

async function updateWorkspaceResponse(
  workspace: DeepReadonly<typeof workspaces.$inferSelect>,
  defaultIacBinary: string | null | undefined,
  principal: WorkspaceUpdatePrincipal,
  body: unknown,
  set: SetObj,
  orgName?: string | null,
): Promise<unknown> {
  const parsed = parseWorkspaceUpdateBody(body);
  const attributes = parsed.attributes;
  const scalarsError = validateWorkspaceUpdateScalars({
    attributes,
    workspace,
    tagBindingsData: parsed.tagBindingsData,
    tagBindings: parsed.tagBindings,
    rawAgentPoolId: parsed.rawAgentPoolId,
    executionMode: parsed.executionMode,
    name: parsed.name,
  });
  if (scalarsError !== null) return failWorkspaceUpdate(set, 422, scalarsError);

  const hyokOnly = await persistHyokOnlyUpdate(attributes, parsed.rels, workspace.id);
  if (hyokOnly !== null) return workspaceUpdateResultResponse(hyokOnly, defaultIacBinary, principal, set, orgName);

  const workingDir = await resolveUpdateWorkingDirectory(attributes, workspace);
  if ("error" in workingDir) return failWorkspaceUpdate(set, 422, workingDir.error);
  const normalizedWorkingDirectory = workingDir.dir;
  const duplicateError = await checkDuplicateWorkspaceName(parsed.name, workspace);
  if (duplicateError !== null) return failWorkspaceUpdate(set, 409, duplicateError);
  const project = await resolveUpdateProject(parsed.rels, workspace);
  if ("error" in project) return failWorkspaceUpdate(set, 422, project.error);
  const newProjectId = project.project.id;
  if (
    parsed.rels["project"] !== undefined &&
    newProjectId !== workspace.projectId &&
    !(await checkProjectWorkspaceOperation(
      newProjectId,
      workspace.orgId,
      principal.userId,
      principal.principalOrgId,
      principal.teamId,
      "move",
      [workspace.id],
    ))
  ) {
    return failWorkspaceUpdate(set, 403, "Forbidden");
  }
  const rawSettingOverwrites = attributes["setting-overwrites"];
  const parsedOverwrites = parseSettingOverwrites(rawSettingOverwrites, workspace.settingOverwrites);
  if ("error" in parsedOverwrites) return failWorkspaceUpdate(set, 422, parsedOverwrites.error);
  const suppliedOverwrites = rawSettingOverwrites as Record<string, unknown> | undefined;
  const workspaceSettingOverwrites: Record<string, boolean> = {
    "agent-pool": false,
    ...parsedOverwrites.value,
  };
  applyExecutionOverwrites(workspaceSettingOverwrites, parsed.executionMode, parsed.rawAgentPoolId, suppliedOverwrites);
  // Boundary narrowing: validateWorkspaceUpdateScalars already rejected a
  // non-string agent-pool-id and a malformed auto-destroy duration, so the
  // unknown payload values are safe to treat with their validated types here.
  const agentPoolId = parsed.rawAgentPoolId as string | null | undefined;
  const autoDestroyDuration = attributes["auto-destroy-activity-duration"] as string | null | undefined;
  const effective = resolveEffectiveExecution({
    executionMode: parsed.executionMode,
    rawAgentPoolId: agentPoolId,
    overwritesExecutionMode: workspaceSettingOverwrites["execution-mode"] === true,
    overwritesAgentPool: workspaceSettingOverwrites["agent-pool"] === true,
    workspace,
    project: project.project,
  });
  if ("error" in effective) return failWorkspaceUpdate(set, 422, effective.error);
  const effectiveExecutionMode = effective.mode;
  const effectiveAgentPoolId = effective.poolId;
  const poolError = await checkAgentPoolAccess(effectiveAgentPoolId, workspace.orgId, workspace.id, newProjectId);
  if (poolError !== null) return failWorkspaceUpdate(set, 422, poolError);
  const autoDestroy = resolveAutoDestroyFields(
    autoDestroyDuration,
    attributes["inherits-project-auto-destroy"],
    workspace,
    project.project,
  );
  const lockedError = await checkLockedInheritedTag(workspace, newProjectId, parsed.tagBindings);
  if (lockedError !== null) return failWorkspaceUpdate(set, 422, lockedError);
  // Issue #628: fail at save on trigger entries that can never match
  // (non-strings, blanks) instead of silently matching nothing at webhook
  // time. Well-typed patterns stay accepted: preview them below.
  const triggerError = validateTriggerFields(attributes);
  if (triggerError !== null) return failWorkspaceUpdate(set, 422, triggerError);
  const updated = buildWorkspaceUpdateRow({
    attributes,
    workspace,
    name: parsed.name,
    executionMode: effectiveExecutionMode,
    agentPoolId: effectiveAgentPoolId,
    newProjectId,
    autoDestroy,
    workspaceSettingOverwrites,
    normalizedWorkingDirectory,
  });

  const persisted = await persistWorkspaceUpdate({
    row: updated,
    vcsRepo: attributes["vcs-repo"],
    orgId: workspace.orgId,
    vcsRepoFallback: workspace.vcsRepo,
    tagBindings: parsed.tagBindings,
    workspaceId: workspace.id,
    rejectsEnabledHyok: attributes["hyok-enabled"] === false,
  });
  return workspaceUpdateResultResponse(persisted, defaultIacBinary, principal, set, orgName);
}
