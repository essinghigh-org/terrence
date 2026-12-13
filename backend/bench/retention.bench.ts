// From backend, run bun --no-env-file test ./bench/retention.bench.ts.
// Reuse the test databases, including a fresh child DB on PostgreSQL.
import "../tests/setup";
import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db, getQueryCount, rawQueryAll, resetQueryCount } from "../src/db";
import { dataRetentionPolicies, logs, organizations, workspaces } from "../src/db/schema";
import { applyDataRetentionGarbageCollection } from "../src/lib/lifecycle";

const now = 1_800_000_000_000;
const old = now - 30 * 86_400_000;
const suffix = crypto.randomUUID();
const orgId = "org-" + suffix;
const workspaceId = "ws-" + suffix;

async function measure(name: string, id = workspaceId, time = now) {
  resetQueryCount();
  const previous = process.cpuUsage();
  const start = performance.now();
  const result = await applyDataRetentionGarbageCollection(id, { now: time, gracePeriodMs: 1000 });
  const elapsed = performance.now() - start;
  const cpu = process.cpuUsage(previous);
  console.log(
    JSON.stringify({
      name,
      ms: elapsed,
      cpuMs: (cpu.user + cpu.system) / 1000,
      statements: getQueryCount(),
      maxRSS: process.resourceUsage().maxRSS,
    }),
  );
  return result;
}

function series(total: number) {
  return sql`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < ${total})`;
}

async function history(id: string, total: number): Promise<void> {
  await db.insert(workspaces).values({ id, orgId, name: id });
  await rawQueryAll(sql`${series(total)}
 INSERT INTO state_versions (id,workspace_id,serial,status,created_at)
 SELECT ${"sv-" + id + "-"} || i, ${id}, i, 'finalized', ${old} FROM seq`);
}

test("retention on a long project history and a cleanup exceeding one PostgreSQL bind list", async () => {
  process.env["TERRENCE_QUERY_COUNT"] = "1";
  await db.insert(organizations).values({ id: orgId, name: orgId });
  const rows = 10_000;
  await history(workspaceId, rows);
  const runPrefix = "run-" + suffix + "-";
  await rawQueryAll(sql`${series(rows)} INSERT INTO runs (id,workspace_id,status,created_at)
   SELECT ${runPrefix} || i, ${workspaceId},'discarded', ${old} FROM seq`);
  await rawQueryAll(sql`${series(rows)} INSERT INTO configuration_versions (id,workspace_id,status,created_at)
   SELECT ${"cv-" + suffix + "-"} || i, ${workspaceId},'uploaded', ${old} FROM seq`);
  await db.insert(logs).values(
    Array.from({ length: 5 }, (_, i) => ({
      id: `log-${suffix}-${i}`,
      runId: `${runPrefix}${i + 1}`,
      phase: "plan",
      outputText: "configuration superseded",
      createdAt: old,
    })),
  );
  for (let i = 0; i < 8; i++) await measure("no-policy");
  await db.insert(dataRetentionPolicies).values({ id: "d-" + suffix, workspaceId, stateVersionsCount: rows });
  for (let i = 0; i < 5; i++) await measure("count");
  await db
    .update(dataRetentionPolicies)
    .set({ deleteOlderThanNDays: 20 })
    .where(eq(dataRetentionPolicies.workspaceId, workspaceId));
  expect(await measure("apply")).toMatchObject({
    softDeleted: rows - 1,
    configurationVersions: { softDeleted: rows - 1 },
    runs: { softDeleted: rows },
    logsArchived: 5,
    logsDeleted: 5,
  });
  expect(await measure("repeat")).toMatchObject({ softDeleted: 0, runs: { softDeleted: 0 } });
  const bigId = workspaceId + "b";
  await history(bigId, 65_540);
  await db.insert(dataRetentionPolicies).values({ id: "bd-" + suffix, workspaceId: bigId, stateVersionsCount: 2 });
  expect(await measure("large", bigId)).toMatchObject({ count: 65_540, softDeleted: 65_538 });
  expect(await measure("purge", bigId, now + 1000)).toMatchObject({ count: 2, permanentlyDeleted: 65_538 });
}, 60_000);
