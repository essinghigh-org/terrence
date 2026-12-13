import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, users } from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";

type SandboxMeta = {
  data?: {
    id?: string;
    type?: string;
    attributes?: {
      "run-sandbox"?: {
        enabled: boolean;
        available: boolean;
        abi: number;
        reason: string | null;
        docs: string;
        "net-policy"?: string;
        "net-scope"?: string | null;
      };
    };
  };
};

const userId = `meta-test-user-${crypto.randomUUID()}`;
const token = `meta-test-token-${crypto.randomUUID()}`;
const tokenId = `meta-test-token-row-${crypto.randomUUID()}`;

beforeAll(async () => {
  await db.insert(users).values({ id: userId, username: userId, passwordHash: "unused" });
  await db.insert(apiTokens).values({ id: tokenId, token: hashAuthenticationToken(token), userId });
});

afterAll(async () => {
  await db.delete(apiTokens).where(eq(apiTokens.id, tokenId));
  await db.delete(users).where(eq(users.id, userId));
});

test("GET /api/v2/meta reports the run sandbox status for an authenticated caller", async () => {
  const response = await app.handle(
    new Request("http://localhost/api/v2/meta", {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  expect(response.status).toBe(200);
  const payload = (await response.json()) as SandboxMeta;
  expect(payload.data?.id).toBe("meta");
  expect(payload.data?.type).toBe("meta");
  const sandbox = payload.data?.attributes?.["run-sandbox"];
  expect(sandbox).toBeDefined();
  expect(typeof sandbox?.enabled).toBe("boolean");
  expect(typeof sandbox?.available).toBe("boolean");
  expect(typeof sandbox?.abi).toBe("number");
  expect(typeof sandbox?.docs).toBe("string");
  // SEC-10: the effective network policy and its TCP-only scope are exposed.
  const netPolicy = sandbox?.["net-policy"];
  expect(netPolicy === "allow" || netPolicy === "deny" || netPolicy === "invalid").toBe(true);
  expect((netPolicy === "deny") === (sandbox?.["net-scope"] === "tcp-bind-connect")).toBe(true);
});

// Regression: e8e5ea1
test.each(["capabilities", "meta"])("GET /api/v2/%s returns one typed, kebab-case resource", async (resource) => {
  const response = await app.handle(
    new Request(`http://localhost/api/v2/${resource}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  expect(response.status).toBe(200);
  const { data } = (await response.json()) as {
    data: { id: string; type: string; attributes: Record<string, unknown> };
  };
  expect(data.id).toBe(resource);
  expect(data.type).toBe(resource);
  expect(data.attributes[resource === "meta" ? "run-sandbox" : "rate-limits"]).toBeTypeOf("object");
  for (const key of Object.keys(data.attributes)) expect(key).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
});
