// bun run bench/variables.bench.ts [--json /tmp/variables.json]
// Exercise the production API and worker resolvers against a fresh SQLite DB.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { report, suite } from "./harness";

const root = await mkdtemp(join(tmpdir(), "terrence-variables-"));
process.env.DATABASE_URL = `file:${join(root, "bench.db")}`;
process.env.STORAGE_DIR = join(root, "storage");
process.env.NODE_ENV = "test";
process.env.TERRENCE_DISABLE_WORKER = "1";
process.env.TERRENCE_QUERY_COUNT = "1";

const { db, closeDatabase, resetQueryCount, getQueryCount } = await import("../src/db");
const { organizations, projects, workspaces, variableSets, variableSetVariables } = await import("../src/db/schema");
const { effectiveWorkspaceVariables, executionVariables } = await import("../src/lib/effective-variables");
const { buildRunInputs, runVariablesForWrite } = await import("../src/lib/run-variables");
const { variableValueForWrite } = await import("../src/lib/variable-crypto");

async function measure(orgId: string, total: number, active: number): Promise<void> {
  const id = `ws-${orgId}`;
  const projectId = `proj-${orgId}`;
  await db.insert(organizations).values({ id: orgId, name: orgId });
  await db.insert(projects).values({ id: projectId, name: projectId, orgId });
  await db.insert(workspaces).values({ id, name: id, orgId, projectId });
  // The active sets override the same ten inputs, including four secrets.
  for (let i = 0; i < total; i++) {
    const variableSetId = `${orgId}-${i}`;
    await db.insert(variableSets).values({
      id: variableSetId,
      name: `set-${i}`,
      orgId,
      parentProjectId: i < active ? projectId : null,
    });
    const rows = [];
    for (let j = 0; j < 10; j++) {
      const sensitive = j < 4;
      rows.push({
        id: `var-${variableSetId}-${j}`,
        variableSetId,
        key: `input_${j}`,
        sensitive,
        ...(await variableValueForWrite(sensitive, `value-${i}-${j}`)),
      });
    }
    await db.insert(variableSetVariables).values(rows);
  }
  const display = async (): Promise<void> => {
    const rows = await effectiveWorkspaceVariables(id, orgId, projectId);
    if (rows.length !== 10 || rows.some((row) => row.source !== "varset" || row.setName !== "set-0"))
      throw new Error("Incorrect display winners");
  };
  const execute = async (): Promise<void> => {
    const rows = await executionVariables(id, orgId, projectId);
    if (rows.length !== 10 || rows.some((row) => !row.value.startsWith("value-0-")))
      throw new Error("Incorrect execution winners");
  };
  resetQueryCount();
  await execute();
  console.log(`${orgId}: ${active}/${total} applicable sets, ${getQueryCount()} SQL statements per execution`);
  await suite(orgId, { display, execute });
}

async function measureInputs(): Promise<void> {
  const workspace = Array.from({ length: 1600 }, (_, i) => ({
    key: `WS_REGION_${i}`,
    value: `workspace-${i}`,
    category: i % 3 === 0 ? "env" : "terraform",
    priority: i % 5 === 0,
  }));
  for (const count of [0, 1, 128]) {
    const run = await runVariablesForWrite(
      Array.from({ length: count }, (_, i) => ({
        key: `INPUT_${i}`,
        value: `synthetic-${i}`,
        category: i % 3 === 0 ? "env" : "terraform",
        sensitive: true,
      })),
    );
    const plan = (): void => {
      const { envVars, runTfVarsLines } = buildRunInputs("plan", workspace, run, {
        TF_CLI_CONFIG_FILE: "/tmp/synthetic",
      });
      if (envVars["TF_CLI_CONFIG_FILE"] !== "/tmp/synthetic" || runTfVarsLines.length !== Math.floor((2 * count) / 3))
        throw new Error("Unexpected plan inputs");
    };
    await suite(`plan-${count}-encrypted`, { plan }, count > 1 ? 128 : 1200);
  }
}

try {
  await measureInputs();
  await measure("small", 4, 2);
  await measure("many-overrides", 50, 50);
  await measure("sparse", 2000, 2);
  report();
} finally {
  await closeDatabase();
  await rm(root, { recursive: true, force: true });
}
