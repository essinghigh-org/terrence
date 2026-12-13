import { join } from "node:path";
import { log } from "./log";
import { downloadVerifiedTool, resolveManagedTool } from "./managed-tool";

const DEFAULT_OPA_VERSION = "1.20.2";

type OpaPlatform = { os: string; arch: string } | { unsupported: string };

/** OPA publishes one static binary per platform: opa_<os>_<arch>. Anything
 * outside linux/darwin on amd64/arm64 has no upstream asset. */
function currentPlatform(): OpaPlatform {
  const os = process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : null;
  const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "amd64" : null;
  if (os === null || arch === null) return { unsupported: `${process.platform}/${process.arch}` };
  return { os, arch };
}

/** The worker checks OPA_BINARY_PATH and PATH before requesting a managed binary. */
export async function resolveManagedOpaBinary(): Promise<{ binaryPath: string; version: string } | null> {
  const platform = currentPlatform();
  if ("unsupported" in platform) {
    log.warn(`[terrence] No upstream OPA binary for platform ${platform.unsupported}; cannot install OPA`);
    return null;
  }
  const asset = `opa_${platform.os}_${platform.arch}`;
  return resolveManagedTool({
    tool: "opa",
    version: process.env["OPA_VERSION"] ?? DEFAULT_OPA_VERSION,
    executable: "opa",
    install: async (version, dir) =>
      downloadVerifiedTool(
        `https://github.com/open-policy-agent/opa/releases/download/v${version}/${asset}`,
        join(dir, "opa"),
        180_000,
        asset,
      ),
  });
}
