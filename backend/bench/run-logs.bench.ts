// bun --no-env-file bench/run-logs.bench.ts [--agent-chunks] [--json path] from backend.
// Compare the reader with the authenticated API on the same disposable log.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { report, suite } from "./harness";

const directory = await mkdtemp(join(tmpdir(), "terrence-run-logs-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: `file:${join(directory, "logs.db")}`,
  STORAGE_DIR: join(directory, "storage"),
  TERRENCE_DISABLE_WORKER: "1",
  TERRENCE_BINARY_CACHE_DIR: join(directory, "binaries"),
  LOG_LEVEL: "warn",
  RATE_LIMIT_MAX: "10000",
});
await mkdir(join(directory, "binaries"));
const { app } = await import("../src/app");
const { closeDatabase, db } = await import("../src/db");
const { logs, runs } = await import("../src/db/schema");
const { archiveRunLogs, readRunLogSlice, readRunLogsPage } = await import("../src/lib/run-logs");
const { seedBenchmark } = await import("./seed");

try {
  const { ownerToken, workspaceIds } = await seedBenchmark();
  const runId = "run-log-bench";
  const agentChunks = process.argv.includes("--agent-chunks");
  const count = agentChunks ? 1_000 : 10_000;
  const size = agentChunks ? 65_536 : 2_048;
  const line = "module.lab.node: Refreshing state...\n";
  const body = line.repeat(Math.ceil(size / line.length));
  let totalBytes = (size + 1) * count - 1;
  const row = (i: number) => ({
    id: `log-${crypto.randomUUID()}`,
    runId,
    phase: "plan",
    createdAt: 1_700_000_000_000 + i,
    outputText: `${i} ${body}`.slice(0, size),
  });
  await db.insert(runs).values({ id: runId, workspaceId: workspaceIds[0]!, status: "planning", createdAt: Date.now() });
  for (let start = 0; start < count; start += 250) {
    await db.insert(logs).values(Array.from({ length: 250 }, (_, i) => row(start + i)));
  }
  const get = async (path: string, expectedBytes?: number) => {
    const request = new Request(`http://localhost/api/v2/runs/${runId}/${path}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    const response = await app.handle(request);
    const bytes = (await response.arrayBuffer()).byteLength;
    if (response.status !== 200 || (expectedBytes !== undefined && bytes !== expectedBytes)) {
      throw new Error(`${path} returned HTTP ${response.status} with ${bytes} bytes`);
    }
  };
  for (const storage of ["live", "archived"]) {
    // Move across byte windows and pages so a cached response cannot satisfy the workload.
    let offset = totalBytes;
    let page = count / 20;
    const first = performance.now();
    const initial = await readRunLogSlice(runId, "plan", totalBytes - 4096, 4096);
    if (initial.totalBytes !== totalBytes || initial.bytes.length !== 4096) throw new Error("Unexpected log length");
    console.log(`${storage} first 4 KiB tail: ${(performance.now() - first).toFixed(3)} ms`);
    await suite(
      storage,
      {
        "EOF poll": () => readRunLogSlice(runId, "plan", totalBytes, 4096),
        "4 KiB tail": () => readRunLogSlice(runId, "plan", (offset -= 4096), 4096),
        "20 rows": () => readRunLogsPage(runId, { number: page--, size: 20 }),
        "GET EOF": () => get(`plan/log?offset=${totalBytes}&limit=4096`, 0),
        "GET 4 KiB tail": () => get(`plan/log?offset=${(offset -= 4096)}&limit=4096`, 4096),
        "GET 20 rows": () => get(`logs?page[number]=${page--}&page[size]=20`),
      },
      20,
    );
    if (storage === "live") {
      let next = count;
      await suite(
        storage,
        {
          "insert and poll": async () => {
            const previousEnd = next * (size + 1) - 1;
            await db.insert(logs).values(row(next++));
            const slice = await readRunLogSlice(runId, "plan", previousEnd, size + 1);
            if (slice.bytes.length !== size + 1) throw new Error("Missing appended log");
          },
        },
        20,
      );
      // Retention keeps up to 10,000 equal-sized rows, including new writes.
      totalBytes = Math.min(next, 10_000) * (size + 1) - 1;
      await archiveRunLogs(runId);
      await db.delete(logs).where(eq(logs.runId, runId));
    }
  }
  report();
} finally {
  await closeDatabase();
  await rm(directory, { recursive: true, force: true });
}
