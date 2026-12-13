// bun run bench/state.bench.ts [--json /tmp/state.json]
// Real Elysia handlers and encrypted SQLite state, with no external services.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, report } from "./harness";
import { modernMcpInit } from "../tests/api/mcp_test_helpers";

const dir = await mkdtemp(join(tmpdir(), "terrence-state-bench-"));
process.env["DATABASE_URL"] = `file:${join(dir, "bench.db")}`;
process.env["STORAGE_DIR"] = join(dir, "storage");
process.env.NODE_ENV = "bench";
process.env["LOG_LEVEL"] = "warn";
process.env["TERRENCE_DISABLE_WORKER"] = "1";
process.env["RATE_LIMIT_MAX"] = "10000";
process.env["RATE_LIMIT_SENSITIVE_MAX"] = "10000";

const workspaceId = "ws-state";
const token = crypto.randomUUID();
const versions = 20;

async function seed() {
  const { db, checkpointWal } = await import("../src/db");
  const { users, organizations, organizationMemberships, apiTokens, workspaces, stateOutputIndex } = await import(
    "../src/db/schema"
  );
  const { hashAuthenticationToken } = await import("../src/lib/token-service");
  const { encryptStateFields } = await import("../src/lib/validation");
  const { insertStateVersionWithSerialRetry } = await import("../src/lib/state-serial");
  const userId = "usr-bench";
  const orgId = "org-bench";
  await db.insert(users).values({ id: userId, username: "bench", passwordHash: "unused" });
  await db.insert(organizations).values({ id: orgId, name: "bench" });
  await db.insert(organizationMemberships).values({ id: "om-bench", userId, orgId, role: "owner" });
  await db.insert(apiTokens).values({ id: "tok-bench", token: hashAuthenticationToken(token), userId });
  await db.insert(workspaces).values({ id: workspaceId, orgId, name: "network" });
  const provider = 'provider["registry.terraform.io/hashicorp/aws"]';
  const subnets = Array.from({ length: 128 }, (_, index) => ({
    index_key: index,
    attributes: { id: `subnet-${index}`, cidr_block: `10.0.${index}.0/24` },
  }));
  const interfaces = Array.from({ length: subnets.length * 8 }, (_, group) => {
    const subnet = Math.floor(group / 8);
    return {
      module: `module.subnet[${subnet}].module.cluster[${group % 8}]`,
      mode: "managed",
      type: "aws_network_interface",
      name: "node",
      provider,
      instances: Array.from({ length: 4 }, (_, index) => ({
        index_key: index,
        schema_version: 0,
        attributes: {
          id: `eni-${group}-${index}`,
          subnet_id: `subnet-${subnet}`,
          private_ips: [`10.0.${subnet}.${(group % 8) * 4 + index + 10}`],
          source_dest_check: true,
          security_groups: ["sg-123456789"],
          tags: { Name: `node-${index}`, Environment: "lab" },
        },
        sensitive_attributes: [],
        dependencies: [`aws_subnet.main[${subnet}]`],
      })),
    };
  });
  const resources = [
    { mode: "managed", type: "aws_subnet", name: "main", provider, instances: subnets },
    ...interfaces,
  ];
  const outputs = { subnet_count: { type: "number", value: subnets.length } };
  let latestBytes = 0;
  const startCpu = process.cpuUsage();
  const start = performance.now();
  for (let serial = 1; serial <= versions; serial += 1) {
    const raw = JSON.stringify({
      version: 4,
      terraform_version: "1.9.0",
      serial,
      lineage: "network",
      resources,
      outputs,
    });
    await insertStateVersionWithSerialRetry({
      id: `sv-${serial}`,
      workspaceId,
      status: "finalized",
      ...(await encryptStateFields(raw, raw, JSON.stringify(outputs))),
    });
    if (serial === versions) latestBytes = Buffer.byteLength(raw);
  }
  const elapsed = performance.now() - start;
  const { user, system } = process.cpuUsage(startCpu);
  checkpointWal();
  console.log(`${versions} encrypted versions, latest ${latestBytes} bytes`);
  console.log(
    `Encrypted writes + indexing ${(elapsed / versions).toFixed(3)} ms/version, CPU ${((user + system) / 1000 / versions).toFixed(3)} ms/version, SQLite ${Bun.file(join(dir, "bench.db")).size} bytes`,
  );
  const index = await db.select({ outputId: stateOutputIndex.outputId }).from(stateOutputIndex);
  if (index.length !== versions) throw new Error("Expected one indexed output per state version");
  return index[0]!.outputId;
}

async function measure() {
  const { app } = await import("../src/app");
  const outputId = await seed();
  const ws = `workspaces/${workspaceId}`;
  const scenarios = [
    ["history", `${ws}/state-versions?page[size]=${versions}`, 200],
    ["current", `${ws}/current-state-version`, 200],
    ["download", `state-versions/sv-${versions}/download`, 200],
    ["download gzip", `state-versions/sv-${versions}/download`, 200, "gzip"],
    ["resources", `${ws}/resources?page[size]=20`, 200],
    ["graph", `${ws}/dependency-graph`, 200],
    ["outputs", `${ws}/current-state-version-outputs`, 200],
    ["output hit", `state-version-outputs/${outputId}`, 200],
    ["output miss", `state-version-outputs/wsout-${"0".repeat(64)}`, 404],
    ["MCP state", "/mcp", 200],
  ] as const;
  for (const [label, path, expected, encoding = "identity"] of scenarios) {
    let bytes = 0;
    const cpu: number[] = [];
    const headers = { Authorization: `Bearer ${token}`, "Accept-Encoding": encoding };
    const url = path === "/mcp" ? "http://localhost/mcp" : `http://localhost/api/v2/${path}`;
    const init =
      path === "/mcp"
        ? modernMcpInit({
            method: "POST",
            headers,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "get_workspace_state", arguments: { workspace_id: workspaceId } },
            }),
          })
        : { headers };
    const request = async () => {
      const start = process.cpuUsage();
      const response = await app.handle(new Request(url, init));
      if (response.status !== expected) throw new Error(`${label} returned ${response.status}`);
      const body = await response.arrayBuffer();
      bytes = body.byteLength;
      const { user, system } = process.cpuUsage(start);
      cpu.push((user + system) / 1000);
      // JSON-RPC failures can still return HTTP 200. Validate once during warmup.
      if (path === "/mcp" && cpu.length === 1) {
        const reply = JSON.parse(new TextDecoder().decode(body)) as {
          result?: { isError: boolean; structuredContent: { serial: number } };
        };
        if (reply.result?.isError !== false || reply.result.structuredContent.serial !== versions)
          throw new Error("MCP did not return the latest state");
      }
    };
    const iterations = 9;
    await suite("state", { [label]: request }, iterations);
    const sampled = cpu.slice(-iterations).sort((a, b) => a - b);
    console.log(`${label}: ${bytes} bytes, median CPU ${sampled[Math.floor(iterations / 2)]!.toFixed(3)} ms`);
  }
  report();
  console.log(`Process peak RSS including seed ${process.resourceUsage().maxRSS} KiB`);
}

try {
  await mkdir(join(dir, "storage", "binaries"), { recursive: true });
  await measure();
} finally {
  const { closeDatabase } = await import("../src/db");
  await closeDatabase();
  await rm(dir, { recursive: true, force: true });
}
process.exit(0);
