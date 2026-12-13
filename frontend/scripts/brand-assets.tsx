import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import {
  Terrence,
  terrenceInk,
  TerrenceLogo,
  terrencePoses,
  type TerrencePose,
  type TerrenceSurface,
  type TerrenceDetail,
} from "../src/components/brand/Terrence";
import { renderBrandPng, verifyBrandIcons } from "./brand-icons";

// Export the component's exact geometry so downloadable art never drifts.
const publicDir = resolve(import.meta.dir, "../public");
const check = process.argv.includes("--check");
if (!check) mkdirSync(`${publicDir}/brand`, { recursive: true });

function publish(path: string, contents: string): void {
  if (check) {
    if (readFileSync(path, "utf8") !== contents)
      throw new Error(`Stale brand asset: ${path}. Run frontend/scripts/brand-assets.tsx.`);
  } else {
    writeFileSync(path, contents);
  }
}

function assertSafeSvg(svg: string, label: string): void {
  if (/<script\b|<metadata\b|(?:xlink:)?href\s*=|url\(/i.test(svg)) {
    throw new Error(`Unsafe external content in generated SVG: ${label}`);
  }
  const ids = [...svg.matchAll(/\bid="([^"]+)"/g)].map((match): string => match[1] ?? "");
  if (new Set(ids).size !== ids.length) throw new Error(`Duplicate SVG IDs in generated asset: ${label}`);
}

function poseSvg(
  pose: TerrencePose,
  surface: TerrenceSurface = "transparent",
  detail: TerrenceDetail = "full",
  animated = false,
): string {
  const svg = renderToStaticMarkup(
    <Terrence pose={pose} surface={surface} detail={detail} animated={animated} />,
  ).replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" ');
  assertSafeSvg(svg, pose);
  return svg;
}

function logoSvg(): string {
  const logo = /<svg[\s\S]*<\/svg>/.exec(renderToStaticMarkup(<TerrenceLogo />))?.[0];
  if (logo === undefined) throw new Error("Logo SVG is missing");
  const svg = logo.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" ');
  assertSafeSvg(svg, "favicon");
  return svg;
}

const captions: Record<TerrencePose, readonly [string, string]> = {
  welcome: ["Welcome", "Greet first-time visitors. Point them to the first thing they can do here."],
  empty: [
    "No workspaces yet",
    "Explain what a workspace holds and how to create one. Keep filtered search results text-only.",
  ],
  healthy: ["No changes", "Use the check when a completed plan confirms there are no changes."],
  failed: ["Plan failed", "Tell people where to find the failing step and how to retry."],
  lost: ["Page not found", "Offer a way back to a familiar page, such as the dashboard or the docs."],
  maintenance: ["Maintenance", "Include the affected services, the maintenance window and its time zone."],
  guide: ["Docs and tutorials", "Use the open book to introduce a guide or a short set of steps."],
  blocked: ["Access blocked", "Explain which permission is missing and who can help."],
  interrupted: [
    "Connection interrupted",
    "Offer a way to reconnect when the page cannot load. Keep brief interruptions quiet.",
  ],
  ecosystem: [
    "Terraform and OpenTofu",
    "The engine marks orbit Terrence on the sign-in page and in the project README.",
  ],
};
const logo = logoSvg();

for (const pose of terrencePoses) publish(`${publicDir}/brand/terrence-${pose}.svg`, poseSvg(pose));
publish(`${publicDir}/favicon.svg`, logo);

// Social cards are opaque, 2:1, and self-contained. The PNG preserves the exact
// lettering on hosts without the display font; CI verifies it without fonts or
// a rasterizer, just as it does the application icons.
const socialSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="640" viewBox="0 0 1280 640" fill="none">
  <title>Terrence — A home for your infrastructure</title>
  <desc>A self-hosted Terraform and OpenTofu run platform. The engine logos orbit Terrence.</desc>
  <rect width="1280" height="640" fill="#EDF3FF"/>
  <svg x="72" y="58" width="52" height="52">${logo}</svg>
  <text x="142" y="99" font-family="Trebuchet MS, sans-serif" font-size="48" font-weight="700" letter-spacing="-2" fill="${terrenceInk}">terrence<tspan fill="#386BD6">.</tspan></text>
  <g font-family="Trebuchet MS, sans-serif" font-size="80" font-weight="700" letter-spacing="-3" fill="${terrenceInk}">
    <text x="72" y="251">A home for your</text>
    <text x="72" y="337">infrastructure</text>
  </g>
  <g font-family="Noto Sans, sans-serif" font-size="25" fill="#536785">
    <text x="76" y="402">Run OpenTofu and Terraform on your own hardware.</text>
    <text x="76" y="439">Review plans and keep state in one place.</text>
  </g>
  <svg x="692" y="70" width="550" height="482">${poseSvg("ecosystem")}</svg>
  <path d="M76 536h1128" stroke="#C9D9F2" stroke-width="2"/>
  <g font-family="Noto Sans, sans-serif" font-size="19" fill="#536785">
    <text x="76" y="583">Plan · Apply · State · Policy</text>
    <text x="1204" y="583" text-anchor="end">github.com/essinghigh-org/terrence</text>
  </g>
</svg>`;
assertSafeSvg(socialSvg, "GitHub social preview");
publish(`${publicDir}/brand/github-social.svg`, socialSvg);
const socialPng = `${publicDir}/brand/github-social.png`;
const socialManifest = `${publicDir}/brand/github-social.manifest.json`;
const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
if (!check) {
  renderBrandPng(`${publicDir}/brand/github-social.svg`, socialPng, 1280, 640);
  publish(
    socialManifest,
    `${JSON.stringify({ sourceSha256: sha256(socialSvg), pngSha256: createHash("sha256").update(readFileSync(socialPng)).digest("hex") }, null, 2)}\n`,
  );
} else {
  const manifest = JSON.parse(readFileSync(socialManifest, "utf8")) as { sourceSha256?: string; pngSha256?: string };
  const bytes = readFileSync(socialPng);
  if (
    manifest.sourceSha256 !== sha256(socialSvg) ||
    manifest.pngSha256 !== createHash("sha256").update(bytes).digest("hex") ||
    bytes.length < 24 ||
    bytes.length >= 1_000_000 ||
    bytes.readUInt32BE(0) !== 0x89504e47 ||
    bytes.readUInt32BE(16) !== 1280 ||
    bytes.readUInt32BE(20) !== 640
  ) {
    throw new Error("Stale or invalid GitHub social PNG. Run frontend/scripts/brand-assets.tsx.");
  }
}

// Keep one copy of the small transparent geometry per pose. Local references
// stay in this HTML sheet. Downloadable SVGs are self-contained.
function poseCard(pose: TerrencePose): string {
  const [title, description] = captions[pose];
  const id = `small-${pose}`;
  const small = poseSvg(pose, "transparent", "small").replace("<svg ", `<svg id="${id}" `);
  const reuse = `<svg aria-hidden="true" class="terrence-mascot"><use href="#${id}"/></svg>`;
  const asset = `terrence-${pose}.svg`;
  return `
    <section class="pose-card" data-pose="${pose}">
      <h2>${title}</h2>
      <div class="fixture-row">
        <figure class="fixture"><div class="art-frame size-96">${small}</div><figcaption>96px</figcaption></figure>
        <figure class="fixture"><div class="art-frame size-128">${reuse}</div><figcaption>128px</figcaption></figure>
        <figure class="fixture"><img class="art-frame size-176 terrence-mascot" src="${asset}" loading="lazy" alt=""><figcaption>176px</figcaption></figure>
      </div>
      <div class="fixture-row surface-dark">
        <figure class="fixture"><div class="art-frame size-128">${reuse}</div><figcaption>128px · transparent</figcaption></figure>
        <figure class="fixture"><div class="art-frame size-128">${poseSvg(pose, "paper", "small")}</div><figcaption>128px · paper</figcaption></figure>
      </div>
      <p class="fixture-copy">${description}</p>
      <a href="${asset}" download>Download ${pose} SVG</a>
    </section>`;
}

const gallery = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Terrence · Visual language</title>
<style>
*{box-sizing:border-box}
:root{color-scheme:light dark}
body{margin:0;background:#edf3ff;color:${terrenceInk};font:15px/1.6 system-ui,sans-serif}
main{max-width:1240px;margin:auto;padding:40px 24px 64px}
header{display:flex;gap:20px;align-items:center;margin-bottom:32px}
header svg{width:56px;height:56px}
h1{margin:0;font:700 32px/1.2 'Trebuchet MS',sans-serif;letter-spacing:-1px}
h2{margin:0;font:700 19px/1.25 'Trebuchet MS',sans-serif}
p{margin:8px 0;color:#536785}
.intro{max-width:760px;margin-bottom:28px}
.poses{display:grid;grid-template-columns:repeat(auto-fit,minmax(440px,1fr));gap:18px}
.pose-card{min-width:0;padding:20px;background:#fff;border:1px solid #c9d9f2;border-radius:16px}
.pose-card a{display:inline-flex;align-items:center;min-height:44px;font-size:14px}
.fixture-row{display:flex;flex-wrap:wrap;align-items:end;gap:12px;margin-top:16px}
.fixture{display:grid;justify-items:center;gap:5px;margin:0}
.fixture figcaption{font:12px/1.2 ui-monospace,monospace;color:#536785}
.art-frame{display:grid;place-items:center;border-radius:12px;background:#fff;overflow:hidden}
.art-frame svg{display:block;width:100%;height:100%}
.size-96{width:96px;height:84px}.size-128{width:128px;height:112px}.size-176{width:176px;height:154px}
.surface-dark{padding:10px;background:#1b2639;border-radius:12px}
.surface-dark .art-frame{background:#1b2639}
.surface-dark figcaption{color:#b8c9e2}
.fixture-copy{max-width:36rem;margin:16px 0 0;font-size:13px}
.logo-fixtures{display:flex;flex-wrap:wrap;align-items:end;gap:16px;margin-top:16px}
.logo-fixture{display:grid;gap:5px;justify-items:center}.logo-fixture svg{display:block}
.logo-16 svg{width:16px;height:16px}.logo-24 svg{width:24px;height:24px}.logo-32 svg{width:32px;height:32px}.logo-40 svg{width:40px;height:40px}
.motion-fixture{display:flex;gap:16px;align-items:center;margin-top:16px;padding:16px;background:#fff;border:1px solid #c9d9f2;border-radius:12px}
.motion-fixture svg{width:96px;height:84px}
a{color:#234f95;text-underline-offset:4px}a:focus-visible{outline:2px solid currentColor;outline-offset:4px}
footer{margin-top:28px;max-width:760px;overflow-wrap:anywhere}
.motion-fixture:hover .terrence-wave,.motion-fixture:focus-within .terrence-wave{animation:wave 1.4s ease-in-out;transform-origin:226px 165px}
@keyframes wave{0%,100%{transform:rotate(0)}20%,60%{transform:rotate(-5deg)}40%,80%{transform:rotate(9deg)}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
@media (max-width:640px){main{padding:28px 16px 48px}.poses{grid-template-columns:1fr}.pose-card{padding:16px}.intro{font-size:14px}.motion-fixture{align-items:flex-start;flex-direction:column}}
@media (prefers-color-scheme:dark){body{background:#171f2e;color:#edf3ff}.pose-card,.motion-fixture{background:#202b3e;border-color:#415775}.surface-dark .art-frame{background:#1b2639}p,.fixture figcaption{color:#b8c9e2}a{color:#b5d1ff}}
@media (forced-colors:active){.terrence-mascot{display:none}.art-frame{border:1px solid CanvasText}}
</style>
<main>
  <header>${logo}<div><h1>terrence.</h1><p>Illustrations and logos</p></div></header>
  <p class="intro">Use the simplified illustrations at 128px or smaller. Pair each pose with a clear next step, even when long adjacent explanation text wraps on a phone.</p>
  <div class="poses">${terrencePoses.map(poseCard).join("")}</div>
  <section class="pose-card" aria-labelledby="social-preview-title" style="margin-top:18px">
    <h2 id="social-preview-title">GitHub social preview</h2>
    <img src="github-social.png?v=${sha256(socialSvg).slice(0, 12)}" loading="lazy" width="1280" height="640" alt="Terrence. A home for your infrastructure. Run OpenTofu and Terraform on your own hardware." style="display:block;width:100%;height:auto;margin-top:20px;border-radius:8px">
    <p><a href="github-social.png" download>Download PNG · 1280 × 640</a> · <a href="github-social.svg">Editable SVG</a></p>
  </section>
  <section class="pose-card" aria-labelledby="logo-fixtures-title">
    <h2 id="logo-fixtures-title">Logo and motion</h2>
    <div class="logo-fixtures">${[16, 24, 32, 40].map((size): string => `<figure class="logo-fixture logo-${size}">${logo}<figcaption>${size}px</figcaption></figure>`).join("")}</div>
    <div class="motion-fixture">${poseSvg("welcome", "transparent", "full", true)}<div><strong>Opt-in motion</strong><p>Hover or focus the link to see the wave. Reduced motion keeps Terrence still.</p><a href="../favicon.svg" download>Download the logo</a></div></div>
  </section>
  <footer><p>Ink ${terrenceInk} · Blue #75A8FF · Paper #EDF3FF · Apricot #FFB58C</p><p>Edit <code>frontend/src/components/brand/Terrence.tsx</code> and regenerate the assets together.</p></footer>
</main>
</html>`;
publish(`${publicDir}/brand/index.html`, gallery);

// Keep the no-JavaScript server fallback self-contained and on-model.
const fallback = `${publicDir}/404.html`;
publish(
  fallback,
  readFileSync(fallback, "utf8")
    .replace(
      /<!-- terrence-lost -->[\s\S]*?<!-- \/terrence-lost -->/,
      `<!-- terrence-lost -->${poseSvg("lost")}<!-- /terrence-lost -->`,
    )
    .replace(
      /<!-- terrence-logo -->[\s\S]*?<!-- \/terrence-logo -->/,
      `<!-- terrence-logo -->${logo}<!-- /terrence-logo -->`,
    ),
);

if (check) verifyBrandIcons(publicDir);
