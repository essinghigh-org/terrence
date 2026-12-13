// Real authorization, SQL and full HTTP response serialization on a long-lived
// workspace. Run from backend with bun run bench/run-history.bench.ts [--json path].
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { report, suite } from "./harness";

const directory = await mkdtemp(join(tmpdir(), "terrence-run-history-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: `file:${join(directory, "history.db")}`,
  STORAGE_DIR: join(directory, "storage"),
  TERRENCE_DISABLE_WORKER: "1",
  TERRENCE_RUN_SANDBOX: "false",
  TERRENCE_QUERY_COUNT: "1",
  TERRENCE_BINARY_CACHE_DIR: join(directory, "binaries"),
  LOG_LEVEL: "warn",
  RATE_LIMIT_MAX: "10000",
});

await mkdir(join(directory, "binaries"));
const { app } = await import("../src/app");
await Bun.sleep(1); // let the one-shot binary cache sweep finish before synchronous seeding
const { closeDatabase, db, getQueryCount, resetQueryCount } = await import("../src/db");
const { configurationVersions, policyChecks, runs, taskStages } = await import("../src/db/schema");
const { seedBenchmark } = await import("./seed");

try {
  const ctx = await seedBenchmark();
  const workspaceId = ctx.workspaceIds[0]!;
  const count = 10000;
  const now = Date.now();
  const batch = 100;
  // Keep the shared fixture outside the first 200 pages.
  await db.update(runs).set({ createdAt: sql`${runs.createdAt} - ${count * 3600000}` });
  // 10k chronological runs, 50 workspaces in scope. VCS metadata, variables
  // and policy output make selecting everything before pagination expensive.
  const variables = Array.from({ length: 8 }, (_, i) => ({
    key: `subnet_${i}`,
    value: JSON.stringify({ cidr: `192.168.${i}.0/24`, public: false, zone: "home", tags: ["managed"] }),
  }));
  const result = {
    diagnostics: Array.from({ length: 160 }, (_, i) => `module.lab.host[${i}] is missing a 'managed' tag`),
  };
  for (let start = 0; start < count; start += batch) {
    const versions = Array.from({ length: batch }, (_, i) => ({
      id: `cv-history-${start + i}`,
      workspaceId,
      status: "uploaded",
      source: "github",
      ingressAttributes: { branch: "main", commitSha: (start + i).toString(16).padStart(40, "0") },
    }));
    await db.insert(configurationVersions).values(versions);
    const history = versions.map(({ id }, i) => {
      const index = start + i;
      const createdAt = now - (count - index) * 3600000;
      return {
        id: `run-history-${index}`,
        configurationVersionId: id,
        workspaceId,
        createdAt,
        createdBy: ctx.memberUserId,
        status: index % 5 === 0 ? "errored" : "applied",
        message: `Update lab inventory #${index}`,
        variables,
        statusTimestamps: {
          "pending-at": new Date(createdAt).toISOString(),
          "planning-at": new Date(createdAt + 1000).toISOString(),
          "planned-at": new Date(createdAt + 30000).toISOString(),
        },
      };
    });
    await db.insert(runs).values(history);
    if (start + batch === count) {
      await db.insert(policyChecks).values(
        history.map(({ id }) => ({
          id: `pchk-${id}`,
          runId: id,
          policyId: ctx.policyId,
          policySetId: ctx.policySetId,
          status: "soft_failed",
          result,
        })),
      );
      await db.insert(taskStages).values(
        history.map(({ id }) => ({
          id: `tstg-${id}`,
          runId: id,
          stage: "post_plan",
          status: "passed",
        })),
      );
    }
  }
  const [storage] = db.all<{ bytes: number }>(
    sql`SELECT page_size * page_count AS bytes FROM pragma_page_size, pragma_page_count`,
  );
  console.log(`SQLite allocation after seeding: ${storage?.bytes} bytes, excluding WAL`);
  const workspace = `workspaces/${workspaceId}/runs?page[size]=50`;
  const organization = `organizations/${ctx.orgName}/runs?page[size]=50`;
  const includes = "created_by,workspace,configuration_version.ingress_attributes,task_stages";
  for (const [name, path] of [
    ["workspace", workspace],
    ["workspace deep page", workspace + "&page[number]=150"],
    ["organization", organization],
    ["organization includes", organization + "&include=" + includes],
  ] as const) {
    const url = `http://localhost/api/v2/${path}`;
    const request = async () => {
      resetQueryCount();
      const response = await app.handle(new Request(url, { headers: { Authorization: `Bearer ${ctx.memberToken}` } }));
      if (response.status !== 200) throw new Error(`${name}: ${response.status} ${await response.text()}`);
      return response.arrayBuffer();
    };
    const bytes = await request();
    const page = JSON.parse(new TextDecoder().decode(bytes)) as { data: unknown[] };
    if (page.data.length !== 50) throw new Error(`${name}: expected 50 rows`);
    console.log(`${name}: ${getQueryCount()} SQL statements, ${bytes.byteLength} bytes`);
    const cpu = process.cpuUsage();
    await suite("run history", { [name]: request }, 20);
    const { user, system } = process.cpuUsage(cpu);
    console.log(`${name}: ${(user + system) / 1000} ms CPU including warmup`);
  }
  report();
} finally {
  await closeDatabase();
  await rm(directory, { recursive: true, force: true });
}
