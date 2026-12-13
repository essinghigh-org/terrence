// Benchmark runner: seeds a fresh temp database, then measures latency and SQL
// query counts for every scenario through the real Elysia app (app.handle).
//
// Usage:
//   bun run bench/run.ts                    # table output
//   bun run bench/run.ts --json /tmp/before.json --iterations 30
//   bun run bench/run.ts --query-breakdown run.detail
//
// The environment is set BEFORE the app/db modules load (they read env at
// import time). The worker poll loop is disabled so no background queries
// leak into measurements.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

process.env.NODE_ENV = "bench";
process.env.TERRENCE_DISABLE_WORKER = "1";
process.env.TERRENCE_QUERY_COUNT = "1";
process.env.RATE_LIMIT_MAX = "1000000";
process.env.RATE_LIMIT_SENSITIVE_MAX = "1000000";
process.env.RATE_LIMIT_SSO_GET_MAX = "1000000";
const benchDir = mkdtempSync(join(tmpdir(), "terrence-bench-"));
process.env.DATABASE_URL = `file:${join(benchDir, "bench.db")}`;
process.env.STORAGE_DIR = join(benchDir, "storage");
process.env.TERRENCE_BINARY_CACHE_DIR = join(benchDir, "binaries");
mkdirSync(process.env.TERRENCE_BINARY_CACHE_DIR);
process.on("exit", () => {
  rmSync(benchDir, { recursive: true, force: true });
});

function parseArgs(): {
  iterations: number;
  warmup: number;
  jsonOut: string | null;
  filter: string | null;
  queryBreakdown: string | null;
  memory: boolean;
} {
  const args = process.argv.slice(2);
  const get = (flag: string): string | null => {
    const index = args.indexOf(flag);
    return index >= 0 && index + 1 < args.length ? args[index + 1] : null;
  };
  const getCount = (flag: string, fallback: string, minimum: number): number => {
    const value = Number(get(flag) ?? fallback);
    if (!Number.isSafeInteger(value) || value < minimum) {
      throw new Error(`${flag} must be an integer greater than or equal to ${minimum}`);
    }
    return value;
  };
  return {
    iterations: getCount("--iterations", "30", 1),
    warmup: getCount("--warmup", "5", 0),
    jsonOut: get("--json"),
    filter: get("--scenario"),
    queryBreakdown: get("--query-breakdown"),
    memory: args.includes("--memory"),
  };
}

type ScenarioResult = {
  name: string;
  path: string;
  status: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  reqPerSec: number;
  queriesPerReq: number;
  cpuMsPerReq: number;
  bytesPerReq: number;
};

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

/**
 * Normalize a SQL statement into a stable shape (strip literal values) so
 * repeated statements can be grouped regardless of the bound values. Table and
 * column names are preserved so the breakdown stays readable; only string
 * literals and bare numbers are masked (drizzle parameterizes its values, so
 * this only matters for inline constants like LIMIT offsets).
 */
function normalizeSql(sql: string): string {
  return sql.replace(/'(?:''|[^'])*'/g, "'?'").replace(/\b[0-9]+\b/g, "?");
}

import type { app as benchAppInstance } from "../src/app";
import type {
  getQueryCount as dbGetQueryCount,
  getQueryLog as dbGetQueryLog,
  resetQueryCount as dbResetQueryCount,
  setQueryLogging as dbSetQueryLogging,
} from "../src/db";
import type { seedBenchmark as seedBench } from "./seed";
import type { buildScenarios as buildBenchScenarios, tokenFor as benchTokenFor } from "./scenarios";

// Type-only views of the lazily imported modules (dynamic imports inside
// main keep the env setup above ahead of the app/db module evaluation).
type BenchDbModule = {
  resetQueryCount: typeof dbResetQueryCount;
  getQueryCount: typeof dbGetQueryCount;
  setQueryLogging: typeof dbSetQueryLogging;
  getQueryLog: typeof dbGetQueryLog;
};
type BenchSeedContext = Awaited<ReturnType<typeof seedBench>>;
type BenchScenarioList = ReturnType<typeof buildBenchScenarios>;
type BenchScenario = BenchScenarioList[number];
type BenchTokenFor = typeof benchTokenFor;
type BenchAppInstance = typeof benchAppInstance;

type BenchDeps = Readonly<{
  app: BenchAppInstance;
  dbMod: BenchDbModule;
  ctx: BenchSeedContext;
  tokenFor: BenchTokenFor;
}>;

/** Single measured request through the real app, with SQL counting. */
async function runOneRequest(
  deps: BenchDeps,
  scenario: BenchScenario,
  iteration: number,
): Promise<{ status: number; ms: number; queries: number; bytes: number }> {
  const token = deps.tokenFor(deps.ctx, scenario.token);
  const path = scenario.path(deps.ctx, iteration);
  const method = scenario.method ?? "GET";
  const body = scenario.body?.(deps.ctx, iteration);
  deps.dbMod.resetQueryCount();
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  let init: string | undefined;
  if (body !== undefined) {
    headers["Content-Type"] = "application/vnd.api+json";
    init = JSON.stringify(body);
  }
  const request = new Request(`http://localhost${path}`, { method, headers, body: init });
  const started = performance.now();
  const response = await deps.app.handle(request);
  const bytes = (await response.arrayBuffer()).byteLength; // force full body serialization
  const ms = performance.now() - started;
  const expected = scenario.expectedStatus ?? 200;
  if (response.status !== expected) {
    throw new Error(`${scenario.name}: expected HTTP ${expected}, received ${response.status}`);
  }
  return { status: response.status, ms, queries: deps.dbMod.getQueryCount(), bytes };
}

/** Query-log breakdown mode: report the most-repeated normalized statements. */
async function runQueryBreakdownMode(
  deps: BenchDeps,
  scenarios: readonly BenchScenario[],
  targetName: string,
  iterations: number,
): Promise<void> {
  const target = scenarios.find((s): boolean => s.name === targetName);
  if (target === undefined) {
    throw new Error(`No scenario matches --query-breakdown ${targetName}`);
  }
  deps.dbMod.setQueryLogging(true);
  const perStatement = new Map<string, number>();
  for (let i = 0; i < Math.max(iterations, 10); i += 1) {
    await runOneRequest(deps, target, i);
    for (const sql of deps.dbMod.getQueryLog()) {
      const key = normalizeSql(sql);
      perStatement.set(key, (perStatement.get(key) ?? 0) + 1);
    }
  }
  deps.dbMod.setQueryLogging(false);
  const total = [...perStatement.values()].reduce((sum, value): number => sum + value, 0);
  console.log(`\nQuery breakdown for "${target.name}" (${total} statements over ${Math.max(iterations, 10)} runs)\n`);
  console.log(`${"count".padStart(6)} sql`);
  console.log("-".repeat(120));
  const sorted = [...perStatement.entries()].sort((a, b): number => b[1] - a[1]);
  for (const [sql, count] of sorted) {
    console.log(`${String(count).padStart(6)} ${sql}`);
  }
  console.log(`\n${String(total).padStart(6)} total`);
}

/** Warmup + measured iterations for every scenario. */
async function runScenarioMeasurements(
  deps: BenchDeps,
  scenarios: readonly BenchScenario[],
  iterations: number,
  warmup: number,
  memory: boolean,
): Promise<{ results: ScenarioResult[]; peakRss: number }> {
  const results: ScenarioResult[] = [];
  let peakRss = memory ? process.memoryUsage().rss : 0;
  for (const scenario of scenarios) {
    const path = scenario.path(deps.ctx, 0);
    for (let i = 0; i < warmup; i += 1) {
      await runOneRequest(deps, scenario, i);
    }
    const latencies: number[] = [];
    let queries = 0;
    let bytes = 0;
    const cpuStart = process.cpuUsage();
    let status = 0;
    for (let i = 0; i < iterations; i += 1) {
      const outcome = await runOneRequest(deps, scenario, warmup + i);
      status = outcome.status;
      latencies.push(outcome.ms);
      queries += outcome.queries;
      bytes += outcome.bytes;
      if (memory) {
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
      }
    }
    const cpu = process.cpuUsage(cpuStart);
    latencies.sort((a, b): number => a - b);
    const avgMs = latencies.reduce((sum, value): number => sum + value, 0) / latencies.length;
    results.push({
      name: scenario.name,
      path,
      status,
      avgMs,
      p50Ms: percentile(latencies, 50),
      p95Ms: percentile(latencies, 95),
      maxMs: latencies[latencies.length - 1] ?? 0,
      reqPerSec: 1000 / avgMs,
      queriesPerReq: queries / iterations,
      cpuMsPerReq: (cpu.user + cpu.system) / 1000 / iterations,
      bytesPerReq: bytes / iterations,
    });
  }
  return { results, peakRss };
}

/** Machine-readable report (before/after comparison consumes this). */
async function writeJsonReport(
  results: readonly ScenarioResult[],
  jsonOut: string,
  iterations: number,
  memory: boolean,
  peakRss: number,
): Promise<void> {
  const { writeFile } = await import("node:fs/promises");
  const git = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"]);
  const commit = git.success ? git.stdout.toString().trim() : "archive";
  await writeFile(
    jsonOut,
    JSON.stringify(
      {
        commit,
        timestamp: new Date().toISOString(),
        iterations,
        runsPerWorkspace: (await import("./seed")).RUNS_PER_WORKSPACE,
        ...(memory ? { peakRssMb: Math.round(peakRss / 1024 / 1024) } : {}),
        results,
      },
      null,
      2,
    ),
  );
  console.log(`Wrote ${jsonOut}`);
}

/** Human-readable latency table. */
function printResultsTable(
  results: readonly ScenarioResult[],
  scenarios: readonly BenchScenario[],
  memory: boolean,
  peakRss: number,
): void {
  const pad = (value: string, width: number): string => value.padEnd(width);
  console.log(
    `\n${"scenario".padEnd(36)} ${"m".padEnd(4)} ${"status".padEnd(6)} ${"avg ms".padStart(9)} ${"p50".padStart(9)} ${"p95".padStart(9)} ${"max".padStart(9)} ${"rps".padStart(8)} ${"sql/req".padStart(8)} ${"CPU ms".padStart(9)} ${"bytes".padStart(9)}`,
  );
  console.log("-".repeat(110));
  for (const result of results) {
    console.log(
      `${pad(result.name, 36)} ${pad(scenarios.find((s): boolean => s.name === result.name)?.method ?? "GET", 4)} ${pad(String(result.status), 6)} ${pad(result.avgMs.toFixed(2), 9)} ` +
        `${pad(result.p50Ms.toFixed(2), 9)} ${pad(result.p95Ms.toFixed(2), 9)} ${pad(result.maxMs.toFixed(2), 9)} ` +
        `${pad(result.reqPerSec.toFixed(1), 8)} ${pad(result.queriesPerReq.toFixed(1), 8)} ${pad(result.cpuMsPerReq.toFixed(2), 9)} ${pad(result.bytesPerReq.toFixed(0), 9)}`,
    );
  }
  console.log("-".repeat(110));
  if (memory) console.log(`peak RSS: ${Math.round(peakRss / 1024 / 1024)} MiB`);
}

async function main(): Promise<void> {
  const { iterations, warmup, jsonOut, filter, queryBreakdown, memory } = parseArgs();
  const [{ app }, dbMod, { seedBenchmark }, { buildScenarios, tokenFor }] = await Promise.all([
    import("../src/app"),
    import("../src/db"),
    import("./seed"),
    import("./scenarios"),
  ]);
  const scenarios = buildScenarios().filter((s): boolean => filter === null || s.name === filter);
  if (scenarios.length === 0) {
    throw new Error(
      filter === null ? "No benchmark scenarios are defined" : `No benchmark scenario matches "${filter}"`,
    );
  }
  const ctx = await seedBenchmark();
  const deps: BenchDeps = { app, dbMod, ctx, tokenFor };

  // Query-log breakdown mode: run the scenario a handful of times with SQL
  // capture enabled and report the most-repeated statements.
  if (queryBreakdown !== null) {
    await runQueryBreakdownMode(deps, scenarios, queryBreakdown, iterations);
    return;
  }

  const { results, peakRss } = await runScenarioMeasurements(deps, scenarios, iterations, warmup, memory);

  if (jsonOut !== null) {
    await writeJsonReport(results, jsonOut, iterations, memory, peakRss);
  }

  printResultsTable(results, scenarios, memory, peakRss);
}

void main().catch((error: unknown): void => {
  console.error("Benchmark failed:", error);
  process.exit(1);
});
