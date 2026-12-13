// One cold install per process so that maxRSS belongs to this trial.
// The mock supplies inert bytes. Never execute the downloaded fixture.
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = await mkdtemp(join(tmpdir(), "terrence-tool-"));
const originalFetch = globalThis.fetch;
try {
  process.env["TERRENCE_BINARY_CACHE_DIR"] = directory;
  process.env["OPA_VERSION"] = "v1.1.9";
  const { resolveManagedOpaBinary } = await import("../src/lib/opa-bin");
  const chunk = new Uint8Array(65_536).fill(87);
  const chunks = 1_024;
  const sha256 = new Bun.CryptoHasher("sha256");
  for (let index = 0; index < chunks; index++) sha256.update(chunk);
  const digest = sha256.digest("hex");
  globalThis.fetch = (async (url: string): Promise<Response> => {
    if (String(url).endsWith(".sha256")) return new Response(digest);
    let sent = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller): void {
          if (sent++ < chunks) controller.enqueue(chunk.slice());
          else controller.close();
        },
      }),
    );
  }) as typeof fetch;
  const before = process.cpuUsage();
  const start = performance.now();
  const result = await resolveManagedOpaBinary();
  const elapsedMs = performance.now() - start;
  const cpu = process.cpuUsage(before);
  if (result === null || (await stat(result.binaryPath)).size !== chunk.byteLength * chunks) {
    throw new Error("Incomplete managed tool fixture");
  }
  console.log(JSON.stringify({ elapsedMs, cpuUs: cpu.user + cpu.system, maxRssKiB: process.resourceUsage().maxRSS }));
} finally {
  globalThis.fetch = originalFetch;
  await rm(directory, { recursive: true, force: true });
}
