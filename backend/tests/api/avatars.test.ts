import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import * as fc from "fast-check";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { users } from "../../src/db/schema";
import { AvatarService } from "../../src/lib/avatars";
import { cleanupSeed, persistSeed, seedOrg } from "./compat_contract_helpers";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="1" height="1"/></svg>';
const previousOrigin = process.env["GITHUB_APP_HTTP_URL"];
let origin: string;
let upstream: Bun.Server<undefined>;
let client: Bun.Server<undefined>;
let reads = 0;

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      reads++;
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/avatar.svg") {
        return new Response((searchParams.get("prefix") ?? "") + SVG, { headers: { "content-type": "image/svg+xml" } });
      }
      if (pathname === "/text.txt") return new Response("not an image", { headers: { "content-type": "text/plain" } });
      return new Response(pathname === "/fake.png" ? "not real image bytes" : PNG, {
        headers: { "content-type": "image/png" },
      });
    },
  });
  origin = upstream.url.origin;
  process.env["GITHUB_APP_HTTP_URL"] = origin;
  await app.modules;
  client = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
});

afterAll(async () => {
  await client?.stop(true);
  await upstream?.stop(true);
  if (previousOrigin === undefined) delete process.env["GITHUB_APP_HTTP_URL"];
  else process.env["GITHUB_APP_HTTP_URL"] = previousOrigin;
});

const get = (path: string, headers: HeadersInit = {}) => fetch(new URL(path, client.url), { headers });
const source = (path: string, provider = "github-app") => AvatarService.resolveVcsUrl(provider, origin + path)!;

async function expectImage(path: string, res: Response, type: string): Promise<Buffer> {
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe(type);
  const bytes = Buffer.from(await res.arrayBuffer());
  expect(bytes.length).toBeGreaterThan(0);
  const etag = '"' + createHash("sha256").update(bytes).digest("hex") + '"';
  const cached = await get(path, { "If-None-Match": etag });
  expect(cached.status).toBe(304);
  expect(await cached.text()).toBe("");
  for (const response of [res, cached]) {
    expect(response.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(response.headers.get("etag")).toBe(etag);
  }
  return bytes;
}

describe("avatar proxy over HTTP", () => {
  it("renders a local default offline and agrees on the same photo in account and admin views", async () => {
    const seed = seedOrg("avatar");
    await persistSeed(seed);
    try {
      const avatar = async (url: string): Promise<string> => {
        const response = await get(url, { authorization: "Bearer " + seed.token });
        expect(response.status).toBe(200);
        const path = (await response.json()).data.attributes["avatar-url"];
        expect(path).toMatch(/^\/api\/v2\/avatars\/[0-9a-f]{64}$/);
        return path;
      };
      const account = "/api/v2/account/details";
      const path = await avatar(account);
      const image = await expectImage(path, await get(path), "image/svg+xml");
      expect(image.toString()).toContain("<svg");
      expect(await AvatarService.readMeta(path.split("/").at(-1)!)).toBeNull();
      await db.update(users).set({ isSiteAdmin: true, email: "alice@example.com" }).where(eq(users.id, seed.userId));
      const photo = await avatar(account);
      expect(photo).not.toBe(path);
      expect(await avatar("/api/v2/admin/users/" + seed.userId)).toBe(photo);
    } finally {
      await cleanupSeed(seed);
    }
  });

  it("shares one upstream read across simultaneous images and conditional requests", async () => {
    const path = source("/avatar.png");
    const before = reads;
    const images = await Promise.all(Array.from({ length: 8 }, () => get(path)));
    expect(await expectImage(path, images[0]!, "image/png")).toEqual(PNG);
    for (const res of images.slice(1)) expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);
    expect(reads - before).toBe(1);
  });

  // Regression: 0bd6a7e 7dfaeaf
  it("serves SVG avatars as inert attachments even with an XML declaration or leading whitespace", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.integer({ min: 0, max: 64 }), async (withXml, padding) => {
        const prefix = (withXml ? '<?xml version="1.0"?>' : "") + " ".repeat(padding);
        const res = await get(source("/avatar.svg?prefix=" + encodeURIComponent(prefix)));
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("image/svg+xml");
        expect(res.headers.get("content-disposition")).toBe('attachment; filename="avatar.svg"');
        const csp = res.headers.get("content-security-policy") ?? "";
        for (const rule of ["default-src 'none'", "script-src 'none'", "sandbox"]) expect(csp).toContain(rule);
        expect(await res.text()).toBe(prefix + SVG);
      }),
      {
        seed: 561,
        numRuns: 12,
        examples: [
          [false, 0],
          [true, 0],
        ],
      },
    );
  });

  it("never contacts a private origin for an unknown key or an unrelated integration", async () => {
    const before = reads;
    for (const key of ["bad", "f".repeat(64)]) expect((await get("/api/v2/avatars/" + key)).status).toBe(404);
    for (const provider of ["vcs", "user-gravatar"]) {
      expect((await get(source("/blocked", provider))).status).toBe(422);
    }
    const wrongPort = AvatarService.resolveVcsUrl("github-app", client.url.origin + "/wrong-origin")!;
    expect((await get(wrongPort)).status).toBe(422);
    expect(reads).toBe(before);
  });

  it("rejects non-image and mislabeled bytes and backs off a failing source", async () => {
    const before = reads;
    for (const path of [source("/text.txt"), source("/fake.png")]) {
      expect((await get(path)).status).toBe(415);
      expect((await get(path)).status).toBe(415);
    }
    expect(reads - before).toBe(2);
  });
});
