import { beforeAll, afterAll } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { apiTokens, users } from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { createTestPostgresDatabase } from "../setup";

const adminUrl = process.env["PG_TEST_ADMIN_URL"] ?? process.env["PG_ADMIN_URL"] ?? process.env["DATABASE_URL"];
export const hasPostgres = adminUrl?.startsWith("postgres") === true;

export function temporaryPostgres() {
  return createTestPostgresDatabase(undefined, adminUrl);
}

export function databaseAdmin() {
  const adminId = `db-admin-${crypto.randomUUID()}`;
  const adminTokenId = crypto.randomUUID();
  const token = `db-token-${crypto.randomUUID()}`;
  beforeAll(async () => {
    await db.insert(users).values({ id: adminId, username: adminId, passwordHash: "unused", isSiteAdmin: true });
    await db.insert(apiTokens).values({ id: adminTokenId, token: hashAuthenticationToken(token), userId: adminId });
  });
  afterAll(async () => {
    await db.delete(apiTokens).where(eq(apiTokens.id, adminTokenId));
    await db.delete(users).where(eq(users.id, adminId));
  });
  function adminRequest(path: string, method = "GET", body?: unknown): Request {
    return new Request(`http://localhost${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/vnd.api+json" },
      body: body === undefined ? null : JSON.stringify(body),
    });
  }
  return { adminId, adminTokenId, adminRequest };
}
