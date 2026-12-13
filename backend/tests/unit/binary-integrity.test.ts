import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile, open, symlink } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "node:crypto";
import { sha256File } from "../../src/lib/file-hash";

import { azureDevOpsZipFixture as zip } from "../fixtures/ado-zip";
import { revalidateInstalledBinaries } from "../../src/binaryManager";

let dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "terrence-integrity-"));
  dirs.push(dir);
  return dir;
}

afterEach(async (): Promise<void> => {
  await Promise.all(dirs.map((dir): Promise<void> => rm(dir, { recursive: true, force: true })));
  dirs = [];
});

test("a cache sweep removes damaged or misplaced installs and leaves legacy binaries intact", async () => {
  const base = join(await tempDir(), "binaries");
  expect(await revalidateInstalledBinaries(base)).toEqual([]);
  const binary = "verified binary";
  const metadata = { tool: "tofu", version: "1.9.3", binarySha256: createHash("sha256").update(binary).digest("hex") };
  const installs = [
    ["tofu", "1.9.3", binary, JSON.stringify(metadata), true],
    ["tofu", "1.9.2", binary, JSON.stringify(metadata), false],
    ["terraform", "1.9.3", binary, JSON.stringify(metadata), false],
    ["tofu", "1.9.1", "modified", JSON.stringify({ ...metadata, version: "1.9.1" }), false],
    ["tofu", "1.9.0", binary, "{", false],
    ["terraform", "1.5.1", binary, "null", false],
    ["tofu", "1.7.2", binary, null, true],
  ] as const;
  for (const [tool, version, content, sidecar] of installs) {
    const dir = join(base, tool, version);
    await Bun.write(join(dir, tool), content);
    if (sidecar !== null) await writeFile(join(dir, ".integrity.json"), sidecar);
  }
  const removed = await revalidateInstalledBinaries(base);
  for (const [tool, version, , , keeps] of installs) {
    expect(removed.includes(`${tool}/${version}`)).toBe(!keeps);
    expect(await Bun.file(join(base, tool, version, tool)).exists()).toBe(keeps);
  }
});

test("concurrent engine installs publish only a verified archive and repair a misplaced release", async () => {
  const dir = await tempDir();
  const unzip = Bun.which("unzip");
  if (unzip === null) throw new Error("Unzip is required for the engine installer");
  await symlink(unzip, join(dir, "unzip"));
  // Use an inert ZIP and a cache owned by this subprocess. No engine runs.
  const archive = zip([
    { name: "tofu", data: "sample executable" },
    { name: "LICENSE.txt", data: "sample license" },
  ]);
  await writeFile(join(dir, "release.zip"), archive);
  const script = `
    import { join } from "node:path";
    import { readdir, readFile, writeFile, stat } from "node:fs/promises";
    import { ensureBinary } from "./src/binaryManager";
    const cache = process.env.TERRENCE_BINARY_CACHE_DIR;
    const root = join(cache, "tofu");
    const version = "1.9.3-rc.1";
    const target = join(root, version);
    const metadataPath = join(target, ".integrity.json");
    const archive = await readFile(join(cache,"release.zip"));
    const sha = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
    let requests = 0, manifests = 0;
    let filename;
    const visible = [];
    globalThis.fetch = async (url) => {
      if (url.endsWith("SHA256SUMS")) {
        manifests++;
        return new Response("0".repeat(64) + "  " + filename + ".sig\\n" + sha + "  " + filename);
      }
      requests++;
      visible.push((await readdir(root)).includes(version));
      filename = url.split("/").at(-1);
      return new Response(archive);
    };
    const install = () => ensureBinary("tofu", version);
    const results = await Promise.all(Array.from({ length: 8 }, install));
    if (results.some(item => item?.binaryPath !== join(target, "tofu"))) throw Error("missing install");
    const cached = await install();
    const executable = ((await stat(cached.binaryPath)).mode & 0o111) !== 0;
    const metadata = await Bun.file(metadataPath).json();
    await writeFile(metadataPath, JSON.stringify({...metadata, tool:"terraform"}));
    const c = await install();
    const repaired = await Bun.file(metadataPath).json();
    globalThis.fetch = async (url) => {
      if (url.endsWith("SHA256SUMS")) return new Response("0".repeat(64) + "  " + filename);
      filename = url.split("/").at(-1);
      return new Response(archive);
    };
    const rejected = await ensureBinary("tofu", "1.10.0");
    console.log(JSON.stringify({ requests, manifests, executable, visible, repaired, rejected, binary: await Bun.file(c.binaryPath).text(), files: await readdir(root) }));
  `;
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
    cwd: join(import.meta.dir, "../.."),
    env: {
      ...process.env,
      PATH: dir,
      STORAGE_DIR: dir,
      TERRENCE_BINARY_CACHE_DIR: dir,
      TERRENCE_BINARY_DOWNLOAD_RETRIES: "0",
      ALLOW_UNVERIFIED_CHECKSUMS: "0",
      ALLOW_TOOL_FALLBACK: "0",
    },
  });
  expect(child.exitCode, child.stderr.toString().slice(0, 800)).toBe(0);
  expect(JSON.parse(child.stdout.toString().trim().split("\n").at(-1) ?? "")).toEqual({
    requests: 2,
    manifests: 2,
    executable: true,
    rejected: null,
    visible: [false, true],
    files: ["1.9.3-rc.1"],
    binary: "sample executable",
    repaired: {
      tool: "tofu",
      version: "1.9.3-rc.1",
      binarySha256: createHash("sha256").update("sample executable").digest("hex"),
    },
  });
});

test("streamed binary hashes cover chunk boundaries and reject missing files", async (): Promise<void> => {
  const path = join(await tempDir(), "large-binary");
  const file = await open(path, "w");
  const expected = createHash("sha256");
  try {
    for (let i = 0; i < 100; i++) {
      const chunk = Buffer.alloc(17001, i);
      await file.writeFile(chunk);
      expected.update(chunk);
    }
  } finally {
    await file.close();
  }
  expect(await sha256File(path)).toBe(expected.digest("hex"));
  await rm(path);
  expect(sha256File(path)).rejects.toThrow();
});
