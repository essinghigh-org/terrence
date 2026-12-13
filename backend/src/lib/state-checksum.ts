/**
 * Terraform's state-version wire format uses MD5 of the unencoded UTF-8
 * state for the md5 attribute and Content-MD5 header. This checksum only
 * detects transfer errors. State identity and retry checks use SHA-256.
 */
export function stateContentMd5(payload: string, encoding: "hex" | "base64" = "hex"): string {
  return Bun.MD5.hash(payload, encoding);
}

export function matchesStateMd5(payload: string, expected: string): boolean {
  return expected.length === 32
    ? expected.toLowerCase() === stateContentMd5(payload)
    : expected === stateContentMd5(payload, "base64");
}
