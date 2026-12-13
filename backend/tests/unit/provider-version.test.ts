import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { fetchLatestTfeProviderVersion, getLatestTfeProviderVersion } from "../../src/lib/provider-version";
import { integerSetting } from "../../src/lib/runtime-config";
import { loadVersionCacheFile } from "../../src/lib/version-cache";

async function expectConcurrentLookups(expected: string | null) {
  const requests = Array.from({ length: 8 }, () => getLatestTfeProviderVersion());
  for (const result of await Promise.all(requests)) expect(result).toBe(expected);
}

it("rejects prerelease tags when looking up the latest stable provider", async () => {
  using upstream = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ tag_name: "v0.80.0-rc.1" }));
  expect(await fetchLatestTfeProviderVersion()).toBeNull();
  expect(upstream.mock.calls[0]?.[0]).toBe(
    "https://api.github.com/repos/hashicorp/terraform-provider-tfe/releases/latest",
  );
});

describe("provider version cache", () => {
  let dir: string;
  let cacheFile: string;
  let previousFile: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "terrence-prov-ver-"));
    cacheFile = join(dir, "version-cache.json");
    previousFile = process.env["TERRENCE_VERSION_CACHE_FILE"];
    process.env["TERRENCE_VERSION_CACHE_FILE"] = cacheFile;
  });

  afterEach(() => {
    if (previousFile === undefined) delete process.env["TERRENCE_VERSION_CACHE_FILE"];
    else process.env["TERRENCE_VERSION_CACHE_FILE"] = previousFile;
    rmSync(dir, { recursive: true, force: true });
  });

  it("shares a cold lookup across dashboard requests and refreshes only at expiry", async () => {
    const fetchedAt = Date.now();
    const expiresAt = fetchedAt + integerSetting("TERRENCE_VERSION_CACHE_TTL_MS");
    using clock = spyOn(Date, "now").mockReturnValue(fetchedAt);
    using upstream = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ tag_name: "v0.80.0" }))
      .mockResolvedValue(Response.json({ tag_name: "v0.81.0" }));

    await expectConcurrentLookups("0.80.0");
    expect(loadVersionCacheFile(cacheFile)["tfe-provider"]).toEqual({ versions: ["0.80.0"], fetchedAt });
    clock.mockReturnValue(expiresAt - 1);
    expect(await getLatestTfeProviderVersion()).toBe("0.80.0");
    expect(upstream).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(expiresAt);
    await expectConcurrentLookups("0.81.0");
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("shares a rate-limited response, backs off and retries after five minutes", async () => {
    const start = Date.now();
    using clock = spyOn(Date, "now").mockReturnValue(start);
    using upstream = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("rate limited", { status: 403 }))
      .mockResolvedValue(Response.json({ tag_name: "v0.81.0" }));

    await expectConcurrentLookups(null);
    clock.mockReturnValue(start + 60_000);
    await expectConcurrentLookups(null);
    expect(upstream).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(start + 5 * 60_000);
    await expectConcurrentLookups("0.81.0");
    expect(upstream).toHaveBeenCalledTimes(2);
  });
});
