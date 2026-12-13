import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { configurationVersions, runs, stateVersions, workspaces } from "../../src/db/schema";
import { cleanupSeed, jsonHeaders, persistSeed, request, seedOrg } from "./compat_contract_helpers";

describe("workspace configuration and state", () => {
  const seed = seedOrg("workspace-state");
  const workspaceId = `ws-${seed.suffix}`;
  const get = (path: string) =>
    request(`/api/v2/workspaces/${workspaceId}/${path}`, { headers: jsonHeaders(seed.token) });

  beforeAll(async () => {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, orgId: seed.orgId, name: "network" });
  });

  afterAll(async () => {
    await cleanupSeed(seed);
  });

  it("returns the README from the latest run configuration", async () => {
    const directory = await mkdtemp(join(tmpdir(), "terrence-readme-"));
    const now = Date.now();
    const addRun = async (content: string, createdAt: number) => {
      const configurationVersionId = crypto.randomUUID();
      const id = crypto.randomUUID();
      const archivePath = join(directory, `${configurationVersionId}.tar.gz`);
      await writeFile(join(directory, "README.md"), content);
      const archive = Bun.spawn(["tar", "-czf", archivePath, "-C", directory, "README.md"]);
      expect(await archive.exited).toBe(0);
      await db
        .insert(configurationVersions)
        .values({ id: configurationVersionId, workspaceId, status: "uploaded", archivePath });
      await db.insert(runs).values({ id, workspaceId, configurationVersionId, status: "applied", createdAt });
      return id;
    };
    try {
      await addRun("# Retired deployment", now - 1000);
      const content = "# Workspace\n\nManaged infrastructure.";
      const latest = await addRun(content, now);
      const response = await get("readme");
      expect(response.status).toBe(200);
      expect((await response.json()).data.attributes).toMatchObject({ content, "run-id": latest });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reads resources and their dependency graph from the latest finalized state", async () => {
    const stateVersionId = crypto.randomUUID();
    const older = JSON.stringify({
      version: 4,
      serial: 1,
      resources: [{ mode: "managed", type: "null_resource", name: "older", instances: [{ dependencies: [] }] }],
    });
    const state = JSON.stringify({
      version: 4,
      serial: 2,
      resources: [
        { mode: "managed", type: "aws_vpc", name: "main", instances: [{ dependencies: [] }] },
        {
          mode: "managed",
          type: "aws_subnet",
          name: "web",
          provider: 'provider["registry.terraform.io/hashicorp/aws"]',
          instances: [
            {
              dependencies: ["aws_vpc.main[0].id", "aws_vpc.main[1]", "aws_vpc.main_extra", "aws_subnet.web[1]"],
              attributes: { secret: "private-state" },
            },
          ],
        },
        { mode: "data", type: "aws_vpc", name: "main", instances: [] },
      ],
    });
    const pending = JSON.stringify({ version: 4, serial: 3, resources: [] });
    const now = Date.now();
    await db.insert(stateVersions).values([
      {
        id: crypto.randomUUID(),
        workspaceId,
        serial: 1,
        statePayload: older,
        jsonState: older,
        status: "finalized",
        createdAt: now - 1000,
      },
      {
        id: stateVersionId,
        workspaceId,
        serial: 2,
        statePayload: state,
        jsonState: state,
        status: "finalized",
        createdAt: now,
      },
      {
        id: crypto.randomUUID(),
        workspaceId,
        serial: 3,
        statePayload: pending,
        jsonState: pending,
        status: "pending",
        createdAt: now + 1000,
      },
    ]);

    try {
      const read = async (path: string, status = 200) => {
        const result = await get(path);
        expect(result.status).toBe(status);
        const data = await result.json();
        expect(JSON.stringify(data)).not.toContain("private-state");
        return data;
      };
      const body = await read("dependency-graph");
      expect(body.data.attributes.nodes).toEqual([
        { address: "aws_vpc.main", dependencies: [] },
        { address: "aws_subnet.web", dependencies: ["aws_vpc.main"] },
        { address: "data.aws_vpc.main", dependencies: [] },
      ]);
      expect(body.data.attributes.edges).toEqual([{ from: "aws_vpc.main", to: "aws_subnet.web" }]);

      const firstPage = await read("resources?page[size]=1");
      expect(firstPage.data[0].attributes.address).toBe("aws_vpc.main");
      expect(firstPage.meta.pagination["total-count"]).toBe(3);
      const dataSources = await read("resources?search=data.");
      expect(dataSources.data).toHaveLength(1);
      expect(dataSources.data[0].attributes.address).toBe("data.aws_vpc.main");
      expect(dataSources.data[0].id).not.toBe(firstPage.data[0].id);

      // Match against the complete state before slicing. A provider match can
      // be outside the first page and must not include instance attributes.
      const filtered = await read("resources?page[size]=1&search=%20HASHICORP%2FAWS%20");
      expect(filtered.meta.pagination["total-count"]).toBe(1);
      expect(filtered.data[0].attributes.address).toBe("aws_subnet.web");
      expect(filtered.links.next).toBeNull();
      const byAddress = await read("resources?search=subNET.web");
      expect(byAddress.data).toEqual(filtered.data);
      const secondPage = await read("resources?search=root&page[size]=1&page[number]=2");
      expect(secondPage.data).toEqual(filtered.data);
      expect(secondPage.meta.pagination["total-count"]).toBe(3);
      expect((await read("resources?search=private")).data).toEqual([]);
      expect((await read("resources?search=aws_%25")).data).toEqual([]);

      const graph = await read("dependency-graph?include=resource_details");
      expect(graph.data.attributes.edges).toEqual(body.data.attributes.edges);
      expect(graph.data.attributes.nodes[1].details).toEqual({
        provider: "registry.terraform.io/hashicorp/aws",
        "provider-type": "aws_subnet",
        module: "root",
        "updated-at": filtered.data[0].attributes["updated-at"],
      });

      // An uploaded encryption envelope takes precedence over any stale JSON
      // rendering, even for the optional search and details paths.
      await db
        .update(stateVersions)
        .set({ statePayload: JSON.stringify({ encrypted_data: "opaque" }) })
        .where(eq(stateVersions.id, stateVersionId));
      for (const path of ["resources?search=web", "dependency-graph?include=resource_details"]) {
        const encrypted = await read(path, 422);
        expect(encrypted.data).toBeUndefined();
      }
    } finally {
      await db.delete(stateVersions).where(eq(stateVersions.workspaceId, workspaceId));
    }
  });

  it("pages matching data sources and resolves module dependencies in legacy states without a JSON rendering", async () => {
    const resources = ["network", "services"].flatMap((moduleName) => {
      const module = `module.${moduleName}`;
      return [
        { module, mode: "managed", type: "aws_vpc", name: "main", instances: [{ attributes: {} }] },
        {
          module,
          mode: "data",
          type: "aws_subnets",
          name: "private",
          instances: [{ dependencies: [`${module}.aws_vpc.main`] }],
        },
      ];
    });
    await db.insert(stateVersions).values({
      id: crypto.randomUUID(),
      workspaceId,
      serial: 1,
      status: "finalized",
      statePayload: JSON.stringify({ version: 4, serial: 1, resources }),
      jsonState: null,
    });
    try {
      const response = await get("resources?search=DATA.&page[size]=1&page[number]=2");
      expect(response.status).toBe(200);
      const page = await response.json();
      expect(page.meta.pagination["total-count"]).toBe(2);
      expect(page.data).toMatchObject([{ attributes: { address: "module.services.data.aws_subnets.private" } }]);
      const graph = await get("dependency-graph");
      expect(graph.status).toBe(200);
      expect((await graph.json()).data.attributes.edges).toEqual([
        { from: "module.network.aws_vpc.main", to: "module.network.data.aws_subnets.private" },
        { from: "module.services.aws_vpc.main", to: "module.services.data.aws_subnets.private" },
      ]);
    } finally {
      await db.delete(stateVersions).where(eq(stateVersions.workspaceId, workspaceId));
    }
  });
});
