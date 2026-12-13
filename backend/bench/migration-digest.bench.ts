// Measure in a fresh process so seeding the fixture does not inflate maxRSS.
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestTableSource } from "../src/lib/migration/copy";

function measure(path: string): void {
  const source = new Database(path, { readonly: true });
  const start = performance.now();
  const cpu = process.cpuUsage();
  const result = digestTableSource(source, {
    name: "probe",
    pkColumns: ["id"],
    columns: [
      { name: "id", mode: "integer" },
      { name: "value", mode: "text" },
    ],
  });
  const ms = performance.now() - start;
  const used = process.cpuUsage(cpu);
  source.close();
  if (result.rows !== 4096 || result.digest !== "bec545bf60e8efd3b2e15ea82befb33b9057f0c61e37acf4eddd9cbead251d8c") {
    throw new Error("Digest differs from the original fixture");
  }
  console.log(
    JSON.stringify({ ms, cpuUs: used.user + used.system, maxRssKiB: process.resourceUsage().maxRSS, ...result }),
  );
}

function trial(): void {
  const directory = mkdtempSync(join(tmpdir(), "terrence-digest-"));
  try {
    const path = join(directory, "fixture.db");
    const seed = new Database(path);
    seed.run("CREATE TABLE probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
    const insert = seed.prepare("INSERT INTO probe(id, value) VALUES (?, ?)");
    seed.transaction(() => {
      const text = "x".repeat(32 * 1024 - 5);
      for (let id = 1; id <= 4096; id++) insert.run(id, String(id) + text);
    })();
    seed.close();
    const child = Bun.spawnSync([process.execPath, "--no-env-file", import.meta.path, "--measure", path]);
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    console.log(child.stdout.toString().trim());
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--measure" && process.argv[3] !== undefined) measure(process.argv[3]);
else trial();
