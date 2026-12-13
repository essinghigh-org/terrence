import { resolve } from "node:path";
import type { configurationVersions, runs, workspaces } from "../db/schema";
import { resolveVersionConstraint } from "../binaryManager";
import { engineArchive, releaseChecksum } from "./engine-release";
import { mintRunToken } from "./run-token";
import { executionVariables } from "./effective-variables";
import { normalizeRunVariables } from "./run-variables";
import { signedApiURL, type DeepReadonly } from "../lib/utils";
import type { AgentJob } from "./agent-jobs";

/**
 * Modern tfc-agent protocol (1.30+): job payload builder and artifact paths.
 *
 * The agent protocol surface was captured empirically against tfc-agent
 * 1.30.1 (2026-08): /api/agent/register, /api/agent/status,
 * /api/agent/jobs, plus per-job artifact URLs embedded in the job payload.
 * The agent follows the URLs verbatim and authenticates every call with the
 * pool's agent token, so Terrence can route all artifacts under
 * /api/agent/jobs/:job_id/*.
 */

const AGENT_FS_DIR = resolve(
  process.env["STORAGE_DIR"] ?? new URL("../../storage", import.meta.url).pathname,
  "agent-filesystems",
);
const AGENT_ARTIFACT_URL_TTL_SECONDS = 60 * 60 + 10 * 60;

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

function validateAgentArtifactBaseUrl(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error("PUBLIC_URL must be a valid http(s) URL");
  }
  const isInsecureLoopback =
    parsed.protocol === "http:" &&
    (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") &&
    isLoopbackHostname(parsed.hostname);
  if (parsed.protocol !== "https:" && !isInsecureLoopback) {
    throw new Error("Agent artifact URLs require HTTPS outside verified loopback development/test environments");
  }
  return parsed.origin;
}

export function agentFilesystemPath(runId: string): string {
  return resolve(AGENT_FS_DIR, `${runId}.tar.gz`);
}

/** Public base URL for the job's absolute artifact URLs (caddy reverse proxy aware). */
export function agentApiBaseUrl(request: {
  readonly headers: { readonly get: (name: string) => string | null };
}): string {
  const configured = process.env["PUBLIC_URL"]?.trim();
  if (configured) return validateAgentArtifactBaseUrl(configured);
  // A Host header is attacker-controlled. Only use a loopback host for local
  // development/test; deployed instances must configure their public origin.
  if (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") {
    const host = request.headers.get("host") ?? "localhost";
    if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host))
      return validateAgentArtifactBaseUrl(`http://${host}`);
    return validateAgentArtifactBaseUrl("http://localhost");
  }
  throw new Error("PUBLIC_URL must be configured for agent artifact URLs");
}

const releaseInfoCache = new Map<string, { checksum: string; at: number }>();
const RELEASE_INFO_TTL_MS = 60 * 60 * 1000;

/** The wire keys retain their Terraform names even for OpenTofu jobs. */
export async function agentReleaseInfo(
  tool: string,
  versionInput: string,
  architecture: string,
): Promise<{ version: string; url: string; checksum: string }> {
  if (tool !== "terraform" && tool !== "tofu") throw new Error("Unrecognized agent engine");
  const version = await resolveVersionConstraint(tool, versionInput || "latest");
  const arch = architecture === "aarch64" ? "arm64" : architecture;
  const release = engineArchive(tool, version, "linux", arch);
  const cached = releaseInfoCache.get(release.url);
  if (cached !== undefined && Date.now() - cached.at < RELEASE_INFO_TTL_MS) {
    return { version, url: release.url, checksum: cached.checksum };
  }
  const checksum = await releaseChecksum(release);
  if (checksum === undefined || !/^[0-9a-f]{64}$/.test(checksum))
    throw new Error(`No verified checksum for ${release.filename}`);
  releaseInfoCache.set(release.url, { checksum, at: Date.now() });
  return { version, url: release.url, checksum };
}

// --- Job payload ------------------------------------------------------------

export type AgentJobDetails = Readonly<{
  job: AgentJob;
  run: DeepReadonly<typeof runs.$inferSelect>;
  workspace: DeepReadonly<typeof workspaces.$inferSelect>;
  organizationName: string;
  configuration: DeepReadonly<typeof configurationVersions.$inferSelect> | null;
  planJobId?: string | null;
  nativePolicy?: boolean;
}>;

/** Mint a run token for the agent's cloud-protocol calls. */
export async function agentRunToken(runId: string, workspaceId: string, orgId: string): Promise<string> {
  return mintRunToken(runId, workspaceId, orgId);
}

export async function buildAgentJobPayload(
  details: AgentJobDetails,
  baseUrl: string,
  runToken: string,
  terraformInfo: Readonly<{ version: string; url: string; checksum: string }>,
  terraformVariables: Readonly<Record<string, string>>,
  environment: Readonly<Record<string, string>>,
): Promise<Record<string, unknown>> {
  const { job, run, workspace, organizationName } = details;
  const phase = job.phase;
  const jobPath = `/api/agent/jobs/${job.id}`;
  const validatedBaseUrl = validateAgentArtifactBaseUrl(baseUrl);
  // Artifact URLs must remain valid for the full one-hour job plus time for
  // final uploads and status callbacks.
  // Sign the lease as part of the path so the credential expires with it.
  const artifactUrl = (suffix: string): string =>
    signedApiURL(
      { url: validatedBaseUrl },
      `${jobPath}${suffix}?fencing_token=${job.fencingToken}`,
      "*",
      AGENT_ARTIFACT_URL_TTL_SECONDS,
    );
  const configurationUrl = artifactUrl("/configuration-version");
  const isDestroy = run.isDestroy === true;

  const data: Record<string, unknown> = {
    organization_name: organizationName,
    workspace_name: workspace.name,
    operation: phase,
    fencing_token: job.fencingToken,
    // The saved plan manifest names the job that produced the snapshot.
    ...(phase === "apply" && details.planJobId != null ? { plan_job_id: details.planJobId } : {}),
    plan_id: run.id,
    run_id: run.id,
    // The binary the agent must execute for this job. tfc-agent ignores it
    // and always runs terraform; terrence-agent uses it to pick tofu.
    iac_binary: job.iacBinary,
    working_directory: workspace.workingDirectory ?? "",
    parallelism: 10,
    ...(details.nativePolicy === true
      ? { native_policy_url: artifactUrl("/native-policy"), native_result_url: artifactUrl("/native-result") }
      : {}),
    configuration_version_url: configurationUrl,
    filesystem_url: artifactUrl("/filesystem"),
    terraform_url: terraformInfo.url,
    terraform_checksum: terraformInfo.checksum,
    terraform_log_url: artifactUrl("/log"),
    json_provider_schemas_url: artifactUrl("/provider-schemas"),
    json_plan_url: artifactUrl("/plan-json"),
    json_redacted_plan_url: artifactUrl("/plan-json-redacted"),
    sanitized_plan_url: artifactUrl("/plan-json-sanitized"),
    token: runToken,
    timeout: "1h",
    // Process environment for the agent's terraform invocation (env-category
    // workspace variables, e.g. TFE_TOKEN). Verified against tfc-agent
    // 1.30.1: data.environment is a map applied to the run environment.
    environment,
  };

  const commonContainer: Record<string, unknown> = {
    current_operation: phase,
    fencing_token: job.fencingToken,
    terraform_version: terraformInfo.version,
    variables: terraformVariables,
    parallelism: 10,
    destroy: isDestroy,
    refresh_only: run.refreshOnly === true,
    target_addrs: run.targetAddrs ?? [],
    replace_addrs: run.replaceAddrs ?? [],
    api_address: validatedBaseUrl,
    tfvars: {},
  };

  let container: Record<string, unknown>;
  if (phase === "plan") {
    container = {
      ...commonContainer,
      plan_mode: "plan",
      source_directory: "",
      raw_plan_url: artifactUrl("/raw-plan"),
      description: run.message ?? "",
      api_address: validatedBaseUrl,
      access_token: runToken,
      organization_id: workspace.orgId,
      agent_host_url: validatedBaseUrl,
      source_bundle_download_url: configurationUrl,
      plan_description_url: artifactUrl("/plan-description"),
      upload_url: artifactUrl("/upload"),
      outcome_upload_urls: {
        plan: artifactUrl("/outcomes/plan"),
        apply: artifactUrl("/outcomes/apply"),
      },
    };
  } else {
    container = {
      ...commonContainer,
      destroy: isDestroy,
      refresh_only: run.refreshOnly === true,
      target_addrs: run.targetAddrs ?? [],
      replace_addrs: run.replaceAddrs ?? [],
      plan_file: artifactUrl("/raw-plan"),
      apply_description_url: artifactUrl("/apply-description"),
      state_description_url: artifactUrl("/state-description"),
      outcome_upload_urls: {
        apply: artifactUrl("/outcomes/apply"),
      },
    };
  }

  return { type: phase, job_id: job.id, data, [phase]: container };
}

/** Resolve env-category variables for the agent run's process environment. */
export async function agentEnvironment(
  workspaceId: string,
  orgId: string,
  projectId: string | null,
  runVariables?: unknown,
): Promise<Record<string, string>> {
  const variables = await executionVariables(workspaceId, orgId, projectId);
  const out: Record<string, string> = {};
  for (const variable of [
    ...variables,
    ...normalizeRunVariables(runVariables),
    ...variables.filter((entry) => entry.priority),
  ]) {
    if (variable.category === "env") {
      out[variable.key] = variable.value;
    } else if (variable.category === "terraform") {
      // Terraform variables travel as TF_VAR_* environment variables
      // (verified against tfc-agent 1.30.1: the plan container's
      // `variables` key is not consumed; TF_VAR_ overrides are).
      out[`TF_VAR_${variable.key}`] = variable.value;
    }
  }
  return out;
}
