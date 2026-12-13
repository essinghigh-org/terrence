import { expect, test } from "bun:test";
import { render } from "@testing-library/react";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyBrandIcons } from "../scripts/brand-icons";
import { StrataContours, StrataLandscape, TerrenceLogo } from "../src/components/brand/Terrence";

const assets = join(import.meta.dir, "../public");
function svg(name: string): Document {
  const source = readFileSync(join(assets, name), "utf8");
  const doc = new window.DOMParser().parseFromString(source, "image/svg+xml");
  expect(doc.querySelector("parsererror, image, foreignObject, script, use")).toBeNull();
  const ids = [...doc.querySelectorAll("[id]")].map((node): string => node.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const [, id] of source.matchAll(/url\(#([\w-]+)\)/g)) expect(ids).toContain(id ?? "");
  return doc;
}

test("the live wordmark and landscape use the same art as the downloads", (): void => {
  const { container } = render(
    <>
      <TerrenceLogo />
      <StrataLandscape />
      <StrataContours />
    </>,
  );
  expect(container.textContent).toBe("Terrence");
  const images = [...container.querySelectorAll("img")];
  expect(images.map((image): string | null => image.getAttribute("src"))).toEqual([
    "/brand/mark.svg",
    "/brand/scene.svg",
  ]);
  for (const image of images) {
    expect(image.alt).toBe("");
    expect(image.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(image.width).toBeGreaterThan(0);
    expect(image.height).toBeGreaterThan(0);
  }
});

test("the compact tab icon has three waves and the full mark has four", (): void => {
  const tab = svg("favicon.svg");
  expect(tab.documentElement.getAttribute("viewBox")).toBe("0 0 16 16");
  expect(tab.querySelectorAll("path")).toHaveLength(3);
  const mark = svg("brand/mark.svg");
  expect(mark.querySelectorAll("path")).toHaveLength(4);
  expect(mark.documentElement.getAttribute("viewBox")).toBe("0 0 96 96");
  const paths = [...mark.querySelectorAll("path")].map((path): string | null => path.getAttribute("d"));
  const wordmark = svg("brand/wordmark.svg");
  expect([...wordmark.querySelectorAll("svg svg path")].map((path): string | null => path.getAttribute("d"))).toEqual(
    paths,
  );
  for (const [variant, ink] of Object.entries({ dark: "#FF9B87", mono: "#000000", white: "#FFFFFF" })) {
    const bands = [...svg(`brand/mark-${variant}.svg`).querySelectorAll("path")];
    expect(bands.map((p): string | null => p.getAttribute("d"))).toEqual(paths);
    for (const band of bands) expect(band.getAttribute("stroke")).toBe(ink);
  }
});

test("the landscape stays aligned across themes and the 404 works without asset requests", (): void => {
  const light = svg("brand/scene.svg");
  const dark = svg("brand/scene-dark.svg");
  const geometry = (doc: Document): (string | null)[] =>
    [...doc.querySelectorAll("path")].map((path): string | null => path.getAttribute("d"));
  expect(geometry(dark)).toEqual(geometry(light));
  // Clip the sun at the horizon so the actual theme shows through the waves.
  for (const scene of [light, dark]) {
    expect(scene.querySelector("circle")?.getAttribute("clip-path")).toBe("url(#sky)");
    expect(scene.querySelector("#sky path")).not.toBeNull();
    expect(scene.querySelector("path[fill]")).toBeNull();
  }
  const html = readFileSync(join(assets, "404.html"), "utf8");
  const fallback = new window.DOMParser().parseFromString(html, "text/html");
  expect(fallback.querySelector("script, img, link, [src]")).toBeNull();
  expect(fallback.querySelector('a[href="/app"]')).not.toBeNull();
  expect(fallback.querySelector('a[href="/app/docs"]')).not.toBeNull();
  expect(fallback.querySelector('a[href="/"] svg')).not.toBeNull();
  expect(fallback.querySelector("main svg")?.getAttribute("viewBox")).toBe(
    light.documentElement.getAttribute("viewBox"),
  );
});

test("the README and social card share the outlined wordmark and landscape at both aspect ratios", (): void => {
  const paths = (doc: Document, selector: string): (string | null)[] =>
    [...doc.querySelectorAll(selector)].map((node): string | null => node.getAttribute("d"));
  const lettering = paths(svg("brand/wordmark.svg"), ".word path");
  const light = svg("brand/banner.svg");
  const dark = svg("brand/banner-dark.svg");
  const social = svg("brand/github-social.svg");
  const contours = paths(light, 'g[stroke-width="5"] path');
  expect(contours.length).toBeGreaterThan(0);
  for (const art of [light, dark, social]) {
    expect(paths(art, ".word path")).toEqual(lettering);
    expect(paths(art, 'g[stroke-width="5"] path')).toEqual(contours);
    expect(art.querySelector("style")).toBeNull();
    expect(art.querySelector("circle[clip-path]")?.getAttribute("clip-path")).toBe("url(#sky)");
  }
  for (const banner of [light, dark]) {
    expect(banner.documentElement.getAttribute("viewBox")).toBe("0 0 1280 352");
    expect(banner.querySelector("text")).toBeNull();
  }
  expect(social.documentElement.getAttribute("viewBox")).toBe("0 0 1280 640");
  expect(social.querySelector("text")?.textContent).toContain("Terraform and OpenTofu");
});

test("each gallery download resolves to an actual asset", (): void => {
  const gallery = readFileSync(join(assets, "brand/index.html"), "utf8");
  const doc = new window.DOMParser().parseFromString(gallery, "text/html");
  const links = [...doc.querySelectorAll("a[download]")].map((node): string => node.getAttribute("href") ?? "");
  for (const file of [
    "mark.svg",
    "mark-mono.svg",
    "mark-white.svg",
    "wordmark.svg",
    "scene.svg",
    "scene-dark.svg",
    "banner.svg",
    "banner-dark.svg",
    "../favicon.svg",
    "github-social.png",
  ]) {
    expect(links).toContain(file);
  }
  for (const file of links) {
    expect(file).toMatch(/\.(?:png|svg)$/);
    expect(existsSync(join(assets, "brand", file))).toBeTrue();
  }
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
