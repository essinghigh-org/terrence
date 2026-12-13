import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "../../src/db";
import { databaseUrl, storageDir } from "../../src/db/driver";
import { stateVersions } from "../../src/db/schema";
import {
  cleanupSeed,
  expectErrorResponse,
  expectNoContent,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

let seed: ReturnType<typeof seedOrg>;
let collection: string;
beforeEach(async () => {
  seed = seedOrg("workspace-core");
  await persistSeed(seed);
  collection = `/api/v2/organizations/${seed.orgName}/workspaces`;
});
afterEach(() => cleanupSeed(seed));

const api = (method: string, path: string, data?: unknown, headers = {}) =>
  request(path, {
    method,
    headers: { ...jsonHeaders(seed.token), ...headers },
    ...(data === undefined ? {} : { body: JSON.stringify({ data }) }),
  });
const workspace = (attributes: Record<string, unknown>, relationships = {}) => ({
  type: "workspaces",
  attributes,
  relationships,
});
const create = async (name: string, attributes = {}, relationships = {}) =>
  expectSuccessResponse(
    await api("POST", collection, workspace({ name, ...attributes }, relationships)),
    201,
    "workspaces",
  );
const read = async (path: string) => {
  const response = await api("GET", path);
  expect(response.status, path).toBe(200);
  return (await response.json()).data;
};

test("renames a workspace without losing its origin or overwriting another workspace", async () => {
  const origin = {
    "source-name": "terraform-cli",
    "source-url": "https://developer.hashicorp.com/terraform/cli",
    "working-directory": "infra",
  };
  const original = await create("primary", { ...origin, description: "Primary workspace" });
  expect(original.attributes).toMatchObject({ ...origin, description: "Primary workspace" });
  await expectErrorResponse(await api("POST", collection, workspace({ name: "primary" })), 409);
  await expectErrorResponse(
    await api("POST", collection, workspace({ name: "escape", "working-directory": "../outside" })),
    422,
  );
  const taken = await create("taken");
  const rename = await api("PATCH", `${collection}/primary`, workspace({ name: "renamed", description: "Updated" }));
  expect((await expectSuccessResponse(rename, 200, "workspaces")).id).toBe(original.id);
  await expectErrorResponse(await api("GET", `${collection}/primary`), 404);
  await expectErrorResponse(await api("PATCH", `${collection}/renamed`, workspace({ name: "taken" })), 409);
  expect(await read(`${collection}/renamed`)).toMatchObject({
    id: original.id,
    attributes: { ...origin, name: "renamed", description: "Updated" },
  });
  expect((await read(`${collection}/taken`)).id).toBe(taken.id);
  await expectNoContent(await api("DELETE", `${collection}/taken`));
  await expectErrorResponse(await api("GET", `/api/v2/workspaces/${taken.id}`), 404);
});

test("recognizes a native Terraform client and reports its manual lock until force-unlock", async () => {
  const response = await api("POST", collection, workspace({ name: "native" }), { "Terraform-Version": "1.10.0" });
  const created = await expectSuccessResponse(response, 201, "workspaces");
  expect(created.attributes["iac-binary"]).toBe("terraform");
  const path = `/api/v2/workspaces/${created.id}`;
  const lock = await expectSuccessResponse(await api("POST", `${path}/actions/lock`), 200, "workspaces");
  expect(lock.attributes).toMatchObject({ locked: true, "locked-reason": "Locked manually" });
  await expectSuccessResponse(await api("POST", `${path}/actions/force-unlock`), 200, "workspaces");
  expect((await read(path)).attributes).toMatchObject({ locked: false, "locked-reason": null });
});

test("matches tag keys and values and keeps named tags separate from bindings", async () => {
  const binding = (key: string, value: string) => ({ type: "tag-bindings", attributes: { key, value } });
  const bindings = (...data: ReturnType<typeof binding>[]) => ({ "tag-bindings": { data } });
  const primary = await create("primary", {}, bindings(binding("app", "web"), binding("environment", "production")));
  const other = await create("other", {}, bindings(binding("environment", "production")));
  const path = `/api/v2/workspaces/${primary.id}`;
  const filter = async (query: string) => (await read(`${collection}?${query}`)).map(({ id }: { id: string }) => id);
  expect(primary.attributes["tag-names"]).toEqual(["app", "environment"]);
  expect(await filter("search[tags]=app,environment")).toEqual([primary.id]);
  expect(await filter("search[exclude-tags]=app")).toEqual([other.id]);
  const web = "filter[tagged][0][key]=app&filter[tagged][0][value]=web";
  const production = "filter[tagged][1][key]=environment&filter[tagged][1][value]=production";
  expect(await filter(`${web}&${production}`)).toEqual([primary.id]);
  expect(await filter("filter[tagged][0][key]=app&filter[tagged][0][value]=api")).toEqual([]);

  const staging = binding("environment", "staging");
  const patch = await api("PATCH", `${path}/tag-bindings`, [staging]);
  expect(patch.status).toBe(200);
  expect((await patch.json()).data).toMatchObject([binding("app", "web"), staging]);
  expect(await filter(`${web}&${production}`)).toEqual([]);
  for (const type of ["tag-bindings", "effective-tag-bindings"]) {
    expect(await read(`${path}/${type}`)).toMatchObject([
      { type, attributes: { key: "app", value: "web" } },
      { type, attributes: { key: "environment", value: "staging" } },
    ]);
  }

  const tags = `${path}/relationships/tags`;
  const add = await api("POST", tags, [{ type: "tags", attributes: { key: "deployment" } }]);
  expect(add.status).toBe(201);
  const added = (await add.json()).data;
  expect(added).toEqual([{ id: "deployment", type: "tags" }]);
  await expectSuccessResponse(await api("PATCH", path, workspace({}, bindings())), 200, "workspaces");
  expect(await read(`${path}/tag-bindings`)).toEqual([]);
  expect(await read(tags)).toMatchObject(added);
  await expectNoContent(await api("DELETE", tags, added));
  expect(await read(tags)).toEqual([]);
});

test.each(["id", "name"])("safe-delete by %s waits for a finalized empty state", async (lookup) => {
  const { id } = await create("network");
  const path = lookup === "id" ? `/api/v2/workspaces/${id}` : `${collection}/network`;
  const remove = () => api("POST", `${path}/actions/safe-delete`);
  const state = (serial: number, status: string, resources: unknown[]) => ({
    id: crypto.randomUUID(),
    workspaceId: id,
    serial,
    status,
    statePayload: JSON.stringify({ version: 4, lineage: seed.suffix, serial, resources }),
  });
  await db
    .insert(stateVersions)
    .values([
      state(1, "finalized", [
        { mode: "managed", type: "aws_vpc", name: "main", instances: [{ attributes: { id: "vpc-1" } }] },
      ]),
      state(2, "pending", []),
    ]);
  await expectErrorResponse(await remove(), 409);
  expect((await read(path)).id).toBe(id);
  await db.insert(stateVersions).values(state(3, "finalized", []));
  await expectNoContent(await remove());
  await expectErrorResponse(await api("GET", path), 404);
});

test("the worker initializes and plans the uploaded subdirectory with its existing state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "terrence-workspace-core-"));
  try {
    const version = "1.8.2";
    const { id } = await create("network", {
      "working-directory": "infra",
      "iac-binary": "tofu",
      "terraform-version": version,
    });
    const path = `/api/v2/workspaces/${id}`;
    const configuration = await api("POST", `${path}/configuration-versions`, {
      type: "configuration-versions",
      attributes: { "auto-queue-runs": false, speculative: true },
    });
    const config = await expectSuccessResponse(configuration, 201, "configuration-versions");
    const source = 'output "workspace" { value = "network" }';
    const archive = new Bun.Archive({ "infra/main.tf": source }, { compress: "gzip" });
    const upload = await request(String(config.attributes["upload-url"]), {
      method: "PUT",
      headers: { Authorization: `Bearer ${seed.token}`, "Content-Type": "application/octet-stream" },
      body: await archive.bytes(),
    });
    expect(upload.status).toBe(200);
    const state = { version: 4, lineage: seed.suffix, serial: 7, resources: [], outputs: {} };
    await db.insert(stateVersions).values({
      id: crypto.randomUUID(),
      workspaceId: id,
      serial: state.serial,
      status: "finalized",
      statePayload: JSON.stringify(state),
    });
    const submission = await api("POST", `${path}/runs`, {
      type: "runs",
      attributes: { "plan-only": true },
      relationships: { "configuration-version": { data: { id: config.id, type: "configuration-versions" } } },
    });
    const run = await expectSuccessResponse(submission, 201, "runs");

    // A child process keeps binary selection, storage paths and the public URL
    // isolated. Only the external CLI is replaced. The worker prepares the run.
    const record = join(directory, "record");
    const binaries = join(directory, "binaries");
    const binaryDir = join(binaries, "tofu", version);
    await mkdir(record);
    await mkdir(binaryDir, { recursive: true });
    await writeFile(
      join(binaryDir, "tofu"),
      `#!/bin/sh
set -eu
record=${JSON.stringify(record)}
case "$1" in
  init) pwd > "$record/init"; cat main.tf > "$record/source" ;;
  plan) pwd > "$record/plan"; cat terraform.tfstate > "$record/state"; : > tfplan ;;
  show) echo '{"format_version":"1.2","resource_changes":[]}' ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o755 },
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
      const { app } = await import("./src/app.ts");
      const { executeRun } = await import("./src/worker.ts");
      await executeRun(process.env.RUN_ID);
      const plan = await app.handle(new Request("http://localhost/api/v2/plans/plan-" + process.env.RUN_ID, {
        headers: { Authorization: "Bearer " + process.env.TEST_TOKEN },
      }));
      if (!plan.ok) throw new Error(await plan.text());
      console.log((await plan.json()).data.attributes["log-read-url"]);
      process.exit(0);
    `,
      ],
      {
        cwd: join(import.meta.dir, "../.."),
        env: {
          ...Bun.env,
          DATABASE_URL: databaseUrl,
          STORAGE_DIR: storageDir,
          TMPDIR: directory,
          RUN_ID: run.id,
          TEST_TOKEN: seed.token,
          NODE_ENV: "production",
          PUBLIC_URL: "https://tfe.example.test",
          SIMULATED_RUNS: "false",
          TERRENCE_DISABLE_WORKER: "0",
          TERRENCE_BINARY_CACHE_DIR: binaries,
          TERRENCE_RUN_CGROUP_ROOT: "",
          TERRENCE_RUN_CGROUPS_DISABLED: "1",
          TERRENCE_SANDBOX_EXTRA_RW_PATHS: record,
          TERRENCE_SANDBOX_EXTRA_RW_ALLOWED: "true",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, stderr || stdout).toBe(0);
    const result = await read(`/api/v2/runs/${run.id}`);
    expect(result.attributes.status, stderr || stdout).toBe("planned_and_finished");
    const log = new URL(stdout.trim().split("\n").at(-1)!);
    expect(log.origin).toBe("https://tfe.example.test");
    expect(log.pathname).toStartWith(`/api/v2/runs/${run.id}/plan/log/`);
    expect((await request(log.pathname)).status).toBe(200);
    const recorded = (file: string) => readFile(join(record, file), "utf8");
    const cwd = (await recorded("init")).trim();
    expect(cwd).toEndWith("/infra");
    expect((await recorded("plan")).trim()).toBe(cwd);
    expect(await recorded("source")).toBe(source);
    expect(JSON.parse(await recorded("state"))).toEqual(state);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
