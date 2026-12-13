import { expect, test } from "bun:test";
import { render } from "@testing-library/react";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyBrandIcons } from "../scripts/brand-icons";
import { StrataLandscape, TerrenceLogo } from "../src/components/brand/Terrence";

const assets = join(import.meta.dir, "../public");

// The asset generator checks the derived SVGs against their source art.
// Here we verify what a visitor gets when opening or downloading them.
function page(name: string) {
  return new window.DOMParser().parseFromString(readFileSync(join(assets, name), "utf8"), "text/html");
}

test("gallery downloads match their labels and the artwork displayed in the app", () => {
  const gallery = page("brand/index.html");
  const base = new URL("https://terrence.test/brand/");
  const downloads = new Map<string, string>();
  for (const link of gallery.querySelectorAll("a[download]")) {
    const name = link.textContent.trim();
    const url = new URL(link.getAttribute("href") ?? "", base);
    expect(url.origin).toBe(base.origin);
    expect(url.pathname).toMatch(/\.(?:svg|png)$/);
    expect(readFileSync(join(assets, url.pathname)).length).toBeGreaterThan(0);
    expect(downloads.has(name)).toBe(false);
    downloads.set(name, url.pathname);
  }
  for (const [label, file] of Object.entries({
    "Download wordmark": "wordmark.svg",
    "Vermilion SVG": "mark.svg",
    "Coral SVG": "mark-dark.svg",
    "Black SVG": "mark-mono.svg",
    "White SVG": "mark-white.svg",
    "Light landscape SVG": "scene.svg",
    "Dark landscape SVG": "scene-dark.svg",
    "Light banner SVG": "banner.svg",
    "Dark banner SVG": "banner-dark.svg",
    "Favicon SVG": "../favicon.svg",
    "192px PNG": "../icons/icon-192.png",
    "512px PNG": "../icons/icon-512.png",
    "Download PNG": "github-social.png",
    "Download SVG": "github-social.svg",
  })) {
    expect(downloads.get(label), label).toBe(new URL(file, base).pathname);
  }
  const view = render(
    <>
      <TerrenceLogo />
      <StrataLandscape />
    </>,
  );
  expect(view.getByText("Terrence")).toBeTruthy();
  expect(view.queryByRole("img", { hidden: false })).toBeNull();
  expect(Array.from(view.container.querySelectorAll("img"), (image) => image.getAttribute("src"))).toEqual([
    downloads.get("Vermilion SVG") ?? null,
    downloads.get("Light landscape SVG") ?? null,
  ]);
});

test("the compact favicon uses three waves while the full mark uses four", () => {
  for (const [file, waves] of [
    ["favicon.svg", 3],
    ["brand/mark.svg", 4],
  ] as const) {
    const svg = new window.DOMParser().parseFromString(readFileSync(join(assets, file), "utf8"), "image/svg+xml");
    expect(svg.querySelectorAll("path")).toHaveLength(waves);
  }
});

test("the standalone 404 provides working recovery links without requesting assets", () => {
  const fallback = page("404.html");
  expect(fallback.querySelector("img, link, [src]")).toBeNull();
  const links = Array.from(fallback.links, (link) => link.getAttribute("href"));
  expect(links).toEqual(expect.arrayContaining(["/", "/app", "/app/docs"]));
});

test("a matching hash cannot hide a non-square install icon", (): void => {
  const root = mkdtempSync(join(tmpdir(), "terrence-icon-test-"));
  try {
    mkdirSync(join(root, "brand"));
    cpSync(join(assets, "brand/mark.svg"), join(root, "brand/mark.svg"));
    cpSync(join(assets, "icons"), join(root, "icons"), { recursive: true });
    verifyBrandIcons(root);
    const icon = join(root, "icons/icon-192.png");
    const manifest = join(root, "icons/brand-manifest.json");
    const bytes = readFileSync(icon);
    const original = createHash("sha256").update(bytes).digest("hex");
    bytes.writeUInt32BE(128, 20);
    writeFileSync(icon, bytes);
    writeFileSync(
      manifest,
      readFileSync(manifest, "utf8").replace(original, createHash("sha256").update(bytes).digest("hex")),
    );
    expect((): void => {
      verifyBrandIcons(root);
    }).toThrow("Invalid generated icon dimensions");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
