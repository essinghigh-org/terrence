import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = await mkdtemp(join(tmpdir(), "terrence-api-bench-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: `file:${join(root, "bench.db")}`,
  STORAGE_DIR: root,
  TERRENCE_BINARY_CACHE_DIR: join(root, "binaries"),
  TERRENCE_DISABLE_WORKER: "1",
  LOG_LEVEL: "error",
  RATE_LIMIT_MAX: "1000",
});
await mkdir(join(root, "binaries"));
const { closeDatabase } = await import("../src/db");
try {
  const { app } = await import("../src/app");
  await app.modules;
  async function read(tag?: string): Promise<{ bytes: number; etag: string | null; status: number }> {
    const headers = new Headers({ "Accept-Encoding": "gzip" });
    if (tag !== undefined) headers.set("If-None-Match", tag);
    const res = await app.handle(new Request("http://127.0.0.1/openapi.json", { headers }));
    const bytes = (await res.arrayBuffer()).byteLength;
    const expected = tag !== undefined && tag === res.headers.get("etag") ? 304 : 200;
    if (res.status !== expected || (bytes === 0) !== (expected === 304)) {
      throw new Error(`Unexpected response: ${res.status} with ${bytes} bytes`);
    }
    return { bytes, etag: res.headers.get("etag"), status: res.status };
  }
  const start = performance.now();
  const first = await read();
  const firstMs = performance.now() - start;
  const repeat = await read(first.etag ?? '"absent"');
  for (let i = 0; i < 10; i++) await read();
  const samples: number[] = [];
  const cpu = process.cpuUsage();
  for (let i = 0; i < 100; i++) {
    const t = performance.now();
    await read();
    samples.push(performance.now() - t);
  }
  const { user, system } = process.cpuUsage(cpu);
  const medianMs = samples.sort((a, b) => a - b)[49];
  console.log(JSON.stringify({ firstMs, first, repeat, medianMs, cpuMsPer100: (user + system) / 1000 }));
} finally {
  await closeDatabase();
  await rm(root, { recursive: true, force: true });
}
process.exit(0);
