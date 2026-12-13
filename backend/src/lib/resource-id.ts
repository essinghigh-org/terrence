import { randomBytes, randomInt } from "node:crypto";

// The provider validates these suffixes before attempting an import by ID.
const BASE58_PREFIXES = new Set(["team", "st", "varset"]);
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

// Preserve the compact formats exposed by these APIs. A UUID slice includes
// fixed version bits; random bytes give every suffix character full entropy.
const COMPACT_PREFIXES = new Set(["ws", "prj", "var", "hyokcv", "sa", "stc", "sst", "sds", "saj", "sdg", "sdr"]);

/** Generate a new resource ID. Existing IDs remain opaque and are never rewritten. */
export function newResourceId(prefix: string): string {
  if (BASE58_PREFIXES.has(prefix)) {
    const suffix = Array.from({ length: 16 }, () => BASE58.charAt(randomInt(BASE58.length))).join("");
    return `${prefix}-${suffix}`;
  }
  const bytes = prefix === "run" ? 7 : COMPACT_PREFIXES.has(prefix) ? 8 : null;
  const suffix = bytes === null ? crypto.randomUUID() : randomBytes(bytes).toString("hex");
  return `${prefix}-${suffix}`;
}
