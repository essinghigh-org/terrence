import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { sha256File } from "./file-hash";
import { downloadVerifiedTool, resolveManagedTool } from "./managed-tool";

const DEFAULT_INFRACOST_VERSION = "0.10.45";
const executable = `infracost-${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "amd64"}`;

async function install(version: string, targetDir: string): Promise<string> {
  const archivePath = join(targetDir, "download.tar.gz");
  await downloadVerifiedTool(
    `https://github.com/infracost/infracost/releases/download/v${version}/${executable}.tar.gz`,
    archivePath,
    120_000,
  );

  const listProc = Bun.spawn(["tar", "-tzf", archivePath], { stdout: "pipe", stderr: "ignore" });
  const listing = (await new Response(listProc.stdout).text())
    .trim()
    .split("\n")
    .map((s: string): string => s.trim())
    .filter(Boolean);
  if ((await listProc.exited) !== 0) throw new Error("Could not list Infracost archive members");

  if (listing.length !== 1 || listing[0]?.replace(/^\.\//, "") !== executable) {
    throw new Error("Expected only the top-level Infracost executable in the archive");
  }
  const extractProc = Bun.spawn(["tar", "-xzf", archivePath, "-C", targetDir], { stdout: "ignore", stderr: "ignore" });
  const exitCode = await extractProc.exited;
  if (exitCode !== 0) throw new Error(`Infracost archive extraction failed (exit ${exitCode})`);

  await rm(archivePath);
  const path = join(targetDir, executable);
  if (!(await lstat(path)).isFile()) throw new Error("Expected a regular Infracost binary");
  return sha256File(path);
}

/** An operator-provided executable always takes precedence over the managed release. */
export async function resolveInfracostBinary(): Promise<{ binaryPath: string; version: string } | null> {
  const override = (process.env["INFRACOST_BINARY"] ?? "").trim();
  if (override !== "") return { binaryPath: override, version: "override" };
  return resolveManagedTool({
    tool: "infracost",
    version: process.env["INFRACOST_VERSION"] ?? DEFAULT_INFRACOST_VERSION,
    executable,
    install,
  });
}
