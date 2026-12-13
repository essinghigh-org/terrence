import { sharePending } from "./cache-lock";

export type Engine = "terraform" | "tofu";
type Archive = Readonly<{ url: string; filename: string; checksums: string }>;

/** Local workers and remote agents use the same release names and manifest format. */
export function engineArchive(tool: Engine, version: string, os: string, arch: string): Archive {
  const base =
    tool === "tofu"
      ? `https://github.com/opentofu/opentofu/releases/download/v${version}`
      : `https://releases.hashicorp.com/terraform/${version}`;
  const filename = `${tool}_${version}_${os}_${arch}.zip`;
  return { filename, url: `${base}/${filename}`, checksums: `${base}/${tool}_${version}_SHA256SUMS` };
}

const releaseManifest = sharePending(async (url: string): Promise<string> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Release checksums unavailable (HTTP ${response.status})`);
  return response.text();
});

export async function releaseChecksum(release: Archive): Promise<string | undefined> {
  for (const line of (await releaseManifest(release.checksums)).split("\n")) {
    const [digest, filename] = line.trim().split(/\s+/);
    if (filename?.replace(/^\*?(?:\.\/)?/, "") !== release.filename) continue;
    // Keep a malformed digest distinct from a missing manifest: a present
    // checksum must match even when offline installation is explicitly enabled.
    return digest?.toLowerCase();
  }
  return undefined;
}
