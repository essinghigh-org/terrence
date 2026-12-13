import { afterAll, beforeAll, expect, test } from "bun:test";
import { createBrowser, type BrowserPage } from "./helpers/browser";
import { startTestServer, type TestServer } from "./helpers/server";
import { expectNoA11yViolations } from "./helpers/axe";

let server: TestServer;
let page: BrowserPage;
beforeAll(async () => {
  let banner: Record<string, unknown> | null = null;
  let customization: Record<string, unknown> = {
    footer: "Instance footer",
    "login-help": "Contact your administrator",
    "avatar-sources": [{ source: "gravatar", enabled: false }],
  };
  server = await startTestServer(async (path, req) => {
    const readAttributes = async (): Promise<Record<string, unknown>> => {
      const body = (await req.json()) as { data: { attributes: Record<string, unknown> } };
      return body.data.attributes;
    };
    if (path === "/api/v2/site-presentation")
      return Response.json({ data: { attributes: { ...customization, "gravatar-enabled": false, banner } } });
    if (path === "/api/v2/admin/customization-settings") {
      if (req.method === "PATCH") customization = await readAttributes();
      return Response.json({ data: { attributes: customization } });
    }
    if (path.startsWith("/api/v2/admin/banners")) {
      if (req.method === "POST" || req.method === "PATCH") {
        banner = { id: "banner-browser", attributes: await readAttributes() };
        return Response.json({ data: banner });
      }
      return Response.json({ data: banner === null ? [] : [banner] });
    }
    return undefined;
  });
  page = await createBrowser();
}, 25_000);
afterAll(async () => {
  page?.close();
  await server?.close();
});

test("account and menu keep initials without email or a working photo and replace them on success", async () => {
  const client = await createBrowser();
  let state = "broken";
  let imageReads = 0;
  const fixture = await startTestServer((path) => {
    if (path === "/api/v2/site-presentation") {
      return Response.json({ data: { attributes: { "gravatar-enabled": state !== "disabled" } } });
    }
    if (path === "/api/v2/account/details") {
      return Response.json({
        data: {
          id: "user-admin",
          type: "users",
          attributes: {
            username: "admin",
            email: state === "no-email" ? null : "admin@example.com",
            "avatar-url": "/api/v2/avatars/" + state,
          },
        },
      });
    }
    if (path.startsWith("/api/v2/avatars/")) {
      imageReads++;
      if (state === "broken") return new Response(null, { status: 422 });
      return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle r="16"/></svg>', {
        headers: { "content-type": "image/svg+xml" },
      });
    }
    return undefined;
  });
  try {
    for (state of ["broken", "loaded", "disabled", "no-email"]) {
      imageReads = 0;
      await client.goto(fixture.baseUrl + "/app/account");
      const loaded = state === "loaded";
      const hasPhotoSource = loaded || state === "broken";
      const slot = loaded ? "avatar-image" : "avatar-fallback";
      await client.waitForSelector(`#profile [data-slot="${slot}"]`);
      await client.waitForSelector(`[data-slot="avatar"]:has([data-slot="${slot}"])`);
      expect(
        await client.evaluate<string[]>(`[...document.querySelectorAll('[data-slot="avatar"]')].map(element =>
          element.querySelector('img')?.naturalWidth ? 'photo' : element.textContent.trim()
        )`),
      ).toEqual(loaded ? ["photo", "photo"] : ["AD", "AD"]);
      expect(
        await client.evaluate<boolean>(`!!document.querySelector('#profile a[href="https://gravatar.com"]')`),
      ).toBe(hasPhotoSource);
      expect(imageReads > 0).toBe(hasPhotoSource);
    }
  } finally {
    client.close();
    await fixture.close();
  }
}, 45_000);

test("appearance changes render in the built application with accessible controls", async () => {
  await page.goto(`${server.baseUrl}/app/admin/appearance`);
  await page.waitForSelector("#banner-title");
  await page.fill("#banner-title", "Maintenance notice");
  await page.fill("#banner-body", "<strong>Saved announcement</strong>");
  await expectNoA11yViolations(page);
  await page.evaluate(
    `Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Save announcement').click()`,
  );
  await page.waitForSelector('[aria-label="Site announcement"]');
  expect(
    await page.evaluate<string>(`document.querySelector('[aria-label="Site announcement"]').textContent`),
  ).toContain("Maintenance notice");
  expect(
    await page.evaluate<string>(
      `document.querySelector('[aria-label="Site announcement"] strong:last-child').textContent`,
    ),
  ).toBe("Saved announcement");
  await page.fill("#customization-footer", "Updated footer");
  await page.evaluate(
    `Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Save customization').click()`,
  );
  await page.waitForSelector("footer");
  // Saving invalidates the presentation cache without requiring a reload.
  await page.evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const check = () => {
      if (document.querySelector('footer')?.textContent.includes('Updated footer')) return resolve(true);
      if (Date.now() >= deadline) return reject(new Error('Footer did not update'));
      setTimeout(check, 25);
    };
    check();
  })`);
  await page.collectErrors();
  expect(page.pageErrors).toEqual([]);
}, 30_000);
