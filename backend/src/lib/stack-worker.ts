import { fetchAzureDevOpsSubmoduleArchive } from "./ado-submodules";
import { stackPolicyExecutionError } from "./stack-policy-gate";
import { newResourceId } from "./resource-id";
import { createHash } from "node:crypto";
import { cp, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile, rename, copyFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "bun";
import { and, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { envFlag } from "./env";
import { db } from "../db";
import {
  githubAppInstallations,
  oauthClients,
  oauthTokens,
  adminGeneralSettings,
  stackAgentJobs,
  durableJobs,
  stackRecords,
  stackStateLocks,
  stacks,
} from "../db/schema";
import { getGitHubAppAccessToken } from "./webhooks";
import { getGitHubAppRuntimeConfiguration } from "./github-app-config";
import { decryptSecret } from "./secrets";
import { fetchResolvedExternalUrl, resolveExternalUrl } from "./url-safety";
import { validateExternalUrl, type DeepReadonly } from "./utils";
import { ensureBinary } from "../binaryManager";
import { extractValidatedModuleArchive } from "./registry-module-archive";
import { enqueueDurableJob, type DurableJobContext } from "./durable-jobs";
import { runBoundedProcess } from "./bounded-process";
import { gitExtraHeaderConfigKey } from "./vcs-credential-scope";
import {
  azureDevOpsOrganization,
  fetchAzureDevOpsArchive,
  fetchAzureDevOpsDefaultBranch,
  fetchAzureDevOpsLatestCommit,
  type AzureDevOpsCredentials,
} from "./azure-devops";
import { RunSandbox, removeSandboxWorkDir, runSandboxRequired } from "./sandbox";
import {
  captureProcessOutput,
  processOutputContainsWord,
  processOutputPreview,
  writeProcessOutputFile,
  type CapturedProcessOutput,
  type ProcessOutputPart,
} from "./process-output";

const STACK_STORAGE_DIR = join(process.env["STORAGE_DIR"] ?? join(import.meta.dir, "../../storage"), "stacks");
const MAX_STACK_ARCHIVE_BYTES = 100 * 1024 * 1024;
const STACK_STATE_LOCK_LEASE_MS = 60_000;
type Job = DeepReadonly<typeof durableJobs.$inferSelect>;
type Stack = DeepReadonly<typeof stacks.$inferSelect>;

export function isStackStoragePath(path: string): boolean {
  const root = resolve(STACK_STORAGE_DIR);
  const target = resolve(path);
  return target === root || target.startsWith(`${root}/`);
}

type SourceCredentials = Readonly<{
  provider: string;
  apiUrl: string | null;
  httpUrl: string | null;
  token: string | null;
  adoOrgName?: string | null;
}>;

function timeoutSeconds(value: unknown, fallback: number): number {
  if (typeof value === "number")
    return Number.isFinite(value) && value > 0 ? Math.min(86_400, Math.max(60, Math.floor(value))) : fallback;
  const match = typeof value === "string" ? /^(\d+(?:\.\d+)?)(s|m|h|d)?$/.exec(value.trim().toLowerCase()) : null;
  if (match === null) return fallback;
  const amount = Number(match[1]);
  const multiplier = match[2] === "m" ? 60 : match[2] === "h" ? 3_600 : match[2] === "d" ? 86_400 : 1;
  return Number.isFinite(amount) && amount > 0
    ? Math.min(86_400, Math.max(60, Math.floor(amount * multiplier)))
    : fallback;
}

async function stackExecutionTimeoutMs(operation: "plan" | "apply"): Promise<number> {
  const settings = await db.query.adminGeneralSettings.findFirst({
    where: eq(adminGeneralSettings.id, "general"),
    columns: { planTimeout: true, applyTimeout: true },
  });
  const raw = operation === "plan" ? settings?.planTimeout : settings?.applyTimeout;
  return timeoutSeconds(raw, operation === "plan" ? 7_200 : 86_400) * 1_000;
}

function payloadId(job: Job, key: string): string {
  const value = job.payload[key];
  if (typeof value !== "string" || value === "") throw new Error(`stack-configuration job is missing ${key}`);
  return value;
}

async function credentialsFor(stack: Stack): Promise<SourceCredentials> {
  if (stack.vcsOAuthTokenId !== null) {
    const token = await db.query.oauthTokens.findFirst({ where: eq(oauthTokens.id, stack.vcsOAuthTokenId) });
    if (token === undefined) throw new Error("The Stack VCS OAuth token is unavailable");
    const client = await db.query.oauthClients.findFirst({
      where: and(eq(oauthClients.id, token.oauthClientId), eq(oauthClients.orgId, stack.orgId)),
    });
    if (client === undefined) throw new Error("The Stack VCS connection is unavailable");
    return {
      provider: client.serviceProvider,
      adoOrgName: client.adoOrgName,
      apiUrl: client.apiUrl,
      httpUrl: client.httpUrl,
      token: await decryptSecret(token.token),
    };
  }
  if (stack.vcsGhaInstallationId !== null) {
    const installation = await db.query.githubAppInstallations.findFirst({
      where: and(
        eq(githubAppInstallations.id, stack.vcsGhaInstallationId),
        eq(githubAppInstallations.orgId, stack.orgId),
      ),
    });
    if (installation === undefined) throw new Error("The Stack GitHub App installation is unavailable");
    const token = await getGitHubAppAccessToken(installation.installationId);
    if (token === null) throw new Error("The Stack GitHub App could not authenticate");
    const configuration = await getGitHubAppRuntimeConfiguration();
    if (configuration === null) throw new Error("The Stack GitHub App configuration is invalid");
    return {
      provider: stack.vcsServiceProvider ?? "github",
      apiUrl: configuration.apiUrl,
      httpUrl: configuration.httpUrl,
      token,
    };
  }
  return { provider: stack.vcsServiceProvider ?? "github", apiUrl: null, httpUrl: null, token: null };
}

function providerFamily(provider: string): "github" | "gitlab" | "ado" {
  if (provider === "github" || provider === "github_enterprise") return "github";
  if (
    provider === "gitlab_hosted" ||
    provider === "gitlab_community_edition" ||
    provider === "gitlab_enterprise_edition" ||
    provider === "gitlab" ||
    provider === "gitlab_ce" ||
    provider === "gitlab_ee"
  )
    return "gitlab";
  return "ado";
}

function checkedUrl(value: string): string {
  const reason = validateExternalUrl(value, envFlag("TERRENCE_ALLOW_PRIVATE_VCS_URLS"));
  if (reason !== null) throw new Error(`The Stack VCS URL is unsafe: ${reason}`);
  return value;
}

async function fetchArchive(
  url: string,
  headers: Readonly<Record<string, string>>,
  signal: Readonly<AbortSignal>,
): Promise<Response> {
  const allowPrivate = envFlag("TERRENCE_ALLOW_PRIVATE_VCS_URLS");
  let nextUrl = url;
  let requestHeaders: Readonly<Record<string, string>> = headers;
  for (let redirect = 0; redirect <= 5; redirect += 1) {
    const resolved = await resolveExternalUrl(nextUrl, allowPrivate);
    if ("error" in resolved) throw new Error(`The Stack VCS URL is unsafe: ${resolved.error}`);
    const response = await fetchResolvedExternalUrl(resolved.target, {
      method: "GET",
      headers: requestHeaders,
      timeoutMs: 30_000,
      maxResponseBytes: MAX_STACK_ARCHIVE_BYTES,
      signal,
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (location === null || location === "")
      throw new Error(`The Stack source download redirected without a location (HTTP ${response.status})`);
    try {
      const redirected = new URL(location, nextUrl);
      if (redirected.origin !== new URL(nextUrl).origin) {
        const withoutAuthorization = { ...requestHeaders };
        delete withoutAuthorization["Authorization"];
        requestHeaders = withoutAuthorization;
      }
      nextUrl = redirected.toString();
    } catch {
      throw new Error("The Stack source download returned an invalid redirect location");
    }
  }
  throw new Error("The Stack source download exceeded the redirect limit");
}

async function writeResponseArchive(
  response: DeepReadonly<Response>,
  destination: string,
  signal: Readonly<AbortSignal>,
): Promise<void> {
  if (!response.ok || response.body === null)
    throw new Error(`The Stack source download failed with HTTP ${response.status}`);
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_STACK_ARCHIVE_BYTES)
    throw new Error("The Stack source download is too large");
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const file = Bun.file(temporary);
  const writer = file.writer();
  let total = 0;
  try {
    const reader = response.body.getReader();
    while (true) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > MAX_STACK_ARCHIVE_BYTES) throw new Error("The Stack source download is too large");
      await writer.write(next.value);
    }
    await writer.end();
    await rename(temporary, destination);
  } finally {
    try {
      await writer.end();
    } catch {
      /* already closed */
    }
    await rm(temporary, { force: true });
  }
}

async function fetchHttpArchive(stack: Stack, destination: string, signal: Readonly<AbortSignal>): Promise<void> {
  const credentials = await credentialsFor(stack);
  const identifier = stack.vcsIdentifier ?? "";
  if (identifier === "") throw new Error("The Stack VCS repository identifier is empty");
  const branch = stack.vcsBranch ?? "main";
  const family = providerFamily(credentials.provider);
  const api = credentials.apiUrl?.replace(/\/$/, "");
  const url =
    family === "github"
      ? `${api ?? "https://api.github.com"}/repos/${identifier.split("/").map(encodeURIComponent).join("/")}/tarball/${encodeURIComponent(branch)}`
      : `${api ?? "https://gitlab.com/api/v4"}/projects/${encodeURIComponent(identifier)}/repository/archive.tar.gz?sha=${encodeURIComponent(branch)}`;
  const headers: Record<string, string> = { "User-Agent": "Terrence", Accept: "application/octet-stream" };
  if (credentials.token !== null) headers["Authorization"] = `Bearer ${credentials.token}`;
  await writeResponseArchive(await fetchArchive(url, headers, signal), destination, signal);
}

async function fetchGitArchive(stack: Stack, destination: string, signal: Readonly<AbortSignal>): Promise<void> {
  const credentials = await credentialsFor(stack);
  const family = providerFamily(credentials.provider);
  const repository =
    stack.vcsRepositoryHttpUrl ??
    `https://${family === "ado" ? "dev.azure.com" : family === "gitlab" ? "gitlab.com" : "github.com"}/${stack.vcsIdentifier ?? ""}.git`;
  const url = checkedUrl(repository);
  if (new URL(url).protocol !== "https:") throw new Error("The Stack VCS repository URL must use HTTPS");
  const staging = await mkdtemp(join(tmpdir(), "terrence-stack-git-"));
  const cloneDirectory = join(staging, "repo");
  const branch = stack.vcsBranch;
  const args = [
    "git",
    "clone",
    "--depth=1",
    "--no-tags",
    ...(branch === null ? [] : ["--branch", branch]),
    url,
    cloneDirectory,
  ];
  const env: Record<string, string> = { PATH: process.env["PATH"] ?? "", GIT_TERMINAL_PROMPT: "0" };
  if (credentials.token !== null) {
    const auth =
      family === "ado"
        ? `Basic ${Buffer.from(`:${credentials.token}`).toString("base64")}`
        : `Bearer ${credentials.token}`;
    const configKey = gitExtraHeaderConfigKey(
      credentials.provider,
      credentials.apiUrl,
      credentials.httpUrl,
      credentials.adoOrgName,
    );
    if (configKey === null) throw new Error("The Stack VCS credential origin is unavailable");
    env["GIT_CONFIG_COUNT"] = "1";
    env["GIT_CONFIG_KEY_0"] = configKey;
    env["GIT_CONFIG_VALUE_0"] = `Authorization: ${auth}`;
  }
  try {
    await runBoundedProcess(args, {
      signal,
      timeoutMs: 120_000,
      maxStdoutBytes: 64 * 1024,
      maxStderrBytes: 256 * 1024,
      env,
    });
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await runBoundedProcess(["tar", "-czf", destination, "--exclude=.git", "-C", cloneDirectory, "."], {
      signal,
      timeoutMs: 120_000,
      maxStdoutBytes: 64 * 1024,
      maxStderrBytes: 256 * 1024,
    });
    if ((await stat(destination)).size > MAX_STACK_ARCHIVE_BYTES)
      throw new Error("The Stack source archive is too large");
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function fetchAzureStackArchive(
  stack: Stack,
  source: SourceCredentials,
  destination: string,
  signal: Readonly<AbortSignal>,
): Promise<void> {
  const organization = azureDevOpsOrganization(source.adoOrgName);
  if (organization === undefined || source.token === null)
    throw new Error("The Stack Azure DevOps credentials are unavailable");
  const credentials: AzureDevOpsCredentials = {
    organization,
    token: source.token,
    apiUrl: source.apiUrl,
    httpUrl: source.httpUrl,
  };
  const identifier = stack.vcsIdentifier ?? "";
  const branch =
    stack.vcsBranch === null || stack.vcsBranch === ""
      ? await fetchAzureDevOpsDefaultBranch(credentials, identifier)
      : stack.vcsBranch;
  if (branch === undefined) throw new Error("The Stack Azure DevOps default branch is unavailable");
  signal.throwIfAborted();
  const commit = await fetchAzureDevOpsLatestCommit(credentials, identifier, branch);
  if (commit === undefined) throw new Error("The Stack Azure DevOps branch has no resolvable commit");
  const archive = await (stack.vcsIngressSubmodules ? fetchAzureDevOpsSubmoduleArchive : fetchAzureDevOpsArchive)(
    credentials,
    identifier,
    commit,
    {},
    signal,
  );
  signal.throwIfAborted();
  await writeResponseArchive(new Response(Buffer.from(archive)), destination, signal);
}

async function fetchStackArchive(stack: Stack, destination: string, signal: Readonly<AbortSignal>): Promise<boolean> {
  const credentials = await credentialsFor(stack);
  if (credentials.provider === "ado_services") {
    // PATs never enter Git's redirect/submodule transports or a caller-provided clone URL.
    await fetchAzureStackArchive(stack, credentials, destination, signal);
    return true;
  }
  if (stack.vcsIngressSubmodules) throw new Error("Submodule ingress requires Azure DevOps Services");
  const family = providerFamily(stack.vcsServiceProvider ?? "github");
  let httpError: unknown;
  if (family === "github" || family === "gitlab") {
    try {
      await fetchHttpArchive(stack, destination, signal);
      return false;
    } catch (error: unknown) {
      signal.throwIfAborted();
      if (stack.vcsRepositoryHttpUrl === null) throw error;
      httpError = error;
    }
  }
  try {
    await fetchGitArchive(stack, destination, signal);
    return false;
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    const cause = httpError instanceof Error ? ` (archive download failed first: ${httpError.message})` : "";
    throw new Error(`${detail}${cause}`);
  }
}

async function findArchiveRoot(directory: string): Promise<string> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile());
  const dirs = entries.filter((entry) => entry.isDirectory());
  return files.length === 0 && dirs.length === 1 && dirs[0] !== undefined ? join(directory, dirs[0].name) : directory;
}

async function walk(directory: string): Promise<string[]> {
  const output: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) output.push(path, ...(await walk(path)));
  }
  return output;
}

type StackComponent = Readonly<{
  name: string;
  directory: string;
  source: string | null;
  dependsOn: readonly string[];
}>;
type StackDeployment = Readonly<{ name: string; destroy: boolean }>;
type PreparedDeployment = Readonly<{
  rootlessArchive?: boolean;
  name: string;
  destroy: boolean;
  components: readonly StoredComponent[];
  archivePath: string;
}>;
type StackExecutionResult = Readonly<{
  hasChanges: boolean;
  deferredChanges: boolean;
  output: string;
  statePath: string | null;
}>;

async function hasTerraformFiles(directory: string): Promise<boolean> {
  return (await readdir(directory, { withFileTypes: true })).some(
    (entry) => entry.isFile() && (entry.name.endsWith(".tf") || entry.name.endsWith(".tf.json")),
  );
}

function componentFromBlock(root: string, directory: string, block: readonly string[]): StackComponent | undefined {
  const name = block[1];
  if (typeof name !== "string") return undefined;
  const body = block[2] ?? "";
  const sourceMatch = /\bsource\s*=\s*"([^"]+)"/.exec(body);
  const source = sourceMatch?.[1] ?? null;
  const dependencyMatch = /\bdepends[_-]on\s*=\s*\[([^\]]*)\]/.exec(body);
  const dependsOn =
    dependencyMatch === null
      ? []
      : [...(dependencyMatch[1] ?? "").matchAll(/"([^"]+)"|\bcomponent\.([A-Za-z0-9_-]+)/g)].flatMap(
          (match): string[] => {
            const dependency = match[1] ?? match[2];
            return typeof dependency === "string" ? [dependency.replace(/^component\./, "")] : [];
          },
        );
  const candidate = source !== null && source.startsWith(".") ? resolve(directory, source) : directory;
  const relativeCandidate = relative(root, candidate);
  const insideRoot =
    relativeCandidate === "" || (!relativeCandidate.startsWith("..") && !relativeCandidate.startsWith("/"));
  return { name, directory: insideRoot ? candidate : directory, source, dependsOn };
}

async function componentsFromFile(
  root: string,
  directory: string,
  componentFile: Readonly<{ name: string }>,
  terraformFiles: boolean,
): Promise<readonly StackComponent[]> {
  const content = await readFile(join(directory, componentFile.name), "utf8");
  const blocks = [...content.matchAll(/\bcomponent\s+"([^"]+)"\s*\{([\s\S]*?)(?=\n\s*component\s+"|$)/g)];
  const components = blocks.flatMap((block): StackComponent[] => {
    const component = componentFromBlock(root, directory, block);
    return component === undefined ? [] : [component];
  });
  if (blocks.length === 0 && terraformFiles) {
    return [{ name: componentFile.name.replace(/\.tfcomponent\.hcl$/, ""), directory, source: null, dependsOn: [] }];
  }
  return components;
}

async function componentsInDirectory(root: string, directory: string): Promise<readonly StackComponent[]> {
  const files = await readdir(directory, { withFileTypes: true });
  const componentFiles = files.filter((entry) => entry.isFile() && entry.name.endsWith(".tfcomponent.hcl"));
  const terraformFiles = files.some(
    (entry) => entry.isFile() && (entry.name.endsWith(".tf") || entry.name.endsWith(".tf.json")),
  );
  if (componentFiles.length === 0 && !terraformFiles) return [];
  const components: StackComponent[] = [];
  for (const componentFile of componentFiles) {
    components.push(...(await componentsFromFile(root, directory, componentFile, terraformFiles)));
  }
  if (componentFiles.length === 0) {
    components.push({
      name: directory === root ? "root" : directory.slice(root.length + 1),
      directory,
      source: null,
      dependsOn: [],
    });
  }
  return components;
}

async function componentDirectories(root: string): Promise<readonly StackComponent[]> {
  const directories = [root, ...(await walk(root))];
  const result: StackComponent[] = [];
  const seen = new Set<string>();
  const add = (component: StackComponent): void => {
    const key = `${component.name}|${component.directory}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push(component);
  };
  for (const directory of directories) {
    for (const component of await componentsInDirectory(root, directory)) add(component);
  }
  return result.length === 0 ? [{ name: "root", directory: root, source: null, dependsOn: [] }] : result;
}

function orderComponents(components: readonly StackComponent[]): readonly StackComponent[] {
  const duplicate = components.find(
    (component, index) => components.findIndex((other) => other.name === component.name) !== index,
  );
  if (duplicate !== undefined)
    throw new Error(`Stack configuration declares component ${duplicate.name} more than once`);
  const byName = new Map(components.map((component) => [component.name, component]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const ordered: StackComponent[] = [];
  const visit = (name: string, owner = name): void => {
    const component = byName.get(name);
    if (component === undefined) throw new Error(`Component ${owner} depends on missing component ${name}`);
    if (visiting.has(name)) throw new Error(`Stack component dependency cycle includes ${name}`);
    if (visited.has(name)) return;
    visiting.add(name);
    for (const dependency of component.dependsOn) visit(dependency, name);
    visiting.delete(name);
    visited.add(name);
    ordered.push(component);
  };
  for (const component of components) visit(component.name);
  return ordered;
}

async function deploymentDefinitions(root: string): Promise<readonly StackDeployment[]> {
  const definitions = new Map<string, StackDeployment>();
  for (const directory of [root, ...(await walk(root))]) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".tfdeploy.hcl")) continue;
      const content = await readFile(join(directory, entry.name), "utf8");
      const blocks = [...content.matchAll(/\bdeployment\s+"([^"]+)"\s*\{([\s\S]*?)(?=\n\s*deployment\s+"|$)/g)];
      for (const block of blocks) {
        const name = block[1];
        if (typeof name === "string")
          definitions.set(name, { name, destroy: /\bdestroy\s*=\s*true\b/.test(block[2] ?? "") });
      }
    }
  }
  return definitions.size === 0 ? [{ name: "default", destroy: false }] : [...definitions.values()];
}

async function command(
  args: readonly string[],
  cwd: string,
  sandbox: DeepReadonly<RunSandbox> | null,
  heartbeat: (() => Promise<boolean>) | undefined,
  outputDirectory: string,
  signal: Readonly<AbortSignal>,
): Promise<Readonly<{ code: number; output: string; capturedOutput: CapturedProcessOutput; heartbeatLost: boolean }>> {
  const env = { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", LANG: "C" };
  const operation = args[1] === "apply" ? "apply" : "plan";
  const timeoutMs = await stackExecutionTimeoutMs(operation);
  const child =
    sandbox === null
      ? spawn([...args], { cwd, env, stdout: "pipe", stderr: "pipe", detached: true } as never)
      : sandbox.spawn([...args], { cwd, env });
  let heartbeatLost = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const interval =
    heartbeat === undefined
      ? undefined
      : setInterval((): void => {
          void heartbeat()
            .then((owned): void => {
              if (!owned) {
                heartbeatLost = true;
                try {
                  if ((child as unknown as { pid?: number }).pid)
                    process.kill(-(child as unknown as { pid: number }).pid, "SIGTERM");
                  else child.kill();
                } catch {
                  try {
                    child.kill();
                  } catch {}
                }
              }
            })
            .catch((): void => {
              heartbeatLost = true;
              try {
                if ((child as unknown as { pid?: number }).pid)
                  process.kill(-(child as unknown as { pid: number }).pid, "SIGTERM");
                else child.kill();
              } catch {
                try {
                  child.kill();
                } catch {}
              }
            });
        }, 10_000);
  const onAbort = (): void => {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already exited */
    }
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  const outputPromise = captureProcessOutput(child.stdout, child.stderr, outputDirectory, `stack-${operation}`, {
    signal,
  });
  const completed = Promise.all([child.exited, outputPromise]);
  const timeout = new Promise<never>((_, reject): void => {
    timer = setTimeout((): void => {
      timedOut = true;
      try {
        if ((child as unknown as { pid?: number }).pid)
          process.kill(-(child as unknown as { pid: number }).pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      reject(new Error(`Stack ${operation} process timed out after ${String(timeoutMs)} ms`));
    }, timeoutMs);
  });
  try {
    const [code, capturedOutput] = await Promise.race([completed, timeout]);
    return { code, output: processOutputPreview(capturedOutput), capturedOutput, heartbeatLost };
  } catch (error: unknown) {
    try {
      if ((child as unknown as { pid?: number }).pid)
        process.kill(-(child as unknown as { pid: number }).pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
    if (!timedOut) {
      await Promise.allSettled([child.exited, outputPromise]);
      throw error;
    }
    await Promise.allSettled([child.exited, outputPromise]);
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (interval !== undefined) clearInterval(interval);
    signal.removeEventListener("abort", onAbort);
  }
}

function stateFilePath(stackId: string, deployment: string): string {
  const safe = `${stackId}-${deployment}`.replace(/[^A-Za-z0-9_.-]+/g, "_");
  const digest = createHash("sha256").update(`${stackId}\0${deployment}`).digest("hex").slice(0, 12);
  return join(STACK_STORAGE_DIR, "states", `${safe}-${digest}.tfstate`);
}

function stateSnapshotPath(stackId: string, deployment: string, recordId: string): string {
  const safe = `${stackId}-${deployment}`.replace(/[^A-Za-z0-9_.-]+/g, "_");
  const digest = createHash("sha256").update(`${stackId}\0${deployment}`).digest("hex").slice(0, 12);
  return join(STACK_STORAGE_DIR, "states", `${safe}-${digest}`, `${recordId}.tfstate`);
}

export function isCurrentStackStateRecord(
  record: Readonly<{ status: string; payload?: Readonly<Record<string, unknown>> | null }>,
): boolean {
  // status is the canonical marker. The payload check keeps recovery safe for
  // rows written by older versions that could leave status=current alongside
  // an explicit is-current=false compatibility flag.
  return record.status === "current" && record.payload?.["is-current"] !== false;
}

async function assertStateLockOwnership(
  stackId: string,
  deployment: string,
  runId: string,
  fencingToken: number | undefined,
): Promise<void> {
  if (fencingToken !== undefined && !(await refreshStackStateLock(stackId, deployment, runId, fencingToken))) {
    throw new Error("Stack state lock ownership was lost before state publication");
  }
}

async function publishStatePayload(path: string, temporary: string, statePayload: string | null): Promise<boolean> {
  if (statePayload !== null) {
    try {
      JSON.parse(statePayload);
      await writeFile(temporary, statePayload, { mode: 0o600 });
      return true;
    } catch {
      await rm(temporary, { force: true });
    }
  }
  if (!(await Bun.file(path).exists())) {
    await writeFile(
      temporary,
      JSON.stringify({
        version: 4,
        terraform_version: "",
        serial: 0,
        lineage: crypto.randomUUID(),
        outputs: {},
        resources: [],
      }),
      { mode: 0o600 },
    );
    return true;
  }
  return false;
}

async function publishStateSnapshot(
  path: string,
  snapshotPath: string,
  stackId: string,
  deployment: string,
  runId: string,
  fencingToken: number | undefined,
): Promise<void> {
  await mkdir(dirname(snapshotPath), { recursive: true, mode: 0o700 });
  const snapshotTemporary = `${snapshotPath}.${crypto.randomUUID()}.tmp`;
  try {
    await assertStateLockOwnership(stackId, deployment, runId, fencingToken);
    await copyFile(path, snapshotTemporary);
    await chmod(snapshotTemporary, 0o600);
    await assertStateLockOwnership(stackId, deployment, runId, fencingToken);
    await rename(snapshotTemporary, snapshotPath);
  } catch (error: unknown) {
    await rm(snapshotTemporary, { force: true });
    throw error;
  }
}

async function recordStatePublication(
  stackId: string,
  deployment: string,
  runId: string,
  recordId: string,
  snapshotPath: string,
  fencingToken: number | undefined,
): Promise<void> {
  await db.transaction(async (tx): Promise<void> => {
    if (fencingToken !== undefined) {
      const now = Date.now();
      const renewed = await tx
        .update(stackStateLocks)
        .set({ leaseExpiresAt: now + STACK_STATE_LOCK_LEASE_MS, updatedAt: now })
        .where(
          and(
            eq(stackStateLocks.stackId, stackId),
            eq(stackStateLocks.deployment, deployment),
            eq(stackStateLocks.runId, runId),
            gt(stackStateLocks.leaseExpiresAt, now),
            eq(stackStateLocks.fencingToken, fencingToken),
          ),
        )
        .returning({ id: stackStateLocks.id });
      if (renewed.length === 0) throw new Error("Stack state lock ownership was lost during state publication");
    }
    const existing = await tx.query.stackRecords.findMany({
      where: and(
        eq(stackRecords.stackId, stackId),
        eq(stackRecords.recordType, "stack-states"),
        eq(stackRecords.name, deployment),
      ),
    });
    const currentRecords = existing.filter((record) => record.status === "current");
    const now = Date.now();
    for (const record of currentRecords) {
      await tx
        .update(stackRecords)
        .set({
          status: "superseded",
          payload: { ...(record.payload ?? {}), "is-current": false },
          updatedAt: now,
        })
        .where(and(eq(stackRecords.id, record.id), eq(stackRecords.status, "current")));
    }
    await tx.insert(stackRecords).values({
      id: recordId,
      stackId,
      parentId: runId,
      recordType: "stack-states",
      name: deployment,
      status: "current",
      payload: {
        generation: existing.length + 1,
        "is-current": true,
        runId,
        descriptionPath: snapshotPath,
        components: [],
      },
      createdAt: now,
      updatedAt: now,
    });
  });
}

export async function saveStackState(
  stackId: string,
  deployment: string,
  runId: string,
  statePayload: string | null = null,
  fencingToken?: number,
): Promise<string> {
  const path = stateFilePath(stackId, deployment);
  const recordId = newResourceId("sst");
  const snapshotPath = stateSnapshotPath(stackId, deployment, recordId);
  let temporary: string | null = null;
  let snapshotPublished = false;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await assertStateLockOwnership(stackId, deployment, runId, fencingToken);
    temporary = `${path}.${crypto.randomUUID()}.tmp`;
    const temporaryState = await publishStatePayload(path, temporary, statePayload);
    if (temporaryState) {
      await assertStateLockOwnership(stackId, deployment, runId, fencingToken);
      await rename(temporary, path);
    }
    temporary = null;
    if (!(await Bun.file(path).exists())) throw new Error("Stack state could not be read for publication");
    await publishStateSnapshot(path, snapshotPath, stackId, deployment, runId, fencingToken);
    await recordStatePublication(stackId, deployment, runId, recordId, snapshotPath, fencingToken);
    snapshotPublished = true;
    return path;
  } catch (error: unknown) {
    if (temporary !== null) await rm(temporary, { force: true });
    if (!snapshotPublished) await rm(snapshotPath, { force: true });
    throw error;
  }
}

export async function removeStackState(
  stackId: string,
  deployment: string,
  runId: string,
  fencingToken?: number,
): Promise<void> {
  const path = stateFilePath(stackId, deployment);
  if (fencingToken !== undefined && !(await refreshStackStateLock(stackId, deployment, runId, fencingToken)))
    throw new Error("Stack state lock ownership was lost before state removal");
  await db.transaction(async (tx): Promise<void> => {
    if (fencingToken !== undefined) {
      const now = Date.now();
      const renewed = await tx
        .update(stackStateLocks)
        .set({ leaseExpiresAt: now + STACK_STATE_LOCK_LEASE_MS, updatedAt: now })
        .where(
          and(
            eq(stackStateLocks.stackId, stackId),
            eq(stackStateLocks.deployment, deployment),
            eq(stackStateLocks.runId, runId),
            gt(stackStateLocks.leaseExpiresAt, now),
            eq(stackStateLocks.fencingToken, fencingToken),
          ),
        )
        .returning({ id: stackStateLocks.id });
      if (renewed.length === 0) throw new Error("Stack state lock ownership was lost during state removal");
    }
    const records = await tx.query.stackRecords.findMany({
      where: and(
        eq(stackRecords.stackId, stackId),
        eq(stackRecords.recordType, "stack-states"),
        eq(stackRecords.name, deployment),
      ),
    });
    const currentRecords = records.filter((record) => record.status === "current");
    const now = Date.now();
    for (const record of currentRecords) {
      await tx
        .update(stackRecords)
        .set({
          status: "destroyed",
          payload: { ...(record.payload ?? {}), "is-current": false },
          updatedAt: now,
        })
        .where(and(eq(stackRecords.id, record.id), eq(stackRecords.status, "current")));
    }
  });
  await rm(path, { force: true });
}

type TerraformCommandResult = Readonly<{
  code: number;
  output: string;
  capturedOutput: CapturedProcessOutput;
  heartbeatLost: boolean;
}>;

type ComponentExecutionStart = Readonly<{
  executionDirectory: string;
  planPath: string;
  init: TerraformCommandResult;
  commandResult: TerraformCommandResult;
  heartbeat: () => Promise<boolean>;
}>;

async function simulatedComponentExecution(
  stackId: string,
  deployment: string,
  runId: string,
  operation: "plan" | "apply",
  destroy: boolean,
  fencingToken: number | null,
  statePath: string,
): Promise<StackExecutionResult> {
  const hasChanges = operation === "plan" && envFlag("SIMULATED_STACK_PLAN_CHANGES");
  const deferredChanges = operation === "plan" && envFlag("SIMULATED_STACK_DEFERRED");
  if (operation === "apply") {
    if (destroy) await removeStackState(stackId, deployment, runId, fencingToken ?? undefined);
    else await saveStackState(stackId, deployment, runId, null, fencingToken ?? undefined);
  }
  return {
    hasChanges,
    deferredChanges,
    output: hasChanges ? "Plan: changes present" : "No changes. Your infrastructure matches the configuration.",
    statePath: operation === "apply" ? statePath : null,
  };
}

function componentSandbox(): RunSandbox | null {
  const required = runSandboxRequired();
  const sandbox = required ? (RunSandbox.isUsable() ? new RunSandbox() : null) : null;
  if (required && sandbox === null) throw new Error("Stack execution requires an available Landlock sandbox");
  return sandbox;
}

async function runTerraformComponentOperation(
  operation: "plan" | "apply",
  planArgs: readonly string[],
  planArtifactPath: string | null,
  executionDirectory: string,
  workDirectory: string,
  sandbox: DeepReadonly<RunSandbox> | null,
  heartbeat: () => Promise<boolean>,
  binaryPath: string,
  signal: Readonly<AbortSignal>,
): Promise<TerraformCommandResult> {
  if (operation === "plan") return command(planArgs, executionDirectory, sandbox, heartbeat, workDirectory, signal);
  if (planArtifactPath === null || !(await Bun.file(planArtifactPath).exists()))
    throw new Error("The approved Stack plan artifact is unavailable");
  const planPath = join(workDirectory, "tfplan");
  await copyFile(planArtifactPath, planPath);
  return command(
    [binaryPath, "apply", "-no-color", "-input=false", planPath],
    executionDirectory,
    sandbox,
    heartbeat,
    workDirectory,
    signal,
  );
}

type ComponentExecutionRequest = DeepReadonly<{
  component: StackComponent;
  stepId: string;
  runId: string;
  stackId: string;
  deployment: string;
  operation: "plan" | "apply";
  planArtifactPath: string | null;
  destroy: boolean;
  fencingToken: number | null;
  context: DurableJobContext;
  workDirectory: string;
  sandbox: RunSandbox | null;
  statePath: string;
}>;

async function startTerraformComponentExecution(
  request: ComponentExecutionRequest,
): Promise<ComponentExecutionStart | StackExecutionResult> {
  const {
    component,
    runId,
    stackId,
    deployment,
    operation,
    planArtifactPath,
    destroy,
    fencingToken,
    context,
    workDirectory,
    sandbox,
    statePath,
  } = request;
  const executionDirectory = join(workDirectory, "source");
  await cp(component.directory, executionDirectory, { recursive: true });
  await mkdir(STACK_STORAGE_DIR, { recursive: true, mode: 0o700 });
  await writeFile(join(executionDirectory, "terrence_backend_override.tf"), 'terraform { backend "local" {} }\n', {
    mode: 0o600,
  });
  const requestedTool = process.env["TERRENCE_STACK_IAC_BINARY"] ?? "terraform";
  const requestedVersion = process.env["TERRENCE_STACK_IAC_VERSION"] ?? "latest";
  const resolved = await ensureBinary(requestedTool, requestedVersion);
  if (resolved === null) throw new Error(`Unable to resolve ${requestedTool} ${requestedVersion}`);
  const heartbeat = async (): Promise<boolean> => {
    if (!(await context.heartbeat())) return false;
    return fencingToken === null || (await refreshStackStateLock(stackId, deployment, runId, fencingToken));
  };
  const init = await command(
    [resolved.binaryPath, "init", "-backend=false", "-no-color", "-input=false"],
    executionDirectory,
    sandbox,
    heartbeat,
    workDirectory,
    context.signal,
  );
  if (init.heartbeatLost || !(await heartbeat()))
    throw new Error(`Stack ${operation} lost its execution lease during initialization`);
  const planPath = join(workDirectory, "tfplan");
  const stateExists = await Bun.file(statePath).exists();
  if (stateExists) await copyFile(statePath, join(executionDirectory, "terraform.tfstate"));
  const planArgs = [
    resolved.binaryPath,
    "plan",
    "-detailed-exitcode",
    "-no-color",
    "-input=false",
    ...(destroy ? ["-destroy"] : []),
    "-out",
    planPath,
  ];
  const commandResult = await runTerraformComponentOperation(
    operation,
    planArgs,
    planArtifactPath,
    executionDirectory,
    workDirectory,
    sandbox,
    heartbeat,
    resolved.binaryPath,
    context.signal,
  );
  if (await context.canceled()) return { hasChanges: false, deferredChanges: false, output: "", statePath: null };
  if (commandResult.heartbeatLost || !(await heartbeat()))
    throw new Error(`Stack ${operation} lost its execution lease`);
  return { executionDirectory, planPath, init, commandResult, heartbeat };
}

function hasCapturedProcessOutput(output: CapturedProcessOutput): boolean {
  return output.stdout.bytes > 0 || output.stderr.bytes > 0;
}

export async function deferredChangesFromCapturedOutput(
  operation: "plan" | "apply",
  output: CapturedProcessOutput,
): Promise<boolean> {
  return operation === "plan" && (await processOutputContainsWord(output, "deferred"));
}

async function persistTerraformComponentArtifacts(
  start: ComponentExecutionStart,
  stepId: string,
  stackId: string,
  operation: "plan" | "apply",
): Promise<void> {
  const { planPath, init, commandResult } = start;
  const descriptionPath = join(STACK_STORAGE_DIR, `${stepId}-${operation}.txt`);
  const logPath = join(STACK_STORAGE_DIR, `${stepId}-${operation}.log`);
  const initParts: readonly ProcessOutputPart[] = [
    { path: init.capturedOutput.stdout.path },
    { path: init.capturedOutput.stderr.path },
  ];
  const commandParts: readonly ProcessOutputPart[] = [
    { path: commandResult.capturedOutput.stdout.path },
    { path: commandResult.capturedOutput.stderr.path },
  ];
  const descriptionParts = hasCapturedProcessOutput(commandResult.capturedOutput) ? commandParts : initParts;
  await writeProcessOutputFile(descriptionPath, descriptionParts);
  const logParts: ProcessOutputPart[] = [`init (${init.code})`];
  if (hasCapturedProcessOutput(init.capturedOutput)) logParts.push("\n", ...initParts);
  logParts.push(`\n${operation} (${commandResult.code})`);
  if (hasCapturedProcessOutput(commandResult.capturedOutput)) logParts.push("\n", ...commandParts);
  await writeProcessOutputFile(logPath, logParts);
  if (
    operation === "plan" &&
    (commandResult.code === 0 || commandResult.code === 2) &&
    (await Bun.file(planPath).exists())
  )
    await copyFile(planPath, join(STACK_STORAGE_DIR, `${stepId}-plan`));
  const now = Date.now();
  await db.insert(stackRecords).values([
    {
      id: newResourceId("sart"),
      stackId,
      parentId: stepId,
      recordType: "stack-artifacts",
      name: `${operation}-description`,
      status: "ready",
      payload: { path: descriptionPath },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: newResourceId("sart"),
      stackId,
      parentId: stepId,
      recordType: "stack-artifacts",
      name: `${operation}-debug-log`,
      status: "ready",
      payload: { path: logPath },
      createdAt: now,
      updatedAt: now,
    },
  ]);
}

async function finalizeTerraformComponentState(
  start: ComponentExecutionStart,
  request: ComponentExecutionRequest,
): Promise<void> {
  const { operation, destroy, stackId, deployment, runId, fencingToken } = request;
  const { executionDirectory, init, commandResult } = start;
  if (init.code !== 0 || (operation === "plan" ? ![0, 2].includes(commandResult.code) : commandResult.code !== 0))
    throw new Error(commandResult.output || init.output || `Terraform ${operation} failed`);
  if (operation === "plan") return;
  const generatedState = join(executionDirectory, "terraform.tfstate");
  const generatedStatePayload = (await Bun.file(generatedState).exists())
    ? await readFile(generatedState, "utf8")
    : null;
  if (destroy) await removeStackState(stackId, deployment, runId, fencingToken ?? undefined);
  else await saveStackState(stackId, deployment, runId, generatedStatePayload, fencingToken ?? undefined);
  return;
}

async function finalizeTerraformComponentExecution(
  start: ComponentExecutionStart,
  request: ComponentExecutionRequest,
): Promise<StackExecutionResult> {
  const { stepId, stackId, operation } = request;
  await persistTerraformComponentArtifacts(start, stepId, stackId, operation);
  await finalizeTerraformComponentState(start, request);
  const deferredChanges = await deferredChangesFromCapturedOutput(operation, start.commandResult.capturedOutput);
  return {
    hasChanges: operation === "plan" && start.commandResult.code === 2,
    deferredChanges,
    output: start.commandResult.output || start.init.output,
    statePath: operation === "apply" ? request.statePath : null,
  };
}

async function executeRealTerraformComponent(request: ComponentExecutionRequest): Promise<StackExecutionResult> {
  const start = await startTerraformComponentExecution(request);
  if ("hasChanges" in start) return start;
  return finalizeTerraformComponentExecution(start, request);
}

async function executeComponent(
  component: StackComponent,
  stepId: string,
  runId: string,
  stackId: string,
  deployment: string,
  operation: "plan" | "apply",
  planArtifactPath: string | null,
  destroy: boolean,
  fencingToken: number | null,
  context: DurableJobContext,
): Promise<StackExecutionResult> {
  const statePath = stateFilePath(stackId, deployment);
  if (envFlag("SIMULATED_RUNS") || process.env.NODE_ENV === "test") {
    return simulatedComponentExecution(stackId, deployment, runId, operation, destroy, fencingToken, statePath);
  }
  if (!(await hasTerraformFiles(component.directory))) {
    throw new Error(
      component.source === null
        ? `Component ${component.name} has no Terraform configuration files`
        : `Component ${component.name} source ${component.source} is not a local Terraform module; Stack execution requires a remote or agent worker`,
    );
  }
  const sandbox = componentSandbox();
  const workDirectory =
    sandbox === null ? await mkdtemp(join(tmpdir(), "terrence-stack-run-")) : await sandbox.prepareWorkDir(stepId);
  try {
    return await executeRealTerraformComponent({
      component,
      stepId,
      runId,
      stackId,
      deployment,
      operation,
      planArtifactPath,
      destroy,
      fencingToken,
      context,
      workDirectory,
      sandbox,
      statePath,
    });
  } finally {
    await rm(`${statePath}.next`, { force: true });
    if (sandbox === null) await rm(workDirectory, { recursive: true, force: true });
    else await removeSandboxWorkDir(stepId);
  }
}

type StoredComponent = Readonly<{
  name: string;
  directory: string;
  source: string | null;
  dependsOn: readonly string[];
}>;

function storedComponents(value: unknown): readonly StoredComponent[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): StoredComponent[] => {
    if (item === null || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    return typeof row["name"] === "string" && typeof row["directory"] === "string"
      ? [
          {
            name: row["name"],
            directory: row["directory"],
            source: typeof row["source"] === "string" ? row["source"] : null,
            dependsOn: Array.isArray(row["dependsOn"])
              ? row["dependsOn"].filter((entry): entry is string => typeof entry === "string")
              : [],
          },
        ]
      : [];
  });
}

function payloadString(record: DeepReadonly<typeof stackRecords.$inferSelect>, key: string): string | undefined {
  const value = (record.payload ?? {})[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function payloadNumber(record: DeepReadonly<typeof stackRecords.$inferSelect>, key: string, fallback: number): number {
  const value = (record.payload ?? {})[key];
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function payloadFencingToken(record: DeepReadonly<typeof stackRecords.$inferSelect>): number | undefined {
  const value = (record.payload ?? {})["fencing-token"] ?? (record.payload ?? {})["fencingToken"];
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

export async function refreshStackStateLock(
  stackId: string,
  deployment: string,
  runId: string,
  fencingToken?: number,
): Promise<boolean> {
  const now = Date.now();
  const updated = await db
    .update(stackStateLocks)
    .set({ leaseExpiresAt: now + STACK_STATE_LOCK_LEASE_MS, updatedAt: now })
    .where(
      and(
        eq(stackStateLocks.stackId, stackId),
        eq(stackStateLocks.deployment, deployment),
        eq(stackStateLocks.runId, runId),
        gt(stackStateLocks.leaseExpiresAt, now),
        ...(fencingToken === undefined ? [] : [eq(stackStateLocks.fencingToken, fencingToken)]),
      ),
    )
    .returning({ id: stackStateLocks.id });
  return updated.length > 0;
}

async function acquireStackStateLock(stackId: string, deployment: string, runId: string): Promise<number | null> {
  const now = Date.now();
  const id = newResourceId("ssl");
  await db
    .insert(stackStateLocks)
    .values({
      id,
      stackId,
      deployment,
      runId: null,
      fencingToken: 0,
      acquiredAt: null,
      leaseExpiresAt: null,
      releasedAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: [stackStateLocks.stackId, stackStateLocks.deployment] });
  const current = await db.query.stackStateLocks.findFirst({
    where: and(
      eq(stackStateLocks.stackId, stackId),
      eq(stackStateLocks.deployment, deployment),
      eq(stackStateLocks.runId, runId),
    ),
  });
  if (
    current !== undefined &&
    current.leaseExpiresAt !== null &&
    current.leaseExpiresAt > now &&
    (await refreshStackStateLock(stackId, deployment, runId, current.fencingToken))
  )
    return current.fencingToken;
  const claimed = await db
    .update(stackStateLocks)
    .set({
      runId,
      acquiredAt: now,
      leaseExpiresAt: now + STACK_STATE_LOCK_LEASE_MS,
      releasedAt: null,
      fencingToken: sql`${stackStateLocks.fencingToken} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(stackStateLocks.stackId, stackId),
        eq(stackStateLocks.deployment, deployment),
        or(
          isNull(stackStateLocks.runId),
          isNull(stackStateLocks.leaseExpiresAt),
          lt(stackStateLocks.leaseExpiresAt, now),
        ),
      ),
    )
    .returning({ fencingToken: stackStateLocks.fencingToken });
  return claimed[0]?.fencingToken ?? null;
}

async function releaseStackStateLock(
  stackId: string,
  deployment: string,
  runId: string,
  fencingToken?: number,
): Promise<void> {
  await db
    .update(stackStateLocks)
    .set({ runId: null, leaseExpiresAt: null, releasedAt: Date.now(), updatedAt: Date.now() })
    .where(
      and(
        eq(stackStateLocks.stackId, stackId),
        eq(stackStateLocks.deployment, deployment),
        eq(stackStateLocks.runId, runId),
        ...(fencingToken === undefined ? [] : [eq(stackStateLocks.fencingToken, fencingToken)]),
      ),
    );
}

async function createDeploymentStep(
  stackId: string,
  runId: string,
  component: StoredComponent,
  index: number,
  phase: "plan" | "apply" | "convergence",
  requiresStateLock: boolean,
  fencingToken?: number,
): Promise<DeepReadonly<typeof stackRecords.$inferSelect>> {
  const step: typeof stackRecords.$inferInsert = {
    id: newResourceId("sds"),
    stackId,
    parentId: runId,
    recordType: "stack-deployment-steps",
    name: component.name,
    status: "queued",
    payload: {
      "operation-type": "plan",
      phase,
      componentIndex: index,
      "requires-state-lock": requiresStateLock,
      ...(fencingToken === undefined ? {} : { "fencing-token": fencingToken }),
      "deferred-changes": false,
      "has-changes": false,
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  if (phase === "apply") step.payload = { ...(step.payload ?? {}), "operation-type": "apply" };
  const inserted = await db.insert(stackRecords).values(step).returning();
  const created = inserted[0];
  if (created === undefined) throw new Error("Stack deployment step could not be created");
  return created;
}

async function queueStackAgentStep(
  stack: Stack,
  runId: string,
  step: DeepReadonly<typeof stackRecords.$inferSelect>,
  phase: "plan" | "apply",
): Promise<void> {
  if (stack.agentPoolId === null) throw new Error("Agent execution requires an agent pool");
  const existing = await db.query.stackAgentJobs.findFirst({
    where: and(eq(stackAgentJobs.stepId, step.id), eq(stackAgentJobs.phase, phase)),
  });
  if (existing !== undefined && ["queued", "claimed"].includes(existing.status)) return;
  if (existing !== undefined) {
    await db
      .update(stackAgentJobs)
      .set({
        status: "queued",
        agentId: null,
        result: null,
        errorMessage: null,
        claimedAt: null,
        completedAt: null,
        updatedAt: Date.now(),
      })
      .where(
        and(eq(stackAgentJobs.id, existing.id), inArray(stackAgentJobs.status, ["completed", "errored", "canceled"])),
      );
    return;
  }
  await db
    .insert(stackAgentJobs)
    .values({
      id: newResourceId("saj"),
      stackId: stack.id,
      deploymentRunId: runId,
      stepId: step.id,
      agentPoolId: stack.agentPoolId,
      agentId: null,
      phase,
      iacBinary: process.env["TERRENCE_STACK_IAC_BINARY"] ?? "terraform",
      status: "queued",
      result: null,
      errorMessage: null,
      claimedAt: null,
      completedAt: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .onConflictDoNothing({ target: [stackAgentJobs.stepId, stackAgentJobs.phase] });
}

async function scheduleStackRun(runId: string, delay = 0): Promise<void> {
  await enqueueDurableJob(
    "stack-deployment",
    { runId },
    { dedupeKey: `stack-run:${runId}`, runAfter: Date.now() + delay, rescheduleRunning: true },
  );
}

async function failStackRun(
  stack: Stack,
  run: DeepReadonly<typeof stackRecords.$inferSelect>,
  step: DeepReadonly<typeof stackRecords.$inferSelect> | undefined,
  detail: string,
  fencingToken?: number,
): Promise<void> {
  const now = Date.now();
  if (step !== undefined)
    await db
      .update(stackRecords)
      .set({ status: "failed", payload: { ...(step.payload ?? {}), error: detail }, updatedAt: now })
      .where(eq(stackRecords.id, step.id));
  await db
    .update(stackRecords)
    .set({ status: "failed", payload: { ...(run.payload ?? {}), error: detail }, updatedAt: now })
    .where(eq(stackRecords.id, run.id));
  if (run.parentId !== null)
    await db.update(stackRecords).set({ status: "failed", updatedAt: now }).where(eq(stackRecords.id, run.parentId));
  await releaseStackStateLock(
    stack.id,
    run.name ?? "default",
    run.id,
    fencingToken ?? payloadFencingToken(step ?? run) ?? payloadFencingToken(run),
  );
}

async function recoverAgentApplyState(
  stack: Stack,
  run: DeepReadonly<typeof stackRecords.$inferSelect>,
  step: DeepReadonly<typeof stackRecords.$inferSelect>,
): Promise<void> {
  const deployment = run.name ?? "default";
  const currentStates = await db.query.stackRecords.findMany({
    where: and(
      eq(stackRecords.stackId, stack.id),
      eq(stackRecords.recordType, "stack-states"),
      eq(stackRecords.name, deployment),
    ),
    orderBy: [desc(stackRecords.createdAt)],
  });
  if (currentStates.some(isCurrentStackStateRecord)) return;
  const state = (step.payload ?? {})["state"] ?? (step.payload ?? {})["json_state"];
  const statePayload =
    typeof state === "string" ? state : state !== null && typeof state === "object" ? JSON.stringify(state) : null;
  const fencingToken = payloadFencingToken(step) ?? payloadFencingToken(run);
  if (run.payload?.["destroy"] === true) {
    await removeStackState(stack.id, deployment, run.id, fencingToken);
    return;
  }
  if (statePayload === null) throw new Error("Completed Stack agent apply has no resulting state to recover");
  await saveStackState(stack.id, deployment, run.id, statePayload, fencingToken);
}

type StackDeploymentInputs = DeepReadonly<{
  run: typeof stackRecords.$inferSelect;
  stack: Stack;
  configuration: typeof stackRecords.$inferSelect;
  runPayload: Record<string, unknown>;
  components: readonly StoredComponent[];
  index: number;
  component: StoredComponent;
}>;

type StackDeploymentStepDecision =
  | Readonly<{ handled: true }>
  | Readonly<{ handled: false; step: DeepReadonly<typeof stackRecords.$inferSelect> }>;

async function completeStackDeploymentRun(
  stack: Stack,
  run: DeepReadonly<typeof stackRecords.$inferSelect>,
): Promise<void> {
  await db.update(stackRecords).set({ status: "succeeded", updatedAt: Date.now() }).where(eq(stackRecords.id, run.id));
  if (run.parentId !== null) {
    const parent = await db.query.stackRecords.findFirst({ where: eq(stackRecords.id, run.parentId) });
    await db
      .update(stackRecords)
      .set({ status: "succeeded", payload: { ...parent?.payload, latestRunId: run.id }, updatedAt: Date.now() })
      .where(eq(stackRecords.id, run.parentId));
  }
  await releaseStackStateLock(stack.id, run.name ?? "default", run.id, payloadFencingToken(run));
}

async function loadStackDeploymentInputs(
  job: Job,
  context: DurableJobContext,
): Promise<StackDeploymentInputs | undefined> {
  const runId = typeof job.payload["runId"] === "string" ? job.payload["runId"] : "";
  if (runId === "") throw new Error("stack-deployment job is missing runId");
  const run = await db.query.stackRecords.findFirst({
    where: and(eq(stackRecords.id, runId), eq(stackRecords.recordType, "stack-deployment-runs")),
  });
  if (run === undefined || ["succeeded", "failed", "canceled"].includes(run.status) || (await context.canceled()))
    return undefined;
  const stack = await db.query.stacks.findFirst({ where: eq(stacks.id, run.stackId) });
  const configurationId = payloadString(run, "configurationId");
  const configuration =
    configurationId === undefined
      ? undefined
      : await db.query.stackRecords.findFirst({
          where: and(eq(stackRecords.id, configurationId), eq(stackRecords.recordType, "stack-configurations")),
        });
  if (stack === undefined || configuration === undefined) {
    if (stack !== undefined) await failStackRun(stack, run, undefined, "Stack configuration is unavailable");
    return undefined;
  }
  const policyError = await stackPolicyExecutionError(stack);
  if (policyError !== null) {
    const step = await db.query.stackRecords.findFirst({
      where: and(eq(stackRecords.parentId, run.id), eq(stackRecords.recordType, "stack-deployment-steps")),
      orderBy: [desc(stackRecords.createdAt)],
    });
    await failStackRun(stack, run, step, policyError);
    await db
      .update(stackAgentJobs)
      .set({ status: "errored", errorMessage: policyError, completedAt: Date.now(), updatedAt: Date.now() })
      .where(and(eq(stackAgentJobs.deploymentRunId, run.id), inArray(stackAgentJobs.status, ["queued", "claimed"])));
    return undefined;
  }
  const runPayload = run.payload ?? {};
  const configuredComponents = storedComponents((configuration.payload ?? {})["components"]);
  const runComponents = storedComponents(runPayload["components"]);
  const components = runComponents.length > 0 ? runComponents : configuredComponents;
  const index = payloadNumber(run, "componentIndex", 0);
  const component = components[index];
  if (component === undefined) {
    await completeStackDeploymentRun(stack, run);
    return undefined;
  }
  return { run, stack, configuration, runPayload, components, index, component };
}

async function handleTerminalStackDeploymentStep(
  stack: Stack,
  run: DeepReadonly<typeof stackRecords.$inferSelect>,
  step: DeepReadonly<typeof stackRecords.$inferSelect>,
): Promise<StackDeploymentStepDecision> {
  if (!["failed", "canceled"].includes(step.status)) return { handled: false, step };
  await db.update(stackRecords).set({ status: step.status, updatedAt: Date.now() }).where(eq(stackRecords.id, run.id));
  await releaseStackStateLock(
    stack.id,
    run.name ?? "default",
    run.id,
    payloadFencingToken(step) ?? payloadFencingToken(run),
  );
  return { handled: true };
}

async function handlePendingOperatorStackStep(inputs: StackDeploymentInputs): Promise<StackDeploymentStepDecision> {
  const { run, stack, component, index } = inputs;
  if (run.status !== "approved") return { handled: true };
  const fencingToken = await acquireStackStateLock(stack.id, run.name ?? "default", run.id);
  if (fencingToken === null) {
    await scheduleStackRun(run.id, 1000);
    return { handled: true };
  }
  const apply = await createDeploymentStep(stack.id, run.id, component, index, "apply", true, fencingToken);
  await db
    .update(stackRecords)
    .set({
      status: "applying",
      payload: { ...(run.payload ?? {}), lockAcquired: true, fencingToken },
      updatedAt: Date.now(),
    })
    .where(eq(stackRecords.id, run.id));
  return { handled: false, step: apply };
}

async function handleCompletedApplyStackStep(
  inputs: StackDeploymentInputs,
  step: DeepReadonly<typeof stackRecords.$inferSelect>,
): Promise<StackDeploymentStepDecision> {
  const { run, stack, component, index } = inputs;
  if (stack.executionMode === "agent") await recoverAgentApplyState(stack, run, step);
  const cycle = payloadNumber(run, "cycle", 0) + 1;
  if (cycle > 10) {
    await failStackRun(stack, run, step, "Stack deployment did not converge after 10 apply cycles");
    return { handled: true };
  }
  const fencingToken = await acquireStackStateLock(stack.id, run.name ?? "default", run.id);
  if (fencingToken === null) {
    await scheduleStackRun(run.id, 1000);
    return { handled: true };
  }
  const convergence = await createDeploymentStep(stack.id, run.id, component, index, "convergence", true, fencingToken);
  await db
    .update(stackRecords)
    .set({ status: "planning", payload: { ...(run.payload ?? {}), cycle, fencingToken }, updatedAt: Date.now() })
    .where(eq(stackRecords.id, run.id));
  return { handled: false, step: convergence };
}

async function handleCompletedPlanChanges(inputs: StackDeploymentInputs): Promise<StackDeploymentStepDecision> {
  const { run, stack, component, index } = inputs;
  if (run.status !== "approved") return { handled: true };
  const apply = await createDeploymentStep(stack.id, run.id, component, index, "apply", true);
  await db.update(stackRecords).set({ status: "applying", updatedAt: Date.now() }).where(eq(stackRecords.id, run.id));
  return { handled: false, step: apply };
}

async function handleCompletedPlanWithoutChanges(inputs: StackDeploymentInputs): Promise<StackDeploymentStepDecision> {
  const { run, stack, components, index } = inputs;
  const nextIndex = index + 1;
  if (nextIndex >= components.length) {
    await completeStackDeploymentRun(stack, run);
    return { handled: true };
  }
  const nextComponent = components[nextIndex];
  if (nextComponent === undefined) return { handled: true };
  await createDeploymentStep(stack.id, run.id, nextComponent, nextIndex, "plan", false);
  await db
    .update(stackRecords)
    .set({
      status: "planning",
      payload: { ...(run.payload ?? {}), component: nextComponent.name, componentIndex: nextIndex, cycle: 0 },
      updatedAt: Date.now(),
    })
    .where(eq(stackRecords.id, run.id));
  await scheduleStackRun(run.id);
  return { handled: true };
}

async function handleCompletedStackDeploymentStep(
  inputs: StackDeploymentInputs,
  step: DeepReadonly<typeof stackRecords.$inferSelect>,
  phase: string,
): Promise<StackDeploymentStepDecision> {
  const stepPayload = step.payload ?? {};
  const hasChanges = stepPayload["has-changes"] === true || stepPayload["hasChanges"] === true;
  const deferred = stepPayload["deferred-changes"] === true || stepPayload["deferredChanges"] === true;
  if (phase === "apply") return handleCompletedApplyStackStep(inputs, step);
  if (hasChanges || deferred) return handleCompletedPlanChanges(inputs);
  return handleCompletedPlanWithoutChanges(inputs);
}

async function advanceStackDeploymentStep(
  inputs: StackDeploymentInputs,
  existingStep: DeepReadonly<typeof stackRecords.$inferSelect> | undefined,
): Promise<StackDeploymentStepDecision> {
  const { run, stack, component, index } = inputs;
  const phase =
    existingStep === undefined
      ? "plan"
      : (payloadString(existingStep, "phase") ??
        (payloadString(existingStep, "operation-type") === "apply" ? "apply" : "plan"));
  if (existingStep !== undefined && ["failed", "canceled"].includes(existingStep.status)) {
    return handleTerminalStackDeploymentStep(stack, run, existingStep);
  }
  if (existingStep?.status === "pending_operator") return handlePendingOperatorStackStep(inputs);
  if (existingStep?.status === "completed") return handleCompletedStackDeploymentStep(inputs, existingStep, phase);
  if (existingStep === undefined) {
    const plan = await createDeploymentStep(stack.id, run.id, component, index, "plan", false);
    await db.update(stackRecords).set({ status: "planning", updatedAt: Date.now() }).where(eq(stackRecords.id, run.id));
    return { handled: false, step: plan };
  }
  return { handled: false, step: existingStep };
}

async function planArtifactPathForStackStep(
  run: DeepReadonly<typeof stackRecords.$inferSelect>,
  component: StoredComponent,
  step: DeepReadonly<typeof stackRecords.$inferSelect>,
  operation: "plan" | "apply",
): Promise<string | null> {
  if (operation !== "apply") return null;
  const planPayload = (
    await db.query.stackRecords.findMany({
      where: and(
        eq(stackRecords.parentId, run.id),
        eq(stackRecords.recordType, "stack-deployment-steps"),
        eq(stackRecords.name, component.name),
      ),
      orderBy: [desc(stackRecords.createdAt)],
    })
  ).find(
    (candidate) =>
      ["plan", "convergence"].includes(payloadString(candidate, "phase") ?? "") && candidate.id !== step.id,
  );
  return planPayload === undefined ? null : join(STACK_STORAGE_DIR, `${planPayload.id}-plan`);
}

function stackDeploymentArchivePath(
  run: DeepReadonly<typeof stackRecords.$inferSelect>,
  configuration: DeepReadonly<typeof stackRecords.$inferSelect>,
): string {
  const runArchivePath = (run.payload ?? {})["archivePath"];
  if (typeof runArchivePath === "string") return runArchivePath;
  const configurationArchivePath = (configuration.payload ?? {})["archivePath"];
  return typeof configurationArchivePath === "string" ? configurationArchivePath : "";
}

async function executeStackComponentFromArchive(
  archivePath: string,
  component: StoredComponent,
  step: DeepReadonly<typeof stackRecords.$inferSelect>,
  run: DeepReadonly<typeof stackRecords.$inferSelect>,
  stack: Stack,
  configuration: DeepReadonly<typeof stackRecords.$inferSelect>,
  operation: "plan" | "apply",
  planArtifactPath: string | null,
  fencingToken: number | null,
  context: DurableJobContext,
): Promise<StackExecutionResult> {
  const staging = await mkdtemp(join(tmpdir(), "terrence-stack-step-"));
  try {
    await extractValidatedModuleArchive(archivePath, staging, context.signal);
    const root = (run.payload ?? {})["rootlessArchive"] === true ? staging : await findArchiveRoot(staging);
    const directory = resolve(root, component.directory);
    const relativeDirectory = relative(root, directory);
    const insideRoot =
      relativeDirectory === "" || (!relativeDirectory.startsWith("..") && !relativeDirectory.startsWith("/"));
    if (!insideRoot) throw new Error(`Component ${component.name} is outside the Stack configuration archive`);
    const destroy = (run.payload ?? {})["destroy"] === true || (configuration.payload ?? {})["destroy-all"] === true;
    return await executeComponent(
      { ...component, directory },
      step.id,
      run.id,
      stack.id,
      run.name ?? "default",
      operation,
      planArtifactPath,
      destroy,
      fencingToken,
      context,
    );
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function persistStackExecutionResult(
  run: DeepReadonly<typeof stackRecords.$inferSelect>,
  step: DeepReadonly<typeof stackRecords.$inferSelect>,
  operation: "plan" | "apply",
  result: StackExecutionResult,
): Promise<void> {
  await db
    .update(stackRecords)
    .set({
      status: result.hasChanges || result.deferredChanges ? "pending_operator" : "completed",
      payload: {
        ...(step.payload ?? {}),
        hasChanges: result.hasChanges,
        "has-changes": result.hasChanges,
        deferredChanges: result.deferredChanges,
        "deferred-changes": result.deferredChanges,
        output: result.output,
      },
      updatedAt: Date.now(),
    })
    .where(eq(stackRecords.id, step.id));
  if (operation === "plan" && (result.hasChanges || result.deferredChanges)) {
    await db
      .update(stackRecords)
      .set({ status: "pre_deploying_pending_operator", updatedAt: Date.now() })
      .where(eq(stackRecords.id, run.id));
  } else {
    await db
      .update(stackRecords)
      .set({ status: "step_completed", updatedAt: Date.now() })
      .where(eq(stackRecords.id, run.id));
    await scheduleStackRun(run.id);
  }
}

type StackStepExecutionPreparation = Readonly<{ ready: boolean; fencingToken: number | null; startedAt: number }>;

async function prepareStackStepExecution(
  run: DeepReadonly<typeof stackRecords.$inferSelect>,
  step: DeepReadonly<typeof stackRecords.$inferSelect>,
  stack: Stack,
  operation: "plan" | "apply",
): Promise<StackStepExecutionPreparation> {
  const startKey = `${operation}-started-at`;
  const persistedStart = step.payload[startKey];
  const startedAt =
    typeof persistedStart === "number" && Number.isFinite(persistedStart)
      ? persistedStart
      : step.status === "running"
        ? step.updatedAt
        : Date.now();
  let fencingToken: number | null = null;
  if (operation === "apply" || (step.payload ?? {})["requires-state-lock"] === true) {
    fencingToken = await acquireStackStateLock(stack.id, run.name ?? "default", run.id);
    if (fencingToken === null) {
      await scheduleStackRun(run.id, 1000);
      return { ready: false, fencingToken: null, startedAt };
    }
  }
  await db
    .update(stackRecords)
    .set({
      status: "running",
      payload: {
        ...step.payload,
        [startKey]: startedAt,
        ...(fencingToken === null ? {} : { "fencing-token": fencingToken }),
      },
      updatedAt: Date.now(),
    })
    .where(eq(stackRecords.id, step.id));
  await db
    .update(stackRecords)
    .set({ status: operation === "apply" ? "applying" : "planning", updatedAt: Date.now() })
    .where(eq(stackRecords.id, run.id));
  return { ready: true, fencingToken, startedAt };
}

async function executeStackDeploymentStep(
  inputs: StackDeploymentInputs,
  step: DeepReadonly<typeof stackRecords.$inferSelect>,
  operation: "plan" | "apply",
  context: DurableJobContext,
): Promise<void> {
  const { run, stack, configuration, component } = inputs;
  const preparation = await prepareStackStepExecution(run, step, stack, operation);
  if (!preparation.ready) return;
  try {
    const planArtifactPath = await planArtifactPathForStackStep(run, component, step, operation);
    if (stack.executionMode === "agent") {
      const timeoutMs = await stackExecutionTimeoutMs(operation);
      if (Date.now() - preparation.startedAt > timeoutMs) {
        await failStackRun(
          stack,
          run,
          step,
          `Stack ${operation} timed out after ${String(timeoutMs)} ms`,
          preparation.fencingToken ?? undefined,
        );
        return;
      }
      await queueStackAgentStep(stack, run.id, step, operation);
      await scheduleStackRun(run.id, 15_000);
      return;
    }
    const archivePath = stackDeploymentArchivePath(run, configuration);
    if (archivePath === "" || !(await Bun.file(archivePath).exists()))
      throw new Error("The Stack configuration archive is unavailable");
    const result = await executeStackComponentFromArchive(
      archivePath,
      component,
      step,
      run,
      stack,
      configuration,
      operation,
      planArtifactPath,
      preparation.fencingToken,
      context,
    );
    if (await context.canceled()) return;
    await persistStackExecutionResult(run, step, operation, result);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    if (await context.canceled()) return;
    await failStackRun(stack, run, step, detail, preparation.fencingToken ?? undefined);
  }
}

export async function runStackDeploymentJob(job: Job, context: DurableJobContext): Promise<void> {
  const inputs = await loadStackDeploymentInputs(job, context);
  if (inputs === undefined) return;
  const latest = await db.query.stackRecords.findFirst({
    where: and(eq(stackRecords.parentId, inputs.run.id), eq(stackRecords.recordType, "stack-deployment-steps")),
    orderBy: [desc(stackRecords.createdAt), desc(stackRecords.updatedAt), desc(stackRecords.id)],
  });
  const decision = await advanceStackDeploymentStep(inputs, latest);
  if (decision.handled) return;
  const step = decision.step;
  const currentPhase = payloadString(step, "phase") ?? "plan";
  const operation: "plan" | "apply" = currentPhase === "apply" ? "apply" : "plan";
  if (step.status === "pending_operator" || step.status === "completed") return;
  await executeStackDeploymentStep(inputs, step, operation, context);
}

async function addDiagnostic(configId: string, stackId: string, detail: string): Promise<void> {
  await db.insert(stackRecords).values({
    id: newResourceId("sdiag"),
    stackId,
    parentId: configId,
    recordType: "stack-diagnostics",
    name: null,
    status: "error",
    payload: { severity: "error", summary: "Stack configuration failed", detail },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
}

type ComponentPayload = Readonly<{
  name: string;
  directory: string;
  source: string | null;
  dependsOn: readonly string[];
}>;

type PreparedStackConfiguration = Readonly<{
  rootlessArchive: boolean;
  componentPayload: readonly ComponentPayload[];
  preparedDeployments: readonly PreparedDeployment[];
}>;

type RemovedDeploymentCandidate = Readonly<{
  name: string;
  deployment?: PreparedDeployment;
}>;

function eligiblePreviousDeploymentName(
  group: DeepReadonly<typeof stackRecords.$inferSelect>,
  currentNames: Readonly<ReadonlySet<string>>,
  seenPreviousNames: Readonly<ReadonlySet<string>>,
): string | undefined {
  const name = group.name;
  if (name === null || currentNames.has(name) || seenPreviousNames.has(name)) return undefined;
  return name;
}

function previousDeploymentArchive(
  configuration: DeepReadonly<typeof stackRecords.$inferSelect> | undefined,
): string | undefined {
  const archivePath = (configuration?.payload ?? {})["archivePath"];
  return typeof archivePath === "string" ? archivePath : undefined;
}

async function removedDeploymentForGroup(
  group: DeepReadonly<typeof stackRecords.$inferSelect>,
  currentNames: Readonly<ReadonlySet<string>>,
  seenPreviousNames: Readonly<ReadonlySet<string>>,
): Promise<RemovedDeploymentCandidate | undefined> {
  const name = eligiblePreviousDeploymentName(group, currentNames, seenPreviousNames);
  if (name === undefined) return undefined;
  if (group.parentId === null) return { name };
  const previousConfiguration = await db.query.stackRecords.findFirst({
    where: and(eq(stackRecords.id, group.parentId), eq(stackRecords.recordType, "stack-configurations")),
  });
  const previousComponents = storedComponents((previousConfiguration?.payload ?? {})["components"]);
  const previousArchive = previousDeploymentArchive(previousConfiguration);
  if (
    previousConfiguration === undefined ||
    previousComponents.length === 0 ||
    previousArchive === undefined ||
    !isStackStoragePath(previousArchive)
  )
    return { name };
  return {
    name,
    deployment: {
      name,
      destroy: true,
      components: [...previousComponents].reverse(),
      archivePath: previousArchive,
      rootlessArchive: (previousConfiguration.payload ?? {})["rootlessArchive"] === true,
    },
  };
}

async function removedStackDeployments(
  stackId: string,
  currentNames: Readonly<ReadonlySet<string>>,
): Promise<readonly PreparedDeployment[]> {
  const previousGroups = await db.query.stackRecords.findMany({
    where: and(eq(stackRecords.stackId, stackId), eq(stackRecords.recordType, "stack-deployment-groups")),
    orderBy: [desc(stackRecords.createdAt)],
  });
  const seenPreviousNames = new Set<string>();
  const removedDeployments: PreparedDeployment[] = [];
  for (const group of previousGroups) {
    const removed = await removedDeploymentForGroup(group, currentNames, seenPreviousNames);
    if (removed !== undefined) {
      seenPreviousNames.add(removed.name);
      if (removed.deployment !== undefined) removedDeployments.push(removed.deployment);
    }
  }
  return removedDeployments;
}

async function prepareStackConfiguration(
  stack: Stack,
  initialPayload: DeepReadonly<Record<string, unknown>>,
  archivePath: string,
  context: DurableJobContext,
): Promise<PreparedStackConfiguration | undefined> {
  if (!isStackStoragePath(archivePath)) throw new Error("The Stack configuration archive path is invalid");
  const rootlessArchive =
    initialPayload["source"] === "fetch"
      ? await fetchStackArchive(stack, archivePath, context.signal)
      : initialPayload["rootlessArchive"] === true;
  if (!(await Bun.file(archivePath).exists())) throw new Error("The Stack configuration archive is unavailable");
  const staging = await mkdtemp(join(tmpdir(), "terrence-stack-config-"));
  try {
    await extractValidatedModuleArchive(archivePath, staging, context.signal);
    const root = rootlessArchive ? staging : await findArchiveRoot(staging);
    const components = orderComponents(await componentDirectories(root));
    const deployments = await deploymentDefinitions(root);
    const componentPayload: ComponentPayload[] = components.map((component) => ({
      name: component.name,
      directory: component.directory.slice(root.length).replace(/^\//, ""),
      source: component.source,
      dependsOn: component.dependsOn,
    }));
    const currentNames = new Set(deployments.map((deployment) => deployment.name));
    const removedDeployments = await removedStackDeployments(stack.id, currentNames);
    const preparedDeployments: PreparedDeployment[] = [
      ...deployments.map(
        (deployment): PreparedDeployment => ({
          name: deployment.name,
          destroy: deployment.destroy,
          components: componentPayload,
          archivePath,
          rootlessArchive,
        }),
      ),
      ...removedDeployments,
    ];
    if (await context.canceled()) return undefined;
    if (components[0] === undefined) throw new Error("Stack configuration contains no components");
    return { componentPayload, preparedDeployments, rootlessArchive };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function clearPreviousStackDeployments(
  tx: DeepReadonly<typeof db>,
  stackId: string,
  configurationId: string,
): Promise<void> {
  const oldGroups = await tx.query.stackRecords.findMany({
    where: and(
      eq(stackRecords.stackId, stackId),
      eq(stackRecords.parentId, configurationId),
      eq(stackRecords.recordType, "stack-deployment-groups"),
    ),
    columns: { id: true },
  });
  const groupIds = oldGroups.map((group) => group.id);
  if (groupIds.length === 0) return;
  const oldRuns = await tx.query.stackRecords.findMany({
    where: and(inArray(stackRecords.parentId, groupIds), eq(stackRecords.recordType, "stack-deployment-runs")),
    columns: { id: true },
  });
  const oldRunIds = oldRuns.map((run) => run.id);
  const oldSteps =
    oldRunIds.length === 0
      ? []
      : await tx.query.stackRecords.findMany({
          where: and(inArray(stackRecords.parentId, oldRunIds), eq(stackRecords.recordType, "stack-deployment-steps")),
          columns: { id: true },
        });
  const stepIds = oldSteps.map((step) => step.id);
  if (stepIds.length > 0)
    await tx
      .update(stackAgentJobs)
      .set({ status: "canceled", agentId: null, completedAt: Date.now(), updatedAt: Date.now() })
      .where(inArray(stackAgentJobs.stepId, stepIds));
  if (oldRunIds.length > 0) {
    await tx
      .update(stackAgentJobs)
      .set({ status: "canceled", agentId: null, completedAt: Date.now(), updatedAt: Date.now() })
      .where(inArray(stackAgentJobs.deploymentRunId, oldRunIds));
    await tx
      .update(stackStateLocks)
      .set({ runId: null, leaseExpiresAt: null, releasedAt: Date.now(), updatedAt: Date.now() })
      .where(inArray(stackStateLocks.runId, oldRunIds));
    await tx
      .update(durableJobs)
      .set({ status: "canceled", updatedAt: Date.now() })
      .where(
        and(
          eq(durableJobs.kind, "stack-deployment"),
          inArray(durableJobs.status, ["queued", "running"]),
          inArray(
            durableJobs.dedupeKey,
            oldRunIds.map((runId) => `stack-run:${runId}`),
          ),
        ),
      );
  }
  if (stepIds.length > 0) await tx.delete(stackRecords).where(inArray(stackRecords.parentId, stepIds));
  if (oldRunIds.length > 0) await tx.delete(stackRecords).where(inArray(stackRecords.parentId, oldRunIds));
  await tx.delete(stackRecords).where(inArray(stackRecords.parentId, groupIds));
  await tx.delete(stackRecords).where(inArray(stackRecords.id, groupIds));
}

async function insertPreparedDeployment(
  tx: DeepReadonly<typeof db>,
  stack: Stack,
  configuration: DeepReadonly<typeof stackRecords.$inferSelect>,
  initialPayload: DeepReadonly<Record<string, unknown>>,
  deployment: PreparedDeployment,
): Promise<string> {
  const deploymentFirst = deployment.components[0];
  if (deploymentFirst === undefined) throw new Error(`Deployment ${deployment.name} contains no components`);
  const groupId = newResourceId("sdg");
  const deploymentRunId = newResourceId("sdr");
  const stepId = newResourceId("sds");
  const now = Date.now();
  await tx.insert(stackRecords).values({
    id: groupId,
    stackId: stack.id,
    parentId: configuration.id,
    recordType: "stack-deployment-groups",
    name: deployment.name,
    status: "pending",
    payload: { "deployment-group-config": { "auto-approve-checks": [] }, latestRunId: deploymentRunId },
    createdAt: now,
    updatedAt: now,
  });
  await tx.insert(stackRecords).values({
    id: deploymentRunId,
    stackId: stack.id,
    parentId: groupId,
    recordType: "stack-deployment-runs",
    name: deployment.name,
    status: "planning",
    payload: {
      configurationId: configuration.id,
      components: deployment.components,
      archivePath: deployment.archivePath,
      rootlessArchive: deployment.rootlessArchive ?? false,
      "plan-mode": initialPayload["speculative"] === true ? "speculative" : "normal",
      component: deploymentFirst.name,
      componentIndex: 0,
      cycle: 0,
      destroy: deployment.destroy || initialPayload["destroy-all"] === true,
    },
    createdAt: now,
    updatedAt: now,
  });
  await tx.insert(stackRecords).values({
    id: stepId,
    stackId: stack.id,
    parentId: deploymentRunId,
    recordType: "stack-deployment-steps",
    name: deploymentFirst.name,
    status: "queued",
    payload: {
      "operation-type": "plan",
      phase: "plan",
      componentIndex: 0,
      "requires-state-lock": false,
      "has-changes": false,
      "deferred-changes": false,
    },
    createdAt: now,
    updatedAt: now,
  });
  return deploymentRunId;
}

async function persistPreparedStackDeployments(
  stack: Stack,
  configuration: DeepReadonly<typeof stackRecords.$inferSelect>,
  initialPayload: DeepReadonly<Record<string, unknown>>,
  deployments: readonly PreparedDeployment[],
  context: DurableJobContext,
): Promise<readonly string[]> {
  const runIds: string[] = [];
  await db.transaction(async (transaction): Promise<void> => {
    const tx = transaction as unknown as typeof db;
    await clearPreviousStackDeployments(tx, stack.id, configuration.id);
    for (const deployment of deployments) {
      if (await context.canceled()) throw new Error("Stack configuration preparation was canceled");
      runIds.push(await insertPreparedDeployment(tx, stack, configuration, initialPayload, deployment));
    }
  });
  return runIds;
}

export async function runStackConfigurationJob(job: Job, context: DurableJobContext): Promise<void> {
  const configurationId = payloadId(job, "configurationId");
  const configuration = await db.query.stackRecords.findFirst({
    where: and(eq(stackRecords.id, configurationId), eq(stackRecords.recordType, "stack-configurations")),
  });
  if (configuration === undefined || (await context.canceled())) return;
  const stack = await db.query.stacks.findFirst({ where: eq(stacks.id, configuration.stackId) });
  if (stack === undefined) throw new Error("The Stack no longer exists");
  const initialPayload = configuration.payload ?? {};
  const archivePath =
    typeof initialPayload["archivePath"] === "string" && initialPayload["archivePath"] !== ""
      ? initialPayload["archivePath"]
      : join(STACK_STORAGE_DIR, `${configuration.id}.tar.gz`);
  await db
    .update(stackRecords)
    .set({ status: "preparing", updatedAt: Date.now() })
    .where(eq(stackRecords.id, configuration.id));
  try {
    const prepared = await prepareStackConfiguration(stack, initialPayload, archivePath, context);
    if (prepared === undefined) return;
    await db
      .update(stackRecords)
      .set({
        status: "ready",
        payload: {
          ...initialPayload,
          archivePath,
          components: prepared.componentPayload,
          rootlessArchive: prepared.rootlessArchive,
          deployments: prepared.preparedDeployments.map(({ name, destroy }) => ({ name, destroy })),
        },
        updatedAt: Date.now(),
      })
      .where(eq(stackRecords.id, configuration.id));
    const runIds = await persistPreparedStackDeployments(
      stack,
      configuration,
      initialPayload,
      prepared.preparedDeployments,
      context,
    );
    for (const runId of runIds) await scheduleStackRun(runId);
    await db
      .update(stackRecords)
      .set({ status: "completed", updatedAt: Date.now() })
      .where(eq(stackRecords.id, configuration.id));
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    if (await context.canceled()) return;
    await db
      .update(stackRecords)
      .set({ status: "failed", payload: { ...initialPayload, archivePath, error: detail }, updatedAt: Date.now() })
      .where(eq(stackRecords.id, configuration.id));
    await addDiagnostic(configuration.id, stack.id, detail);
    throw error;
  }
}
