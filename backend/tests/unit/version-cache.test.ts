import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { loadVersionCacheFile, saveVersionCacheFile } from "../../src/lib/version-cache";

describe("version cache persistence", () => {
  it("preserves both tools when discoveries finish concurrently", async () => {
    using dir = mkdtempDisposableSync(join(tmpdir(), "terrence-vc-"));
    const file = join(dir.path, "version-cache.json");
    const tofu = { versions: ["1.9.0", "1.8.4"], fetchedAt: 100 };
    const terraform = { versions: ["1.8.5"], fetchedAt: 200 };

    expect(loadVersionCacheFile(file)).toEqual({});
    await Promise.all([saveVersionCacheFile(file, "tofu", tofu), saveVersionCacheFile(file, "terraform", terraform)]);
    expect(loadVersionCacheFile(file)).toEqual({ tofu, terraform });
  });

  it("keeps valid tools when other entries are null or contain invalid versions", () => {
    using dir = mkdtempDisposableSync(join(tmpdir(), "terrence-vc-"));
    const file = join(dir.path, "version-cache.json");
    const terraform = { versions: ["1.8.5"], fetchedAt: 200 };
    writeFileSync(
      file,
      JSON.stringify({ tofu: null, terraform, "tfe-provider": { versions: ["0.80.0", 42], fetchedAt: 100 } }),
    );
    expect(loadVersionCacheFile(file)).toEqual({ terraform });
  });

  it("recovers from a truncated cache on the next discovery", async () => {
    using dir = mkdtempDisposableSync(join(tmpdir(), "terrence-vc-"));
    const file = join(dir.path, "version-cache.json");
    writeFileSync(file, '{"tofu":');
    expect(loadVersionCacheFile(file)).toEqual({});

    const tofu = { versions: ["1.9.0"], fetchedAt: 100 };
    await saveVersionCacheFile(file, "tofu", tofu);
    expect(loadVersionCacheFile(file)).toEqual({ tofu });
  });
});
