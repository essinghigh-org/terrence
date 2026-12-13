import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { withCacheLock } from "./cache-lock";
import type { DeepReadonly } from "./types";

// Persistent version-discovery cache (kanban 6.10). Kept in its own tiny
// module so the file-format helpers can be unit-tested without network or
// touching the binary manager's import-time state.

export type VersionCacheEntry = Readonly<{
  versions: string[];
  fetchedAt: number;
}>;

export type VersionCacheTool = "tofu" | "terraform" | "tfe-provider";

export type VersionCacheFile = Partial<Record<VersionCacheTool, VersionCacheEntry>>;

/** True when the entry exists and its fetchedAt is within ttlMs of now. */
export function isVersionCacheFresh(
  entry: DeepReadonly<VersionCacheEntry> | undefined,
  ttlMs: number,
  now: number = Date.now(),
): boolean {
  return entry !== undefined && Number.isFinite(entry.fetchedAt) && now - entry.fetchedAt < ttlMs;
}

/**
 * Read the on-disk cache. Missing, unreadable, or structurally corrupted
 * files degrade to an empty cache (cold start) rather than throwing.
 */
export function loadVersionCacheFile(filePath: string): VersionCacheFile {
  let parsed: VersionCacheFile;
  try {
    const raw = readFileSync(filePath, "utf8");
    const value = JSON.parse(raw) as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
    parsed = value;
  } catch {
    return {};
  }
  for (const tool of ["tofu", "terraform", "tfe-provider"] as const) {
    const entry = parsed[tool];
    if (entry === undefined) continue;
    if (
      entry === null ||
      !Array.isArray(entry.versions) ||
      !entry.versions.every((v: unknown): boolean => typeof v === "string") ||
      typeof entry.fetchedAt !== "number" ||
      !Number.isFinite(entry.fetchedAt)
    ) {
      Reflect.deleteProperty(parsed, tool);
    }
  }
  return parsed;
}

/** The release catalog is shared by the controller, workers and admin dashboard. */
export async function saveVersionCacheFile(
  filePath: string,
  tool: VersionCacheTool,
  entry: DeepReadonly<VersionCacheEntry>,
): Promise<void> {
  try {
    await withCacheLock(`${filePath}.lock`, { waitMs: 500, staleMs: 30_000, retryMs: 5 }, async () => {
      const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
      const updated = { ...loadVersionCacheFile(filePath), [tool]: entry };
      try {
        await writeFile(tmpPath, JSON.stringify(updated), { mode: 0o600, flag: "wx" });
        await rename(tmpPath, filePath);
      } catch {
        await rm(tmpPath, { force: true });
      }
    });
  } catch {
    // Read-only or busy storage must not block discovery.
  }
}
