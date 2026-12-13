import { mkdir, rmdir, stat } from "node:fs/promises";

/** Share only outstanding work. A rejected lookup must not poison later retries. */
export function sharePending<K extends string, T>(lookup: (key: K) => Promise<T>): (key: K) => Promise<T> {
  const pending = new Map<string, Promise<T>>();
  return async (key: K): Promise<T> => {
    const existing = pending.get(key);
    if (existing !== undefined) return existing;
    const next = lookup(key).finally((): void => {
      pending.delete(key);
    });
    pending.set(key, next);
    return next;
  };
}

/** Serialize writers on shared storage. Readers see the previous file until rename. */
export async function withCacheLock<T>(
  path: string,
  timing: Readonly<{ waitMs: number; staleMs: number; retryMs: number }>,
  operation: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + timing.waitMs;
  for (;;) {
    try {
      await mkdir(path, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for cache lock ${path}`);
    try {
      if (Date.now() - (await stat(path)).mtimeMs > timing.staleMs) {
        await rmdir(path);
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    await Bun.sleep(timing.retryMs);
  }
  try {
    return await operation();
  } finally {
    await rmdir(path);
  }
}
