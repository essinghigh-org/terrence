import { createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { sha256File } from "./file-hash";
import { log } from "./log";

const storage = resolve(process.env["STORAGE_DIR"] ?? join(import.meta.dir, "../../storage"));
const configuredCache = process.env["TERRENCE_BINARY_CACHE_DIR"];
export const managedToolCacheDir =
  configuredCache === undefined || configuredCache === "" ? join(storage, "binaries") : resolve(configuredCache);
const integrityFile = ".integrity.json";
const lockStaleMs = 10 * 60_000;
const lockWaitMs = 5 * 60_000;

type Tool = "opa" | "infracost" | "tofu" | "terraform";
type Installed = { binaryPath: string; version: string };
type ToolSpec = Readonly<{
  tool: Tool;
  version: string;
  executable: string;
  /** Returns the SHA-256 of the staged executable, after any extraction. */
  install: (version: string, stagingDir: string) => Promise<string>;
}>;

type ToolIntegrity = { tool: Tool; version: string; binarySha256: string };

/** Stream only to private staging. No archive is unpacked or binary published before verification. */
export async function downloadVerifiedTool(
  url: string,
  path: string,
  timeoutMs: number,
  expectedAsset?: string,
): Promise<string> {
  const controller = new AbortController();
  try {
    const [binary, checksum] = await Promise.all([
      fetch(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]) }),
      fetch(url + ".sha256", { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]) }),
    ]);
    if (!binary.ok || binary.body === null) throw new Error(`HTTP ${binary.status} fetching ${url}`);
    if (!checksum.ok) throw new Error(`HTTP ${checksum.status} fetching checksum for ${url}`);
    const [digest, name] = (await checksum.text()).trim().split(/\s+/, 2);
    if (digest === undefined || !/^[0-9a-f]{64}$/i.test(digest)) throw new Error("Invalid SHA-256 checksum");
    if (expectedAsset !== undefined && name !== undefined && name !== expectedAsset) {
      throw new Error("Checksum entry names a different file");
    }
    await pipeline(binary.body, createWriteStream(path, { flags: "wx", mode: 0o600 }));
    const actual = await sha256File(path);
    if (actual !== digest.toLowerCase()) throw new Error("Downloaded file failed SHA-256 verification");
    return actual;
  } finally {
    controller.abort();
  }
}

type CacheStatus = "absent" | "invalid" | "verified" | "legacy";

function isEngine(tool: Tool): boolean {
  return tool === "terraform" || tool === "tofu";
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function expectedDigest(raw: string, tool: Tool, version: string): string | undefined {
  const metadata = JSON.parse(raw) as Partial<ToolIntegrity> | null;
  return metadata?.tool === tool &&
    metadata.version === version &&
    typeof metadata.binarySha256 === "string" &&
    /^[0-9a-f]{64}$/i.test(metadata.binarySha256)
    ? metadata.binarySha256.toLowerCase()
    : undefined;
}

/** Keep manually provisioned engines that predate digest files. The other
 * managed tools have always required metadata. */
async function inspectInstall(dir: string, binary: Readonly<Installed>, tool: Tool): Promise<CacheStatus> {
  try {
    const file = await lstat(binary.binaryPath);
    let raw: string;
    try {
      raw = await readFile(join(dir, integrityFile), "utf8");
    } catch (error) {
      if (
        isEngine(tool) &&
        missing(error) &&
        (file.isFile() || (file.isSymbolicLink() && (await stat(binary.binaryPath)).isFile()))
      ) {
        log.warn(
          `[terrence] Unverified cached ${tool} v${binary.version} at ${binary.binaryPath} (no integrity metadata)`,
        );
        return "legacy";
      }
      return "invalid";
    }
    const digest = expectedDigest(raw, tool, binary.version);
    if (!file.isFile() || digest === undefined) return "invalid";
    return (await sha256File(binary.binaryPath)) === digest ? "verified" : "invalid";
  } catch (error) {
    return missing(error) ? "absent" : "invalid";
  }
}

// Keep lock and directory names stable while older workers share the cache.
async function acquireLock(path: string): Promise<void> {
  const deadline = Date.now() + lockWaitMs;
  while (Date.now() < deadline) {
    try {
      await mkdir(path);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    try {
      if (Date.now() - (await stat(path)).mtimeMs > lockStaleMs) {
        await rm(path, { recursive: true, force: true });
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    await Bun.sleep(200);
  }
  throw new Error(`Timed out waiting for install lock ${path}`);
}

async function publish(spec: ToolSpec, version: string, target: string): Promise<void> {
  const staging = join(managedToolCacheDir, spec.tool, `.${spec.tool}-${version}.staging-${crypto.randomUUID()}`);
  await mkdir(staging, { mode: 0o700 });
  try {
    const binarySha256 = await spec.install(version, staging);
    const path = join(staging, spec.executable);
    if (!(await lstat(path)).isFile()) throw new Error("Missing executable in downloaded release");
    const metadata = { tool: spec.tool, version, binarySha256 };
    await chmod(path, 0o755);
    await writeFile(join(staging, integrityFile), JSON.stringify(metadata, null, 2), { mode: 0o600, flag: "wx" });
    await rm(target, { recursive: true, force: true });
    await rename(staging, target);
    log.info(`[terrence] Installed ${spec.tool} v${version} to ${target}`);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

async function withInstallLock<T>(root: string, tool: Tool, version: string, operation: () => Promise<T>): Promise<T> {
  const lock = join(root, `.${tool}-${version}.lock`);
  await acquireLock(lock);
  try {
    return await operation();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

/** Validate only published engine versions. A fresh install has no cache yet. */
export async function revalidateInstalledBinaries(baseDir: string = managedToolCacheDir): Promise<string[]> {
  const removed: string[] = [];
  for (const tool of ["tofu", "terraform"] as const) {
    const root = join(baseDir, tool);
    try {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const version = entry.name;
        const target = join(root, version);
        const binary = { binaryPath: join(target, tool), version };
        if ((await inspectInstall(target, binary, tool)) !== "invalid") continue;
        await withInstallLock(root, tool, version, async () => {
          // A concurrent installer could have repaired the cache already.
          if ((await inspectInstall(target, binary, tool)) !== "invalid") return;
          await rm(target, { recursive: true, force: true });
          removed.push(`${tool}/${version}`);
        });
      }
    } catch (error) {
      if (!missing(error)) log.warn(`[terrence] ${tool} integrity sweep failed: ${String(error)}`);
    }
  }
  return removed;
}

export async function resolveManagedTool(spec: ToolSpec): Promise<Installed | null> {
  const { tool } = spec;
  const version = /^v?([0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.]+)?)$/.exec(spec.version.trim())?.[1];
  if (version === undefined || (!isEngine(tool) && version.includes("-"))) {
    log.warn(`[terrence] Invalid ${tool.toUpperCase()}_VERSION "${spec.version}"`);
    return null;
  }
  const key = `${tool}:${version}`;
  const pending = installs.get(key);
  if (pending !== undefined) return pending;
  const current = resolveInstall(spec, version).finally((): void => {
    installs.delete(key);
  });
  installs.set(key, current);
  return current;
}

// The filesystem lock coordinates separate processes. Within this process,
// share only active work so simultaneous runs hash a large executable once.
const installs = new Map<string, Promise<Installed | null>>();

async function resolveInstall(spec: ToolSpec, version: string): Promise<Installed | null> {
  const { tool } = spec;
  const root = join(managedToolCacheDir, tool);
  const target = join(root, version);
  const binary = { binaryPath: join(target, spec.executable), version };
  const first = await inspectInstall(target, binary, tool);
  if (first === "verified" || first === "legacy") return binary;
  try {
    await mkdir(root, { recursive: true });
    return await withInstallLock(root, tool, version, async () => {
      const status = await inspectInstall(target, binary, tool);
      if (status === "invalid") {
        log.warn(`[terrence] Cached ${tool} v${version} failed integrity check. Fetching a replacement.`);
      }
      if (status === "absent" || status === "invalid") await publish(spec, version, target);
      return binary;
    });
  } catch (error) {
    log.warn(`[terrence] Could not install ${tool} v${version}: ${String(error)}`);
    return null;
  }
}
