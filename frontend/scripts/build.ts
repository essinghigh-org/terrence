import tailwind from "bun-plugin-tailwind";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const isDev = process.argv.includes("--development") || process.argv.includes("--mode=development");
const frontendDir = join(import.meta.dir, "..");
const outDir = join(frontendDir, "dist");
const publicDir = join(frontendDir, "public");

if (existsSync(outDir)) {
  rmSync(outDir, { recursive: true, force: true });
}
mkdirSync(outDir, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(frontendDir, "index.html")],
  outdir: outDir,
  target: "browser",
  publicPath: "/",
  minify: !isDev,
  define: { "process.env.NODE_ENV": JSON.stringify(isDev ? "development" : "production") },
  splitting: true,
  // Fold tiny shared icon and helper chunks into their importers. Without
  // this each route can issue dozens of additional requests on a cold visit.
  minChunkSize: 8192,
  plugins: [tailwind],
  metafile: true,
  sourcemap: isDev ? "inline" : "none",
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

// Copy unreferenced or directly expected public assets into dist
if (existsSync(publicDir)) {
  cpSync(publicDir, outDir, { recursive: true });
}

// Compress once, never on a request. Keep the original for clients without
// gzip support and for deployments serving dist from another web server.
if (!isDev) {
  for (const output of result.outputs) {
    if (output.size < 1024 || !/\.(?:js|css|html)$/.test(output.path)) continue;
    const compressed = Bun.gzipSync(await Bun.file(output.path).bytes(), { level: 9 });
    if (compressed.byteLength < output.size) await Bun.write(`${output.path}.gz`, compressed);
  }
}

console.log(
  `Frontend build completed successfully (${result.outputs.length} outputs, ${isDev ? "development" : "production"} mode).`,
);
