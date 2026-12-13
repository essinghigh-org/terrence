import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { createBrowser, type BrowserPage } from "./helpers/browser";
import { startTestServer, type TestServer } from "./helpers/server";
import { expectNoA11yViolations } from "./helpers/axe";
import { THEMES } from "../../src/lib/theme";

// Static CI gate: runs against a token-free static preview of the built frontend.
// Every theme is checked on public routes (/login, /register) to prevent contrast regressions.

let server: TestServer;
let page: BrowserPage;

beforeAll(async (): Promise<void> => {
  server = await startTestServer((path) =>
    path === "/api/v2/users/refresh" ? new Response(null, { status: 401 }) : undefined,
  );
  page = await createBrowser();
  await page.goto(server.baseUrl + "/404.html");
}, 25_000);

afterAll(async (): Promise<void> => {
  page?.close();
  await server?.close();
});

describe("public routes across themes", () => {
  for (const theme of THEMES) {
    for (const route of ["login", "register"]) {
      test(`${route} form is accessible in ${theme.id}`, async () => {
        await page.evaluate(`localStorage.setItem("terrence-theme",${JSON.stringify(theme.id)})`);
        await page.goto(`${server.baseUrl}/${route}`);
        await page.waitForSelector(`#${route}-username`);
        expect(await page.evaluate<string>("document.documentElement.dataset.theme")).toBe(theme.id);
        expect(new URL(page.url).pathname).toBe(`/${route}`);
        await expectNoA11yViolations(page);
      }, 15000);
    }
  }
});

test("standalone 404 stays accessible and fits a mobile viewport", async (): Promise<void> => {
  const mobile = await createBrowser({ width: 390, height: 844 });
  try {
    await mobile.goto(`${server.baseUrl}/404.html`);
    expect(await mobile.evaluate<string>("document.querySelector('h1')?.textContent")).toBe("Page not found");
    expect(await mobile.evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
    expect(await mobile.evaluate<number>("document.querySelectorAll('script').length")).toBe(0);
    await expectNoA11yViolations(mobile);
  } finally {
    mobile.close();
  }
}, 15000);

test("a nested URL loads the built manifest, tab icon and installation icons", async () => {
  await page.goto(server.baseUrl + "/app/account");
  await page.waitForSelector("#login-username");
  const result = await page.evaluate(`(async () => {
    const manifestUrl = document.querySelector('link[rel="manifest"]').href;
    const manifest = await (await fetch(manifestUrl)).json();
    const dimensions = async url => {
      const image = new Image();
      image.src = url;
      await image.decode();
      return image.naturalWidth + 'x' + image.naturalHeight;
    };
    const icons = await Promise.all(manifest.icons.map(async icon => {
      const size = await dimensions(new URL(icon.src, manifestUrl));
      if (size !== icon.sizes) throw new Error(icon.src + ' declares ' + icon.sizes + ', decoded ' + size);
      return (icon.purpose || 'any') + ' ' + size;
    }));
    await dimensions(document.querySelector('link[rel="icon"][type="image/svg+xml"]').href);
    return { display: manifest.display, icons, touch: await dimensions(document.querySelector('link[rel="apple-touch-icon"]').href) };
  })()`);
  expect(result).toEqual({
    display: "standalone",
    icons: expect.arrayContaining(["any 192x192", "any 512x512", "maskable 512x512"]),
    touch: "180x180",
  });
}, 15000);
