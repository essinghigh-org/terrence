import { exerciseStackPolicyProvider } from "./provider-stack-policy-fixture";
import { describe, expect, test, beforeAll } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  openSync,
  closeSync,
  readdirSync,
  statSync,
  readlinkSync,
  readFileSync,
} from "node:fs";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { makeRegistryModuleArchive } from "../registry-module-helpers";
import cliMatrix from "./cli_matrix.json";
import { safeJsonStringify } from "../../src/lib/log";
import { CLI_CREDENTIALS_HELPER_CONFIG, installCliCredentialsHelper } from "./cli-credentials-helper";
import providerSurface from "./provider_surface.json";
import lifecycleContract from "../../src/data/provider_lifecycle_contract.json" with { type: "json" };
import {
  assertLifecycleEvidence,
  normalizedStateDigest,
  type LifecycleContract,
  type LifecycleFixtureEvidence,
} from "../../src/lib/provider-lifecycle";
import {
  createOperationalTestDirectory,
  freeOperationalTestPort,
  managedCommand,
  normalizeOperationalTestSeed,
  operationalFixtureSuffix,
  terminateManagedProcess,
} from "../../src/lib/operational-test-profile";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BACKEND_DIR = join(REPO_ROOT, "backend");
// Shared disk-backed caches (backend/storage is gitignored and lives on the
// real filesystem, not tmpfs): binaries downloaded once are reused by every
// spawned backend, and terraform provider plugins are downloaded once per
// machine instead of per workdir. Both are charged to cgroup RAM when they
// land in /tmp, so keeping them off tmpfs is what keeps the 8 GiB cgroup
// from OOM-killing the host gateway during e2e runs.
const SHARED_BINARY_CACHE = join(BACKEND_DIR, "storage", "binaries");
const SHARED_PLUGIN_CACHE = join(BACKEND_DIR, "storage", "e2e-plugin-cache");
const REGISTRY_INSPECTOR_AVAILABLE = existsSync(join(BACKEND_DIR, "bin", "terraform-config-inspect"));

const sleep = (ms: number): Promise<void> => new Promise((resolveFn) => setTimeout(resolveFn, ms));

let terraformBin = "";
let tofuBin = "";
const binaryDigests = new Map<string, string>();
const matrixTier = process.env["TERRENCE_E2E_TIER"] ?? "current";
if (!["floor", "current", "canary"].includes(matrixTier))
  throw new Error("TERRENCE_E2E_TIER must be floor, current or canary");
const providerVersion = /v(\d+\.\d+\.\d+)/.exec(providerSurface.provider)?.[1];
if (providerVersion === undefined) throw new Error("The provider catalog must name an exact version");
const providerLifecycleContract = lifecycleContract as LifecycleContract;
const fixtureSeed = normalizeOperationalTestSeed(process.env["TERRENCE_E2E_SEED"]);

// Iteration aid: TERRENCE_E2E_CLI=terraform (or tofu) runs only that CLI;
// unset runs both.
const e2eCliFilter: string | null = process.env["TERRENCE_E2E_CLI"] ?? null;
if (e2eCliFilter !== null && !["terraform", "tofu"].includes(e2eCliFilter)) {
  throw new Error(`Unsupported TERRENCE_E2E_CLI value: ${e2eCliFilter}`);
}

type CliResult = { code: number; out: string; err: string };
type ApiResult = { status: number; json: Record<string, any>; text: string };
const CLI_DIAGNOSTIC_LIMIT = 20_000;

function boundedCliDiagnostic(value: string): string {
  if (value.length <= CLI_DIAGNOSTIC_LIMIT) return value;
  const half = Math.floor((CLI_DIAGNOSTIC_LIMIT - 64) / 2);
  return `${value.slice(0, half)}\n...[diagnostic truncated; tail follows]...\n${value.slice(-half)}`;
}

const EXPECTED_STATE_ADDRESSES = [
  "tfe_organization.org",
  "tfe_project.proj",
  "tfe_workspace.ws",
  "tfe_workspace.ws2",
  "tfe_variable.var",
  "tfe_variable.var_env",
  "tfe_variable_set.vs",
  "tfe_variable.vs_var",
  "tfe_workspace_variable_set.ws_vs",
  "tfe_project_variable_set.proj_vs",
  "tfe_team.team",
  "tfe_team_token.team_tok",
  "tfe_organization_membership.member",
  "tfe_team_organization_member.team_member",
  "tfe_team_project_access.team_proj_access",
  "tfe_team_access.team_ws_access",
  "tfe_run_trigger.trigger",
  "tfe_ssh_key.ssh",
  "tfe_workspace_settings.ws_settings",
  "tfe_organization_token.org_tok",
  "tfe_audit_trail_token.audit_tok",
  "tfe_team_members.team_members",
  "tfe_team_organization_members.team_org_members",
  "tfe_agent_pool.pool",
  "tfe_agent_token.agent_tok",
  "tfe_oauth_client.client",
  "tfe_oauth_client.ado",
  "tfe_project_oauth_client.proj_oc",
  "tfe_policy.policy",
  "tfe_sentinel_policy.spolicy",
  "tfe_policy_set.ps",
  "tfe_policy_set.native_managed",
  "tfe_policy_set.tag_scoped",
  "tfe_workspace_policy_set.ws_ps",
  "tfe_project_policy_set.project_ps",
  "tfe_organization_run_task.task",
  "tfe_workspace_run_task.ws_task",
  "tfe_notification_configuration.nc",
  "tfe_project_notification_configuration.project_nc",
  "tfe_policy_set_parameter.p_param",
  "tfe_tag_policy_set.tag_inc",
  "tfe_tag_policy_set_exclusion.tag_exc",
  "tfe_project_policy_set_exclusion.proj_ps_excl",
  "tfe_team_notification_configuration.tn",
  "tfe_workspace_policy_set_exclusion.ws_excl",
  "tfe_data_retention_policy.drp",
  "tfe_organization_default_settings.ods",
  "tfe_terraform_version.tfver",
  "tfe_sentinel_version.sentver",
  "tfe_opa_version.opaver",
  "tfe_admin_smtp_settings.smtp",
  "tfe_admin_general_settings.general",
  "tfe_admin_customization_settings.customization",
  "tfe_admin_banner.banner",
  "tfe_tfpolicy_version.tfpolicy",
  "tfe_registry_provider.regprov",
  "tfe_organization_run_task_global_settings.rgs",
  "tfe_project_settings.proj_settings",
  "tfe_provider_set.pset",
  "tfe_agent_pool_allowed_workspaces.apaw",
  "tfe_agent_pool_allowed_projects.apap",
  "tfe_agent_pool_excluded_workspaces.apexw",
  "tfe_org_max_token_ttl_policy.ottl",
  "tfe_registry_module.regmod",
  "tfe_registry_artifact_tag.module_tags",
  "tfe_registry_artifact_tag.provider_tags",
  "tfe_test_variable.test_var",
  "tfe_registry_gpg_key.gpg_key",
  "tfe_aws_oidc_configuration.aws_oidc",
  "tfe_azure_oidc_configuration.azure_oidc",
  "tfe_gcp_oidc_configuration.gcp_oidc",
  "tfe_vault_oidc_configuration.vault_oidc",
  "tfe_hyok_configuration.hyok",
  "tfe_workspace_hyok_enabled.ws_hyok",
  "tfe_saml_settings.saml",
  "tfe_saml_idp_certificate.managed",
  "tfe_scim_settings.scim",
  "tfe_scim_token.scim_tok",
];

type Backend = {
  port: number;
  proc: Bun.Subprocess;
  dbDir: string;
  logPath: string;
  storageDir: string;
  databaseKind: "sqlite" | "postgres";
  securityProfile: "disabled" | "required";
  dropDatabase: () => Promise<void>;
};

async function startBackend(workDir: string, engine: "terraform" | "tofu"): Promise<Backend> {
  const incomingUrl = process.env["DATABASE_URL"] ?? "file:";
  if (!/^(file:|postgres(?:ql)?:\/\/)/.test(incomingUrl))
    throw new Error("Provider E2E supports only SQLite file: or PostgreSQL URLs");
  const databaseKind = incomingUrl.startsWith("postgres") ? "postgres" : "sqlite";
  const securityProfile = process.env["TERRENCE_E2E_SECURITY_PROFILE"] ?? "disabled";
  if (securityProfile !== "disabled" && securityProfile !== "required")
    throw new Error("TERRENCE_E2E_SECURITY_PROFILE must be disabled or required");
  const dbDir = createOperationalTestDirectory("terrence-provider-e2e-", process.env["TERRENCE_E2E_ROOT"]);
  let databaseUrl = `file:${join(dbDir, "test.db")}`;
  let dropDatabase = async (): Promise<void> => {
    /* SQLite is removed with dbDir. */
  };
  const port = await freeOperationalTestPort();
  const logPath = join(workDir, "server.log");
  let proc: Bun.Subprocess | undefined;
  try {
    if (databaseKind === "postgres") {
      const name = `terrence_provider_${crypto.randomUUID().replaceAll("-", "")}`;
      const admin = new Bun.SQL(incomingUrl);
      try {
        await admin.unsafe(`CREATE DATABASE "${name}"`);
      } finally {
        await admin.close();
      }
      dropDatabase = async (): Promise<void> => {
        const admin = new Bun.SQL(incomingUrl);
        try {
          await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        } finally {
          await admin.close();
        }
      };
      const target = new URL(incomingUrl);
      target.pathname = `/${name}`;
      databaseUrl = target.toString();
    }
    await writeFile(
      join(workDir, "profile.json"),
      JSON.stringify(
        {
          profile: process.env["TERRENCE_E2E_PROFILE"] ?? "direct-e2e",
          seed: fixtureSeed,
          mode: "real-cli",
          engine,
          databaseKind,
          securityProfile,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    console.log(`[e2e] database=${databaseKind} sandbox=${securityProfile}`);
    const logFd = openSync(logPath, "w", 0o600);
    try {
      // TERRENCE_E2E_* controls the harness and is not backend runtime
      // configuration. Do not pass it through startup validation.
      const backendEnv = Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith("TERRENCE_E2E_"),
        ),
      );
      proc = Bun.spawn(managedCommand(["bun", "run", "index.ts"]), {
        cwd: BACKEND_DIR,
        env: {
          ...backendEnv,
          NODE_ENV: "production",
          PORT: String(port),
          DATABASE_URL: databaseUrl,
          STORAGE_DIR: dbDir,
          ADMIN_PASSWORD: "pe2e-admin-password-123",
          TERRENCE_RUN_SANDBOX: securityProfile === "required" ? "true" : "false",
          TERRENCE_ENABLE_LOCAL_SIGNUP: "true",
          SIMULATED_RUNS: "false",
          TERRENCE_BINARY_CACHE_DIR: SHARED_BINARY_CACHE,
          TERRENCE_DISABLE_WORKER: "0",
          TERRENCE_TRUSTED_PROXY_CIDRS: "127.0.0.1/32",
        },
        stdout: logFd,
        stderr: logFd,
      });
    } finally {
      closeSync(logFd);
    }
    for (let i = 0; i < 300; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (res.ok)
          return { port, proc, dbDir, logPath, storageDir: dbDir, databaseKind, securityProfile, dropDatabase };
      } catch {}
      if (proc.exitCode !== null) break;
      await sleep(200);
    }
    const tail = (await readFile(logPath, "utf8").catch(() => "")).split("\n").slice(-60).join("\n");
    throw new Error(`backend failed to start within 60s\n${tail}`);
  } catch (error) {
    if (proc) await terminateManagedProcess(proc);
    await dropDatabase();
    await rm(dbDir, { recursive: true, force: true });
    throw error;
  }
}

async function startTlsProxy(
  backendPort: number,
  workDir: string,
  compatibilityVersion?: Readonly<{ value: string }>,
): Promise<Awaited<ReturnType<typeof Bun.serve>>> {
  const port = await freeOperationalTestPort();
  const proc = Bun.spawn(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      join(workDir, "key.pem"),
      "-out",
      join(workDir, "cert.pem"),
    ],
    {
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  if ((await proc.exited) !== 0) throw new Error("Could not create TLS fixture certificate");
  const cert = await Bun.file(join(workDir, "cert.pem")).arrayBuffer();
  const key = await Bun.file(join(workDir, "key.pem")).arrayBuffer();
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    tls: { cert, key },
    fetch: (req): Promise<Response> => {
      const url = new URL(req.url);
      url.protocol = "http";
      url.host = `127.0.0.1:${backendPort}`;
      if (process.env["TERRENCE_E2E_PROXY_LOG"] === "1") {
        console.log(`[proxy] ${req.method} ${req.url}`);
      }
      const headers = new Headers(req.headers);
      headers.set("X-Forwarded-Host", new URL(req.url).host);
      headers.set("X-Forwarded-Proto", "https");
      return fetch(new Request(new Request(url, req), { headers }))
        .then((res) => {
          if (process.env["TERRENCE_E2E_PROXY_LOG"] === "1") {
            console.log(`[proxy] -> ${res.status} ${req.method} ${req.url}`);
          }
          if (compatibilityVersion !== undefined) {
            const responseHeaders = new Headers(res.headers);
            responseHeaders.set("TFE-Version", compatibilityVersion.value);
            responseHeaders.set("X-TFE-Version", compatibilityVersion.value);
            responseHeaders.set("X-TFE-Current-Version", compatibilityVersion.value);
            return new Response(res.body, { status: res.status, statusText: res.statusText, headers: responseHeaders });
          }
          return res;
        })
        .catch((err: unknown) => {
          console.error(`[proxy] ERROR ${req.method} ${req.url}: ${String(err)}`);
          return new Response("proxy error", { status: 502 });
        });
    },
  });
}

async function api(port: number, method: string, path: string, body?: unknown, token?: string): Promise<ApiResult> {
  const init: RequestInit = { method, headers: {} };
  const headers = init.headers as Record<string, string>;
  if (body !== undefined) {
    headers["Content-Type"] = "application/vnd.api+json";
    init.body = JSON.stringify(body);
  }
  if (token !== undefined) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetchWithRateLimitRetry(`http://127.0.0.1:${port}${path}`, init);
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
}

async function fetchWithRateLimitRetry(input: string, init: RequestInit): Promise<Response> {
  let response = await fetch(input, init);
  for (let attempt = 0; response.status === 429 && attempt < 2; attempt += 1) {
    await response.body?.cancel();
    const retryAfter = Number(response.headers.get("retry-after"));
    await sleep(Number.isFinite(retryAfter) ? Math.max(1_000, retryAfter * 1_000) : 1_100);
    response = await fetch(input, init);
  }
  return response;
}

async function signupAndToken(port: number): Promise<{ token: string; userId: string; username: string }> {
  const username = "admin";
  const password = "pe2e-admin-password-123";
  const newPassword = "pe2e-admin-password-456";
  const login = await api(port, "POST", "/api/v2/users/login", {
    data: { attributes: { username, password } },
  });
  expect(login.status).toBe(200);
  const tempToken = login.json["data"].attributes.token as string;

  const pwRes = await api(
    port,
    "PATCH",
    "/api/v2/account/password",
    {
      data: {
        attributes: {
          "current-password": password,
          password: newPassword,
          "password-confirmation": newPassword,
        },
      },
    },
    tempToken,
  );
  expect(pwRes.status).toBe(200);

  const finalLogin = await api(port, "POST", "/api/v2/users/login", {
    data: { attributes: { username, password: newPassword } },
  });
  expect(finalLogin.status).toBe(200);
  const token = finalLogin.json["data"].attributes.token as string;
  expect(typeof token).toBe("string");
  expect(token).not.toBe("");

  const details = await api(port, "GET", "/api/v2/account/details", undefined, token);
  expect(details.status).toBe(200);
  const userId = details.json["data"].id as string;
  expect(userId).not.toBe("");
  return { token, userId, username };
}

async function cli(
  bin: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  input?: string,
): Promise<CliResult> {
  const sandboxed = process.env["TERRENCE_E2E_SECURITY_PROFILE"] === "required";
  const cliEnv = { ...env };
  if (sandboxed && input !== undefined)
    throw new Error("Interactive CLI input is not supported by the sandbox harness");
  if (sandboxed) {
    // Provider installs must stay inside the sandbox workdir, not the shared writable cache.
    delete cliEnv["TF_PLUGIN_CACHE_DIR"];
    await mkdir(join(cwd, "tmp"), { recursive: true });
  }
  const proc = sandboxed
    ? new (await import("../../src/lib/sandbox")).RunSandbox().spawnGeneric([bin, ...args], { cwd, env: cliEnv })
    : Bun.spawn([bin, ...args], {
        cwd,
        env: cliEnv,
        stdin: input === undefined ? "ignore" : new Blob([input]),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 180_000,
      });
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, out, err };
}

// Terraform's go-plugin dials providers over a unix socket under $TMPDIR
// (sandboxed runs: <cliDir>/tmp, set by RunSandbox.spawnGeneric). AF_UNIX
// paths cap at 107 usable bytes, so a CLI dir deeper than ~75 chars fails
// plugin startup with "bind: invalid argument" — flaky, because the
// "plugin<...>" socket suffix length varies per run. Fail fast with the
// real cause instead of a cryptic provider handshake error.
const PLUGIN_SOCKET_SPARE = 32; // "/tmp/plugin" plus up to a 20-char suffix.
function assertCliDirFitsSocket(dir: string): void {
  if (dir.length + PLUGIN_SOCKET_SPARE > 107) {
    throw new Error(
      `CLI dir too deep for terraform provider sockets (${dir.length} chars + ${PLUGIN_SOCKET_SPARE} spare > 107): ${dir}`,
    );
  }
}

function cliOk(result: CliResult, what: string): void {
  if (result.code !== 0) {
    const safe = JSON.parse(safeJsonStringify(result)) as CliResult;
    const directory = process.env["TERRENCE_E2E_RESULTS_DIR"];
    if (directory !== undefined) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, `failure-${Date.now()}-${crypto.randomUUID()}.json`),
        JSON.stringify(
          {
            profile: process.env["TERRENCE_E2E_PROFILE"] ?? "direct-e2e",
            fixture_seed: fixtureSeed,
            execution_mode: "real-cli",
            command: what,
            code: safe.code,
            out: boundedCliDiagnostic(safe.out),
            err: boundedCliDiagnostic(safe.err),
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
    }
    throw new Error(`${what} failed (exit ${safe.code}):\n--- stdout ---\n${safe.out}\n--- stderr ---\n${safe.err}`);
  }
}

type LifecycleFailureContext = Readonly<{
  engine: string;
  profile: string;
  fixture_seed: string;
  contract_version: number;
}>;

function lifecycleError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    const command = error.message.split("\n--- stdout ---", 1)[0] ?? error.message;
    const stderr = error.message.includes("\n--- stderr ---")
      ? error.message
          .split("\n--- stderr ---", 2)[1]
          ?.split("\n", 2)
          .find((line): boolean => line.trim() !== "")
      : undefined;
    return {
      name: error.name,
      message: [command, stderr]
        .filter((part): part is string => part !== undefined && part !== "")
        .join(": ")
        .slice(0, 2_000),
    };
  }
  return { name: "UnknownError", message: safeJsonStringify(error) };
}

function writeLifecycleFailureEvidence(directory: string, failure: LifecycleFailureContext): void {
  mkdirSync(directory, { recursive: true });
  const safeEngine = failure.engine.replace(/[^a-z0-9_-]/gi, "-");
  writeFileSync(
    join(directory, `failure-${safeEngine}-${Date.now()}-${crypto.randomUUID()}.json`),
    JSON.stringify(
      {
        engine: safeEngine,
        profile: failure.profile,
        fixture_seed: failure.fixture_seed,
        execution_mode: "real-cli",
        stage: "provider lifecycle failed; see test stderr for diagnostics",
        contract_version: failure.contract_version,
        completedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}

async function normalizedCliState(
  bin: string,
  cwd: string,
  env: Record<string, string>,
  label: string,
): Promise<unknown> {
  const shown = await cli(bin, ["show", "-json", "-no-color"], cwd, env);
  cliOk(shown, `${label} state snapshot`);
  try {
    return JSON.parse(shown.out) as unknown;
  } catch (error) {
    throw new Error(`${label} state snapshot was not JSON: ${lifecycleError(error).message}`);
  }
}

// A normalized digest deliberately ignores generated IDs. Keep only the
// identity field for the stronger import and replacement checks below.
function resourceIds(state: unknown): (address: string) => string {
  const rows =
    (state as { values?: { root_module?: { resources?: { address: string; values: { id?: unknown } }[] } } }).values
      ?.root_module?.resources ?? [];
  const ids = new Map(rows.map((row) => [row.address, row.values.id]));
  return (address: string): string => {
    const id = ids.get(address);
    if (typeof id !== "string" || !id) throw new Error(`No ID in state for ${address}`);
    return id;
  };
}

type ImportCase = readonly [address: string, importId: string, config: Readonly<Record<string, unknown>>];

function importCases(suffix: string, id: (address: string) => string): ImportCase[] {
  const organization = `pe2e-org-${suffix}`;
  const name = `pe2e-ws-${suffix}`;
  const second = `pe2e-ws2-${suffix}`;
  const set = `pe2e-vs-${suffix}`;
  const provider = `pe2e-prov-${suffix}`;
  const ws = id("tfe_workspace.ws");
  const project = id("tfe_project.proj");
  const vs = id("tfe_variable_set.vs");
  return [
    ["tfe_team.team", `${organization}/pe2e-team-${suffix}`, { organization, name: `pe2e-team-${suffix}` }],
    ["tfe_project.proj", project, { organization, name: `pe2e-proj-${suffix}`, tags: { environment: "lab" } }],
    [
      "tfe_workspace.ws",
      `${organization}/${name}`,
      {
        organization,
        name,
        project_id: project,
        auto_apply: true,
        // With global sharing, the provider leaves the deprecated consumer list
        // unknown. Verify sharing on its owning settings resource below instead.
        lifecycle: { ignore_changes: ["force_delete", "remote_state_consumer_ids"] },
      },
    ],
    [
      "tfe_workspace.ws2",
      `${organization}/${second}`,
      {
        organization,
        name: second,
        project_id: project,
        // force_delete is a local deletion preference on both workspaces.
        lifecycle: { ignore_changes: ["force_delete"] },
      },
    ],
    [
      "tfe_workspace_settings.ws_settings",
      ws,
      { workspace_id: ws, global_remote_state: true, execution_mode: "remote" },
    ],
    ["tfe_workspace_hyok_enabled.ws_hyok", ws, { workspace_id: ws }],
    [
      "tfe_policy_set.native_managed",
      id("tfe_policy_set.native_managed"),
      {
        organization,
        name: `pe2e-native-managed-${suffix}`,
        kind: "tfpolicy",
        policy_tool_version: "managed",
      },
    ],
    ["tfe_variable_set.vs", vs, { organization, name: set, description: "provider e2e variable set" }],
    ["tfe_workspace_variable_set.ws_vs", `${organization}/${name}/${set}`, { workspace_id: ws, variable_set_id: vs }],
    [
      "tfe_project_variable_set.proj_vs",
      `${organization}/${project}/${set}`,
      { project_id: project, variable_set_id: vs },
    ],
    [
      "tfe_variable.var",
      `${organization}/${name}/${id("tfe_variable.var")}`,
      {
        workspace_id: ws,
        key: "pe2e_key",
        value: "pe2e_value",
        category: "terraform",
      },
    ],
    [
      "tfe_variable.vs_var",
      `${organization}/${vs}/${id("tfe_variable.vs_var")}`,
      {
        variable_set_id: vs,
        key: "pe2e_vs_key",
        value: "pe2e_vs_value",
        category: "terraform",
      },
    ],
    [
      "tfe_registry_provider.regprov",
      `${organization}/private/${organization}/${provider}`,
      {
        organization,
        name: provider,
        registry_name: "private",
      },
    ],
  ];
}

type FamilyProbe = Readonly<{ fixture: string; path: string }>;

function listData(body: Record<string, any>, label: string): Record<string, any>[] {
  const data = body["data"];
  if (!Array.isArray(data)) throw new Error(`${label} pagination response did not contain a data array`);
  return data as Record<string, any>[];
}

function firstResourceId(rows: readonly Record<string, any>[], name: string, label: string): string {
  const match = rows.find((row): boolean => row["attributes"]?.name === name);
  const id = match?.["id"];
  if (typeof id !== "string" || id === "") throw new Error(`${label} did not return ${name}`);
  return id;
}

/** Probe the family list contracts with a bounded page and an invalid token. */
async function runFamilyProbes(
  port: number,
  token: string,
  orgName: string,
  workspaceName: string,
  projectName: string,
): Promise<Set<string>> {
  const workspaceList = await api(
    port,
    "GET",
    `/api/v2/organizations/${orgName}/workspaces?search[name]=${encodeURIComponent(workspaceName)}&page[number]=1&page[size]=1`,
    undefined,
    token,
  );
  expect(workspaceList.status, "workspace family list probe").toBe(200);
  firstResourceId(
    listData(workspaceList.json, "workspace family list probe"),
    workspaceName,
    "workspace family list probe",
  );
  const projectList = await api(
    port,
    "GET",
    `/api/v2/organizations/${orgName}/projects?filter[names]=${encodeURIComponent(projectName)}&page[number]=1&page[size]=1`,
    undefined,
    token,
  );
  expect(projectList.status, "project family list probe").toBe(200);
  const projectId = firstResourceId(
    listData(projectList.json, "project family list probe"),
    projectName,
    "project family list probe",
  );
  const probes: FamilyProbe[] = [
    { fixture: "workspace-lifecycle", path: `/api/v2/organizations/${orgName}/workspaces?page[number]=1&page[size]=1` },
    {
      fixture: "variables-and-sets-lifecycle",
      path: `/api/v2/organizations/${orgName}/varsets?page[number]=1&page[size]=1`,
    },
    {
      fixture: "teams-and-projects-lifecycle",
      path: `/api/v2/organizations/${orgName}/teams?page[number]=1&page[size]=1`,
    },
    {
      fixture: "teams-and-projects-lifecycle",
      path: `/api/v2/organizations/${orgName}/projects?page[number]=1&page[size]=1`,
    },
    { fixture: "policies-lifecycle", path: `/api/v2/organizations/${orgName}/policy-sets?page[number]=1&page[size]=1` },
    {
      fixture: "notifications-lifecycle",
      path: `/api/v2/projects/${projectId}/notification-configurations?page[number]=1&page[size]=1`,
    },
    {
      fixture: "registry-lifecycle",
      path: `/api/v2/organizations/${orgName}/registry-modules?page[number]=1&page[size]=1`,
    },
  ];
  const passed = new Set<string>();
  for (const probe of probes) {
    const allowed = await api(port, "GET", probe.path, undefined, token);
    expect(allowed.status, `${probe.fixture} pagination probe`).toBe(200);
    const rows = listData(allowed.json, `${probe.fixture} pagination probe`);
    expect(rows.length, `${probe.fixture} page size`).toBeLessThanOrEqual(1);
    const pagination = allowed.json["meta"]?.pagination as Record<string, unknown> | undefined;
    expect(pagination?.["page-size"], `${probe.fixture} page metadata`).toBe(1);

    const denied = await api(port, "GET", probe.path, undefined, "invalid-provider-compatibility-token");
    expect([401, 403, 404], `${probe.fixture} permission probe`).toContain(denied.status);
    passed.add(probe.fixture);
  }
  return passed;
}

function providerTf(proxyPort: number): string {
  return `terraform {
  required_providers {
    tfe = { source = "hashicorp/tfe", version = "${providerVersion}" }
  }
}

variable "tfe_token" {
  type      = string
  sensitive = true
}

provider "tfe" {
  hostname        = "127.0.0.1:${proxyPort}"
  token           = var.tfe_token
  ssl_skip_verify = true
}
`;
}

// Separate from main.tf: other family transition probes regenerate main.tf.
// These resources require the v0.83+ provider and TFE API compatibility v2.1+.
function adminTf(suffix: string, phase: "baseline" | "changed" | "cleared" = "baseline"): string {
  const changed = phase === "changed";
  const text = phase === "cleared" ? "" : changed ? "Updated provider admin content" : "Provider admin content";
  return `resource "tfe_admin_general_settings" "general" {
  enable_public_registration = ${!changed}
}

resource "tfe_admin_customization_settings" "customization" {
  support_email = "${phase === "cleared" ? "" : "support@example.com"}"
  support_url_address = "support.example.com"
  internal_support_url = "${phase === "cleared" ? "" : "https://support.example.com"}"
  internal_documentation_url = "${phase === "cleared" ? "" : "https://docs.example.com"}"
  internal_tutorials_url = "${phase === "cleared" ? "" : "https://learn.example.com"}"
  login_help = "${text}"
  footer = "${text}"
  error = "${text}"
  new_user = "${text}"
  avatar_sources = { gravatar = ${changed} }
}

resource "tfe_admin_banner" "banner" {
  title = "${changed ? "Updated maintenance" : "Maintenance"}"
  body = "<strong>Provider maintenance notice</strong>"
  style = "${changed ? "warning" : "info"}"
  audience = "${changed ? "all_users" : "authenticated_only"}"
  scheduled_publish_at = ${changed ? '"2099-01-01T10:00:00Z"' : "null"}
  scheduled_expire_at = ${changed ? '"2099-01-01T12:00:00Z"' : "null"}
  timezone = ${changed ? '"Europe/London"' : "null"}
}

resource "tfe_tfpolicy_version" "tfpolicy" {
  version = "0.1.0-pe2e-${suffix}"
  official = false
  enabled = ${!changed}
  beta = ${changed}
  deprecated = ${changed}
  deprecated_reason = ${changed ? '"Provider lifecycle test"' : "null"}
  archs = [{
    os = "linux"
    arch = "amd64"
    url = "https://example.com/tfpolicy-plugin_linux_amd64.zip"
    sha = "${changed ? "b".repeat(64) : "a".repeat(64)}"
  }]
}
`;
}

async function adminSettingsSnapshot(port: number, token: string): Promise<Record<string, Record<string, unknown>>> {
  const snapshot: Record<string, Record<string, unknown>> = {};
  for (const endpoint of ["general-settings", "customization-settings"]) {
    const response = await api(port, "GET", `/api/v2/admin/${endpoint}`, undefined, token);
    expect(response.status).toBe(200);
    snapshot[endpoint] = response.json["data"].attributes;
  }
  return snapshot;
}

async function assertAdminProviderValues(
  port: number,
  token: string,
  phase: "baseline" | "changed" | "cleared",
): Promise<string> {
  const snapshot = await adminSettingsSnapshot(port, token);
  expect(snapshot["general-settings"]!["enable-public-registration"]).toBe(phase !== "changed");
  const text =
    phase === "cleared" ? "" : phase === "changed" ? "Updated provider admin content" : "Provider admin content";
  expect(snapshot["customization-settings"]!["footer"]).toBe(text);
  expect(snapshot["customization-settings"]!["login-help"]).toBe(text);
  expect(snapshot["customization-settings"]!["avatar-sources"]).toEqual([
    { source: "gravatar", enabled: phase === "changed" },
  ]);
  const banners = await api(port, "GET", "/api/v2/admin/banners", undefined, token);
  expect(banners.status).toBe(200);
  expect(banners.json["data"]).toHaveLength(1);
  const attrs = banners.json["data"][0].attributes;
  expect(attrs.style).toBe(phase === "changed" ? "warning" : "info");
  expect(attrs["scheduled-publish-at"]).toBe(phase === "changed" ? "2099-01-01T10:00:00Z" : null);
  expect(attrs["scheduled-expire-at"]).toBe(phase === "changed" ? "2099-01-01T12:00:00Z" : null);
  expect(attrs.timezone).toBe(phase === "changed" ? "Europe/London" : null);
  return banners.json["data"][0].id as string;
}

async function assertAdminProviderDestroyed(
  port: number,
  token: string,
  original: Record<string, Record<string, unknown>>,
  tfpolicyId: string,
): Promise<void> {
  const restored = await adminSettingsSnapshot(port, token);
  expect(restored["general-settings"]!["enable-public-registration"]).toBe(
    original["general-settings"]!["enable-public-registration"],
  );
  const managedStrings = [
    "support-email-address",
    "support-url-address",
    "internal-support-url",
    "internal-documentation-url",
    "internal-tutorials-url",
    "login-help",
    "footer",
    "error",
    "new-user",
  ];
  for (const key of managedStrings) {
    // go-tfe's typed model represents unset server strings as the empty string.
    expect(restored["customization-settings"]![key] ?? "").toBe(original["customization-settings"]![key] ?? "");
  }
  expect(restored["customization-settings"]!["avatar-sources"]).toEqual(
    original["customization-settings"]!["avatar-sources"],
  );
  const banners = await api(port, "GET", "/api/v2/admin/banners", undefined, token);
  expect(banners.status).toBe(200);
  expect(banners.json["data"]).toEqual([]);
  expect((await api(port, "GET", `/api/v2/admin/tfpolicy-versions/${tfpolicyId}`, undefined, token)).status).toBe(404);
}

function mainTf(suffix: string, username: string, phase: "baseline" | "changed" | "cleared" = "baseline"): string {
  const description =
    phase === "changed" ? "updated description" : phase === "cleared" ? null : "provider e2e variable set";
  const org = `pe2e-org-${suffix}`;
  return `resource "tfe_organization" "org" {
  name  = "${org}"
  email = "pe2e@example.com"
}

resource "tfe_project" "proj" {
  organization = tfe_organization.org.name
  name         = "pe2e-proj-${suffix}"
  tags         = { environment = "lab" }
}

resource "tfe_workspace" "ws" {
  organization = tfe_organization.org.name
  name         = "pe2e-ws-${suffix}"
  project_id   = tfe_project.proj.id
  auto_apply   = true
  force_delete = true
}

resource "tfe_workspace_hyok_enabled" "ws_hyok" {
  workspace_id = tfe_workspace.ws.id
}

resource "tfe_workspace" "ws2" {
  organization = tfe_organization.org.name
  name         = "pe2e-ws2-${suffix}"
  project_id   = tfe_project.proj.id
  force_delete = true
}

resource "tfe_variable" "var" {
  workspace_id = tfe_workspace.ws.id
  key          = "pe2e_key"
  value        = "pe2e_value"
  category     = "terraform"
  sensitive    = false
}

resource "tfe_variable" "var_env" {
  workspace_id = tfe_workspace.ws.id
  key          = "PE2E_ENV"
  value        = "pe2e-env-value"
  category     = "env"
  sensitive    = true
}

resource "tfe_variable_set" "vs" {
  organization = tfe_organization.org.name
  name         = "pe2e-vs-${suffix}"
  description  = ${JSON.stringify(description)}
  global       = false
}

resource "tfe_variable" "vs_var" {
  variable_set_id = tfe_variable_set.vs.id
  key             = "pe2e_vs_key"
  value           = "pe2e_vs_value"
  category        = "terraform"
}

resource "tfe_workspace_variable_set" "ws_vs" {
  workspace_id    = tfe_workspace.ws.id
  variable_set_id = tfe_variable_set.vs.id
}

resource "tfe_project_variable_set" "proj_vs" {
  project_id      = tfe_project.proj.id
  variable_set_id = tfe_variable_set.vs.id
}

resource "tfe_team" "team" {
  organization = tfe_organization.org.name
  name         = "pe2e-team-${suffix}"
}

resource "tfe_team_token" "team_tok" {
  team_id = tfe_team.team.id
}

resource "tfe_organization_membership" "member" {
  organization = tfe_organization.org.name
  email        = "pe2e+${suffix}@example.com"
}

resource "tfe_team_organization_member" "team_member" {
  team_id                    = tfe_team.team.id
  organization_membership_id = tfe_organization_membership.member.id
}

resource "tfe_team_member" "member_user" {
  team_id  = tfe_team.team.id
  username = "${username}"
}

resource "tfe_team_project_access" "team_proj_access" {
  team_id    = tfe_team.team.id
  project_id = tfe_project.proj.id
  access     = "write"
}

resource "tfe_team_access" "team_ws_access" {
  team_id      = tfe_team.team.id
  workspace_id = tfe_workspace.ws.id
  access       = "plan"
}

resource "tfe_run_trigger" "trigger" {
  workspace_id  = tfe_workspace.ws.id
  sourceable_id = tfe_workspace.ws2.id
}

resource "tfe_ssh_key" "ssh" {
  organization = tfe_organization.org.name
  name         = "pe2e-ssh-${suffix}"
  key          = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC${suffix} e2e@terrence"
}

resource "tfe_workspace_settings" "ws_settings" {
  workspace_id        = tfe_workspace.ws.id
  global_remote_state = true
  execution_mode      = "remote"
}

# --- coverage additions beyond the original smoke test ---

resource "tfe_organization_token" "org_tok" {
  organization = tfe_organization.org.name
}

resource "tfe_audit_trail_token" "audit_tok" {
  organization = tfe_organization.org.name
}

resource "tfe_team" "members_team" {
  organization = tfe_organization.org.name
  name = "pe2e-members-${suffix}"
}
resource "tfe_team" "org_members_team" {
  organization = tfe_organization.org.name
  name = "pe2e-org-members-${suffix}"
}
resource "tfe_team_members" "team_members" {
  team_id   = tfe_team.members_team.id
  usernames = ["${username}"]
}

resource "tfe_team_organization_members" "team_org_members" {
  team_id                     = tfe_team.org_members_team.id
  organization_membership_ids = [tfe_organization_membership.member.id]
}

resource "tfe_agent_pool" "pool" {
  organization = tfe_organization.org.name
  name         = "pe2e-pool-${suffix}"
}

resource "tfe_agent_token" "agent_tok" {
  agent_pool_id = tfe_agent_pool.pool.id
  description   = "pe2e agent token ${suffix}"
}

resource "tfe_oauth_client" "client" {
  organization     = tfe_organization.org.name
  name             = "pe2e-oauth-${suffix}"
  api_url          = "https://api.github.com"
  http_url         = "https://github.com"
  oauth_token      = "ghp_pe2e_${suffix}"
  service_provider = "github"
}

resource "tfe_oauth_client" "ado" {
  organization     = tfe_organization.org.name
  name             = "pe2e-ado-${suffix}"
  api_url          = "https://dev.azure.com"
  http_url         = "https://dev.azure.com"
  oauth_token      = "pe2e-ado-${suffix}"
  service_provider = "ado_services"
  ado_org_name     = "pe2e-ado-org-${suffix}"
}

resource "tfe_project_oauth_client" "proj_oc" {
  project_id      = tfe_project.proj.id
  oauth_client_id = tfe_oauth_client.client.id
}

resource "tfe_policy" "policy" {
  organization = tfe_organization.org.name
  name         = "pe2e-policy-${suffix}"
  kind         = "sentinel"
  enforce_mode = "advisory"
  policy       = "main = rule { true }"
}

resource "tfe_sentinel_policy" "spolicy" {
  organization = tfe_organization.org.name
  name         = "pe2e-spolicy-${suffix}"
  enforce_mode = "advisory"
  policy       = "main = rule { true }"
}

resource "tfe_policy_set" "ps" {
  organization = tfe_organization.org.name
  name         = "pe2e-ps-${suffix}"
  policy_ids   = [tfe_policy.policy.id]
}

resource "tfe_policy_set" "native_managed" {
  organization        = tfe_organization.org.name
  name                = "pe2e-native-managed-${suffix}"
  kind                = "tfpolicy"
  policy_tool_version = "managed"
}

resource "tfe_workspace_policy_set" "ws_ps" {
  policy_set_id = tfe_policy_set.ps.id
  workspace_id  = tfe_workspace.ws.id
}

resource "tfe_project_policy_set" "project_ps" {
  policy_set_id = tfe_policy_set.ps.id
  project_id    = tfe_project.proj.id
}

resource "tfe_organization_run_task" "task" {
  organization = tfe_organization.org.name
  name         = "pe2e-task-${suffix}"
  url          = "https://pe2e.example.com/task"
  category     = "task"
}

resource "tfe_workspace_run_task" "ws_task" {
  workspace_id      = tfe_workspace.ws.id
  task_id           = tfe_organization_run_task.task.id
  enforcement_level = "advisory"
  stages            = ["pre_plan"]
}

resource "tfe_notification_configuration" "nc" {
  workspace_id     = tfe_workspace.ws.id
  name             = "pe2e-nc-${suffix}"
  url              = "https://pe2e.example.com/nc"
  destination_type = "generic"
  triggers         = ["run:completed"]
  token            = "pe2e-nc-token"
}

resource "tfe_project_notification_configuration" "project_nc" {
  project_id       = tfe_project.proj.id
  name             = "pe2e-prj-nc-${suffix}"
  url              = "https://pe2e.example.com/nc"
  destination_type = "generic"
  triggers         = ["run:completed"]
  token            = "pe2e-nc-token"
}

# --- coverage batch 2: org/platform resources with backend support ---

resource "tfe_policy_set_parameter" "p_param" {
  key           = "pe2e_param"
  value         = "pe2e_param_value"
  policy_set_id = tfe_policy_set.ps.id
}

# Tag selectors and explicit workspace/project associations are mutually
# exclusive upstream. Keep their lifecycles on distinct policy sets so parallel
# creation exercises valid configurations rather than racing incompatible scopes.
resource "tfe_policy_set" "tag_scoped" {
  organization    = tfe_organization.org.name
  name            = "pe2e-ps-tags-${suffix}"
  tag_match_logic = "any"
}

resource "tfe_tag_policy_set" "tag_inc" {
  policy_set_id = tfe_policy_set.tag_scoped.id
  key           = "pe2e-tag-inc-${suffix}"
  value         = "pe2e-value"
}

resource "tfe_tag_policy_set_exclusion" "tag_exc" {
  policy_set_id = tfe_policy_set.tag_scoped.id
  key           = "pe2e-tag-exc-${suffix}"
}

resource "tfe_project_policy_set_exclusion" "proj_ps_excl" {
  policy_set_id = tfe_policy_set.ps.id
  project_id    = tfe_project.proj.id
}

resource "tfe_team_notification_configuration" "tn" {
  team_id          = tfe_team.team.id
  name             = "pe2e-team-nc-${suffix}"
  destination_type = "generic"
  url              = "https://pe2e.example.com/team-nc"
  triggers         = ["change_request:created"]
}

resource "tfe_workspace_policy_set_exclusion" "ws_excl" {
  policy_set_id = tfe_policy_set.ps.id
  workspace_id  = tfe_workspace.ws2.id
}

resource "tfe_data_retention_policy" "drp" {
  organization = tfe_organization.org.name
  delete_older_than {
    days = 30
  }
}

resource "tfe_organization_default_settings" "ods" {
  organization           = tfe_organization.org.name
  default_execution_mode = "${phase === "changed" ? "agent" : "remote"}"
  default_agent_pool_id  = ${phase === "changed" ? "tfe_agent_pool.pool.id" : "null"}
}

# --- coverage batch 3: admin/version/platform resources (site-admin token) ---

resource "tfe_terraform_version" "tfver" {
  version = "1.15.8-pe2e-${suffix}"
  url     = "https://releases.hashicorp.com/terraform/1.15.8/terraform_1.15.8_linux_amd64.zip"
  sha     = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2"
  beta    = false
}

resource "tfe_sentinel_version" "sentver" {
  version = "0.41.0-pe2e-${suffix}"
  url     = "https://releases.hashicorp.com/sentinel/0.41.0/sentinel_0.41.0_linux_amd64.zip"
  sha     = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c"
}

resource "tfe_opa_version" "opaver" {
  version = "0.60.0-pe2e-${suffix}"
  url     = "https://github.com/open-policy-agent/opa/releases/download/v0.60.0/opa_linux_amd64_static"
  sha     = "c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e"
}

resource "tfe_admin_smtp_settings" "smtp" {
  enabled  = true
  host     = "smtp.pe2e.example.com"
  port     = 587
  username = "pe2e-smtp-user"
  password = "pe2e-smtp-password"
  sender   = "pe2e@example.com"
  auth     = "login"
}

# --- coverage batch 4: private registry ---

resource "tfe_registry_provider" "regprov" {
  name          = "pe2e-prov-${suffix}"
  organization  = tfe_organization.org.name
  registry_name = "private"
}

resource "tfe_organization_run_task_global_settings" "rgs" {
  task_id           = tfe_organization_run_task.task.id
  enforcement_level = "advisory"
  stages            = ["pre_plan", "post_plan"]
}

resource "tfe_project_settings" "proj_settings" {
  project_id             = tfe_project.proj.id
  default_execution_mode = "remote"
}

resource "tfe_provider_set" "pset" {
  name            = "pe2e-pset-${suffix}"
  organization    = tfe_organization.org.name
  provider_source = "registry.terraform.io/hashicorp/aws"
  global          = true
  provider_config_hcl = <<-EOT
  version = "~> 5.0"
EOT
}

resource "tfe_agent_pool_allowed_workspaces" "apaw" {
  agent_pool_id        = tfe_agent_pool.pool.id
  allowed_workspace_ids = [tfe_workspace.ws.id]
}

resource "tfe_agent_pool_allowed_projects" "apap" {
  agent_pool_id     = tfe_agent_pool.pool.id
  allowed_project_ids = [tfe_project.proj.id]
}

resource "tfe_agent_pool_excluded_workspaces" "apexw" {
  agent_pool_id          = tfe_agent_pool.pool.id
  excluded_workspace_ids = [tfe_workspace.ws2.id]
}

resource "tfe_org_max_token_ttl_policy" "ottl" {
  organization             = tfe_organization.org.name
  org_token_max_ttl        = "1d"
  team_token_max_ttl       = "2d"
  user_token_max_ttl       = "1w"
  audit_trail_token_max_ttl = "2w"
}

resource "tfe_registry_module" "regmod" {
  name            = "pe2e-mod-${suffix}"
  organization    = tfe_organization.org.name
  registry_name   = "private"
  module_provider = "aws"
}

resource "tfe_registry_artifact_tag" "module_tags" {
  artifact = { type = "registry-module", id = tfe_registry_module.regmod.id }
  tags = [{ key = "environment", value = "provider-e2e" }, { key = "empty", value = "" }]
}

resource "tfe_registry_artifact_tag" "provider_tags" {
  artifact = { type = "registry-provider", id = tfe_registry_provider.regprov.id }
  tags = [{ key = "environment", value = "provider-e2e" }, { key = "empty", value = "" }]
}

resource "tfe_test_variable" "test_var" {
  organization    = tfe_organization.org.name
  module_name     = tfe_registry_module.regmod.name
  module_provider = tfe_registry_module.regmod.module_provider
  key             = "e2e_test_key"
  category        = "env"
  value           = "e2e-test-value"
}

resource "tfe_registry_gpg_key" "gpg_key" {
  organization = tfe_organization.org.name
  ascii_armor  = <<-EOT
-----BEGIN PGP PUBLIC KEY BLOCK-----

mQENBGp0dyQBCACdC2AJzTVlMmvNx/T6Nu8uIlVlb4ThPwZy3oz2qCfPscs8b1Zy
Hckf3ZtaCutCUtbLQh94xGwZxc8dmVs3DGz1c0w06bmO6lzQ56JH1XmBCK8bKR6A
SVCD5fYUBDS9o+sOrFjcDaRiXwpLH8/skxeo/+henntduUHwtGjI1eIKI0rSyIiY
n3m6kVF4JdYopLEUZ6BOe5tW6ik1j3afG5gj0dYU2qkW4A0Edh0/eSGVHu2a7LNX
bSV76IW8+vxtKZIuHS4Oy8GigVSCPQVU47WpC8mWvtQ7QudNx8tG9OtPLpRFaLEy
BynWeb3JnFiin0q+bJpZz+EMACK+L4ejiSAxABEBAAG0HlRlcnJlbmNlIEUyRSA8
ZTJlQGV4YW1wbGUuY29tPokBTwQTAQoAORYhBDFvdNIhedDpsgZcteheaAck9deV
BQJqdHckAxsvBAULCQgHAgYVCgkICwIEFgIDAQIeAQIXgAAKCRDoXmgHJPXXlYgJ
B/9urXrHjjGtI7wQ/J2Xy9LSNwUShXO3TIkU6M5fK3Yh3CMqC8o/az/oEjcLyzNX
Hwkv8Vw2mGVl9OurZemnksaHjBvx01qNz1FTawbuSrCcjnFnZh2o+Uo0AAEKu9Pd
E+T1NOif9atCf4x+jmSnlCZt91ZvPxZzpESfapo/PWOxyTXqtCpkXfOB1z+y881M
feOUTGQAG25jd0/2SJwJHDvbbPbCNs/nZbJYPVE65G3eUUMhx17NhBIZJwPaJoXR
FMde0pNlcQAzlmbwqmiap4mSTYtSXjiOEwZlTqw8Wb0SJeiKz8C/FmOaJit5fBFo
dl3Sige1Ys4Ql7vIKqx0Rl04
=UNxX
-----END PGP PUBLIC KEY BLOCK-----
EOT
}

resource "tfe_aws_oidc_configuration" "aws_oidc" {
  organization = tfe_organization.org.name
  role_arn     = "arn:aws:iam::123456789012:role/pe2e-oidc-role"
}

resource "tfe_azure_oidc_configuration" "azure_oidc" {
  organization    = tfe_organization.org.name
  client_id       = "00000000-0000-0000-0000-000000000001"
  subscription_id = "00000000-0000-0000-0000-000000000002"
  tenant_id       = "00000000-0000-0000-0000-000000000003"
}

resource "tfe_gcp_oidc_configuration" "gcp_oidc" {
  organization            = tfe_organization.org.name
  project_number          = "123456789012"
  service_account_email   = "pe2e-sa@gcp-project.iam.gserviceaccount.com"
  workload_provider_name  = "projects/123456789012/locations/global/workloadIdentityPools/pool/providers/provider"
}

resource "tfe_vault_oidc_configuration" "vault_oidc" {
  organization = tfe_organization.org.name
  address      = "https://vault.example.com"
  namespace    = "admin"
  role_name    = "pe2e-role"
}

resource "tfe_hyok_configuration" "hyok" {
  organization            = tfe_organization.org.name
  name                    = "pe2e-hyok-${suffix}"
  kek_id                  = "arn:aws:kms:us-east-1:123456789012:key/pe2e-kek"
  agent_pool_id           = tfe_agent_pool.pool.id
  oidc_configuration_id   = tfe_vault_oidc_configuration.vault_oidc.id
  oidc_configuration_type = "vault"
}

resource "tfe_saml_settings" "saml" {
  idp_cert = <<-EOT
-----BEGIN CERTIFICATE-----
MIIDCTCCAfGgAwIBAgIUEJYth31uZD/ISbnf2jBNHHs5QTswDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJcGUyZS1zYW1sMB4XDTI2MDgwNjA4MTE0NFoXDTM2MDgw
MzA4MTE0NFowFDESMBAGA1UEAwwJcGUyZS1zYW1sMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAnMuEDDS/IpVp1SIK7EMkUPf1Vm1Eehzbah3RuWG5aKDx
tILt9u5LYCI/uYwmMcqLmeAx+tUzpzzSNobYsXGIK1CMaFIM8gfdWfGwV/V3Ls8E
4yvxA/7/gH0o0QN3TfudGd7MAIJE2OPqWggyfWD2IatKbjREjbHNkuzvUKMv5LJ4
GaxVOBK3jjNw7z+k8TwNsYzRJB1m+q2MX5hR5ZF1m41PXIWKmcsoeW1c43l0pvXF
0/GY2QHyMDucBJpXdH8HfLHIa6CgMgS3yEODyM1On+779Gz23NlAJqxZCBemnDZ7
2LO3azAStOi9gRyBpmbh7kf1yHzcBK3IS4cRWxCPowIDAQABo1MwUTAdBgNVHQ4E
FgQUeDxXMacJKKGyJ4UdMAytce/ZXoQwHwYDVR0jBBgwFoAUeDxXMacJKKGyJ4Ud
MAytce/ZXoQwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAJzV2
fMNpnPDeH0QM42LFRseN3djaBNVKkQ3qHhha6s8vUBCGHjbyMkaoCOnP+7BgK0ka
WeSqPnOsbslao5Egf1hAc+SGDXYQKv1mlXS1869RpWnMsxS+aX85E4l9y73GcTNj
aKe/LSjSp3gyho06nIX/YS5eYc8KQTaQZU53gVf1fs9/tamCfHwGR0ejxYsCwmZy
4uiTnJq/mJGqIkROozLuvsxtXRePIawTRqwmkyJLFrPNdY0Kal6ieQwfq89Rn5VY
OGMnxsBKUikIADzpC0yRNRNj59RVPprxNespSBF7l96neB5dcgFMAX/MMIAcYHYr
etdW1cufqHhJK0JwAA==
-----END CERTIFICATE-----
EOT
  slo_endpoint_url = "https://saml.pe2e.example.com/slo"
  sso_endpoint_url = "https://saml.pe2e.example.com/sso"
}

resource "tfe_saml_idp_certificate" "managed" {
  display_name = "pe2e-managed-idp"
  cert = <<-EOT
${readFileSync(join(import.meta.dir, "../fixtures/idp-cert.pem"), "utf8")}
EOT
  depends_on = [tfe_saml_settings.saml]
}

resource "tfe_scim_settings" "scim" {
  depends_on = [tfe_saml_settings.saml]
}

resource "tfe_scim_token" "scim_tok" {
  description = "pe2e-scim-token-${suffix}"
  depends_on  = [tfe_scim_settings.scim]
}
`;
}

// Every data source the tfe provider exposes whose backing object the main
// config creates (i.e. every data source Terrence can serve). Each depends_on
// the resource(s) it reads, so Terraform defers the read until AFTER that
// resource is created in apply (a data source referencing a same-apply
// resource is otherwise read at plan time, before anything exists).
function outputsTf(): string {
  return `data "tfe_organizations" "d_orgs" {
  depends_on = [tfe_organization.org]
}
data "tfe_organization" "d_org" {
  name       = tfe_organization.org.name
  depends_on = [tfe_organization.org]
}
data "tfe_workspace" "d_ws" {
  name         = tfe_workspace.ws.name
  organization = tfe_organization.org.name
  depends_on   = [tfe_workspace.ws]
}
data "tfe_workspace" "d_ws2" {
  name         = tfe_workspace.ws2.name
  organization = tfe_organization.org.name
  depends_on   = [tfe_workspace.ws2]
}
data "tfe_workspace_ids" "d_wsids" {
  organization = tfe_organization.org.name
  names        = [tfe_workspace.ws.name, tfe_workspace.ws2.name]
  depends_on   = [tfe_organization.org, tfe_workspace.ws, tfe_workspace.ws2]
}
data "tfe_project" "d_proj" {
  name         = tfe_project.proj.name
  organization = tfe_organization.org.name
  depends_on   = [tfe_project.proj]
}
data "tfe_projects" "d_projs" {
  organization = tfe_organization.org.name
  depends_on   = [tfe_organization.org, tfe_project.proj]
}
data "tfe_team" "d_team" {
  name         = tfe_team.team.name
  organization = tfe_organization.org.name
  depends_on   = [tfe_team.team]
}
data "tfe_teams" "d_teams" {
  organization = tfe_organization.org.name
  // The no-op plan check compares this read across apply and plan: it must
  // postdate every team creation, otherwise an apply-time read can miss a
  // team created later in the same apply and the next plan spuriously diffs.
  depends_on   = [tfe_organization.org, tfe_team.team, tfe_team.members_team, tfe_team.org_members_team]
}
data "tfe_variable_set" "d_vs" {
  name         = tfe_variable_set.vs.name
  organization = tfe_organization.org.name
  depends_on   = [tfe_variable_set.vs]
}
data "tfe_variables" "d_vars_vs" {
  variable_set_id = tfe_variable_set.vs.id
  depends_on      = [tfe_variable_set.vs, tfe_variable.vs_var]
}
data "tfe_variables" "d_vars_ws" {
  workspace_id = tfe_workspace.ws.id
  depends_on   = [tfe_workspace.ws, tfe_variable.var, tfe_variable.var_env]
}
data "tfe_ssh_key" "d_ssh" {
  name         = tfe_ssh_key.ssh.name
  organization = tfe_organization.org.name
  depends_on   = [tfe_ssh_key.ssh]
}
data "tfe_organization_membership" "d_member" {
  organization = tfe_organization.org.name
  email        = tfe_organization_membership.member.email
  depends_on   = [tfe_organization_membership.member]
}
data "tfe_organization_members" "d_members" {
  organization = tfe_organization.org.name
  depends_on   = [tfe_organization.org]
}
data "tfe_team_access" "d_access" {
  team_id      = tfe_team.team.id
  workspace_id = tfe_workspace.ws.id
  depends_on   = [tfe_team_access.team_ws_access]
}
data "tfe_team_project_access" "d_proj_access" {
  team_id    = tfe_team.team.id
  project_id = tfe_project.proj.id
  depends_on = [tfe_team_project_access.team_proj_access]
}
data "tfe_policy_set" "d_ps" {
  name         = tfe_policy_set.ps.name
  organization = tfe_organization.org.name
  depends_on   = [tfe_policy_set.ps]
}
data "tfe_oauth_client" "d_oc" {
  organization     = tfe_organization.org.name
  name             = tfe_oauth_client.client.name
  service_provider = "github"
  depends_on       = [tfe_oauth_client.client]
}
data "tfe_agent_pool" "d_pool" {
  name         = tfe_agent_pool.pool.name
  organization = tfe_organization.org.name
  depends_on   = [tfe_agent_pool.pool]
}
data "tfe_current_user" "d_me" {}
data "tfe_organization_run_task" "d_task" {
  name         = tfe_organization_run_task.task.name
  organization = tfe_organization.org.name
  depends_on   = [tfe_organization_run_task.task]
}
data "tfe_workspace_run_task" "d_ws_task" {
  workspace_id = tfe_workspace.ws.id
  task_id      = tfe_organization_run_task.task.id
  depends_on   = [tfe_workspace_run_task.ws_task]
}
data "tfe_registry_provider" "d_regprov" {
  organization  = tfe_organization.org.name
  registry_name = "private"
  name          = tfe_registry_provider.regprov.name
  depends_on    = [tfe_registry_provider.regprov]
}
data "tfe_registry_providers" "d_regprovs" {
  organization  = tfe_organization.org.name
  registry_name = "private"
  depends_on    = [tfe_registry_provider.regprov]
}
data "tfe_admin_smtp_settings" "d_smtp" {
  depends_on = [tfe_admin_smtp_settings.smtp]
}
data "tfe_organization_tags" "d_tags" {
  organization = tfe_organization.org.name
  depends_on   = [tfe_organization.org]
}
data "tfe_ip_ranges" "d_ipr" {}
data "tfe_org_max_token_ttl_policy" "d_ottl" {
  organization = tfe_organization.org.name
  depends_on   = [tfe_org_max_token_ttl_policy.ottl]
}
data "tfe_registry_artifact_tags" "d_module_tags" {
  artifact = { type = "registry-module", id = tfe_registry_module.regmod.id }
  depends_on = [tfe_registry_artifact_tag.module_tags]
}
output "ds_module_tags" { value = { for tag in data.tfe_registry_artifact_tags.d_module_tags.tags : tag.key => tag.value } }
data "tfe_registry_artifact_tags" "d_provider_tags" {
  artifact = { type = "registry-provider", id = tfe_registry_provider.regprov.id }
  depends_on = [tfe_registry_artifact_tag.provider_tags]
}
output "ds_provider_tags" { value = { for tag in data.tfe_registry_artifact_tags.d_provider_tags.tags : tag.key => tag.value } }
data "tfe_registry_module" "d_regmod" {
  organization    = tfe_organization.org.name
  namespace       = tfe_organization.org.name
  registry_name   = "private"
  name            = tfe_registry_module.regmod.name
  module_provider = "aws"
  depends_on      = [tfe_registry_module.regmod]
}
data "tfe_saml_settings" "d_saml" {
  depends_on = [tfe_saml_settings.saml]
}
data "tfe_saml_idp_certificate" "d_idp" {
  id = tfe_saml_idp_certificate.managed.id
}
data "tfe_saml_idp_certificates" "d_idps" {
  display_name_match = "PE2E-MANAGED"
  depends_on = [tfe_saml_idp_certificate.managed]
}
data "tfe_scim_settings" "d_scim" {
  depends_on = [tfe_scim_settings.scim]
}
data "tfe_provider_set" "d_pset" {
  organization = tfe_organization.org.name
  name         = tfe_provider_set.pset.name
  depends_on   = [tfe_provider_set.pset]
}
data "tfe_registry_gpg_key" "d_gpg" {
  id           = tfe_registry_gpg_key.gpg_key.id
  organization = tfe_organization.org.name
  depends_on   = [tfe_registry_gpg_key.gpg_key]
}
data "tfe_registry_gpg_keys" "d_gpgs" {
  organization = tfe_organization.org.name
  depends_on   = [tfe_registry_gpg_key.gpg_key]
}

output "ds_org_name"     { value = data.tfe_organization.d_org.name }
output "ds_orgs_names"   { value = data.tfe_organizations.d_orgs.names }
output "ds_ws_name"      { value = data.tfe_workspace.d_ws.name }
output "ds_ws2_name"     { value = data.tfe_workspace.d_ws2.name }
output "ds_wsids_full"   { value = data.tfe_workspace_ids.d_wsids.full_names }
output "hyid"            { value = tfe_hyok_configuration.hyok.id }
output "ds_proj_name"    { value = data.tfe_project.d_proj.name }
output "ds_proj_env"     { value = data.tfe_project.d_proj.effective_tags["environment"] }
output "ds_projs_names"  { value = [for p in data.tfe_projects.d_projs.projects : p.name] }
output "ds_team_name"    { value = data.tfe_team.d_team.name }
output "ds_teams_names"  { value = data.tfe_teams.d_teams.names }
output "ds_vs_name"      { value = data.tfe_variable_set.d_vs.name }
output "ds_vars_vs_count" { value = length(data.tfe_variables.d_vars_vs.terraform) }
output "ds_vars_ws_count" { value = length(data.tfe_variables.d_vars_ws.terraform) }
output "ds_ssh_name"     { value = data.tfe_ssh_key.d_ssh.name }
output "ds_member_email" { value = data.tfe_organization_membership.d_member.email }
output "ds_members_count" { value = length(data.tfe_organization_members.d_members.members) }
output "ds_access"       { value = data.tfe_team_access.d_access.access }
output "ds_proj_access"  { value = data.tfe_team_project_access.d_proj_access.access }
output "ds_ps_name"      { value = data.tfe_policy_set.d_ps.name }
output "ado_org_name" { value = tfe_oauth_client.ado.ado_org_name }
output "ado_oauth_token_id" { value = tfe_oauth_client.ado.oauth_token_id }
output "ado_service_provider" { value = tfe_oauth_client.ado.service_provider }
output "ds_oc_name"      { value = data.tfe_oauth_client.d_oc.name }
output "ds_pool_name"    { value = data.tfe_agent_pool.d_pool.name }
output "ds_me_username"  { value = data.tfe_current_user.d_me.username }
output "ds_task_name"    { value = data.tfe_organization_run_task.d_task.name }
output "ds_ws_task_level" { value = data.tfe_workspace_run_task.d_ws_task.enforcement_level }
output "ds_regprov_name"   { value = data.tfe_registry_provider.d_regprov.name }
output "ds_regprovs_count" { value = length(data.tfe_registry_providers.d_regprovs.providers) }
output "ds_smtp_sender"     { value = data.tfe_admin_smtp_settings.d_smtp.sender }
output "ds_tags_count"      { value = length(data.tfe_organization_tags.d_tags.tags) }
output "ds_ipr_api_count"   { value = length(data.tfe_ip_ranges.d_ipr.api) }
output "ds_ottl_org_ttl"    { value = data.tfe_org_max_token_ttl_policy.d_ottl.org_token_max_ttl }
output "ds_regmod_name"     { value = data.tfe_registry_module.d_regmod.name }
output "ds_idp_name" { value = data.tfe_saml_idp_certificate.d_idp.display_name }
output "ds_idp_role" { value = data.tfe_saml_idp_certificate.d_idp.cert_role }
output "ds_idps_count" { value = length(data.tfe_saml_idp_certificates.d_idps.certificates) }
output "ds_saml_enabled"    { value = data.tfe_saml_settings.d_saml.enabled }
output "ds_scim_enabled"    { value = data.tfe_scim_settings.d_scim.enabled }
output "ds_pset_name"       { value = data.tfe_provider_set.d_pset.name }
output "ds_gpg_armor"       { value = data.tfe_registry_gpg_key.d_gpg.ascii_armor }
output "ds_gpgs_count"      { value = length(data.tfe_registry_gpg_keys.d_gpgs.keys) }
`;
}

// Reads the real run's outputs from the workspace state (tfe_outputs),
// written into the workspace only after planAndApply commits a state version.
function stateOutputsTf(suffix: string, scimMapping = ""): string {
  return `data "tfe_outputs" "d_out" {
  workspace    = "pe2e-ws-${suffix}"
  organization = "pe2e-org-${suffix}"
}
output "run_output_value" { value = data.tfe_outputs.d_out.nonsensitive_values["probe_output"] }
output "run_output_hostname" { value = data.tfe_outputs.d_out.hostname }
${scimMapping}
`;
}

async function planAndApply(
  port: number,
  token: string,
  orgName: string,
  wsName: string,
  workDir: string,
): Promise<void> {
  const list = await api(port, "GET", `/api/v2/organizations/${orgName}/workspaces`, undefined, token);
  expect(list.status).toBe(200);
  const ws = list.json["data"].find((w: any): boolean => w.attributes.name === wsName);
  expect(ws).toBeDefined();
  const wsId = ws.id as string;

  const cv = await api(
    port,
    "POST",
    `/api/v2/workspaces/${wsId}/configuration-versions`,
    {
      data: { type: "configuration-versions", attributes: { "auto-queue-runs": true } },
    },
    token,
  );
  expect(cv.status).toBe(201);
  const cvId = cv.json["data"].id as string;

  const cfgDir = join(workDir, "run-config");
  await mkdir(cfgDir, { recursive: true });
  await writeFile(
    join(cfgDir, "main.tf"),
    `terraform {
  required_providers {
    null = { source = "hashicorp/null", version = "~> 3.2" }
  }
}

resource "null_resource" "probe" {
  provisioner "local-exec" {
    command = "echo PROVIDER_E2E_OK && uname -a"
  }
}

output "probe_output" {
  value = "probe-value-pe2e"
}
`,
  );
  const tarProc = Bun.spawn(["tar", "-czf", join(workDir, "config.tar.gz"), "-C", cfgDir, "."]);
  if ((await tarProc.exited) !== 0) throw new Error("tar failed");

  const upload = await fetchWithRateLimitRetry(
    `http://127.0.0.1:${port}/api/v2/configuration-versions/${cvId}/upload`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        Authorization: `Bearer ${token}`,
      },
      body: await Bun.file(join(workDir, "config.tar.gz")).arrayBuffer(),
    },
  );
  expect(upload.status).toBe(200);

  const run = await api(
    port,
    "POST",
    "/api/v2/runs",
    {
      data: {
        type: "runs",
        attributes: { "auto-apply": true, message: "provider e2e apply" },
        relationships: {
          workspace: { data: { type: "workspaces", id: wsId } },
          "configuration-version": { data: { type: "configuration-versions", id: cvId } },
        },
      },
    },
    token,
  );
  expect(run.status).toBe(201);
  const runId = run.json["data"].id as string;

  let status = "";
  for (let i = 0; i < 240; i++) {
    await sleep(2000);
    const r = await api(port, "GET", `/api/v2/runs/${runId}`, undefined, token);
    status = r.json["data"].attributes.status as string;
    if (status === "applied") break;
    if (["errored", "canceled", "discarded", "force_canceled"].includes(status)) {
      const planLog = await api(port, "GET", `/api/v2/runs/${runId}/plan/log`, undefined, token);
      const applyLog = await api(port, "GET", `/api/v2/runs/${runId}/apply/log`, undefined, token);
      throw new Error(
        `run ${runId} ended with status "${status}":\n--- plan ---\n${planLog.text.slice(-1500)}\n--- apply ---\n${applyLog.text.slice(-1500)}`,
      );
    }
  }
  expect(status, `run ${runId} did not reach applied`).toBe("applied");

  // The state version is committed together with the run status, but under
  // full-suite load the request can still race the commit. Poll for it.
  let sv = await api(port, "GET", `/api/v2/workspaces/${wsId}/current-state-version`, undefined, token);
  for (let i = 0; i < 60 && sv.status !== 200; i++) {
    await sleep(500);
    sv = await api(port, "GET", `/api/v2/workspaces/${wsId}/current-state-version`, undefined, token);
  }
  expect(
    sv.status,
    `current-state-version for workspace ${wsId} did not become available (last status ${sv.status}): ${sv.text.slice(0, 300)}`,
  ).toBe(200);
  const resources = sv.json["data"].attributes.resources as { name: string; type: string }[];
  expect(resources.some((r): boolean => r.name === "probe" && r.type === "null_resource")).toBe(true);

  const apply = await api(port, "GET", `/api/v2/runs/${runId}/apply`, undefined, token);
  const logUrl = apply.json["data"].attributes["log-read-url"] as string;
  const logRes = await fetch(logUrl);
  expect(logRes.ok).toBe(true);
  const logText = await logRes.text();
  expect(logText).toContain("Apply complete");
}

describe("tfe provider e2e", () => {
  beforeAll(async () => {
    // Sweep STALE E2E/test dirs left by interrupted/killed runs (SIGKILL
    // never reaches each file's afterAll/teardown). The backend dirs
    // (~222-309 MB on tmpfs) accumulate and OOM-kill the container if left
    // behind. Only delete dirs older than 10 minutes — bun runs test files
    // concurrently, so active shared setup dirs (recent mtime) must be spared.
    // An old dir is still skipped when any live process has it open (an active
    // backend from a long-running parallel test), so the sweep can never
    // delete a working directory.
    const now = Date.now();
    const dirIsOpen = (dirName: string): boolean => {
      const prefix = join(tmpdir(), dirName);
      try {
        for (const pid of readdirSync("/proc")) {
          if (!/^\d+$/.test(pid)) continue;
          try {
            for (const fd of readdirSync(`/proc/${pid}/fd`)) {
              try {
                const link = readlinkSync(`/proc/${pid}/fd/${fd}`);
                if (link.startsWith(prefix)) return true;
              } catch {
                /* fd vanished */
              }
            }
            try {
              if (readlinkSync(`/proc/${pid}/cwd`).startsWith(prefix)) return true;
            } catch {
              /* process exited */
            }
          } catch {
            /* no access */
          }
        }
      } catch {
        // /proc unavailable — fail CLOSED: treat the dir as in use rather
        // than risk deleting an active backend.
        return true;
      }
      return false;
    };
    for (const name of readdirSync(tmpdir())) {
      // Sweep stale roots from prior runs (old and current prefixes: the
      // prefixes were shortened to leave AF_UNIX socket headroom, but dirs
      // from earlier runs still need cleanup).
      if (
        !(
          name.startsWith("terrence-test-") ||
          name.startsWith("terrence-provider-e2e-") ||
          name.startsWith("terrence-profile-") ||
          name.startsWith("tpe2e-") ||
          name.startsWith("te2e-")
        )
      )
        continue;
      try {
        const st = statSync(join(tmpdir(), name));
        if (st.mtimeMs < now - 10 * 60 * 1000 && !dirIsOpen(name)) {
          await rm(join(tmpdir(), name), { recursive: true, force: true }).catch(() => undefined);
        }
      } catch {
        /* ignore races */
      }
    }
    const { ensureBinary } = await import("../../src/binaryManager");
    const { sha256File } = await import("../../src/lib/file-hash");
    if (["1", "true"].includes(process.env["ALLOW_UNVERIFIED_CHECKSUMS"]?.toLowerCase() ?? ""))
      throw new Error("Compatibility tests require verified CLI checksums");
    // Upstream registry lookups are occasionally transient (CI runners share
    // egress); retry each download before giving the whole file up.
    const ensureWithRetry = async (tool: "terraform" | "tofu"): Promise<Awaited<ReturnType<typeof ensureBinary>>> => {
      let last: Awaited<ReturnType<typeof ensureBinary>> = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await sleep(5_000 * attempt);
        try {
          const version =
            process.env[`TERRENCE_E2E_${tool.toUpperCase()}_VERSION`] ??
            (matrixTier === "canary"
              ? "latest"
              : matrixTier === "floor"
                ? cliMatrix[tool].floor
                : cliMatrix[tool].current);
          if (!/^(?:latest|\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]+)?)$/.test(version))
            throw new Error("Compatibility tests require an exact CLI version or latest canary");
          last = await ensureBinary(tool, version);
        } catch {
          last = null;
        }
        if (last !== null) return last;
      }
      return null;
    };
    for (const tool of ["terraform", "tofu"] as const) {
      if (e2eCliFilter !== null && e2eCliFilter !== tool) continue;
      const binary = await ensureWithRetry(tool);
      if (binary === null) throw new Error(`Could not obtain ${tool} binary`);
      const integrity = JSON.parse(await readFile(join(dirname(binary.binaryPath), ".integrity.json"), "utf8")) as {
        tool: string;
        version: string;
        binarySha256: string;
      };
      const digest = await sha256File(binary.binaryPath);
      if (
        binary.tool !== tool ||
        integrity.tool !== tool ||
        integrity.version !== binary.version ||
        integrity.binarySha256 !== digest
      )
        throw new Error(`Compatibility tests require a verified managed ${tool} binary`);
      binaryDigests.set(binary.binaryPath, digest);
      if (tool === "terraform") terraformBin = binary.binaryPath;
      else tofuBin = binary.binaryPath;
    }
  }, 300_000);

  test("an unavailable PostgreSQL target fails instead of falling back to SQLite", async () => {
    const previous = process.env["DATABASE_URL"];
    const directory = createOperationalTestDirectory(
      "terrence-provider-unavailable-",
      process.env["TERRENCE_E2E_ROOT"],
    );
    let backend: Backend | undefined;
    try {
      process.env["DATABASE_URL"] = `postgres://unused:unused@127.0.0.1:${await freeOperationalTestPort()}/unavailable`;
      let failure: unknown;
      try {
        backend = await startBackend(directory, "terraform");
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
    } finally {
      if (previous === undefined) delete process.env["DATABASE_URL"];
      else process.env["DATABASE_URL"] = previous;
      if (backend) {
        await terminateManagedProcess(backend.proc);
        await backend.dropDatabase();
        await rm(backend.dbDir, { recursive: true, force: true });
      }
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  for (const cliName of ["terraform", "tofu"] as const) {
    if (e2eCliFilter !== null && cliName !== e2eCliFilter) continue;
    test(`tracked hashicorp/tfe provider: full lifecycle against Terrence via ${cliName} CLI`, async () => {
      const bin = cliName === "terraform" ? terraformBin : tofuBin;
      const suffix = operationalFixtureSuffix(fixtureSeed, cliName);
      // Short prefix on purpose: the sandboxed cli() harness sets TMPDIR to
      // <workDir>/config-*/tmp and terraform's go-plugin binds its provider
      // socket there, where AF_UNIX paths cap at 107 usable bytes. A deeper
      // tree fails plugin startup with "bind: invalid argument" as a
      // socket-suffix-length-dependent flake (see assertCliDirFitsSocket).
      const workDir = createOperationalTestDirectory(`tpe2e-${cliName}-`, process.env["TERRENCE_E2E_ROOT"]);
      await mkdir(workDir, { recursive: true });
      const cliEnv: Record<string, string> = {
        ...Object.fromEntries(
          Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        TF_IN_AUTOMATION: "1",
        TF_PLUGIN_CACHE_DIR: SHARED_PLUGIN_CACHE,
      };

      const backend = await startBackend(workDir, cliName);
      let lifecycleStage = "backend started";
      let lifecycleFailed = false;
      try {
        const proxy = await startTlsProxy(backend.port, workDir);
        try {
          const auth = await signupAndToken(backend.port);
          cliEnv["TF_VAR_tfe_token"] = auth.token;
          const dbStatus = await api(backend.port, "GET", "/api/v2/admin/db-migration/status", undefined, auth.token);
          expect(dbStatus.status).toBe(200);
          expect(dbStatus.json["data"]["source-database"] === null).toBe(backend.databaseKind === "postgres");
          const meta = await api(backend.port, "GET", "/api/v2/meta", undefined, auth.token);
          expect(meta.status).toBe(200);
          expect(meta.json["data"].attributes["run-sandbox"].enabled).toBe(backend.securityProfile === "required");
          if (backend.securityProfile === "required")
            expect(meta.json["data"].attributes["run-sandbox"].available).toBe(true);
          console.log(
            `[e2e] engine=${cliName} database=${backend.databaseKind} sandbox=${backend.securityProfile} verified`,
          );

          // mkdtemp: unique per run, no check-then-create race (CodeQL).
          const cfgDir = mkdtempSync(join(workDir, "config-"));
          assertCliDirFitsSocket(cfgDir);
          await writeFile(join(cfgDir, "providers.tf"), providerTf(proxy.port!));
          await writeFile(join(cfgDir, "main.tf"), mainTf(suffix, auth.username));
          const originalAdminSettings = await adminSettingsSnapshot(backend.port, auth.token);
          await writeFile(join(cfgDir, "admin.tf"), adminTf(suffix));
          await writeFile(join(cfgDir, "outputs.tf"), outputsTf());

          lifecycleStage = "initial provider apply";
          cliOk(await cli(bin, ["init", "-input=false", "-no-color"], cfgDir, cliEnv), "init");
          lifecycleStage = "empty SAML certificate plan rejection";
          const invalidCertPath = join(cfgDir, "invalid-cert.tf");
          try {
            for (const cert of ["", "   ", "-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n"]) {
              await writeFile(
                invalidCertPath,
                `resource "tfe_saml_idp_certificate" "invalid" {
  display_name = "pe2e-invalid-idp"
  cert = ${JSON.stringify(cert)}
}
`,
              );
              const rejected = await cli(bin, ["plan", "-input=false", "-no-color"], cfgDir, cliEnv);
              expect(rejected.code).toBe(1);
              expect(rejected.out + rejected.err).toContain("Invalid cert");
              expect(rejected.out + rejected.err).toContain("has no body");
            }
          } finally {
            await rm(invalidCertPath, { force: true });
          }
          lifecycleStage = "initial provider apply";
          cliOk(await cli(bin, ["plan", "-input=false", "-no-color"], cfgDir, cliEnv), "plan");
          const apply = await cli(bin, ["apply", "-auto-approve", "-input=false", "-no-color"], cfgDir, cliEnv);
          cliOk(apply, "apply");
          expect(apply.out).toContain("Apply complete");

          lifecycleStage = "admin settings, banner and TFPolicy lifecycle transitions";
          const adminBannerId = await assertAdminProviderValues(backend.port, auth.token, "baseline");
          const initialVersions = await api(
            backend.port,
            "GET",
            "/api/v2/admin/tfpolicy-versions",
            undefined,
            auth.token,
          );
          expect(initialVersions.status).toBe(200);
          const initialVersion = listData(initialVersions.json, "initial TFPolicy version").find(
            (item) => (item["attributes"] as Record<string, unknown>)["version"] === `0.1.0-pe2e-${suffix}`,
          );
          expect(initialVersion).toBeDefined();
          const tfpolicyId = initialVersion!["id"] as string;
          for (const phase of ["changed", "cleared", "baseline"] as const) {
            await writeFile(join(cfgDir, "admin.tf"), adminTf(suffix, phase));
            cliOk(
              await cli(bin, ["apply", "-auto-approve", "-input=false", "-no-color"], cfgDir, cliEnv),
              `admin ${phase} apply`,
            );
            cliOk(
              await cli(bin, ["plan", "-detailed-exitcode", "-input=false", "-no-color"], cfgDir, cliEnv),
              `admin ${phase} convergence`,
            );
            expect(await assertAdminProviderValues(backend.port, auth.token, phase)).toBe(adminBannerId);
            const versions = await api(backend.port, "GET", "/api/v2/admin/tfpolicy-versions", undefined, auth.token);
            expect(versions.status).toBe(200);
            const version = listData(versions.json, "TFPolicy lifecycle").find(
              (item) => (item["attributes"] as Record<string, unknown>)["version"] === `0.1.0-pe2e-${suffix}`,
            );
            expect(version).toBeDefined();
            const attributes = version!["attributes"] as Record<string, unknown>;
            expect(attributes["deprecated"]).toBe(phase === "changed");
            expect(attributes["enabled"]).toBe(phase !== "changed");
            expect(attributes["deprecated-reason"] ?? "").toBe(phase === "changed" ? "Provider lifecycle test" : "");
            const nextId = version!["id"] as string;
            expect(nextId).toBe(tfpolicyId);
            expect(attributes["archs"]).toEqual([
              {
                os: "linux",
                arch: "amd64",
                url: "https://example.com/tfpolicy-plugin_linux_amd64.zip",
                sha: (phase === "changed" ? "b" : "a").repeat(64),
              },
            ]);
          }

          lifecycleStage = "native managed policy set version lifecycle";
          const nativeSets = await api(
            backend.port,
            "GET",
            `/api/v2/organizations/pe2e-org-${suffix}/policy-sets`,
            undefined,
            auth.token,
          );
          expect(nativeSets.status).toBe(200);
          const nativeSet = listData(nativeSets.json, "native managed policy set").find(
            (item) => (item["attributes"] as Record<string, unknown>)["name"] === `pe2e-native-managed-${suffix}`,
          );
          expect(nativeSet).toBeDefined();
          const nativeSetId = nativeSet!["id"] as string;
          expect((nativeSet!["attributes"] as Record<string, unknown>)["policy-tool-version"]).toBe("managed");
          for (const selection of ["latest", `0.1.0-pe2e-${suffix}`, "managed"]) {
            await writeFile(
              join(cfgDir, "main.tf"),
              mainTf(suffix, auth.username).replace(
                'policy_tool_version = "managed"',
                `policy_tool_version = "${selection}"`,
              ),
            );
            cliOk(
              await cli(bin, ["apply", "-auto-approve", "-input=false", "-no-color"], cfgDir, cliEnv),
              `native policy ${selection} apply`,
            );
            cliOk(
              await cli(bin, ["plan", "-detailed-exitcode", "-input=false", "-no-color"], cfgDir, cliEnv),
              `native policy ${selection} convergence`,
            );
            const current = await api(backend.port, "GET", `/api/v2/policy-sets/${nativeSetId}`, undefined, auth.token);
            expect(current.status).toBe(200);
            expect(current.json["data"].id).toBe(nativeSetId);
            expect(current.json["data"].attributes.kind).toBe("tfpolicy");
            expect(current.json["data"].attributes["policy-tool-version"]).toBe(selection);
          }

          lifecycleStage = "irreversible workspace HYOK metadata lifecycle";
          const workspaceHyokPath = `/api/v2/organizations/pe2e-org-${suffix}/workspaces/pe2e-ws-${suffix}`;
          const enabledWorkspace = await api(backend.port, "GET", workspaceHyokPath, undefined, auth.token);
          expect(enabledWorkspace.status).toBe(200);
          expect(enabledWorkspace.json["data"].attributes["hyok-enabled"]).toBe(true);
          cliOk(
            await cli(
              bin,
              ["destroy", "-target=tfe_workspace_hyok_enabled.ws_hyok", "-auto-approve", "-input=false", "-no-color"],
              cfgDir,
              cliEnv,
            ),
            "HYOK resource destroy",
          );
          const retainedWorkspace = await api(backend.port, "GET", workspaceHyokPath, undefined, auth.token);
          expect(retainedWorkspace.status).toBe(200);
          expect(retainedWorkspace.json["data"].attributes["hyok-enabled"]).toBe(true);
          cliOk(
            await cli(bin, ["apply", "-auto-approve", "-input=false", "-no-color"], cfgDir, cliEnv),
            "HYOK resource recreate",
          );

          // A successful create is not convergence: refresh and plan twice.
          for (let refresh = 0; refresh < 2; refresh++) {
            cliOk(
              await cli(bin, ["plan", "-detailed-exitcode", "-input=false", "-no-color"], cfgDir, cliEnv),
              `unchanged plan ${refresh + 1}`,
            );
          }
          const repeatedApply = await cli(bin, ["apply", "-auto-approve", "-input=false", "-no-color"], cfgDir, cliEnv);
          cliOk(repeatedApply, "unchanged apply");
          expect(repeatedApply.out).toContain("Resources: 0 added, 0 changed, 0 destroyed.");
          // Capture the baseline only after the explicit refresh/no-op cycle.
          // The first apply can leave computed collections unknown until the
          // provider has completed a read; comparing it to a later refreshed
          // state would report false lifecycle drift.
          const baseline = await normalizedCliState(bin, cfgDir, cliEnv, "baseline");
          const baselineDigest = normalizedStateDigest(baseline);
          const originalId = resourceIds(baseline);
          lifecycleStage = "family pagination and permission probes";
          const familyProbeFixtures = await runFamilyProbes(
            backend.port,
            auth.token,
            `pe2e-org-${suffix}`,
            `pe2e-ws-${suffix}`,
            `pe2e-proj-${suffix}`,
          );

          for (const phase of ["changed", "cleared", "baseline"] as const) {
            lifecycleStage = `optional values: ${phase}`;
            await writeFile(join(cfgDir, "main.tf"), mainTf(suffix, auth.username, phase));
            cliOk(
              await cli(bin, ["apply", "-auto-approve", "-input=false", "-no-color"], cfgDir, cliEnv),
              lifecycleStage,
            );
            cliOk(
              await cli(bin, ["plan", "-detailed-exitcode", "-input=false", "-no-color"], cfgDir, cliEnv),
              `${lifecycleStage} convergence`,
            );
            const variableSet = await api(
              backend.port,
              "GET",
              `/api/v2/varsets/${originalId("tfe_variable_set.vs")}`,
              undefined,
              auth.token,
            );
            expect(variableSet.status).toBe(200);
            expect(variableSet.json["data"].attributes.description).toBe(
              phase === "changed" ? "updated description" : phase === "cleared" ? "" : "provider e2e variable set",
            );
            const org = await api(
              backend.port,
              "GET",
              `/api/v2/organizations/pe2e-org-${suffix}`,
              undefined,
              auth.token,
            );
            expect(org.status).toBe(200);
            expect(org.json["data"].attributes["default-execution-mode"]).toBe(
              phase === "changed" ? "agent" : "remote",
            );
            expect(org.json["data"].relationships["default-agent-pool"].data).toEqual(
              phase === "changed" ? { type: "agent-pools", id: originalId("tfe_agent_pool.pool") } : null,
            );
          }
          const restored = await normalizedCliState(bin, cfgDir, cliEnv, "restored");
          const restoredDigest = normalizedStateDigest(restored);
          expect(restoredDigest, "provider state drifted after optional value clear/restore").toBe(baselineDigest);

          // A separate state can adopt existing objects without changing or
          // destroying them. Use literal configuration, never copy state.
          lifecycleStage = "initialize minimal import configuration";
          const importDir = mkdtempSync(join(workDir, "import-"));
          assertCliDirFitsSocket(importDir);
          const cases = importCases(suffix, originalId);
          const resource: Record<string, Record<string, unknown>> = {};
          for (const [address, , attributes] of cases) {
            const [type, label] = address.split(".");
            if (!type || !label) throw new Error(`Invalid import address: ${address}`);
            (resource[type] ??= {})[label] = attributes;
          }
          await writeFile(join(importDir, "providers.tf"), providerTf(proxy.port!));
          await writeFile(join(importDir, "main.tf.json"), JSON.stringify({ resource }));
          cliOk(await cli(bin, ["init", "-input=false", "-no-color"], importDir, cliEnv), "import init");
          for (const [address, importId] of cases) {
            lifecycleStage = `import ${address}`;
            cliOk(
              await cli(bin, ["import", "-input=false", "-no-color", address, importId], importDir, cliEnv),
              lifecycleStage,
            );
          }
          lifecycleStage = "no changes after import";
          cliOk(
            await cli(bin, ["plan", "-detailed-exitcode", "-input=false", "-no-color"], importDir, cliEnv),
            "import convergence",
          );
          const importedId = resourceIds(await normalizedCliState(bin, importDir, cliEnv, "import"));
          const imported = cases.map(([address]) => {
            expect(importedId(address) === originalId(address), `Wrong object imported for ${address}`).toBe(true);
            return address;
          });
          for (const address of ["tfe_workspace.ws", "tfe_workspace.ws2"]) {
            const workspace = await api(
              backend.port,
              "GET",
              `/api/v2/workspaces/${importedId(address)}`,
              undefined,
              auth.token,
            );
            expect(workspace.status).toBe(200);
            expect(workspace.json["data"].attributes["global-remote-state"]).toBe(address === "tfe_workspace.ws");
          }

          const stateList = await cli(bin, ["state", "list"], cfgDir, cliEnv);
          cliOk(stateList, "state list");
          const stateResources = stateList.out
            .trim()
            .split(/\r?\n/)
            .filter((address) => address.startsWith("tfe_"));
          expect(stateResources).toEqual(expect.arrayContaining(EXPECTED_STATE_ADDRESSES));

          // Every data source must resolve and produce its expected value.
          const outs = await cli(bin, ["output", "-json", "-no-color"], cfgDir, cliEnv);
          cliOk(outs, "output");
          const o = JSON.parse(outs.out) as Record<string, { value: unknown }>;
          const val = (key: string): unknown => {
            if (!(key in o)) throw new Error(`output ${key} missing; available: ${Object.keys(o).join(",")}`);
            return o[key]!.value;
          };
          // HYOK key-version data sources — the config auto-generates a key
          // version on create. Keep the generated HCL static and pass the API-returned
          // id via a sensitive Terraform variable so network data is never persisted.
          const hyid = o["hyid"]?.value;
          expect(typeof hyid, "hyid output must resolve").toBe("string");
          if (typeof hyid !== "string") throw new Error("hyid output must resolve");
          const hyokRes = await api(backend.port, "GET", `/api/v2/hyok-configurations/${hyid}`, undefined, auth.token);
          expect(hyokRes.status).toBe(200);
          const kvRel = hyokRes.json["data"]?.relationships?.["hyok-customer-key-versions"]?.data as
            | { id: string }[]
            | undefined;
          const kid = kvRel?.[0]?.id;
          expect(typeof kid, "hyok key version must exist").toBe("string");
          if (typeof kid !== "string") throw new Error("hyok key version must exist");
          cliEnv["TF_VAR_hyok_key_version_id"] = kid;
          const hyokDsTf = `variable "hyok_key_version_id" {
  type      = string
  sensitive = true
}
data "tfe_hyok_customer_key_version" "d_hyok" {
  id = var.hyok_key_version_id
}
data "tfe_hyok_encrypted_data_key" "d_hyok_dek" {
  id = var.hyok_key_version_id
}
`;
          expect(val("ds_org_name")).toBe(`pe2e-org-${suffix}`);
          expect(val("ds_orgs_names")).toEqual(expect.arrayContaining([`pe2e-org-${suffix}`]));
          expect(val("ds_ws_name")).toBe(`pe2e-ws-${suffix}`);
          expect(val("ds_ws2_name")).toBe(`pe2e-ws2-${suffix}`);
          expect(Object.values(val("ds_wsids_full") as Record<string, string>)).toEqual(
            expect.arrayContaining([`pe2e-org-${suffix}/pe2e-ws-${suffix}`]),
          );
          expect(val("ds_proj_name")).toBe(`pe2e-proj-${suffix}`);
          expect(val("ds_proj_env")).toBe("lab");
          expect(val("ds_projs_names")).toEqual(expect.arrayContaining([`pe2e-proj-${suffix}`]));
          expect(val("ds_team_name")).toBe(`pe2e-team-${suffix}`);
          expect(val("ds_teams_names")).toEqual(expect.arrayContaining([`pe2e-team-${suffix}`]));
          expect(val("ds_vs_name")).toBe(`pe2e-vs-${suffix}`);
          expect(val("ds_vars_vs_count")).toBeGreaterThan(0);
          expect(val("ds_vars_ws_count")).toBeGreaterThan(0);
          expect(val("ds_ssh_name")).toBe(`pe2e-ssh-${suffix}`);
          expect(val("ds_member_email")).toBe(`pe2e+${suffix}@example.com`);
          expect(Number(val("ds_members_count"))).toBeGreaterThan(0);
          expect(val("ds_access")).toBe("plan");
          expect(val("ds_proj_access")).toBe("write");
          expect(val("ds_ps_name")).toBe(`pe2e-ps-${suffix}`);
          expect(val("ado_org_name")).toBe(`pe2e-ado-org-${suffix}`);
          expect(val("ado_service_provider")).toBe("ado_services");
          expect(String(val("ado_oauth_token_id"))).toMatch(/^ot-/);
          expect(val("ds_oc_name")).toBe(`pe2e-oauth-${suffix}`);
          expect(val("ds_pool_name")).toBe(`pe2e-pool-${suffix}`);
          expect(val("ds_me_username")).toBe(auth.username);
          expect(val("ds_task_name")).toBe(`pe2e-task-${suffix}`);
          expect(val("ds_ws_task_level")).toBe("advisory");
          expect(val("ds_regprov_name")).toBe(`pe2e-prov-${suffix}`);
          expect(Number(val("ds_regprovs_count"))).toBeGreaterThan(0);
          expect(val("ds_smtp_sender")).toBe("pe2e@example.com");
          expect(Number(val("ds_tags_count"))).toBeGreaterThanOrEqual(0);
          expect(Number(val("ds_ipr_api_count"))).toBeGreaterThanOrEqual(0);
          expect(val("ds_ottl_org_ttl")).toBe("1d");
          expect(val("ds_module_tags")).toEqual({ environment: "provider-e2e", empty: "" });
          expect(val("ds_provider_tags")).toEqual({ environment: "provider-e2e", empty: "" });
          expect(val("ds_regmod_name")).toBe(`pe2e-mod-${suffix}`);
          expect(val("ds_saml_enabled")).toBe(true);
          expect(val("ds_idp_name")).toBe("pe2e-managed-idp");
          expect(val("ds_idp_role")).toBe("managed");
          expect(Number(val("ds_idps_count"))).toBe(1);
          expect(val("ds_scim_enabled")).toBe(true);
          expect(val("ds_pset_name")).toBe(`pe2e-pset-${suffix}`);
          expect(String(val("ds_gpg_armor"))).toContain("BEGIN PGP PUBLIC KEY BLOCK");
          expect(Number(val("ds_gpgs_count"))).toBeGreaterThan(0);

          if (backend.securityProfile === "disabled") {
            const remoteDir = mkdtempSync(join(workDir, "remote-"));
            const versions = await cli(bin, ["version", "-json"], cfgDir, cliEnv);
            cliOk(versions, "remote CLI version");
            const engineVersion = (JSON.parse(versions.out) as { terraform_version: string }).terraform_version;
            const remoteName = `pe2e-remote-${suffix}`;
            const created = await api(
              backend.port,
              "POST",
              `/api/v2/organizations/pe2e-org-${suffix}/workspaces`,
              {
                data: {
                  attributes: {
                    name: remoteName,
                    "execution-mode": "remote",
                    "terraform-version": engineVersion,
                    "iac-binary": cliName,
                    "auto-apply": false,
                  },
                },
              },
              auth.token,
            );
            expect(created.status).toBe(201);
            const uploadProbe = await fetch(
              `https://127.0.0.1:${proxy.port}/api/v2/workspaces/${created.json["data"].id}/configuration-versions`,
              {
                method: "POST",
                headers: { Authorization: `Bearer ${auth.token}`, "Content-Type": "application/vnd.api+json" },
                body: JSON.stringify({
                  data: { type: "configuration-versions", attributes: { "auto-queue-runs": false, speculative: true } },
                }),
                tls: { ca: await readFile(join(workDir, "cert.pem"), "utf8") },
              },
            );
            expect(uploadProbe.status).toBe(201);
            const uploadUrl = ((await uploadProbe.json()) as { data: { attributes: { "upload-url": string } } }).data
              .attributes["upload-url"];
            expect(new URL(uploadUrl).origin).toBe(`https://127.0.0.1:${proxy.port}`);

            await installCliCredentialsHelper(remoteDir);
            await writeFile(join(workDir, "remote.tfrc"), CLI_CREDENTIALS_HELPER_CONFIG, { mode: 0o600 });
            await writeFile(
              join(remoteDir, "main.tf"),
              `terraform {
  backend "remote" {
    hostname = "127.0.0.1:${proxy.port}"
    organization = "pe2e-org-${suffix}"
    workspaces { name = "${remoteName}" }
  }
}
resource "terraform_data" "probe" { input = "remote-cli-value" }
output "probe" { value = terraform_data.probe.output }
`,
            );
            const remoteEnv = {
              ...cliEnv,
              SSL_CERT_FILE: join(workDir, "cert.pem"),
              TF_CLI_CONFIG_FILE: join(workDir, "remote.tfrc"),
              HOME: remoteDir,
              TERRENCE_E2E_CLI_TOKEN: auth.token,
            };
            cliOk(await cli(bin, ["init", "-input=false", "-no-color"], remoteDir, remoteEnv), "remote init");
            cliOk(await cli(bin, ["plan", "-input=false", "-no-color"], remoteDir, remoteEnv), "remote plan");
            const approved = await cli(bin, ["apply", "-no-color"], remoteDir, remoteEnv, "yes\n");
            cliOk(approved, "remote approved apply");
            expect(approved.out).toContain("Apply complete");
            const pulled = await cli(bin, ["state", "pull"], remoteDir, remoteEnv);
            cliOk(pulled, "remote state pull");
            const pulledState = JSON.parse(pulled.out) as { version: number; outputs: { probe: { value: string } } };
            expect(pulledState.version).toBe(4);
            expect(pulledState.outputs.probe.value).toBe("remote-cli-value");
            cliOk(
              await cli(bin, ["plan", "-detailed-exitcode", "-input=false", "-no-color"], remoteDir, remoteEnv),
              "remote unchanged plan",
            );
          }

          await planAndApply(backend.port, auth.token, `pe2e-org-${suffix}`, `pe2e-ws-${suffix}`, workDir);

          // Second org for the admin module-sharing consumers surface.
          await api(
            backend.port,
            "POST",
            "/api/v2/organizations",
            {
              data: {
                type: "organizations",
                attributes: { name: `pe2e-org2-${suffix}`, email: `org2-${suffix}@example.com` },
              },
            },
            auth.token,
          );
          // Github app installation fixture for the tfe_github_app_installation
          // data source (global list).
          await api(
            backend.port,
            "POST",
            `/api/v2/organizations/pe2e-org-${suffix}/github-app/installations`,
            {
              data: {
                type: "github-app-installations",
                attributes: { name: `pe2e-ghapp-${suffix}`, "installation-id": 123456 },
              },
            },
            auth.token,
          );
          const ghAppDsTf = `data "tfe_github_app_installation" "d_gh" {
  name = "pe2e-ghapp-${suffix}"
}
`;

          // tfe_stack is VCS-backed and needs a real github-app installation or
          // oauth token (the provider validates one is present and returns it on
          // read). d_gh provides it; both live in the second apply.
          const stackTf = `resource "tfe_stack" "stack" {
  project_id = tfe_project.proj.id
  name       = "pe2e-stack-${suffix}"
  vcs_repo {
    identifier                 = "pe2e-org-${suffix}/pe2e-stack-repo"
    github_app_installation_id = data.tfe_github_app_installation.d_gh.id
  }
}
resource "tfe_stack_variable_set" "stack_vs" {
  stack_id        = tfe_stack.stack.id
  variable_set_id = tfe_variable_set.vs.id
}
`;
          // The org audit-configuration data source's attrs are Optional (not
          // Computed) in the provider schema, so a DEFERRED (apply-time) read
          // drops them. In this second apply the org already exists (known from
          // state) -> the data source reads at plan time and values persist.
          const audit2Tf = `data "tfe_organization_audit_configuration" "d_audit2" {
  organization = "pe2e-org-${suffix}"
}
output "ds_audit2" {
  value = data.tfe_organization_audit_configuration.d_audit2.audit_trails_enabled
}
`;
          // Same deferred-read limitation for the org run-task global settings
          // data source — the task exists from apply 1, so read at plan time.
          const rgs2Tf = `data "tfe_organization_run_task_global_settings" "d_rgs2" {
  task_id = tfe_organization_run_task.task.id
}
output "ds_rgs2" {
  value = data.tfe_organization_run_task_global_settings.d_rgs2.enabled
}
`;
          const adminBundleTf = `resource "tfe_organization_module_sharing" "oms" {
  organization     = tfe_organization.org.name
  module_consumers = ["pe2e-org2-${suffix}"]
}
resource "tfe_admin_organization_settings" "aos" {
  organization          = tfe_organization.org.name
  access_beta_tools     = true
  global_module_sharing = false
  workspace_limit       = 100
}
`;

          // tfe_scim_group_mapping needs a provisioned SCIM group (created via
          // the SCIM API with a SCIM bearer token). Treat setup failures as test
          // failures; keep all generated HCL independent of network-returned data.
          const scimTokRes = await api(
            backend.port,
            "POST",
            "/api/v2/admin/scim-tokens",
            {
              data: { type: "authentication-tokens", attributes: { description: `e2e-scim-${suffix}` } },
            },
            auth.token,
          );
          expect(scimTokRes.status).toBe(201);
          const scimRaw = scimTokRes.json["data"].attributes.token as string;
          const scimTokenId = scimTokRes.json["data"].id as string;
          const groupRes = await fetch(`http://127.0.0.1:${backend.port}/scim/v2/Groups`, {
            method: "POST",
            headers: { "Content-Type": "application/scim+json", Authorization: `Bearer ${scimRaw}` },
            body: JSON.stringify({
              schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
              displayName: `pe2e-scim-group-${suffix}`,
            }),
          });
          expect(groupRes.status).toBe(201);
          await groupRes.body?.cancel();
          const teamsRes = await api(
            backend.port,
            "GET",
            `/api/v2/organizations/pe2e-org-${suffix}/teams`,
            undefined,
            auth.token,
          );
          expect(teamsRes.status).toBe(200);
          const team = (teamsRes.json["data"] as { id: string; attributes: { name: string } }[]).find(
            (candidate): boolean => candidate.attributes.name === `pe2e-team-${suffix}`,
          );
          expect(team).toBeDefined();
          cliEnv["TF_VAR_scim_token_id"] = scimTokenId;
          const scimMappingTf = `resource "tfe_scim_group_mapping" "sgm" {
  team_id       = tfe_team.team.id
  scim_group_id = data.tfe_scim_group.d_sgroup.id
}
`;
          const scimDsTf = `variable "scim_token_id" {
  type      = string
  sensitive = true
}
data "tfe_scim_group" "d_sgroup" {
  name = "pe2e-scim-group-${suffix}"
}
data "tfe_scim_token" "d_stok" {
  id = var.scim_token_id
}
`;

          // CI publishes a real module archive. Keep direct local invocation
          // possible without the inspector, but never silently drop CI coverage.
          if (process.env["GITHUB_ACTIONS"] === "true" && !REGISTRY_INSPECTOR_AVAILABLE) {
            throw new Error("The provider job requires backend/bin/terraform-config-inspect");
          }
          lifecycleStage = "publish registry module version for no-code use";
          const noCodeTf = REGISTRY_INSPECTOR_AVAILABLE
            ? `resource "tfe_no_code_module" "ncm" {
  organization    = "pe2e-org-${suffix}"
  registry_module = tfe_registry_module.regmod.id
  version_pin     = "1.0.0"
  variable_options {
    name = "name"
    type = "string"
    options = ["home", "lab"]
  }
}
data "tfe_no_code_module" "d_ncm" {
  id = tfe_no_code_module.ncm.id
}
output "no_code_module" {
  value = {
    linked = data.tfe_no_code_module.d_ncm.registry_module_id == tfe_registry_module.regmod.id
    organization = data.tfe_no_code_module.d_ncm.organization
    namespace = data.tfe_no_code_module.d_ncm.namespace
    enabled = data.tfe_no_code_module.d_ncm.enabled
    version = data.tfe_no_code_module.d_ncm.version_pin
    choices = tfe_no_code_module.ncm.variable_options[0].options
  }
}
`
            : "";
          if (REGISTRY_INSPECTOR_AVAILABLE) {
            const modRes = await api(
              backend.port,
              "GET",
              `/api/v2/organizations/pe2e-org-${suffix}/registry-modules/private/pe2e-org-${suffix}/pe2e-mod-${suffix}/aws`,
              undefined,
              auth.token,
            );
            expect(modRes.status).toBe(200);
            const moduleId = modRes.json["data"]?.id as string | undefined;
            expect(typeof moduleId).toBe("string");
            if (typeof moduleId !== "string") throw new Error("registry module fixture id missing");
            const verRes = await api(
              backend.port,
              "POST",
              `/api/v2/registry-modules/${moduleId}/versions`,
              {
                data: { type: "registry-module-versions", attributes: { version: "1.0.0" } },
              },
              auth.token,
            );
            expect(verRes.status).toBe(201);
            const versionId = verRes.json["data"]?.id as string | undefined;
            expect(typeof versionId).toBe("string");
            if (typeof versionId !== "string") throw new Error("registry module version fixture id missing");
            await makeRegistryModuleArchive(join(workDir, "modver.tar.gz"));
            const upload = await fetch(
              `http://127.0.0.1:${backend.port}/api/v2/registry-module-versions/${versionId}/upload`,
              {
                method: "PUT",
                headers: { "Content-Type": "application/octet-stream", Authorization: `Bearer ${auth.token}` },
                body: await Bun.file(join(workDir, "modver.tar.gz")).arrayBuffer(),
              },
            );
            expect(upload.status).toBe(200);
            await upload.body?.cancel();
          }

          // tfe_workspace_run triggers a real run on pe2e-ws, whose config was
          // uploaded by planAndApply above; the run executes via the worker.
          const wsRunTf = `resource "tfe_workspace_run" "ws_run" {
  workspace_id = tfe_workspace.ws.id
  apply {
    manual_confirm = true
  }
}
`;

          // tfe_slug is local-only (go-slug pack + sha256); it tracks the config
          // directory for uploads. No backend involvement, but it exercises the
          // data source against a real directory.
          const slugTf = `data "tfe_slug" "d_slug" {
  source_path = "${cfgDir}"
}
`;
          // tfe_outputs reads the real run's state outputs (available only
          // after planAndApply committed a state version).
          await writeFile(
            join(cfgDir, "build-outputs.tf"),
            stateOutputsTf(
              suffix,
              scimMappingTf +
                scimDsTf +
                noCodeTf +
                wsRunTf +
                slugTf +
                adminBundleTf +
                ghAppDsTf +
                stackTf +
                hyokDsTf +
                audit2Tf +
                rgs2Tf,
            ),
          );
          lifecycleStage = "read provider data sources and published outputs";
          const outApply = await cli(bin, ["apply", "-auto-approve", "-input=false", "-no-color"], cfgDir, cliEnv);
          cliOk(outApply, "build outputs apply");
          const outJson = await cli(bin, ["output", "-json", "-no-color"], cfgDir, cliEnv);
          cliOk(outJson, "read provider outputs");
          const o2 = JSON.parse(outJson.out) as Record<string, { value: unknown }>;
          expect(o2["run_output_value"]!.value).toBe("probe-value-pe2e");
          expect(o2["run_output_hostname"]!.value).toBe(`127.0.0.1:${proxy.port}`);
          expect(o2["ds_audit2"]?.value).toBe(true);
          expect(o2["ds_rgs2"]?.value).toBe(true);
          if (REGISTRY_INSPECTOR_AVAILABLE) {
            expect(o2["no_code_module"]?.value).toEqual({
              linked: true,
              organization: `pe2e-org-${suffix}`,
              namespace: `pe2e-org-${suffix}`,
              enabled: true,
              version: "1.0.0",
              choices: ["home", "lab"],
            });
          }
          lifecycleStage = "Stack policy provider lifecycle and minimum-version gate";
          const stackState = await cli(bin, ["show", "-json"], cfgDir, cliEnv);
          cliOk(stackState, "read Stack fixture state");
          const stackResources = (
            JSON.parse(stackState.out) as {
              values: { root_module: { resources: { address: string; values: { id: string } }[] } };
            }
          ).values.root_module.resources;
          // Record the later apply separately. These resources were absent
          // during the earlier two plans, so they cannot claim convergence.
          const laterResources = [
            "tfe_scim_group_mapping.sgm",
            "tfe_workspace_run.ws_run",
            "tfe_organization_module_sharing.oms",
            "tfe_admin_organization_settings.aos",
            "tfe_stack.stack",
            "tfe_stack_variable_set.stack_vs",
            ...(noCodeTf === "" ? [] : ["tfe_no_code_module.ncm"]),
          ];
          const addresses = stackResources.map((resource) => resource.address);
          expect(addresses).toEqual(expect.arrayContaining(laterResources));
          const dataAddresses = addresses.filter((address) => address.startsWith("data.tfe_"));
          const dataTypes = new Set(dataAddresses.map((address) => address.split(".")[1]));
          for (const source of providerSurface.data_sources) {
            if (source.status !== "covered" || (source.name === "tfe_no_code_module" && noCodeTf === "")) continue;
            expect(dataTypes.has(source.name), `missing data source ${source.name} in state`).toBe(true);
          }
          const managedTypes = new Set(
            [
              ...stateResources,
              ...laterResources,
              "tfe_stack_policy_set.included",
              "tfe_stack_policy_set_exclusion.excluded",
            ].map((address) => address.split(".")[0]),
          );
          for (const resource of providerSurface.resources) {
            if (resource.status !== "covered" || (resource.name === "tfe_no_code_module" && noCodeTf === "")) continue;
            expect(managedTypes.has(resource.name), `missing managed resource ${resource.name} in state`).toBe(true);
          }
          const stack = stackResources.find((item) => item.address === "tfe_stack.stack");
          expect(stack).toBeDefined();
          const stackPolicyDirectory = mkdtempSync(join(workDir, "sp-"));
          assertCliDirFitsSocket(stackPolicyDirectory);
          const compatibilityVersion = { value: "2.0.0" };
          const stackPolicyProxy = await startTlsProxy(backend.port, stackPolicyDirectory, compatibilityVersion);
          try {
            await exerciseStackPolicyProvider({
              directory: stackPolicyDirectory,
              providerConfiguration: providerTf(stackPolicyProxy.port!),
              organization: `pe2e-org-${suffix}`,
              stackId: stack!.values.id,
              run: async (args) => cli(bin, args, stackPolicyDirectory, cliEnv),
              readPolicySet: async (id) => {
                const response = await api(
                  backend.port,
                  "GET",
                  `/api/v2/policy-sets/${id}?include=stacks,stack-exclusions`,
                  undefined,
                  auth.token,
                );
                expect(response.status).toBe(200);
                return response.json as {
                  data: {
                    attributes: { kind: string; global: boolean };
                    relationships: Record<string, { data: { id: string; type: string }[] }>;
                  };
                };
              },
              setCompatibilityVersion: (version) => {
                compatibilityVersion.value = version;
              },
            });
          } finally {
            await stackPolicyProxy.stop(true);
          }
          await rm(join(cfgDir, "build-outputs.tf"), { force: true });

          lifecycleStage = "destroy and lifecycle evidence publication";
          const destroy = await cli(bin, ["destroy", "-auto-approve", "-input=false", "-no-color"], cfgDir, cliEnv);
          cliOk(destroy, "destroy");
          expect(destroy.out).toContain("Destroy complete");
          const emptyState = await cli(bin, ["state", "list"], cfgDir, cliEnv);
          cliOk(emptyState, "state after destroy");
          expect(emptyState.out.trim()).toBe("");
          await assertAdminProviderDestroyed(backend.port, auth.token, originalAdminSettings, tfpolicyId);
          expect(
            (await api(backend.port, "GET", `/api/v2/policy-sets/${nativeSetId}`, undefined, auth.token)).status,
          ).toBe(404);
          const version = await cli(bin, ["version", "-json"], cfgDir, cliEnv);
          cliOk(version, "version evidence");
          const versionInfo = JSON.parse(version.out) as { terraform_version: string };
          expect(versionInfo.terraform_version).toMatch(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]+)?$/);
          const tier =
            matrixTier === "canary"
              ? "experimental"
              : versionInfo.terraform_version === cliMatrix[cliName].floor
                ? "floor"
                : versionInfo.terraform_version === cliMatrix[cliName].current
                  ? "current"
                  : "experimental";
          const resultsDir = process.env["TERRENCE_E2E_RESULTS_DIR"] ?? workDir;
          await mkdir(resultsDir, { recursive: true });
          const resourcesFor = (type: string): string[] =>
            stateResources.filter((address): boolean => address.startsWith(`${type}.`));
          const baseBehaviors = [
            "create",
            "read",
            "refresh-twice",
            "no-op-plan",
            "second-apply-noop",
            "destroy",
            "normalized-state-convergence",
          ];
          const familyEvidence = (
            id: string,
            extra: readonly string[] = [],
            addresses?: readonly string[],
          ): LifecycleFixtureEvidence => ({
            id,
            status: "passed",
            resources:
              addresses ??
              providerLifecycleContract.fixtures
                .find((fixture): boolean => fixture.id === id)
                ?.resources.flatMap(resourcesFor) ??
              [],
            behaviors: [
              ...baseBehaviors,
              ...(familyProbeFixtures.has(id) ? ["pagination", "permission-denied"] : []),
              ...extra,
            ],
            normalized_state: {
              baseline_sha256: baselineDigest,
              restored_sha256: restoredDigest,
              equivalent: baselineDigest === restoredDigest,
            },
          });
          // Only attach import evidence to addresses actually adopted by
          // the second state, never to siblings sharing their provider type.
          const importBehaviors = ["import-minimal", "no-op-plan-after-import", "same-id-after-import"];
          const teamAddress = "tfe_team.team";
          const hyok = "tfe_workspace_hyok_enabled.ws_hyok";
          const lifecycleEvidence = {
            contract_version: providerLifecycleContract.version,
            fixtures: [
              familyEvidence("workspace-lifecycle"),
              familyEvidence(
                "workspace-hyok-lifecycle",
                [...importBehaviors, "destroy-retains-enablement", "recreate-already-enabled"],
                imported.filter((address) => address === hyok),
              ),
              familyEvidence("variables-and-sets-lifecycle"),
              familyEvidence(
                "variable-set-optional-transitions",
                ["update", "clear-optional", "restore-optional", "api-readback"],
                ["tfe_variable_set.vs"],
              ),
              familyEvidence(
                "organization-execution-defaults",
                ["update", "clear-optional", "api-readback"],
                ["tfe_organization_default_settings.ods"],
              ),
              familyEvidence("teams-and-projects-lifecycle"),
              familyEvidence(
                "team-import-minimal",
                importBehaviors,
                imported.filter((address) => address === teamAddress),
              ),
              familyEvidence(
                "resource-imports",
                importBehaviors,
                imported.filter((address) => address !== teamAddress && address !== hyok),
              ),
              familyEvidence("policies-lifecycle"),
              familyEvidence("notifications-lifecycle"),
              familyEvidence("registry-lifecycle"),
              familyEvidence("admin-provider-lifecycle", [
                "update",
                "clear-optional",
                "restore-optional",
                "destroy-restores-settings",
              ]),
            ],
          };
          assertLifecycleEvidence(providerLifecycleContract, lifecycleEvidence);
          await writeFile(
            join(
              resultsDir,
              `${cliName}-${versionInfo.terraform_version}-${backend.databaseKind}-${backend.securityProfile}-lifecycle.json`,
            ),
            JSON.stringify(
              {
                fixture: "backend/tests/e2e/provider_e2e.test.ts",
                profile: process.env["TERRENCE_E2E_PROFILE"] ?? "direct-e2e",
                fixture_seed: fixtureSeed,
                execution_mode: "real-cli",
                completedAt: new Date().toISOString(),
                engine: cliName,
                versions: versionInfo,
                tier,
                binarySha256: binaryDigests.get(bin),
                database: backend.databaseKind,
                sandbox: backend.securityProfile,
                lifecycle_contract: lifecycleEvidence,
                claims: [
                  { resources: laterResources, behaviors: ["create", "present-in-state", "destroy"] },
                  { resources: dataAddresses, behaviors: ["read", "present-in-state"] },
                  {
                    resources: stateResources,
                    behaviors: [
                      "create",
                      "read",
                      "two-unchanged-plans",
                      "unchanged-apply",
                      "destroy",
                      "normalized-state-convergence",
                    ],
                  },
                  {
                    resources: ["tfe_variable_set.vs"],
                    behaviors: [
                      "set-description",
                      "clear-description",
                      "restore-description",
                      "unchanged-plan-after-each-update",
                    ],
                  },
                  {
                    resources: ["tfe_stack_policy_set.included", "tfe_stack_policy_set_exclusion.excluded"],
                    behaviors: [
                      "create",
                      "read",
                      "refresh-twice",
                      "no-op-plan",
                      "second-apply-noop",
                      "delete-association-readback",
                      "destroy",
                      "minimum-version-2.1.0",
                    ],
                  },
                  {
                    resources: imported,
                    behaviors: ["import-minimal-config", "unchanged-plan-after-import", "same-id-after-import"],
                  },
                  { resources: ["tfe_policy_set.native_managed"], behaviors: ["native-managed-version-transitions"] },
                  ...lifecycleEvidence.fixtures.map(
                    (fixture): { resources: readonly string[]; behaviors: readonly string[] } => ({
                      resources: fixture.resources,
                      behaviors: fixture.behaviors,
                    }),
                  ),
                  ...(backend.securityProfile === "disabled"
                    ? [
                        {
                          resources: ["terraform_data.probe"],
                          behaviors: [
                            "remote-init",
                            "remote-plan",
                            "interactive-apply-approval",
                            "remote-state-pull",
                            "remote-unchanged-plan",
                          ],
                        },
                      ]
                    : []),
                ],
              },
              null,
              2,
            ),
            { mode: 0o600 },
          );
        } catch (error) {
          lifecycleFailed = true;
          console.error(`[e2e] provider lifecycle failed at ${lifecycleStage}: ${lifecycleError(error).message}`);
          const evidenceDir = process.env["TERRENCE_E2E_RESULTS_DIR"] ?? workDir;
          try {
            writeLifecycleFailureEvidence(evidenceDir, {
              engine: cliName,
              profile: process.env["TERRENCE_E2E_PROFILE"] ?? "direct-e2e",
              fixture_seed: fixtureSeed,
              contract_version: providerLifecycleContract.version,
            });
          } catch (evidenceError) {
            console.error(`[e2e] could not write lifecycle failure evidence: ${lifecycleError(evidenceError).message}`);
          }
          throw error;
        } finally {
          await proxy.stop(true);
        }
      } finally {
        await terminateManagedProcess(backend.proc);
        await backend.dropDatabase();
        // The backend's temp dir (db + downloaded terraform/tofu binaries,
        // ~300 MB) is on tmpfs (/tmp) and is otherwise never cleaned up;
        // leaving it behind fills the container's 8 GB cgroup RAM and OOM-kills
        // unrelated processes (the Hermes gateway), so remove it unless a debug
        // flag asks to keep it.
        if (process.env["TERRENCE_E2E_KEEP_BACKEND_DIR"] === "1") {
          console.log(`[e2e] backend kept: ${backend.storageDir}`);
        } else {
          await rm(backend.storageDir, { recursive: true, force: true }).catch(() => undefined);
        }
        if (process.env["TERRENCE_E2E_KEEP_WORKDIR"] === "1" || lifecycleFailed) {
          console.log(`[e2e] workdir kept: ${workDir}`);
        } else {
          await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }, 900_000);
  }
});
