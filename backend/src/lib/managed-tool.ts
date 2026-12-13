import { createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { sha256File } from "./file-hash";
import { log } from "./log";

const storage = resolve(process.env["STORAGE_DIR"] ?? join(import.meta.dir, "../../storage"));
const configuredCache = process.env["TERRENCE_BINARY_CACHE_DIR"];
const cache =
  configuredCache === undefined || configuredCache === "" ? join(storage, "binaries") : resolve(configuredCache);
const integrityFile = ".integrity.json";
const lockStaleMs = 10 * 60_000;
const lockWaitMs = 5 * 60_000;

type Tool = "opa" | "infracost";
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

async function validInstall(dir: string, binary: Readonly<Installed>, tool: Tool): Promise<boolean> {
  try {
    const metadata = (await Bun.file(join(dir, integrityFile)).json()) as Partial<ToolIntegrity> | null;
    return (
      metadata?.tool === tool &&
      metadata.version === binary.version &&
      typeof metadata.binarySha256 === "string" &&
      /^[0-9a-f]{64}$/.test(metadata.binarySha256) &&
      (await lstat(binary.binaryPath)).isFile() &&
      (await sha256File(binary.binaryPath)) === metadata.binarySha256
    );
  } catch {
    return false;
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
  const staging = join(cache, spec.tool, `.${spec.tool}-${version}.staging-${crypto.randomUUID()}`);
  await mkdir(staging);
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

/** Both tools accept exact versions with at most one leading v. */
export async function resolveManagedTool(spec: ToolSpec): Promise<Installed | null> {
  const { tool } = spec;
  const version = /^v?([0-9]+\.[0-9]+\.[0-9]+)$/.exec(spec.version.trim())?.[1];
  if (version === undefined) {
    log.warn(`[terrence] Invalid ${tool.toUpperCase()}_VERSION "${spec.version}"`);
    return null;
  }
  const root = join(cache, tool);
  const target = join(root, version);
  const binary = { binaryPath: join(target, spec.executable), version };
  if (await validInstall(target, binary, tool)) return binary;
  const lock = join(root, `.${tool}-${version}.lock`);
  try {
    await mkdir(root, { recursive: true });
    await acquireLock(lock);
    try {
      // A concurrent installer may have finished while we waited.
      if (!(await validInstall(target, binary, tool))) await publish(spec, version, target);
      return binary;
    } finally {
      await rm(lock, { recursive: true, force: true });
    }
  } catch (error) {
    log.warn(`[terrence] Could not install ${tool} v${version}: ${String(error)}`);
    return null;
  }
}
