import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { renderBrandPng, verifyBrandIcons } from "./brand-icons";

const publicDir = resolve(import.meta.dir, "../public");
const brand = `${publicDir}/brand`;
const check = process.argv.includes("--check");

function publish(path: string, contents: string): void {
  if (check) {
    if (readFileSync(path, "utf8") !== contents)
      throw new Error(`Stale brand asset: ${path}. Run frontend/scripts/brand-assets.tsx.`);
  } else {
    writeFileSync(path, contents);
  }
}

// The only references the original vectors need are local clipping paths.
// Check the composed card as well, since IDs must be unique after embedding.
function checkedSvg(svg: string, label: string): string {
  if (/<(?:script|metadata|foreignObject|image)\b|\b(?:on\w+|href)\s*=|url\((?!#[\w-]+\))|@import/i.test(svg)) {
    throw new Error(`Unsafe external content in SVG: ${label}`);
  }
  const ids = [...svg.matchAll(/\bid="([^"]+)"/g)].map((match): string => match[1] ?? "");
  if (new Set(ids).size !== ids.length) throw new Error(`Duplicate SVG IDs: ${label}`);
  for (const ref of svg.matchAll(/url\(#([\w-]+)\)/g)) {
    if (!ids.includes(ref[1] ?? "")) throw new Error(`Missing local SVG reference: ${label}`);
  }
  return svg;
}

const readSvg = (path: string): string => checkedSvg(readFileSync(path, "utf8").trim(), path);
const mark = readSvg(`${brand}/mark.svg`);
const scene = readSvg(`${brand}/scene.svg`);
const wordmark = readSvg(`${brand}/wordmark.svg`);
readSvg(`${publicDir}/favicon.svg`);
for (const [name, ink] of Object.entries({ dark: "#FF9B87", mono: "#000000", white: "#FFFFFF" })) {
  publish(`${brand}/mark-${name}.svg`, mark.replace(/#EA472E/g, ink));
}
publish(
  `${brand}/scene-dark.svg`,
  scene
    .replace(/#FFF4E6/g, "#291F20")
    .replace(/#53291F/g, "#FFD0AB")
    .replace(/#FF764D/g, "#FF986D")
    .replace(/#A43725/g, "#D8583D"),
);

// Keep the server fallback independent of the application bundle and asset server.
const fallback = `${publicDir}/404.html`;
let html = readFileSync(fallback, "utf8");
for (const [label, svg] of Object.entries({ wordmark, scene })) {
  const start = `<!-- strata-${label} -->`;
  const end = `<!-- /strata-${label} -->`;
  const first = html.indexOf(start);
  const last = html.indexOf(end);
  if (first < 0 || last < first) throw new Error(`Missing 404 artwork markers for ${label}`);
  html = html.slice(0, first + start.length) + svg + html.slice(last);
}
publish(fallback, html);

const socialSvg = checkedSvg(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="640" viewBox="0 0 1280 640" fill="none">
  <title>Terrence — A home for your infrastructure</title>
  <desc>Run OpenTofu and Terraform on your own hardware. Review plans and keep state in one place.</desc>
  <rect width="1280" height="640" fill="#FFF4E6"/>
  <svg x="70" y="62" width="62" height="62">${mark}</svg>
  <g font-family="Fraunces, Georgia, serif" font-weight="620" fill="#53291F">
    <text x="148" y="109" font-size="46" letter-spacing="-2.76">Terrence</text>
    <g font-size="78" letter-spacing="-4.68">
      <text x="72" y="282">A home for your</text>
      <text x="72" y="364">infrastructure</text>
    </g>
  </g>
  <g font-family="DM Sans 9pt, DM Sans, sans-serif" font-size="24" fill="#714236">
    <text x="76" y="440">Run OpenTofu and Terraform on your own hardware.</text>
    <text x="76" y="477">Review plans and keep state in one place.</text>
  </g>
  <svg x="684" y="100" width="544" height="408">${scene}</svg>
</svg>`,
  "GitHub social preview",
);
const socialSource = `${brand}/github-social.svg`;
const socialPng = `${brand}/github-social.png`;
publish(socialSource, socialSvg);
// Pango needs the decompressed fonts. Isolate the font search path to avoid
// accidentally rasterizing the card with the host's substitution fonts.
const fonts = [
  `${publicDir}/fonts/fraunces-latin.woff2`,
  resolve(import.meta.dir, "../src/assets/dm-sans-latin.woff2"),
];
if (!check) {
  const dir = mkdtempSync(resolve(tmpdir(), "terrence-card-"));
  try {
    for (const [index, font] of fonts.entries()) {
      const file = `${dir}/${index}.woff2`;
      copyFileSync(font, file);
      execFileSync("woff2_decompress", [file]);
      rmSync(file);
    }
    const fontConfig = `${dir}/fonts.conf`;
    writeFileSync(
      fontConfig,
      '<fontconfig><dir prefix="relative">.</dir><cachedir prefix="relative">cache</cachedir></fontconfig>',
    );
    renderBrandPng(socialSource, socialPng, 1280, 640, { fontConfig });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const bytes = readFileSync(socialPng);
if (
  bytes.length < 24 ||
  bytes.length >= 1_000_000 ||
  bytes.readUInt32BE(0) !== 0x89504e47 ||
  bytes.readUInt32BE(16) !== 1280 ||
  bytes.readUInt32BE(20) !== 640
) {
  throw new Error("Invalid GitHub social PNG. Run frontend/scripts/brand-assets.tsx.");
}
const hashes = {
  sourceSha256: createHash("sha256").update(socialSvg).digest("hex"),
  fontsSha256: fonts.map((font): string => createHash("sha256").update(readFileSync(font)).digest("hex")),
  pngSha256: createHash("sha256").update(bytes).digest("hex"),
};
publish(`${brand}/github-social.manifest.json`, `${JSON.stringify(hashes, null, 2)}\n`);
if (check) verifyBrandIcons(publicDir);
