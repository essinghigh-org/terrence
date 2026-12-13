import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { preferredEncoding } from "./content-encoding";
import { staticCacheControl, staticMimeFor } from "./security-headers";

type Asset = Readonly<{
  file: Readonly<Blob>;
  gzip?: Readonly<Blob>;
  mime: string;
  cache: string;
  version: string;
}>;

// Elysia gives a Response's Vary precedence over the CORS hook's headers.
// Include both dimensions even on a cache revalidation.
const VARY = "Accept-Encoding, Origin";

type RequestHeaders = Readonly<{ get: (name: string) => string | null }>;

// Register only public, regular files present in the deployed build. A request
// can never turn into a filesystem path or access a compression sidecar. The
// app also runs without a frontend in backend-only development and tests.
export function frontendAssets(directory: string): (pathname: string, headers: RequestHeaders) => Response | undefined {
  const assets = new Map<string, Asset>();
  if (existsSync(directory)) {
    const paths = new Set(new Bun.Glob("**/*").scanSync({ cwd: directory, onlyFiles: true, followSymlinks: false }));
    for (const relative of paths) {
      const pathname = `/${relative}`;
      const mime = staticMimeFor(pathname);
      if (mime === undefined) continue;
      const path = join(directory, relative);
      const cache = staticCacheControl(pathname) ?? "no-cache";
      // Hashed bundles already carry a content version. Only small, stable
      // public files and the HTML shell need hashing when the app starts.
      const version = cache.endsWith("immutable") ? pathname : Bun.hash(readFileSync(path)).toString(16);
      const asset = {
        file: Bun.file(path),
        ...(paths.has(`${relative}.gz`) ? { gzip: Bun.file(`${path}.gz`) } : {}),
        mime,
        cache,
        version,
      };
      assets.set(pathname, asset);
      if (pathname.endsWith("/index.html")) {
        assets.set(pathname.slice(0, pathname.lastIndexOf("/")) || "/", asset);
      }
    }
  }

  return (pathname, headers): Response | undefined => {
    // Match Elysia's optional trailing slash for both SPA and file routes.
    const key = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
    const shell = key === "/login" || key === "/register" || key === "/app" || key.startsWith("/app/");
    const asset = assets.get(shell ? "/index.html" : key);
    if (asset === undefined) return undefined;
    // Without the slash the browser resolves the gallery's relative downloads at the site root.
    if (pathname === "/brand") return new Response(null, { status: 308, headers: { Location: "/brand/" } });
    return serveAsset(asset, headers);
  };
}

// The OpenAPI schema is part of the deployment and immutable until restart.
// Cache compact bytes on first use, without parsing it on each CLI/worker boot.
export function jsonAsset(path: string): (headers: RequestHeaders) => Response {
  let asset: Asset | undefined;
  return (headers): Response => {
    if (asset === undefined) {
      const compact = JSON.stringify(JSON.parse(readFileSync(path, "utf8")));
      asset = {
        file: new Blob([compact]),
        gzip: new Blob([Bun.gzipSync(compact)]),
        mime: "application/json; charset=utf-8",
        cache: "no-cache",
        version: Bun.hash(compact).toString(16),
      };
    }
    return serveAsset(asset, headers);
  };
}

function serveAsset(asset: Asset, headers: RequestHeaders): Response {
  const encoding = preferredEncoding(headers.get("accept-encoding"), asset.gzip !== undefined);
  if (encoding === null) {
    return new Response(null, { status: 406, headers: { Vary: VARY, "Cache-Control": "no-store" } });
  }

  const tag = `"${asset.version}-${encoding}"`;
  const common = { Vary: VARY, "Cache-Control": asset.cache, ETag: `W/${tag}` };
  const condition = headers.get("if-none-match");
  if (condition === "*" || condition?.split(",").some((part): boolean => part.trim().replace(/^W\//, "") === tag)) {
    return new Response(null, { status: 304, headers: common });
  }
  return new Response(encoding === "gzip" ? asset.gzip : asset.file, {
    headers: {
      ...common,
      "Content-Type": asset.mime,
      ...(encoding === "gzip" ? { "Content-Encoding": "gzip" } : {}),
    },
  });
}
