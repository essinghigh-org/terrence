import {
  isPolicyEvaluationCheckpoint,
  overridableWorkspacePolicyChecks,
  workspacePolicyExecutionError,
  policyFailureIsOverridable,
} from "../lib/workspace-policy-gate";
import {
  type PolicyDatabase,
  detachManualPolicies,
  hasManualLinks,
  inPolicySet,
  lockPolicies,
  lockPolicySets,
  policyInOrganization,
  policyLinksForSets,
  policySetIdsByPolicy,
  policyTransactionOptions,
  shareablePolicy,
  versionedPolicySetIds,
} from "../lib/policy-membership";
import { auditLogValues } from "../lib/audit-trail";
import { parseAzureDevOpsRepository } from "../lib/azure-devops";
import { newResourceId } from "../lib/resource-id";
import { Elysia } from "elysia";
import { db } from "../db";
import {
  policySets,
  policySetVersions,
  policySetPolicies,
  policySetWorkspaces,
  policySetProjects,
  policySetStacks,
  stacks,
  policySetExclusions,
  policySetProjectExclusions,
  policySetTagSelectors,
  policySetParameters,
  policies,
  policyChecks,
  auditLogs,
  projects,
  runs,
  workspaces,
  organizations,
  oauthClients,
  oauthTokens,
  githubAppInstallations,
  type users,
} from "../db/schema";
import {
  eq,
  and,
  inArray,
  asc,
  isNull,
  isNotNull,
  like,
  ilike,
  count,
  exists,
  notExists,
  or,
  not,
  getTableColumns,
  sql,
  type SQL,
} from "drizzle-orm";
import { isPostgres } from "../db/driver";
import {
  checkOrganizationPermission,
  checkWorkspacePermission,
  signedApiURL,
  validSignedApiURL,
  pageRequest,
  pagination,
  type DeepReadonly,
} from "../lib/utils";
import { organizationName } from "../lib/response";
import { authPlugin } from "../auth";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { cachedOrgByName } from "../lib/cached-lookups";
import { variableValueForRead, variableValueForWrite } from "../lib/variable-crypto";
import { vcsRepoResource } from "../lib/vcs-repo";
import { parsePersistedStatusMetadata } from "../lib/validation";

const POLICY_ARCHIVE_DIR = resolve(
  process.env["STORAGE_DIR"] ?? join(import.meta.dir, "../../storage"),
  "policy-set-versions",
);

type SetObj = Readonly<{ status?: number | string; headers: Readonly<Record<string, string | number>> }>;

type ParamCtx = Readonly<{
  readonly params: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly user?: Readonly<typeof users.$inferSelect> | null;
  readonly orgId: string | null;
  readonly teamId: string | null;
  readonly request: Readonly<{ readonly url: string; readonly arrayBuffer: () => Promise<ArrayBuffer> }>;
  readonly set: SetObj;
}>;

type PsItem = DeepReadonly<typeof policySets.$inferSelect>;
type PolItem = DeepReadonly<typeof policies.$inferSelect>;
type PcItem = DeepReadonly<typeof policyChecks.$inferSelect>;
type ParamItem = DeepReadonly<typeof policySetParameters.$inferSelect>;
type PolicySetVersionItem = DeepReadonly<typeof policySetVersions.$inferSelect>;
type PolicySetVcsRepo = NonNullable<typeof policySets.$inferSelect.vcsRepo>;

/** Audit finding 6: the CLI hydrates policy checks from run linkage and
 * (a) prints scope (empty renders "Unknown policy check"), (b) dereferences
 * actions/permissions on soft_failed (absent would nil-panic), and (c) fails
 * hard on unknown statuses — so "failed" serializes as "hard_failed". */
function policyCheckStatus(check: PcItem): string {
  return check.status === "failed" ? "hard_failed" : check.status;
}

function policyCheckResource(
  check: PcItem,
  policy: PolItem | undefined,
  options?: Readonly<{ isOverridable?: boolean; canOverride?: boolean }>,
): Record<string, unknown> {
  return {
    id: check.id,
    type: "policy-checks",
    attributes: {
      status: policyCheckStatus(check),
      result: check.result,
      scope: "organization",
      actions: { "is-overridable": options?.isOverridable ?? false },
      permissions: { "can-override": options?.canOverride ?? false },
      "policy-name": policy?.name ?? null,
      "enforcement-level": policy?.enforcementLevel ?? null,
      "created-at": new Date(check.createdAt).toISOString(),
    },
  };
}

function allowsManagedPolicies(set: PsItem, versioned: ReadonlySet<string>): boolean {
  return set.vcsRepo === null && set.kind !== "tfpolicy" && !versioned.has(set.id);
}

async function policySetAttributes(
  policySet: PsItem,
  versioned?: ReadonlySet<string>,
): Promise<Record<string, unknown>> {
  const selectors = await db.query.policySetTagSelectors.findMany({
    where: eq(policySetTagSelectors.policySetId, policySet.id),
  });
  return {
    name: policySet.name,
    "allows-managed-policies": allowsManagedPolicies(
      policySet,
      versioned ?? (await versionedPolicySetIds(db, [policySet.id])),
    ),
    description: policySet.description,
    kind: policySet.kind,
    global: policySet.global,
    overridable: policySet.overridable,
    "agent-enabled": policySet.agentEnabled ?? false,
    "tag-selector-matching-logic": policySet.tagMatchLogic,
    "policy-tool-version": policySet.policyToolVersion,
    "policies-path": policySet.policiesPath,
    "policy-update-patterns": policySet.policyUpdatePatterns,
    "vcs-repo": vcsRepoResource(policySet.vcsRepo),
    "tag-selectors": selectors.map(
      (s): Record<string, unknown> => ({
        "tag-key": s.key,
        "tag-value": s.value,
        "is-exclude": s.isExclude === true,
      }),
    ),
  };
}

// Full the reference format policy-set relationship shape. The provider's workspace/project
// policy-set resources read the attached workspaces/projects back from the
// policy-set resource, so these must be populated.
async function policySetRelationships(policySet: PsItem): Promise<Record<string, unknown>> {
  const [workspaceLinks, projLinks, exclLinks, projExclLinks, policyRows, stackLinks] = await Promise.all([
    db.query.policySetWorkspaces.findMany({ where: eq(policySetWorkspaces.policySetId, policySet.id) }),
    db.query.policySetProjects.findMany({ where: eq(policySetProjects.policySetId, policySet.id) }),
    db.query.policySetExclusions.findMany({ where: eq(policySetExclusions.policySetId, policySet.id) }),
    db.query.policySetProjectExclusions.findMany({ where: eq(policySetProjectExclusions.policySetId, policySet.id) }),
    policyLinksForSets(db, [policySet.id], policySet.orgId),
    db.query.policySetStacks.findMany({ where: eq(policySetStacks.policySetId, policySet.id) }),
  ]);
  const orgName = await organizationName(policySet.orgId);
  return {
    organization: { data: { id: orgName ?? policySet.orgId, type: "organizations" } },
    workspaces: {
      data: workspaceLinks.map((l): Record<string, string> => ({ id: l.workspaceId, type: "workspaces" })),
    },
    projects: { data: projLinks.map((l): Record<string, string> => ({ id: l.projectId, type: "projects" })) },
    "workspace-exclusions": {
      data: exclLinks.map((l): Record<string, string> => ({ id: l.workspaceId, type: "workspaces" })),
    },
    "project-exclusions": {
      data: projExclLinks.map((l): Record<string, string> => ({ id: l.projectId, type: "projects" })),
    },
    stacks: { data: stackLinks.filter((l) => !l.isExclude).map((l) => ({ id: l.stackId, type: "stacks" })) },
    "stack-exclusions": { data: stackLinks.filter((l) => l.isExclude).map((l) => ({ id: l.stackId, type: "stacks" })) },
    policies: { data: policyRows.map((p): Record<string, string> => ({ id: p.id, type: "policies" })) },
  };
}

function stackScopeIds(body: unknown): string[] | null {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return null;
  const ids: string[] = [];
  for (const item of data as unknown[]) {
    if (!item || typeof item !== "object") return null;
    const ref = item as { id?: unknown; type?: unknown };
    if (ref.type !== "stacks" || typeof ref.id !== "string" || !ref.id) return null;
    ids.push(ref.id);
  }
  return [...new Set(ids)];
}

function stackScopeModeError(ps: PsItem, exclusion: boolean): string | null {
  if (ps.kind !== "tfpolicy") return "Stack scope requires a tfpolicy policy set";
  if (ps.global !== exclusion)
    return exclusion
      ? "Stack exclusions require a global policy set"
      : "Global policy sets cannot explicitly include stacks";
  return null;
}

async function changeStackScope(ctx: ParamCtx, exclusion: boolean, remove: boolean): Promise<unknown> {
  const { params, body, user, orgId, teamId, set } = ctx;
  const fail = (status: number, title: string): unknown => {
    (set as { status: number }).status = status;
    return { errors: [{ status: String(status), title }] };
  };
  const policySetId = params["policy_set_id"] ?? "";
  const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
  if (!ps || !(await checkOrganizationPermission(ps.orgId, user?.id, orgId, teamId, "manage-policies")))
    return fail(404, "Not Found");
  const ids = stackScopeIds(body);
  if (ids === null) return fail(422, "Expected an array of stack resource identifiers");
  if (ids.length > 0) {
    const rows = await db.query.stacks.findMany({ where: and(eq(stacks.orgId, ps.orgId), inArray(stacks.id, ids)) });
    if (rows.length !== ids.length) return fail(404, "Stack not found");
  }
  if (!remove) {
    const modeError = stackScopeModeError(ps, exclusion);
    if (modeError !== null) return fail(422, modeError);
    const selectors = await db.query.policySetTagSelectors.findFirst({
      where: eq(policySetTagSelectors.policySetId, ps.id),
    });
    if (selectors) return fail(422, "Tag selectors and explicit stack scope are mutually exclusive");
    if (ids.length > 0) {
      const opposite = await db.query.policySetStacks.findFirst({
        where: and(
          eq(policySetStacks.policySetId, ps.id),
          inArray(policySetStacks.stackId, ids),
          eq(policySetStacks.isExclude, !exclusion),
        ),
      });
      if (opposite) return fail(422, "A stack cannot be both included and excluded");
      await db
        .insert(policySetStacks)
        .values(ids.map((stackId) => ({ id: newResourceId("psst"), policySetId, stackId, isExclude: exclusion })))
        .onConflictDoNothing();
    }
  } else if (ids.length > 0) {
    await db
      .delete(policySetStacks)
      .where(
        and(
          eq(policySetStacks.policySetId, ps.id),
          inArray(policySetStacks.stackId, ids),
          eq(policySetStacks.isExclude, exclusion),
        ),
      );
  }
  (set as { status: number }).status = 204;
  return {};
}

function resolveVcsRepoIdentifier(
  raw: Record<string, unknown>,
  existing?: DeepReadonly<PolicySetVcsRepo>,
): Readonly<{ value: string }> | Readonly<{ error: string }> {
  const rawIdentifier = raw["identifier"];
  if (rawIdentifier !== undefined && typeof rawIdentifier !== "string")
    return { error: "vcs-repo.identifier must be a string" };
  const identifier = typeof rawIdentifier === "string" ? rawIdentifier.trim() : (existing?.identifier ?? "");
  const repositoryParts = identifier.split("/");
  if (
    parseAzureDevOpsRepository(identifier) === undefined &&
    (repositoryParts.length < 2 ||
      repositoryParts.some((part: string): boolean => !/^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/.test(part)))
  )
    return { error: "vcs-repo.identifier must identify a repository as namespace/name" };
  return { value: identifier };
}

type VcsCredentialRefs = Readonly<{
  oauthTokenId: string | undefined;
  githubAppInstallationId: string | undefined;
  hasOAuthToken: boolean;
  hasInstallation: boolean;
}>;

function extractOAuthTokenId(
  raw: Record<string, unknown>,
  existing?: DeepReadonly<PolicySetVcsRepo>,
): Readonly<{ value: string | undefined }> | Readonly<{ error: string }> {
  const rawOAuthTokenId = raw["oauth-token-id"] ?? raw["oauthTokenId"];
  if (rawOAuthTokenId !== undefined && rawOAuthTokenId !== null && typeof rawOAuthTokenId !== "string") {
    return { error: "vcs-repo.oauth-token-id must be a string or null" };
  }
  const value =
    rawOAuthTokenId === null
      ? undefined
      : typeof rawOAuthTokenId === "string"
        ? rawOAuthTokenId.trim()
        : existing?.oauthTokenId;
  return { value };
}

function extractInstallationId(
  raw: Record<string, unknown>,
  existing?: DeepReadonly<PolicySetVcsRepo>,
): Readonly<{ value: string | undefined }> | Readonly<{ error: string }> {
  const rawInstallationId = raw["github-app-installation-id"] ?? raw["githubAppInstallationId"];
  if (rawInstallationId !== undefined && rawInstallationId !== null && typeof rawInstallationId !== "string") {
    return { error: "vcs-repo.github-app-installation-id must be a string or null" };
  }
  const value =
    rawInstallationId === null
      ? undefined
      : typeof rawInstallationId === "string"
        ? rawInstallationId.trim()
        : existing?.githubAppInstallationId;
  return { value };
}

function extractVcsCredentialRefs(
  raw: Record<string, unknown>,
  existing?: DeepReadonly<PolicySetVcsRepo>,
): Readonly<{ value: VcsCredentialRefs }> | Readonly<{ error: string }> {
  const oauthTokenId = extractOAuthTokenId(raw, existing);
  if ("error" in oauthTokenId) return oauthTokenId;
  const installation = extractInstallationId(raw, existing);
  if ("error" in installation) return installation;
  const hasOAuthToken = oauthTokenId.value !== undefined && oauthTokenId.value !== "";
  const hasInstallation = installation.value !== undefined && installation.value !== "";
  if (hasOAuthToken === hasInstallation) {
    return { error: "vcs-repo requires exactly one OAuth token or GitHub App installation" };
  }
  return {
    value: {
      oauthTokenId: oauthTokenId.value,
      githubAppInstallationId: installation.value,
      hasOAuthToken,
      hasInstallation,
    },
  };
}

async function verifyVcsCredentialRefs(
  database: PolicyDatabase,
  orgId: string,
  refs: VcsCredentialRefs,
): Promise<string | null> {
  const oauthTokenId = refs.oauthTokenId;
  if (refs.hasOAuthToken && oauthTokenId !== undefined) {
    const token = await database.query.oauthTokens.findFirst({ where: eq(oauthTokens.id, oauthTokenId) });
    const client =
      token === undefined
        ? undefined
        : await database.query.oauthClients.findFirst({
            where: and(eq(oauthClients.id, token.oauthClientId), eq(oauthClients.orgId, orgId)),
          });
    if (
      client === undefined ||
      !["github", "github_enterprise", "gitlab", "gitlab_ce", "gitlab_ee", "bitbucket", "ado_services"].includes(
        client.serviceProvider,
      )
    )
      return "vcs-repo OAuth token is not available in this organization";
  }
  const githubAppInstallationId = refs.githubAppInstallationId;
  if (refs.hasInstallation && githubAppInstallationId !== undefined) {
    const installation = await database.query.githubAppInstallations.findFirst({
      where: and(eq(githubAppInstallations.id, githubAppInstallationId), eq(githubAppInstallations.orgId, orgId)),
    });
    if (installation === undefined) return "vcs-repo GitHub App installation is not available in this organization";
  }
  return null;
}

function vcsCredentialAttrs(
  refs: VcsCredentialRefs,
): Readonly<{ oauthTokenId?: string; githubAppInstallationId?: string }> {
  if (refs.hasOAuthToken && refs.oauthTokenId !== undefined) return { oauthTokenId: refs.oauthTokenId };
  if (refs.hasInstallation && refs.githubAppInstallationId !== undefined) {
    return { githubAppInstallationId: refs.githubAppInstallationId };
  }
  return {};
}

function resolveVcsRepoOptions(
  raw: Record<string, unknown>,
  existing?: DeepReadonly<PolicySetVcsRepo>,
):
  | Readonly<{ value: Readonly<{ branch: string | undefined; ingressSubmodules: boolean }> }>
  | Readonly<{ error: string }> {
  const rawBranch = raw["branch"];
  if (rawBranch !== undefined && rawBranch !== null && typeof rawBranch !== "string") {
    return { error: "vcs-repo.branch must be a string or null" };
  }
  const branch = rawBranch === null ? undefined : typeof rawBranch === "string" ? rawBranch.trim() : existing?.branch;
  const rawIngressSubmodules = raw["ingress-submodules"] ?? raw["ingressSubmodules"];
  if (rawIngressSubmodules !== undefined && typeof rawIngressSubmodules !== "boolean") {
    return { error: "vcs-repo.ingress-submodules must be a boolean" };
  }
  const ingressSubmodules =
    typeof rawIngressSubmodules === "boolean" ? rawIngressSubmodules : (existing?.ingressSubmodules ?? false);
  return { value: { branch, ingressSubmodules } };
}

async function normalizePolicySetVcsRepo(
  input: unknown,
  orgId: string,
  existing?: DeepReadonly<PolicySetVcsRepo>,
  database: PolicyDatabase = db,
): Promise<Readonly<{ value: PolicySetVcsRepo | null }> | Readonly<{ error: string }>> {
  if (input === null) return { value: null };
  if (input === undefined) return { value: existing === undefined ? null : { ...existing } };
  if (typeof input !== "object" || Array.isArray(input)) return { error: "vcs-repo must be an object or null" };
  const raw = input as Record<string, unknown>;

  const identifier = resolveVcsRepoIdentifier(raw, existing);
  if ("error" in identifier) return identifier;
  const credentials = extractVcsCredentialRefs(raw, existing);
  if ("error" in credentials) return credentials;
  const verificationError = await verifyVcsCredentialRefs(database, orgId, credentials.value);
  if (verificationError !== null) return { error: verificationError };
  const options = resolveVcsRepoOptions(raw, existing);
  if ("error" in options) return options;
  return {
    value: {
      identifier: identifier.value,
      ...(options.value.branch === undefined || options.value.branch === "" ? {} : { branch: options.value.branch }),
      ...vcsCredentialAttrs(credentials.value),
      ingressSubmodules: options.value.ingressSubmodules,
    },
  };
}

function normalizePolicyUpdatePatterns(input: unknown): Readonly<{ value: string[] }> | Readonly<{ error: string }> {
  if (!Array.isArray(input)) return { error: "policy-update-patterns must be an array" };
  if (input.length > 100) return { error: "policy-update-patterns supports at most 100 patterns" };
  const patterns: string[] = [];
  for (const value of input) {
    if (typeof value !== "string") return { error: "policy-update-patterns entries must be strings" };
    const pattern = value.trim().replaceAll("\\", "/");
    if (
      pattern === "" ||
      pattern.length > 512 ||
      pattern.startsWith("/") ||
      pattern.split("/").includes("..") ||
      pattern.includes("\0")
    )
      return { error: "policy-update-patterns entries must be non-empty repository-relative globs" };
    try {
      new Bun.Glob(pattern);
    } catch {
      return { error: `policy-update-patterns contains an invalid glob: ${pattern}` };
    }
    patterns.push(pattern);
  }
  return { value: [...new Set(patterns)] };
}

function normalizePoliciesPath(input: unknown): Readonly<{ value: string | null }> | Readonly<{ error: string }> {
  if (input === null) return { value: null };
  if (typeof input !== "string") return { error: "policies-path must be a string or null" };
  const value = input.trim().replaceAll("\\", "/").replace(/\/+$/g, "");
  const relativePath = value.replace(/^\/+/, "");
  if (relativePath.split("/").includes("..") || value.includes("\0")) {
    return { error: "policies-path must stay within the repository" };
  }
  return { value: value === "" || relativePath === "" ? null : value };
}

function policySetVersionResource(
  version: PolicySetVersionItem,
  request: Readonly<{ readonly url: string }>,
  includeUploadUrl = false,
): Record<string, unknown> {
  const uploadPath = `/api/v2/policy-set-versions/${version.id}/upload`;
  const statusTimestamps =
    parsePersistedStatusMetadata(version.statusTimestamps, version.statusMetadataSchemaVersion, version.id, false) ??
    {};
  return {
    id: version.id,
    type: "policy-set-versions",
    attributes: {
      source: version.source,
      status: version.status,
      "status-timestamps": {
        "uploaded-at": statusTimestamps["uploadedAt"] ?? null,
        "ready-at": statusTimestamps["readyAt"] ?? null,
        "errored-at": statusTimestamps["erroredAt"] ?? null,
      },
      "ingress-attributes": version.ingressAttributes,
      error: version.error,
      "created-at": new Date(version.createdAt).toISOString(),
      "updated-at": new Date(version.updatedAt).toISOString(),
    },
    relationships: {
      "policy-set": { data: { id: version.policySetId, type: "policy-sets" } },
    },
    links: {
      self: `/api/v2/policy-set-versions/${version.id}`,
      ...(includeUploadUrl && version.status === "pending" && version.source === "tfe-api"
        ? { upload: signedApiURL(request, uploadPath, "PUT", 3600) }
        : {}),
    },
  };
}

function requestedPolicyEnforcementLevel(attributes: Record<string, unknown>): string | undefined {
  const levels: unknown[] = [];
  for (const key of ["enforcement-level", "enforce_mode"]) {
    if (attributes[key] !== undefined) levels.push(attributes[key]);
  }
  const enforce = attributes["enforce"];
  if (enforce !== undefined) {
    if (!Array.isArray(enforce) || enforce.length !== 1 || enforce[0] === null || typeof enforce[0] !== "object") {
      return ""; // Invalid explicit input must not silently select a default.
    }
    levels.push((enforce[0] as Record<string, unknown>)["mode"]);
  }
  if (levels.length === 0) return undefined;
  const level = levels[0];
  if (typeof level !== "string" || levels.some((value): boolean => value !== level)) return "";
  return level;
}

function policyQueryError(kind: string, attributes: Record<string, unknown>): string | null {
  if (kind !== "opa" || attributes["query"] === undefined) return null;
  const query = attributes["query"];
  return typeof query === "string" && /^[a-zA-Z0-9_.]+$/.test(query.trim())
    ? null
    : "OPA query must be a nonempty policy data path";
}

function policyQueryValue(kind: string, attributes: Record<string, unknown>): string | null {
  if (kind !== "opa") return null;
  const query = attributes["query"];
  return typeof query === "string" && query.trim() !== "" ? query.trim() : "data";
}

function policyEnforcementLevels(kind: string): readonly string[] {
  return kind === "opa" ? ["advisory", "mandatory"] : ["advisory", "soft-mandatory", "hard-mandatory"];
}

function policyFields(includeSource: boolean) {
  const fields = getTableColumns(policies);
  const owned = or(
    isNotNull(policies.policySetVersionId),
    isNotNull(policies.sourcePath),
    inArray(
      policies.policySetId,
      db.select({ id: policySets.id }).from(policySets).where(isNotNull(policySets.vcsRepo)),
    ),
  );
  return {
    ...fields,
    source: includeSource ? fields.source : sql<null>`null`,
    sourceManaged: sql<number>`case when ${owned} then 1 else 0 end`,
  };
}

function policyResource(
  pol: PolItem & Readonly<{ sourceManaged?: number }>,
  orgName: string | null,
  setIds: readonly string[],
  includeSource = true,
): Record<string, unknown> {
  return {
    id: pol.id,
    type: "policies",
    attributes: {
      name: pol.name,
      description: pol.description,
      kind: pol.kind,
      ...(includeSource ? { policy: pol.source ?? "" } : {}),
      "source-managed": pol.sourceManaged === 1,
      ...(pol.kind === "opa" ? { query: pol.query ?? "data" } : {}),
      "enforcement-level": pol.enforcementLevel ?? "soft-mandatory",
      // `enforce` is deprecated in the reference format; go-tfe still decodes it into a
      // []*Enforcement array, so it must be an array (empty = no per-policy
      // overrides) or the provider's jsonapi unmarshal fails entirely.
      enforce: [],
      "policy-set-count": setIds.length,
      "created-at": new Date(pol.createdAt).toISOString(),
      "updated-at": new Date(pol.createdAt).toISOString(),
    },
    relationships: {
      organization: { data: { id: orgName ?? pol.orgId ?? "", type: "organizations" } },
      "policy-sets": {
        data: setIds.map((id) => ({ id, type: "policy-sets" })),
      },
    },
    links: { self: `/api/v2/policies/${pol.id}` },
  };
}

async function policyPage(
  request: ParamCtx["request"],
  orgId: string,
  orgName: string | null,
  where: SQL | undefined,
  includeSource = true,
): Promise<Record<string, unknown>> {
  const { number, size } = pageRequest(request);
  const [rows, counts] = await Promise.all([
    db
      .select(policyFields(includeSource))
      .from(policies)
      .where(where)
      .orderBy(asc(policies.name), asc(policies.id))
      .limit(size)
      .offset((number - 1) * size),
    db.select({ total: count() }).from(policies).where(where),
  ]);
  const memberships = await policySetIdsByPolicy(
    db,
    rows.map((row) => row.id),
    orgId,
  );
  return {
    data: rows.map((row) => policyResource(row, orgName, memberships.get(row.id) ?? [], includeSource)),
    ...pagination(request, number, size, counts[0]?.total ?? 0),
  };
}

// Policies historically created attached to a policy set may have a null
// org_id (the org is derivable from the set). Resolve org id through the set
// when the direct org_id column is absent.
async function resolvePolicyOrgId(pol: { orgId: string | null; policySetId: string | null }): Promise<string | null> {
  if (pol.orgId !== null) return pol.orgId;
  if (pol.policySetId === null) return null;
  const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, pol.policySetId) });
  return ps?.orgId ?? null;
}

// go-tfe's PolicySetParameter carries a pointer "policy-set" relationship;
// omitting it makes the provider nil-deref in modelFromTFEPolicySetParameter.
function policySetParameterResource(p: ParamItem, policySetId: string): Record<string, unknown> {
  return {
    id: p.id,
    type: "vars",
    attributes: { key: p.key, value: p.sensitive === true ? null : p.value, sensitive: p.sensitive, hcl: p.hcl },
    relationships: { configurable: { data: { id: policySetId, type: "policy-sets" } } },
  };
}

type PolicySetPatchContent = Readonly<{
  vcsRepo: PolicySetVcsRepo | null;
  policiesPath: string | null;
  patterns: string[];
}>;

async function resolvePolicySetPatchContent(
  database: PolicyDatabase,
  ps: PsItem,
  attributes: Record<string, unknown>,
): Promise<Readonly<{ value: PolicySetPatchContent }> | Readonly<{ error: string }>> {
  const normalizedVcsRepo = await normalizePolicySetVcsRepo(
    attributes["vcs-repo"],
    ps.orgId,
    ps.vcsRepo ?? undefined,
    database,
  );
  if ("error" in normalizedVcsRepo) return normalizedVcsRepo;
  const normalizedPath =
    attributes["policies-path"] === undefined
      ? { value: ps.policiesPath }
      : normalizePoliciesPath(attributes["policies-path"]);
  if ("error" in normalizedPath) return normalizedPath;
  const normalizedPatterns =
    attributes["policy-update-patterns"] === undefined
      ? { value: [...ps.policyUpdatePatterns] }
      : normalizePolicyUpdatePatterns(attributes["policy-update-patterns"]);
  if ("error" in normalizedPatterns) return normalizedPatterns;
  if (normalizedVcsRepo.value === null && (normalizedPath.value !== null || normalizedPatterns.value.length > 0))
    return { error: "policies-path and policy-update-patterns require vcs-repo" };
  return {
    value: {
      vcsRepo: normalizedVcsRepo.value,
      policiesPath: normalizedPath.value,
      patterns: normalizedPatterns.value,
    },
  };
}

async function resolvePolicySetPatchLinks(
  database: PolicyDatabase,
  data: Record<string, unknown> | undefined,
  policySetId: string,
  vcsRepo: PolicySetVcsRepo | null,
  vcsRepoProvided: boolean,
  hadVcsRepo: boolean,
): Promise<string | null> {
  const policyRelationship = extractPolicyRelationship(data);
  if (vcsRepo !== null && Array.isArray(policyRelationship["data"]) && policyRelationship["data"].length > 0) {
    return "vcs-repo and policies relationships are mutually exclusive";
  }
  if (vcsRepoProvided && hadVcsRepo !== (vcsRepo !== null)) {
    const manual = await database.query.policies.findFirst({
      where: and(
        eq(policies.policySetId, policySetId),
        isNull(policies.policySetVersionId),
        isNull(policies.sourcePath),
      ),
      columns: { id: true },
    });
    // Very old VCS rows have no version or path. Removing their last
    // ownership marker would turn repository content into editable policies.
    if (hadVcsRepo) return manual === undefined ? null : "Synchronize legacy policies before disconnecting vcs-repo";
    if (manual !== undefined || (await hasManualLinks(database, policySetId)))
      return "Remove individually managed policies before configuring vcs-repo";
    const upload = await database.query.policySetVersions.findFirst({
      where: and(eq(policySetVersions.policySetId, policySetId), eq(policySetVersions.source, "tfe-api")),
      columns: { id: true },
    });
    if (upload !== undefined) return "Uploaded policy set versions cannot be combined with vcs-repo";
  }
  return null;
}

function validateTFPolicySetAttributes(kind: string, attributes: Record<string, unknown>): string | null {
  if (kind !== "tfpolicy") return null;
  for (const attribute of ["agent-enabled", "overridable"]) {
    if (attributes[attribute] !== undefined && attributes[attribute] !== null)
      return `${attribute} is not supported when kind is tfpolicy`;
  }
  return null;
}

async function checkPolicySetKindChange(
  database: PolicyDatabase,
  kind: string,
  currentKind: string,
  policySetId: string,
): Promise<string | null> {
  if (!["sentinel", "opa", "tfpolicy"].includes(kind)) return "kind must be sentinel, opa, or tfpolicy";
  if (kind !== currentKind) {
    const attached = await database.query.policies.findFirst({
      where: eq(policies.policySetId, policySetId),
      columns: { id: true },
    });
    if (
      attached !== undefined ||
      (await hasManualLinks(database, policySetId)) ||
      (await versionedPolicySetIds(database, [policySetId])).has(policySetId)
    )
      return "Remove policies and versions before changing the policy set kind";
  }
  return null;
}

function isTagMatchLogic(value: unknown): value is "any" | "all" | null {
  return value === null || value === "any" || value === "all";
}

function applyTagMatchLogic(
  attributes: Record<string, unknown>,
  updates: Partial<typeof policySets.$inferInsert>,
): string | null {
  if (attributes["tag-selector-matching-logic"] !== undefined) {
    const logic = attributes["tag-selector-matching-logic"];
    if (!isTagMatchLogic(logic)) return "tag-selector-matching-logic must be any, all, or null";
    updates.tagMatchLogic = logic;
  }
  return null;
}

async function hasIncompatibleStackScope(
  database: PolicyDatabase,
  attributes: Record<string, unknown>,
  ps: PsItem,
  kind: string | undefined,
): Promise<boolean> {
  const links = await database.query.policySetStacks.findMany({ where: eq(policySetStacks.policySetId, ps.id) });
  const nextKind = kind ?? ps.kind;
  const nextGlobal = typeof attributes["global"] === "boolean" ? attributes["global"] : ps.global;
  return links.some((link) => nextKind !== "tfpolicy" || link.isExclude !== nextGlobal);
}

function applyPolicySetPatchScalars(
  attributes: Record<string, unknown>,
  effectiveKind: string,
  content: PolicySetPatchContent,
  updates: Partial<typeof policySets.$inferInsert>,
): void {
  if (typeof attributes["global"] === "boolean") updates.global = attributes["global"];
  if (typeof attributes["overridable"] === "boolean") updates.overridable = attributes["overridable"];
  if (typeof attributes["agent-enabled"] === "boolean") updates.agentEnabled = attributes["agent-enabled"];
  if (attributes["policy-tool-version"] !== undefined)
    updates.policyToolVersion =
      typeof attributes["policy-tool-version"] === "string"
        ? attributes["policy-tool-version"]
        : effectiveKind === "tfpolicy"
          ? "latest"
          : null;
  if (attributes["policies-path"] !== undefined) updates.policiesPath = content.policiesPath;
  if (attributes["policy-update-patterns"] !== undefined) updates.policyUpdatePatterns = content.patterns;
  if (attributes["vcs-repo"] !== undefined) updates.vcsRepo = content.vcsRepo;
}

async function applyPolicySetPatchFields(
  database: PolicyDatabase,
  attributes: Record<string, unknown>,
  ps: PsItem,
  policySetId: string,
  content: PolicySetPatchContent,
  updates: Partial<typeof policySets.$inferInsert>,
): Promise<string | null> {
  const effectiveKind = typeof attributes["kind"] === "string" ? attributes["kind"] : ps.kind;
  const attributeError = validateTFPolicySetAttributes(effectiveKind, attributes);
  if (attributeError !== null) return attributeError;
  if (effectiveKind === "tfpolicy") {
    updates.agentEnabled = false;
    updates.overridable = false;
    if (ps.kind !== "tfpolicy" && attributes["policy-tool-version"] === undefined) updates.policyToolVersion = "latest";
  }
  const tagLogicError = applyTagMatchLogic(attributes, updates);
  if (tagLogicError !== null) return tagLogicError;
  if (typeof attributes["name"] === "string") updates.name = attributes["name"];
  if (attributes["description"] !== undefined)
    updates.description = typeof attributes["description"] === "string" ? attributes["description"] : null;
  if (typeof attributes["kind"] === "string") {
    const kindError = await checkPolicySetKindChange(database, attributes["kind"], ps.kind, policySetId);
    if (kindError !== null) return kindError;
    updates.kind = attributes["kind"];
  }
  if (await hasIncompatibleStackScope(database, attributes, ps, updates.kind))
    return "Remove incompatible stack associations before changing policy set kind or global scope";
  applyPolicySetPatchScalars(attributes, effectiveKind, content, updates);
  return null;
}

async function policyManagementOrg(
  policyId: string,
  userId: string | undefined,
  tokenOrgId: string | null,
  tokenTeamId: string | null,
): Promise<typeof organizations.$inferSelect | undefined> {
  const pol = await db.query.policies.findFirst({
    where: eq(policies.id, policyId),
    columns: { orgId: true, policySetId: true },
  });
  if (pol === undefined) return undefined;
  const orgId = await resolvePolicyOrgId(pol);
  if (orgId === null || !(await checkOrganizationPermission(orgId, userId, tokenOrgId, tokenTeamId, "manage-policies")))
    return undefined;
  return db.query.organizations.findFirst({ where: eq(organizations.id, orgId) });
}

function parsePatchPayload(
  body: unknown,
): Readonly<{ data: Record<string, unknown> | undefined; attributes: Record<string, unknown> }> {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data = payload["data"] as Record<string, unknown> | undefined;
  const attributes =
    typeof data?.["attributes"] === "object" && data["attributes"] !== null
      ? (data["attributes"] as Record<string, unknown>)
      : {};
  return { data, attributes };
}

function applyPolicyPatchScalars(
  attributes: Record<string, unknown>,
  updates: Partial<typeof policies.$inferInsert>,
): string | null {
  if (typeof attributes["name"] === "string") updates.name = attributes["name"];
  if (attributes["description"] !== undefined)
    updates.description = typeof attributes["description"] === "string" ? attributes["description"] : null;
  if (typeof attributes["kind"] === "string") {
    if (attributes["kind"] !== "sentinel" && attributes["kind"] !== "opa") return "kind must be sentinel or opa";
    updates.kind = attributes["kind"];
  }
  if (attributes["policy"] !== undefined || attributes["source"] !== undefined)
    updates.source =
      typeof attributes["policy"] === "string"
        ? attributes["policy"]
        : typeof attributes["source"] === "string"
          ? attributes["source"]
          : null;
  if (attributes["query"] !== undefined)
    updates.query = typeof attributes["query"] === "string" ? attributes["query"] : null;
  return null;
}

function applyPolicyQueryDefaults(
  policyKind: string,
  attributes: Record<string, unknown>,
  currentQuery: string | null,
  updates: Partial<typeof policies.$inferInsert>,
): void {
  if (policyKind === "opa" && updates.query === undefined && (currentQuery === null || currentQuery === ""))
    updates.query = "data";
  if (policyKind === "sentinel" && attributes["kind"] !== undefined) updates.query = null;
}

function applyDefaultPolicyEnforcement(
  updates: Partial<typeof policies.$inferInsert>,
  policyKind: string,
  currentLevel: string | null,
): void {
  if (typeof updates.kind === "string" && !policyEnforcementLevels(policyKind).includes(currentLevel ?? "")) {
    updates.enforcementLevel = policyKind === "opa" ? "mandatory" : "soft-mandatory";
  }
}

function resolvePolicyPatchEnforcement(
  attributes: Record<string, unknown>,
  pol: PolItem,
  attached: boolean,
  updates: Partial<typeof policies.$inferInsert>,
): string | null {
  const requestedEnforcementLevel = requestedPolicyEnforcementLevel(attributes);
  const policyKind = typeof updates.kind === "string" ? updates.kind : pol.kind;
  if (attached && policyKind !== pol.kind) {
    return "A policy kind must match its policy set kind";
  }
  const queryError = policyQueryError(policyKind, attributes);
  if (queryError !== null) return queryError;
  if (policyKind === "opa" && typeof updates.query === "string") updates.query = updates.query.trim();
  applyPolicyQueryDefaults(policyKind, attributes, pol.query, updates);
  if (requestedEnforcementLevel !== undefined) {
    const lev = requestedEnforcementLevel;
    const allowedLevels = policyEnforcementLevels(policyKind);
    if (!allowedLevels.includes(lev)) {
      return `enforcement-level must be ${allowedLevels.join(", ")}`;
    }
    updates.enforcementLevel = lev;
  } else {
    applyDefaultPolicyEnforcement(updates, policyKind, pol.enforcementLevel);
  }
  return null;
}

type PolicySetCreateScalars = Readonly<{
  name: string;
  description: string | null;
  kind: string;
  global: boolean;
  overridable: boolean;
  agentEnabled: boolean;
  policyToolVersion: string | null;
  tagMatchLogic: string | null;
}>;

function resolvePolicySetCreateScalars(
  attributes: Record<string, unknown>,
): Readonly<{ value: PolicySetCreateScalars }> | Readonly<{ error: string }> {
  const name = typeof attributes["name"] === "string" ? attributes["name"] : "";
  if (name === "") return { error: "Name is required" };
  const kind = typeof attributes["kind"] === "string" ? attributes["kind"] : "sentinel";
  if (!["sentinel", "opa", "tfpolicy"].includes(kind)) return { error: "kind must be sentinel, opa, or tfpolicy" };
  const kindError = validateTFPolicySetAttributes(kind, attributes);
  if (kindError !== null) return { error: kindError };
  const tagMatchLogic =
    attributes["tag-selector-matching-logic"] === undefined ? "any" : attributes["tag-selector-matching-logic"];
  if (!isTagMatchLogic(tagMatchLogic)) return { error: "tag-selector-matching-logic must be any, all, or null" };
  return {
    value: {
      name,
      description: typeof attributes["description"] === "string" ? attributes["description"] : null,
      kind,
      global: typeof attributes["global"] === "boolean" ? attributes["global"] : false,
      overridable: typeof attributes["overridable"] === "boolean" ? attributes["overridable"] : false,
      agentEnabled: typeof attributes["agent-enabled"] === "boolean" ? attributes["agent-enabled"] : false,
      tagMatchLogic,
      policyToolVersion:
        typeof attributes["policy-tool-version"] === "string"
          ? attributes["policy-tool-version"]
          : kind === "tfpolicy"
            ? "latest"
            : null,
    },
  };
}

function extractPolicyRelationship(data: Record<string, unknown> | undefined): Record<string, unknown> {
  const relationships =
    data?.["relationships"] !== null && typeof data?.["relationships"] === "object"
      ? (data["relationships"] as Record<string, unknown>)
      : {};
  return relationships["policies"] !== null && typeof relationships["policies"] === "object"
    ? (relationships["policies"] as Record<string, unknown>)
    : {};
}

type PolicySetCreateContent = Readonly<{
  vcsRepo: PolicySetVcsRepo | null;
  policiesPath: string | null;
  patterns: string[];
  policyRelationship: Record<string, unknown>;
}>;

async function resolvePolicySetCreateContent(
  attributes: Record<string, unknown>,
  data: Record<string, unknown> | undefined,
  orgId: string,
): Promise<Readonly<{ value: PolicySetCreateContent }> | Readonly<{ error: string }>> {
  const normalizedVcsRepo = await normalizePolicySetVcsRepo(attributes["vcs-repo"], orgId);
  if ("error" in normalizedVcsRepo) return normalizedVcsRepo;
  const normalizedPath = normalizePoliciesPath(attributes["policies-path"] ?? null);
  if ("error" in normalizedPath) return normalizedPath;
  const normalizedPatterns = normalizePolicyUpdatePatterns(attributes["policy-update-patterns"] ?? []);
  if ("error" in normalizedPatterns) return normalizedPatterns;
  if (normalizedVcsRepo.value === null && (normalizedPath.value !== null || normalizedPatterns.value.length > 0))
    return { error: "policies-path and policy-update-patterns require vcs-repo" };
  const policyRelationship = extractPolicyRelationship(data);
  if (
    normalizedVcsRepo.value !== null &&
    Array.isArray(policyRelationship["data"]) &&
    policyRelationship["data"].length > 0
  ) {
    return { error: "vcs-repo and policies relationships are mutually exclusive" };
  }
  return {
    value: {
      vcsRepo: normalizedVcsRepo.value,
      policiesPath: normalizedPath.value,
      patterns: normalizedPatterns.value,
      policyRelationship,
    },
  };
}

function policyAttachmentData(body: unknown): unknown {
  if (body === null || typeof body !== "object") return undefined;
  const payload = body as Record<string, unknown>;
  if (Array.isArray(payload["data"])) return payload["data"];
  if (Array.isArray(payload["policies"])) return payload["policies"];
  const data = payload["data"];
  if (data === null || typeof data !== "object") return undefined;
  return extractPolicyRelationship(data as Record<string, unknown>)["data"];
}

function validatePolicyReferenceIds(
  policyData: unknown,
  type = "policies",
): Readonly<{ ids: string[] }> | Readonly<{ error: string }> {
  if (!Array.isArray(policyData)) return { error: `${type} relationship data must be an array` };
  const ids = new Set<string>();
  for (const ref of policyData as unknown[]) {
    const resource = ref as Record<string, unknown> | null;
    const id = resource?.["id"];
    if (typeof id !== "string" || id.trim() === "" || (resource?.["type"] !== undefined && resource["type"] !== type))
      return { error: `Each reference must identify a ${type} resource` };
    ids.add(id);
  }
  return { ids: [...ids].sort() };
}

async function validatePolicyAttachments(
  database: PolicyDatabase,
  ids: readonly string[],
  target: Pick<PsItem, "id" | "orgId" | "kind">,
  remove = false,
): Promise<Readonly<{ ids: string[] }> | Readonly<{ error: string }>> {
  if (ids.length === 0) return { ids: [] };
  if (target.kind === "tfpolicy") return { error: "tfpolicy does not support individually managed policies" };
  const referenced = await lockPolicies(database, ids, target.orgId);
  if (referenced.length !== ids.length)
    return { error: "Every policy must be individually managed and belong to the policy set organization" };
  if (!remove && referenced.some((policy) => policy.kind !== target.kind))
    return { error: "Every policy kind must match its policy set kind" };
  // Adding a legacy member again must not write a second physical association.
  return { ids: referenced.filter((policy) => remove || policy.policySetId !== target.id).map((policy) => policy.id) };
}

async function attachPolicies(
  database: PolicyDatabase,
  setIds: readonly string[],
  policyIds: readonly string[],
): Promise<void> {
  if (!setIds.length || !policyIds.length) return;
  await database
    .insert(policySetPolicies)
    .values(
      setIds.flatMap((policySetId) =>
        policyIds.map((policyId) => ({ id: crypto.randomUUID(), policySetId, policyId })),
      ),
    )
    .onConflictDoNothing({ target: [policySetPolicies.policySetId, policySetPolicies.policyId] });
}

function invalidPolicy(set: SetObj, detail: string) {
  (set as { status: number }).status = 422;
  return { errors: [{ status: "422", title: "Unprocessable Entity", detail }] };
}

async function changePolicyMembership(ctx: ParamCtx, remove: boolean): Promise<unknown> {
  const { params, user, orgId, teamId, body, set } = ctx;
  const id = params["policy_set_id"] ?? "";
  const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, id) });
  if (ps === undefined || !(await checkOrganizationPermission(ps.orgId, user?.id, orgId, teamId, "manage-policies"))) {
    (set as { status: number }).status = 404;
    return { errors: [{ status: "404", title: "Not Found" }] };
  }
  const refs = validatePolicyReferenceIds(policyAttachmentData(body));
  if ("error" in refs) return invalidPolicy(set, refs.error);
  const error = await db.transaction(async (tx) => {
    const [current] = await lockPolicySets(tx, [id], ps.orgId);
    if (current === undefined || !allowsManagedPolicies(current, await versionedPolicySetIds(tx, [id])))
      return "This policy set does not support individually managed policies";
    const checked = await validatePolicyAttachments(tx, refs.ids, current, remove);
    if ("error" in checked) return checked.error;
    if (remove) await detachManualPolicies(tx, current, checked.ids);
    else await attachPolicies(tx, [id], checked.ids);
    return null;
  }, policyTransactionOptions);
  if (error !== null) return invalidPolicy(set, error);
  (set as { status: number }).status = 204;
  return {};
}

type PolicyCreateScalars = Readonly<{
  name: string;
  description: string | null;
  kind: string;
  source: string | null;
  query: string | null;
  enforcementLevel: string;
}>;

function resolvePolicyCreateScalars(
  attributes: Record<string, unknown>,
): Readonly<{ value: PolicyCreateScalars }> | Readonly<{ error: string }> {
  const name = typeof attributes["name"] === "string" ? attributes["name"] : "";
  if (name === "") return { error: "Name is required" };
  const kind = typeof attributes["kind"] === "string" ? attributes["kind"] : "sentinel";
  if (kind !== "sentinel" && kind !== "opa") return { error: "kind must be sentinel or opa" };
  const source =
    typeof attributes["policy"] === "string"
      ? attributes["policy"]
      : typeof attributes["source"] === "string"
        ? attributes["source"]
        : null;
  const query = policyQueryValue(kind, attributes);
  const queryError = policyQueryError(kind, attributes);
  if (queryError !== null) return { error: queryError };
  const enforcementLevel =
    requestedPolicyEnforcementLevel(attributes) ?? (kind === "opa" ? "mandatory" : "soft-mandatory");
  const allowedLevels = policyEnforcementLevels(kind);
  if (!allowedLevels.includes(enforcementLevel)) {
    return { error: `enforcement-level must be ${allowedLevels.join(", ")}` };
  }
  return {
    value: {
      name,
      description: typeof attributes["description"] === "string" ? attributes["description"] : null,
      kind,
      source,
      query,
      enforcementLevel,
    },
  };
}

function policyCreationSetIds(
  data: Record<string, unknown>,
): Readonly<{ ids: string[] }> | Readonly<{ error: string }> {
  const rels = data["relationships"] as Record<string, unknown> | undefined;
  const sets = rels?.["policy-sets"] as Record<string, unknown> | undefined;
  return sets === undefined ? { ids: [] } : validatePolicyReferenceIds(sets?.["data"], "policy-sets");
}

async function createManualPolicy(
  orgId: string,
  orgName: string | null,
  setIds: readonly string[],
  scalars: PolicyCreateScalars,
  set: SetObj,
): Promise<unknown> {
  const created = await db.transaction(async (tx) => {
    const sets = await lockPolicySets(tx, setIds, orgId);
    if (sets.length !== setIds.length) return { error: "Every policy set must belong to this organization" };
    const versioned = await versionedPolicySetIds(tx, setIds);
    if (sets.some((ps) => !allowsManagedPolicies(ps, versioned) || ps.kind !== scalars.kind))
      return { error: "Every policy set must support individually managed policies of the same kind" };
    const [policy] = await tx
      .insert(policies)
      .values({ id: newResourceId("pol"), orgId, ...scalars, createdAt: Date.now() })
      .returning();
    if (!policy) throw new Error("Policy disappeared after creation");
    await attachPolicies(tx, setIds, [policy.id]);
    return { policy };
  }, policyTransactionOptions);
  if (created.error !== undefined) return invalidPolicy(set, created.error);
  (set as { status: number }).status = 201;
  return { data: policyResource(created.policy, orgName, setIds) };
}

async function resolveParameterValueUpdate(
  attrs: Record<string, unknown>,
  param: typeof policySetParameters.$inferSelect,
): Promise<Readonly<{ value: string; valueEncrypted: string | null; sensitive: boolean }> | null> {
  // Value handling mirrors workspace variables (issue #577): a supplied
  // value is authoritative, otherwise the stored value is kept
  // (decrypting an encrypted one), so rotations persist and metadata-only
  // updates leave the secret untouched.
  let sensitive = typeof attrs["sensitive"] === "boolean" ? attrs["sensitive"] : (param.sensitive ?? false);
  const suppliedValue = typeof attrs["value"] === "string" ? attrs["value"] : null;
  // Mirror the workspace-variable PATCH guard (CodeRabbit P1-sweep review):
  // a sensitive parameter cannot be downgraded to plaintext without
  // supplying a replacement string. An explicit null is not a value
  // (second review pass): without this, {"sensitive": false, "value": null}
  // would decrypt the stored secret into the readable column.
  if ((param.sensitive ?? false) && !sensitive && suppliedValue === null) sensitive = true;
  if (suppliedValue !== null || typeof attrs["sensitive"] === "boolean") {
    // The downgrade guard above guarantees sensitive is still true here
    // unless a replacement value was supplied, so decrypting the stored
    // row can only re-encrypt, never expose.
    const effectiveValue =
      suppliedValue ?? (sensitive || param.sensitive === true ? await variableValueForRead(param) : param.value);
    const stored = await variableValueForWrite(sensitive, effectiveValue);
    return { value: stored.value, valueEncrypted: stored.valueEncrypted, sensitive };
  }
  return null;
}

function resolvePolicySetListQuery(
  request: Readonly<{ url: string }>,
): Readonly<{ kind: string | null; searchName: string | undefined; number: number; size: number }> {
  const paramsUrl = new URL(request.url).searchParams;
  const kind = paramsUrl.get("filter[kind]");
  const searchName = paramsUrl.get("search[name]")?.trim() ?? paramsUrl.get("q")?.trim();
  const { number, size } = pageRequest(request);
  return { kind, searchName, number, size };
}

function policySetListWhere(orgId: string, kind: string | null, searchName: string | undefined): SQL | undefined {
  const conditions = [eq(policySets.orgId, orgId)];
  if (kind !== null && kind !== "") conditions.push(eq(policySets.kind, kind));
  if (searchName !== undefined && searchName !== "") {
    const nameFilter = isPostgres
      ? ilike(policySets.name, `%${searchName}%`)
      : like(policySets.name, `%${searchName}%`);
    conditions.push(nameFilter);
  }
  return and(...conditions);
}

function groupByPolicySetId<T extends { policySetId: string | null }>(rows: readonly T[]): Map<string, T[]> {
  const bySet = new Map<string, T[]>();
  for (const row of rows) {
    if (row.policySetId === null) continue;
    const list = bySet.get(row.policySetId) ?? [];
    list.push(row);
    bySet.set(row.policySetId, list);
  }
  return bySet;
}

// Elysia has already consumed the raw request body into `body`; coerce it
// to text without touching request.arrayBuffer() (would throw "already used").
function coerceUploadText(body: unknown): string | null {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (ArrayBuffer.isView(body))
    return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (body === null || body === undefined) return "";
  return null;
}

async function hasExplicitPolicyScope(policySetId: string): Promise<boolean> {
  const links = await Promise.all([
    db.query.policySetWorkspaces.findFirst({ where: eq(policySetWorkspaces.policySetId, policySetId) }),
    db.query.policySetProjects.findFirst({ where: eq(policySetProjects.policySetId, policySetId) }),
    db.query.policySetExclusions.findFirst({ where: eq(policySetExclusions.policySetId, policySetId) }),
    db.query.policySetProjectExclusions.findFirst({ where: eq(policySetProjectExclusions.policySetId, policySetId) }),
  ]);
  return links.some((link) => link !== undefined);
}

async function hasTagPolicyScope(policySetId: string): Promise<boolean> {
  return (
    (await db.query.policySetTagSelectors.findFirst({ where: eq(policySetTagSelectors.policySetId, policySetId) })) !==
    undefined
  );
}

function initialWorkspaceId(entry: unknown): string | null {
  if (entry === null || typeof entry !== "object") return null;
  const value = entry as Record<string, unknown>;
  if (value["type"] !== "workspaces" || typeof value["id"] !== "string" || value["id"] === "") return null;
  return value["id"];
}

function parseInitialPolicyWorkspaceIds(
  data: Record<string, unknown> | undefined,
  attributes: Record<string, unknown>,
): { ids: string[] } | { error: string } {
  if (attributes["tag-selectors"] !== undefined)
    return { error: "Use the tag-selectors endpoint after creating the policy set" };
  const relationships = data?.["relationships"];
  if (relationships === undefined) return { ids: [] };
  if (relationships === null || typeof relationships !== "object") return { error: "relationships must be an object" };
  const items = relationships as Record<string, unknown>;
  for (const key of [
    "projects",
    "stacks",
    "workspace-exclusions",
    "project-exclusions",
    "stack-exclusions",
    "tag-selectors",
  ]) {
    if (items[key] !== undefined) return { error: `Use the ${key} endpoint after creating the policy set` };
  }
  const workspaceRelationship = items["workspaces"];
  if (workspaceRelationship === undefined) return { ids: [] };
  if (workspaceRelationship === null || typeof workspaceRelationship !== "object")
    return { error: "workspaces must be a relationship object" };
  const entries = (workspaceRelationship as Record<string, unknown>)["data"];
  if (!Array.isArray(entries)) return { error: "workspaces.data must be an array" };
  const ids: string[] = [];
  for (const entry of entries) {
    const id = initialWorkspaceId(entry);
    if (id === null) return { error: "Invalid workspace relationship" };
    ids.push(id);
  }
  return { ids: [...new Set(ids)] };
}

async function initialPolicySetWorkspaceIds(
  data: Record<string, unknown> | undefined,
  attributes: Record<string, unknown>,
  orgId: string,
): Promise<{ ids: string[] } | { error: string }> {
  const parsed = parseInitialPolicyWorkspaceIds(data, attributes);
  if ("error" in parsed || parsed.ids.length === 0) return parsed;
  const uniqueIds = parsed.ids;
  const found = await db.query.workspaces.findMany({
    where: and(eq(workspaces.orgId, orgId), inArray(workspaces.id, uniqueIds)),
    columns: { id: true },
  });
  if (found.length !== uniqueIds.length) return { error: "Workspace not found in this organization" };
  if (attributes["global"] === true) return { error: "Global policy sets cannot have explicit workspace associations" };
  return { ids: uniqueIds };
}

async function upsertTagSelector(policySetId: string, item: unknown): Promise<boolean> {
  if (item === null || typeof item !== "object") return true;
  const rec = item as Record<string, unknown>;
  const key = typeof rec["tag-key"] === "string" ? rec["tag-key"] : "";
  if (key === "") return false;
  const value = typeof rec["tag-value"] === "string" ? rec["tag-value"] : null;
  const isExclude = rec["is-exclude"] === true;
  const existing = await db.query.policySetTagSelectors.findFirst({
    where: and(
      eq(policySetTagSelectors.policySetId, policySetId),
      eq(policySetTagSelectors.key, key),
      value === null ? isNull(policySetTagSelectors.value) : eq(policySetTagSelectors.value, value),
      eq(policySetTagSelectors.isExclude, isExclude),
    ),
  });
  if (existing === undefined) {
    await db.insert(policySetTagSelectors).values({ id: crypto.randomUUID(), policySetId, key, value, isExclude });
  }
  return true;
}

async function deleteTagSelector(policySetId: string, item: unknown): Promise<void> {
  if (item === null || typeof item !== "object") return;
  const rec = item as Record<string, unknown>;
  const key = typeof rec["tag-key"] === "string" ? rec["tag-key"] : "";
  if (key === "") return;
  const value = typeof rec["tag-value"] === "string" ? rec["tag-value"] : null;
  const isExclude = rec["is-exclude"] === true;
  await db
    .delete(policySetTagSelectors)
    .where(
      and(
        eq(policySetTagSelectors.policySetId, policySetId),
        eq(policySetTagSelectors.key, key),
        value === null ? isNull(policySetTagSelectors.value) : eq(policySetTagSelectors.value, value),
        eq(policySetTagSelectors.isExclude, isExclude),
      ),
    );
}

function resolveParameterCreateFields(
  attrs: Record<string, unknown>,
):
  | Readonly<{ value: Readonly<{ key: string; value: string; sensitive: boolean; hcl: boolean }> }>
  | Readonly<{ error: true }> {
  const key = typeof attrs["key"] === "string" ? attrs["key"] : "";
  if (key === "") return { error: true as const };
  return {
    value: {
      key,
      value: typeof attrs["value"] === "string" ? attrs["value"] : "",
      sensitive: typeof attrs["sensitive"] === "boolean" ? attrs["sensitive"] : false,
      hcl: typeof attrs["hcl"] === "boolean" ? attrs["hcl"] : false,
    },
  };
}

function policyListWhere(orgId: string, kind: string | null, searchName: string | undefined): SQL | undefined {
  const conditions = [policyInOrganization(db, orgId)];
  if (kind === "sentinel" || kind === "opa") conditions.push(eq(policies.kind, kind));
  if (searchName !== undefined && searchName !== "") {
    // SQLite LIKE is ASCII case-insensitive; Postgres LIKE is not — use
    // ILIKE there so the contract holds on both drivers.
    const nameFilter = isPostgres ? ilike(policies.name, `%${searchName}%`) : like(policies.name, `%${searchName}%`);
    conditions.push(nameFilter);
  }
  return and(...conditions);
}

// Legacy checks did not always record the set. Inferring one from a shared
// policy would apply the wrong override rules to a historical denial.
async function policyCheckContexts(checks: readonly PcItem[], orgId: string) {
  const ids = [...new Set(checks.flatMap((check) => (check.policyId === null ? [] : [check.policyId])))];
  const policiesById = new Map<string, PolItem>();
  if (ids.length) {
    const rows = await db
      .select()
      .from(policies)
      .where(and(inArray(policies.id, ids), policyInOrganization(db, orgId)));
    for (const row of rows) policiesById.set(row.id, row);
  }
  const legacy = checks.flatMap((check) =>
    check.policySetId === null && check.policyId !== null ? [check.policyId] : [],
  );
  const memberships = await policySetIdsByPolicy(db, legacy, orgId);
  const setIdFor = (check: PcItem): string | undefined => {
    if (check.policySetId !== null) return check.policySetId;
    // A checkpointed check loses its set ID on set deletion. Never infer
    // another set's override rules from the remaining assignments.
    if (check.result?.["policyEvaluationId"] !== undefined || check.policyId === null) return undefined;
    const direct = policiesById.get(check.policyId)?.policySetId;
    const setIds = memberships.get(check.policyId);
    return setIds?.length === 1 && setIds[0] === direct ? direct : undefined;
  };
  const setIds = [...new Set(checks.flatMap((check) => setIdFor(check) ?? []))];
  const sets =
    setIds.length === 0
      ? []
      : await db.query.policySets.findMany({
          where: and(inArray(policySets.id, setIds), eq(policySets.orgId, orgId)),
          columns: { id: true, kind: true, overridable: true },
        });
  const byId = new Map(sets.map((row) => [row.id, row]));
  return (check: PcItem) => {
    const policy = policiesById.get(check.policyId ?? "");
    const isOverridable =
      policy !== undefined &&
      ["failed", "soft_failed"].includes(check.status) &&
      policyFailureIsOverridable(policy, byId.get(setIdFor(check) ?? ""));
    return { policy, isOverridable };
  };
}

export const policyRoutes = new Elysia({ name: "policies" })
  .use(authPlugin)
  // Org-scoped (standalone) policies — go-tfe Policies.Create/List hit these.
  .get(
    "/api/v2/organizations/:org_name/policies",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, request, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, tokenTeamId ?? null, "read-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      // the reference format list filters (policies.mdx): filter[kind]=sentinel|opa, and a
      // name search. the reference format documents search[name]; the legacy q alias is kept
      // for backward compatibility (matches the workspaces list endpoint).
      const { kind, searchName } = resolvePolicySetListQuery(request);
      const where = policyListWhere(org.id, kind, searchName);
      const target = new URL(request.url).searchParams.get("filter[available-for-policy-set]");
      if (target === null) return policyPage(request, org.id, org.name, where);
      const ps = await db.query.policySets.findFirst({
        where: and(eq(policySets.id, target), eq(policySets.orgId, org.id)),
      });
      if (!ps) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (!allowsManagedPolicies(ps, await versionedPolicySetIds(db, [target])))
        return invalidPolicy(set, "This policy set does not support individually managed policies");
      return policyPage(
        request,
        org.id,
        org.name,
        and(where, eq(policies.kind, ps.kind), shareablePolicy(db, org.id), not(inPolicySet(db, target, org.id))),
        false,
      );
    },
  )
  .post(
    "/api/v2/organizations/:org_name/policies",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { data, attributes } = parsePatchPayload(body);
      if (data?.["type"] !== "policies") {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: "data.type must be policies" }] };
      }
      const scalars = resolvePolicyCreateScalars(attributes);
      if ("error" in scalars) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: scalars.error }] };
      }
      const attachment = policyCreationSetIds(data);
      if ("error" in attachment) return invalidPolicy(set, attachment.error);
      return createManualPolicy(org.id, org.name, attachment.ids, scalars.value, set);
    },
  )
  .put(
    "/api/v2/policies/:policy_id/upload",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      // go-tfe Policies.Upload PUTs the raw policy content to
      // /policies/:id/upload; store the uploaded policy source separately from an OPA query.
      const policyId = params["policy_id"] ?? "";
      const org = await policyManagementOrg(policyId, user?.id, tokenOrgId, tokenTeamId);
      if (org === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const content = coerceUploadText(body);
      if (content === null) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: "Policy content must be uploaded as text or binary data",
            },
          ],
        };
      }
      const written = await db.transaction(async (tx) => {
        const [current] = await lockPolicies(tx, [policyId], org.id);
        if (!current) return false;
        await tx
          .update(policies)
          .set({ source: content.trim() === "" ? null : content })
          .where(eq(policies.id, policyId));
        return true;
      }, policyTransactionOptions);
      if (!written) return invalidPolicy(set, "Policy content is managed by its source");
      (set as { status: number }).status = 204;
      return new Response(null, { status: 204 });
    },
  )
  .get(
    "/api/v2/policies/:policy_id/download",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Response | { errors: { status: string; title: string }[] }> => {
      // go-tfe Policies.Download GETs the raw policy content from
      // /policies/:id/download.
      const policyId = params["policy_id"] ?? "";
      const pol = await db.query.policies.findFirst({ where: eq(policies.id, policyId) });
      if (pol === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const resolvedOrgId = await resolvePolicyOrgId(pol);
      if (resolvedOrgId === null) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const org = await db.query.organizations.findFirst({ where: eq(organizations.id, resolvedOrgId) });
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, tokenTeamId ?? null, "read-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return new Response(pol.source ?? "", { status: 200, headers: { "Content-Type": "application/octet-stream" } });
    },
  )
  .get(
    "/api/v2/workspaces/:workspace_id/policy-sets",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, request, set }: ParamCtx): Promise<unknown> => {
      const workspaceId = params["workspace_id"] ?? "";
      const workspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
      if (
        workspace === undefined ||
        !(await checkWorkspacePermission(workspace, user?.id, tokenOrgId, tokenTeamId ?? null, "read"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }

      const directMembership = exists(
        db
          .select({ id: policySetWorkspaces.id })
          .from(policySetWorkspaces)
          .where(
            and(eq(policySetWorkspaces.policySetId, policySets.id), eq(policySetWorkspaces.workspaceId, workspaceId)),
          ),
      );
      const projectMembership =
        workspace.projectId === null
          ? undefined
          : exists(
              db
                .select({ id: policySetProjects.id })
                .from(policySetProjects)
                .where(
                  and(
                    eq(policySetProjects.policySetId, policySets.id),
                    eq(policySetProjects.projectId, workspace.projectId),
                  ),
                ),
            );
      const exclusion = notExists(
        db
          .select({ id: policySetExclusions.id })
          .from(policySetExclusions)
          .where(
            and(eq(policySetExclusions.policySetId, policySets.id), eq(policySetExclusions.workspaceId, workspaceId)),
          ),
      );
      const effectiveWhere = and(
        eq(policySets.orgId, workspace.orgId),
        exclusion,
        or(eq(policySets.global, true), directMembership, projectMembership),
      );
      const { number, size } = pageRequest(request);
      const [effectiveSets, countRows] = await Promise.all([
        db
          .select()
          .from(policySets)
          .where(effectiveWhere)
          .orderBy(asc(policySets.name), asc(policySets.id))
          .limit(size)
          .offset((number - 1) * size),
        db.select({ total: count() }).from(policySets).where(effectiveWhere),
      ]);
      const totalCount = countRows[0]?.total ?? 0;
      if (effectiveSets.length === 0) return { data: [], ...pagination(request, number, size, totalCount) };

      const effectiveIds = effectiveSets.map((policySet: PsItem): string => policySet.id);
      const [directLinks, projectLinks, effectivePolicies, versioned] = await Promise.all([
        db.query.policySetWorkspaces.findMany({
          where: and(
            eq(policySetWorkspaces.workspaceId, workspaceId),
            inArray(policySetWorkspaces.policySetId, effectiveIds),
          ),
        }),
        workspace.projectId === null
          ? Promise.resolve([])
          : db.query.policySetProjects.findMany({
              where: and(
                eq(policySetProjects.projectId, workspace.projectId),
                inArray(policySetProjects.policySetId, effectiveIds),
              ),
            }),
        policyLinksForSets(db, effectiveIds, workspace.orgId),
        versionedPolicySetIds(db, effectiveIds),
      ]);
      const directIds = new Set(directLinks.map((link: Readonly<{ policySetId: string }>): string => link.policySetId));
      const projectIds = new Set(
        projectLinks.map((link: Readonly<{ policySetId: string }>): string => link.policySetId),
      );
      const policyCounts = new Map<string, number>();
      for (const policy of effectivePolicies) {
        policyCounts.set(policy.policySetId, (policyCounts.get(policy.policySetId) ?? 0) + 1);
      }

      return {
        data: await Promise.all(
          effectiveSets.map(
            async (policySet: PsItem): Promise<Record<string, unknown>> => ({
              id: policySet.id,
              type: "policy-sets",
              attributes: {
                ...(await policySetAttributes(policySet, versioned)),
                "policy-count": policyCounts.get(policySet.id) ?? 0,
                scope:
                  policySet.global === true
                    ? "global"
                    : directIds.has(policySet.id)
                      ? "workspace"
                      : projectIds.has(policySet.id)
                        ? "project"
                        : "global",
              },
            }),
          ),
        ),
        ...pagination(request, number, size, totalCount),
      };
    },
  )
  .get(
    "/api/v2/organizations/:org_name/policy-sets",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, request, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, tokenTeamId ?? null, "read-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      // the reference format list filters (policy-sets.mdx): filter[kind]=sentinel|opa, and a
      // name search. the reference format documents search[name]; the legacy q alias is kept
      // for backward compatibility (matches the workspaces list endpoint).
      // Policy-set kind mirrors the kind of its child policies (mixed sets
      // expose the set-level kind column).
      const { kind, searchName, number, size } = resolvePolicySetListQuery(request);
      const where = policySetListWhere(org.id, kind, searchName);
      const [filters, countRows] = await Promise.all([
        db.query.policySets.findMany({
          where,
          orderBy: [asc(policySets.name), asc(policySets.id)],
          limit: size,
          offset: (number - 1) * size,
        }),
        db.select({ total: count() }).from(policySets).where(where),
      ]);
      const totalCount = countRows[0]?.total ?? 0;
      if (filters.length === 0) return { data: [], ...pagination(request, number, size, totalCount) };
      const psIds = filters.map((ps: PsItem): string => ps.id);
      // Batch the per-set relationships (workspaces/projects/exclusions/policies).
      const [wsRows, projRows, exclRows, policyRows, stackRows, versioned] = await Promise.all([
        db.query.policySetWorkspaces.findMany({ where: inArray(policySetWorkspaces.policySetId, psIds) }),
        db.query.policySetProjects.findMany({ where: inArray(policySetProjects.policySetId, psIds) }),
        db.query.policySetExclusions.findMany({ where: inArray(policySetExclusions.policySetId, psIds) }),
        policyLinksForSets(db, psIds, org.id),
        db.query.policySetStacks.findMany({ where: inArray(policySetStacks.policySetId, psIds) }),
        versionedPolicySetIds(db, psIds),
      ]);
      const stackBySet = groupByPolicySetId(stackRows);
      const projBySet = groupByPolicySetId(projRows);
      const exclBySet = groupByPolicySetId(exclRows);
      const wsBySet = groupByPolicySetId(wsRows);
      const polBySet = groupByPolicySetId(policyRows);
      const data = await Promise.all(
        filters.map(
          async (ps: PsItem): Promise<Record<string, unknown>> => ({
            id: ps.id,
            type: "policy-sets",
            attributes: await policySetAttributes(ps, versioned),
            relationships: {
              organization: { data: { id: org.name, type: "organizations" } },
              workspaces: {
                data: (wsBySet.get(ps.id) ?? []).map(
                  (l): Record<string, string> => ({ id: l.workspaceId, type: "workspaces" }),
                ),
              },
              projects: {
                data: (projBySet.get(ps.id) ?? []).map(
                  (l): Record<string, string> => ({ id: l.projectId, type: "projects" }),
                ),
              },
              "workspace-exclusions": {
                data: (exclBySet.get(ps.id) ?? []).map(
                  (l): Record<string, string> => ({ id: l.workspaceId, type: "workspaces" }),
                ),
              },
              stacks: {
                data: (stackBySet.get(ps.id) ?? [])
                  .filter((l) => !l.isExclude)
                  .map((l) => ({ id: l.stackId, type: "stacks" })),
              },
              "stack-exclusions": {
                data: (stackBySet.get(ps.id) ?? [])
                  .filter((l) => l.isExclude)
                  .map((l) => ({ id: l.stackId, type: "stacks" })),
              },
              policies: {
                data: (polBySet.get(ps.id) ?? []).map((p): Record<string, string> => ({ id: p.id, type: "policies" })),
              },
            },
          }),
        ),
      );
      return { data, ...pagination(request, number, size, totalCount) };
    },
  )
  .post(
    "/api/v2/organizations/:org_name/policy-sets",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { data, attributes } = parsePatchPayload(body);
      const scalars = resolvePolicySetCreateScalars(attributes);
      if ("error" in scalars) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: scalars.error }] };
      }
      const initialWorkspaces = await initialPolicySetWorkspaceIds(data, attributes, org.id);
      if ("error" in initialWorkspaces) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: initialWorkspaces.error }] };
      }
      const id = `polset-${Array.from(crypto.getRandomValues(new Uint8Array(8)))
        .map((b: number): string => b.toString(16).padStart(2, "0"))
        .join("")}`;
      const content = await resolvePolicySetCreateContent(attributes, data, org.id);
      if ("error" in content) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: content.error }] };
      }
      const relationship = content.value.policyRelationship;
      const attachment = validatePolicyReferenceIds("data" in relationship ? relationship["data"] : []);
      if ("error" in attachment) return invalidPolicy(set, attachment.error);
      const result = await db.transaction(async (tx) => {
        const checked = await validatePolicyAttachments(tx, attachment.ids, {
          id,
          orgId: org.id,
          kind: scalars.value.kind,
        });
        if ("error" in checked) return checked;
        const [created] = await tx
          .insert(policySets)
          .values({
            id,
            orgId: org.id,
            ...scalars.value,
            policiesPath: content.value.policiesPath,
            vcsRepo: content.value.vcsRepo,
            policyUpdatePatterns: content.value.patterns,
            createdAt: Date.now(),
          })
          .returning();
        if (!created) throw new Error("Policy set disappeared after creation");
        if (initialWorkspaces.ids.length > 0)
          await tx
            .insert(policySetWorkspaces)
            .values(
              initialWorkspaces.ids.map((workspaceId) => ({ id: newResourceId("psw"), policySetId: id, workspaceId })),
            );
        await attachPolicies(tx, [id], checked.ids);
        return { created };
      }, policyTransactionOptions);
      if ("error" in result) return invalidPolicy(set, result.error);
      const { created } = result;
      (set as { status: number }).status = 201;
      return {
        data: {
          id,
          type: "policy-sets",
          attributes: await policySetAttributes(created),
          relationships: await policySetRelationships(created),
        },
      };
    },
  )
  .get(
    "/api/v2/policy-sets/:policy_set_id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "read-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return {
        data: {
          id: ps.id,
          type: "policy-sets",
          attributes: await policySetAttributes(ps),
          relationships: await policySetRelationships(ps),
        },
      };
    },
  )
  .patch(
    "/api/v2/policy-sets/:policy_set_id",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { data, attributes } = parsePatchPayload(body);
      const result = await db.transaction(async (tx) => {
        const [current] = await lockPolicySets(tx, [policySetId], ps.orgId);
        if (current === undefined) return { updated: undefined };
        const updates: Partial<typeof policySets.$inferInsert> = {};
        const content = await resolvePolicySetPatchContent(tx, current, attributes);
        if ("error" in content) return content;
        const linksError = await resolvePolicySetPatchLinks(
          tx,
          data,
          policySetId,
          content.value.vcsRepo,
          attributes["vcs-repo"] !== undefined,
          current.vcsRepo !== null,
        );
        if (linksError !== null) return { error: linksError };
        const fieldsError = await applyPolicySetPatchFields(
          tx,
          attributes,
          current,
          policySetId,
          content.value,
          updates,
        );
        if (fieldsError !== null) return { error: fieldsError };
        if (Object.keys(updates).length > 0)
          await tx.update(policySets).set(updates).where(eq(policySets.id, policySetId));
        return { updated: await tx.query.policySets.findFirst({ where: eq(policySets.id, policySetId) }) };
      }, policyTransactionOptions);
      if ("error" in result) return invalidPolicy(set, result.error);
      const { updated } = result;
      if (updated === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return {
        data: {
          id: updated.id,
          type: "policy-sets",
          attributes: await policySetAttributes(updated),
          relationships: await policySetRelationships(updated),
        },
      };
    },
  )
  .delete(
    "/api/v2/policy-sets/:policy_set_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const versions = await db.transaction(async (tx) => {
        const [current] = await lockPolicySets(tx, [policySetId], ps.orgId);
        if (!current) return [];
        const archives = await tx.query.policySetVersions.findMany({
          where: eq(policySetVersions.policySetId, policySetId),
        });
        await detachManualPolicies(tx, current);
        await tx.delete(policySets).where(eq(policySets.id, policySetId));
        return archives;
      }, policyTransactionOptions);
      await Promise.all(
        versions.map(async (version: PolicySetVersionItem): Promise<void> => {
          if (version.archivePath !== null) await rm(version.archivePath, { force: true });
        }),
      );
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- Policy Set Versions ---
  .post(
    "/api/v2/policy-sets/:policy_set_id/versions",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, request, set }: ParamCtx): Promise<unknown> => {
      const policySetId = params["policy_set_id"] ?? "";
      const policySet = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        policySet === undefined ||
        !(await checkOrganizationPermission(
          policySet.orgId,
          user?.id,
          tokenOrgId,
          tokenTeamId ?? null,
          "manage-policies",
        ))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const now = Date.now();
      const version = {
        id: newResourceId("polsetver"),
        policySetId,
        source: "tfe-api",
        status: "pending",
        statusTimestamps: {},
        statusMetadataSchemaVersion: 1,
        ingressAttributes: null,
        error: null,
        archivePath: null,
        createdAt: now,
        updatedAt: now,
      } satisfies typeof policySetVersions.$inferInsert;
      const uploaded = await db.transaction(async (tx) => {
        const [current] = await lockPolicySets(tx, [policySetId], policySet.orgId);
        if (!current || current.vcsRepo !== null || (await hasManualLinks(tx, policySetId))) return false;
        const owned = await tx.query.policies.findFirst({
          where: eq(policies.policySetId, policySetId),
          columns: { id: true },
        });
        if (owned !== undefined) return false;
        await tx.insert(policySetVersions).values(version);
        return true;
      }, policyTransactionOptions);
      if (!uploaded) return invalidPolicy(set, "Policy set does not support direct version uploads");
      (set as { status: number }).status = 201;
      return { data: policySetVersionResource(version, request, true) };
    },
  )
  .get(
    "/api/v2/policy-set-versions/:version_id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, request, set }: ParamCtx): Promise<unknown> => {
      const versionId = params["version_id"] ?? "";
      const version = await db.query.policySetVersions.findFirst({ where: eq(policySetVersions.id, versionId) });
      if (version === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const policySet = await db.query.policySets.findFirst({ where: eq(policySets.id, version.policySetId) });
      if (
        policySet === undefined ||
        !(await checkOrganizationPermission(
          policySet.orgId,
          user?.id,
          tokenOrgId,
          tokenTeamId ?? null,
          "read-policies",
        ))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const canUpload = await checkOrganizationPermission(
        policySet.orgId,
        user?.id,
        tokenOrgId,
        tokenTeamId ?? null,
        "manage-policies",
      );
      return { data: policySetVersionResource(version, request, canUpload) };
    },
  )
  .put(
    "/api/v2/policy-set-versions/:version_id/upload",
    async ({ params, body, request, set }: ParamCtx): Promise<unknown> => {
      const versionId = params["version_id"] ?? "";
      const uploadPath = `/api/v2/policy-set-versions/${versionId}/upload`;
      if (!validSignedApiURL(request, uploadPath, "PUT")) {
        (set as { status: number }).status = 401;
        return { errors: [{ status: "401", title: "Unauthorized", detail: "Upload URL is invalid or expired" }] };
      }
      const version = await db.query.policySetVersions.findFirst({ where: eq(policySetVersions.id, versionId) });
      if (version === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (version.source !== "tfe-api" || version.status !== "pending" || version.archivePath !== null) {
        (set as { status: number }).status = 409;
        return {
          errors: [{ status: "409", title: "Conflict", detail: "Policy set version content was already uploaded" }],
        };
      }
      const archive =
        body instanceof ArrayBuffer
          ? new Uint8Array(body)
          : ArrayBuffer.isView(body)
            ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
            : body instanceof Blob
              ? new Uint8Array(await body.arrayBuffer())
              : new Uint8Array(await request.arrayBuffer());
      if (archive.byteLength < 2 || archive[0] !== 0x1f || archive[1] !== 0x8b) {
        (set as { status: number }).status = 422;
        return {
          errors: [{ status: "422", title: "Unprocessable Entity", detail: "A non-empty tar.gz archive is required" }],
        };
      }
      await mkdir(POLICY_ARCHIVE_DIR, { recursive: true, mode: 0o700 });
      const archivePath = join(POLICY_ARCHIVE_DIR, `${versionId}.tar.gz`);
      const temporaryPath = `${archivePath}.${crypto.randomUUID()}.tmp`;
      try {
        await writeFile(temporaryPath, archive, { mode: 0o600 });
        await rename(temporaryPath, archivePath);
      } finally {
        await rm(temporaryPath, { force: true });
      }
      const readyAt = new Date().toISOString();
      await db
        .update(policySetVersions)
        .set({
          status: "ready",
          statusTimestamps: { uploadedAt: readyAt, readyAt },
          statusMetadataSchemaVersion: 1,
          archivePath,
          updatedAt: Date.now(),
        })
        .where(eq(policySetVersions.id, versionId));
      const updated = await db.query.policySetVersions.findFirst({ where: eq(policySetVersions.id, versionId) });
      if (updated === undefined) throw new Error("Policy set version disappeared after upload");
      return { data: policySetVersionResource(updated, request) };
    },
  )
  // --- Policy Set Relationships ---
  .post("/api/v2/policy-sets/:policy_set_id/relationships/policies", async (ctx: ParamCtx) =>
    changePolicyMembership(ctx, false),
  )
  .delete("/api/v2/policy-sets/:policy_set_id/relationships/policies", async (ctx: ParamCtx) =>
    changePolicyMembership(ctx, true),
  )
  .post(
    "/api/v2/policy-sets/:policy_set_id/relationships/workspaces",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (await hasTagPolicyScope(policySetId)) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Remove tag selectors before adding explicit associations" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const wsItems = payload["data"];
      if (Array.isArray(wsItems)) {
        const workspaceIds = wsItems
          .map((item: unknown): string =>
            item !== null && typeof item === "object" && typeof (item as Record<string, unknown>)["id"] === "string"
              ? ((item as Record<string, unknown>)["id"] as string)
              : "",
          )
          .filter((id: string): boolean => id !== "");
        const workspacesInOrg =
          workspaceIds.length === 0
            ? []
            : await db.query.workspaces.findMany({
                where: and(eq(workspaces.orgId, ps.orgId), inArray(workspaces.id, workspaceIds)),
              });
        const batch = workspacesInOrg.map((workspace): { id: string; policySetId: string; workspaceId: string } => ({
          id: newResourceId("psw"),
          policySetId,
          workspaceId: workspace.id,
        }));
        if (batch.length > 0) await db.insert(policySetWorkspaces).values(batch).onConflictDoNothing();
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .post("/api/v2/policy-sets/:policy_set_id/relationships/stacks", async (ctx: ParamCtx) =>
    changeStackScope(ctx, false, false),
  )
  .delete("/api/v2/policy-sets/:policy_set_id/relationships/stacks", async (ctx: ParamCtx) =>
    changeStackScope(ctx, false, true),
  )
  .post("/api/v2/policy-sets/:policy_set_id/relationships/stack-exclusions", async (ctx: ParamCtx) =>
    changeStackScope(ctx, true, false),
  )
  .delete("/api/v2/policy-sets/:policy_set_id/relationships/stack-exclusions", async (ctx: ParamCtx) =>
    changeStackScope(ctx, true, true),
  )
  .post(
    "/api/v2/policy-sets/:policy_set_id/relationships/projects",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (await hasTagPolicyScope(policySetId)) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Remove tag selectors before adding explicit associations" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const projItems = payload["data"];
      if (Array.isArray(projItems)) {
        const projectIds = projItems
          .map((item: unknown): string =>
            item !== null && typeof item === "object" && typeof (item as Record<string, unknown>)["id"] === "string"
              ? ((item as Record<string, unknown>)["id"] as string)
              : "",
          )
          .filter((id: string): boolean => id !== "");
        const projectsInOrg =
          projectIds.length === 0
            ? []
            : await db.query.projects.findMany({
                where: and(eq(projects.orgId, ps.orgId), inArray(projects.id, projectIds)),
              });
        const batch = projectsInOrg.map((project): { id: string; policySetId: string; projectId: string } => ({
          id: newResourceId("pspj"),
          policySetId,
          projectId: project.id,
        }));
        if (batch.length > 0) await db.insert(policySetProjects).values(batch).onConflictDoNothing();
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .delete(
    "/api/v2/policy-sets/:policy_set_id/relationships/projects",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const projItems = payload["data"];
      if (Array.isArray(projItems)) {
        const projIds = projItems
          .map((i: unknown): string =>
            i !== null && typeof i === "object" && typeof (i as Record<string, unknown>)["id"] === "string"
              ? ((i as Record<string, unknown>)["id"] as string)
              : "",
          )
          .filter((s: string): boolean => s !== "");
        if (projIds.length > 0)
          await db
            .delete(policySetProjects)
            .where(and(eq(policySetProjects.policySetId, policySetId), inArray(policySetProjects.projectId, projIds)));
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .post(
    "/api/v2/policy-sets/:policy_set_id/relationships/workspace-exclusions",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (await hasTagPolicyScope(policySetId)) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Remove tag selectors before adding explicit associations" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const wsItems = payload["data"];
      if (Array.isArray(wsItems)) {
        const workspaceIds = wsItems
          .map((item: unknown): string =>
            item !== null && typeof item === "object" && typeof (item as Record<string, unknown>)["id"] === "string"
              ? ((item as Record<string, unknown>)["id"] as string)
              : "",
          )
          .filter((id: string): boolean => id !== "");
        const workspacesInOrg =
          workspaceIds.length === 0
            ? []
            : await db.query.workspaces.findMany({
                where: and(eq(workspaces.orgId, ps.orgId), inArray(workspaces.id, workspaceIds)),
              });
        const batch = workspacesInOrg.map((workspace): { id: string; policySetId: string; workspaceId: string } => ({
          id: newResourceId("psex"),
          policySetId,
          workspaceId: workspace.id,
        }));
        if (batch.length > 0) await db.insert(policySetExclusions).values(batch).onConflictDoNothing();
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .delete(
    "/api/v2/policy-sets/:policy_set_id/relationships/workspace-exclusions",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const wsItems = payload["data"];
      if (Array.isArray(wsItems)) {
        const wsIds = wsItems
          .map((i: unknown): string =>
            i !== null && typeof i === "object" && typeof (i as Record<string, unknown>)["id"] === "string"
              ? ((i as Record<string, unknown>)["id"] as string)
              : "",
          )
          .filter((s: string): boolean => s !== "");
        if (wsIds.length > 0) {
          await db
            .delete(policySetExclusions)
            .where(
              and(eq(policySetExclusions.policySetId, policySetId), inArray(policySetExclusions.workspaceId, wsIds)),
            );
        }
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .post(
    "/api/v2/policy-sets/:policy_set_id/relationships/project-exclusions",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (await hasTagPolicyScope(policySetId)) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Remove tag selectors before adding explicit associations" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const projItems = payload["data"];
      if (Array.isArray(projItems)) {
        const projectIds = projItems
          .map((item: unknown): string =>
            item !== null && typeof item === "object" && typeof (item as Record<string, unknown>)["id"] === "string"
              ? ((item as Record<string, unknown>)["id"] as string)
              : "",
          )
          .filter((id: string): boolean => id !== "");
        const projectsInOrg =
          projectIds.length === 0
            ? []
            : await db.query.projects.findMany({
                where: and(eq(projects.orgId, ps.orgId), inArray(projects.id, projectIds)),
              });
        const batch = projectsInOrg.map((project): { id: string; policySetId: string; projectId: string } => ({
          id: newResourceId("pspex"),
          policySetId,
          projectId: project.id,
        }));
        if (batch.length > 0) await db.insert(policySetProjectExclusions).values(batch).onConflictDoNothing();
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .delete(
    "/api/v2/policy-sets/:policy_set_id/relationships/project-exclusions",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string; detail?: string }[] }> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const items = Array.isArray(payload["data"]) ? (payload["data"] as { id?: unknown }[]) : [];
      const projectIds = items
        .filter((item): item is { id: string } => typeof item?.id === "string")
        .map((item): string => item.id);
      if (projectIds.length === 0) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: "data must list at least one project to un-exclude",
            },
          ],
        };
      }
      await db
        .delete(policySetProjectExclusions)
        .where(
          and(
            eq(policySetProjectExclusions.policySetId, policySetId),
            inArray(policySetProjectExclusions.projectId, projectIds),
          ),
        );
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .delete(
    "/api/v2/policy-sets/:policy_set_id/relationships/workspaces",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const wsItems = payload["data"];
      if (Array.isArray(wsItems)) {
        const wsIds = wsItems
          .map((i: unknown): string =>
            i !== null && typeof i === "object" && typeof (i as Record<string, unknown>)["id"] === "string"
              ? ((i as Record<string, unknown>)["id"] as string)
              : "",
          )
          .filter((s: string): boolean => s !== "");
        if (wsIds.length > 0)
          await db
            .delete(policySetWorkspaces)
            .where(
              and(eq(policySetWorkspaces.policySetId, policySetId), inArray(policySetWorkspaces.workspaceId, wsIds)),
            );
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- Tag selectors (tag inclusion / exclusion) ---
  .post(
    "/api/v2/policy-sets/:policy_set_id/tag-selectors",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const items = payload["data"];
      if (!Array.isArray(items)) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity" }] };
      }
      if (
        items.length > 0 &&
        (await db.query.policySetStacks.findFirst({ where: eq(policySetStacks.policySetId, policySetId) }))
      ) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Remove explicit stack associations before adding tag selectors" }] };
      }
      if (items.length > 0 && (await hasExplicitPolicyScope(policySetId))) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Remove explicit associations before adding tag selectors" }] };
      }
      for (const item of items) {
        if (!(await upsertTagSelector(policySetId, item))) {
          (set as { status: number }).status = 422;
          return { errors: [{ status: "422", title: "Unprocessable Entity" }] };
        }
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .delete(
    "/api/v2/policy-sets/:policy_set_id/tag-selectors",
    async ({
      params,
      body,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const items = payload["data"];
      if (Array.isArray(items)) {
        for (const item of items) {
          await deleteTagSelector(policySetId, item);
        }
      }
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- Policies ---
  .get(
    "/api/v2/policy-sets/:policy_set_id/policies",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, request, set }: ParamCtx): Promise<unknown> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "read-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return policyPage(request, ps.orgId, await organizationName(ps.orgId), inPolicySet(db, policySetId, ps.orgId));
    },
  )
  .post(
    "/api/v2/policy-sets/:policy_set_id/policies",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (ps.vcsRepo !== null) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity" }] };
      }
      const { data, attributes } = parsePatchPayload(body);
      if (data?.["type"] !== "policies") {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: "data.type must be policies" }] };
      }
      if (attributes["kind"] !== undefined && attributes["kind"] !== ps.kind)
        return invalidPolicy(set, "A policy kind must match its policy set kind");
      if (ps.kind === "tfpolicy")
        return invalidPolicy(set, "tfpolicy policies must be managed through policy set versions");
      const scalars = resolvePolicyCreateScalars({ ...attributes, kind: ps.kind });
      if ("error" in scalars) return invalidPolicy(set, scalars.error);
      return createManualPolicy(ps.orgId, await organizationName(ps.orgId), [ps.id], scalars.value, set);
    },
  )
  .get(
    "/api/v2/policies/:policy_id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const policyId = params["policy_id"] ?? "";
      const [pol] = await db.select(policyFields(true)).from(policies).where(eq(policies.id, policyId)).limit(1);
      if (pol === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const resolvedOrgId = await resolvePolicyOrgId(pol);
      if (resolvedOrgId === null) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const org = await db.query.organizations.findFirst({ where: eq(organizations.id, resolvedOrgId) });
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, tokenTeamId ?? null, "read-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const memberships = await policySetIdsByPolicy(db, [policyId], org.id);
      return { data: policyResource(pol, org.name, memberships.get(policyId) ?? []) };
    },
  )
  .patch(
    "/api/v2/policies/:policy_id",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const policyId = params["policy_id"] ?? "";
      const org = await policyManagementOrg(policyId, user?.id, tokenOrgId, tokenTeamId);
      if (org === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { data, attributes } = parsePatchPayload(body);
      if (data?.["type"] !== "policies") return invalidPolicy(set, "data.type must be policies");
      const updates: Partial<typeof policies.$inferInsert> = {};
      const scalarsError = applyPolicyPatchScalars(attributes, updates);
      if (scalarsError !== null) return invalidPolicy(set, scalarsError);
      const result = await db.transaction(async (tx) => {
        const [locked] = await lockPolicies(tx, [policyId], org.id);
        if (locked === undefined) return { error: "Policy content is managed by its source" };
        const current = await tx.query.policies.findFirst({ where: eq(policies.id, policyId) });
        if (!current) throw new Error("Policy disappeared during update");
        const setIds = (await policySetIdsByPolicy(tx, [policyId], org.id)).get(policyId) ?? [];
        const error = resolvePolicyPatchEnforcement(attributes, current, setIds.length > 0, updates);
        if (error !== null) return { error };
        const [updated] =
          Object.keys(updates).length === 0
            ? [current]
            : await tx.update(policies).set(updates).where(eq(policies.id, policyId)).returning();
        if (!updated) throw new Error("Policy disappeared during update");
        return { data: policyResource(updated, org.name, setIds) };
      }, policyTransactionOptions);
      return result.error === undefined ? result : invalidPolicy(set, result.error);
    },
  )
  .delete(
    "/api/v2/policies/:policy_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const policyId = params["policy_id"] ?? "";
      const org = await policyManagementOrg(policyId, user?.id, tokenOrgId, tokenTeamId);
      if (org === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const deleted = await db.transaction(async (tx) => {
        const [current] = await lockPolicies(tx, [policyId], org.id);
        if (!current) return false;
        await tx.delete(policies).where(eq(policies.id, policyId));
        return true;
      }, policyTransactionOptions);
      if (!deleted) return invalidPolicy(set, "Policy content is managed by its source");
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- Policy Checks ---
  .get(
    "/api/v2/runs/:run_id/policy-checks",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const runId = params["run_id"] ?? "";
      const run = await db.query.runs.findFirst({ where: eq(runs.id, runId) });
      if (run === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.id, run.workspaceId) });
      if (
        ws === undefined ||
        !(await checkWorkspacePermission(ws, user?.id, tokenOrgId, tokenTeamId ?? null, "read"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const pcList = (await db.query.policyChecks.findMany({ where: eq(policyChecks.runId, runId) })).filter(
        (check) => !isPolicyEvaluationCheckpoint(check),
      );
      const contextFor = await policyCheckContexts(pcList, ws.orgId);
      const canOverride = await checkWorkspacePermission(
        ws,
        user?.id,
        tokenOrgId,
        tokenTeamId ?? null,
        "policy-override",
      );
      return {
        data: pcList.map((check: PcItem): Record<string, unknown> => {
          const { policy, isOverridable } = contextFor(check);
          return policyCheckResource(check, policy, {
            isOverridable,
            canOverride: canOverride && ["failed", "soft_failed"].includes(check.status),
          });
        }),
      };
    },
  )
  .get(
    "/api/v2/policy-checks/:check_id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const checkId = params["check_id"] ?? "";
      const pc = await db.query.policyChecks.findFirst({ where: eq(policyChecks.id, checkId) });
      if (pc === undefined || isPolicyEvaluationCheckpoint(pc)) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const run = await db.query.runs.findFirst({ where: eq(runs.id, pc.runId) });
      if (run === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.id, run.workspaceId) });
      if (
        ws === undefined ||
        !(await checkWorkspacePermission(ws, user?.id, tokenOrgId, tokenTeamId ?? null, "read"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { policy, isOverridable } = (await policyCheckContexts([pc], ws.orgId))(pc);
      const canOverride = await checkWorkspacePermission(
        ws,
        user?.id,
        tokenOrgId,
        tokenTeamId ?? null,
        "policy-override",
      );
      return { data: policyCheckResource(pc, policy, { isOverridable, canOverride }) };
    },
  )
  .get(
    "/api/v2/policy-checks/:check_id/output",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      // Audit finding 4: go-tfe PolicyChecks.Logs polls Read until finished,
      // then GETs this path and reads the RAW body as the log stream (not
      // JSON:API), so this returns text/plain rendered from the stored
      // evaluation outcome. Same read gate as the check itself.
      const checkId = params["check_id"] ?? "";
      const pc = await db.query.policyChecks.findFirst({ where: eq(policyChecks.id, checkId) });
      if (pc === undefined || isPolicyEvaluationCheckpoint(pc)) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const run = await db.query.runs.findFirst({ where: eq(runs.id, pc.runId) });
      if (run === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.id, run.workspaceId) });
      if (
        ws === undefined ||
        !(await checkWorkspacePermission(ws, user?.id, tokenOrgId, tokenTeamId ?? null, "read"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const lines = [`Policy check ${pc.id} status: ${pc.status}`];
      if (pc.result !== null && pc.result !== undefined) {
        try {
          lines.push(JSON.stringify(pc.result, null, 2) ?? "");
        } catch {
          lines.push("[unserializable result]");
        }
      }
      return new Response(`${lines.join("\n")}\n`, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    },
  )
  .post(
    "/api/v2/policy-checks/:check_id/actions/override",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const checkId = params["check_id"] ?? "";
      const pc = await db.query.policyChecks.findFirst({ where: eq(policyChecks.id, checkId) });
      if (pc === undefined || isPolicyEvaluationCheckpoint(pc)) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const run = await db.query.runs.findFirst({ where: eq(runs.id, pc.runId) });
      if (run === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.id, run.workspaceId) });
      if (
        ws === undefined ||
        !(await checkWorkspacePermission(ws, user?.id, tokenOrgId, tokenTeamId ?? null, "policy-override"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const overridden = await db.transaction(async (transaction) => {
        const database = transaction as unknown as typeof db;
        const locked = await database
          .update(runs)
          .set({ status: "policy_soft_failed" })
          .where(and(eq(runs.id, run.id), eq(runs.status, "policy_soft_failed")))
          .returning();
        if (locked.length === 0) return undefined;
        const checks = await overridableWorkspacePolicyChecks(database, ws, run.id, checkId);
        const check = checks[0];
        if (check === undefined) return undefined;
        const now = Date.now();
        const result = {
          ...check.result,
          overrideEvaluationId: check.result?.["policyEvaluationId"],
          overrideActorId: user?.id ?? null,
          overriddenAt: now,
        };
        const changed = await database
          .update(policyChecks)
          .set({ status: "overridden", result })
          .where(and(eq(policyChecks.id, checkId), eq(policyChecks.status, check.status)))
          .returning();
        if (changed.length !== 1) throw new Error("Policy check changed during override");
        await database.insert(auditLogs).values(
          auditLogValues({
            orgId: ws.orgId,
            userId: user?.id ?? null,
            action: "override-policy",
            resourceType: "policy-checks",
            resourceId: checkId,
            details: {
              runId: run.id,
              workspaceId: ws.id,
              policyEvaluationId: check.result?.["policyEvaluationId"],
              fromStatus: check.status,
              toStatus: "overridden",
              ...(tokenTeamId === null ? {} : { teamId: tokenTeamId }),
            },
            createdAt: now,
          }) as typeof auditLogs.$inferInsert,
        );
        if ((await workspacePolicyExecutionError(database, ws, run.id)) === null) {
          await database
            .update(runs)
            .set({ status: "planned" })
            .where(and(eq(runs.id, run.id), eq(runs.status, "policy_soft_failed")));
        }
        return changed[0];
      });
      if (overridden === undefined) {
        (set as { status: number }).status = 409;
        return {
          errors: [
            {
              status: "409",
              title: "Conflict",
              detail: "Only current, explicitly overridable policy denials can be overridden",
            },
          ],
        };
      }
      return {
        data: {
          id: overridden.id,
          type: "policy-checks",
          attributes: { status: overridden.status, result: overridden.result },
        },
      };
    },
  )
  // --- Policy Set Parameters ---
  .get(
    "/api/v2/policy-sets/:policy_set_id/parameters",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "read-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const paramsList = await db.query.policySetParameters.findMany({
        where: eq(policySetParameters.policySetId, policySetId),
      });
      return {
        data: paramsList.map((p: ParamItem): Record<string, unknown> => policySetParameterResource(p, policySetId)),
      };
    },
  )
  .post(
    "/api/v2/policy-sets/:policy_set_id/parameters",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const policySetId = params["policy_set_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { attributes: attrs } = parsePatchPayload(body);
      const fields = resolveParameterCreateFields(attrs);
      if ("error" in fields) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity" }] };
      }
      const id = newResourceId("psparam");
      const { key, value, sensitive, hcl } = fields.value;
      // Sensitive values are encrypted at rest like workspace variables
      // (issue #577): plaintext never lands in the value column.
      const stored = await variableValueForWrite(sensitive, value);
      await db
        .insert(policySetParameters)
        .values({ id, policySetId, key, value: stored.value, valueEncrypted: stored.valueEncrypted, sensitive, hcl });
      (set as { status: number }).status = 201;
      const created = await db.query.policySetParameters.findFirst({ where: eq(policySetParameters.id, id) });
      if (created === undefined) {
        (set as { status: number }).status = 500;
        return { errors: [{ status: "500", title: "Internal Server Error" }] };
      }
      return { data: policySetParameterResource(created, policySetId) };
    },
  )
  .get(
    "/api/v2/policy-sets/:policy_set_id/parameters/:param_id",
    async ({ params, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const policySetId = params["policy_set_id"] ?? "";
      const paramId = params["param_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "read-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const param = await db.query.policySetParameters.findFirst({
        where: and(eq(policySetParameters.id, paramId), eq(policySetParameters.policySetId, policySetId)),
      });
      if (param === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: policySetParameterResource(param, policySetId) };
    },
  )
  .patch(
    "/api/v2/policy-sets/:policy_set_id/parameters/:param_id",
    async ({ params, body, user, orgId: tokenOrgId, teamId: tokenTeamId, set }: ParamCtx): Promise<unknown> => {
      const policySetId = params["policy_set_id"] ?? "";
      const paramId = params["param_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const param = await db.query.policySetParameters.findFirst({
        where: and(eq(policySetParameters.id, paramId), eq(policySetParameters.policySetId, policySetId)),
      });
      if (param === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { attributes: attrs } = parsePatchPayload(body);
      const updates: Partial<typeof policySetParameters.$inferInsert> = {};
      if (typeof attrs["key"] === "string") updates.key = attrs["key"];
      if (typeof attrs["hcl"] === "boolean") updates.hcl = attrs["hcl"];
      const resolvedValue = await resolveParameterValueUpdate(attrs, param);
      if (resolvedValue !== null) {
        updates.value = resolvedValue.value;
        updates.valueEncrypted = resolvedValue.valueEncrypted;
        updates.sensitive = resolvedValue.sensitive;
      }
      if (Object.keys(updates).length > 0)
        await db.update(policySetParameters).set(updates).where(eq(policySetParameters.id, paramId));
      const updated = await db.query.policySetParameters.findFirst({ where: eq(policySetParameters.id, paramId) });
      if (updated === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: policySetParameterResource(updated, policySetId) };
    },
  )
  .delete(
    "/api/v2/policy-sets/:policy_set_id/parameters/:param_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId: tokenTeamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const policySetId = params["policy_set_id"] ?? "";
      const paramId = params["param_id"] ?? "";
      const ps = await db.query.policySets.findFirst({ where: eq(policySets.id, policySetId) });
      if (
        ps === undefined ||
        !(await checkOrganizationPermission(ps.orgId, user?.id, tokenOrgId, tokenTeamId ?? null, "manage-policies"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const param = await db.query.policySetParameters.findFirst({
        where: and(eq(policySetParameters.id, paramId), eq(policySetParameters.policySetId, policySetId)),
      });
      if (param === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.delete(policySetParameters).where(eq(policySetParameters.id, paramId));
      (set as { status: number }).status = 204;
      return {};
    },
  );
