import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const publicDir = resolve(import.meta.dir, "../public");
const manifestName = "brand-manifest.json";

const iconSpecs = [
  { name: "icon-192.png", size: 192 },
  { name: "icon-512.png", size: 512 },
  { name: "apple-touch-icon.png", size: 180 },
  { name: "maskable-512.png", size: 512 },
] as const;

type IconManifest = Readonly<{
  version: 1;
  sourceSha256: string;
  icons: Readonly<Record<string, Readonly<{ size: number; sha256: string }>>>;
}>;

// eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- crypto.update requires a typed-array view; it does not modify the bytes
function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function iconHash(path: string, size: number): string {
  const bytes = readFileSync(path);
  if (
    bytes.length < 24 ||
    bytes.readUInt32BE(0) !== 0x89504e47 ||
    bytes.readUInt32BE(4) !== 0x0d0a1a0a ||
    bytes.toString("ascii", 12, 16) !== "IHDR"
  ) {
    throw new Error(`Invalid PNG header: ${path}`);
  }
  if (bytes.readUInt32BE(16) !== size || bytes.readUInt32BE(20) !== size) {
    throw new Error(`Invalid generated icon dimensions: ${path}`);
  }
  return sha256(bytes);
}

function readManifest(path: string): IconManifest {
  if (!existsSync(path)) throw new Error(`Missing generated icon manifest: ${path}`);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<IconManifest>;
  if (parsed.version !== 1 || typeof parsed.sourceSha256 !== "string" || parsed.icons === undefined) {
    throw new Error(`Invalid generated icon manifest: ${path}`);
  }
  return parsed as IconManifest;
}

export function verifyBrandIcons(root = publicDir): void {
  const markPath = join(root, "brand", "mark.svg");
  const manifest = readManifest(join(root, "icons", manifestName));
  const sourceHash = sha256(readFileSync(markPath));
  if (manifest.sourceSha256 !== sourceHash) {
    throw new Error(`Stale generated icons: ${markPath} changed. Run frontend/scripts/brand-icons.ts.`);
  }
  for (const spec of iconSpecs) {
    const path = join(root, "icons", spec.name);
    const recorded = manifest.icons[spec.name];
    if (recorded?.size !== spec.size) {
      throw new Error(`Invalid generated icon dimensions: ${path}`);
    }
    const actualHash = iconHash(path, spec.size);
    if (recorded.sha256 !== actualHash)
      throw new Error(`Stale generated icon: ${path}. Run frontend/scripts/brand-icons.ts.`);
  }
}

// The PNG Sub filter compresses the long, flat runs of color in this artwork.
// Strip timestamps to make repeated exports byte-for-byte reproducible.
export function renderBrandPng(
  source: string,
  output: string,
  width: number,
  height: number,
  { maskSize, fontConfig }: Readonly<{ maskSize?: number; fontConfig?: string }> = {},
): void {
  const input = execFileSync(
    "rsvg-convert",
    ["-w", String(width), "-h", String(height), resolve(source)],
    fontConfig === undefined ? {} : { cwd: dirname(fontConfig), env: { ...process.env, FONTCONFIG_FILE: fontConfig } },
  );
  const layers =
    maskSize === undefined
      ? ["png:-"]
      : ["-size", `${maskSize}x${maskSize}`, "xc:#FFF4E6", "png:-", "-gravity", "center", "-composite"];
  execFileSync(
    "magick",
    [
      ...layers,
      "-strip",
      "-depth",
      "8",
      "-define",
      "png:compression-level=9",
      "-define",
      "png:compression-filter=1",
      output,
    ],
    { input },
  );
}

export function generateBrandIcons(root = publicDir): void {
  const source = join(root, "brand", "mark.svg");
  const outputDir = join(root, "icons");
  const icons = Object.fromEntries(
    iconSpecs.map(({ name, size }): [string, { size: number; sha256: string }] => {
      const path = join(outputDir, name);
      if (name === "maskable-512.png") renderBrandPng(source, path, 360, 360, { maskSize: size });
      else if (name === "apple-touch-icon.png") renderBrandPng(source, path, 144, 144, { maskSize: size });
      else renderBrandPng(source, path, size, size);
      return [name, { size, sha256: iconHash(path, size) }];
    }),
  );
  const manifest: IconManifest = { version: 1, sourceSha256: sha256(readFileSync(source)), icons };
  writeFileSync(join(outputDir, manifestName), `${JSON.stringify(manifest, null, 2)}\n`);
}

if (import.meta.main) {
  if (process.argv.includes("--check")) verifyBrandIcons();
  else generateBrandIcons();
}
