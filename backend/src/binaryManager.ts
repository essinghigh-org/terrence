import { integerSetting } from "./lib/runtime-config";
import { isAbsolute, join, relative, resolve, sep } from "path";
import { exists, open, readdir, rm, unlink, lstat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { engineArchive, releaseChecksum, type Engine } from "./lib/engine-release";
import { sharePending } from "./lib/cache-lock";
import { managedToolCacheDir, resolveManagedTool } from "./lib/managed-tool";
import { spawn } from "bun";
import { envFlag } from "./lib/env";
import { log } from "./lib/log";
import { sha256File } from "./lib/file-hash";
import { isVersionCacheFresh, loadVersionCacheFile, saveVersionCacheFile } from "./lib/version-cache";
import type { DeepReadonly } from "./lib/types";

const STORAGE_DIR = resolve(process.env["STORAGE_DIR"] ?? join(import.meta.dir, "../storage"));
/** Reject a single archive entry whose normalized path escapes the extraction
 * root via an absolute path, a drive letter, or a `..` traversal segment. */
export function zipEntryEscapes(entry: string): boolean {
  const normalized = entry.replaceAll("\\", "/");
  return (
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split("/").some((segment): boolean => segment === "..")
  );
}

/** Official IaC zip packages contain exactly one member: the signed binary
 * itself (e.g. `tofu` or `terraform`, possibly prefixed with `./`). Return
 * the list of entries that are NOT that expected binary, so callers can
 * reject archives carrying anything extra (kanban 6.7). */
export function unexpectedZipMembers(entries: readonly string[], expectedBinary: string): string[] {
  return entries.filter((entry: string): boolean => {
    const normalized = entry.replaceAll("\\", "/").replace(/^\.\//, "");
    return normalized !== expectedBinary;
  });
}

/** Inspect a Zip archive's member list before extracting so a potentially
 * malicious entry can never be written outside the target directory. Returns
 * the member names, or `null` if the listing could not be produced. */
async function listZipEntries(zipPath: string): Promise<string[] | null> {
  const listingProc = spawn(["unzip", "-Z1", zipPath], { stdout: "pipe", stderr: "pipe" });
  const listingText = await new Response(listingProc.stdout).text();
  if ((await listingProc.exited) !== 0) return null;
  return listingText
    .split("\n")
    .map((entry): string => entry.trim())
    .filter((entry): boolean => entry !== "");
}

export { revalidateInstalledBinaries } from "./lib/managed-tool";

// ---------------------------------------------------------------------------
// Upstream rate-limit awareness (kanban 6.11)
//
// Unauthenticated GitHub API enumeration is the heaviest upstream caller;
// honor the X-RateLimit-* headers instead of hammering through a 403/429.
// While a limit is known to be exhausted we refuse to re-fetch until the
// reset timestamp passes; the version cache keeps serving in the meantime.
// ---------------------------------------------------------------------------

let rateLimitedUntil = 0;

/** Apply GitHub's X-RateLimit-* headers to our own fetch discipline.
 * Throws when the limit is known to be exhausted. */
function guardUpstreamRateLimit(response: DeepReadonly<Response>, context: string): void {
  const remainingRaw = response.headers.get("x-ratelimit-remaining");
  const resetRaw = response.headers.get("x-ratelimit-reset");
  if (remainingRaw === null || resetRaw === null) return;

  const remaining = Number.parseInt(remainingRaw, 10);
  const resetSec = Number.parseInt(resetRaw, 10);
  const resetMs = resetSec > 0 && resetSec <= 8_640_000_000_000 ? resetSec * 1000 : Date.now() + 60_000;

  if (Number.isFinite(remaining) && remaining <= 5) {
    log.warn(`[terrence] GitHub API rate limit headroom low (${remainingRaw} remaining) for ${context}`);
  }
  if (Number.isFinite(remaining) && remaining === 0) {
    rateLimitedUntil = resetMs;
    // The response that used the last request can still contain a complete release.
    if (!response.ok) throw new Error(`GitHub API rate limit exhausted for ${context}`);
  }
}

/** Called before touching GitHub's API while a known exhaustion window is
 * still open. Returns when the window has passed, throws otherwise. */
function assertNotRateLimited(context: string): void {
  if (rateLimitedUntil > Date.now()) {
    throw new Error(
      `GitHub API rate limit window active until ${new Date(rateLimitedUntil).toISOString()} (${context})`,
    );
  }
  rateLimitedUntil = 0;
}

type VersionSelector = string | ((version: string) => boolean);

function compareSemver(a: string, b: string): number {
  return Bun.semver.order(a, b);
}

/** Parse once per lookup. Ranges select stable releases only. The number of
 * written components matters for ~> (1.6 permits 1.7, 1.6.0 does not). */
function parseSelector(input: string): VersionSelector | undefined {
  const value = input.trim();
  if (value === "latest") return value;
  const pin = releaseVersion(value.replace(/^=\s*/, ""));
  if (pin !== undefined) return pin;
  const predicates: ((version: string) => boolean)[] = [];
  for (const clause of value.split(",")) {
    const match = /^(~>|>=|<=|>|<|!=|=)\s*v?(\d+)(?:\.(\d+)(?:\.(\d+))?)?$/.exec(clause.trim());
    if (match === null || (match[1] === "~>" && match[3] === undefined)) return undefined;
    const [, operator = "", major = "", minor = "0", patch] = match;
    const bound = `${major}.${minor}.${patch ?? "0"}`;
    const prefix = patch === undefined ? `${major}.` : `${major}.${minor}.`;
    predicates.push((version: string): boolean => {
      const order = compareSemver(version, bound);
      switch (operator) {
        case "~>":
          return order >= 0 && version.startsWith(prefix);
        case ">=":
          return order >= 0;
        case "<=":
          return order <= 0;
        case ">":
          return order > 0;
        case "<":
          return order < 0;
        case "!=":
          return order !== 0;
        default:
          return order === 0;
      }
    });
  }
  return (version: string): boolean =>
    !version.includes("-") && predicates.every((matches): boolean => matches(version));
}

export function validateVersion(version: string): boolean {
  return parseSelector(version) !== undefined;
}

// A resolved release must be concrete. validateVersion also accepts selectors
// such as "latest" and ranges, which are only valid as inputs to discovery.
function releaseVersion(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return /^v?([0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)*)?)$/.exec(value)?.[1];
}

export const resolveLatestVersion = sharePending(async (tool: Engine): Promise<string> => {
  try {
    if (tool === "tofu") {
      assertNotRateLimited("releases/latest");
      const res = await fetch("https://api.github.com/repos/opentofu/opentofu/releases/latest", {
        headers: { "User-Agent": "terrence-iac-manager", ...githubAuthHeaders() },
        signal: AbortSignal.timeout(10000),
      });
      guardUpstreamRateLimit(res, "releases/latest");
      if (res.ok) {
        const data = (await res.json()) as Record<string, unknown>;
        const tag = releaseVersion(data["tag_name"]);
        if (tag !== undefined) return tag;
      }
    } else {
      const res = await fetch("https://checkpoint-api.hashicorp.com/v1/check/terraform", {
        headers: { "User-Agent": "terrence-iac-manager" },
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        const data = (await res.json()) as Record<string, unknown>;
        const currentVersion = releaseVersion(data["current_version"]);
        if (currentVersion !== undefined) return currentVersion;
      }
    }
  } catch (err: unknown) {
    log.warn(`Could not resolve latest version for ${tool} from upstream; using last-known-good`, {
      tool,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  // Kanban 6.9: never fall back to a hard-coded version that goes stale.
  // Prefer the last-known-good discovery cache, then an already-installed
  // binary; only fail explicitly when neither exists.
  const fallback = await lastKnownGoodVersion(tool);
  if (fallback !== undefined) return fallback;
  throw new Error(
    `Could not resolve latest version for ${tool}: upstream unreachable and no cached or installed version exists`,
  );
});

function highestRelease(versions: readonly string[]): string | undefined {
  let best: string | undefined;
  for (const value of versions) {
    const version = releaseVersion(value);
    if (version !== undefined && (best === undefined || compareSemver(version, best) > 0)) best = version;
  }
  return best;
}

// Highest version from the persistent discovery cache (kanban 6.10), then
// from the installed-binary directory. Returns undefined when neither has
// usable data.
async function lastKnownGoodVersion(tool: "tofu" | "terraform"): Promise<string | undefined> {
  const cached = highestRelease(versionCache.get(tool)?.versions ?? []);
  if (cached !== undefined) return cached;
  return highestRelease(await installedBinaryVersions(tool));
}

// Available-versions cache. Persistent across restarts (kanban 6.10): the
// tofu path paginates the full GitHub release history (up to 100 requests),
// so a fresh fetch is deliberately reused for a long TTL. The cache file
// lives in the storage dir and is seeded into memory at startup.
const versionCache = new Map<string, { versions: string[]; fetchedAt: number }>();
const VERSION_CACHE_FILE = join(STORAGE_DIR, "version-cache.json");
const VERSION_CACHE_TTL_MS = integerSetting("TERRENCE_VERSION_CACHE_TTL_MS");
for (const [tool, entry] of Object.entries(loadVersionCacheFile(VERSION_CACHE_FILE))) {
  if (tool !== "tofu" && tool !== "terraform") continue;
  const versions = entry.versions.filter((version): boolean => releaseVersion(version) === version).sort(compareSemver);
  if (versions.length > 0) versionCache.set(tool, { ...entry, versions });
}

function githubAuthHeaders(): Record<string, string> {
  // Same GitHub-token discipline as resolveLatestVersion: CI runners share an
  // egress IP and the unauthenticated 60 req/hr ceiling is easily exhausted.
  const preferred = process.env["GITHUB_TOKEN"] ?? "";
  const githubToken = preferred === "" ? (process.env["GH_TOKEN"] ?? "") : preferred;
  return githubToken !== "" ? { Authorization: `Bearer ${githubToken}` } : {};
}

function tofuReleaseVersions(data: readonly Readonly<Record<string, unknown>>[]): string[] {
  return data
    .map((r: Readonly<Record<string, unknown>>): string | undefined => {
      const tagName = r["tag_name"];
      return typeof tagName === "string" ? tagName.replace(/^v/, "") : undefined;
    })
    .filter((v: string | undefined): v is string => v !== undefined && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(v));
}

async function fetchTofuVersions(): Promise<string[]> {
  // Paginate through all GitHub releases
  const versions: string[] = [];
  let page = 1;
  while (page <= 100) {
    assertNotRateLimited("releases enumeration");
    const res = await fetch(`https://api.github.com/repos/opentofu/opentofu/releases?per_page=100&page=${page}`, {
      headers: { "User-Agent": "terrence-iac-manager", ...githubAuthHeaders() },
      signal: AbortSignal.timeout(15000),
    });
    guardUpstreamRateLimit(res, `releases enumeration page ${page}`);
    if (!res.ok) throw new Error(`OpenTofu releases returned HTTP ${res.status}`);
    const data = (await res.json()) as Record<string, unknown>[];
    if (!Array.isArray(data)) throw new Error("Invalid OpenTofu releases");
    versions.push(...tofuReleaseVersions(data));
    page++;
    if (data.length < 100) break;
  }
  return versions;
}

async function fetchTerraformVersions(): Promise<string[]> {
  const res = await fetch("https://releases.hashicorp.com/terraform/index.json", {
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Terraform index returned HTTP ${res.status}`);
  const data = (await res.json()) as { versions?: Record<string, unknown> };
  return Object.keys(data.versions ?? {}).filter((v: string): boolean => /^[0-9]+\.[0-9]+\.[0-9]+$/.test(v));
}

// A failed or incomplete refresh must never replace the last usable index.
export const availableVersions = sharePending(async (tool: Engine): Promise<string[]> => {
  const cached = versionCache.get(tool);
  if (cached !== undefined && isVersionCacheFresh(cached, VERSION_CACHE_TTL_MS)) return cached.versions;
  try {
    const releases = tool === "tofu" ? await fetchTofuVersions() : await fetchTerraformVersions();
    if (releases.length === 0) throw new Error("Empty release list");
    const entry = { versions: [...new Set(releases)].sort(compareSemver), fetchedAt: Date.now() };
    versionCache.set(tool, entry);
    await saveVersionCacheFile(VERSION_CACHE_FILE, tool, entry);
    return entry.versions;
  } catch {
    if (cached !== undefined) return cached.versions;
    throw new Error(`Failed to fetch available versions for ${tool}`);
  }
});

// ---------------------------------------------------------------------------
// Binary download resilience (issue #602). Archives are 60-100 MiB, so the
// old 30s hard timeout was too short for slow links: 120s per attempt with
// an env override, plus bounded retries with backoff. Unknown versions and
// rejected archives fail fast instead of burning the retry budget.
// ---------------------------------------------------------------------------

/** Per-attempt binary download timeout. Overridable for slow links. */
export function resolveBinaryDownloadTimeoutMs(): number {
  return integerSetting("TERRENCE_BINARY_DOWNLOAD_TIMEOUT_MS");
}

/** Retries for timed-out or transient binary downloads. Capped so a wedged
 * upstream cannot stall run startup for long. */
export function resolveBinaryDownloadRetries(): number {
  return integerSetting("TERRENCE_BINARY_DOWNLOAD_RETRIES");
}

/** A failed binary-archive download. `retryable` is false for failures
 * another attempt cannot fix (unpublished version, rejected archive). */
export class BinaryDownloadError extends Error {
  public readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "BinaryDownloadError";
    this.retryable = retryable;
  }
}

export function isRetryableBinaryDownloadError(error: unknown): boolean {
  return error instanceof BinaryDownloadError && error.retryable;
}

const MAX_BINARY_SIZE = 100 * 1024 * 1024;

/** Hash each chunk on its way to private staging. Awaiting each write
 * bounds memory even if the sender omits or understates Content-Length. */
// eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types
async function saveBinaryArchive(res: Response, path: string): Promise<string> {
  const reader = res.body?.getReader();
  if (reader === undefined) throw new BinaryDownloadError("Binary download body is empty", true);
  const hash = createHash("sha256");
  let bytes = 0;
  const file = await open(path, "wx", 0o600).catch(async (error: unknown): Promise<never> => {
    await reader.cancel().catch((): void => undefined);
    reader.releaseLock();
    throw error;
  });
  try {
    for (;;) {
      const { done, value } = await reader.read().catch((error: unknown): never => {
        throw new BinaryDownloadError(`Binary download body read failed: ${String(error)}`, true);
      });
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BINARY_SIZE) {
        throw new BinaryDownloadError(`Binary package too large: response exceeds ${MAX_BINARY_SIZE} limit`, false);
      }
      hash.update(value);
      await file.writeFile(value);
    }
    if (bytes === 0) throw new BinaryDownloadError("Binary download body is empty", true);
    return hash.digest("hex");
  } catch (error) {
    await reader.cancel().catch((): void => undefined);
    await rm(path, { force: true });
    throw error;
  } finally {
    reader.releaseLock();
    await file.close();
  }
}

/** Fetch one binary archive with a bounded timeout. Throws
 * BinaryDownloadError: retryable for timeouts, network failures, and
 * 429/5xx; fail-fast for 404/4xx and oversize archives. */
export async function fetchBinaryArchive(downloadUrl: string, timeoutMs: number, path: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(downloadUrl, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new BinaryDownloadError(
        `Binary download timed out after ${timeoutMs}ms (raise TERRENCE_BINARY_DOWNLOAD_TIMEOUT_MS on slow links)`,
        true,
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new BinaryDownloadError(`Binary download failed: ${message}`, true);
  }
  if (!res.ok) await res.body?.cancel().catch((): void => undefined);
  if (res.status === 404) {
    throw new BinaryDownloadError(
      `Binary archive not found at ${downloadUrl} (HTTP 404): the requested version was never published for this OS/arch`,
      false,
    );
  }
  if (!res.ok) {
    const retryable = res.status === 429 || res.status >= 500;
    throw new BinaryDownloadError(`HTTP status ${res.status} when fetching binary package`, retryable);
  }
  const contentLength = res.headers.get("content-length");
  if (contentLength !== null) {
    const parsed = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsed) && parsed > MAX_BINARY_SIZE) {
      await res.body?.cancel().catch((): void => undefined);
      throw new BinaryDownloadError(
        `Binary package too large: ${parsed} bytes exceeds ${MAX_BINARY_SIZE} limit`,
        false,
      );
    }
  }
  return saveBinaryArchive(res, path);
}

// ---------------------------------------------------------------------------
// Run-creation preflight (issue #602). Network-free: only the on-disk cache,
// a PATH probe, and release lists already known from earlier discovery.
// Anything inconclusive defers to ensureBinary at run time so on-demand
// download keeps working.
// ---------------------------------------------------------------------------

/** Ignore lock directories and incomplete downloads from older releases. */
export async function installedBinaryVersions(tool: "tofu" | "terraform"): Promise<string[]> {
  try {
    const root = join(managedToolCacheDir, tool);
    const versions: string[] = [];
    for (const entry of await readdir(root)) {
      if (/^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?$/.test(entry) && (await exists(join(root, entry, tool))))
        versions.push(entry);
    }
    return versions;
  } catch {
    return [];
  }
}

/** Release versions already known without network: the live discovery cache
 * (fresh or stale), falling
 * back to the persisted discovery file. Empty when nothing is known yet. */
export function knownAvailableVersions(tool: "tofu" | "terraform"): string[] {
  const live = versionCache.get(tool);
  if (live !== undefined && live.versions.length > 0) return [...live.versions];
  return (loadVersionCacheFile(VERSION_CACHE_FILE)[tool]?.versions ?? []).filter(
    (version): boolean => releaseVersion(version) === version,
  );
}

/** Closest candidate to an exact target: the highest version at or below the
 * target, else the highest known. Undefined when there are no candidates. */
function closestKnownVersion(target: string, candidates: readonly string[]): string | undefined {
  const normalized = target.replace(/^v/, "");
  let below: string | undefined;
  let highest: string | undefined;
  for (const candidate of candidates) {
    if (highest === undefined || compareSemver(candidate, highest) > 0) highest = candidate;
    if (compareSemver(candidate, normalized) <= 0 && (below === undefined || compareSemver(candidate, below) > 0)) {
      below = candidate;
    }
  }
  return below ?? highest;
}

export type BinaryPreflight = { ok: true } | { ok: false; detail: string };

/**
 * Fail fast on exact versions that can never resolve: well-formed but absent
 * from the known release list with nothing usable installed. Returns ok for
 * constraints/"latest" (they need network to resolve) and whenever nothing
 * is known locally (a cold or offline host defers to the run-time download
 * attempt, which reports the failure with remedies).
 */
export async function preflightBinaryAvailability(
  toolInput?: string | null,
  versionInput?: string | null,
): Promise<BinaryPreflight> {
  const tool = toolInput?.toLowerCase() === "terraform" ? "terraform" : "tofu";
  const raw = versionInput !== null && versionInput !== undefined && versionInput !== "" ? versionInput : "latest";
  const selector = parseSelector(raw);
  if (selector === undefined) {
    return {
      ok: false,
      detail: `Invalid ${tool} version "${raw}": expected an exact version such as 1.9.0, "latest", or a constraint such as ">= 1.5, < 2.0".`,
    };
  }
  if (typeof selector !== "string" || selector === "latest") return { ok: true };
  const exact = selector;
  // Release discovery only tracks stable versions, so a prerelease pin can
  // never be confirmed from the known list; defer it to run-time resolution
  // (unchanged behavior) rather than 422ing a published prerelease.
  if (exact.includes("-")) return { ok: true };
  if (await exists(join(managedToolCacheDir, tool, exact, tool))) return { ok: true };
  if ((await systemBinaryFallback(tool, exact)) !== null) return { ok: true };
  const known = knownAvailableVersions(tool);
  if (known.length === 0) return { ok: true };
  if (known.includes(exact)) return { ok: true };
  const closest = closestKnownVersion(exact, [...(await installedBinaryVersions(tool)), ...known]);
  const hint = closest === undefined ? "no versions are cached or known" : `closest known version: ${closest}`;
  return {
    ok: false,
    detail:
      `${tool} version ${exact} is not available (${hint}). ` +
      `The run would fail while resolving its CLI binary. If the version was just released, wait for version discovery to refresh or pre-install the binary; ` +
      `set GITHUB_TOKEN or GH_TOKEN when release enumeration is rate-limited.`,
  };
}

export class NoMatchingRelease extends Error {}

export async function resolveVersionConstraint(tool: Engine, constraint: string): Promise<string> {
  const selector = parseSelector(constraint);
  if (selector === undefined) throw new NoMatchingRelease(`Invalid ${tool} version constraint`);
  if (typeof selector === "string") return selector === "latest" ? resolveLatestVersion(tool) : selector;
  const selected = (await availableVersions(tool)).findLast(selector);
  if (selected === undefined) {
    // An outage can leave only a stale index. A newer matching release may exist.
    if (!isVersionCacheFresh(versionCache.get(tool), VERSION_CACHE_TTL_MS))
      throw new Error(`Could not refresh available versions for ${tool}`);
    throw new NoMatchingRelease(`No ${tool} version matching "${constraint}" found`);
  }
  return selected;
}

async function systemBinaryFallback(
  tool: "tofu" | "terraform",
  constraint: string,
): Promise<{ binaryPath: string; tool: string; version: string } | null> {
  try {
    const which = spawn(["which", tool]);
    if ((await which.exited) !== 0) return null;
    const binaryPath = (await new Response(which.stdout).text()).trim();
    if (binaryPath === "") return null;
    const versionProcess = spawn([binaryPath, "version"]);
    const probeTimeout = integerSetting("TERRENCE_BINARY_PROBE_TIMEOUT_MS");
    const output = await new Promise<string | null>((resolve): void => {
      let settled = false;
      const timer = setTimeout((): void => {
        settled = true;
        try {
          versionProcess.kill();
        } catch {}
        resolve(null);
      }, probeTimeout);
      versionProcess.exited.then(
        async (exitCode): Promise<void> => {
          const stdout = await new Response(versionProcess.stdout).text();
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(exitCode === 0 ? stdout.trim() : null);
        },
        (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(null);
        },
      );
    });
    if (output === null) return null;
    const match = /(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]+)?)/.exec(output);
    const version = match?.[1];
    const matchVersion = parseSelector(constraint);
    if (version === undefined || matchVersion === undefined) return null;
    if (
      typeof matchVersion === "string" ? matchVersion !== "latest" && version !== matchVersion : !matchVersion(version)
    )
      return null;
    return { binaryPath, tool, version };
  } catch {
    return null;
  }
}

type BinaryResolution = { binaryPath: string; tool: string; version: string };

export async function ensureBinary(
  toolInput?: string | null,
  versionInput?: string | null,
): Promise<BinaryResolution | null> {
  const tool = toolInput?.toLowerCase() === "terraform" ? "terraform" : "tofu";
  let version = versionInput !== null && versionInput !== undefined && versionInput !== "" ? versionInput : "latest";

  if (!validateVersion(version)) {
    console.warn(`[terrence] Invalid version format requested: ${versionInput ?? ""}`);
    return null;
  }

  // Resolve constraints to exact versions. If discovery is unavailable after
  // a restart, a locally installed binary is still usable when its own
  // version satisfies the requested constraint.
  try {
    version = await resolveVersionConstraint(tool, version);
  } catch (error: unknown) {
    const fallback = await systemBinaryFallback(tool, version);
    if (fallback !== null) {
      log.warn(`[terrence] Using system-installed ${tool} v${fallback.version}; version discovery failed`);
      return fallback;
    }
    throw error;
  }
  version = version.replace(/^v/, "");
  // A system binary is only accepted after its reported version matches this
  // resolved version exactly. Falling back is therefore safe for pending runs
  // whose managed cache disappeared during a restart, including exact-version
  // runs; ALLOW_TOOL_FALLBACK remains reserved for alternate-tool fallback.

  async function fetchBinaryWithRetries(
    tool: "tofu" | "terraform",
    version: string,
    downloadUrl: string,
    zipPath: string,
  ): Promise<string> {
    // Issue #602: retry slow-link timeouts and transient upstream failures
    // with backoff; unpublished versions and rejected archives fail fast.
    const downloadTimeoutMs = resolveBinaryDownloadTimeoutMs();
    const downloadRetries = resolveBinaryDownloadRetries();
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) {
        const backoffMs = Math.min(1000 * 2 ** (attempt - 1), 10_000);
        log.info(`Retrying ${tool} v${version} download (attempt ${attempt + 1} of ${downloadRetries + 1})`);
        await new Promise<void>((resolve): void => {
          setTimeout(resolve, backoffMs);
        });
      }
      try {
        return await fetchBinaryArchive(downloadUrl, downloadTimeoutMs, zipPath);
      } catch (downloadErr: unknown) {
        if (attempt >= downloadRetries || !isRetryableBinaryDownloadError(downloadErr)) throw downloadErr;
      }
    }
  }

  async function downloadBinaryArchive(
    tool: "tofu" | "terraform",
    version: string,
    targetDir: string,
  ): Promise<string> {
    const zipPath = join(targetDir, "download.zip");

    const arch = process.arch === "arm64" ? "arm64" : "amd64";
    const os = process.platform === "darwin" ? "darwin" : "linux";

    const release = engineArchive(tool, version, os, arch);
    log.info(`Downloading ${tool} v${version} from ${release.url}`);
    const digest = await fetchBinaryWithRetries(tool, version, release.url, zipPath);
    const expected = await releaseChecksum(release).catch((): undefined => undefined);
    if (expected === undefined && envFlag("ALLOW_UNVERIFIED_CHECKSUMS")) {
      log.warn(`Checksum unavailable for ${release.filename}. Accepting unverified download by configuration.`);
    } else if (expected !== digest) {
      throw new Error(`SHA256 verification failed for ${release.filename}`);
    }
    return zipPath;
  }

  async function assertSafeZipMembers(tool: "tofu" | "terraform", zipPath: string): Promise<void> {
    // Zip Slip protection: verify the archive's member list BEFORE extraction
    // so a malicious entry can never be written outside the target directory.
    const zipEntries = await listZipEntries(zipPath);
    if (zipEntries === null || zipEntries.some(zipEntryEscapes)) {
      throw new Error("Zip Slip detected: archive contains a path that escapes the target directory");
    }

    // Official packages contain the binary and standard release documentation;
    // reject anything unexpected (kanban 6.7) so an archive smuggling extra files is never unpacked.
    const ALLOWED_EXTRAS = new Set(["LICENSE", "LICENSE.txt", "README.md", "CHANGELOG.md"]);
    const unexpected = unexpectedZipMembers(zipEntries, tool).filter(
      (entry): boolean => !ALLOWED_EXTRAS.has(entry.replaceAll("\\", "/").replace(/^\.\//, "")),
    );
    if (unexpected.length > 0) {
      throw new Error(`Archive contains unexpected members (${unexpected.join(", ")}); refusing to extract`);
    }
  }

  async function extractionEscaped(targetDir: string): Promise<boolean> {
    // Defense in depth: confirm every extracted path still resolves under the
    // target directory (path containment, not a string prefix check).
    const resolvedTarget = resolve(targetDir);
    const entries = await readdir(targetDir, { recursive: true, withFileTypes: false });
    return entries.some((entry): boolean => {
      const relativePath = relative(resolvedTarget, resolve(join(targetDir, entry)));
      return relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath);
    });
  }

  const installed = await resolveManagedTool({
    tool,
    version,
    executable: tool,
    install: async (release, stagingDir): Promise<string> => {
      const zipPath = await downloadBinaryArchive(tool, release, stagingDir);
      await assertSafeZipMembers(tool, zipPath);
      const unzip = spawn(["unzip", "-o", zipPath, "-d", stagingDir], { stdout: "ignore", stderr: "ignore" });
      const exitCode = await unzip.exited;
      if (exitCode !== 0) throw new Error(`Unzip failed with exit code ${exitCode}`);
      await unlink(zipPath);
      if (await extractionEscaped(stagingDir)) throw new Error("Archive escaped the staging directory");
      const path = join(stagingDir, tool);
      if (!(await lstat(path)).isFile()) throw new Error("Missing regular executable in downloaded release");
      return sha256File(path);
    },
  });
  if (installed !== null) return { ...installed, tool };
  return fallbackAfterInstallFailure(tool, version);
}

async function fallbackAfterInstallFailure(
  tool: "tofu" | "terraform",
  version: string,
): Promise<BinaryResolution | null> {
  const fallback = await systemBinaryFallback(tool, version);
  if (fallback !== null) {
    log.info(
      `System-installed ${tool} v${fallback.version} satisfies constraint "${version}" at ${fallback.binaryPath}`,
    );
    return fallback;
  }

  // Alternate-tool fallback ONLY if opt-in via environment flag
  if (envFlag("ALLOW_TOOL_FALLBACK")) {
    const fallbackTool = tool === "tofu" ? "terraform" : "tofu";
    try {
      const sysAlt = spawn(["which", fallbackTool]);
      if ((await sysAlt.exited) === 0) {
        const sysPath = (await new Response(sysAlt.stdout).text()).trim();
        if (sysPath !== "") {
          console.warn(`[terrence] ALLOW_TOOL_FALLBACK: using alternative tool ${fallbackTool} at ${sysPath}`);
          return { binaryPath: sysPath, tool: fallbackTool, version: "system-fallback" };
        }
      }
    } catch {}
  }

  return null;
}
