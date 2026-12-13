import { expect, test } from "bun:test";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("offline runs only fall back to a local release that satisfies the requested version", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "terrence-offline-"));
  const binary = join(dir.path, "terraform");
  writeFileSync(join(dir.path, "which"), '#!/bin/sh\necho "$PATH/$1"\n', { mode: 0o700 });
  const script = String.raw`
    import { writeFileSync } from "node:fs";
    import { ensureBinary } from "./src/binaryManager";
    globalThis.fetch = async () => new Response(null, {status:404});
    const binary = process.env.PATH + "/terraform";
    const results = [];
    for (const [request, command] of [
      ["1.9.8", "exit 0"],
      ["1.9.8", "echo Terraform v1.9.8"],
      ["v1.9.8-rc.1", "echo Terraform v1.9.8-rc.2"],
      ["latest", "echo Terraform v1.9.8"],
      ["~> 1.9", "echo Terraform v1.10.0"],
      ["~> 1.9.0", "echo Terraform v1.10.0"],
      [">=1.9, != 1.9.8", "echo Terraform v1.9.8"],
      [">=1.9", "echo Terraform v1.10.0-rc.2"],
      ["latest", "exec /bin/sleep 15"],
    ]) {
      writeFileSync(binary, "#!/bin/sh\n" + command + "\n", {mode:0o700});
      try { results.push(await ensureBinary("terraform",request)); }
      catch (err) { results.push(err.message); }
    }
    console.log(JSON.stringify(results));
  `;
  // The only two commands on PATH are fixture scripts, even on a machine
  // with a real engine installed. A hanging probe must finish before the
  // subprocess deadline. Every other probe gets the same configured timeout.
  const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
    cwd: join(import.meta.dir, "../.."),
    env: { PATH: dir.path, STORAGE_DIR: dir.path, NODE_ENV: "test", TERRENCE_BINARY_PROBE_TIMEOUT_MS: "250" },
    timeout: 5000,
  });
  expect(exitCode, stderr.toString().slice(-800)).toBe(0);
  const match = { binaryPath: binary, tool: "terraform", version: "1.9.8" };
  const unavailable = "Failed to fetch available versions for terraform";
  expect(JSON.parse(stdout.toString().trim().split("\n").at(-1) ?? "")).toEqual([
    null,
    match,
    null,
    match,
    { ...match, version: "1.10.0" },
    unavailable,
    unavailable,
    unavailable,
    expect.stringContaining("no cached or installed version"),
  ]);
}, 10000);
