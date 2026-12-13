// RFC 9110 §12.5.3. Preserve identity by default for clients that do not
// advertise compression. An explicit preference takes precedence over '*'.
export function preferredEncoding(acceptEncoding: string | null, gzipAvailable = true): "gzip" | "identity" | null {
  if (acceptEncoding === null || acceptEncoding === "") return "identity";
  const weights = encodingWeights(acceptEncoding);
  const identity = weights.get("identity");
  const wildcard = weights.get("*");
  const gzip = weights.get("gzip") ?? wildcard ?? 0;
  if (gzipAvailable && gzip > 0 && gzip >= (identity ?? 0)) return "gzip";
  return identity === 0 || (identity === undefined && wildcard === 0) ? null : "identity";
}

function encodingWeights(header: string): ReadonlyMap<string, number> {
  const weights = new Map<string, number>();
  for (const member of header.toLowerCase().split(",")) {
    const [token = "", ...params] = member.split(";");
    const name = token.trim().replace(/^x-gzip$/, "gzip");
    if (name !== "gzip" && name !== "identity" && name !== "*") continue;
    const weight = params.length === 0 ? 1 : parseWeight(params);
    // Never override an explicit exclusion with a duplicate preference.
    weights.set(name, Math.min(weights.get(name) ?? 1, weight));
  }
  return weights;
}

function parseWeight(params: readonly string[]): number {
  if (params.length !== 1) return 0;
  const match = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(params[0]?.trim() ?? "");
  return match === null ? 0 : Number(match[1]);
}
