import { describe, expect, it } from "bun:test";
import {
  staticCacheControl,
  staticMimeFor,
  buildContentSecurityPolicy,
  shouldSendHsts,
} from "../../src/lib/security-headers";

describe("buildContentSecurityPolicy", (): void => {
  it("keeps img-src same-origin (avatars are proxied server-side)", (): void => {
    const csp = buildContentSecurityPolicy();
    const directives = csp.split("; ");
    expect(directives).toContain("script-src 'self'"); // exact, so a widened script-src fails
    expect(directives).toContain("base-uri 'none'");
    expect(directives).toContain("img-src 'self' data:");
    expect(csp).not.toContain("https://");
  });
});

describe("shouldSendHsts", (): void => {
  // Regression: 600cc9e
  it("requires HTTPS on the public origin or request regardless of unbound proxy headers", (): void => {
    const previous = process.env["PUBLIC_URL"];
    try {
      for (const origin of ["", "malformed", "http://example.test", " https://example.test "]) {
        process.env["PUBLIC_URL"] = origin;
        for (const scheme of ["http", "https"]) {
          for (const forwarded of ["http", "https"]) {
            const request = new Request(`${scheme}://127.0.0.1:3000/api/v2/ping`, {
              headers: { "X-Forwarded-Proto": forwarded },
            });
            expect(shouldSendHsts(request)).toBe(scheme === "https" || origin.trim().startsWith("https://"));
          }
        }
      }
    } finally {
      if (previous === undefined) delete process.env["PUBLIC_URL"];
      else process.env["PUBLIC_URL"] = previous;
    }
  });

  it("still recognizes a direct HTTPS request without PUBLIC_URL", (): void => {
    const previous = process.env["PUBLIC_URL"];
    delete process.env["PUBLIC_URL"];
    try {
      expect(shouldSendHsts(new Request("https://terraform.example.test/api/v2/ping"))).toBeTrue();
    } finally {
      if (previous !== undefined) process.env["PUBLIC_URL"] = previous;
    }
  });
});

describe("staticCacheControl", (): void => {
  it("marks hashed /assets files immutable for a year", (): void => {
    expect(staticCacheControl("/assets/index-DgdIUkJ9.css")).toBe("public, max-age=31536000, immutable");
    expect(staticCacheControl("/assets/index-Cpds-VMV.js")).toBe("public, max-age=31536000, immutable");
  });

  it("recognizes Bun root bundles and never infers public caching on API paths", () => {
    for (const name of ["chunk-192aa4w2.js", "chunk-1fvg1mb4.css", "dm-sans-ab12cd34.woff2", "favicon-8n0f9662.svg"]) {
      expect(staticCacheControl(`/${name}`)).toBe("public, max-age=31536000, immutable");
      expect(staticCacheControl(`/api/v2/${name}`)).toBeUndefined();
    }
    expect(staticCacheControl("/assets/site.css")).toBeUndefined();
  });

  it("serves favicon and icons with a short-lived public cache", (): void => {
    expect(staticCacheControl("/favicon.svg")).toContain("public, max-age=86400");
    expect(staticCacheControl("/icons/icon-512.png")).toContain("public, max-age=86400");
  });

  it("revalidates the manifest (no-cache)", (): void => {
    expect(staticCacheControl("/manifest.webmanifest")).toBe("no-cache");
  });

  it("never caches the SPA HTML so deploys pick up new hashed assets", (): void => {
    expect(staticCacheControl("/")).toBe("no-cache");
    expect(staticCacheControl("/login")).toBe("no-cache");
    expect(staticCacheControl("/register")).toBe("no-cache");
    expect(staticCacheControl("/app/workspaces")).toBe("no-cache");
  });

  it("leaves API and unknown paths to the default policy", (): void => {
    expect(staticCacheControl("/api/v2/ping")).toBeUndefined();
    expect(staticCacheControl("/api/state")).toBeUndefined();
  });
});

describe("staticMimeFor", (): void => {
  it.each([
    ["/index.html", "text/html; charset=utf-8", "text/html"],
    ["/assets/index-abc.js", "text/javascript; charset=utf-8", "text/javascript"],
    ["/assets/index.css", "text/css; charset=utf-8", "text/css"],
    ["/dm-sans-ab12cd34.woff2", "font/woff2", "font/woff2"],
    ["/manifest.webmanifest", "application/manifest+json; charset=utf-8", "application/manifest+json"],
    ["/favicon.svg", "image/svg+xml", "image/svg+xml"],
    ["/icons/icon-192.png", "image/png", "image/png"],
    ["/icons/apple-touch-icon.png", "image/png", "image/png"],
  ])("maps %s to %s", (_: string, expected: string, prefix: string): void => {
    expect(staticMimeFor(_)).toBe(expected);
    expect((staticMimeFor(_) ?? "").startsWith(prefix)).toBeTrue();
  });

  it("returns undefined for unknown/extension-less paths", (): void => {
    expect(staticMimeFor("/api/v2/ping")).toBeUndefined();
    expect(staticMimeFor("/manifest")).toBeUndefined();
  });
});
