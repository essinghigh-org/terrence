import { expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, users } from "../../src/db/schema";
import { hashAuthenticationToken } from "../../src/lib/token-service";

function submit(path: string, username: string, password: string, email?: string) {
  return app.handle(
    new Request(`http://localhost/api/v2/users${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/vnd.api+json" },
      body: JSON.stringify({ data: { type: "users", attributes: { username, password, email } } }),
    }),
  );
}

test("signup retries preserve the original identity and only its original password grants access", async () => {
  const username = `auth_user_${crypto.randomUUID()}`;
  const other = `partial_${username}`;
  const password = "securepassword";
  const replacement = "anotherpassword";
  try {
    const first = await submit("", username, password);
    expect(first.status).toBe(201);
    const { data } = await first.json();
    expect(data.type).toBe("users");
    expect(data.attributes.username).toBe(username);
    expect(data.id).toBeDefined();
    const account = await db.query.users.findFirst({ where: eq(users.username, username) });
    expect(account?.id).toBe(data.id);
    expect(account?.passwordHash).toBeDefined();
    expect(account?.passwordHash).not.toBe(password);

    const retry = await submit("", username, replacement);
    expect(retry.status).toBe(201);
    expect((await retry.json()).data).toEqual(data);

    // A partial match gets an opaque acknowledgement without creating another identity.
    const partial = await submit("", other, replacement, `${username}@example.com`);
    expect(partial.status).toBe(201);
    const acknowledgement = (await partial.json()).data;
    expect(acknowledgement.type).toBe("users");
    expect(acknowledgement.id).not.toBe(data.id);
    expect(acknowledgement.attributes.username).toBe(other);
    expect(await db.query.users.findFirst({ where: eq(users.username, other) })).toBeUndefined();

    expect((await submit("/login", username, replacement)).status).toBe(401);
    const login = await submit("/login", username, password);
    expect(login.status).toBe(200);
    const session = (await login.json()).data;
    expect(session.type).toBe("tokens");
    const token = session.attributes.token as string;
    expect(token).toBeTruthy();
    const stored = await db.query.apiTokens.findFirst({ where: eq(apiTokens.token, hashAuthenticationToken(token)) });
    expect(stored?.userId).toBe(data.id);
    const details = await app.handle(
      new Request("http://localhost/api/v2/account/details", { headers: { Authorization: `Bearer ${token}` } }),
    );
    expect(details.status).toBe(200);
    expect((await details.json()).data.id).toBe(data.id);
  } finally {
    await db.delete(users).where(inArray(users.username, [username, other]));
  }
});

test("a suspended account cannot sign in with its correct password", async () => {
  const id = `auth-blocked-${crypto.randomUUID()}`;
  const password = "blocked-password-123";
  const passwordHash = await Bun.password.hash(password, { algorithm: "bcrypt", cost: 10 });
  await db.insert(users).values({ id, username: id, passwordHash, isSuspended: true });
  try {
    expect((await submit("/login", id, password)).status).toBe(401);
    expect(await db.query.apiTokens.findMany({ where: eq(apiTokens.userId, id) })).toHaveLength(0);
  } finally {
    await db.delete(users).where(eq(users.id, id));
  }
});
