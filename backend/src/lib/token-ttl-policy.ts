import { db } from "../db";
import { orgTokenTTLPolicies } from "../db/schema";
import { eq } from "drizzle-orm";

// Organization policies cap newly issued organization, audit, team and agent
// credentials. A personal credential has no single issuing organization.
// - max-ttl-ms = 0 means "no tokens of this type may be created".
// - TTLs are whole milliseconds and must produce a representable expiry.
// - Tightening a policy leaves existing credentials unchanged.

/** Token types a policy can govern. Mirrors apiTokens.tokenType semantics:
 * "" is the organization-token slot. Agent is the pool credential used by
 * the agent protocol; the two hyphen/underscore spellings are accepted as
 * compatibility aliases and stored canonically as "agent". */
export const TTL_POLICY_TOKEN_TYPES = [
  "",
  "organization",
  "user",
  "team",
  "team-legacy",
  "audit-trails",
  "audit_trails",
  "agent",
  "agent-pool",
  "agent_pool",
] as const;
export type TtlPolicyTokenType = (typeof TTL_POLICY_TOKEN_TYPES)[number];

export function isTtlPolicyTokenType(value: string): value is TtlPolicyTokenType {
  return (TTL_POLICY_TOKEN_TYPES as readonly string[]).includes(value);
}

/** Normalize TFE wire token-types to our DB canonical ("" = org slot, "audit-trails" = audit). */
export function normalizeTtlPolicyTokenType(value: string): string {
  if (value === "organization") return "";
  if (value === "audit_trails") return "audit-trails";
  if (value === "agent-pool" || value === "agent_pool") return "agent";
  return value;
}

/** Denormalize DB canonical to TFE wire format for GET/PATCH responses. */
export function denormalizeTtlPolicyTokenType(value: string): string {
  if (value === "") return "organization";
  if (value === "audit-trails") return "audit_trails";
  return value;
}

// JavaScript Date supports up to 100 million days after the Unix epoch.
const MAX_DATE_MS = 8_640_000_000_000_000;

export function isValidTokenTtlMs(value: unknown, now: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE_MS - now;
}

export type TtlPolicyResolution =
  | { readonly kind: "ok"; readonly expiresAt: number | null }
  | { readonly kind: "forbidden"; readonly detail: string }
  | { readonly kind: "invalid"; readonly detail: string };

/**
 * Resolve the effective expiry for a new token under the organization's TTL
 * policies. `requestedExpiresAt` may be null (no expiry requested).
 * `orgId` may be null for user tokens minted outside any organization —
 * org policies cannot govern those.
 */
export async function resolveTokenExpiryUnderPolicy(
  orgId: string | null,
  tokenType: TtlPolicyTokenType,
  requestedExpiresAt: number | null,
): Promise<TtlPolicyResolution> {
  const canonicalTokenType = normalizeTtlPolicyTokenType(tokenType);
  if (requestedExpiresAt !== null && !Number.isFinite(requestedExpiresAt)) {
    return { kind: "invalid", detail: "expired-at must be a valid timestamp" };
  }
  if (requestedExpiresAt !== null && requestedExpiresAt <= Date.now()) {
    return { kind: "invalid", detail: "expired-at must be in the future" };
  }
  if (orgId === null) return { kind: "ok", expiresAt: requestedExpiresAt };
  const policies = await db.query.orgTokenTTLPolicies.findMany({
    where: eq(orgTokenTTLPolicies.orgId, orgId),
  });
  const policy = policies.find(
    (p: Readonly<{ tokenType: string; maxTtlMs: number }>): boolean =>
      normalizeTtlPolicyTokenType(p.tokenType) === canonicalTokenType,
  );
  if (policy === undefined) return { kind: "ok", expiresAt: requestedExpiresAt };
  if (policy.maxTtlMs === 0) {
    return {
      kind: "forbidden",
      detail: `Organization policy forbids ${canonicalTokenType === "" ? "organization" : canonicalTokenType} tokens`,
    };
  }

  // Issuance can be later than the instant at which the limit was validated.
  const maxExpiresAt = Math.min(Date.now() + policy.maxTtlMs, MAX_DATE_MS);
  if (requestedExpiresAt === null) {
    return { kind: "ok", expiresAt: maxExpiresAt };
  }
  return { kind: "ok", expiresAt: Math.min(requestedExpiresAt, maxExpiresAt) };
}
