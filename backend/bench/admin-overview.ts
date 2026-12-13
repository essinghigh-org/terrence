/**
 * Exercise the site admin landing page's old and current request paths against
 * the same isolated SQLite app. Includes response parsing, excludes browser paint.
 * Run from backend with bun run bench/admin-overview.ts [--users 5000].
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { report, suite } from "./harness";

const arg = process.argv.indexOf("--users");
const accounts = arg < 0 ? 5000 : Number(process.argv[arg + 1]);
if (!Number.isInteger(accounts) || accounts < 1 || accounts > 10000) throw new Error("Expected 1–10000 users.");
const temp = await mkdtemp(join(tmpdir(), "terrence-admin-"));
process.env.DATABASE_URL = `file:${join(temp, "admin.db")}`;
process.env.STORAGE_DIR = join(temp, "storage");
process.env.NODE_ENV = "test";
process.env.TERRENCE_DISABLE_WORKER = "1";
process.env.TERRENCE_ALLOWED_HOSTS = "terrence.test";
process.env.RATE_LIMIT_MAX = "100000";
process.env.LOG_LEVEL = "error";

try {
  const { app } = await import("../src/app");
  const { db } = await import("../src/db");
  const { apiTokens, users, auditLogs } = await import("../src/db/schema");
  const token = crypto.randomUUID();
  for (let start = 0; start < accounts; start += 100) {
    await db.insert(users).values(
      Array.from({ length: Math.min(100, accounts - start) }, (_, index) => {
        const id = start + index;
        return {
          id: `user-${id}`,
          username: `admin-bench-${id}`,
          email: `admin-bench-${id}@example.test`,
          passwordHash: "unused",
          isSiteAdmin: id % 100 === 0,
          isSuspended: id % 9 === 1,
        };
      }),
    );
  }
  await db.insert(auditLogs).values(
    Array.from({ length: 20 }, (_, i) => ({
      id: `event-${i}`,
      action: "workspace.update",
      resourceType: "workspaces",
      resourceId: `workspace-${i}`,
      userId: "user-0",
      createdAt: Date.now() - i * 60000,
    })),
  );
  await db
    .insert(apiTokens)
    .values({ id: "bench", token: createHash("sha256").update(token).digest("hex"), userId: "user-0" });
  let bytes = 0;
  let requests = 0;
  async function get(path: string): Promise<void> {
    const response = await app.handle(
      new Request(`http://terrence.test/api/v2/${path}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    if (!response.ok) throw new Error(`${path} failed: ${response.status}`);
    const body = await response.text();
    JSON.parse(body);
    bytes += Buffer.byteLength(body);
    requests++;
  }
  const legacy = async (): Promise<void> => {
    await Promise.all([
      (async (): Promise<void> => {
        for (let page = 1; page <= Math.ceil(accounts / 100); page++) {
          await get(`admin/users?page[size]=100&page[number]=${page}`);
        }
      })(),
      ...["admin/audit-logs", "ping", "meta", "admin/saml-settings", "admin/oidc-settings", "admin/ldap-settings"].map(
        get,
      ),
    ]);
    await get("admin/database-metrics");
  };
  const measure = async (label: string, load: () => Promise<void>): Promise<void> => {
    bytes = 0;
    requests = 0;
    await load();
    console.log(`${label}: ${accounts} accounts, ${requests} requests, ${bytes} uncompressed response body bytes`);
    await suite("admin overview", { [label]: load }, 10);
  };
  await measure("legacy", legacy);
  if (!process.argv.includes("--legacy-only")) await measure("overview", () => get("admin/overview"));
  report();
} finally {
  await rm(temp, { recursive: true, force: true });
}
process.exit(0);
