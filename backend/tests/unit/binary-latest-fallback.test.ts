import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

// Kanban 6.9: "latest" version discovery must never fall back to hard-coded
// versions that go stale. The resolver runs in a fresh `bun -e` subprocess
// with an isolated STORAGE_DIR so module-level caches (version-cache file,
// managedToolCacheDir) are deterministic.
let dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "terrence-latest-fallback-"));
  dirs.push(dir);
  return dir;
}

afterEach(async (): Promise<void> => {
  await Promise.all(dirs.map((dir): Promise<void> => rm(dir, { recursive: true, force: true })));
  dirs = [];
});

const script = `
const { mkdir, writeFile } = await import("node:fs/promises");
const { join } = await import("node:path");
const { resolveLatestVersion } = await import("./src/binaryManager.ts");

const out = {};

// Upstream unreachable, nothing cached or installed: explicit failure, never
// a silently ancient version.
globalThis.fetch = async () => { throw new Error("network down"); };
try {
  await resolveLatestVersion("tofu");
  out.explicitFailure = false;
} catch (error) {
  out.explicitFailure = String(error.message).includes("no cached or installed version");
}

// Upstream unreachable, installed binary present: last-known-good on disk wins.
const installedDir = join(process.env.TERRENCE_BINARY_CACHE_DIR, "tofu", "1.9.3");
await mkdir(installedDir, { recursive: true });
await writeFile(join(installedDir, "tofu"), "x");
// A previous failed downloader could leave a newer directory without an executable.
await mkdir(join(process.env.TERRENCE_BINARY_CACHE_DIR, "tofu", "2.0.0"), { recursive: true });
out.installedFallback = (await resolveLatestVersion("tofu")) === "1.9.3";

// Upstream reachable: remote tag wins as before.
globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  json: async () => ({ tag_name: "v1.8.1" }),
});
out.remoteWins = (await resolveLatestVersion("tofu")) === "1.8.1";

console.log(JSON.stringify(out));
`;

async function runDiscovery(program: string, primary = "", fallback = ""): Promise<string> {
  const dir = await tempDir();
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", program], {
    cwd: join(import.meta.dir, "../.."),
    env: {
      ...(process.env as Record<string, string>),
      GITHUB_TOKEN: primary,
      GH_TOKEN: fallback,
      STORAGE_DIR: join(dir, "storage"),
      TERRENCE_BINARY_CACHE_DIR: join(dir, "binaries"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode, result.stderr.toString().slice(0, 1000)).toBe(0);
  return result.stdout.toString().trim().split("\n").at(-1) ?? "";
}

test("latest-version resolution falls back to last-known-good, never hard-coded (kanban 6.9)", async () => {
  expect(JSON.parse(await runDiscovery(script))).toEqual({
    explicitFailure: true,
    installedFallback: true,
    remoteWins: true,
  });
});

// Regression: 1214b3e
test("latest requires a concrete release even if upstream or cached responses contain selectors", async () => {
  const result = await runDiscovery(`
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = process.env.STORAGE_DIR;
    await mkdir(dir, {recursive: true});
    const invalid = ["vv1.2.3", "latest", ">= 1.3", "~> 1.2.3", "9.9.9-rc..1", "1.2"];
    const entry = {versions: [...invalid, "1.0.3", "1.0.2"], fetchedAt: Date.now()};
    await writeFile(join(dir, "version-cache.json"), JSON.stringify({tofu: entry, terraform: entry}));
    const { resolveLatestVersion } = await import("./src/binaryManager.ts");
    const rows = [];
    for (const value of [...invalid, null, 123, "1.2.3", "v1.2.3", "v1.2.3-rc.1"]) {
      globalThis.fetch = async () => Response.json({tag_name: value, current_version: value});
      rows.push([value, await resolveLatestVersion("tofu"), await resolveLatestVersion("terraform")]);
    }
    console.log(JSON.stringify(rows));
  `);
  for (const [input, tofu, terraform] of JSON.parse(result) as [unknown, string, string][]) {
    const exact = input === "v1.2.3-rc.1" ? "1.2.3-rc.1" : input === "v1.2.3" || input === "1.2.3" ? "1.2.3" : "1.0.3";
    expect([tofu, terraform], String(input)).toEqual([exact, exact]);
  }
});

// Regression: d6a65c1
test("both release lookups send the preferred token only to GitHub, including later pages", async () => {
  for (const [primary, fallback] of [
    ["", ""],
    ["", "secondary"],
    ["primary", ""],
    ["primary", "secondary"],
  ] as const) {
    const result = await runDiscovery(
      `
      if (!process.env.GITHUB_TOKEN) delete process.env.GITHUB_TOKEN;
      if (!process.env.GH_TOKEN) delete process.env.GH_TOKEN;
      const { availableVersions, resolveLatestVersion } = await import("./src/binaryManager.ts");
      const calls = [];
      globalThis.fetch = async (url, init) => {
        const { hostname, searchParams, pathname } = new URL(url);
        calls.push([hostname, new Headers(init?.headers).get("authorization")]);
        if (pathname.endsWith("/latest")) return Response.json({tag_name: "v1.2.3"});
        if (pathname.endsWith("/releases")) {
          return Response.json(searchParams.get("page") === "1" ? Array(100).fill({tag_name: "v1.2.3"}) : []);
        }
        return Response.json({current_version: "1.2.3", versions: {"1.2.3": {}}});
      };
      for (const tool of ["tofu", "terraform"]) {
        await Promise.all(Array.from({ length: 8 }, () => resolveLatestVersion(tool)));
        await Promise.all(Array.from({ length: 8 }, () => availableVersions(tool)));
      }
      console.log(JSON.stringify(calls));
    `,
      primary,
      fallback,
    );
    const token = primary || fallback;
    const github = ["api.github.com", token === "" ? null : `Bearer ${token}`];
    expect(JSON.parse(result)).toEqual([
      github,
      github,
      github,
      ["checkpoint-api.hashicorp.com", null],
      ["releases.hashicorp.com", null],
    ]);
  }
});

test("a rate limit on a later OpenTofu page preserves the last complete list without blocking Terraform", async () => {
  const result = await runDiscovery(`
    const file = process.env.STORAGE_DIR + "/version-cache.json";
    const stale = {versions:["1.6.10", "1.6.5", "1.6.6"], fetchedAt: 1};
    await Bun.write(file, JSON.stringify({tofu:stale}));
    const {availableVersions,resolveVersionConstraint} = await import("./src/binaryManager");
    const calls = [];
    globalThis.fetch = async url => {
      const {hostname, searchParams} = new URL(url);
      const page = searchParams.get("page");
      calls.push([hostname,page]);
      if (page==="1") return Response.json(Array(100).fill({tag_name:"v1.9.0"}));
      if (page==="2") return new Response(null,{status:403, headers:{"x-ratelimit-remaining":"0","x-ratelimit-reset":String(Math.floor(Date.now()/1000)+600)}});
      return Response.json({versions:{"2.0.0":{},"1.8.1":{},"1.6.11":{}}});
    };
    const selected = await resolveVersionConstraint("tofu","~> 1.6.0, != 1.6.10");
    const versions = await availableVersions("tofu");
    const tf = await resolveVersionConstraint("terraform","~> 1.6");
    const persisted = await Bun.file(file).json();
    console.log(JSON.stringify({calls,selected,versions,tf,unchanged: Bun.deepEquals(persisted.tofu,stale)}));
  `);
  expect(JSON.parse(result)).toEqual({
    calls: [
      ["api.github.com", "1"],
      ["api.github.com", "2"],
      ["releases.hashicorp.com", null],
    ],
    selected: "1.6.6",
    versions: ["1.6.5", "1.6.6", "1.6.10"],
    tf: "1.8.1",
    unchanged: true,
  });
});
