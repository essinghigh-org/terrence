import { createHash } from "node:crypto";
import { getSettings } from "../lib/settings";
import { gravatarEnabled } from "../lib/site-presentation";
import { notFound, type JsonApiErrorBody } from "../lib/utils";
import {
  DEFAULT_AVATAR_KEY,
  AVATAR_CLIENT_CACHE,
  PROVIDER_ICON_REVALIDATE_MS,
  AvatarService,
  type AvatarMeta,
} from "../lib/avatars";

const KEY_PATTERN = /^[0-9a-f]{64}$/;
const SVG_AVATAR_CONTENT_SECURITY_POLICY =
  "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'; script-src 'none'; style-src 'none'; sandbox";
const SVG_AVATAR_CONTENT_DISPOSITION = 'attachment; filename="avatar.svg"';

type AvatarHandlerCtx = Readonly<{
  params: Readonly<Record<string, string>>;
  request: { headers: Headers };
  set: { status: number | string; headers: Record<string, string | number> };
}>;

type AvatarSet = {
  status: number | string;
  headers: Record<string, string | number>;
};

type AvatarOutcome = Response | JsonApiErrorBody;

const silhouette =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80" width="80" height="80" fill="#4e606b"><path fill="#e3eaed" d="M0 0h80v80H0z"/><circle cx="40" cy="29" r="14"/><path d="M12 80v-5a28 26 0 0 1 56 0v5z"/></svg>';
const fallback = {
  providerId: "user-gravatar",
  contentType: "image/svg+xml",
  contentHash: createHash("sha256").update(silhouette).digest("hex"),
  fetchedAt: null,
};

async function refreshAvatarMeta(
  key: string,
  meta: AvatarMeta,
  s: AvatarSet,
): Promise<{ current: AvatarMeta } | { response: AvatarOutcome }> {
  let current: AvatarMeta = meta;
  const expiresAt =
    meta.providerId === "provider-icon" && meta.fetchedAt !== null
      ? meta.fetchedAt + PROVIDER_ICON_REVALIDATE_MS
      : meta.expiresAt;
  const fresh = meta.state === "fetched" && expiresAt !== null && Date.now() < expiresAt;
  if (!AvatarService.hasCached(key) || !fresh) {
    const result = await AvatarService.refresh(meta);
    if (!result.ok) {
      if (AvatarService.hasCached(key)) {
        current = result.meta; // upstream unreachable → serve cached copy
      } else {
        const status = result.status >= 400 && result.status < 600 ? result.status : 502;
        s.status = status;
        return { response: { errors: [{ status: String(status), title: result.message ?? "Failed to load avatar" }] } };
      }
    } else {
      current = result.meta;
    }
  }
  return { current };
}

async function serveAvatar(
  key: string,
  current: Pick<AvatarMeta, "providerId" | "contentType" | "contentHash" | "fetchedAt">,
  request: { headers: Headers },
  s: AvatarSet,
): Promise<AvatarOutcome> {
  const etag = `"${current.contentHash ?? key}"`;
  const contentType = current.contentType ?? "image/png";
  const providerMaxAge = Math.max(
    0,
    Math.ceil(((current.fetchedAt ?? 0) + PROVIDER_ICON_REVALIDATE_MS - Date.now()) / 1000),
  );
  const clientCache =
    current.providerId === "provider-icon" ? `private, max-age=${providerMaxAge}` : AVATAR_CLIENT_CACHE;
  const headers = new Headers({ "Cache-Control": clientCache, ETag: etag });
  if (contentType.split(";", 1)[0]?.trim().toLowerCase() === "image/svg+xml") {
    headers.set("Content-Disposition", SVG_AVATAR_CONTENT_DISPOSITION);
    headers.set("Content-Security-Policy", SVG_AVATAR_CONTENT_SECURITY_POLICY);
  }
  if (request.headers.get("if-none-match") === etag) {
    s.status = 304;
    return new Response(null, { status: 304, headers });
  }
  const bytes = key === DEFAULT_AVATAR_KEY ? silhouette : await AvatarService.readBytes(key);
  if (bytes === null) {
    s.status = 404;
    return notFound();
  }
  headers.set("Content-Type", contentType);
  return new Response(bytes, { headers });
}

export const avatarHandler = async ({
  params,
  request,
  set,
}: AvatarHandlerCtx): Promise<Response | JsonApiErrorBody> => {
  const key = params["key"] ?? "";
  // The built-in image has no remote source. Everything else must have
  // been recorded by the server before any upstream I/O is possible.
  const meta = key === DEFAULT_AVATAR_KEY ? fallback : KEY_PATTERN.test(key) ? await AvatarService.readMeta(key) : null;
  if (meta === null) {
    set.status = 404;
    return notFound();
  }
  if (meta.providerId === "user-gravatar" && !gravatarEnabled(await getSettings("customization"))) {
    set.status = 404;
    set.headers["Cache-Control"] = "no-store";
    return notFound();
  }
  if (!("state" in meta)) return serveAvatar(key, meta, request, set);
  const refreshed = await refreshAvatarMeta(key, meta, set);
  if ("response" in refreshed) return refreshed.response;
  return serveAvatar(key, refreshed.current, request, set);
};
