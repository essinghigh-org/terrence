import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { app } from "../../src/app";

describe("server-level error pages", () => {
  const request = (method: string, path: string): Promise<Response> =>
    app.handle(new Request(`http://localhost${path}`, { method }));

  it("returns a branded 404 page for unknown top-level paths", async () => {
    const res = await request("GET", "/meow");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Page not found");
    expect(html).toContain('aria-label="Terrence home"');
    expect(html).toContain('href="/app"');
    expect(html).toContain('href="/app/docs"');
    expect(html).not.toContain("<script");
  });

  it("returns a branded 404 page for unknown methods on unknown paths", async () => {
    const res = await request("POST", "/meow");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("Page not found");
  });

  it("returns a bare 404 for missing assets", async () => {
    const res = await request("GET", "/assets/not-a-real-hash.js");
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control") ?? "").not.toContain("immutable");
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe("Not Found");
  });

  it("keeps JSON 404s for unknown API paths", async () => {
    const res = await request("GET", "/api/v2/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/vnd.api+json");
    const body = (await res.json()) as { errors: { title: string; detail?: string }[] };
    expect(body.errors[0]?.title).toBe("Not Found");
    expect(body.errors[0]?.detail).toContain("hashicorp/tfe");
    expect(body.errors[0]?.detail).toContain("/app/docs/compatibility");
  });

  it("keeps optional trailing slashes and serves HTML for deep links containing file extensions", async () => {
    const present = existsSync(join(import.meta.dir, "../../../frontend/dist/index.html"));
    for (const url of ["/", "/app/workspaces/nope", "/app/demo.name/style.css", "/login/", "/register/", "/app/"]) {
      const res = await request("GET", url);
      expect(res.status).toBe(present ? 200 : 404);
      if (present) {
        expect(res.headers.get("content-type")).toContain("text/html");
        expect(res.headers.get("cache-control")).toBe("no-cache");
        expect(await res.text()).toContain('id="root"');
      }
    }
  });

  it("does not treat lookalike paths as app routes", async () => {
    const res = await request("GET", "/application");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("Page not found");
  });
});

describe("production frontend delivery", () => {
  const dist = join(import.meta.dir, "../../../frontend/dist");
  const built = existsSync(join(dist, "index.html.gz"));
  const get = (path: string, encoding: string, validator?: string): Promise<Response> =>
    app.handle(
      new Request(`http://localhost${path}`, {
        headers: {
          Origin: "https://example.test",
          "Accept-Encoding": encoding,
          ...(validator === undefined ? {} : { "If-None-Match": validator }),
        },
      }),
    );

  // CI builds the production site before running these tests. Local backend-only
  // or dev builds may have no production bundle.
  it.skipIf(!built && process.env["CI"] === undefined)(
    "canonicalizes the gallery URL so relative downloads resolve under /brand/",
    async () => {
      const redirect = await get("/brand", "identity");
      expect(redirect.status).toBe(308);
      expect(redirect.headers.get("location")).toBe("/brand/");
      const gallery = new URL(redirect.headers.get("location")!, "http://localhost");
      const response = await get(gallery.pathname, "identity");
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('href="mark.svg"');
      const mark = await get(new URL("mark.svg", gallery).pathname, "identity");
      expect(mark.status).toBe(200);
      expect(mark.headers.get("content-type")).toBe("image/svg+xml");
    },
  );

  it.skipIf(!built && process.env["CI"] === undefined)(
    "serves safe, revalidatable variants of the real shell and entry assets",
    async () => {
      const shell = await get("/login", "identity");
      const urls = [...(await shell.text()).matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css))"/g)].map(
        (match) => match[1]!,
      );
      expect(urls.length).toBeGreaterThanOrEqual(2);
      for (const url of ["/login", ...urls]) {
        const plain = await get(url, "gzip;q=0,*");
        const encoded = await get(url, "br, gzip");
        expect(plain.status).toBe(200);
        expect(plain.headers.has("content-encoding")).toBeFalse();
        expect(encoded.headers.get("content-encoding")).toBe("gzip");
        expect(encoded.headers.get("content-type")).toBe(plain.headers.get("content-type"));
        expect(encoded.headers.get("x-content-type-options")).toBe("nosniff");
        expect(encoded.headers.get("vary")).toContain("Accept-Encoding");
        expect(encoded.headers.get("vary")).toContain("Origin");
        expect(encoded.headers.get("cache-control")).toContain(url === "/login" ? "no-cache" : "immutable");

        const compressed = await encoded.bytes();
        const raw = await plain.bytes();
        expect(compressed.byteLength).toBeLessThan(raw.byteLength);
        expect(Bun.gunzipSync(compressed)).toEqual(raw);

        const tag = encoded.headers.get("etag");
        expect(tag).toBeTruthy();
        expect(tag).not.toBe(plain.headers.get("etag"));
        const hit = await get(url, "gzip", `"other", ${tag}`);
        expect(hit.status).toBe(304);
        expect(hit.headers.get("etag")).toBe(tag);
        expect((await hit.bytes()).byteLength).toBe(0);
        expect((await get(url, "identity", tag!)).status).toBe(200);
      }
      expect((await get("/index.html.gz", "gzip")).status).toBe(404);
      expect((await get("/login", "*;q=0")).status).toBe(406);
    },
  );
});
