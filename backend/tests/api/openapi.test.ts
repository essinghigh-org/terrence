import { beforeAll, describe, expect, it } from "bun:test";
import { app, systemApiApp } from "../../src/app";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_PROTOCOL_VERSION } from "../../src/lib/mcp/protocol";

describe("openapi contract", () => {
  let spec: Record<string, unknown>;
  let paths: Record<string, Record<string, unknown>>;

  beforeAll(async () => {
    const res = await app.handle(new Request("http://terrence.test/openapi.json"));
    expect(res.status).toBe(200);
    spec = (await res.json()) as Record<string, unknown>;
    paths = spec["paths"] as Record<string, Record<string, unknown>>;
  });

  it("declares OpenAPI 3.1 and identifies the API", () => {
    expect(spec["openapi"]).toMatch(/^3\.1\.\d+$/);
    expect((spec["info"] as { title?: string }).title).toBeTruthy();
    expect((spec["info"] as { version?: string }).version).toBeTruthy();
  });

  it("documents Azure service-hook Basic authentication instead of bearer tokens", () => {
    const operation = paths["/api/webhooks/azure-devops/{clientId}"]?.["post"] as Record<string, unknown>;
    expect(operation["security"]).toEqual([{ azureDevOpsWebhookBasic: [] }]);
    expect(operation["description"]).toContain("never the PAT");
    expect(operation["requestBody"]).toEqual({
      required: true,
      content: { "application/json": { schema: { type: "object" } } },
    });
  });

  it("covers every registered route", () => {
    type Route = Readonly<{ method: string; path: string }>;
    const routes = [
      ...(app as unknown as { routes: Route[] }).routes,
      ...(systemApiApp as unknown as { routes: Route[] }).routes,
    ];
    const apiRoutes = routes.filter((r): boolean => {
      if (
        r.path === "/" ||
        r.path === "/login" ||
        r.path === "/register" ||
        r.path === "/app" ||
        r.path === "/app/*" ||
        r.path === "*" ||
        r.path === "/*" ||
        r.path === "" ||
        r.path === "/openapi.json" ||
        r.path.startsWith("/openapi")
      ) {
        return false;
      }
      const m = r.method.toLowerCase();
      if (!["get", "post", "put", "patch", "delete"].includes(m)) return false;
      return true;
    });
    const toOasPath = (p: string): string => p.replaceAll(/:([A-Za-z0-9_]+)/g, "{$1}");
    const missing: string[] = [];
    for (const route of apiRoutes) {
      const m = route.method.toLowerCase();
      const oasPath = toOasPath(route.path);
      const pathEntry = paths[oasPath];
      if (pathEntry?.[m] === undefined) {
        missing.push(`${route.method} ${route.path} -> ${oasPath}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("matches the checked-in artifact exactly", () => {
    const artifact = JSON.parse(readFileSync(join(import.meta.dir, "../../openapi.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(spec).toEqual(artifact);
  });

  it("negotiates and revalidates each OpenAPI representation independently", async () => {
    const request = async (encoding: string, tag = ""): Promise<Response> =>
      app.handle(
        new Request("http://terrence.test/openapi.json", {
          headers: { "Accept-Encoding": encoding, "If-None-Match": tag },
        }),
      );
    const raw = await request("identity");
    const compressed = await request("gzip");
    const plain = await raw.text();
    const bytes = new Uint8Array(await compressed.arrayBuffer());
    expect(compressed.headers.get("content-encoding")).toBe("gzip");
    expect(raw.headers.get("content-encoding")).toBeNull();
    expect(new TextDecoder().decode(Bun.gunzipSync(bytes))).toBe(plain);
    expect(bytes.length).toBeLessThan(plain.length / 4);
    for (const [encoding, response] of [
      ["identity", raw],
      ["gzip", compressed],
    ] as const) {
      const tag = response.headers.get("etag") ?? "";
      expect(tag).not.toBe("");
      expect(response.headers.get("cache-control")).toContain("no-cache");
      const cached = await request(encoding, `"other", ${tag}`);
      expect(cached.status).toBe(304);
      expect(cached.headers.get("vary")).toContain("Accept-Encoding");
      expect(cached.headers.get("etag")).toBe(tag);
      expect(await cached.text()).toBe("");
      expect((await request(encoding === "gzip" ? "identity" : "gzip", tag)).status).toBe(200);
    }
    expect((await request("gzip;q=0, identity;q=0")).status).toBe(406);
  });

  it("regenerates both listeners without writing to the configured database or storage", () => {
    const dir = mkdtempSync(join(tmpdir(), "terrence-api-check-"));
    try {
      const deployment = join(dir, "deployment");
      const database = join(dir, "deployment.db");
      const generated = Bun.spawnSync([process.execPath, "--no-env-file", "scripts/generate-openapi.ts", "--check"], {
        cwd: join(import.meta.dir, "../.."),
        env: {
          PATH: process.env["PATH"],
          DATABASE_URL: `file:${database}`,
          STORAGE_DIR: deployment,
          PUBLIC_URL: "https://deployment.invalid",
          SYSTEM_API_HOST: "system.invalid",
        },
      });
      expect(generated.exitCode, generated.stderr.toString()).toBe(0);
      expect(generated.stdout.toString()).toContain(`Verified ${Object.keys(paths).length} OpenAPI paths`);
      expect(existsSync(database)).toBe(false);
      expect(existsSync(deployment)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("preserves delegated creation, update, deletion and poll outcomes by verb", () => {
    const statuses = (path: string, method: string): string[] => {
      const operation = paths[`/api/${path}`]?.[method] as { responses: Record<string, unknown> };
      return Object.keys(operation.responses).filter((code) => code.startsWith("2"));
    };
    expect(statuses("agent/jobs", "get")).toEqual(["200", "204"]);
    expect(statuses("v2/organizations/{org_name}/provider-sets", "post")).toEqual(["201"]);
    expect(statuses("v2/provider-sets/{provider_set_id}", "patch")).toEqual(["200"]);
    expect(statuses("v2/provider-sets/{provider_set_id}", "delete")).toEqual(["204"]);
    expect(statuses("v2/runs/{run_id}/explain", "post")).toEqual(["202"]);
    for (const method of ["post", "delete"]) {
      for (const target of ["workspaces", "projects", "stacks"]) {
        expect(statuses(`v2/varsets/{varset_id}/relationships/${target}`, method)).toEqual(["204"]);
      }
      for (const target of ["policies", "stacks", "stack-exclusions"]) {
        expect(statuses(`v2/policy-sets/{policy_set_id}/relationships/${target}`, method)).toEqual(["204"]);
      }
    }
  });

  it("requires the browser handoff token and matching MCP protocol revisions", () => {
    expect(paths["/api/v2/users/login/complete"]?.["post"]).toMatchObject({
      security: [],
      requestBody: {
        required: true,
        content: {
          "application/vnd.api+json": {
            schema: {
              properties: { data: { properties: { attributes: { required: ["session-commit-token"] } } } },
            },
          },
        },
      },
    });
    expect(paths["/mcp"]?.["get"]).toMatchObject({
      responses: { "405": { headers: { Allow: { schema: { const: "POST" } } } } },
    });
    const post = paths["/mcp"]?.["post"];
    expect((post as { parameters: unknown[] }).parameters).toContainEqual({
      in: "header",
      name: "MCP-Protocol-Version",
      required: true,
      schema: { type: "string", const: MCP_PROTOCOL_VERSION },
    });
    expect(post).toMatchObject({
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              required: ["jsonrpc", "id", "method", "params"],
              properties: {
                params: {
                  required: ["_meta"],
                  properties: {
                    _meta: {
                      properties: { "io.modelcontextprotocol/protocolVersion": { const: MCP_PROTOCOL_VERSION } },
                    },
                  },
                },
              },
            },
          },
        },
      },
      responses: { "200": { content: { "application/json": { schema: { type: "object" } } } } },
    });
  });

  it("documents audited policy enforcement changes and stale revision conflicts", () => {
    const operation = paths["/api/v2/admin/policy-enforcement"]?.["patch"] as
      | {
          description?: string;
          responses?: Record<string, unknown>;
          requestBody?: { content?: Record<string, { schema?: Record<string, unknown> }> };
        }
      | undefined;
    expect(operation?.description).toContain("Site-administrator-only");
    expect(operation?.responses?.["409"]).toBeDefined();
    expect(operation?.responses?.["422"]).toBeDefined();
    const schema = operation?.requestBody?.content?.["application/vnd.api+json"]?.schema;
    expect(schema).toMatchObject({
      properties: {
        data: {
          properties: {
            attributes: {
              additionalProperties: false,
              required: ["revision", "reason"],
              anyOf: [{ required: ["opa"] }, { required: ["sentinel"] }],
              properties: { opa: { type: "boolean" }, sentinel: { type: "boolean" }, reason: { maxLength: 2000 } },
            },
          },
        },
      },
    });
  });

  it("documents create-style bulk actions with their 201 response", () => {
    const operation = paths["/api/v2/organizations/{org_name}/explorer/bulk-actions"]?.["post"] as
      | {
          responses?: Record<string, unknown>;
        }
      | undefined;
    expect(operation?.responses?.["201"]).toBeDefined();
    expect(operation?.responses?.["200"]).toBeUndefined();
  });

  it("describes both OAuth module registration paths with the same creation contract", () => {
    const create = paths["/api/v2/registry-modules"]?.["post"] as { responses?: Record<string, unknown> };
    const scoped = paths["/api/v2/organizations/{org_name}/registry-modules/vcs"]?.["post"] as {
      responses?: Record<string, unknown>;
    };
    expect(create.responses).toEqual(scoped.responses);
    expect(create.responses?.["201"]).toBeDefined();
    expect(create.responses?.["200"]).toBeUndefined();
    expect(create.responses?.["422"]).toBeDefined();
  });

  // Regression: b14800a
  it("derives route-specific success and error responses", () => {
    for (const action of ["apply", "discard", "cancel", "force-cancel"]) {
      const operation = paths[`/api/v2/runs/{run_id}/actions/${action}`]?.["post"] as
        | { responses?: Record<string, unknown> }
        | undefined;
      expect(operation?.responses?.["202"], action).toBeDefined();
      expect(operation?.responses?.["200"], action).toBeUndefined();
    }
    const createOperation = paths["/api/v2/organizations"]?.["post"] as
      | { responses?: Record<string, unknown> }
      | undefined;
    expect(createOperation?.responses?.["201"]).toBeDefined();
    expect(createOperation?.responses?.["200"]).toBeUndefined();
    expect(createOperation?.responses?.["409"]).toBeDefined();

    const deleteOperation = paths["/api/v2/comments/{comment_id}"]?.["delete"] as
      | { responses?: Record<string, unknown> }
      | undefined;
    expect(deleteOperation?.responses?.["204"]).toBeDefined();
    expect(deleteOperation?.responses?.["200"]).toBeUndefined();

    const planOperation = paths["/api/v2/runs/{run_id}/plan/json-output"]?.["get"] as
      | { responses?: Record<string, unknown> }
      | undefined;
    expect(planOperation?.responses?.["200"]).toBeDefined();
    expect(planOperation?.responses?.["204"]).toBeDefined();
    expect(planOperation?.responses?.["200"]).toMatchObject({
      content: { "application/json": { schema: { type: "object" } } },
    });

    const uploadOperation = paths["/api/v2/workspaces/{workspace_id}/state-versions/upload"]?.["post"] as
      | { responses?: Record<string, unknown> }
      | undefined;
    expect(uploadOperation?.responses?.["201"]).toBeDefined();
    expect(uploadOperation?.responses?.["413"]).toBeDefined();
  });

  it("includes system-listener operations and their delegated responses", () => {
    const diagnosticsPath = "/api/v1/diagnostics";
    const diagnostics = paths[diagnosticsPath]?.["get"] as
      | {
          responses?: Record<string, unknown>;
          servers?: { url?: string }[];
        }
      | undefined;
    expect(diagnostics?.responses?.["401"]).toBeDefined();
    expect(diagnostics?.responses?.["503"]).toBeDefined();
    expect(diagnostics?.servers?.[0]?.url).toBe("/");

    const createBundle = paths["/api/v1/support/bundle-requests"]?.["post"] as
      | { responses?: Record<string, unknown> }
      | undefined;
    expect(createBundle?.responses?.["202"]).toBeDefined();

    const deleteBundle = paths["/api/v1/support/bundle-requests/{id}"]?.["delete"] as
      | { responses?: Record<string, unknown> }
      | undefined;
    expect(deleteBundle?.responses?.["204"]).toBeDefined();
    expect(deleteBundle?.responses?.["409"]).toBeDefined();
  });

  it("documents HA node drain operations and the pre-HA3 conflict", () => {
    const localDrain = paths["/api/v1/nodes/drain"]?.["get"] as { responses?: Record<string, unknown> } | undefined;
    expect(localDrain?.responses?.["200"]).toBeDefined();
    expect(localDrain?.responses?.["401"]).toBeDefined();
    expect(localDrain?.responses?.["429"]).toBeDefined();

    const remoteDrain = paths["/api/v1/nodes/{id}/drain"]?.["post"] as
      | {
          responses?: Record<string, unknown>;
          requestBody?: { content?: Record<string, { schema?: Record<string, unknown> }> };
        }
      | undefined;
    expect(remoteDrain?.responses?.["200"]).toBeDefined();
    expect(remoteDrain?.responses?.["404"]).toBeDefined();
    expect(remoteDrain?.responses?.["409"]).toBeDefined();
    expect(remoteDrain?.requestBody?.content?.["application/vnd.api+json"]?.schema).toMatchObject({
      type: "object",
      properties: {
        data: {
          type: "object",
          properties: {
            attributes: {
              type: "object",
              properties: { reason: { type: "string" } },
            },
          },
        },
      },
    });

    const uncordon = paths["/api/v1/nodes/{id}/drain"]?.["delete"] as
      | { responses?: Record<string, unknown> }
      | undefined;
    expect(uncordon?.responses?.["200"]).toBeDefined();
    expect(uncordon?.responses?.["404"]).toBeDefined();
  });

  it("documents support bundles as gzip archives and rehearsal settings with a typed body", () => {
    for (const path of [
      "/api/v1/support/bundle-requests/{id}/download",
      "/api/v1/support-bundle-requests/{id}/download",
      "/api/v2/admin/support-bundles/{id}/download",
    ]) {
      const operation = paths[path]?.["get"] as
        | { responses?: Record<string, { content?: Record<string, unknown> }> }
        | undefined;
      expect(operation?.responses?.["200"]?.content?.["application/gzip"]).toEqual({
        schema: { type: "string", format: "binary" },
      });
      expect(operation?.responses?.["200"]?.content?.["application/vnd.api+json"]).toBeUndefined();
    }

    const settings = paths["/api/v2/admin/operations-center/settings"]?.["patch"] as
      | { requestBody?: { required?: boolean; content?: Record<string, { schema?: Record<string, unknown> }> } }
      | undefined;
    expect(settings?.requestBody?.required).toBe(true);
    expect(settings?.requestBody?.content?.["application/vnd.api+json"]?.schema).toMatchObject({
      type: "object",
      required: ["data"],
      properties: {
        data: {
          type: "object",
          required: ["attributes"],
          properties: {
            attributes: {
              type: "object",
              additionalProperties: false,
              required: ["rehearsal-max-age-days"],
              properties: {
                "rehearsal-max-age-days": { type: "integer", minimum: 1, maximum: 3650 },
              },
            },
          },
        },
      },
    });
  });

  it("documents provider artwork as an image response", () => {
    const operation = paths["/api/v2/provider-icons/{hostname}/{namespace}/{name}"]?.["get"] as
      | {
          responses?: Record<string, { content?: Record<string, unknown> }>;
        }
      | undefined;
    expect(operation?.responses?.["200"]?.content?.["image/svg+xml"]).toEqual({
      schema: { type: "string", format: "binary" },
    });
    expect(operation?.responses?.["200"]?.content?.["application/vnd.api+json"]).toBeUndefined();
  });

  it("documents the GitHub App manifest handoff as an HTML response with required state", () => {
    const operation = paths["/api/v2/admin/github-app/manifest/redirect"]?.["get"] as
      | {
          parameters?: { name?: string; in?: string; required?: boolean; schema?: Record<string, unknown> }[];
          responses?: Record<string, { content?: Record<string, unknown> }>;
        }
      | undefined;
    expect(operation?.parameters).toContainEqual({
      name: "state",
      in: "query",
      required: true,
      schema: { type: "string" },
    });
    expect(operation?.responses?.["200"]?.content?.["text/html"]).toEqual({
      schema: { type: "string" },
    });
    expect(operation?.responses?.["200"]?.content?.["application/vnd.api+json"]).toBeUndefined();
  });

  // Regression: e079796
  it("keeps the frontend shell and built assets out of the API contract", () => {
    const staticPath = /^\/(?:app|assets|brand|fonts|login|register)(?:\/|$)|^\/favicon\./;
    expect(Object.keys(paths).filter((path) => ["*", "/", "/*"].includes(path) || staticPath.test(path))).toEqual([]);
  });

  it("gives each operation a distinct ID and declares exactly its required path parameters", () => {
    const ids = new Set<string>();
    for (const [path, methods] of Object.entries(paths)) {
      expect(path.includes(":")).toBe(false);
      const names = (path.match(/\{[^}]+\}/g) ?? []).map((token) => token.slice(1, -1)).sort();
      for (const op of Object.values(methods)) {
        const { operationId, parameters = [] } = op as {
          operationId: string;
          parameters?: { in: string; name: string; required?: boolean }[];
        };
        expect(operationId).toBeTruthy();
        expect(ids.has(operationId)).toBe(false);
        ids.add(operationId);
        const declared = parameters.filter((p) => p.in === "path");
        expect(declared.map((p) => p.name).sort()).toEqual(names);
        expect(declared.every((p) => p.required === true)).toBe(true);
      }
    }
  });
});
