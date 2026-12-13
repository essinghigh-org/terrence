// Run from backend with TERRENCE_QUERY_COUNT=1 bun --no-env-file test ./bench/registry.bench.ts.
import "../tests/setup";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { db, getQueryCount, resetQueryCount } from "../src/db";
import {
  registryModules,
  registryModuleVersions,
  registryProviders,
  registryProviderVersions,
  registryProviderPlatforms,
} from "../src/db/schema";
import { jsonHeaders, persistSeed, request, seedOrg } from "../tests/api/compat_contract_helpers";

const owner = seedOrg("registry");
const headers = jsonHeaders(owner.token);

async function measure(name: string, url: string, resource: "modules" | "versions", expected: number) {
  for (let i = 0; i < 16; i++) {
    resetQueryCount();
    const start = performance.now();
    const previous = process.cpuUsage();
    const response = await request(url, { headers });
    const data = (await response.json()) as Record<string, unknown[]>;
    const elapsed = performance.now() - start;
    const cpu = process.cpuUsage(previous);
    expect(response.status).toBe(200);
    expect(data[resource]).toHaveLength(expected);
    if (i > 0)
      console.log(
        JSON.stringify({ name, ms: elapsed, cpuMs: (cpu.user + cpu.system) / 1000, statements: getQueryCount() }),
      );
  }
}

test("browse 50 modules and providers and resolve a provider with 100 releases", async () => {
  await persistSeed(owner);
  const orgId = owner.orgId;
  const namespace = owner.orgName;
  const archivePath = join(process.env["STORAGE_DIR"]!, "archive.tgz");
  await Bun.write(archivePath, "present");
  const keys = Array.from({ length: 50 }, (_, i) => `lab-${i}`);
  await db.insert(registryModules).values(keys.map((id) => ({ id, orgId, namespace, name: id, provider: "aws" })));
  await db
    .insert(registryModuleVersions)
    .values(keys.map((moduleId) => ({ id: moduleId, moduleId, version: "1.0.0", status: "ok", archivePath })));
  await db.insert(registryProviders).values(keys.map((id) => ({ id, orgId, namespace, type: id })));
  const releases = [
    ...keys.map((providerId) => ({ id: providerId, providerId, version: "1.0.0" })),
    ...Array.from({ length: 99 }, (_, i) => ({ id: `r-${i}`, providerId: "lab-0", version: `1.0.${i + 1}` })),
  ];
  await db.insert(registryProviderVersions).values(releases);
  await db.insert(registryProviderPlatforms).values(
    releases.map(({ id }) => ({
      id,
      versionId: id,
      os: "linux",
      arch: "amd64",
      filename: id + ".zip",
      downloadUrl: "https://example.test/" + id,
      shasum: "b".repeat(64),
    })),
  );
  await measure("modules", "/api/registry/v1/modules?q=" + namespace, "modules", 50);
  await measure("providers", "/api/registry/v1/providers/-/versions?q=" + namespace, "versions", 50);
  await measure("platforms", "/api/registry/v1/providers/" + namespace + "/lab-0/versions", "versions", 100);
}, 30_000);
