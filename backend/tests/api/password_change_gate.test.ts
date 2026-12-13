import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { users } from "../../src/db/schema";
import { hashPassword } from "../../src/lib/password-hashing";
import { modernMcpInit } from "./mcp_test_helpers";

function refreshCookie(res: Response): string {
  const cookie = res.headers.getSetCookie().find((value) => value.startsWith("terrence_refresh="));
  if (!cookie) throw new Error("Missing refresh cookie");
  return cookie.split(";", 1)[0]!;
}

test("forced password change permits session management but gates API and MCP access until recovery (#570)", async () => {
  const userId = `usr-pwflag-${crypto.randomUUID()}`;
  const currentPassword = "Old-password-99!";
  const password = "New-password-99!";
  const request = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
    const init: RequestInit = {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    return app.handle(new Request(`http://terrence.test${path}`, path === "/mcp" ? modernMcpInit(init) : init));
  };
  const login = (browser: boolean) =>
    request("/api/v2/users/login", "POST", {
      data: { attributes: { username: userId, password: currentPassword, "browser-session": browser } },
    });
  await db.insert(users).values({
    id: userId,
    username: userId,
    passwordHash: await hashPassword(currentPassword),
    mustChangePassword: true,
  });
  try {
    const session = await login(false);
    expect(session.status).toBe(200);
    const token = (await session.json()).data.attributes.token;
    const auth = { Authorization: `Bearer ${token}` };
    const details = await request("/api/v2/account/details", "GET", undefined, auth);
    expect(details.status).toBe(200);
    expect((await details.json()).data.attributes["must-change-password"]).toBe(true);
    const tools = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const organizations = () => request("/api/v2/organizations", "GET", undefined, auth);
    const mcp = () => request("/mcp", "POST", tools, auth);
    for (const read of [organizations, mcp]) {
      const denied = await read();
      expect(denied.status).toBe(403);
      expect((await denied.json()).errors[0].title).toBe("Password Change Required");
    }

    // Browser sessions rotate and sign out even during recovery.
    const other = await login(true);
    expect(other.status).toBe(200);
    const refresh = await request("/api/v2/users/refresh", "POST", undefined, { Cookie: refreshCookie(other) });
    expect(refresh.status).toBe(200);
    const browser = { Cookie: refreshCookie(refresh) };
    expect((await request("/api/v2/users/logout", "POST", undefined, browser)).status).toBe(204);
    expect((await request("/api/v2/users/refresh", "POST", undefined, browser)).status).toBe(401);

    const change = await request(
      "/api/v2/account/password",
      "PATCH",
      {
        data: {
          type: "password",
          attributes: { current_password: currentPassword, password, password_confirmation: password },
        },
      },
      auth,
    );
    expect(change.status).toBe(200);
    expect((await change.json()).data.attributes["must-change-password"]).toBe(false);
    expect((await organizations()).status).toBe(200);
    expect((await mcp()).status).toBe(200);
  } finally {
    await db.delete(users).where(eq(users.id, userId));
  }
});
