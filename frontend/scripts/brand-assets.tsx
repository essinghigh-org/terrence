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

const bannerColors = {
  light: {
    paper: "#FFF4E6",
    ink: "#53291F",
    mark: "#EA472E",
    sunrise: "#FF8549",
    contours: ["#ED6027", "#D03B1E", "#853523"],
  },
  dark: {
    paper: "#211816",
    ink: "#FFF4E6",
    mark: "#FF9B87",
    sunrise: "#FF8E53",
    contours: ["#FFAE73", "#FA633A", "#AC3926"],
  },
} as const;

// Each line recedes at a slightly different rate, like the hills in scene.svg.
// The top contour also clips the sun, leaving a sliver of sky along the ridge.
function ridge(n: number): string {
  return `M-20 ${269 + 14 * n}C143 ${224 + 13 * n} 260 ${244 + 12 * n} 380 ${264 + 13 * n}S623 ${304 + 13 * n} 710 ${234 + 12 * n}S888 ${145 + 13 * n} 1015 ${178 + 13 * n}S1190 ${188 + 11 * n} 1300 ${112 + 13 * n}`;
}

function bird(x: number, y: number, scale: number): string {
  return `<path d="M-21 2Q-10 -6 0 4Q8 -6 21 -2" transform="translate(${x} ${y}) scale(${scale})"/>`;
}

const artwork = {
  banner: {
    height: 352,
    radius: 22,
    word: 'x="84" y="51" width="646" height="155"',
    sun: 'cx="1023" cy="152" r="106"',
    birds: bird(835, 94, 0.9) + bird(876, 69, 0.65) + bird(1165, 60, 0.75),
    hills: "translate(0 0)",
    caption: "",
  },
  social: {
    height: 640,
    radius: 0,
    word: 'x="84" y="103" width="736" height="176"',
    sun: 'cx="1045" cy="313" r="152"',
    birds: bird(919, 101, 1.05) + bird(871, 141, 0.7) + bird(1166, 98, 0.85),
    hills: "translate(0 105) scale(1 1.52)",
    caption:
      '<text x="90" y="329" fill="#EFCEB3" font-size="41.5" font-weight="500" font-family="DM Sans 9pt, DM Sans, sans-serif" letter-spacing="-.9">Self-hosted Terraform and OpenTofu</text>',
  },
} as const;

function panorama(format: keyof typeof artwork, theme: keyof typeof bannerColors): string {
  const { paper, ink, mark: accent, sunrise, contours } = bannerColors[theme];
  const { height, radius, word, sun, birds, hills, caption } = artwork[format];
  // Fix both inks to the artwork's background, regardless of the reader's theme.
  const lettering = wordmark
    .replace(/<style>.*?<\/style>\s*/s, "")
    .replaceAll("#53291F", ink)
    .replaceAll("#EA472E", accent)
    .replace("<svg ", `<svg ${word} `);
  const lines = Array.from({ length: 20 }, (_, i): string => {
    const stroke = contours[Math.floor(i / 5)] ?? contours[2];
    return `<path stroke="${stroke}" d="${ridge(i)}"/>`;
  });
  return checkedSvg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="${height}" viewBox="0 0 1280 ${height}" fill="none">
  <title>Terrence</title>
  <defs>
    <clipPath id="frame"><rect width="1280" height="${height}" rx="${radius}"/></clipPath>
    <linearGradient id="light" x2="0" y2="1"><stop stop-color="${sunrise}"/><stop offset="1" stop-color="#EF4427"/></linearGradient>
    <clipPath id="sky"><path d="${ridge(0)}V-80H-20Z" transform="${hills} translate(0 -6)"/></clipPath>
  </defs>
  <g clip-path="url(#frame)">
    <rect width="1280" height="${height}" fill="${paper}"/>
    <circle ${sun} fill="url(#light)" clip-path="url(#sky)"/>
    ${lettering}${caption}
    <g stroke="${ink}" stroke-width="3.8">${birds}</g>
    <g stroke-width="5" transform="${hills}">${lines.join("\n")}</g>
  </g>
</svg>\n`,
    `${theme} ${format}`,
  );
}

publish(`${brand}/banner.svg`, panorama("banner", "light"));
publish(`${brand}/banner-dark.svg`, panorama("banner", "dark"));
const socialSvg = panorama("social", "dark");
const socialSource = `${brand}/github-social.svg`;
const socialPng = `${brand}/github-social.png`;
publish(socialSource, socialSvg);
// Pango needs the decompressed fonts. Isolate the font search path to avoid
// accidentally rasterizing the card with the host's substitution fonts.
const fonts = [resolve(import.meta.dir, "../src/assets/dm-sans-latin.woff2")];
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
