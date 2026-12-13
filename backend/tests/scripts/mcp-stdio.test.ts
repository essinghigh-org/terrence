import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { join } from "node:path";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, runs, workspaces } from "../../src/db/schema";
import { MCP_PROTOCOL_VERSION } from "../../src/lib/mcp/protocol";
import { cleanupSeed, persistSeed, seedOrg } from "../api/compat_contract_helpers";

const seed = seedOrg("stdio");
const workspaceId = `ws-${seed.suffix}`;
const runId = `run-${seed.suffix}`;
const script = join(import.meta.dir, "../../scripts/mcp-stdio.ts");
const marker = `private-${seed.suffix}`;
const init = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const meta = {
  "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
};
const call = (id: number, name: string, args: unknown = {}) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

beforeAll(async () => {
  await persistSeed(seed);
  await db.insert(workspaces).values({ orgId: seed.orgId, id: workspaceId, name: "dns", locked: true });
  await db
    .insert(runs)
    .values({ workspaceId, id: runId, message: marker, status: "planned", createdAt: 1700000000000 });
});

afterAll(async () => {
  await db.delete(runs).where(eq(runs.id, runId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await cleanupSeed(seed);
});

function start(url: string, messages: readonly unknown[], token = seed.token, args: string[] = []) {
  return Bun.spawn([process.execPath, "--no-env-file", script, ...args], {
    env: { TERRENCE_MCP_URL: url, TERRENCE_MCP_TOKEN: token },
    stdin: new Blob(messages.map((m) => (typeof m === "string" ? m : JSON.stringify(m)) + "\n")),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 4000,
  });
}

test("--check requests only the tool catalog and exits nonzero for rejected tokens", async () => {
  const methods: (string | null)[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      methods.push(req.headers.get("mcp-method"));
      return app.handle(req);
    },
  });
  try {
    for (const token of [seed.token, marker]) {
      const proc = start(new URL("/mcp", server.url).href, [], token, ["--check"]);
      const output = await new Response(proc.stdout).text();
      expect(await new Response(proc.stderr).text()).toBe("");
      expect(await proc.exited).toBe(token === seed.token ? 0 : 1);
      expect(output).not.toContain(token);
      expect(output).not.toContain(workspaceId);
      const reply = JSON.parse(output);
      if (token === seed.token)
        expect(reply.result.tools).toContainEqual(expect.objectContaining({ name: "get_workspace" }));
      else expect(reply.error).toMatchObject({ code: -32603, message: expect.stringContaining("401") });
    }
    expect(methods).toEqual(["tools/list", "tools/list"]);
  } finally {
    await server.stop(true);
  }
});

async function exchange(messages: readonly unknown[], serve: (req: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: serve });
  try {
    const proc = start(new URL("/mcp", server.url).href, messages);
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(code).toBe(0);
    expect(err).toBe("");
    expect(out).not.toContain(seed.token);
    expect(out).not.toContain(marker);
    const replies = out
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            jsonrpc: string;
            id: number | null;
            result?: { tools?: { name: string }[]; structuredContent?: unknown; content?: unknown; isError?: boolean };
            error?: { code: number };
          },
      );
    for (const reply of replies) expect(reply.jsonrpc).toBe("2.0");
    expect(new Set(replies.map((reply) => reply.id)).size).toBe(replies.length);
    return new Map(replies.map((reply) => [reply.id, reply]));
  } finally {
    await server.stop(true);
  }
}

test("legacy stdio reaches the production HTTP route with a read-only catalog and compact results", async () => {
  const replies = await exchange(
    [
      init,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      call(2, "list_organizations"),
      call(3, "get_workspace", { org: seed.orgName, search: "dn" }),
      call(4, "get_run", { workspace_id: workspaceId }),
      call(5, "get_run", { workspace_id: workspaceId, run_id: runId }),
      call(6, "get_run", { workspace_id: workspaceId, run_id: marker }),
    ],
    (req) => app.handle(req),
  );
  expect(replies.size).toBe(7);
  expect(replies.get(0)?.result).toMatchObject({ protocolVersion: "2025-11-25" });
  const tools = replies.get(1)?.result?.tools;
  expect(tools?.map((tool) => tool.name)).toEqual(["list_organizations", "get_workspace", "get_run"]);
  expect(replies.get(2)?.result?.structuredContent).toEqual({ items: [{ id: seed.orgId, name: seed.orgName }] });
  expect(replies.get(3)?.result?.structuredContent).toMatchObject({
    items: [{ id: workspaceId, name: "dns", locked: true }],
  });
  for (const id of [4, 5]) {
    const expected = { items: [{ id: runId, workspaceId, status: "planned", createdAt: "2023-11-14T22:13:20.000Z" }] };
    expect(replies.get(id)?.result).toEqual({
      isError: false,
      structuredContent: expected,
      content: [{ type: "text", text: JSON.stringify(expected) }],
    });
  }
  expect(replies.get(6)?.result?.isError).toBe(true);
});

test("stateless discovery respects the server's grants, no prior handshake required", async () => {
  const scopes = JSON.stringify({ version: 1, orgs: [seed.orgId], permissions: { "workspaces:read": true } });
  await db.update(apiTokens).set({ scopes }).where(eq(apiTokens.id, seed.tokenId));
  try {
    const replies = await exchange(
      [
        { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { _meta: meta, name: "get_run", arguments: { workspace_id: workspaceId } },
        },
      ],
      (req) => app.handle(req),
    );
    expect(replies.get(1)?.result).toMatchObject({
      resultType: "complete",
      supportedVersions: [MCP_PROTOCOL_VERSION],
      ttlMs: 0,
      cacheScope: "private",
    });
    expect(replies.get(2)?.result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
    const tools = replies.get(2)?.result?.tools;
    expect(tools?.map((tool) => tool.name)).toEqual(["list_organizations", "get_workspace"]);
    expect(replies.get(3)?.error).toBeDefined();
  } finally {
    await db.update(apiTokens).set({ scopes: null }).where(eq(apiTokens.id, seed.tokenId));
  }
});

test("blocks writes, raw reads and unrecognized arguments before sending a request", async () => {
  let sent = 0;
  const replies = await exchange(
    [
      "bad json",
      init,
      call(1, "apply_run"),
      call(2, "get_workspace_state"),
      call(3, "get_workspace_vars"),
      call(4, "get_run", { workspace_id: workspaceId, summary: false }),
      call(5, "get_run", { workspace_id: workspaceId, limit: 1.5 }),
      call(6, "get_workspace", { org: seed.orgName, limit: 51 }),
      call(7, "get_workspace", { org: seed.orgName, constructor: "x" }),
    ],
    () => {
      sent++;
      return new Response(marker);
    },
  );
  expect(sent).toBe(0);
  expect(replies.get(null)?.error?.code).toBe(-32700);
  for (let id = 1; id <= 7; id++) expect(replies.get(id)?.error?.code).toBe(-32602);
});

test("ignores unsolicited fields and upstream text, rejects redirects and oversized replies, honors cancellation", async () => {
  let redirected = false;
  const args = { workspace_id: workspaceId };
  const replies = await exchange(
    [
      init,
      call(1, "get_run", args),
      call(2, "get_run", args),
      call(3, "get_run", args),
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } },
      call(4, "get_run", args),
    ],
    async (req) => {
      if (new URL(req.url).pathname !== "/mcp") {
        redirected = true;
        return new Response(marker);
      }
      const { id, params } = (await req.json()) as { id: number; params: { arguments: unknown } };
      expect(params.arguments).toEqual({ ...args, limit: 10, summary: true });
      if (id === 2) return Response.redirect(new URL("/other", req.url), 307);
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          isError: false,
          content: [{ type: "text", text: id === 4 ? "x".repeat(2 * 1024 * 1024) : marker }],
          structuredContent: [
            { id: runId, workspaceId, createdAt: 10, status: "pending", message: marker, secret: marker },
          ],
        },
      });
    },
  );
  expect(replies.get(1)?.result?.structuredContent).toEqual({
    items: [{ id: runId, workspaceId, status: "pending", createdAt: "1970-01-01T00:00:00.010Z" }],
  });
  expect(replies.get(2)?.error?.code).toBe(-32603);
  expect(redirected).toBe(false);
  expect(replies.has(3)).toBe(false);
  expect(replies.get(4)?.error?.code).toBe(-32603);
});

test("unsafe endpoints and absent credentials fail before reading input and without echoing secrets", async () => {
  for (const url of [
    "http://example.test/mcp",
    `https://${marker}@example.test/mcp`,
    `https://example.test/mcp?token=${marker}`,
    "",
  ]) {
    const proc = start(url || "https://example.test/mcp", [init], url ? seed.token : "");
    expect(await proc.exited).toBe(1);
    expect(await new Response(proc.stdout).text()).toBe("");
    const err = await new Response(proc.stderr).text();
    expect(err).not.toContain(seed.token);
    expect(err).not.toContain(marker);
  }
});
