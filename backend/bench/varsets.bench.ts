// From backend, run bun run bench/varsets.bench.ts [--json path].
// Replay loading the variable sets section through authenticated HTTP handlers.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inArray } from "drizzle-orm";
import { report, suite } from "./harness";

const root = await mkdtemp(join(tmpdir(), "terrence-varsets-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: `file:${join(root, "bench.db")}`,
  STORAGE_DIR: join(root, "storage"),
  TERRENCE_BINARY_CACHE_DIR: join(root, "binaries"),
  TERRENCE_DISABLE_WORKER: "1",
  TERRENCE_QUERY_COUNT: "1",
  LOG_LEVEL: "warn",
  RATE_LIMIT_MAX: "10000", // The original UI made 101 requests on every refresh.
});

type Link = { id: string; attributes?: { value: string } };
type SetRow = { id: string; relationships: { vars: { data: Link[] } } };
const setCount = 100;
const perSet = 16;
await mkdir(join(root, "binaries"));
const { db, closeDatabase, getQueryCount, resetQueryCount } = await import("../src/db");
try {
  const { app } = await import("../src/app");
  const { variableSets, variableSetVariables, variableSetWorkspaces } = await import("../src/db/schema");
  const { seedBenchmark } = await import("./seed");
  const { orgId, ownerToken, workspaceIds, variableSetIds } = await seedBenchmark();
  const [workspaceId] = workspaceIds;
  if (workspaceId === undefined) throw new Error("Expected a seeded workspace");
  await db.delete(variableSets).where(inArray(variableSets.id, variableSetIds));
  const rows = Array.from({ length: setCount }, (_, i) => ({ id: `varset-${i}`, name: `set-${i}`, orgId }));
  await db.insert(variableSets).values(rows);
  await db
    .insert(variableSetWorkspaces)
    .values(rows.map(({ id }) => ({ id: `link-${id}`, variableSetId: id, workspaceId })));
  const value = "v".repeat(32);
  for (const { id } of rows) {
    await db.insert(variableSetVariables).values(
      Array.from({ length: perSet }, (_, i) => ({
        id: `var-${id}-${i}`,
        key: `v-${i}`,
        variableSetId: id,
        value,
      })),
    );
  }

  let bytes = 0;
  let requests = 0;
  async function get<T>(path: string): Promise<T[]> {
    requests++;
    const response = await app.handle(
      new Request(`http://localhost/api/v2/${path}`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      }),
    );
    if (!response.ok) throw new Error(`GET ${path} failed with ${response.status}`);
    const body = await response.text();
    bytes += Buffer.byteLength(body);
    return (JSON.parse(body) as { data: T[] }).data;
  }

  async function refresh(): Promise<void> {
    requests = bytes = 0;
    resetQueryCount();
    const sets = await get<SetRow>(`workspaces/${workspaceId}/varsets?page[size]=100&include=vars`);
    if (sets.length !== setCount) throw new Error("Missing variable sets");
    await Promise.all(
      sets.map(async (set) => {
        let variables = set.relationships.vars.data;
        if (!variables.every((v) => v.attributes !== undefined)) {
          variables = await get<Link>(`varsets/${set.id}/relationships/vars?page[size]=100`);
        }
        if (variables.length !== perSet || !variables.every((v) => v.attributes?.value === value)) {
          throw new Error("Incomplete variable values");
        }
      }),
    );
  }
  const start = process.cpuUsage();
  await suite("workspace variable sets", { "100 sets, 1600 variables": refresh }, 20);
  const cpu = process.cpuUsage(start);
  console.log({ requests, bytes, queries: getQueryCount(), cpuMsIncludingWarmup: (cpu.user + cpu.system) / 1000 });
  report();
} finally {
  await closeDatabase();
  await rm(root, { recursive: true, force: true });
}
process.exit(0);
