import { azureDevOpsBaseUrl, azureDevOpsRepositoryHttpUrl, parseAzureDevOpsRepository } from "../lib/azure-devops";
import { parseBindings, replaceBindings } from "../lib/registry-artifact-tags";
import { integrationSetting } from "../lib/runtime-config";
import { newResourceId } from "../lib/resource-id";
import { Elysia } from "elysia";
import { db } from "../db";
import {
  configurationVersions,
  noCodeModules,
  noCodeVariableOptions,
  organizations,
  githubAppInstallations,
  oauthClients,
  oauthTokens,
  registryGpgKeys,
  registryModules,
  registryModuleVersions,
  moduleTestConfigurations,
  moduleTestConfigurationVersions,
  moduleTestResults,
  moduleTestRuns,
  testVariables,
  registryProviders,
  registryProviderPlatforms,
  registryProviderVersions,
  workspaces,
  type users,
} from "../db/schema";
import type { SQL } from "drizzle-orm";
import { eq, and, asc, count, desc, inArray, isNull, or, ne, sql } from "drizzle-orm";
import {
  caseInsensitiveLike,
  checkOrganizationPermission,
  checkOrgPermission,
  checkRegistryReadPermission,
  checkRunRegistryRead,
  pageRequest,
  pagination,
  type DeepReadonly,
  type RequestWithUrl,
} from "../lib/utils";
import { join } from "path";
import { mkdir, rm, writeFile } from "fs/promises";
import { authPlugin } from "../auth";
import { signedApiURL, validSignedApiURL } from "../lib/utils";
import { ingestModuleArchive, MAX_MODULE_ARCHIVE_BYTES } from "../lib/registry-module-archive";
import { inspectRegistryModule } from "../lib/registry-module-metadata";
import { synchronizeRegistryModule, validateRegistryModuleRepository } from "../lib/registry-module-sync";
import { highestUsableModuleVersion, isModuleVersion, sortModuleVersionsDescending } from "../lib/registry-version";
import {
  moduleTestConfiguration,
  moduleTestResource,
  readModuleTestResult,
  runModuleTest,
  type ModuleTestEnvironmentFactory,
} from "../lib/module-tests";
import { cachedOrgByName } from "../lib/cached-lookups";
import { encryptSecret, isEncryptedSecret } from "../lib/secrets";
import { isUniqueConstraintError } from "../lib/validation";
import { cancelDurableJobs, enqueueDurableJob } from "../lib/durable-jobs";
import {
  moduleTestIdentityEnvironment,
  revokeWorkloadIdentityTokens,
  type CredentialProvider,
} from "../lib/workload-identity";

const CV_STORAGE_DIR = join(process.env["STORAGE_DIR"] ?? join(import.meta.dir, "../../storage"), "cv");
const REGISTRY_MODULE_STORAGE_DIR = join(
  process.env["STORAGE_DIR"] ?? join(import.meta.dir, "../../storage"),
  "modules",
);
type SetObj = Readonly<{ status?: number | string; headers: Readonly<Record<string, string | number>> }>;

async function moduleTestEnvironmentFactory(
  moduleId: string,
  moduleName: string,
  orgId: string,
  runId: string,
): Promise<ModuleTestEnvironmentFactory> {
  const [configuration, organization] = await Promise.all([
    db.query.moduleTestConfigurations.findFirst({ where: eq(moduleTestConfigurations.moduleId, moduleId) }),
    db.query.organizations.findFirst({ where: eq(organizations.id, orgId) }),
  ]);
  return async (stagingDirectory: string): Promise<Readonly<Record<string, string>>> => {
    if (
      configuration?.oidcEnabled !== true ||
      configuration.oidcProvider === null ||
      organization === undefined ||
      !["aws", "gcp", "azure", "vault"].includes(configuration.oidcProvider)
    )
      return {};
    const values =
      configuration.oidcConfiguration !== null && typeof configuration.oidcConfiguration === "object"
        ? configuration.oidcConfiguration
        : {};
    const identity = await moduleTestIdentityEnvironment(
      {
        organizationId: organization.id,
        organizationName: organization.name,
        moduleName,
        runId,
        ttlSeconds: organization.moduleTestTokenTtl,
      },
      { provider: configuration.oidcProvider as CredentialProvider, values },
      stagingDirectory,
    );
    return identity.environment;
  };
}

function registryNotFound(set: SetObj): { errors: { status: string; title: string }[] } {
  (set as { status: number }).status = 404;
  return { errors: [{ status: "404", title: "Not Found" }] };
}

function registryInvalid(set: SetObj, detail: string): { errors: { status: string; title: string; detail: string }[] } {
  (set as { status: number }).status = 422;
  return { errors: [{ status: "422", title: "Unprocessable Entity", detail }] };
}

/** Resolve a registry module by its namespace/name/provider triple and verify
 * the caller may read it, so protocol endpoints share one lookup+guard path. */
async function findRegistryModule(
  namespace: string,
  name: string,
  provider: string,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  run: { runId: string; workspaceId: string; organizationId: string } | null | undefined,
): Promise<ModItem | undefined> {
  const mod = await db.query.registryModules.findFirst({
    where: and(
      eq(registryModules.namespace, namespace),
      eq(registryModules.name, name),
      eq(registryModules.provider, provider),
    ),
  });
  if (mod === undefined) return undefined;
  if (
    !checkRunRegistryRead(run, mod.orgId) &&
    !(await checkRegistryReadPermission(userId, mod.orgId, "modules", tokenOrgId))
  )
    return undefined;
  return mod;
}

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
    readonly headers: Readonly<{ get: (name: string) => string | null }>;
    readonly arrayBuffer: () => Promise<ArrayBuffer>;
  }>;
  readonly set: SetObj;
}>;

type ModItem = DeepReadonly<typeof registryModules.$inferSelect>;
type ModVerItem = DeepReadonly<typeof registryModuleVersions.$inferSelect>;
type NoCodeItem = DeepReadonly<typeof noCodeModules.$inferSelect>;
type NoCodeVariableOptionItem = DeepReadonly<typeof noCodeVariableOptions.$inferSelect>;
type OrgItem = DeepReadonly<typeof organizations.$inferSelect>;
type ProvItem = DeepReadonly<typeof registryProviders.$inferSelect>;

// go-tfe RegistryProvider carries a pointer `organization` relationship;
// omitting it makes the provider nil-deref v.Organization.Name.
export function registryProviderResource(
  value: Omit<ProvItem, "tagBindings">,
  orgName: string,
): Record<string, unknown> {
  // Provider identity is immutable. Both timestamps must survive a refresh.
  const createdAt = new Date(value.createdAt).toISOString();
  return {
    id: value.id,
    type: "registry-providers",
    attributes: {
      namespace: value.namespace,
      name: value.type,
      "registry-name": value.registryName,
      "created-at": createdAt,
      "updated-at": createdAt,
    },
    relationships: { organization: { data: { id: orgName, type: "organizations" } } },
  };
}
type ProvVerItem = DeepReadonly<typeof registryProviderVersions.$inferSelect>;
type PlatItem = DeepReadonly<typeof registryProviderPlatforms.$inferSelect>;

function registryProviderVersionResource(version: ProvVerItem): Record<string, unknown> {
  return {
    id: version.id,
    type: "registry-provider-versions",
    attributes: {
      version: version.version,
      "key-id": version.keyId,
      protocols: version.protocols,
      "shasums-url": version.shasumsUrl,
      "shasums-signature-url": version.shasumsSignatureUrl,
      "created-at": new Date(version.createdAt).toISOString(),
    },
  };
}

function registryProviderPlatformResource(platform: PlatItem): Record<string, unknown> {
  return {
    id: platform.id,
    type: "registry-provider-platforms",
    attributes: {
      os: platform.os,
      arch: platform.arch,
      filename: platform.filename,
      "download-url": platform.downloadUrl,
      shasum: platform.shasum,
    },
  };
}

function validModuleVersion(value: string): boolean {
  return isModuleVersion(value);
}

function registryModuleVersionResource(version: ModVerItem): Record<string, unknown> {
  return {
    id: version.id,
    type: "registry-module-versions",
    attributes: {
      version: version.version,
      status: version.status,
      source: version.source,
      deprecated: version.isDeprecated === true,
      revoked: version.isRevoked === true,
      "key-id": version.keyId,
      "commit-sha": version.commitSha,
      tag: version.vcsTag,
      branch: version.vcsBranch,
      "source-directory": version.sourceDirectory,
      metadata: version.metadata,
      "ingest-error": version.ingestError,
      "published-at": version.publishedAt === null ? null : new Date(version.publishedAt).toISOString(),
      "created-at": new Date(version.createdAt).toISOString(),
      "updated-at": new Date(version.updatedAt ?? version.createdAt).toISOString(),
    },
    relationships: {
      "registry-module": { data: { id: version.moduleId, type: "registry-modules" } },
    },
    links: version.status === "pending" ? { upload: `/api/v2/registry-module-versions/${version.id}/upload` } : {},
  };
}

type ProviderDependency = Readonly<{ name: string; source: string | null }>;

function metadataProviderDependencies(metadata: unknown): readonly ProviderDependency[] {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return [];
  const providers = (metadata as Record<string, unknown>)["providers"];
  if (!Array.isArray(providers)) return [];
  return providers.flatMap((value): ProviderDependency[] => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
    const provider = value as Record<string, unknown>;
    if (typeof provider["name"] !== "string" || provider["name"] === "") return [];
    return [
      {
        name: provider["name"],
        source: typeof provider["source"] === "string" && provider["source"] !== "" ? provider["source"] : null,
      },
    ];
  });
}

function primaryProviderSource(moduleProvider: string, metadata: unknown): string | null {
  const providers = metadataProviderDependencies(metadata);
  const exact = providers.find((provider): boolean => provider.name === moduleProvider && provider.source !== null);
  if (exact?.source !== null && exact !== undefined) return exact.source;

  const candidates = providers.filter(
    (provider): boolean => provider.source !== null && provider.source.split("/").at(-1) === moduleProvider,
  );
  return candidates.length === 1 ? (candidates[0]?.source ?? null) : null;
}

function latestUsableProviderSource(moduleProvider: string, versions: readonly ModVerItem[]): string | null {
  const latest = highestUsableModuleVersion(versions);
  return latest === undefined ? null : primaryProviderSource(moduleProvider, latest.metadata);
}

type NoCodeReference = Pick<NoCodeItem, "id" | "moduleId" | "enabled">;
type ModuleReadAccess = Readonly<{ canManage: boolean; canReadNoCode: boolean }>;

async function moduleReadAccess(
  orgId: string,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
): Promise<ModuleReadAccess> {
  const canManage = await checkOrganizationPermission(orgId, userId, tokenOrgId, teamId ?? null, "manage-modules");
  // Cross-organization registry sharing does not grant access to the
  // producer's no-code configuration.
  const canReadNoCode = canManage || (await checkOrgPermission(userId, orgId, "member", tokenOrgId));
  return { canManage, canReadNoCode };
}

async function noCodeReferences(moduleIds: readonly string[]): Promise<Map<string, NoCodeReference>> {
  if (moduleIds.length === 0) return new Map();
  const rows = await db.query.noCodeModules.findMany({
    columns: { id: true, moduleId: true, enabled: true },
    where: inArray(noCodeModules.moduleId, [...moduleIds]),
  });
  return new Map(rows.map((row) => [row.moduleId, row]));
}

function moduleRepositoryResource(m: ModItem): Record<string, unknown> | null {
  if (m.publishingMechanism !== "vcs") return null;
  return {
    identifier: m.repositoryIdentifier,
    "display-identifier": m.repositoryDisplayIdentifier,
    "repository-url": m.repositoryUrl,
    "repository-http-url": m.repositoryUrl,
    branch: m.branch ?? "",
    tags: m.publishingWorkflow === "tag",
    "source-directory": m.sourceDirectory,
    "ingress-submodules": m.ingressSubmodules,
    "tag-prefix": m.tagPrefix,
    ...(m.vcsConnectionType === "github-app" ? { "github-app-installation-id": m.vcsConnectionId } : {}),
    ...(m.vcsConnectionType === "oauth-token" ? { "oauth-token-id": m.vcsConnectionId } : {}),
  };
}

// go-tfe requires the organization relationship, even on an unpublished module.
export async function registryModuleResource(
  m: ModItem,
  orgName: string,
  canManage: boolean,
  options: Readonly<{
    canReadNoCode?: boolean;
    versions?: readonly ModVerItem[];
    noCode?: NoCodeReference | null;
  }> = {},
): Promise<Record<string, unknown>> {
  const [unsorted, noCode] = await Promise.all([
    options.versions ??
      db.query.registryModuleVersions.findMany({
        where: eq(registryModuleVersions.moduleId, m.id),
        orderBy: [desc(registryModuleVersions.createdAt)],
      }),
    options.noCode === undefined && (canManage || options.canReadNoCode)
      ? noCodeReferences([m.id]).then((refs) => refs.get(m.id))
      : options.noCode,
  ]);
  const versions = sortModuleVersionsDescending(unsorted);
  return {
    id: m.id,
    type: "registry-modules",
    attributes: {
      name: m.name,
      provider: m.provider,
      "provider-source": latestUsableProviderSource(m.provider, versions),
      namespace: m.namespace,
      "registry-name": "private",
      "no-code": noCode?.enabled === true,
      description: m.description,
      "publishing-mechanism": m.publishingMechanism,
      "publishing-workflow": m.publishingWorkflow,
      status: m.status,
      "version-statuses": versions.map((version) => ({
        version: version.version,
        status: version.status,
        error: version.ingestError ?? "",
        deprecated: version.isDeprecated === true,
        revoked: version.isRevoked === true,
      })),
      "vcs-repo": moduleRepositoryResource(m),
      "last-successful-sync-at":
        m.lastSuccessfulSyncAt === null ? null : new Date(m.lastSuccessfulSyncAt).toISOString(),
      "last-sync-attempt-at": m.lastSyncAttemptAt === null ? null : new Date(m.lastSyncAttemptAt).toISOString(),
      "last-sync-error": m.lastSyncError,
      "created-at": new Date(m.createdAt).toISOString(),
      "updated-at": new Date(m.updatedAt ?? m.createdAt).toISOString(),
      permissions: {
        "can-delete": canManage,
        "can-resync": canManage && m.publishingWorkflow === "tag",
        "can-retry": canManage,
      },
    },
    relationships: {
      organization: { data: { id: orgName, type: "organizations" } },
      // Omit absent relationships. The provider indexes the first element
      // whenever go-tfe returns a non-nil no-code-modules slice.
      ...(noCode ? { "no-code-modules": { data: [{ id: noCode.id, type: "no-code-modules" }] } } : {}),
      versions: { data: [] },
      tags: { data: [] },
    },
    links: {
      self: `/api/v2/organizations/${encodeURIComponent(orgName)}/registry-modules/private/${encodeURIComponent(m.namespace)}/${encodeURIComponent(m.name)}/${encodeURIComponent(m.provider)}`,
    },
  };
}

async function moduleTestTarget(
  moduleId: string,
  versionReference: string,
): Promise<Readonly<{ mod: ModItem; version: ModVerItem }> | undefined> {
  const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, moduleId) });
  if (mod === undefined) return undefined;
  const version = await db.query.registryModuleVersions.findFirst({
    where: and(
      eq(registryModuleVersions.moduleId, moduleId),
      or(eq(registryModuleVersions.version, versionReference), eq(registryModuleVersions.id, versionReference)),
    ),
  });
  return version === undefined ? undefined : { mod, version };
}

async function availableModuleVersions(moduleId: string): Promise<ModVerItem[]> {
  const versions = await db.query.registryModuleVersions.findMany({
    where: eq(registryModuleVersions.moduleId, moduleId),
    orderBy: [desc(registryModuleVersions.createdAt)],
  });
  const available = await Promise.all(
    versions.map(
      async (version): Promise<boolean> =>
        version.status === "ok" &&
        version.isRevoked !== true &&
        version.archivePath !== null &&
        (await Bun.file(version.archivePath).exists()),
    ),
  );
  return sortModuleVersionsDescending(versions.filter((_, index): boolean => available[index] === true));
}

async function deleteRegistryModuleAndArchives(moduleId: string): Promise<void> {
  const versions = await db.query.registryModuleVersions.findMany({
    where: eq(registryModuleVersions.moduleId, moduleId),
  });
  await db.delete(registryModules).where(eq(registryModules.id, moduleId));
  await Promise.allSettled(
    versions.flatMap((version): Promise<void>[] =>
      version.archivePath === null ? [] : [rm(version.archivePath, { force: true })],
    ),
  );
}

export async function checkRegistryManagementRead(
  userId: string | undefined,
  orgId: string,
  kind: "modules" | "providers",
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
): Promise<boolean> {
  return (
    (await checkRegistryReadPermission(userId, orgId, kind, tokenOrgId)) ||
    (await checkOrganizationPermission(
      orgId,
      userId,
      tokenOrgId,
      teamId,
      kind === "modules" ? "manage-modules" : "manage-providers",
    ))
  );
}

type TestConfigVersionRow = DeepReadonly<typeof moduleTestConfigurationVersions.$inferSelect>;

async function resolveTestConfigVersionForUpload(
  configurationVersionId: string,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
  request: ParamCtx["request"],
  set: SetObj,
): Promise<Readonly<{ configuration: TestConfigVersionRow; mod: ModItem } | { failure: unknown }>> {
  const configuration = await db.query.moduleTestConfigurationVersions.findFirst({
    where: eq(moduleTestConfigurationVersions.id, configurationVersionId),
  });
  const mod =
    configuration === undefined
      ? undefined
      : await db.query.registryModules.findFirst({ where: eq(registryModules.id, configuration.moduleId) });
  const path = `/api/v2/module-test-configuration-versions/${configurationVersionId}/upload`;
  const authorized =
    mod !== undefined &&
    (await checkOrganizationPermission(mod.orgId, userId, tokenOrgId, teamId ?? null, "manage-modules"));
  if (configuration === undefined || mod === undefined || (!authorized && !validSignedApiURL(request, path, "PUT")))
    return { failure: registryNotFound(set) };
  return { configuration, mod };
}

async function readAndValidateUploadArchive(
  body: unknown,
  request: ParamCtx["request"],
  set: SetObj,
): Promise<Readonly<{ bytes: Uint8Array } | { failure: unknown }>> {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_MODULE_ARCHIVE_BYTES) {
    (set as { status: number }).status = 413;
    return {
      failure: {
        errors: [
          { status: "413", title: "Payload Too Large", detail: "Configuration archive exceeds the upload limit" },
        ],
      },
    };
  }
  const bytes = await uploadedBytes(body, request);
  if (bytes.byteLength === 0) {
    (set as { status: number }).status = 400;
    return { failure: { errors: [{ status: "400", title: "Bad Request", detail: "Configuration archive is empty" }] } };
  }
  if (bytes.byteLength > MAX_MODULE_ARCHIVE_BYTES) {
    (set as { status: number }).status = 413;
    return {
      failure: {
        errors: [
          { status: "413", title: "Payload Too Large", detail: "Configuration archive exceeds the upload limit" },
        ],
      },
    };
  }
  return { bytes };
}

async function claimAndStoreConfigArchive(
  configurationId: string,
  bytes: Uint8Array,
): Promise<Readonly<{ alreadyUploaded: true } | { stored: true }>> {
  const claimed = await db
    .update(moduleTestConfigurationVersions)
    .set({ status: "uploading" })
    .where(
      and(
        eq(moduleTestConfigurationVersions.id, configurationId),
        eq(moduleTestConfigurationVersions.status, "pending"),
        isNull(moduleTestConfigurationVersions.archivePath),
      ),
    )
    .returning({ id: moduleTestConfigurationVersions.id });
  if (claimed.length !== 1) return { alreadyUploaded: true as const };
  const archivePath = join(CV_STORAGE_DIR, `module-test-config-${configurationId}.tar.gz`);
  try {
    await mkdir(CV_STORAGE_DIR, { recursive: true, mode: 0o700 });
    await writeFile(archivePath, bytes, { mode: 0o600 });
    const uploadedAt = Date.now();
    await db
      .update(moduleTestConfigurationVersions)
      .set({ archivePath, status: "uploaded", uploadedAt })
      .where(eq(moduleTestConfigurationVersions.id, configurationId));
  } catch (error: unknown) {
    await db
      .update(moduleTestConfigurationVersions)
      .set({ status: "pending" })
      .where(
        and(
          eq(moduleTestConfigurationVersions.id, configurationId),
          eq(moduleTestConfigurationVersions.status, "uploading"),
        ),
      );
    throw error;
  }
  return { stored: true as const };
}

async function uploadedBytes(body: unknown, request: ParamCtx["request"]): Promise<Uint8Array> {
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body !== undefined) return new TextEncoder().encode(JSON.stringify(body));
  return new Uint8Array(await request.arrayBuffer());
}

async function createVcsBranchVersion(mod: ModItem, version: string, set: SetObj): Promise<unknown> {
  if (mod.publishingWorkflow !== "branch") {
    (set as { status: number }).status = 422;
    return {
      errors: [
        {
          status: "422",
          title: "Unprocessable Entity",
          detail: "Tag-based module versions are created by matching VCS tags",
        },
      ],
    };
  }
  try {
    await synchronizeRegistryModule(mod, version);
    const created = await db.query.registryModuleVersions.findFirst({
      where: and(eq(registryModuleVersions.moduleId, mod.id), eq(registryModuleVersions.version, version)),
    });
    if (created === undefined) throw new Error("The branch revision did not produce a module version");
    (set as { status: number }).status = 201;
    return { data: registryModuleVersionResource(created) };
  } catch (error: unknown) {
    (set as { status: number }).status = 422;
    return {
      errors: [
        {
          status: "422",
          title: "Unprocessable Entity",
          detail: error instanceof Error ? error.message : "Branch publication failed",
        },
      ],
    };
  }
}

async function resolveModuleVersionKeyId(
  mod: ModItem,
  attributes: Readonly<Record<string, unknown>>,
): Promise<Readonly<{ keyId: string | null } | { error: string }>> {
  const rawKeyId = attributes["key-id"];
  if (rawKeyId !== undefined && (typeof rawKeyId !== "string" || rawKeyId === "")) {
    return { error: "key-id must identify a GPG key" };
  }
  const keyId = typeof rawKeyId === "string" ? rawKeyId.toUpperCase() : null;
  if (keyId !== null && (await registrySigningKey(mod.orgId, mod.namespace, keyId)) === undefined) {
    return { error: "key-id must identify a GPG key in the module namespace" };
  }
  return { keyId };
}

function parseModuleVersionEnvelope(
  body: unknown,
): Readonly<{ attributes: Readonly<Record<string, unknown>> } | { error: string }> {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data =
    payload["data"] !== null && typeof payload["data"] === "object" ? (payload["data"] as Record<string, unknown>) : {};
  if (data["type"] !== undefined && data["type"] !== "registry-module-versions") {
    return { error: "data.type must be registry-module-versions" };
  }
  const attributes =
    data["attributes"] !== null && typeof data["attributes"] === "object"
      ? (data["attributes"] as Record<string, unknown>)
      : {};
  return { attributes };
}

async function createRegistryModuleVersion(
  mod: ModItem,
  attributes: Readonly<Record<string, unknown>>,
  set: SetObj,
): Promise<unknown> {
  const version = typeof attributes["version"] === "string" ? attributes["version"].replace(/^v/, "") : "";
  if (!validModuleVersion(version)) {
    (set as { status: number }).status = 422;
    return {
      errors: [{ status: "422", title: "Unprocessable Entity", detail: "Version must be a semantic module version" }],
    };
  }
  const duplicate = await db.query.registryModuleVersions.findFirst({
    where: and(eq(registryModuleVersions.moduleId, mod.id), eq(registryModuleVersions.version, version)),
  });
  if (duplicate !== undefined) {
    (set as { status: number }).status = 422;
    return { errors: [{ status: "422", title: "Unprocessable Entity", detail: `Version ${version} already exists` }] };
  }
  if (mod.publishingMechanism === "vcs") {
    return await createVcsBranchVersion(mod, version, set);
  }

  const key = await resolveModuleVersionKeyId(mod, attributes);
  if ("error" in key) {
    (set as { status: number }).status = 422;
    return { errors: [{ status: "422", title: "Unprocessable Entity", detail: key.error }] };
  }
  const keyId = key.keyId;
  const commitSha =
    typeof attributes["commit-sha"] === "string" && attributes["commit-sha"] !== "" ? attributes["commit-sha"] : null;
  const now = Date.now();
  const id = newResourceId("modver");
  const created: typeof registryModuleVersions.$inferInsert = {
    id,
    moduleId: mod.id,
    version,
    status: "pending",
    source: "tfe-api",
    keyId,
    commitSha,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await db.insert(registryModuleVersions).values(created);
  } catch (error: unknown) {
    if (!isUniqueConstraintError(error)) throw error;
    (set as { status: number }).status = 422;
    return { errors: [{ status: "422", title: "Unprocessable Entity", detail: `Version ${version} already exists` }] };
  }
  (set as { status: number }).status = 201;
  const row = await db.query.registryModuleVersions.findFirst({ where: eq(registryModuleVersions.id, id) });
  if (row === undefined) throw new Error("Created registry module version could not be loaded");
  return { data: registryModuleVersionResource(row) };
}

async function registrySigningKey(
  orgId: string,
  namespace: string,
  keyId: string | null,
): Promise<DeepReadonly<typeof registryGpgKeys.$inferSelect> | undefined> {
  if (keyId === null) return undefined;
  return db.query.registryGpgKeys.findFirst({
    where: and(
      eq(registryGpgKeys.orgId, orgId),
      eq(registryGpgKeys.namespace, namespace),
      eq(registryGpgKeys.keyId, keyId),
    ),
  });
}

function matchesMirrorHostname(provider: ProvItem, hostname: string, requestUrl: string): boolean {
  const origin =
    provider.registryName === "public"
      ? "registry.terraform.io"
      : new URL(process.env["PUBLIC_URL"] ?? requestUrl).host;
  return hostname === origin;
}

type NoCodeInput = Readonly<{
  moduleId: string | undefined;
  versionPin: string | undefined;
  enabled: boolean | undefined;
  variableOptions: readonly VariableOptionInput[] | undefined;
}>;

type VariableOptionInput = Readonly<{
  id: string | undefined;
  variableName: string;
  variableType: string;
  options: readonly unknown[];
}>;

type TerraformType =
  | Readonly<{ kind: "any" | "string" | "number" | "bool"; constraint: string }>
  | Readonly<{ kind: "list" | "set" | "map" | "optional"; constraint: string; item: TerraformType }>
  | Readonly<{ kind: "tuple"; constraint: string; items: readonly TerraformType[] }>
  | Readonly<{ kind: "object"; constraint: string; fields: Readonly<Record<string, TerraformType>> }>;

function parseScalarType(name: string): TerraformType | undefined {
  if (name === "any" || name === "dynamic") return { kind: "any", constraint: "any" };
  if (name === "string") return { kind: "string", constraint: "string" };
  if (name === "number" || name === "integer" || name === "float") return { kind: "number", constraint: "number" };
  if (name === "bool" || name === "boolean") return { kind: "bool", constraint: "bool" };
  if (name === "array") return { kind: "list", constraint: "list(any)", item: { kind: "any", constraint: "any" } };
  return undefined;
}

function parseBareCollectionType(name: string): TerraformType | undefined {
  if (name === "list" || name === "set" || name === "map") {
    return { kind: name, constraint: `${name}(any)`, item: { kind: "any", constraint: "any" } };
  }
  return undefined;
}

class TerraformTypeParser {
  private position = 0;

  constructor(private readonly source: string) {}

  public parseDocument(): TerraformType | undefined {
    const parsed = this.parse();
    this.skipSpace();
    return parsed !== undefined && this.position === this.source.length ? parsed : undefined;
  }

  public parse(): TerraformType | undefined {
    const rawName = this.identifier();
    if (rawName === undefined) return undefined;
    const name = rawName.toLowerCase();
    const scalar = parseScalarType(name);
    if (scalar !== undefined) return scalar;
    if (!this.take("(")) return parseBareCollectionType(name);
    if (name === "list" || name === "set" || name === "map" || name === "optional")
      return this.parseCollectionType(name);
    if (name === "tuple") return this.parseTupleType();
    if (name === "object") return this.parseObjectType();
    return undefined;
  }

  private skipSpace(): void {
    while (/\s/.test(this.source[this.position] ?? "")) this.position += 1;
  }

  private take(value: string): boolean {
    this.skipSpace();
    if (!this.source.startsWith(value, this.position)) return false;
    this.position += value.length;
    return true;
  }

  private identifier(): string | undefined {
    this.skipSpace();
    const match = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(this.source.slice(this.position));
    if (match === null) return undefined;
    this.position += match[0].length;
    return match[0];
  }

  private parseCollectionType(name: "list" | "set" | "map" | "optional"): TerraformType | undefined {
    const item = this.parse();
    if (item === undefined || !this.take(")")) return undefined;
    return { kind: name, constraint: `${name}(${item.constraint})`, item };
  }

  private parseTupleType(): TerraformType | undefined {
    if (!this.take("[")) return undefined;
    const items = this.parseTupleItems();
    if (items === undefined) return undefined;
    if (!this.take("]") || !this.take(")")) return undefined;
    return { kind: "tuple", constraint: `tuple([${items.map((item): string => item.constraint).join(", ")}])`, items };
  }

  private parseTupleItems(): TerraformType[] | undefined {
    const items: TerraformType[] = [];
    this.skipSpace();
    while ((this.source[this.position] ?? "") !== "]") {
      const item = this.parse();
      if (item === undefined) return undefined;
      items.push(item);
      this.skipSpace();
      if ((this.source[this.position] ?? "") === "]") break;
      if (!this.take(",")) return undefined;
    }
    return items;
  }

  private parseObjectType(): TerraformType | undefined {
    if (!this.take("{")) return undefined;
    const fields = this.parseObjectFields();
    if (fields === undefined) return undefined;
    if (!this.take("}") || !this.take(")")) return undefined;
    const entries = Object.entries(fields).map(([key, value]): string => `${key} = ${value.constraint}`);
    return { kind: "object", constraint: `object({ ${entries.join(", ")} })`, fields };
  }

  private parseObjectFields(): Record<string, TerraformType> | undefined {
    const fields: Record<string, TerraformType> = {};
    this.skipSpace();
    while ((this.source[this.position] ?? "") !== "}") {
      const fieldName = this.identifier();
      if (fieldName === undefined || fields[fieldName] !== undefined || (!this.take("=") && !this.take(":")))
        return undefined;
      const fieldType = this.parse();
      if (fieldType === undefined) return undefined;
      fields[fieldName] = fieldType;
      this.skipSpace();
      if ((this.source[this.position] ?? "") === "}") break;
      if (!this.take(",")) return undefined;
    }
    return fields;
  }
}

function parseTerraformType(source: string): TerraformType | undefined {
  return new TerraformTypeParser(source).parseDocument();
}

function matchesListType(value: unknown, item: TerraformType): boolean {
  return Array.isArray(value) && value.every((entry: unknown): boolean => matchesTerraformType(entry, item));
}

function matchesMapType(value: unknown, item: TerraformType): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((entry: unknown): boolean => matchesTerraformType(entry, item))
  );
}

function matchesTupleType(value: unknown, items: readonly TerraformType[]): boolean {
  return (
    Array.isArray(value) &&
    value.length === items.length &&
    value.every((entry: unknown, index: number): boolean => {
      const item = items[index];
      return item !== undefined && matchesTerraformType(entry, item);
    })
  );
}

function matchesObjectType(value: unknown, fields: Readonly<Record<string, TerraformType>>): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.entries(fields).every(([key, fieldType]): boolean => {
    const optional = fieldType.kind === "optional";
    return (optional && record[key] === undefined) || matchesTerraformType(record[key], fieldType);
  });
}

function matchesTerraformType(value: unknown, type: TerraformType): boolean {
  if (type.kind === "any") return true;
  if (type.kind === "string") return typeof value === "string";
  if (type.kind === "number") return typeof value === "number" && Number.isFinite(value);
  if (type.kind === "bool") return typeof value === "boolean";
  if (type.kind === "list" || type.kind === "set") return matchesListType(value, type.item);
  if (type.kind === "map") return matchesMapType(value, type.item);
  if (type.kind === "optional") return value === null || matchesTerraformType(value, type.item);
  if (type.kind === "tuple") return matchesTupleType(value, type.items);
  const objectType = type as Extract<TerraformType, Readonly<{ kind: "object" }>>;
  return matchesObjectType(value, objectType.fields);
}

function variableOptionValues(
  id: string | undefined,
  values: Readonly<Record<string, unknown>>,
): VariableOptionInput | Readonly<{ error: string }> {
  const variableName = values["variable-name"];
  const variableType = values["variable-type"];
  const options = values["options"];
  if (typeof variableName !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(variableName)) {
    return { error: "variable-name must be a valid Terraform variable name" };
  }
  if (typeof variableType !== "string") return { error: `variable-type is required for ${variableName}` };
  const terraformType = parseTerraformType(variableType.trim());
  if (terraformType === undefined) return { error: `variable-type is invalid for ${variableName}` };
  if (!Array.isArray(options)) return { error: `options must be an array for ${variableName}` };
  if (!options.every((option: unknown): boolean => matchesTerraformType(option, terraformType))) {
    return { error: `options must match variable-type for ${variableName}` };
  }
  return { id, variableName, variableType: variableType.trim(), options };
}

function variableOptionEntry(entry: unknown): VariableOptionInput | Readonly<{ error: string }> {
  if (entry === null || typeof entry !== "object") return { error: "variable-options entries must be objects" };
  const item = entry as Record<string, unknown>;
  if (item["type"] !== "variable-options") return { error: "variable-options type must be variable-options" };
  const id = item["id"];
  if (id !== undefined && (typeof id !== "string" || id === ""))
    return { error: "variable-options id must be a non-empty string" };
  const attributes = item["attributes"];
  if (attributes === null || typeof attributes !== "object")
    return { error: "variable-options attributes are required" };
  return variableOptionValues(typeof id === "string" ? id : undefined, attributes as Record<string, unknown>);
}

function variableOptionsInput(raw: unknown): readonly VariableOptionInput[] | Readonly<{ error: string }> {
  if (!Array.isArray(raw)) return { error: "variable-options.data must be an array" };
  const parsed: VariableOptionInput[] = [];
  const names = new Set<string>();
  for (const entry of raw) {
    const result = variableOptionEntry(entry);
    if ("error" in result) return result;
    if (names.has(result.variableName))
      return { error: `variable-options contains duplicate variable-name ${result.variableName}` };
    names.add(result.variableName);
    parsed.push(result);
  }
  return parsed;
}

function noCodeDataSection(body: unknown): Readonly<{ data: Record<string, unknown> } | { error: string }> {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const rawData = payload["data"];
  if (rawData === null || typeof rawData !== "object") return { error: "data is required" };
  const data = rawData as Record<string, unknown>;
  if (data["type"] !== "no-code-modules") return { error: "data.type must be no-code-modules" };
  return { data };
}

function noCodeAttributesSection(
  data: Readonly<Record<string, unknown>>,
): Readonly<{ enabled: unknown; versionPin: unknown } | { error: string }> {
  const rawAttributes = data["attributes"];
  if (rawAttributes !== undefined && (rawAttributes === null || typeof rawAttributes !== "object")) {
    return { error: "data.attributes must be an object" };
  }
  const attributes = (rawAttributes ?? {}) as Record<string, unknown>;
  const enabled = attributes["enabled"];
  const versionPin = attributes["version-pin"];
  if (enabled !== undefined && typeof enabled !== "boolean") return { error: "enabled must be a boolean" };
  if (versionPin !== undefined && (typeof versionPin !== "string" || versionPin.trim() === "")) {
    return { error: "version-pin must be a non-empty string" };
  }
  return { enabled, versionPin };
}

function noCodeRelationshipsSection(
  data: Readonly<Record<string, unknown>>,
): Readonly<{ relationships: Record<string, unknown> } | { error: string }> {
  const rawRelationships = data["relationships"];
  if (rawRelationships !== undefined && (rawRelationships === null || typeof rawRelationships !== "object")) {
    return { error: "data.relationships must be an object" };
  }
  const relationships = typeof rawRelationships === "object" ? (rawRelationships as Record<string, unknown>) : {};
  return { relationships };
}

function noCodeModuleIdSection(
  relationships: Readonly<Record<string, unknown>>,
  requireModule: boolean,
): Readonly<{ moduleId: string | undefined } | { error: string }> {
  const rawRegistryModule = relationships["registry-module"];
  let moduleId: string | undefined;
  if (rawRegistryModule !== undefined) {
    const registryModule =
      rawRegistryModule !== null && typeof rawRegistryModule === "object"
        ? (rawRegistryModule as Record<string, unknown>)
        : {};
    const rawRegistryData = registryModule["data"];
    const registryData =
      rawRegistryData !== null && typeof rawRegistryData === "object"
        ? (rawRegistryData as Record<string, unknown>)
        : {};
    if (
      (registryData["type"] !== "registry-module" && registryData["type"] !== "registry-modules") ||
      typeof registryData["id"] !== "string" ||
      registryData["id"] === ""
    ) {
      return { error: "registry-module relationship is invalid" };
    }
    moduleId = registryData["id"];
  }
  if (requireModule && moduleId === undefined) return { error: "registry-module relationship is required" };
  return { moduleId };
}

function noCodeVariableOptionsSection(
  relationships: Readonly<Record<string, unknown>>,
): Readonly<{ variableOptions: readonly VariableOptionInput[] | undefined } | { error: string }> {
  const rawVariableOptions = relationships["variable-options"];
  if (rawVariableOptions === undefined) return { variableOptions: undefined };
  if (rawVariableOptions === null || typeof rawVariableOptions !== "object") {
    return { error: "variable-options relationship is invalid" };
  }
  const options = variableOptionsInput((rawVariableOptions as Record<string, unknown>)["data"]);
  if ("error" in options) return options;
  return { variableOptions: options };
}

function noCodeInput(body: unknown, requireModule: boolean): NoCodeInput | Readonly<{ error: string }> {
  const dataSection = noCodeDataSection(body);
  if ("error" in dataSection) return dataSection;
  const attributeSection = noCodeAttributesSection(dataSection.data);
  if ("error" in attributeSection) return attributeSection;
  const relationshipSection = noCodeRelationshipsSection(dataSection.data);
  if ("error" in relationshipSection) return relationshipSection;
  const moduleSection = noCodeModuleIdSection(relationshipSection.relationships, requireModule);
  if ("error" in moduleSection) return moduleSection;
  const optionsSection = noCodeVariableOptionsSection(relationshipSection.relationships);
  if ("error" in optionsSection) return optionsSection;

  return {
    moduleId: moduleSection.moduleId,
    versionPin: typeof attributeSection.versionPin === "string" ? attributeSection.versionPin.trim() : undefined,
    enabled: typeof attributeSection.enabled === "boolean" ? attributeSection.enabled : undefined,
    variableOptions: optionsSection.variableOptions,
  };
}

type VcsModuleEnvelope = Readonly<{
  data: Record<string, unknown>;
  attributes: Record<string, unknown>;
  vcsRepo: Record<string, unknown>;
}>;

type VcsModuleNaming = Readonly<{
  identifier: string;
  name: string;
  provider: string;
}>;

type VcsModuleConnection = Readonly<{
  githubAppInstallationId: unknown;
  oauthTokenId: unknown;
  connectionCount: number;
  branch: string | null;
}>;

type VcsModuleOptions = Readonly<{
  sourceDirectory: string;
  tagPrefix: string;
  initialVersion: string;
  identifierValid: boolean;
  ingressSubmodules: unknown;
}>;

function parseVcsEnvelope(body: unknown): VcsModuleEnvelope {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data =
    payload["data"] !== null && typeof payload["data"] === "object" ? (payload["data"] as Record<string, unknown>) : {};
  const attributes =
    data["attributes"] !== null && typeof data["attributes"] === "object"
      ? (data["attributes"] as Record<string, unknown>)
      : {};
  const vcsRepo =
    attributes["vcs-repo"] !== null && typeof attributes["vcs-repo"] === "object"
      ? (attributes["vcs-repo"] as Record<string, unknown>)
      : {};
  return { data, attributes, vcsRepo };
}

function parseVcsNaming(
  attributes: Readonly<Record<string, unknown>>,
  vcsRepo: Readonly<Record<string, unknown>>,
): VcsModuleNaming {
  const identifier = typeof vcsRepo["identifier"] === "string" ? vcsRepo["identifier"].trim() : "";
  const repositoryName = identifier.split("/").at(-1) ?? "";
  const conventional = /^terraform-([a-z0-9]+)-([A-Za-z0-9][A-Za-z0-9_-]*)$/.exec(repositoryName);
  const rawModuleName = attributes["module-name"] ?? attributes["name"];
  const rawProvider = attributes["module-provider"] ?? attributes["provider"];
  const name = typeof rawModuleName === "string" ? rawModuleName.trim() : (conventional?.[2] ?? "");
  const provider = typeof rawProvider === "string" ? rawProvider.trim() : (conventional?.[1] ?? "");
  return { identifier, name, provider };
}

function parseVcsConnection(vcsRepo: Readonly<Record<string, unknown>>): VcsModuleConnection {
  // The provider sends an empty GitHub App ID alongside a real OAuth token.
  const rawAppId = vcsRepo["github-app-installation-id"];
  const githubAppInstallationId = rawAppId === "" ? undefined : rawAppId;
  const oauthTokenId = vcsRepo["oauth-token-id"];
  const connectionCount =
    Number(typeof githubAppInstallationId === "string" && githubAppInstallationId !== "") +
    Number(typeof oauthTokenId === "string" && oauthTokenId !== "");
  const branch =
    typeof vcsRepo["branch"] === "string" && vcsRepo["branch"].trim() !== "" ? vcsRepo["branch"].trim() : null;
  return { githubAppInstallationId, oauthTokenId, connectionCount, branch };
}

function parseVcsOptions(
  attributes: Readonly<Record<string, unknown>>,
  vcsRepo: Readonly<Record<string, unknown>>,
  identifier: string,
): VcsModuleOptions {
  const rawSourceDirectory = attributes["source-directory"] ?? vcsRepo["source-directory"];
  const rawTagPrefix = attributes["tag-prefix"] ?? vcsRepo["tag-prefix"];
  const sourceDirectory = typeof rawSourceDirectory === "string" ? rawSourceDirectory.trim() : "";
  const tagPrefix = typeof rawTagPrefix === "string" ? rawTagPrefix.trim() : "";
  const rawInitialVersion = attributes["initial-version"] ?? attributes["version"];
  const initialVersion = typeof rawInitialVersion === "string" ? rawInitialVersion.replace(/^v/, "") : "0.0.0";
  return {
    sourceDirectory,
    tagPrefix,
    initialVersion,
    identifierValid: validVcsModuleIdentifier(identifier),
    ingressSubmodules: vcsRepo["ingress-submodules"] === undefined ? false : vcsRepo["ingress-submodules"],
  };
}

function validVcsModuleIdentifier(identifier: string): boolean {
  const parts = identifier.split("/");
  return (
    (parts.length === 2 && parts.every((part): boolean => /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/.test(part))) ||
    parseAzureDevOpsRepository(identifier) !== undefined
  );
}

function isValidSourceDirectory(sourceDirectory: string): boolean {
  return (
    sourceDirectory === "" ||
    (!sourceDirectory.startsWith("/") && !sourceDirectory.includes("\\") && !sourceDirectory.split("/").includes(".."))
  );
}

function vcsModuleFieldError(
  data: Readonly<Record<string, unknown>>,
  naming: VcsModuleNaming,
  connection: VcsModuleConnection,
  options: VcsModuleOptions,
): string | null {
  if (typeof options.ingressSubmodules !== "boolean") return "ingress-submodules must be a boolean";
  if (data["type"] !== "registry-modules" || !options.identifierValid || connection.connectionCount !== 1) {
    return "A repository identifier and exactly one VCS connection are required";
  }
  if (
    !/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/.test(naming.name) ||
    !/^[a-z0-9]{1,64}$/.test(naming.provider)
  ) {
    return "Repository name must follow terraform-<provider>-<module>, or module-name and provider must be supplied";
  }
  if (!isValidSourceDirectory(options.sourceDirectory) || options.tagPrefix.length > 128) {
    return "Source directory or tag prefix is invalid";
  }
  if (connection.branch !== null && !validModuleVersion(options.initialVersion)) {
    return "Branch-based publication requires a semantic initial-version";
  }
  return null;
}

type VcsConnectionStatus = Readonly<{
  available: boolean;
  azureDevOps?: boolean;
  repositoryBaseUrl: string | null;
}>;

async function resolveGithubAppConnection(orgId: string, installationId: string): Promise<VcsConnectionStatus> {
  const available =
    (await db.query.githubAppInstallations.findFirst({
      where: and(eq(githubAppInstallations.id, installationId), eq(githubAppInstallations.orgId, orgId)),
    })) !== undefined;
  return { available, repositoryBaseUrl: integrationSetting("GITHUB_APP_HTTP_URL") ?? "https://github.com" };
}

async function resolveOauthConnection(orgId: string, oauthTokenId: unknown): Promise<VcsConnectionStatus> {
  const token = await db.query.oauthTokens.findFirst({ where: eq(oauthTokens.id, oauthTokenId as string) });
  const client =
    token === undefined
      ? undefined
      : await db.query.oauthClients.findFirst({
          where: and(eq(oauthClients.id, token.oauthClientId), eq(oauthClients.orgId, orgId)),
        });
  const available =
    client !== undefined && ["github", "github_enterprise", "ado_services"].includes(client.serviceProvider);
  if (client?.serviceProvider === "ado_services") {
    const valid =
      azureDevOpsBaseUrl(client.adoOrgName, client.apiUrl) !== undefined &&
      azureDevOpsBaseUrl(client.adoOrgName, client.httpUrl) !== undefined;
    return { available: valid, repositoryBaseUrl: valid ? "https://dev.azure.com" : null, azureDevOps: true };
  }
  return {
    available,
    repositoryBaseUrl: client?.httpUrl ?? (client?.serviceProvider === "github" ? "https://github.com" : null),
  };
}

async function resolveVcsConnection(orgId: string, connection: VcsModuleConnection): Promise<VcsConnectionStatus> {
  if (typeof connection.githubAppInstallationId === "string") {
    return resolveGithubAppConnection(orgId, connection.githubAppInstallationId);
  }
  return resolveOauthConnection(orgId, connection.oauthTokenId);
}

function vcsConnectionRef(
  connection: VcsModuleConnection,
): Readonly<{ type: "github-app" | "oauth-token"; id: string }> {
  if (typeof connection.githubAppInstallationId === "string") {
    return { type: "github-app", id: connection.githubAppInstallationId };
  }
  return { type: "oauth-token", id: connection.oauthTokenId as string };
}

function vcsDisplayIdentifier(vcsRepo: Readonly<Record<string, unknown>>, identifier: string): string {
  if (typeof vcsRepo["display-identifier"] === "string") return vcsRepo["display-identifier"];
  if (typeof vcsRepo["display_identifier"] === "string") return vcsRepo["display_identifier"];
  return identifier;
}

function buildVcsRepositoryUrl(
  repositoryBaseUrl: string | null,
  rawRepositoryUrl: unknown,
  identifier: string,
): Readonly<{ url: string | null } | { error: string }> {
  let repositoryUrl: string | null = null;
  if (repositoryBaseUrl === "https://dev.azure.com") {
    const url = azureDevOpsRepositoryHttpUrl(identifier);
    return url === undefined ? { error: "Invalid Azure DevOps repository identifier" } : { url };
  }
  if (repositoryBaseUrl !== null) {
    try {
      const parsed = new URL(repositoryBaseUrl);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        parsed.username = "";
        parsed.password = "";
        repositoryUrl = `${parsed.toString().replace(/\/$/, "")}/${identifier}`;
      }
    } catch {
      // An invalid optional connection URL should not fabricate a github.com link.
    }
  }
  if (typeof rawRepositoryUrl === "string") {
    try {
      const parsed = new URL(rawRepositoryUrl);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error();
      parsed.username = "";
      parsed.password = "";
      repositoryUrl = parsed.toString();
    } catch {
      return { error: "repository-url must be an HTTP or HTTPS URL" };
    }
  }
  return { url: repositoryUrl };
}

async function checkVcsRepositoryAccess(
  orgId: string,
  connection: VcsModuleConnection,
  identifier: string,
): Promise<string | null> {
  try {
    await validateRegistryModuleRepository({
      orgId,
      vcsConnectionType: typeof connection.githubAppInstallationId === "string" ? "github-app" : "oauth-token",
      vcsConnectionId:
        typeof connection.githubAppInstallationId === "string"
          ? connection.githubAppInstallationId
          : (connection.oauthTokenId as string),
      repositoryIdentifier: identifier,
    });
  } catch (error: unknown) {
    return error instanceof Error ? error.message : "Repository validation failed";
  }
  return null;
}

// go-tfe routes tag-based OAuth registration to /registry-modules. That
// path carries no organization, so use the token's owning organization.
async function vcsModuleOrganization(
  orgName: string | undefined,
  vcsRepo: Readonly<Record<string, unknown>>,
): Promise<Pick<OrgItem, "id" | "name"> | undefined> {
  const requested = vcsRepo["organization-name"];
  if (orgName !== undefined) {
    if (requested !== undefined && requested !== "" && requested !== orgName) return undefined;
    return cachedOrgByName(orgName);
  }
  const tokenId = vcsRepo["oauth-token-id"];
  if (typeof tokenId !== "string" || tokenId === "") return undefined;
  const [owner] = await db
    .select({ id: organizations.id, name: organizations.name })
    .from(oauthTokens)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthTokens.oauthClientId))
    .innerJoin(organizations, eq(organizations.id, oauthClients.orgId))
    .where(eq(oauthTokens.id, tokenId));
  return requested === undefined || requested === "" || requested === owner?.name ? owner : undefined;
}

type ModuleRepository = Pick<
  ModItem,
  "vcsConnectionType" | "vcsConnectionId" | "repositoryIdentifier" | "repositoryDisplayIdentifier" | "repositoryUrl"
>;

async function resolveModuleRepository(
  orgId: string,
  identifier: string,
  connection: VcsModuleConnection,
  vcsRepo: Readonly<Record<string, unknown>>,
  ingressSubmodules: boolean,
): Promise<ModuleRepository | Readonly<{ error: string }>> {
  const status = await resolveVcsConnection(orgId, connection);
  if (!status.available) return { error: "The selected VCS connection is unavailable or unsupported" };
  if (ingressSubmodules && status.azureDevOps !== true)
    return { error: "Submodule ingress requires Azure DevOps Services" };
  const result = buildVcsRepositoryUrl(status.repositoryBaseUrl, vcsRepo["repository-url"], identifier);
  if ("error" in result) return result;
  const error = await checkVcsRepositoryAccess(orgId, connection, identifier);
  if (error !== null) return { error };
  const ref = vcsConnectionRef(connection);
  return {
    vcsConnectionType: ref.type,
    vcsConnectionId: ref.id,
    repositoryIdentifier: identifier,
    repositoryDisplayIdentifier: vcsDisplayIdentifier(vcsRepo, identifier),
    repositoryUrl: result.url,
  };
}

async function createVcsRegistryModule({
  params,
  body,
  user,
  orgId: tokenOrgId,
  teamId,
  set,
}: Omit<ParamCtx, "params"> & Readonly<{ params?: ParamCtx["params"] }>): Promise<unknown> {
  const envelope = parseVcsEnvelope(body);
  const org = await vcsModuleOrganization(params?.["org_name"], envelope.vcsRepo);
  if (
    org === undefined ||
    !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
  )
    return registryNotFound(set);
  const naming = parseVcsNaming(envelope.attributes, envelope.vcsRepo);
  const connection = parseVcsConnection(envelope.vcsRepo);
  const options = parseVcsOptions(envelope.attributes, envelope.vcsRepo, naming.identifier);
  const error = vcsModuleFieldError(envelope.data, naming, connection, options);
  if (error !== null) return registryInvalid(set, error);
  const workflow = moduleWorkflow(envelope.vcsRepo);
  if ("error" in workflow) return registryInvalid(set, workflow.error);
  const repository = await resolveModuleRepository(
    org.id,
    naming.identifier,
    connection,
    envelope.vcsRepo,
    options.ingressSubmodules === true,
  );
  if ("error" in repository) return registryInvalid(set, repository.error);
  const id = newResourceId("mod");
  const [created] = await db
    .insert(registryModules)
    .values({
      id,
      orgId: org.id,
      namespace: org.name,
      name: naming.name,
      provider: naming.provider,
      publishingMechanism: "vcs",
      publishingWorkflow: connection.branch === null ? "tag" : "branch",
      ...repository,
      sourceDirectory: options.sourceDirectory,
      ingressSubmodules: options.ingressSubmodules === true,
      tagPrefix: options.tagPrefix,
      branch: connection.branch,
      status: "pending",
    })
    .onConflictDoNothing()
    .returning({ id: registryModules.id });
  if (!created) return registryInvalid(set, "This private module already exists");
  return finishVcsModuleCreation(id, connection.branch, options.initialVersion, org.name, set);
}

async function finishVcsModuleCreation(
  id: string,
  branch: string | null,
  initialVersion: string,
  orgName: string,
  set: ParamCtx["set"],
): Promise<unknown> {
  const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, id) });
  if (mod === undefined) throw new Error("Registry module could not be created");
  try {
    await synchronizeRegistryModule(mod, branch === null ? undefined : initialVersion);
  } catch {
    // Registration succeeded. Sync records its error on the module, and a
    // later tag webhook or explicit resync can retry version publication.
  }
  const updated = await db.query.registryModules.findFirst({ where: eq(registryModules.id, id) });
  if (updated === undefined) throw new Error("Registry module could not be created");
  (set as { status: number }).status = 201;
  return { data: await registryModuleResource(updated, orgName, true) };
}

function variableOptionResource(option: NoCodeVariableOptionItem): Record<string, unknown> {
  return {
    id: option.id,
    type: "variable-options",
    attributes: {
      "variable-name": option.variableName,
      "variable-type": option.variableType,
      options: option.options,
    },
    relationships: {
      "no-code-allowed-module": {
        data: { id: option.noCodeModuleId, type: "no-code-allowed-modules" },
      },
    },
  };
}

function noCodeResource(
  noCode: NoCodeItem,
  org: OrgItem,
  mod: ModItem,
  version: ModVerItem,
  options: readonly NoCodeVariableOptionItem[],
): Record<string, unknown> {
  return {
    id: noCode.id,
    type: "no-code-modules",
    attributes: {
      enabled: noCode.enabled,
      "version-pin": version.version,
    },
    relationships: {
      organization: {
        data: { id: org.name, type: "organizations" },
        links: { related: `/api/v2/organizations/${org.name}` },
      },
      "registry-module": {
        data: { id: mod.id, type: "registry-modules" },
        links: { related: `/api/v2/registry-modules/${mod.id}` },
      },
      "variable-options": {
        data: options.map((option): Record<string, string> => ({ id: option.id, type: "variable-options" })),
      },
    },
    links: { self: `/api/v2/no-code-modules/${noCode.id}` },
  };
}

async function replaceVariableOptions(noCodeModuleId: string, options: readonly VariableOptionInput[]): Promise<void> {
  await db.delete(noCodeVariableOptions).where(eq(noCodeVariableOptions.noCodeModuleId, noCodeModuleId));
  if (options.length === 0) return;
  const now = Date.now();
  await db.insert(noCodeVariableOptions).values(
    options.map((option): typeof noCodeVariableOptions.$inferInsert => ({
      id: newResourceId("ncvaropt"),
      noCodeModuleId,
      variableName: option.variableName,
      variableType: option.variableType,
      options: [...option.options],
      createdAt: now,
      updatedAt: now,
    })),
  );
}

async function validateVariableOptionPatch(
  noCodeModuleId: string,
  options: readonly VariableOptionInput[],
): Promise<Readonly<{ error: string }> | undefined> {
  const existing = await db.query.noCodeVariableOptions.findMany({
    where: eq(noCodeVariableOptions.noCodeModuleId, noCodeModuleId),
  });
  const namesById = new Map(existing.map((option): [string, string] => [option.id, option.variableName]));
  for (const option of options) {
    if (option.id !== undefined && !namesById.has(option.id)) {
      return { error: `variable-options ${option.id} does not belong to this no-code module` };
    }
    namesById.set(option.id ?? `new-${crypto.randomUUID()}`, option.variableName);
  }
  const names = [...namesById.values()];
  return new Set(names).size === names.length
    ? undefined
    : { error: "variable-options variable-name values must be unique for this no-code module" };
}

async function patchVariableOptions(
  noCodeModuleId: string,
  options: readonly VariableOptionInput[],
): Promise<Readonly<{ error: string }> | undefined> {
  for (const option of options) {
    if (option.id === undefined) {
      await db.insert(noCodeVariableOptions).values({
        id: newResourceId("ncvaropt"),
        noCodeModuleId,
        variableName: option.variableName,
        variableType: option.variableType,
        options: [...option.options],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      continue;
    }
    const existing = await db.query.noCodeVariableOptions.findFirst({ where: eq(noCodeVariableOptions.id, option.id) });
    if (existing?.noCodeModuleId !== noCodeModuleId)
      return { error: `variable-options ${option.id} does not belong to this no-code module` };
    await db
      .update(noCodeVariableOptions)
      .set({
        variableName: option.variableName,
        variableType: option.variableType,
        options: [...option.options],
        updatedAt: Date.now(),
      })
      .where(eq(noCodeVariableOptions.id, option.id));
  }
  return undefined;
}

function testVariableResource(variable: DeepReadonly<typeof testVariables.$inferSelect>): Record<string, unknown> {
  const raw = variable;
  return {
    id: raw.id,
    type: "vars",
    attributes: {
      key: raw.key,
      value: raw.sensitive ? null : raw.value,
      description: raw.description ?? "",
      category: raw.category,
      hcl: raw.hcl,
      sensitive: raw.sensitive,
      "version-id": String(raw.updatedAt),
    },
  };
}

type TestVarsParams = {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- Elysia route params preserve API path names.
  org_name?: string | undefined;
  // eslint-disable-next-line @typescript-eslint/naming-convention -- Elysia route params preserve API path names.
  registry_name?: string | undefined;
  namespace?: string | undefined;
  // eslint-disable-next-line @typescript-eslint/naming-convention -- Elysia route params preserve API path names.
  module_name?: string | undefined;
  provider?: string | undefined;
  // eslint-disable-next-line @typescript-eslint/naming-convention -- Elysia route params preserve API path names.
  variable_id?: string | undefined;
};

async function findTestVarsModule(
  params: TestVarsParams,
): Promise<DeepReadonly<typeof registryModules.$inferSelect> | undefined> {
  const orgName = params.org_name ?? "";
  const namespace = params.namespace ?? "";
  const moduleName = params.module_name ?? "";
  const provider = params.provider ?? "";
  if (params.registry_name !== "private" || orgName === "" || moduleName === "" || provider === "") return undefined;
  const org = await cachedOrgByName(orgName);
  if (org === undefined) return undefined;
  return db.query.registryModules.findFirst({
    where: and(
      eq(registryModules.orgId, org.id),
      eq(registryModules.namespace, namespace === "" ? orgName : namespace),
      eq(registryModules.name, moduleName),
      eq(registryModules.provider, provider),
    ),
  });
}

type TestVariableRow = DeepReadonly<typeof testVariables.$inferSelect>;
type TestVariableFields = Partial<
  Pick<typeof testVariables.$inferSelect, "key" | "value" | "sensitive" | "hcl" | "category" | "description">
>;

async function testVariableFieldsForWrite(
  input: Readonly<TestVariableFields>,
  previous?: TestVariableRow,
): Promise<Readonly<TestVariableFields>> {
  if (!(input.sensitive ?? previous?.sensitive)) return input;
  // Preserve a sealed value on metadata edits. Legacy plaintext is protected
  // on the next edit, and newly supplied values are always treated as plaintext.
  if (input.value === undefined && previous?.sensitive && isEncryptedSecret(previous.value)) return input;
  return { ...input, value: await encryptSecret(input.value ?? previous?.value ?? "", { force: true }) };
}

async function resolveTestVariableForWrite(
  params: TestVarsParams,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
  set: SetObj,
): Promise<Readonly<{ variable: TestVariableRow } | { failure: unknown }>> {
  const mod = await findTestVarsModule(params);
  if (
    mod === undefined ||
    params.variable_id === undefined ||
    !(await checkOrganizationPermission(mod.orgId, userId, tokenOrgId, teamId ?? null, "manage-modules"))
  )
    return { failure: registryNotFound(set) };
  const variable = await db.query.testVariables.findFirst({
    where: and(eq(testVariables.moduleId, mod.id), eq(testVariables.id, params.variable_id)),
  });
  return variable === undefined ? { failure: registryNotFound(set) } : { variable };
}

// eslint-disable-next-line @typescript-eslint/naming-convention -- TFP test-run API wire names
type TestRunParams = TestVarsParams & { test_run_id?: string; configuration_version_id?: string };

function testConfigurationResource(
  configuration: DeepReadonly<typeof moduleTestConfigurations.$inferSelect>,
  moduleId: string,
  selfPath: string,
): Record<string, unknown> {
  return {
    id: configuration.id,
    type: "test-configurations",
    attributes: {
      "oidc-enabled": configuration.oidcEnabled,
      "oidc-provider": configuration.oidcProvider,
      "created-at": new Date(configuration.updatedAt).toISOString(),
      "updated-at": new Date(configuration.updatedAt).toISOString(),
    },
    relationships: {
      "registry-module": { data: { id: moduleId, type: "registry-modules" } },
    },
    links: { self: selfPath },
  };
}

function testConfigurationVersionResource(
  configuration: DeepReadonly<typeof moduleTestConfigurationVersions.$inferSelect>,
  moduleId: string,
  request: Readonly<{ url: string }>,
): Record<string, unknown> {
  const uploadPath = `/api/v2/module-test-configuration-versions/${configuration.id}/upload`;
  return {
    id: configuration.id,
    type: "configuration-versions",
    attributes: {
      status: configuration.status,
      source: "tfe-api",
      speculative: false,
      provisional: false,
      error: null,
      "error-message": null,
      "created-at": new Date(configuration.createdAt).toISOString(),
      "uploaded-at": configuration.uploadedAt === null ? null : new Date(configuration.uploadedAt).toISOString(),
      "upload-url": signedApiURL(request, uploadPath, "PUT"),
    },
    relationships: {
      "registry-module": { data: { id: moduleId, type: "registry-modules" } },
    },
    links: { self: `/api/v2/module-test-configuration-versions/${configuration.id}` },
  };
}

function testRunResource(
  run: DeepReadonly<typeof moduleTestRuns.$inferSelect>,
  moduleId: string,
  version: string,
): Record<string, unknown> {
  return {
    id: run.id,
    type: "test-runs",
    attributes: {
      status: run.status,
      "status-timestamps": {
        "created-at": new Date(run.createdAt).toISOString(),
        "updated-at": new Date(run.updatedAt).toISOString(),
      },
      "created-at": new Date(run.createdAt).toISOString(),
      "updated-at": new Date(run.updatedAt).toISOString(),
      "test-configurable-type": "RegistryModule",
      "test-configurable-id": moduleId,
      variables: run.variables,
      filters: run.filters,
      "test-directory": run.testDirectory,
      verbose: run.verbose,
      "test-status": run.testStatus,
      "tests-passed": run.testsPassed,
      "tests-failed": run.testsFailed,
      "tests-errored": run.testsErrored,
      "tests-skipped": run.testsSkipped,
      source: run.source,
      message: run.message,
      "log-read-url": null,
      "oidc-token-generated-at":
        run.oidcTokenGeneratedAt === null ? null : new Date(run.oidcTokenGeneratedAt).toISOString(),
      "oidc-token-expires-at": run.oidcTokenExpiresAt === null ? null : new Date(run.oidcTokenExpiresAt).toISOString(),
      "execution-stage": run.executionStage,
      "execution-started-at": run.executionStartedAt === null ? null : new Date(run.executionStartedAt).toISOString(),
      "execution-checkpointed": run.executionPid !== null && run.executionResultPath !== null,
      version,
      error: run.error,
    },
    relationships: {
      "configuration-version": {
        data:
          run.configurationVersionId === null
            ? null
            : { id: run.configurationVersionId, type: "configuration-versions" },
      },
      "created-by": {
        data: run.createdBy === null ? null : { id: run.createdBy, type: "users" },
      },
    },
    links: { self: `/api/v2/test-runs/${run.id}` },
  };
}

async function findTestRunModule(
  params: TestRunParams,
): Promise<DeepReadonly<typeof registryModules.$inferSelect> | undefined> {
  if (params.registry_name !== "private") return undefined;
  return findTestVarsModule(params);
}

async function testRunConfigurationArchive(
  moduleId: string,
  configurationVersionId: string | undefined,
  organizationId: string,
): Promise<Readonly<{ archivePath: string | null; moduleConfigurationVersionId: string | null }>> {
  if (configurationVersionId === undefined || configurationVersionId === "")
    return { archivePath: null, moduleConfigurationVersionId: null };
  const moduleConfiguration = await db.query.moduleTestConfigurationVersions.findFirst({
    where: and(
      eq(moduleTestConfigurationVersions.id, configurationVersionId),
      eq(moduleTestConfigurationVersions.moduleId, moduleId),
    ),
  });
  if (moduleConfiguration !== undefined) {
    return {
      archivePath:
        moduleConfiguration.status === "uploaded" &&
        moduleConfiguration.archivePath !== null &&
        (await Bun.file(moduleConfiguration.archivePath).exists())
          ? moduleConfiguration.archivePath
          : null,
      moduleConfigurationVersionId: moduleConfiguration.id,
    };
  }
  const workspaceConfiguration = await db.query.configurationVersions.findFirst({
    where: eq(configurationVersions.id, configurationVersionId),
  });
  if (
    workspaceConfiguration === undefined ||
    workspaceConfiguration.archivePath === null ||
    !(await Bun.file(workspaceConfiguration.archivePath).exists())
  ) {
    return { archivePath: null, moduleConfigurationVersionId: null };
  }
  const workspace = await db.query.workspaces.findFirst({
    where: eq(workspaces.id, workspaceConfiguration.workspaceId),
  });
  return workspace?.orgId === organizationId
    ? { archivePath: workspaceConfiguration.archivePath, moduleConfigurationVersionId: null }
    : { archivePath: null, moduleConfigurationVersionId: null };
}

function testVariableAttributes(body: unknown): Readonly<{ attrs: Record<string, unknown> } | { error: string }> {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data = payload["data"];
  if (data === null || typeof data !== "object") return { error: "data is required" };
  const attributes = (data as Record<string, unknown>)["attributes"];
  if (attributes === null || typeof attributes !== "object") return { error: "data.attributes is required" };
  return { attrs: attributes as Record<string, unknown> };
}

function validateTestVariableKeyCategory(
  attrs: Readonly<Record<string, unknown>>,
  requireKey: boolean,
): Readonly<{ key: unknown; category: unknown; cat: string } | { error: string }> {
  const key = attrs["key"];
  const category = attrs["category"];
  if (typeof category !== "undefined" && category !== null && typeof category !== "string")
    return { error: "category must be a string" };
  if (requireKey && (typeof key !== "string" || key.trim() === "")) return { error: "key is required" };
  if (typeof key !== "undefined" && key !== null && typeof key !== "string") return { error: "key must be a string" };
  const cat = typeof category === "string" ? category : "terraform";
  if (cat !== "terraform" && cat !== "env") return { error: "category must be terraform or env" };
  return { key, category, cat };
}

function assembleTestVariableResult(
  attrs: Readonly<Record<string, unknown>>,
  key: unknown,
  category: unknown,
  cat: string,
): TestVariableFields {
  const result: TestVariableFields = {};
  // Only set category when the caller provided it, so a PATCH that omits
  // category preserves the stored one (create defaults to "terraform").
  if (typeof category === "string") result.category = cat;
  if (typeof key === "string") result.key = key;
  if (typeof attrs["value"] === "string") result.value = attrs["value"];
  if (typeof attrs["sensitive"] === "boolean") result.sensitive = attrs["sensitive"];
  if (typeof attrs["hcl"] === "boolean") result.hcl = attrs["hcl"];
  if (typeof attrs["description"] === "string") result.description = attrs["description"];
  return result;
}

type TestConfigRow = DeepReadonly<typeof moduleTestConfigurations.$inferSelect>;

type OrgRowForWrite = NonNullable<Awaited<ReturnType<typeof cachedOrgByName>>>;

type NoCodeRow = typeof noCodeModules.$inferSelect;

function registrySearchPattern(query: URLSearchParams): string | undefined {
  const search = query.get("q")?.trim().toLowerCase();
  return search ? `%${search.replace(/[!%_]/g, "!$&")}%` : undefined;
}

function providerListWhere(org: OrgRowForWrite, query: URLSearchParams): SQL | undefined {
  const organization = query.get("filter[organization_name]");
  if (organization && organization !== org.name) return sql`false`;
  const registryName = query.get("filter[registry_name]");
  const pattern = registrySearchPattern(query);
  return and(
    eq(registryProviders.orgId, org.id),
    registryName ? eq(registryProviders.registryName, registryName) : undefined,
    pattern
      ? sql`lower(${registryProviders.namespace} || '/' || ${registryProviders.type}) like ${pattern} escape '!'`
      : undefined,
  );
}

function moduleListWhere(org: OrgRowForWrite, query: URLSearchParams): SQL | undefined {
  const organization = query.get("filter[organization_name]");
  const registryName = query.get("filter[registry_name]");
  if ((organization && organization !== org.name) || (registryName && registryName !== "private")) return sql`false`;
  const pattern = registrySearchPattern(query);
  const provider = query.get("filter[provider]");
  const publishingMechanism = query.get("filter[publishing_mechanism]");
  return and(
    eq(registryModules.orgId, org.id),
    provider ? eq(registryModules.provider, provider) : undefined,
    publishingMechanism ? eq(registryModules.publishingMechanism, publishingMechanism) : undefined,
    pattern
      ? sql`lower(${registryModules.namespace} || '/' || ${registryModules.name} || '/' || ${registryModules.provider}) like ${pattern} escape '!'`
      : undefined,
  );
}

function moduleListOrderBy(sort: string | null): SQL[] {
  if (sort === "name") return [asc(registryModules.name), asc(registryModules.provider), asc(registryModules.id)];
  if (sort === "provider") return [asc(registryModules.provider), asc(registryModules.name), asc(registryModules.id)];
  return [desc(registryModules.updatedAt), asc(registryModules.id)];
}

async function buildModuleListResponse(
  request: RequestWithUrl,
  page: Readonly<{ number: number; size: number }>,
  orgName: string,
  access: ModuleReadAccess,
  pageModules: readonly ModItem[],
  total: number,
  providerRows: readonly { provider: string }[],
): Promise<Record<string, unknown>> {
  const pageData = pagination(request, page.number, page.size, total);
  const ids = pageModules.map((mod): string => mod.id);
  const [pageVersions, noCode] = await Promise.all([
    ids.length === 0
      ? []
      : db.query.registryModuleVersions.findMany({
          where: inArray(registryModuleVersions.moduleId, ids),
          orderBy: [desc(registryModuleVersions.createdAt)],
        }),
    access.canReadNoCode ? noCodeReferences(ids) : undefined,
  ]);
  const versionsByModule = Map.groupBy(pageVersions, (version): string => version.moduleId);
  return {
    data: await Promise.all(
      pageModules.map(
        async (mod): Promise<Record<string, unknown>> =>
          await registryModuleResource(mod, orgName, access.canManage, {
            versions: versionsByModule.get(mod.id) ?? [],
            noCode: noCode?.get(mod.id) ?? null,
          }),
      ),
    ),
    ...pageData,
    meta: {
      ...pageData.meta,
      providers: providerRows.map(({ provider: name }): string => name).sort(),
    },
  };
}

function parseRegistryModuleFields(
  body: unknown,
  orgName: string,
): Readonly<{ name: string; provider: string } | { error: string }> {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data = payload["data"] as Record<string, unknown> | undefined;
  const attributes =
    typeof data?.["attributes"] === "object" && data["attributes"] !== null
      ? (data["attributes"] as Record<string, unknown>)
      : {};
  const name = typeof attributes["name"] === "string" ? attributes["name"].trim() : "";
  const provider = typeof attributes["provider"] === "string" ? attributes["provider"].trim() : "";
  const namespace = attributes["namespace"];
  const registryName = attributes["registry-name"];
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/.test(name) || !/^[a-z0-9]{1,64}$/.test(provider)) {
    return { error: "Name and provider must follow private module naming rules" };
  }
  if (
    (namespace !== undefined && namespace !== orgName) ||
    (registryName !== undefined && registryName !== "private")
  ) {
    return { error: "Private modules use the organization namespace and private registry" };
  }
  return { name, provider };
}

function parseRegistryProviderFields(
  body: unknown,
  orgName: string,
): Readonly<{ type: string; namespace: string; registryName: string } | { error: string }> {
  const attributes = jsonApiAttributes(body);
  const type = attributes["name"];
  const registryName = attributes["registry-name"] === undefined ? "private" : attributes["registry-name"];
  if (typeof type !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(type))
    return { error: "A valid provider name is required" };
  if (registryName !== "private" && registryName !== "public") return { error: "Invalid registry-name" };
  const namespace = attributes["namespace"];
  if (registryName === "private") {
    if (namespace !== undefined && namespace !== orgName)
      return { error: "Private providers use the organization namespace" };
    return { type, namespace: orgName, registryName };
  }
  if (typeof namespace !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(namespace))
    return { error: "Public providers require a valid namespace" };
  return { type, namespace, registryName };
}

async function resolveOrgForNoCodeWrite(
  orgName: string,
  user: ParamCtx["user"],
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
  set: SetObj,
): Promise<Readonly<{ org: OrgRowForWrite } | { failure: unknown }>> {
  const org = await cachedOrgByName(orgName);
  const hasSupportedPrincipal = (user !== null && user !== undefined) || (teamId !== null && teamId !== undefined);
  if (
    org === undefined ||
    !hasSupportedPrincipal ||
    !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
  ) {
    (set as { status: number }).status = 404;
    return { failure: { errors: [{ status: "404", title: "Not Found" }] } };
  }
  return { org };
}

async function resolveNoCodeCreationTarget(
  org: OrgRowForWrite,
  input: NoCodeInput,
  set: SetObj,
): Promise<Readonly<{ mod: ModItem; version: ModVerItem } | { failure: unknown }>> {
  if (input.moduleId === undefined) {
    (set as { status: number }).status = 422;
    return {
      failure: {
        errors: [{ status: "422", title: "Unprocessable Entity", detail: "registry-module relationship is required" }],
      },
    };
  }
  const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, input.moduleId) });
  if (mod?.orgId !== org.id) {
    (set as { status: number }).status = 404;
    return { failure: { errors: [{ status: "404", title: "Not Found" }] } };
  }
  const version =
    input.versionPin === undefined
      ? (await availableModuleVersions(mod.id))[0]
      : await db.query.registryModuleVersions.findFirst({
          where: and(eq(registryModuleVersions.moduleId, mod.id), eq(registryModuleVersions.version, input.versionPin)),
        });
  if (version?.status !== "ok") {
    (set as { status: number }).status = 422;
    return {
      failure: {
        errors: [
          {
            status: "422",
            title: "Unprocessable Entity",
            detail: "version-pin must identify a published version of the registry module",
          },
        ],
      },
    };
  }
  return { mod, version };
}

async function upsertNoCodeRow(
  existing: NoCodeRow | undefined,
  mod: ModItem,
  version: ModVerItem,
  enabled: boolean | undefined,
): Promise<NoCodeRow> {
  const now = Date.now();
  if (existing === undefined) {
    const row: NoCodeRow = {
      id: newResourceId("nocode"),
      moduleId: mod.id,
      versionId: version.id,
      enabled: enabled ?? false,
      createdAt: now,
      updatedAt: now,
    };
    await db.insert(noCodeModules).values(row);
    return row;
  }
  await db
    .update(noCodeModules)
    .set({ versionId: version.id, enabled: enabled ?? false, updatedAt: now })
    .where(eq(noCodeModules.id, existing.id));
  return { ...existing, versionId: version.id, enabled: enabled ?? false, updatedAt: now };
}

type ProviderPlatformChain = Readonly<{
  org: OrgRowForWrite;
  provider: ProvItem;
  version: ProvVerItem;
  platform: PlatItem;
}>;

async function resolveProviderPlatformChain(
  params: ParamCtx["params"],
  set: SetObj,
): Promise<Readonly<{ chain: ProviderPlatformChain } | { failure: unknown }>> {
  if (params["registry_name"] !== "private") return { failure: registryNotFound(set) };
  const org = await cachedOrgByName(params["org_name"] ?? "");
  const provider =
    org === undefined
      ? undefined
      : await db.query.registryProviders.findFirst({
          where: and(
            eq(registryProviders.orgId, org.id),
            eq(registryProviders.namespace, params["namespace"] ?? ""),
            eq(registryProviders.type, params["name"] ?? ""),
            eq(registryProviders.registryName, "private"),
          ),
        });
  const version =
    provider === undefined
      ? undefined
      : await db.query.registryProviderVersions.findFirst({
          where: and(
            eq(registryProviderVersions.providerId, provider.id),
            eq(registryProviderVersions.version, params["version"] ?? ""),
          ),
        });
  const platform =
    version === undefined
      ? undefined
      : await db.query.registryProviderPlatforms.findFirst({
          where: and(
            eq(registryProviderPlatforms.versionId, version.id),
            eq(registryProviderPlatforms.os, params["os"] ?? ""),
            eq(registryProviderPlatforms.arch, params["arch"] ?? ""),
          ),
        });
  if (org === undefined || provider === undefined || version === undefined || platform === undefined) {
    return { failure: registryNotFound(set) };
  }
  return { chain: { org, provider, version, platform } };
}

async function resolveModuleVersionForManage(
  versionId: string,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
  set: SetObj,
): Promise<Readonly<{ ver: ModVerItem; mod: ModItem } | { failure: unknown }>> {
  const ver = await db.query.registryModuleVersions.findFirst({ where: eq(registryModuleVersions.id, versionId) });
  if (ver === undefined) {
    (set as { status: number }).status = 404;
    return { failure: { errors: [{ status: "404", title: "Not Found" }] } };
  }
  const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, ver.moduleId) });
  if (
    mod === undefined ||
    !(await checkOrganizationPermission(mod.orgId, userId, tokenOrgId, teamId ?? null, "manage-modules"))
  ) {
    (set as { status: number }).status = 404;
    return { failure: { errors: [{ status: "404", title: "Not Found" }] } };
  }
  return { ver, mod };
}

async function ingestModuleVersionUpload(
  versionId: string,
  moduleId: string,
  bytes: Uint8Array,
  set: SetObj,
): Promise<unknown> {
  const claimed = await db
    .update(registryModuleVersions)
    .set({ status: "ingesting", updatedAt: Date.now() })
    .where(
      and(
        eq(registryModuleVersions.id, versionId),
        isNull(registryModuleVersions.archivePath),
        ne(registryModuleVersions.status, "ingesting"),
      ),
    )
    .returning({ id: registryModuleVersions.id });
  if (claimed.length !== 1) {
    (set as { status: number }).status = 409;
    return { errors: [{ status: "409", title: "Conflict", detail: "Module version content was already uploaded" }] };
  }
  const rawPath = join(CV_STORAGE_DIR, `registry-module-${versionId}.${crypto.randomUUID()}.upload`);
  const archivePath = join(REGISTRY_MODULE_STORAGE_DIR, `${versionId}.tar.gz`);
  try {
    await mkdir(CV_STORAGE_DIR, { recursive: true, mode: 0o700 });
    await writeFile(rawPath, bytes, { mode: 0o600 });
    const metadata = await ingestModuleArchive(rawPath, archivePath, "", inspectRegistryModule);
    const publishedAt = Date.now();
    await db.transaction(async (tx): Promise<void> => {
      await tx
        .update(registryModuleVersions)
        .set({
          archivePath,
          status: "ok",
          metadata,
          ingestError: null,
          publishedAt,
          updatedAt: publishedAt,
        })
        .where(eq(registryModuleVersions.id, versionId));
      await tx
        .update(registryModules)
        .set({
          status: "setup_complete",
          description: metadata.description,
          updatedAt: publishedAt,
        })
        .where(eq(registryModules.id, moduleId));
    });
    const updated = await db.query.registryModuleVersions.findFirst({
      where: eq(registryModuleVersions.id, versionId),
    });
    (set as { status: number }).status = 200;
    if (updated === undefined) throw new Error("Uploaded registry module version could not be loaded");
    return { data: registryModuleVersionResource(updated) };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Module archive ingestion failed";
    await db
      .update(registryModuleVersions)
      .set({ status: "errored", ingestError: message.slice(0, 2_000), updatedAt: Date.now() })
      .where(eq(registryModuleVersions.id, versionId));
    (set as { status: number }).status = 422;
    return { errors: [{ status: "422", title: "Unprocessable Entity", detail: message }] };
  } finally {
    await rm(rawPath, { force: true });
  }
}

async function resolveProviderVersionByIdForWrite(
  versionId: string,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
  set: SetObj,
): Promise<Readonly<{ version: ProvVerItem } | { failure: unknown }>> {
  const ver = await db.query.registryProviderVersions.findFirst({ where: eq(registryProviderVersions.id, versionId) });
  if (ver === undefined) {
    (set as { status: number }).status = 404;
    return { failure: { errors: [{ status: "404", title: "Not Found" }] } };
  }
  const prov = await db.query.registryProviders.findFirst({ where: eq(registryProviders.id, ver.providerId) });
  if (
    prov === undefined ||
    !(await checkOrganizationPermission(prov.orgId, userId, tokenOrgId, teamId ?? null, "manage-providers"))
  ) {
    (set as { status: number }).status = 404;
    return { failure: { errors: [{ status: "404", title: "Not Found" }] } };
  }
  return { version: ver };
}

async function resolveProviderByIdForWrite(
  providerId: string,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
  set: SetObj,
): Promise<Readonly<{ provider: ProvItem } | { failure: unknown }>> {
  const prov = await db.query.registryProviders.findFirst({ where: eq(registryProviders.id, providerId) });
  if (
    prov === undefined ||
    !(await checkOrganizationPermission(prov.orgId, userId, tokenOrgId, teamId ?? null, "manage-providers"))
  ) {
    (set as { status: number }).status = 404;
    return { failure: { errors: [{ status: "404", title: "Not Found" }] } };
  }
  return { provider: prov };
}

async function resolveNoCodeDetailsForWrite(
  id: string,
  user: ParamCtx["user"],
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
  set: SetObj,
): Promise<Readonly<{ details: NoCodeDetails } | { failure: unknown }>> {
  const details = await noCodeDetails(id);
  const hasSupportedPrincipal = (user !== null && user !== undefined) || (teamId !== null && teamId !== undefined);
  if (
    details === undefined ||
    !hasSupportedPrincipal ||
    !(await checkOrganizationPermission(details.org.id, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
  ) {
    (set as { status: number }).status = 404;
    return { failure: { errors: [{ status: "404", title: "Not Found" }] } };
  }
  return { details };
}

async function resolveNoCodeTarget(
  details: NoCodeDetails,
  input: NoCodeInput,
  set: SetObj,
): Promise<Readonly<{ targetModule: ModItem; targetVersion: ModVerItem } | { failure: unknown }>> {
  const targetModule =
    input.moduleId === undefined
      ? details.mod
      : await db.query.registryModules.findFirst({ where: eq(registryModules.id, input.moduleId) });
  if (targetModule?.orgId !== details.org.id) {
    (set as { status: number }).status = 404;
    return { failure: { errors: [{ status: "404", title: "Not Found" }] } };
  }
  const targetVersion =
    input.versionPin === undefined
      ? (await availableModuleVersions(targetModule.id))[0]
      : await db.query.registryModuleVersions.findFirst({
          where: and(
            eq(registryModuleVersions.moduleId, targetModule.id),
            eq(registryModuleVersions.version, input.versionPin),
          ),
        });
  if (targetVersion?.status !== "ok") {
    (set as { status: number }).status = 422;
    return {
      failure: {
        errors: [
          {
            status: "422",
            title: "Unprocessable Entity",
            detail: "version-pin must identify a published version of the registry module",
          },
        ],
      },
    };
  }
  return { targetModule, targetVersion };
}

type TestRunArchiveSelection = Readonly<{
  archivePath: string;
  version: ModVerItem;
  moduleConfigurationVersionId: string | null;
}>;

async function resolveTestRunModuleForWrite(
  params: ParamCtx["params"],
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
  set: SetObj,
): Promise<Readonly<{ mod: ModItem } | { failure: unknown }>> {
  const mod = await findTestRunModule(params);
  if (
    mod === undefined ||
    !(await checkOrganizationPermission(mod.orgId, userId, tokenOrgId, teamId ?? null, "manage-modules"))
  )
    return { failure: registryNotFound(set) };
  return { mod };
}

function parseTestRunConfigurationVersion(body: unknown): { configurationVersionId: string | undefined } {
  const rawPayload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data =
    rawPayload["data"] !== null && typeof rawPayload["data"] === "object"
      ? (rawPayload["data"] as Record<string, unknown>)
      : {};
  const relationships =
    data["relationships"] !== null && typeof data["relationships"] === "object"
      ? (data["relationships"] as Record<string, unknown>)
      : {};
  const configurationRelationship = relationships["configuration-version"];
  const configurationData =
    configurationRelationship !== null && typeof configurationRelationship === "object"
      ? (configurationRelationship as Record<string, unknown>)["data"]
      : undefined;
  const configurationVersionId =
    configurationData !== null &&
    typeof configurationData === "object" &&
    typeof (configurationData as Record<string, unknown>)["id"] === "string"
      ? ((configurationData as Record<string, unknown>)["id"] as string)
      : undefined;
  return { configurationVersionId };
}

async function selectTestRunArchive(
  moduleId: string,
  configurationVersionId: string | undefined,
  orgId: string,
): Promise<TestRunArchiveSelection | Readonly<{ error: string }>> {
  const selected = await testRunConfigurationArchive(moduleId, configurationVersionId, orgId);
  if (configurationVersionId !== undefined && selected.archivePath === null) {
    return { error: "The configuration version is not uploaded or is not available to this module" };
  }
  const versions = await availableModuleVersions(moduleId);
  const version = versions[0];
  if (version === undefined) {
    return { error: "The module has no published version available for testing" };
  }
  const archivePath = selected.archivePath ?? version.archivePath;
  if (archivePath === null || !(await Bun.file(archivePath).exists())) {
    return { error: "The module archive is not available for testing" };
  }
  return { archivePath, version, moduleConfigurationVersionId: selected.moduleConfigurationVersionId };
}

async function resolveModuleVersionForWrite(
  params: Readonly<Record<string, string>>,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
  set: SetObj,
): Promise<Readonly<{ version: ModVerItem } | { failure: unknown }>> {
  if (params["registry_name"] !== "private") return { failure: registryNotFound(set) };
  const org = await cachedOrgByName(params["org_name"] ?? "");
  const mod =
    org === undefined
      ? undefined
      : await db.query.registryModules.findFirst({
          where: and(
            eq(registryModules.orgId, org.id),
            eq(registryModules.namespace, params["namespace"] ?? ""),
            eq(registryModules.name, params["module_name"] ?? ""),
            eq(registryModules.provider, params["provider"] ?? ""),
          ),
        });
  if (
    org === undefined ||
    mod === undefined ||
    !(await checkOrganizationPermission(org.id, userId, tokenOrgId, teamId ?? null, "manage-modules"))
  )
    return { failure: registryNotFound(set) };
  const version = await db.query.registryModuleVersions.findFirst({
    where: and(
      eq(registryModuleVersions.moduleId, mod.id),
      eq(registryModuleVersions.version, params["version"] ?? ""),
    ),
  });
  if (version === undefined) return { failure: registryNotFound(set) };
  return { version };
}

function parseDeprecationFlag(body: unknown): Readonly<{ deprecated: boolean } | { error: string }> {
  const attrs = jsonApiAttributes(body);
  const deprecation =
    attrs["deprecation"] !== null && typeof attrs["deprecation"] === "object"
      ? (attrs["deprecation"] as Record<string, unknown>)
      : {};
  const status = deprecation["deprecated-status"];
  const deprecated =
    typeof attrs["deprecated"] === "boolean"
      ? attrs["deprecated"]
      : status === "Deprecated"
        ? true
        : status === "Undeprecated"
          ? false
          : undefined;
  if (deprecated === undefined) {
    return { error: "deprecation.deprecated-status must be Deprecated or Undeprecated" };
  }
  return { deprecated };
}

async function resolveRegistryModuleForWrite(
  params: Readonly<Record<string, string>>,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
  set: SetObj,
): Promise<Readonly<{ org: OrgRowForWrite; mod: ModItem } | { failure: unknown }>> {
  const org = await cachedOrgByName(params["org_name"] ?? "");
  if (
    org === undefined ||
    !(await checkOrganizationPermission(org.id, userId, tokenOrgId, teamId ?? null, "manage-modules"))
  )
    return { failure: registryNotFound(set) };
  const mod = await db.query.registryModules.findFirst({
    where: and(
      eq(registryModules.orgId, org.id),
      eq(registryModules.namespace, params["namespace"] ?? ""),
      eq(registryModules.name, params["module_name"] ?? ""),
      eq(registryModules.provider, params["provider"] ?? ""),
    ),
  });
  if (mod === undefined) return { failure: registryNotFound(set) };
  return { org, mod };
}

type ModuleSettings = Partial<
  Pick<
    typeof registryModules.$inferInsert,
    "sourceDirectory" | "tagPrefix" | "ingressSubmodules" | "branch" | "publishingWorkflow"
  >
>;

function moduleWorkflow(vcsRepo: Readonly<Record<string, unknown>>): ModuleSettings | Readonly<{ error: string }> {
  const rawBranch = vcsRepo["branch"];
  const tags = vcsRepo["tags"];
  if (rawBranch !== undefined && typeof rawBranch !== "string") return { error: "branch must be a string" };
  if (tags !== undefined && typeof tags !== "boolean") return { error: "tags must be a boolean" };
  if (rawBranch === undefined && tags !== true) return {};
  const branch = rawBranch?.trim() ?? "";
  if (tags === true && branch !== "") return { error: "Branch and tag publishing cannot both be enabled" };
  return branch === "" ? { branch: null, publishingWorkflow: "tag" } : { branch, publishingWorkflow: "branch" };
}

function modulePublishingSettings(
  attributes: Readonly<Record<string, unknown>>,
  vcsRepo: Readonly<Record<string, unknown>>,
): ModuleSettings | Readonly<{ error: string }> {
  // Terrence's settings form sends top-level fields. go-tfe v2 nests them.
  const get = (key: string): unknown => (Object.hasOwn(attributes, key) ? attributes[key] : vcsRepo[key]);
  const sourceDirectory = get("source-directory");
  const tagPrefix = get("tag-prefix");
  const ingressSubmodules = vcsRepo["ingress-submodules"];
  if (
    sourceDirectory !== undefined &&
    (typeof sourceDirectory !== "string" || !isValidSourceDirectory(sourceDirectory))
  )
    return { error: "source-directory must be a safe relative path" };
  if (tagPrefix !== undefined && (typeof tagPrefix !== "string" || tagPrefix.length > 128))
    return { error: "tag-prefix must be at most 128 characters" };
  if (ingressSubmodules !== undefined && typeof ingressSubmodules !== "boolean")
    return { error: "ingress-submodules must be a boolean" };
  const settings = moduleWorkflow(vcsRepo);
  if ("error" in settings) return settings;
  if (sourceDirectory !== undefined) settings.sourceDirectory = sourceDirectory;
  if (tagPrefix !== undefined) settings.tagPrefix = tagPrefix;
  if (ingressSubmodules !== undefined) settings.ingressSubmodules = ingressSubmodules;
  return settings;
}

function modulePatchConnection(mod: ModItem, vcsRepo: Readonly<Record<string, unknown>>): VcsModuleConnection {
  if (vcsRepo["oauth-token-id"] !== undefined || vcsRepo["github-app-installation-id"] !== undefined)
    return parseVcsConnection(vcsRepo);
  const field = mod.vcsConnectionType === "github-app" ? "github-app-installation-id" : "oauth-token-id";
  return parseVcsConnection({ [field]: mod.vcsConnectionId });
}

async function moduleRepositoryPatch(
  mod: ModItem,
  vcsRepo: Readonly<Record<string, unknown>>,
  ingressSubmodules: boolean | undefined,
): Promise<Partial<ModuleRepository> | Readonly<{ error: string }>> {
  if (mod.publishingMechanism !== "vcs") return { error: "Manual modules do not have a VCS repository" };
  const identifier = vcsRepo["identifier"] === undefined ? mod.repositoryIdentifier : vcsRepo["identifier"];
  const connection = modulePatchConnection(mod, vcsRepo);
  if (typeof identifier !== "string" || !validVcsModuleIdentifier(identifier) || connection.connectionCount !== 1)
    return { error: "A repository identifier and exactly one VCS connection are required" };
  const ref = vcsConnectionRef(connection);
  if (mod.repositoryIdentifier !== identifier || mod.vcsConnectionId !== ref.id || mod.vcsConnectionType !== ref.type) {
    // Validate changes against the owning organization before updating any fields.
    return resolveModuleRepository(
      mod.orgId,
      identifier,
      connection,
      vcsRepo,
      ingressSubmodules ?? mod.ingressSubmodules,
    );
  }
  if (ingressSubmodules === true) {
    const status = await resolveVcsConnection(mod.orgId, connection);
    if (!status.available || !status.azureDevOps) return { error: "Submodule ingress requires Azure DevOps Services" };
  }
  return {};
}

async function modulePatchFields(
  mod: ModItem,
  envelope: VcsModuleEnvelope,
): Promise<(ModuleSettings & Partial<ModuleRepository>) | Readonly<{ error: string }>> {
  const { attributes, vcsRepo } = envelope;
  const settings = modulePublishingSettings(attributes, vcsRepo);
  if ("error" in settings) return settings;
  const raw = attributes["vcs-repo"];
  if (raw === undefined) return settings;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { error: "vcs-repo must be an object" };
  const repository = await moduleRepositoryPatch(mod, vcsRepo, settings.ingressSubmodules);
  if ("error" in repository) return repository;
  return { ...settings, ...repository };
}

type ProviderPlatformFields = Readonly<{
  os: string;
  arch: string;
  filename: string;
  downloadUrl: string;
  shasum: string;
}>;

type ProviderVersionFields = Readonly<{
  version: string;
  keyId: string | null;
  protocols: string[];
  shasumsUrl: string | null;
  shasumsSignatureUrl: string | null;
}>;

async function resolveProviderForWrite(
  params: Readonly<Record<string, string>>,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
  set: SetObj,
): Promise<Readonly<{ provider: ProvItem } | { failure: unknown }>> {
  if (params["registry_name"] !== "private") return { failure: registryNotFound(set) };
  const org = await cachedOrgByName(params["org_name"] ?? "");
  const provider =
    org === undefined
      ? undefined
      : await db.query.registryProviders.findFirst({
          where: and(
            eq(registryProviders.orgId, org.id),
            eq(registryProviders.namespace, params["namespace"] ?? ""),
            eq(registryProviders.type, params["name"] ?? ""),
            eq(registryProviders.registryName, "private"),
          ),
        });
  if (
    org === undefined ||
    provider === undefined ||
    !(await checkOrganizationPermission(org.id, userId, tokenOrgId, teamId ?? null, "manage-providers"))
  )
    return { failure: registryNotFound(set) };
  return { provider };
}

async function parseProviderVersionFields(
  body: unknown,
  orgId: string,
  namespace: string,
): Promise<ProviderVersionFields | Readonly<{ error: string }>> {
  const attrs = jsonApiAttributes(body);
  const version = typeof attrs["version"] === "string" ? attrs["version"] : "";
  if (version === "") return { error: "Version is required" };
  const rawKeyId = attrs["key-id"];
  if (rawKeyId !== undefined && (typeof rawKeyId !== "string" || rawKeyId === ""))
    return { error: "key-id must identify a GPG key" };
  const keyId = typeof rawKeyId === "string" ? rawKeyId.toUpperCase() : null;
  if (keyId !== null && (await registrySigningKey(orgId, namespace, keyId)) === undefined)
    return { error: "key-id must identify a GPG key in the provider namespace" };
  const protocols = Array.isArray(attrs["protocols"]) ? (attrs["protocols"] as string[]) : ["5.0"];
  return {
    version,
    keyId,
    protocols,
    shasumsUrl: typeof attrs["shasums-url"] === "string" ? attrs["shasums-url"] : null,
    shasumsSignatureUrl: typeof attrs["shasums-signature-url"] === "string" ? attrs["shasums-signature-url"] : null,
  };
}

function jsonApiAttributes(body: unknown): Record<string, unknown> {
  const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data =
    payload["data"] !== null && typeof payload["data"] === "object" ? (payload["data"] as Record<string, unknown>) : {};
  return data["attributes"] !== null && typeof data["attributes"] === "object"
    ? (data["attributes"] as Record<string, unknown>)
    : {};
}

function parsePlatformFields(body: unknown): ProviderPlatformFields | Readonly<{ error: string }> {
  const attrs = jsonApiAttributes(body);
  const os = typeof attrs["os"] === "string" ? attrs["os"] : "";
  const arch = typeof attrs["arch"] === "string" ? attrs["arch"] : "";
  const filename = typeof attrs["filename"] === "string" ? attrs["filename"] : "";
  const downloadUrl = typeof attrs["download-url"] === "string" ? attrs["download-url"] : "";
  const shasum = typeof attrs["shasum"] === "string" ? attrs["shasum"] : "";
  if (os === "" || arch === "" || filename === "" || downloadUrl === "" || shasum === "") {
    return { error: "os, arch, filename, download-url, and shasum are required" };
  }
  return { os, arch, filename, downloadUrl, shasum };
}

async function resolveProviderVersionForWrite(
  params: Readonly<Record<string, string>>,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
  set: SetObj,
): Promise<Readonly<{ version: ProvVerItem } | { failure: unknown }>> {
  if (params["registry_name"] !== "private") return { failure: registryNotFound(set) };
  const org = await cachedOrgByName(params["org_name"] ?? "");
  const provider =
    org === undefined
      ? undefined
      : await db.query.registryProviders.findFirst({
          where: and(
            eq(registryProviders.orgId, org.id),
            eq(registryProviders.namespace, params["namespace"] ?? ""),
            eq(registryProviders.type, params["name"] ?? ""),
            eq(registryProviders.registryName, "private"),
          ),
        });
  const version =
    provider === undefined
      ? undefined
      : await db.query.registryProviderVersions.findFirst({
          where: and(
            eq(registryProviderVersions.providerId, provider.id),
            eq(registryProviderVersions.version, params["version"] ?? ""),
          ),
        });
  if (
    org === undefined ||
    provider === undefined ||
    version === undefined ||
    !(await checkOrganizationPermission(org.id, userId, tokenOrgId, teamId ?? null, "manage-providers"))
  )
    return { failure: registryNotFound(set) };
  return { version };
}

async function resolveTestConfigModule(
  params: Readonly<Record<string, string>>,
  userId: string | undefined,
  tokenOrgId: string | null | undefined,
  teamId: string | null | undefined,
  set: SetObj,
): Promise<Readonly<{ mod: ModItem } | { failure: unknown }>> {
  if (params["module_id"] !== "private") return { failure: registryNotFound(set) };
  const { namespace, name, provider } = params;
  const org = await cachedOrgByName(namespace ?? "");
  const mod = await db.query.registryModules.findFirst({
    where: and(
      eq(registryModules.orgId, org?.id ?? ""),
      eq(registryModules.namespace, namespace ?? ""),
      eq(registryModules.name, name ?? ""),
      eq(registryModules.provider, provider ?? ""),
    ),
  });
  if (
    mod === undefined ||
    !(await checkOrganizationPermission(mod.orgId, userId, tokenOrgId, teamId ?? null, "manage-modules"))
  ) {
    (set as { status: number }).status = 404;
    return { failure: { errors: [{ status: "404", title: "Not Found" }] } };
  }
  return { mod };
}

function resolveTestConfigBasics(
  attrs: Readonly<Record<string, unknown>>,
  existing: TestConfigRow | undefined,
  legacyProviderUrl: string | null,
): Readonly<
  { id: string; oidcEnabled: boolean; oidcProvider: string | null; rawConfiguration: unknown } | { error: string }
> {
  const rawEnabled = attrs["oidc-enabled"];
  const rawProvider = attrs["oidc-provider"];
  if (rawEnabled !== undefined && typeof rawEnabled !== "boolean") {
    return { error: "oidc-enabled must be a boolean" };
  }
  const id = existing?.id ?? crypto.randomUUID();
  const oidcEnabled =
    typeof rawEnabled === "boolean" ? rawEnabled : (existing?.oidcEnabled ?? legacyProviderUrl !== null);
  const oidcProvider = typeof rawProvider === "string" ? rawProvider : (existing?.oidcProvider ?? null);
  return { id, oidcEnabled, oidcProvider, rawConfiguration: attrs["oidc-configuration"] };
}

function testConfigOidcError(
  oidcEnabled: boolean,
  oidcProvider: string | null,
  oidcConfiguration: Readonly<Record<string, unknown>> | null,
): string | null {
  if (oidcEnabled && oidcConfiguration === null) {
    return "oidc-configuration is required when OIDC is enabled";
  }
  if (oidcEnabled && oidcConfiguration !== null) {
    const requiredFields: Record<string, readonly string[]> = {
      aws: ["role-arn"],
      gcp: ["service-account-email", "workload-provider-name"],
      azure: ["tenant-id", "client-id", "subscription-id"],
      vault: ["url", "role-name"],
    };
    const missing = (requiredFields[oidcProvider ?? ""] ?? []).filter(
      (field): boolean => typeof oidcConfiguration[field] !== "string" || oidcConfiguration[field] === "",
    );
    if (missing.length > 0) {
      return `oidc-configuration requires ${missing.join(", ")}`;
    }
  }
  return null;
}

function resolveTestConfigConfiguration(
  oidcEnabled: boolean,
  oidcProvider: string | null,
  rawConfiguration: unknown,
  existingConfiguration: Readonly<Record<string, unknown>> | null | undefined,
): Readonly<{ configuration: Record<string, unknown> | null } | { error: string }> {
  if (oidcEnabled && (oidcProvider === null || !["aws", "gcp", "azure", "vault"].includes(oidcProvider))) {
    return { error: "oidc-provider must be aws, gcp, azure, or vault when OIDC is enabled" };
  }
  if (
    rawConfiguration !== undefined &&
    (rawConfiguration === null || typeof rawConfiguration !== "object" || Array.isArray(rawConfiguration))
  ) {
    return { error: "oidc-configuration must be an object" };
  }
  const oidcConfiguration =
    rawConfiguration === undefined ? (existingConfiguration ?? null) : (rawConfiguration as Record<string, unknown>);
  const oidcError = testConfigOidcError(oidcEnabled, oidcProvider, oidcConfiguration);
  if (oidcError !== null) return { error: oidcError };
  return { configuration: oidcConfiguration };
}

function testVariableInput(
  body: unknown,
  requireKey: boolean,
): Readonly<TestVariableFields> | Readonly<{ error: string }> {
  const envelope = testVariableAttributes(body);
  if ("error" in envelope) return envelope;
  if (envelope.attrs["sensitive"] !== undefined && typeof envelope.attrs["sensitive"] !== "boolean")
    return { error: "sensitive must be a boolean" };
  const checked = validateTestVariableKeyCategory(envelope.attrs, requireKey);
  if ("error" in checked) return checked;
  return assembleTestVariableResult(envelope.attrs, checked.key, checked.category, checked.cat);
}

type NoCodeDetails = Readonly<{
  noCode: typeof noCodeModules.$inferSelect;
  mod: typeof registryModules.$inferSelect;
  version: typeof registryModuleVersions.$inferSelect;
  org: typeof organizations.$inferSelect;
}>;

async function noCodeDetails(id: string): Promise<NoCodeDetails | undefined> {
  const noCode = await db.query.noCodeModules.findFirst({ where: eq(noCodeModules.id, id) });
  if (noCode === undefined) return undefined;
  const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, noCode.moduleId) });
  if (mod === undefined) return undefined;
  const [version, org] = await Promise.all([
    db.query.registryModuleVersions.findFirst({ where: eq(registryModuleVersions.id, noCode.versionId) }),
    db.query.organizations.findFirst({ where: eq(organizations.id, mod.orgId) }),
  ]);
  return version === undefined || org === undefined ? undefined : { noCode, mod, version, org };
}

export const registryRoutes = new Elysia({ name: "registry" })
  .use(authPlugin)
  // --- Module Registry Protocol ---
  .get(
    "/api/registry/v1/modules/:namespace/:name/:provider/versions",
    async ({ params, user, orgId: tokenOrgId, run, set }: ParamCtx): Promise<unknown> => {
      const namespace = params["namespace"] ?? "";
      const name = params["name"] ?? "";
      const provider = params["provider"] ?? "";
      const mod = await findRegistryModule(namespace, name, provider, user?.id, tokenOrgId, run);
      if (mod === undefined) return registryNotFound(set);
      const verList = await availableModuleVersions(mod.id);
      return {
        modules: [{ versions: verList.map((v: ModVerItem): Record<string, string> => ({ version: v.version })) }],
      };
    },
  )
  .get(
    "/api/registry/v1/modules/:namespace/:name/:provider/:version",
    async ({ params, user, orgId: tokenOrgId, run, set }: ParamCtx): Promise<unknown> => {
      const namespace = params["namespace"] ?? "";
      const name = params["name"] ?? "";
      const provider = params["provider"] ?? "";
      const version = params["version"] ?? "";
      const mod = await findRegistryModule(namespace, name, provider, user?.id, tokenOrgId, run);
      if (mod === undefined) return registryNotFound(set);
      const ver = await db.query.registryModuleVersions.findFirst({
        where: and(eq(registryModuleVersions.moduleId, mod.id), eq(registryModuleVersions.version, version)),
      });
      if (
        ver === undefined ||
        ver.status !== "ok" ||
        ver.isRevoked === true ||
        ver.archivePath === null ||
        !(await Bun.file(ver.archivePath).exists())
      )
        return registryNotFound(set);
      return {
        id: `${namespace}/${name}/${provider}/${version}`,
        owner: namespace,
        namespace,
        name,
        provider,
        version: ver.version,
        status: ver.status,
        download_url: `/api/registry/v1/modules/${namespace}/${name}/${provider}/${version}/download`,
      };
    },
  )
  .get(
    "/api/registry/v1/modules/:namespace/:name/:provider/:version/download",
    async ({ params, user, orgId: tokenOrgId, run, request, set }: ParamCtx): Promise<unknown> => {
      const namespace = params["namespace"] ?? "";
      const name = params["name"] ?? "";
      const provider = params["provider"] ?? "";
      const version = params["version"] ?? "";
      const mod = await findRegistryModule(namespace, name, provider, user?.id, tokenOrgId, run);
      if (mod === undefined) return registryNotFound(set);
      const ver = await db.query.registryModuleVersions.findFirst({
        where: and(eq(registryModuleVersions.moduleId, mod.id), eq(registryModuleVersions.version, version)),
      });
      if (
        ver === undefined ||
        ver.status !== "ok" ||
        ver.isRevoked === true ||
        ver.archivePath === null ||
        !(await Bun.file(ver.archivePath).exists())
      )
        return registryNotFound(set);
      // Terraform fetches the archive WITHOUT an Authorization header, so the
      // archive URL is signed (the reference format model).
      // The URL ends in .tar.gz so go-getter detects the archive format from
      // the extension (a bare /archive path falls back to XML sniffing).
      const archivePath = `/api/registry/v1/modules/${namespace}/${name}/${provider}/${version}/archive.tar.gz`;
      (set.headers as Record<string, string | number>)["X-Terraform-Get"] = signedApiURL(request, archivePath, "GET");
      (set as { status: number }).status = 204;
      return undefined;
    },
  )
  .get(
    "/api/registry/v1/modules/:namespace/:name/:provider/:version/archive.tar.gz",
    async ({ params, user, orgId: tokenOrgId, run, request, set }: ParamCtx): Promise<unknown> => {
      const namespace = params["namespace"] ?? "";
      const name = params["name"] ?? "";
      const provider = params["provider"] ?? "";
      const version = params["version"] ?? "";
      const archivePath = `/api/registry/v1/modules/${namespace}/${name}/${provider}/${version}/archive.tar.gz`;
      // Terraform fetches the archive without an Authorization header; a valid
      // signed URL (issued by the download endpoint) authorizes the fetch.
      const signedOk = validSignedApiURL(request, archivePath, "GET");
      let mod = await findRegistryModule(namespace, name, provider, user?.id, tokenOrgId, run);
      if (mod === undefined && signedOk) {
        mod = await db.query.registryModules.findFirst({
          where: and(
            eq(registryModules.namespace, namespace),
            eq(registryModules.name, name),
            eq(registryModules.provider, provider),
          ),
        });
      }
      if (mod === undefined) return registryNotFound(set);
      const ver = await db.query.registryModuleVersions.findFirst({
        where: and(eq(registryModuleVersions.moduleId, mod.id), eq(registryModuleVersions.version, version)),
      });
      if (
        ver === undefined ||
        ver.status !== "ok" ||
        ver.isRevoked === true ||
        ver.archivePath === null ||
        !(await Bun.file(ver.archivePath).exists())
      )
        return registryNotFound(set);
      (set.headers as Record<string, string | number>)["Content-Type"] = "application/x-gzip";
      return Bun.file(ver.archivePath);
    },
  )
  .get(
    "/api/registry/v1/modules/:namespace/:name",
    async ({ params, user, orgId: tokenOrgId, set }: ParamCtx): Promise<unknown> => {
      const namespace = params["namespace"] ?? "";
      const name = params["name"] ?? "";
      const found = await db.query.registryModules.findMany({
        where: and(eq(registryModules.namespace, namespace), eq(registryModules.name, name)),
      });
      const readable = await Promise.all(
        found.map(
          async (mod): Promise<boolean> => checkRegistryReadPermission(user?.id, mod.orgId, "modules", tokenOrgId),
        ),
      );
      const mods = found.filter((_, index): boolean => readable[index] === true);
      if (mods.length === 0) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return {
        modules: mods.map(
          (m: ModItem): Record<string, unknown> => ({
            id: `${namespace}/${name}/${m.provider}`,
            owner: namespace,
            namespace,
            name,
            provider: m.provider,
            versions: [],
          }),
        ),
      };
    },
  )
  .get(
    "/api/registry/v1/modules/:namespace/:name/:provider",
    async ({ params, user, orgId: tokenOrgId, run, set }: ParamCtx): Promise<unknown> => {
      const namespace = params["namespace"] ?? "";
      const name = params["name"] ?? "";
      const provider = params["provider"] ?? "";
      const mod = await findRegistryModule(namespace, name, provider, user?.id, tokenOrgId, run);
      if (mod === undefined) return registryNotFound(set);
      const verList = await availableModuleVersions(mod.id);
      const latestVersion = verList[0]?.version ?? "0.0.0";
      const status = verList[0]?.status ?? "pending";
      return {
        id: `${namespace}/${name}/${provider}/${latestVersion}`,
        owner: namespace,
        namespace,
        name,
        provider,
        version: latestVersion,
        status,
        versions: verList.map((v: ModVerItem): Record<string, string> => ({ version: v.version })),
      };
    },
  )
  .get(
    "/api/registry/v1/modules/:namespace",
    async ({ params, user, orgId: tokenOrgId }: ParamCtx): Promise<unknown> => {
      const namespace = params["namespace"] ?? "";
      const found = await db.query.registryModules.findMany({ where: eq(registryModules.namespace, namespace) });
      const readable = await Promise.all(
        found.map(
          async (mod): Promise<boolean> => checkRegistryReadPermission(user?.id, mod.orgId, "modules", tokenOrgId),
        ),
      );
      const mods = found.filter((_, index): boolean => readable[index] === true);
      const modules = await Promise.all(
        mods.map(async (m: ModItem): Promise<Record<string, unknown>> => {
          const verList = await availableModuleVersions(m.id);
          return {
            id: `${m.namespace}/${m.name}/${m.provider}`,
            owner: m.namespace,
            namespace: m.namespace,
            name: m.name,
            provider: m.provider,
            version: verList[0]?.version ?? null,
            versions: verList.map((v: ModVerItem): Record<string, string> => ({ version: v.version })),
          };
        }),
      );
      return { modules };
    },
  )
  .get("/api/registry/v1/modules", async ({ query, user, orgId: tokenOrgId }: ParamCtx): Promise<unknown> => {
    const searchQuery = (query?.["q"] ?? "").trim();
    let mods: (typeof registryModules.$inferSelect)[];
    if (searchQuery !== "") {
      mods = await db.query.registryModules.findMany({
        where: or(
          caseInsensitiveLike(registryModules.name, `%${searchQuery}%`),
          caseInsensitiveLike(registryModules.namespace, `%${searchQuery}%`),
          caseInsensitiveLike(registryModules.provider, `%${searchQuery}%`),
        ),
        limit: 50,
      });
    } else {
      mods = await db.query.registryModules.findMany({ limit: 50 });
    }
    const readable = await Promise.all(
      mods.map(
        async (mod): Promise<boolean> => checkRegistryReadPermission(user?.id, mod.orgId, "modules", tokenOrgId),
      ),
    );
    const modules = await Promise.all(
      mods
        .filter((_, index): boolean => readable[index] === true)
        .map(async (m: ModItem): Promise<Record<string, unknown>> => {
          const verList = await availableModuleVersions(m.id);
          return {
            id: `${m.namespace}/${m.name}/${m.provider}`,
            owner: m.namespace,
            namespace: m.namespace,
            name: m.name,
            provider: m.provider,
            version: verList[0]?.version ?? null,
            versions: verList.map((v: ModVerItem): Record<string, string> => ({ version: v.version })),
          };
        }),
    );
    return { modules };
  })
  // --- Provider Registry Protocol ---
  .get(
    "/api/registry/v1/providers/-/versions",
    async ({ query, user, orgId: tokenOrgId }: ParamCtx): Promise<unknown> => {
      const searchQuery = (query?.["q"] ?? "").trim();
      let provs: (typeof registryProviders.$inferSelect)[];
      if (searchQuery !== "") {
        provs = await db.query.registryProviders.findMany({
          where: or(
            caseInsensitiveLike(registryProviders.namespace, `%${searchQuery}%`),
            caseInsensitiveLike(registryProviders.type, `%${searchQuery}%`),
          ),
          limit: 50,
        });
      } else {
        provs = await db.query.registryProviders.findMany({ limit: 50 });
      }
      const readable = await Promise.all(
        provs.map(
          async (provider): Promise<boolean> =>
            checkRegistryReadPermission(user?.id, provider.orgId, "providers", tokenOrgId),
        ),
      );
      const versions = await Promise.all(
        provs
          .filter((_, index): boolean => readable[index] === true)
          .map(async (p: ProvItem): Promise<Record<string, unknown>> => {
            const verList = sortModuleVersionsDescending(
              await db.query.registryProviderVersions.findMany({
                where: eq(registryProviderVersions.providerId, p.id),
                orderBy: [desc(registryProviderVersions.createdAt)],
              }),
            );
            return {
              id: `${p.namespace}/${p.type}`,
              namespace: p.namespace,
              versions: verList.map(
                (v: ProvVerItem): Record<string, unknown> => ({
                  version: v.version,
                  protocols: v.protocols ?? ["5.0"],
                  platforms: [],
                }),
              ),
            };
          }),
      );
      return { versions };
    },
  )
  .get(
    "/api/registry/v1/providers/:namespace/:type/versions",
    async ({ params, user, orgId: tokenOrgId }: ParamCtx): Promise<unknown> => {
      const namespace = params["namespace"] ?? "";
      const type = params["type"] ?? "";
      const prov = await db.query.registryProviders.findFirst({
        where: and(eq(registryProviders.namespace, namespace), eq(registryProviders.type, type)),
      });
      if (prov === undefined || !(await checkRegistryReadPermission(user?.id, prov.orgId, "providers", tokenOrgId))) {
        return { versions: [] };
      }
      const verList = sortModuleVersionsDescending(
        await db.query.registryProviderVersions.findMany({ where: eq(registryProviderVersions.providerId, prov.id) }),
      );
      const versions = await Promise.all(
        verList.map(async (v: ProvVerItem): Promise<Record<string, unknown>> => {
          const platList = await db.query.registryProviderPlatforms.findMany({
            where: eq(registryProviderPlatforms.versionId, v.id),
          });
          return {
            version: v.version,
            protocols: v.protocols ?? ["5.0"],
            platforms: platList.map((p: PlatItem): Record<string, string> => ({ os: p.os, arch: p.arch })),
          };
        }),
      );
      return { versions };
    },
  )
  .get(
    "/api/registry/v1/providers/:namespace/:type/:version/download/:os/:arch",
    async ({ params, user, orgId: tokenOrgId, set }: ParamCtx): Promise<unknown> => {
      const namespace = params["namespace"] ?? "";
      const type = params["type"] ?? "";
      const version = params["version"] ?? "";
      const os = params["os"] ?? "";
      const arch = params["arch"] ?? "";
      const prov = await db.query.registryProviders.findFirst({
        where: and(eq(registryProviders.namespace, namespace), eq(registryProviders.type, type)),
      });
      if (prov === undefined || !(await checkRegistryReadPermission(user?.id, prov.orgId, "providers", tokenOrgId))) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const ver = await db.query.registryProviderVersions.findFirst({
        where: and(eq(registryProviderVersions.providerId, prov.id), eq(registryProviderVersions.version, version)),
      });
      if (ver === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const plat = await db.query.registryProviderPlatforms.findFirst({
        where: and(
          eq(registryProviderPlatforms.versionId, ver.id),
          eq(registryProviderPlatforms.os, os),
          eq(registryProviderPlatforms.arch, arch),
        ),
      });
      if (plat === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const signingKey = await registrySigningKey(prov.orgId, prov.namespace, ver.keyId);
      return {
        protocols: ver.protocols ?? ["5.0"],
        os: plat.os,
        arch: plat.arch,
        filename: plat.filename,
        download_url: plat.downloadUrl,
        shasum: plat.shasum,
        signing_keys: {
          gpg_public_keys:
            signingKey === undefined ? [] : [{ key_id: signingKey.keyId, ascii_armor: signingKey.asciiArmor }],
        },
      };
    },
  )
  // --- Provider Network Mirror Protocol ---
  .get(
    "/api/registry/v1/provider-mirror/:hostname/:namespace/:type/index.json",
    async ({ params, request, user, orgId: tokenOrgId }: ParamCtx): Promise<Response> => {
      const prov = await db.query.registryProviders.findFirst({
        where: and(
          eq(registryProviders.namespace, params["namespace"] ?? ""),
          eq(registryProviders.type, params["type"] ?? ""),
        ),
      });
      if (
        prov === undefined ||
        !matchesMirrorHostname(prov, params["hostname"] ?? "", request.url) ||
        !(await checkRegistryReadPermission(user?.id, prov.orgId, "providers", tokenOrgId))
      ) {
        return new Response(null, { status: 404 });
      }
      const versions = sortModuleVersionsDescending(
        await db.query.registryProviderVersions.findMany({ where: eq(registryProviderVersions.providerId, prov.id) }),
      );
      return Response.json({
        versions: Object.fromEntries(
          versions.map((version: ProvVerItem): [string, Record<string, never>] => [version.version, {}]),
        ),
      });
    },
  )
  .get(
    "/api/registry/v1/provider-mirror/:hostname/:namespace/:type/:version",
    async ({ params, request, user, orgId: tokenOrgId }: ParamCtx): Promise<Response> => {
      const prov = await db.query.registryProviders.findFirst({
        where: and(
          eq(registryProviders.namespace, params["namespace"] ?? ""),
          eq(registryProviders.type, params["type"] ?? ""),
        ),
      });
      if (
        prov === undefined ||
        !matchesMirrorHostname(prov, params["hostname"] ?? "", request.url) ||
        !(await checkRegistryReadPermission(user?.id, prov.orgId, "providers", tokenOrgId))
      ) {
        return new Response(null, { status: 404 });
      }
      const versionParam = params["version"] ?? "";
      if (!versionParam.endsWith(".json")) return new Response(null, { status: 404 });
      const requestedVersion = versionParam.slice(0, -".json".length);
      const ver = await db.query.registryProviderVersions.findFirst({
        where: and(
          eq(registryProviderVersions.providerId, prov.id),
          eq(registryProviderVersions.version, requestedVersion),
        ),
      });
      if (ver === undefined) return new Response(null, { status: 404 });
      const platforms = await db.query.registryProviderPlatforms.findMany({
        where: eq(registryProviderPlatforms.versionId, ver.id),
      });
      return Response.json({
        archives: Object.fromEntries(
          platforms.map((platform: PlatItem): [string, { url: string; hashes: string[] }] => [
            `${platform.os}_${platform.arch}`,
            { url: platform.downloadUrl, hashes: [`zh:${platform.shasum}`] },
          ]),
        ),
      });
    },
  )
  // --- Module Management API (the reference format v2) ---
  .get(
    "/api/v2/organizations/:org_name/registry-modules",
    async ({ params, request, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkRegistryManagementRead(user?.id, org.id, "modules", tokenOrgId, teamId ?? null))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const query = new URL(request.url).searchParams;
      const where = moduleListWhere(org, query);
      const page = pageRequest(request);
      const start = (page.number - 1) * page.size;
      const access = await moduleReadAccess(org.id, user?.id, tokenOrgId, teamId);
      const [pageModules, countRows, providerRows] = await Promise.all([
        db.query.registryModules.findMany({
          where,
          orderBy: moduleListOrderBy(query.get("sort")),
          limit: page.size,
          offset: start,
        }),
        db.select({ total: count() }).from(registryModules).where(where),
        db
          .selectDistinct({ provider: registryModules.provider })
          .from(registryModules)
          .where(eq(registryModules.orgId, org.id)),
      ]);
      return await buildModuleListResponse(
        request,
        page,
        org.name,
        access,
        pageModules,
        countRows[0]?.total ?? 0,
        providerRows,
      );
    },
  )
  .post(
    "/api/v2/organizations/:org_name/registry-modules",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const fields = parseRegistryModuleFields(body, org.name);
      if ("error" in fields) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: fields.error }] };
      }
      const id = newResourceId("mod");
      const now = Date.now();
      const [mod] = await db
        .insert(registryModules)
        .values({
          id,
          orgId: org.id,
          namespace: org.name,
          name: fields.name,
          provider: fields.provider,
          publishingMechanism: "manual",
          status: "pending",
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning();
      if (!mod) return registryInvalid(set, "This private module already exists");
      (set as { status: number }).status = 201;
      return { data: await registryModuleResource(mod, org.name, true, { versions: [], noCode: null }) };
    },
  )
  .post("/api/v2/registry-modules", createVcsRegistryModule)
  .post("/api/v2/organizations/:org_name/registry-modules/vcs", createVcsRegistryModule)
  .get(
    "/api/v2/organizations/:org_name/registry-modules/:registry_name/:namespace/:module_name/:provider",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      if (params["registry_name"] !== "private") return registryNotFound(set);
      const orgName = params["org_name"] ?? "";
      const namespace = params["namespace"] ?? "";
      const moduleName = params["module_name"] ?? "";
      const provider = params["provider"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkRegistryManagementRead(user?.id, org.id, "modules", tokenOrgId, teamId ?? null))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const mod = await db.query.registryModules.findFirst({
        where: and(
          eq(registryModules.orgId, org.id),
          eq(registryModules.namespace, namespace),
          eq(registryModules.name, moduleName),
          eq(registryModules.provider, provider),
        ),
      });
      if (mod === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const { canManage, canReadNoCode } = await moduleReadAccess(org.id, user?.id, tokenOrgId, teamId);
      return { data: await registryModuleResource(mod, org.name, canManage, { canReadNoCode }) };
    },
  )
  .get(
    "/api/v2/organizations/:org_name/registry-modules/:registry_name/:namespace/:module_name/:provider/:version",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      if (params["registry_name"] !== "private") return registryNotFound(set);
      const org = await cachedOrgByName(params["org_name"] ?? "");
      const mod =
        org === undefined
          ? undefined
          : await db.query.registryModules.findFirst({
              where: and(
                eq(registryModules.orgId, org.id),
                eq(registryModules.namespace, params["namespace"] ?? ""),
                eq(registryModules.name, params["module_name"] ?? ""),
                eq(registryModules.provider, params["provider"] ?? ""),
              ),
            });
      if (
        org === undefined ||
        mod === undefined ||
        !(await checkRegistryManagementRead(user?.id, org.id, "modules", tokenOrgId, teamId ?? null))
      )
        return registryNotFound(set);
      const version = await db.query.registryModuleVersions.findFirst({
        where: and(
          eq(registryModuleVersions.moduleId, mod.id),
          eq(registryModuleVersions.version, params["version"] ?? ""),
        ),
      });
      return version === undefined ? registryNotFound(set) : { data: registryModuleVersionResource(version) };
    },
  )
  .patch(
    "/api/v2/organizations/:org_name/registry-modules/:registry_name/:namespace/:module_name/:provider/:version",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const resolved = await resolveModuleVersionForWrite(params, user?.id, tokenOrgId, teamId, set);
      if ("failure" in resolved) return resolved.failure;
      const { version } = resolved;
      const parsed = parseDeprecationFlag(body);
      if ("error" in parsed) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: parsed.error }] };
      }
      await db
        .update(registryModuleVersions)
        .set({ isDeprecated: parsed.deprecated, updatedAt: Date.now() })
        .where(eq(registryModuleVersions.id, version.id));
      const updated = await db.query.registryModuleVersions.findFirst({
        where: eq(registryModuleVersions.id, version.id),
      });
      return updated === undefined ? registryNotFound(set) : { data: registryModuleVersionResource(updated) };
    },
  )
  .delete(
    "/api/v2/organizations/:org_name/registry-modules/:registry_name/:namespace/:module_name/:provider/:version",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const resolved = await resolveModuleVersionForWrite(params, user?.id, tokenOrgId, teamId, set);
      if ("failure" in resolved) return resolved.failure as { errors: { status: string; title: string }[] };
      const { version } = resolved;
      await db.delete(registryModuleVersions).where(eq(registryModuleVersions.id, version.id));
      if (version.archivePath !== null) await rm(version.archivePath, { force: true });
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .get(
    "/api/v2/registry-modules/:module_id",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const moduleId = params["module_id"] ?? "";
      const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, moduleId) });
      if (
        mod === undefined ||
        !(await checkRegistryManagementRead(user?.id, mod.orgId, "modules", tokenOrgId, teamId ?? null))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const org = await db.query.organizations.findFirst({ where: eq(organizations.id, mod.orgId) });
      const { canManage, canReadNoCode } = await moduleReadAccess(mod.orgId, user?.id, tokenOrgId, teamId);
      return { data: await registryModuleResource(mod, org?.name ?? mod.orgId, canManage, { canReadNoCode }) };
    },
  )
  .post(
    "/api/v2/registry-modules/:module_id/actions/resync",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const mod = await db.query.registryModules.findFirst({
        where: eq(registryModules.id, params["module_id"] ?? ""),
      });
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      )
        return registryNotFound(set);
      if (mod.publishingMechanism !== "vcs" || mod.publishingWorkflow !== "tag") {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail:
                "Resync imports new versions only for tag-based VCS modules; create a version for branch-based modules",
            },
          ],
        };
      }
      try {
        const result = await synchronizeRegistryModule(mod);
        const updated = await db.query.registryModules.findFirst({ where: eq(registryModules.id, mod.id) });
        const org = await db.query.organizations.findFirst({ where: eq(organizations.id, mod.orgId) });
        if (updated === undefined) return registryNotFound(set);
        return { data: await registryModuleResource(updated, org?.name ?? mod.orgId, true), meta: result };
      } catch (error: unknown) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: error instanceof Error ? error.message : "Registry module synchronization failed",
            },
          ],
        };
      }
    },
  )
  .patch(
    "/api/v2/organizations/:org_name/registry-modules/private/:namespace/:module_name/:provider",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const resolved = await resolveRegistryModuleForWrite(params, user?.id, tokenOrgId, teamId, set);
      if ("failure" in resolved) return resolved.failure;
      const { org, mod } = resolved;
      const relationships = (body as { data?: { relationships?: Record<string, unknown> } } | null)?.data
        ?.relationships;
      const hasTags = relationships != null && Object.hasOwn(relationships, "tag-bindings");
      const tags = hasTags ? parseBindings(body, "modules") : undefined;
      if (hasTags && !tags) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Invalid tag bindings" }] };
      }
      const envelope = parseVcsEnvelope(body);
      const validated = await modulePatchFields(mod, envelope);
      if ("error" in validated) return registryInvalid(set, validated.error);
      // The v1 client serializes nil tag bindings as [] on a VCS settings
      // update. The artifact tags resource sends a relationship-only PATCH.
      const replaceTags = tags && (tags.length > 0 || envelope.attributes["vcs-repo"] === undefined);
      const patch = {
        ...validated,
        ...(replaceTags ? { tagBindings: replaceBindings(mod.tagBindings, tags) } : {}),
      };
      if (Object.entries(patch).every(([key, value]) => mod[key as keyof ModItem] === value))
        return { data: await registryModuleResource(mod, org.name, true) };
      const [updated] = await db
        .update(registryModules)
        .set({ ...patch, updatedAt: Date.now() })
        .where(eq(registryModules.id, mod.id))
        .returning();
      if (updated === undefined) return registryNotFound(set);
      return { data: await registryModuleResource(updated, org.name, true) };
    },
  )
  .get(
    "/api/v2/organizations/:org_name/registry-modules/:registry_name/:namespace/:module_name/:provider/version",
    async ({ params, request, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      if (params["registry_name"] !== "private") return registryNotFound(set);
      // go-tfe RegistryModules.ReadVersion — resolves a single published module
      // version by ?module_version=. The tfe_no_code_module create polls this
      // until the pinned version is published.
      const orgName = params["org_name"] ?? "";
      const namespace = params["namespace"] ?? "";
      const moduleName = params["module_name"] ?? "";
      const provider = params["provider"] ?? "";
      const version = new URL(request.url).searchParams.get("module_version") ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkRegistryManagementRead(user?.id, org.id, "modules", tokenOrgId, teamId ?? null)) ||
        version === ""
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const mod = await db.query.registryModules.findFirst({
        where: and(
          eq(registryModules.orgId, org.id),
          eq(registryModules.namespace, namespace),
          eq(registryModules.name, moduleName),
          eq(registryModules.provider, provider),
        ),
      });
      if (mod === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const ver = await db.query.registryModuleVersions.findFirst({
        where: and(eq(registryModuleVersions.moduleId, mod.id), eq(registryModuleVersions.version, version)),
      });
      if (ver === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return {
        data: {
          id: ver.id,
          type: "registry-module-versions",
          attributes: { version: ver.version, status: ver.status, "created-at": new Date(ver.createdAt).toISOString() },
        },
      };
    },
  )
  .delete(
    "/api/v2/registry-modules/:module_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const moduleId = params["module_id"] ?? "";
      const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, moduleId) });
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await deleteRegistryModuleAndArchives(moduleId);
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .delete(
    "/api/v2/organizations/:org_name/registry-modules/:registry_name/:namespace/:module_name/:provider",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      if (params["registry_name"] !== "private") return registryNotFound(set);
      const orgName = params["org_name"] ?? "";
      const namespace = params["namespace"] ?? "";
      const moduleName = params["module_name"] ?? "";
      const provider = params["provider"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (org === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const mod = await db.query.registryModules.findFirst({
        where: and(
          eq(registryModules.orgId, org.id),
          eq(registryModules.namespace, namespace),
          eq(registryModules.name, moduleName),
          eq(registryModules.provider, provider),
        ),
      });
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await deleteRegistryModuleAndArchives(mod.id);
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- No-Code Module Allowlist ---
  .post(
    "/api/v2/organizations/:org_name/no-code-modules",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const access = await resolveOrgForNoCodeWrite(params["org_name"] ?? "", user, tokenOrgId, teamId, set);
      if ("failure" in access) return access.failure;
      const { org } = access;

      const input = noCodeInput(body, true);
      if ("error" in input) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: input.error }] };
      }
      const target = await resolveNoCodeCreationTarget(org, input, set);
      if ("failure" in target) return target.failure;
      const { mod, version } = target;

      const existing = await db.query.noCodeModules.findFirst({ where: eq(noCodeModules.moduleId, mod.id) });
      const noCode = await upsertNoCodeRow(existing, mod, version, input.enabled);
      if (input.variableOptions !== undefined) await replaceVariableOptions(noCode.id, input.variableOptions);
      const options = await db.query.noCodeVariableOptions.findMany({
        where: eq(noCodeVariableOptions.noCodeModuleId, noCode.id),
      });
      return { data: noCodeResource(noCode, org, mod, version, options) };
    },
  )
  .get(
    "/api/v2/organizations/:org_name/no-code-modules",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(
          (await checkOrgPermission(user?.id, org.id, "member", tokenOrgId)) ||
          (await checkOrganizationPermission(org.id, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
        )
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const rows = await db
        .select({
          noCode: noCodeModules,
          mod: registryModules,
          version: registryModuleVersions,
        })
        .from(noCodeModules)
        .innerJoin(registryModules, eq(noCodeModules.moduleId, registryModules.id))
        .innerJoin(registryModuleVersions, eq(noCodeModules.versionId, registryModuleVersions.id))
        .where(eq(registryModules.orgId, org.id))
        .orderBy(desc(noCodeModules.createdAt));
      const resources = await Promise.all(
        rows.map(async (row): Promise<Record<string, unknown>> => {
          const options = await db.query.noCodeVariableOptions.findMany({
            where: eq(noCodeVariableOptions.noCodeModuleId, row.noCode.id),
          });
          return noCodeResource(row.noCode, org, row.mod, row.version, options);
        }),
      );
      return { data: resources };
    },
  )
  .get(
    "/api/v2/no-code-modules/:id",
    async ({ params, query, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const includeRaw = query?.["include"];
      const include = typeof includeRaw === "string" ? includeRaw : undefined;
      if (include !== undefined && include !== "variable_options" && include !== "variable-options") {
        (set as { status: number }).status = 400;
        return { errors: [{ status: "400", title: "Bad Request", detail: "include must be variable_options" }] };
      }
      const details = await noCodeDetails(params["id"] ?? "");
      if (
        details === undefined ||
        !(
          (await checkOrgPermission(user?.id, details.org.id, "member", tokenOrgId)) ||
          (await checkOrganizationPermission(details.org.id, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
        )
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const options = await db.query.noCodeVariableOptions.findMany({
        where: eq(noCodeVariableOptions.noCodeModuleId, details.noCode.id),
      });
      return {
        data: noCodeResource(details.noCode, details.org, details.mod, details.version, options),
        ...(include === "variable_options" || include === "variable-options"
          ? { included: options.map(variableOptionResource) }
          : {}),
      };
    },
  )
  .patch(
    "/api/v2/no-code-modules/:id",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const access = await resolveNoCodeDetailsForWrite(params["id"] ?? "", user, tokenOrgId, teamId, set);
      if ("failure" in access) return access.failure;
      const { details } = access;
      const input = noCodeInput(body, false);
      if ("error" in input) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: input.error }] };
      }
      const target = await resolveNoCodeTarget(details, input, set);
      if ("failure" in target) return target.failure;
      const { targetModule, targetVersion } = target;
      const duplicate = await db.query.noCodeModules.findFirst({ where: eq(noCodeModules.moduleId, targetModule.id) });
      if (duplicate !== undefined && duplicate.id !== details.noCode.id) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: "The registry module is already enabled as a no-code module",
            },
          ],
        };
      }
      if (input.variableOptions !== undefined) {
        const optionError = await validateVariableOptionPatch(details.noCode.id, input.variableOptions);
        if (optionError !== undefined) {
          (set as { status: number }).status = 422;
          return { errors: [{ status: "422", title: "Unprocessable Entity", detail: optionError.error }] };
        }
      }
      await db
        .update(noCodeModules)
        .set({
          moduleId: targetModule.id,
          versionId: targetVersion.id,
          enabled: input.enabled ?? details.noCode.enabled,
          updatedAt: Date.now(),
        })
        .where(eq(noCodeModules.id, details.noCode.id));
      if (input.variableOptions !== undefined) {
        const optionError = await patchVariableOptions(details.noCode.id, input.variableOptions);
        if (optionError !== undefined) {
          (set as { status: number }).status = 422;
          return { errors: [{ status: "422", title: "Unprocessable Entity", detail: optionError.error }] };
        }
      }
      const [updated, options] = await Promise.all([
        db.query.noCodeModules.findFirst({ where: eq(noCodeModules.id, details.noCode.id) }),
        db.query.noCodeVariableOptions.findMany({ where: eq(noCodeVariableOptions.noCodeModuleId, details.noCode.id) }),
      ]);
      if (updated === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: noCodeResource(updated, details.org, targetModule, targetVersion, options) };
    },
  )
  .delete(
    "/api/v2/no-code-modules/:id",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const id = params["id"] ?? "";
      const noCode = await db.query.noCodeModules.findFirst({ where: eq(noCodeModules.id, id) });
      const mod =
        noCode === undefined
          ? undefined
          : await db.query.registryModules.findFirst({ where: eq(registryModules.id, noCode.moduleId) });
      const hasSupportedPrincipal = (user !== null && user !== undefined) || (teamId !== null && teamId !== undefined);
      if (
        noCode === undefined ||
        mod === undefined ||
        !hasSupportedPrincipal ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.delete(noCodeModules).where(eq(noCodeModules.id, id));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- Provider Management API (the reference format v2) ---
  .get(
    "/api/v2/organizations/:org_name/registry-providers",
    async ({ params, request, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkRegistryManagementRead(user?.id, org.id, "providers", tokenOrgId, teamId ?? null))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const query = new URL(request.url).searchParams;
      const where = providerListWhere(org, query);
      const page = pageRequest(request);
      // The registry browser requests the full collection without a query string.
      const paged = query.size > 0;
      const [provList, counts] = await Promise.all([
        db.query.registryProviders.findMany({
          where,
          orderBy: [asc(registryProviders.type), asc(registryProviders.namespace), asc(registryProviders.id)],
          ...(paged ? { limit: page.size, offset: (page.number - 1) * page.size } : {}),
        }),
        paged ? db.select({ total: count() }).from(registryProviders).where(where) : undefined,
      ]);
      const total = counts?.[0]?.total ?? provList.length;
      const pageData = pagination(request, page.number, paged ? page.size : Math.max(page.size, total), total);
      return {
        data: provList.map((p: ProvItem): Record<string, unknown> => registryProviderResource(p, org.name)),
        links: pageData.links,
        meta: { ...pageData.meta, "total-count": total },
      };
    },
  )
  .get(
    "/api/v2/registry-providers/:provider_id",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const providerId = params["provider_id"] ?? "";
      const p = await db.query.registryProviders.findFirst({ where: eq(registryProviders.id, providerId) });
      if (p === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const org = await db.query.organizations.findFirst({ where: eq(organizations.id, p.orgId) });
      if (
        org === undefined ||
        !(await checkRegistryManagementRead(user?.id, p.orgId, "providers", tokenOrgId, teamId ?? null))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: registryProviderResource(p, org.name) };
    },
  )
  .get(
    "/api/v2/organizations/:org_name/registry-providers/:registry_name/:namespace/:name",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const namespace = params["namespace"] ?? "";
      const name = params["name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkRegistryManagementRead(user?.id, org.id, "providers", tokenOrgId, teamId ?? null))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const p = await db.query.registryProviders.findFirst({
        where: and(
          eq(registryProviders.orgId, org.id),
          eq(registryProviders.registryName, params["registry_name"] ?? ""),
          eq(registryProviders.namespace, namespace),
          eq(registryProviders.type, name),
        ),
      });
      if (p === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: registryProviderResource(p, org.name) };
    },
  )
  .post(
    "/api/v2/organizations/:org_name/registry-providers",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, teamId ?? null, "manage-providers"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const fields = parseRegistryProviderFields(body, org.name);
      if ("error" in fields) return registryInvalid(set, fields.error);
      const [provider] = await db
        .insert(registryProviders)
        .values({ id: newResourceId("prov"), orgId: org.id, ...fields })
        .onConflictDoNothing()
        .returning();
      if (provider === undefined) return registryInvalid(set, "This provider already exists");
      (set as { status: number }).status = 201;
      return { data: registryProviderResource(provider, org.name) };
    },
  )
  .delete(
    "/api/v2/registry-providers/:provider_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const providerId = params["provider_id"] ?? "";
      const prov = await db.query.registryProviders.findFirst({ where: eq(registryProviders.id, providerId) });
      if (
        prov === undefined ||
        !(await checkOrganizationPermission(prov.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-providers"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.delete(registryProviders).where(eq(registryProviders.id, providerId));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .delete(
    "/api/v2/organizations/:org_name/registry-providers/:registry_name/:namespace/:name",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const orgName = params["org_name"] ?? "";
      const namespace = params["namespace"] ?? "";
      const name = params["name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, teamId ?? null, "manage-providers"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const prov = await db.query.registryProviders.findFirst({
        where: and(
          eq(registryProviders.orgId, org.id),
          eq(registryProviders.registryName, params["registry_name"] ?? ""),
          eq(registryProviders.namespace, namespace),
          eq(registryProviders.type, name),
        ),
      });
      if (prov === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.delete(registryProviders).where(eq(registryProviders.id, prov.id));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- Provider Versions ---
  .get(
    "/api/v2/registry-providers/:provider_id/versions",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const providerId = params["provider_id"] ?? "";
      const prov = await db.query.registryProviders.findFirst({ where: eq(registryProviders.id, providerId) });
      if (
        prov === undefined ||
        !(await checkRegistryManagementRead(user?.id, prov.orgId, "providers", tokenOrgId, teamId ?? null))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const versions = sortModuleVersionsDescending(
        await db.query.registryProviderVersions.findMany({
          where: eq(registryProviderVersions.providerId, providerId),
          orderBy: [desc(registryProviderVersions.createdAt)],
        }),
      );
      return {
        data: versions.map(
          (v: ProvVerItem): Record<string, unknown> => ({
            id: v.id,
            type: "registry-provider-versions",
            attributes: {
              version: v.version,
              "key-id": v.keyId,
              protocols: v.protocols,
              "shasums-url": v.shasumsUrl,
              "shasums-signature-url": v.shasumsSignatureUrl,
              "created-at": new Date(v.createdAt).toISOString(),
            },
          }),
        ),
      };
    },
  )
  .post(
    "/api/v2/registry-providers/:provider_id/versions",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const providerId = params["provider_id"] ?? "";
      const resolved = await resolveProviderByIdForWrite(providerId, user?.id, tokenOrgId, teamId, set);
      if ("failure" in resolved) return resolved.failure;
      const { provider } = resolved;
      const fields = await parseProviderVersionFields(body, provider.orgId, provider.namespace);
      if ("error" in fields) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: fields.error }] };
      }
      const id = newResourceId("provver");
      try {
        await db.insert(registryProviderVersions).values({
          id,
          providerId,
          version: fields.version,
          keyId: fields.keyId,
          protocols: fields.protocols,
          shasumsUrl: fields.shasumsUrl,
          shasumsSignatureUrl: fields.shasumsSignatureUrl,
          createdAt: Date.now(),
        });
      } catch (error: unknown) {
        if (!isUniqueConstraintError(error)) throw error;
        (set as { status: number }).status = 422;
        return {
          errors: [{ status: "422", title: "Unprocessable Entity", detail: "Provider version already exists" }],
        };
      }
      (set as { status: number }).status = 201;
      return {
        data: {
          id,
          type: "registry-provider-versions",
          attributes: {
            version: fields.version,
            "key-id": fields.keyId,
            protocols: fields.protocols,
            "shasums-url": fields.shasumsUrl,
            "shasums-signature-url": fields.shasumsSignatureUrl,
            "created-at": new Date().toISOString(),
          },
        },
      };
    },
  )
  .delete(
    "/api/v2/registry-provider-versions/:version_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const resolved = await resolveProviderVersionByIdForWrite(
        params["version_id"] ?? "",
        user?.id,
        tokenOrgId,
        teamId,
        set,
      );
      if ("failure" in resolved) return resolved.failure as { errors: { status: string; title: string }[] };
      const { version } = resolved;
      await db.delete(registryProviderVersions).where(eq(registryProviderVersions.id, version.id));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- Provider Version Platforms ---
  .get(
    "/api/v2/registry-provider-versions/:version_id/platforms",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const versionId = params["version_id"] ?? "";
      const ver = await db.query.registryProviderVersions.findFirst({
        where: eq(registryProviderVersions.id, versionId),
      });
      if (ver === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const prov = await db.query.registryProviders.findFirst({ where: eq(registryProviders.id, ver.providerId) });
      if (
        prov === undefined ||
        !(await checkRegistryManagementRead(user?.id, prov.orgId, "providers", tokenOrgId, teamId ?? null))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const platforms = await db.query.registryProviderPlatforms.findMany({
        where: eq(registryProviderPlatforms.versionId, versionId),
      });
      return {
        data: platforms.map(
          (p: PlatItem): Record<string, unknown> => ({
            id: p.id,
            type: "registry-provider-platforms",
            attributes: {
              os: p.os,
              arch: p.arch,
              filename: p.filename,
              "download-url": p.downloadUrl,
              shasum: p.shasum,
            },
          }),
        ),
      };
    },
  )
  .post(
    "/api/v2/registry-provider-versions/:version_id/platforms",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const resolved = await resolveProviderVersionByIdForWrite(
        params["version_id"] ?? "",
        user?.id,
        tokenOrgId,
        teamId,
        set,
      );
      if ("failure" in resolved) return resolved.failure;
      const { version } = resolved;
      const fields = parsePlatformFields(body);
      if ("error" in fields) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: fields.error }] };
      }
      const id = newResourceId("provplat");
      await db.insert(registryProviderPlatforms).values({
        id,
        versionId: version.id,
        os: fields.os,
        arch: fields.arch,
        filename: fields.filename,
        downloadUrl: fields.downloadUrl,
        shasum: fields.shasum,
        createdAt: Date.now(),
      });
      (set as { status: number }).status = 201;
      return {
        data: {
          id,
          type: "registry-provider-platforms",
          attributes: {
            os: fields.os,
            arch: fields.arch,
            filename: fields.filename,
            "download-url": fields.downloadUrl,
            shasum: fields.shasum,
          },
        },
      };
    },
  )
  .delete(
    "/api/v2/registry-provider-platforms/:platform_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const platformId = params["platform_id"] ?? "";
      const platform = await db.query.registryProviderPlatforms.findFirst({
        where: eq(registryProviderPlatforms.id, platformId),
      });
      if (platform === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const ver = await db.query.registryProviderVersions.findFirst({
        where: eq(registryProviderVersions.id, platform.versionId),
      });
      if (ver === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const prov = await db.query.registryProviders.findFirst({ where: eq(registryProviders.id, ver.providerId) });
      if (
        prov === undefined ||
        !(await checkOrganizationPermission(prov.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-providers"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.delete(registryProviderPlatforms).where(eq(registryProviderPlatforms.id, platformId));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // Canonical organization-scoped provider version/platform paths. The
  // generic resource-ID endpoints above remain available to Terrence clients.
  .get(
    "/api/v2/organizations/:org_name/registry-providers/:registry_name/:namespace/:name/versions",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      if (params["registry_name"] !== "private") return registryNotFound(set);
      const org = await cachedOrgByName(params["org_name"] ?? "");
      const provider =
        org === undefined
          ? undefined
          : await db.query.registryProviders.findFirst({
              where: and(
                eq(registryProviders.orgId, org.id),
                eq(registryProviders.namespace, params["namespace"] ?? ""),
                eq(registryProviders.type, params["name"] ?? ""),
                eq(registryProviders.registryName, "private"),
              ),
            });
      if (
        org === undefined ||
        provider === undefined ||
        !(await checkRegistryManagementRead(user?.id, org.id, "providers", tokenOrgId, teamId ?? null))
      )
        return registryNotFound(set);
      const versions = sortModuleVersionsDescending(
        await db.query.registryProviderVersions.findMany({
          where: eq(registryProviderVersions.providerId, provider.id),
          orderBy: [desc(registryProviderVersions.createdAt)],
        }),
      );
      return { data: versions.map(registryProviderVersionResource) };
    },
  )
  .get(
    "/api/v2/organizations/:org_name/registry-providers/:registry_name/:namespace/:name/versions/:version",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      if (params["registry_name"] !== "private") return registryNotFound(set);
      const org = await cachedOrgByName(params["org_name"] ?? "");
      const provider =
        org === undefined
          ? undefined
          : await db.query.registryProviders.findFirst({
              where: and(
                eq(registryProviders.orgId, org.id),
                eq(registryProviders.namespace, params["namespace"] ?? ""),
                eq(registryProviders.type, params["name"] ?? ""),
                eq(registryProviders.registryName, "private"),
              ),
            });
      if (
        org === undefined ||
        provider === undefined ||
        !(await checkRegistryManagementRead(user?.id, org.id, "providers", tokenOrgId, teamId ?? null))
      )
        return registryNotFound(set);
      const version = await db.query.registryProviderVersions.findFirst({
        where: and(
          eq(registryProviderVersions.providerId, provider.id),
          eq(registryProviderVersions.version, params["version"] ?? ""),
        ),
      });
      return version === undefined ? registryNotFound(set) : { data: registryProviderVersionResource(version) };
    },
  )
  .post(
    "/api/v2/organizations/:org_name/registry-providers/:registry_name/:namespace/:name/versions",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const resolved = await resolveProviderForWrite(params, user?.id, tokenOrgId, teamId, set);
      if ("failure" in resolved) return resolved.failure;
      const { provider } = resolved;
      const fields = await parseProviderVersionFields(body, provider.orgId, provider.namespace);
      if ("error" in fields) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: fields.error }] };
      }
      const id = newResourceId("provver");
      const createdAt = Date.now();
      try {
        await db.insert(registryProviderVersions).values({
          id,
          providerId: provider.id,
          version: fields.version,
          keyId: fields.keyId,
          protocols: fields.protocols,
          shasumsUrl: fields.shasumsUrl,
          shasumsSignatureUrl: fields.shasumsSignatureUrl,
          createdAt,
        });
      } catch (error: unknown) {
        if (!isUniqueConstraintError(error)) throw error;
        (set as { status: number }).status = 422;
        return {
          errors: [{ status: "422", title: "Unprocessable Entity", detail: "Provider version already exists" }],
        };
      }
      (set as { status: number }).status = 201;
      const created = await db.query.registryProviderVersions.findFirst({ where: eq(registryProviderVersions.id, id) });
      return created === undefined ? registryNotFound(set) : { data: registryProviderVersionResource(created) };
    },
  )
  .delete(
    "/api/v2/organizations/:org_name/registry-providers/:registry_name/:namespace/:name/versions/:version",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      if (params["registry_name"] !== "private") return registryNotFound(set);
      const org = await cachedOrgByName(params["org_name"] ?? "");
      const provider =
        org === undefined
          ? undefined
          : await db.query.registryProviders.findFirst({
              where: and(
                eq(registryProviders.orgId, org.id),
                eq(registryProviders.namespace, params["namespace"] ?? ""),
                eq(registryProviders.type, params["name"] ?? ""),
                eq(registryProviders.registryName, "private"),
              ),
            });
      if (
        org === undefined ||
        provider === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, teamId ?? null, "manage-providers"))
      )
        return registryNotFound(set);
      const version = await db.query.registryProviderVersions.findFirst({
        where: and(
          eq(registryProviderVersions.providerId, provider.id),
          eq(registryProviderVersions.version, params["version"] ?? ""),
        ),
      });
      if (version === undefined) return registryNotFound(set);
      await db.delete(registryProviderVersions).where(eq(registryProviderVersions.id, version.id));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .post(
    "/api/v2/organizations/:org_name/registry-providers/:registry_name/:namespace/:name/versions/:version/platforms",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const resolved = await resolveProviderVersionForWrite(params, user?.id, tokenOrgId, teamId, set);
      if ("failure" in resolved) return resolved.failure;
      const { version } = resolved;
      const fields = parsePlatformFields(body);
      if ("error" in fields) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: fields.error }] };
      }
      const id = newResourceId("provplat");
      try {
        await db.insert(registryProviderPlatforms).values({
          id,
          versionId: version.id,
          os: fields.os,
          arch: fields.arch,
          filename: fields.filename,
          downloadUrl: fields.downloadUrl,
          shasum: fields.shasum,
          createdAt: Date.now(),
        });
      } catch (error: unknown) {
        if (!isUniqueConstraintError(error)) throw error;
        (set as { status: number }).status = 422;
        return {
          errors: [{ status: "422", title: "Unprocessable Entity", detail: "Provider platform already exists" }],
        };
      }
      (set as { status: number }).status = 201;
      const created = await db.query.registryProviderPlatforms.findFirst({
        where: eq(registryProviderPlatforms.id, id),
      });
      return created === undefined ? registryNotFound(set) : { data: registryProviderPlatformResource(created) };
    },
  )
  .get(
    "/api/v2/organizations/:org_name/registry-providers/:registry_name/:namespace/:name/versions/:version/platforms",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      if (params["registry_name"] !== "private") return registryNotFound(set);
      const org = await cachedOrgByName(params["org_name"] ?? "");
      const provider =
        org === undefined
          ? undefined
          : await db.query.registryProviders.findFirst({
              where: and(
                eq(registryProviders.orgId, org.id),
                eq(registryProviders.namespace, params["namespace"] ?? ""),
                eq(registryProviders.type, params["name"] ?? ""),
                eq(registryProviders.registryName, "private"),
              ),
            });
      const version =
        provider === undefined
          ? undefined
          : await db.query.registryProviderVersions.findFirst({
              where: and(
                eq(registryProviderVersions.providerId, provider.id),
                eq(registryProviderVersions.version, params["version"] ?? ""),
              ),
            });
      if (
        org === undefined ||
        provider === undefined ||
        version === undefined ||
        !(await checkRegistryManagementRead(user?.id, org.id, "providers", tokenOrgId, teamId ?? null))
      )
        return registryNotFound(set);
      const platforms = await db.query.registryProviderPlatforms.findMany({
        where: eq(registryProviderPlatforms.versionId, version.id),
      });
      return { data: platforms.map(registryProviderPlatformResource) };
    },
  )
  .get(
    "/api/v2/organizations/:org_name/registry-providers/:registry_name/:namespace/:name/versions/:version/platforms/:os/:arch",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const resolved = await resolveProviderPlatformChain(params, set);
      if ("failure" in resolved) return resolved.failure;
      const { chain } = resolved;
      if (!(await checkRegistryManagementRead(user?.id, chain.org.id, "providers", tokenOrgId, teamId ?? null)))
        return registryNotFound(set);
      return { data: registryProviderPlatformResource(chain.platform) };
    },
  )
  .delete(
    "/api/v2/organizations/:org_name/registry-providers/:registry_name/:namespace/:name/versions/:version/platforms/:os/:arch",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const resolved = await resolveProviderPlatformChain(params, set);
      if ("failure" in resolved) return resolved.failure as { errors: { status: string; title: string }[] };
      const { chain } = resolved;
      if (!(await checkOrganizationPermission(chain.org.id, user?.id, tokenOrgId, teamId ?? null, "manage-providers")))
        return registryNotFound(set);
      await db.delete(registryProviderPlatforms).where(eq(registryProviderPlatforms.id, chain.platform.id));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- Module Versions ---
  .post(
    "/api/v2/organizations/:org_name/registry-modules/:registry_name/:namespace/:module_name/:provider/versions",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const org = await cachedOrgByName(params["org_name"] ?? "");
      if (
        org === undefined ||
        params["registry_name"] !== "private" ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      )
        return registryNotFound(set);
      const mod = await db.query.registryModules.findFirst({
        where: and(
          eq(registryModules.orgId, org.id),
          eq(registryModules.namespace, params["namespace"] ?? ""),
          eq(registryModules.name, params["module_name"] ?? ""),
          eq(registryModules.provider, params["provider"] ?? ""),
        ),
      });
      if (mod === undefined) return registryNotFound(set);
      const envelope = parseModuleVersionEnvelope(body);
      if ("error" in envelope) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: envelope.error }] };
      }
      return createRegistryModuleVersion(mod, envelope.attributes, set);
    },
  )
  .get(
    "/api/v2/registry-modules/:module_id/versions",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const moduleId = params["module_id"] ?? "";
      const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, moduleId) });
      if (
        mod === undefined ||
        !(await checkRegistryManagementRead(user?.id, mod.orgId, "modules", tokenOrgId, teamId ?? null))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const versions = sortModuleVersionsDescending(
        await db.query.registryModuleVersions.findMany({
          where: eq(registryModuleVersions.moduleId, moduleId),
          orderBy: [desc(registryModuleVersions.createdAt)],
        }),
      );
      return { data: versions.map(registryModuleVersionResource) };
    },
  )
  .post(
    "/api/v2/registry-modules/:module_id/versions",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const moduleId = params["module_id"] ?? "";
      const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, moduleId) });
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const data = payload["data"] as Record<string, unknown> | undefined;
      const attributes =
        typeof data?.["attributes"] === "object" && data["attributes"] !== null
          ? (data["attributes"] as Record<string, unknown>)
          : {};
      return createRegistryModuleVersion(mod, attributes, set);
    },
  )
  .post(
    "/api/v2/registry-modules/:module_id/versions/:version/test",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const target = await moduleTestTarget(params["module_id"] ?? "", params["version"] ?? "");
      if (
        target === undefined ||
        !(await checkOrganizationPermission(target.mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      if (
        target.version.status !== "ok" ||
        target.version.archivePath === null ||
        !(await Bun.file(target.version.archivePath).exists())
      ) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            { status: "422", title: "Unprocessable Entity", detail: "The module version has no published archive" },
          ],
        };
      }
      const configuration = moduleTestConfiguration(body);
      if ("error" in configuration) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: configuration.error }] };
      }
      const legacyRunId = newResourceId("legacy-module-test");
      let result: Awaited<ReturnType<typeof runModuleTest>>;
      try {
        result = await runModuleTest(
          target.version.id,
          target.version.archivePath,
          configuration,
          undefined,
          await moduleTestEnvironmentFactory(target.mod.id, target.mod.name, target.mod.orgId, legacyRunId),
        );
      } finally {
        await revokeWorkloadIdentityTokens(legacyRunId);
      }
      (set as { status: number }).status = 201;
      return { data: moduleTestResource(result, target.mod.id, target.version.version) };
    },
  )
  .get(
    "/api/v2/registry-modules/:module_id/versions/:version/test",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const target = await moduleTestTarget(params["module_id"] ?? "", params["version"] ?? "");
      if (
        target === undefined ||
        !(await checkOrganizationPermission(target.mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const result = await readModuleTestResult(target.version.id);
      if (result === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      return { data: moduleTestResource(result, target.mod.id, target.version.version) };
    },
  )
  .delete(
    "/api/v2/registry-module-versions/:version_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const versionId = params["version_id"] ?? "";
      const ver = await db.query.registryModuleVersions.findFirst({ where: eq(registryModuleVersions.id, versionId) });
      if (ver === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, ver.moduleId) });
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await db.delete(registryModuleVersions).where(eq(registryModuleVersions.id, versionId));
      if (ver.archivePath !== null) await rm(ver.archivePath, { force: true });
      (set as { status: number }).status = 204;
      return {};
    },
  )
  // --- Module Version Upload ---
  .put(
    "/api/v2/registry-module-versions/:version_id/upload",
    async ({ params, body, request, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const access = await resolveModuleVersionForManage(params["version_id"] ?? "", user?.id, tokenOrgId, teamId, set);
      if ("failure" in access) return access.failure;
      const { ver, mod } = access;
      if (mod.publishingMechanism !== "manual") {
        (set as { status: number }).status = 422;
        return {
          errors: [
            {
              status: "422",
              title: "Unprocessable Entity",
              detail: "VCS-backed module versions are ingested from their configured VCS connection",
            },
          ],
        };
      }
      if (ver.archivePath !== null) {
        (set as { status: number }).status = 409;
        return {
          errors: [{ status: "409", title: "Conflict", detail: "Module version content was already uploaded" }],
        };
      }
      const contentLength = Number(request.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > MAX_MODULE_ARCHIVE_BYTES) {
        (set as { status: number }).status = 413;
        return {
          errors: [{ status: "413", title: "Payload Too Large", detail: "Module archive exceeds the upload limit" }],
        };
      }
      const bytes = await uploadedBytes(body, request);
      if (bytes.byteLength > MAX_MODULE_ARCHIVE_BYTES) {
        (set as { status: number }).status = 413;
        return {
          errors: [{ status: "413", title: "Payload Too Large", detail: "Module archive exceeds the upload limit" }],
        };
      }
      return await ingestModuleVersionUpload(ver.id, mod.id, bytes, set);
    },
  )
  .patch(
    "/api/v2/registry-module-versions/:version_id",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const versionId = params["version_id"] ?? "";
      const ver = await db.query.registryModuleVersions.findFirst({ where: eq(registryModuleVersions.id, versionId) });
      if (ver === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, ver.moduleId) });
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }

      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const data = payload["data"] as Record<string, unknown> | undefined;
      const attributes: Record<string, unknown> = (data?.["attributes"] ?? {}) as Record<string, unknown>;

      if (typeof attributes["deprecated"] !== "boolean") {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: "deprecated must be a boolean" }] };
      }
      await db
        .update(registryModuleVersions)
        .set({ isDeprecated: attributes["deprecated"], updatedAt: Date.now() })
        .where(eq(registryModuleVersions.id, versionId));
      const updated = await db.query.registryModuleVersions.findFirst({
        where: eq(registryModuleVersions.id, versionId),
      });
      if (updated === undefined) throw new Error("Updated registry module version could not be loaded");
      return { data: registryModuleVersionResource(updated) };
    },
  )
  .delete(
    "/api/v2/registry-module-versions/:version_id/actions/revert-deprecation",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const versionId = params["version_id"] ?? "";
      const ver = await db.query.registryModuleVersions.findFirst({ where: eq(registryModuleVersions.id, versionId) });
      if (ver === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, ver.moduleId) });
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }

      await db
        .update(registryModuleVersions)
        .set({ isDeprecated: false, updatedAt: Date.now() })
        .where(eq(registryModuleVersions.id, versionId));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .post(
    "/api/v2/organizations/:org_name/tests/registry-modules/:registry_name/:namespace/:module_name/:provider/test-runs/configuration-versions",
    async ({ params, user, orgId: tokenOrgId, teamId, request, set }: ParamCtx): Promise<unknown> => {
      const mod = await findTestRunModule(params);
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      )
        return registryNotFound(set);
      const now = Date.now();
      const id = newResourceId("cv");
      await db
        .insert(moduleTestConfigurationVersions)
        .values({ id, moduleId: mod.id, archivePath: null, status: "pending", createdAt: now, uploadedAt: null });
      (set as { status: number }).status = 201;
      return {
        data: testConfigurationVersionResource(
          { id, moduleId: mod.id, archivePath: null, status: "pending", createdAt: now, uploadedAt: null },
          mod.id,
          request,
        ),
      };
    },
  )
  .put(
    "/api/v2/module-test-configuration-versions/:configuration_version_id/upload",
    async ({ params, body, request, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const access = await resolveTestConfigVersionForUpload(
        params["configuration_version_id"] ?? "",
        user?.id,
        tokenOrgId,
        teamId,
        request,
        set,
      );
      if ("failure" in access) return access.failure;
      const { configuration, mod } = access;
      const archive = await readAndValidateUploadArchive(body, request, set);
      if ("failure" in archive) return archive.failure;
      const stored = await claimAndStoreConfigArchive(configuration.id, archive.bytes);
      if ("alreadyUploaded" in stored) {
        (set as { status: number }).status = 409;
        return { errors: [{ status: "409", title: "Conflict", detail: "Configuration content was already uploaded" }] };
      }
      const updated = await db.query.moduleTestConfigurationVersions.findFirst({
        where: eq(moduleTestConfigurationVersions.id, configuration.id),
      });
      if (updated === undefined) return registryNotFound(set);
      (set as { status: number }).status = 200;
      return { data: testConfigurationVersionResource(updated, mod.id, request) };
    },
  )
  .post(
    "/api/v2/organizations/:org_name/tests/registry-modules/:registry_name/:namespace/:module_name/:provider/test-runs",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const resolved = await resolveTestRunModuleForWrite(params, user?.id, tokenOrgId, teamId, set);
      if ("failure" in resolved) return resolved.failure;
      const { mod } = resolved;
      const configuration = moduleTestConfiguration(body);
      if ("error" in configuration) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: configuration.error }] };
      }
      const { configurationVersionId } = parseTestRunConfigurationVersion(body);
      const selection = await selectTestRunArchive(mod.id, configurationVersionId, mod.orgId);
      if ("error" in selection) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: selection.error }] };
      }
      const now = Date.now();
      const id = newResourceId("trun");
      const runValues: typeof moduleTestRuns.$inferInsert = {
        id,
        moduleId: mod.id,
        versionId: selection.version.id,
        configurationVersionId: selection.moduleConfigurationVersionId,
        status: "queued",
        testStatus: null,
        testsPassed: null,
        testsFailed: null,
        testsErrored: null,
        testsSkipped: null,
        verbose: configuration.verbose,
        filters: [...configuration.filters],
        testDirectory: configuration.testDirectory,
        variables: configuration.variables.map((variable) => ({ ...variable })),
        source: "tfe-api",
        message: "Queued manually via the remote-workflow API",
        output: null,
        error: null,
        createdBy: user?.id ?? null,
        createdAt: now,
        updatedAt: now,
      };
      await db.insert(moduleTestRuns).values(runValues);
      await enqueueDurableJob(
        "module-test",
        { runId: id, organizationId: mod.orgId, jobClass: "plan", estimatedBytes: 16 * 1024 * 1024 },
        { dedupeKey: id },
      );
      const created = await db.query.moduleTestRuns.findFirst({ where: eq(moduleTestRuns.id, id) });
      if (created === undefined) throw new Error("Created module test run could not be loaded");
      (set as { status: number }).status = 201;
      return { data: testRunResource(created, mod.id, selection.version.version) };
    },
  )
  .get(
    "/api/v2/organizations/:org_name/tests/registry-modules/:registry_name/:namespace/:module_name/:provider/test-runs",
    async ({ params, request, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const mod = await findTestRunModule(params);
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      )
        return registryNotFound(set);
      const search = new URL(request.url).searchParams;
      const rawSources = search.get("filter[source]");
      const sources =
        rawSources === null || rawSources.trim() === ""
          ? []
          : rawSources
              .split(",")
              .map((source) => source.trim())
              .filter((source) => source !== "");
      const where =
        sources.length === 0
          ? eq(moduleTestRuns.moduleId, mod.id)
          : and(eq(moduleTestRuns.moduleId, mod.id), inArray(moduleTestRuns.source, sources));
      const { number, size } = pageRequest(request);
      const [rows, total] = await Promise.all([
        db.query.moduleTestRuns.findMany({
          where,
          orderBy: [desc(moduleTestRuns.createdAt)],
          limit: size,
          offset: (number - 1) * size,
        }),
        db.select({ total: count() }).from(moduleTestRuns).where(where),
      ]);
      const versions = await db.query.registryModuleVersions.findMany({
        where: eq(registryModuleVersions.moduleId, mod.id),
      });
      const versionById = new Map(versions.map((version) => [version.id, version.version]));
      return {
        data: rows.map((row) => testRunResource(row, mod.id, versionById.get(row.versionId) ?? row.versionId)),
        ...pagination(request, number, size, total[0]?.total ?? 0),
      };
    },
  )
  .get(
    "/api/v2/organizations/:org_name/tests/registry-modules/:registry_name/:namespace/:module_name/:provider/test-runs/:test_run_id",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const mod = await findTestRunModule(params);
      const run =
        mod === undefined
          ? undefined
          : await db.query.moduleTestRuns.findFirst({
              where: and(eq(moduleTestRuns.id, params["test_run_id"] ?? ""), eq(moduleTestRuns.moduleId, mod.id)),
            });
      if (
        mod === undefined ||
        run === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      )
        return registryNotFound(set);
      const version = await db.query.registryModuleVersions.findFirst({
        where: eq(registryModuleVersions.id, run.versionId),
      });
      return { data: testRunResource(run, mod.id, version?.version ?? run.versionId) };
    },
  )
  .post(
    "/api/v2/organizations/:org_name/tests/registry-modules/:registry_name/:namespace/:module_name/:provider/test-runs/:test_run_id/cancel",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const mod = await findTestRunModule(params);
      const run =
        mod === undefined
          ? undefined
          : await db.query.moduleTestRuns.findFirst({
              where: and(eq(moduleTestRuns.id, params["test_run_id"] ?? ""), eq(moduleTestRuns.moduleId, mod.id)),
            });
      if (
        mod === undefined ||
        run === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      )
        return registryNotFound(set);
      if (!(["queued", "pending", "running"] as string[]).includes(run.status)) {
        (set as { status: number }).status = 409;
        return { errors: [{ status: "409", title: "Conflict", detail: "Test was not running" }] };
      }
      const canceled = await db
        .update(moduleTestRuns)
        .set({ status: "canceled", updatedAt: Date.now(), message: "Canceled via the remote-workflow API" })
        .where(and(eq(moduleTestRuns.id, run.id), inArray(moduleTestRuns.status, ["queued", "pending", "running"])))
        .returning({ id: moduleTestRuns.id });
      if (canceled.length === 0) {
        (set as { status: number }).status = 409;
        return { errors: [{ status: "409", title: "Conflict", detail: "Test was not running" }] };
      }
      await cancelDurableJobs("module-test", run.id);
      (set as { status: number }).status = 202;
      return {};
    },
  )
  .post(
    "/api/v2/organizations/:org_name/tests/registry-modules/:registry_name/:namespace/:module_name/:provider/test-runs/:test_run_id/force-cancel",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const mod = await findTestRunModule(params);
      const run =
        mod === undefined
          ? undefined
          : await db.query.moduleTestRuns.findFirst({
              where: and(eq(moduleTestRuns.id, params["test_run_id"] ?? ""), eq(moduleTestRuns.moduleId, mod.id)),
            });
      if (
        mod === undefined ||
        run === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      )
        return registryNotFound(set);
      if (!(["queued", "pending", "running"] as string[]).includes(run.status)) {
        (set as { status: number }).status = 409;
        return { errors: [{ status: "409", title: "Conflict", detail: "Test was not running" }] };
      }
      const canceled = await db
        .update(moduleTestRuns)
        .set({ status: "canceled", updatedAt: Date.now(), message: "Force-canceled via the remote-workflow API" })
        .where(and(eq(moduleTestRuns.id, run.id), inArray(moduleTestRuns.status, ["queued", "pending", "running"])))
        .returning({ id: moduleTestRuns.id });
      if (canceled.length === 0) {
        (set as { status: number }).status = 409;
        return { errors: [{ status: "409", title: "Conflict", detail: "Test was not running" }] };
      }
      await cancelDurableJobs("module-test", run.id);
      (set as { status: number }).status = 202;
      return {};
    },
  )
  .get(
    "/api/v2/organizations/:org_name/tests/registry-modules/:registry_name/:namespace/:module_name/:provider/vars",
    async ({ params, request, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const mod = await findTestVarsModule(params);
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const page = pageRequest(request);
      const where = eq(testVariables.moduleId, mod.id);
      const [rows, counts] = await Promise.all([
        db.query.testVariables.findMany({
          where,
          orderBy: [asc(testVariables.key), asc(testVariables.id)],
          limit: page.size,
          offset: (page.number - 1) * page.size,
        }),
        db.select({ total: count() }).from(testVariables).where(where),
      ]);
      return {
        data: rows.map(testVariableResource),
        ...pagination(request, page.number, page.size, counts[0]?.total ?? 0),
      };
    },
  )
  .post(
    "/api/v2/organizations/:org_name/tests/registry-modules/:registry_name/:namespace/:module_name/:provider/vars",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const mod = await findTestVarsModule(params);
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const parsed = testVariableInput(body, true);
      if ("error" in parsed) return registryInvalid(set, parsed.error);
      const input = await testVariableFieldsForWrite(parsed);
      const id = newResourceId("var");
      const now = Date.now();
      const created = {
        id,
        moduleId: mod.id,
        key: input.key ?? "",
        value: input.value ?? "",
        sensitive: input.sensitive ?? false,
        hcl: input.hcl ?? false,
        category: input.category ?? "terraform",
        description: input.description ?? null,
        createdAt: now,
        updatedAt: now,
      };
      const [inserted] = await db
        .insert(testVariables)
        .values(created)
        .onConflictDoNothing()
        .returning({ id: testVariables.id });
      if (!inserted) return registryInvalid(set, "A test variable with this key already exists");
      (set as { status: number }).status = 201;
      return { data: testVariableResource(created) };
    },
  )
  .get(
    "/api/v2/organizations/:org_name/tests/registry-modules/:registry_name/:namespace/:module_name/:provider/vars/:variable_id",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const resolved = await resolveTestVariableForWrite(params, user?.id, tokenOrgId, teamId, set);
      if ("failure" in resolved) return resolved.failure;
      const { variable } = resolved;
      return { data: testVariableResource(variable) };
    },
  )
  .patch(
    "/api/v2/organizations/:org_name/tests/registry-modules/:registry_name/:namespace/:module_name/:provider/vars/:variable_id",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const resolved = await resolveTestVariableForWrite(params, user?.id, tokenOrgId, teamId, set);
      if ("failure" in resolved) return resolved.failure;
      const { variable } = resolved;
      const input = testVariableInput(body, false);
      if ("error" in input) return registryInvalid(set, input.error);
      if (input.key?.trim() === "") return registryInvalid(set, "key must not be empty");
      if (variable.sensitive && input.sensitive === false && input.value === undefined)
        return registryInvalid(set, "A replacement value is required to remove sensitivity");
      const fields = await testVariableFieldsForWrite(input, variable);
      // Encryption depends on the value and sensitivity we read. Reject a stale
      // PATCH, including two writers arriving in the same millisecond.
      const updatedAt = Math.max(Date.now(), variable.updatedAt + 1);
      try {
        const [updated] = await db
          .update(testVariables)
          .set({ ...fields, updatedAt })
          .where(
            and(
              eq(testVariables.id, variable.id),
              eq(testVariables.sensitive, variable.sensitive),
              eq(testVariables.updatedAt, variable.updatedAt),
            ),
          )
          .returning();
        if (updated !== undefined) return { data: testVariableResource(updated) };
        (set as { status: number }).status = 409;
        return { errors: [{ status: "409", title: "Conflict", detail: "Test variable changed. Refresh and retry." }] };
      } catch (error: unknown) {
        if (!isUniqueConstraintError(error)) throw error;
        return registryInvalid(set, "A test variable with this key already exists");
      }
    },
  )
  .delete(
    "/api/v2/organizations/:org_name/tests/registry-modules/:registry_name/:namespace/:module_name/:provider/vars/:variable_id",
    async ({
      params,
      user,
      orgId: tokenOrgId,
      teamId,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const resolved = await resolveTestVariableForWrite(params, user?.id, tokenOrgId, teamId, set);
      if ("failure" in resolved) return resolved.failure as { errors: { status: string; title: string }[] };
      const { variable } = resolved;
      await db.delete(testVariables).where(eq(testVariables.id, variable.id));
      (set as { status: number }).status = 204;
      return {};
    },
  )
  .post(
    "/api/v2/registry-module-versions/:version_id/actions/revoke",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const versionId = params["version_id"] ?? "";
      const ver = await db.query.registryModuleVersions.findFirst({ where: eq(registryModuleVersions.id, versionId) });
      if (ver === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, ver.moduleId) });
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }

      await db
        .update(registryModuleVersions)
        .set({ isRevoked: true, isDeprecated: true, updatedAt: Date.now() })
        .where(eq(registryModuleVersions.id, versionId));
      return {
        data: {
          id: versionId,
          type: "registry-module-versions",
          attributes: {
            version: ver.version,
            status: ver.status,
            deprecated: true,
            revoked: true,
          },
        },
      };
    },
  )
  .post(
    "/api/v2/registry-module-versions/:version_id/actions/revert-revocation",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const versionId = params["version_id"] ?? "";
      const ver = await db.query.registryModuleVersions.findFirst({ where: eq(registryModuleVersions.id, versionId) });
      if (ver === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, ver.moduleId) });
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }

      await db
        .update(registryModuleVersions)
        .set({ isRevoked: false, isDeprecated: true, updatedAt: Date.now() })
        .where(eq(registryModuleVersions.id, versionId));
      return {
        data: {
          id: versionId,
          type: "registry-module-versions",
          attributes: {
            version: ver.version,
            status: ver.status,
            deprecated: true,
            revoked: false,
          },
        },
      };
    },
  )
  .get(
    "/api/v2/registry-modules/:module_id/:namespace/:name/:provider/test-configuration",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      if (params["module_id"] !== "private") return registryNotFound(set);
      const org = await cachedOrgByName(params["namespace"] ?? "");
      const mod =
        org === undefined
          ? undefined
          : await db.query.registryModules.findFirst({
              where: and(
                eq(registryModules.orgId, org.id),
                eq(registryModules.namespace, params["namespace"] ?? ""),
                eq(registryModules.name, params["name"] ?? ""),
                eq(registryModules.provider, params["provider"] ?? ""),
              ),
            });
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      )
        return registryNotFound(set);
      const configuration = await db.query.moduleTestConfigurations.findFirst({
        where: eq(moduleTestConfigurations.moduleId, mod.id),
      });
      if (configuration === undefined) return registryNotFound(set);
      return {
        data: testConfigurationResource(
          configuration,
          mod.id,
          `/api/v2/registry-modules/private/${encodeURIComponent(mod.namespace)}/${encodeURIComponent(mod.name)}/${encodeURIComponent(mod.provider)}/test-configuration`,
        ),
      };
    },
  )
  .patch(
    "/api/v2/registry-modules/:module_id/:namespace/:name/:provider/test-configuration",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const resolved = await resolveTestConfigModule(params, user?.id, tokenOrgId, teamId, set);
      if ("failure" in resolved) return resolved.failure;
      const { mod } = resolved;
      const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const data = payload["data"] as Record<string, unknown> | undefined;
      const attrs = (data?.["attributes"] as Record<string, unknown>) ?? {};
      const legacyProviderUrl = typeof attrs["oidc-provider-url"] === "string" ? attrs["oidc-provider-url"] : null;
      const existing = await db.query.moduleTestConfigurations.findFirst({
        where: eq(moduleTestConfigurations.moduleId, mod.id),
      });
      const basics = resolveTestConfigBasics(attrs, existing, legacyProviderUrl);
      if ("error" in basics) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: basics.error }] };
      }
      const configResult = resolveTestConfigConfiguration(
        basics.oidcEnabled,
        basics.oidcProvider,
        basics.rawConfiguration,
        existing?.oidcConfiguration,
      );
      if ("error" in configResult) {
        (set as { status: number }).status = 422;
        return { errors: [{ status: "422", title: "Unprocessable Entity", detail: configResult.error }] };
      }
      const { id, oidcEnabled, oidcProvider } = basics;
      const { configuration: oidcConfiguration } = configResult;
      const updatedAt = Date.now();
      if (existing !== undefined) {
        await db
          .update(moduleTestConfigurations)
          .set({
            oidcEnabled,
            oidcProvider,
            oidcConfiguration,
            oidcProviderUrl: legacyProviderUrl ?? existing.oidcProviderUrl,
            updatedAt,
          })
          .where(eq(moduleTestConfigurations.id, id));
      } else {
        await db.insert(moduleTestConfigurations).values({
          id,
          moduleId: mod.id,
          oidcEnabled,
          oidcProvider,
          oidcConfiguration,
          oidcProviderUrl: legacyProviderUrl,
          updatedAt,
        });
      }
      const configuration = await db.query.moduleTestConfigurations.findFirst({
        where: eq(moduleTestConfigurations.id, id),
      });
      if (configuration === undefined) throw new Error("Updated test configuration could not be loaded");
      return {
        data: testConfigurationResource(
          configuration,
          mod.id,
          `/api/v2/registry-modules/private/${encodeURIComponent(mod.namespace)}/${encodeURIComponent(mod.name)}/${encodeURIComponent(mod.provider)}/test-configuration`,
        ),
      };
    },
  )
  .post(
    "/api/v2/registry-modules/:module_id/versions/:version/actions/test",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const modId = params["module_id"] ?? "";
      const versionStr = params["version"] ?? "";
      const ver = await db.query.registryModuleVersions.findFirst({
        where: and(eq(registryModuleVersions.moduleId, modId), eq(registryModuleVersions.version, versionStr)),
      });
      if (ver === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, modId) });
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }

      if (ver.status !== "ok" || ver.archivePath === null || !(await Bun.file(ver.archivePath).exists())) {
        (set as { status: number }).status = 422;
        return {
          errors: [
            { status: "422", title: "Unprocessable Entity", detail: "The module version has no published archive" },
          ],
        };
      }
      const legacyRunId = newResourceId("legacy-module-test");
      let result: Awaited<ReturnType<typeof runModuleTest>>;
      try {
        result = await runModuleTest(
          ver.id,
          ver.archivePath,
          {
            verbose: false,
            filters: [],
            testDirectory: "tests",
            variables: [],
          },
          undefined,
          await moduleTestEnvironmentFactory(mod.id, mod.name, mod.orgId, legacyRunId),
        );
      } finally {
        await revokeWorkloadIdentityTokens(legacyRunId);
      }
      (set as { status: number }).status = 201;
      return { data: moduleTestResource(result, mod.id, ver.version) };
    },
  )
  .get(
    "/api/v2/registry-modules/:module_id/versions/:version/tests",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const modId = params["module_id"] ?? "";
      const versionStr = params["version"] ?? "";
      const ver = await db.query.registryModuleVersions.findFirst({
        where: and(eq(registryModuleVersions.moduleId, modId), eq(registryModuleVersions.version, versionStr)),
      });
      if (ver === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const mod = await db.query.registryModules.findFirst({ where: eq(registryModules.id, modId) });
      if (
        mod === undefined ||
        !(await checkOrganizationPermission(mod.orgId, user?.id, tokenOrgId, teamId ?? null, "manage-modules"))
      ) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }

      const [latest, tests] = await Promise.all([
        readModuleTestResult(ver.id),
        db.query.moduleTestResults.findMany({ where: eq(moduleTestResults.versionId, ver.id) }),
      ]);
      return {
        data: [
          ...(latest === undefined ? [] : [moduleTestResource(latest, mod.id, ver.version)]),
          ...tests.map((t) => ({
            id: t.id,
            type: "module-tests",
            attributes: { status: t.status, output: t.output },
          })),
        ],
      };
    },
  );
