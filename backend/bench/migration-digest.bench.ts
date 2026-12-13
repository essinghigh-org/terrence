// Measure in a fresh process so seeding the fixture does not inflate maxRSS.
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestTableSource, digestTableTarget } from "../src/lib/migration/copy";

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

async function postgres(): Promise<void> {
  const url = process.env["PG_TEST_ADMIN_URL"];
  if (url === undefined || url === "") throw new Error("Set PG_TEST_ADMIN_URL to a disposable PostgreSQL service");
  const client = new Bun.SQL({ url, max: 1 });
  try {
    await client`CREATE TEMP TABLE migrationbench (id bigint PRIMARY KEY, line text NOT NULL)`;
    await client`INSERT INTO migrationbench
      SELECT i, concat('module.homelab.terraform_data.node[', i, ']: Refreshing state... [id=', md5(i::text), ']')
      FROM generate_series(1, 1000000) i`;
    await client`ANALYZE migrationbench`;
    await client.unsafe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const start = performance.now();
    const cpu = process.cpuUsage();
    const result = await digestTableTarget(client, {
      name: "migrationbench",
      pkColumns: ["id"],
      columns: [
        { name: "id", mode: "integer" },
        { name: "line", mode: "text" },
      ],
    });
    const ms = performance.now() - start;
    const used = process.cpuUsage(cpu);
    if (
      result.rows !== 1_000_000 ||
      result.digest !== "1caea17cb3b32f7135ca6e7ce013a4f45ca62b8ce4dd0b8c1836df45a1e47bf0"
    ) {
      throw new Error("Target digest differs from the million-row fixture");
    }
    const [statistics] = await client<{ idx_tup_fetch: string }[]>`SELECT idx_tup_fetch FROM pg_stat_xact_user_tables
      WHERE relid = 'pg_temp.migrationbench'::regclass`;
    await client.unsafe("COMMIT");
    console.log(
      JSON.stringify({
        ms,
        cpuUs: used.user + used.system,
        indexFetches: Number(statistics?.idx_tup_fetch),
        ...result,
      }),
    );
  } finally {
    await client.close();
  }
}

if (process.argv[2] === "--postgres") await postgres();
else if (process.argv[2] === "--measure" && process.argv[3] !== undefined) measure(process.argv[3]);
else trial();
