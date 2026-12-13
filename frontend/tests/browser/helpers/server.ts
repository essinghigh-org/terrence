import { mockApi } from "./fixture";
import { isAbsolute, join, normalize, relative, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";

export type TestServer = {
  baseUrl: string;
  close: () => Promise<void>;
};

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

type ApiFixture = (pathname: string, request: Request) => Response | undefined | Promise<Response | undefined>;

export async function startTestServer(fixture?: ApiFixture): Promise<TestServer> {
  const distDir = resolve(import.meta.dir, "../../../dist");

  if (!existsSync(distDir) || !existsSync(join(distDir, "index.html"))) {
    const buildProc = Bun.spawn(["bun", "run", "build"], {
      cwd: resolve(import.meta.dir, "../../../"),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(buildProc.stdout).text(),
      new Response(buildProc.stderr).text(),
      buildProc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`Frontend build failed (exit ${String(exitCode)}):\n${stdout}\n${stderr}`);
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);

      if (url.pathname.startsWith("/api/")) {
        return (await fixture?.(url.pathname, req)) ?? mockApi(url.pathname, req);
      }

      let pathname: string;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        return new Response("Bad Request", { status: 400 });
      }

      if (pathname === "/") pathname = "/index.html";

      const normalized = normalize(pathname).replace(/^(\.\.[\/\\])+/, "");
      const filePath = resolve(distDir, "." + normalized);
      const rel = relative(distDir, filePath);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        return new Response("Forbidden", { status: 403 });
      }

      try {
        const content = readFileSync(filePath);
        const ext = pathname.slice(pathname.lastIndexOf("."));
        const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
        return new Response(content, {
          headers: {
            "content-type": contentType,
            "cache-control": "no-cache",
          },
        });
      } catch {
        // Fall through to SPA fallback
      }

      // Do not serve index.html for missing asset requests with file extensions
      if (/\.[a-zA-Z0-9]+$/.test(pathname)) {
        return new Response("Not Found", { status: 404 });
      }

      // SPA fallback to index.html
      try {
        const indexPath = join(distDir, "index.html");
        const content = readFileSync(indexPath, "utf8");
        return new Response(content, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      } catch {
        return new Response("Not Found", { status: 404 });
      }
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    close: async (): Promise<void> => {
      await server.stop(true);
    },
  };
}
