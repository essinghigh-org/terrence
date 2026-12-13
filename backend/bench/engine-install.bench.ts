// Each process installs a single inert ZIP then checks the same version in
// parallel. Never execute an engine, contact a registry or use a shared cache.
import { mkdtemp, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256File } from "../src/lib/file-hash";

const dir = await mkdtemp(join(tmpdir(), "terrence-engine-bench-"));
const originalFetch = globalThis.fetch;
try {
  const zip = Bun.which("zip");
  const unzip = Bun.which("unzip");
  if (zip === null || unzip === null) throw new Error("The benchmark needs zip and unzip");
  await symlink(unzip, join(dir, "unzip"));
  const size = 64 * 1024 * 1024;
  const payload = join(dir, "tofu");
  const archive = join(dir, "fixture.zip");
  await writeFile(payload, "");
  await truncate(payload, size);
  if (Bun.spawnSync([zip, "-0q", archive, "tofu"], { cwd: dir }).exitCode !== 0) {
    throw new Error("Could not prepare the fixture");
  }
  const digest = await sha256File(archive);
  const cache = join(dir, "cache");
  process.env["TERRENCE_BINARY_CACHE_DIR"] = cache;
  process.env["STORAGE_DIR"] = dir;
  process.env["PATH"] = dir;
  const { ensureBinary } = await import("../src/binaryManager");
  let downloads = 0;
  let filename = "";
  globalThis.fetch = (async (url: string) => {
    if (url.endsWith("SHA256SUMS")) return new Response(`${digest}  ${filename}\n`);
    if (!url.endsWith(".zip")) throw new Error("Unexpected URL");
    downloads++;
    filename = url.split("/").at(-1) ?? "";
    return new Response(Bun.file(archive).stream(65536));
  }) as typeof fetch;

  const version = "1.9.3";
  const path = join(cache, "tofu", version, "tofu");
  const install = () => ensureBinary("tofu", version);
  const before = process.cpuUsage();
  const start = performance.now();
  const cold = await install();
  const coldMs = performance.now() - start;
  const cpu = process.cpuUsage(before);
  const coldRssKiB = process.resourceUsage().maxRSS;
  if (cold?.binaryPath !== path || (await stat(path)).size !== size) throw new Error("Incomplete cold install");
  const warmStart = performance.now();
  const warm = await Promise.all(Array.from({ length: 8 }, install));
  const warmMs = performance.now() - warmStart;
  if (downloads !== 1 || warm.some((binary) => binary?.binaryPath !== path)) throw new Error("Unexpected cache miss");
  if ((await sha256File(payload)) !== (await sha256File(path))) throw new Error("Installed bytes changed");
  console.log(JSON.stringify({ coldMs, coldCpuUs: cpu.user + cpu.system, coldRssKiB, warmMs }));
} finally {
  globalThis.fetch = originalFetch;
  await rm(dir, { recursive: true, force: true });
}
