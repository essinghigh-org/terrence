import { sharePending } from "./cache-lock";
import { integerSetting } from "./runtime-config";
import { join, resolve } from "node:path";
import { isVersionCacheFresh, loadVersionCacheFile, saveVersionCacheFile } from "./version-cache";

// Latest-version lookup for the hashicorp/tfe provider. Feeds the
// provider-surface freshness chip and the refresh-provider-surface script.
// The lookup is best-effort: any failure degrades to null (the dashboard
// simply omits the chip) and the persistent cache absorbs GitHub's
// unauthenticated rate limit (one request per TTL window).

const STORAGE_DIR = resolve(process.env["STORAGE_DIR"] ?? join(import.meta.dir, "../../storage"));
const CACHE_FILE = join(STORAGE_DIR, "version-cache.json");

/** Raw GitHub lookup of the latest stable hashicorp/tfe release tag.
 * Never throws: non-OK responses, timeouts, and malformed payloads return
 * null so callers can fall back to their pinned version. */
export async function fetchLatestTfeProviderVersion(): Promise<string | null> {
  try {
    const res = await fetch("https://api.github.com/repos/hashicorp/terraform-provider-tfe/releases/latest", {
      headers: { "User-Agent": "terrence-provider-surface", Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    // eslint-disable-next-line @typescript-eslint/naming-convention -- GitHub API contract names this field tag_name
    const data = (await res.json()) as { tag_name?: unknown };
    const { tag_name: tagName } = data;
    if (typeof tagName !== "string") return null;
    const version = tagName.replace(/^v/, "");
    return /^\d+\.\d+\.\d+$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

const FAILURE_BACKOFF_MS = 5 * 60 * 1000;
let failure: { file: string; until: number } | undefined;

const refreshVersion = sharePending(async (file: string): Promise<string | null> => {
  const cached = loadVersionCacheFile(file)["tfe-provider"];
  const current = cached?.versions[0];
  if (
    current !== undefined &&
    /^\d+\.\d+\.\d+$/.test(current) &&
    isVersionCacheFresh(cached, integerSetting("TERRENCE_VERSION_CACHE_TTL_MS"))
  )
    return current;
  if (failure?.file === file && Date.now() < failure.until) return null;

  const latest = await fetchLatestTfeProviderVersion();
  if (latest !== null) {
    await saveVersionCacheFile(file, "tfe-provider", { versions: [latest], fetchedAt: Date.now() });
    if (failure?.file === file) failure = undefined;
  } else {
    failure = { file, until: Date.now() + FAILURE_BACKOFF_MS };
  }
  return latest;
});

/** Share simultaneous dashboard lookups, including reads of a warm cache. */
export async function getLatestTfeProviderVersion(): Promise<string | null> {
  return refreshVersion(process.env["TERRENCE_VERSION_CACHE_FILE"] ?? CACHE_FILE);
}
