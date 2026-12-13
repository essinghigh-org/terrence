/**
 * Returns the URL only if it is a safe http(s) URL, otherwise null.
 * Rejects javascript:, data:, blob:, file:, vbscript: and protocol-relative
 * URLs, and empty/invalid inputs. The backend also supplies root-relative
 * asset paths for endpoints such as /api/v2/provider-icons.
 */
export function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || /[\r\n\t]/.test(trimmed)) return null;
  // HTTP URL parsers treat a backslash immediately after / as a second slash.
  if (trimmed.startsWith("/")) return /^\/[/\\]/.test(trimmed) ? null : trimmed;
  try {
    const url = new URL(trimmed);
    if (url.protocol === "http:" || url.protocol === "https:") return trimmed;
    return null;
  } catch {
    return null;
  }
}
