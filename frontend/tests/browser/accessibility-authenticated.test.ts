import { expect, test } from "bun:test";
import { createBrowser } from "./helpers/browser";
import { startTestServer } from "./helpers/server";
import { expectNoA11yViolations } from "./helpers/axe";
import { session, TEST_PATHS, TEST_WORKSPACE } from "./helpers/fixture";

test("authenticated workspace shows the latest run and its link", async () => {
  const server = await startTestServer();
  const page = await createBrowser();
  try {
    await page.goto(server.baseUrl + TEST_PATHS.workspace);
    await page.waitForSelector(`main a[href="${TEST_PATHS.runDetail}"]`);
    expect(await page.evaluate<string>("document.querySelector('main h1')?.innerText")).toBe(TEST_WORKSPACE);
    await expectNoA11yViolations(page);
    expect(await page.collectErrors()).toEqual({ pageErrors: [], consoleErrors: [] });
  } finally {
    page.close();
    await server.close();
  }
}, 30000);

test("an expired run link survives sign-in and reload with the new HttpOnly session", async () => {
  const cookie = "terrence_refresh=" + crypto.randomUUID();
  let refreshed = false;
  const server = await startTestServer(async (path, req) => {
    if (path === "/api/v2/users/refresh") {
      if (!req.headers.get("cookie")?.includes(cookie)) return new Response(null, { status: 401 });
      refreshed = true;
      return session();
    }
    if (path === "/api/v2/users/login" || path === "/api/v2/users/login/complete") {
      const body = (await req.json()) as { data: { attributes: Record<string, unknown> } };
      const attrs = body.data.attributes;
      if (path.endsWith("/complete")) {
        if (attrs["session-commit-token"] !== "handoff") return new Response(null, { status: 400 });
        const response = session();
        response.headers.set("Set-Cookie", cookie + "; HttpOnly; Path=/; SameSite=Lax");
        return response;
      }
      if (
        attrs["username"] !== "admin" ||
        attrs["password"] !== "fixture-password" ||
        req.headers.get("X-Terrence-Session-Mode") !== "staged"
      )
        return new Response(null, { status: 401 });
      return Response.json({ data: { attributes: { "session-commit-token": "handoff" } } });
    }
    return undefined;
  });
  const page = await createBrowser();
  const destination = TEST_PATHS.runDetail + "?source=mail#plan";
  try {
    await page.goto(server.baseUrl + destination);
    await page.waitForSelector("#login-username");
    expect(await page.evaluate("new URL(location.href).searchParams.get('returnTo')")).toBe(destination);
    await page.fill("#login-username", "admin");
    await page.fill("#login-password", "fixture-password");
    await page.click('form button[type="submit"]');
    await page.waitForSelector('[aria-label^="Apply details for"]');
    expect(await page.evaluate("location.pathname + location.search + location.hash")).toBe(destination);
    expect(await page.evaluate("document.cookie")).not.toContain("terrence_refresh");
    expect(refreshed).toBe(false);
    // A hash-only Page.navigate can keep the existing document alive.
    await page.evaluate(() => {
      document.documentElement.dataset["beforeReload"] = "true";
      location.reload();
    });
    await page.waitForSelector('html:not([data-before-reload]) [aria-label^="Apply details for"]');
    expect(refreshed).toBe(true);
    expect(await page.evaluate("document.querySelector('main h1')?.innerText")).toBe(
      "Deploy production infrastructure",
    );
    await expectNoA11yViolations(page);
    expect(await page.collectErrors()).toEqual({ pageErrors: [], consoleErrors: [] });
  } finally {
    page.close();
    await server.close();
  }
}, 30000);
