import { newResourceId } from "../lib/resource-id";
import { Elysia } from "elysia";
import { db } from "../db";
import { orgTokenTTLPolicies, type users } from "../db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { checkOrganizationPermission, notFound } from "../lib/utils";
import {
  TTL_POLICY_TOKEN_TYPES,
  denormalizeTtlPolicyTokenType,
  isTtlPolicyTokenType,
  isValidTokenTtlMs,
  normalizeTtlPolicyTokenType,
} from "../lib/token-ttl-policy";
import { authPlugin } from "../auth";
import { cachedOrgByName } from "../lib/cached-lookups";

type ParamCtx = Readonly<{
  params: Readonly<Record<string, string>>;
  body?: unknown;
  user?: Readonly<typeof users.$inferSelect> | null;
  orgId: string | null;
  teamId: string | null;
  set: { status?: number | string; headers: Readonly<Record<string, string | number>> };
}>;

type TtlRow = typeof orgTokenTTLPolicies.$inferSelect;

function ttlResource(r: TtlRow): Record<string, unknown> {
  return {
    id: r.id,
    type: "organization-token-ttl-policies",
    attributes: {
      "token-type": denormalizeTtlPolicyTokenType(r.tokenType),
      "max-ttl-ms": r.maxTtlMs,
      "created-at": new Date(r.createdAt).toISOString(),
      "updated-at": new Date(r.updatedAt).toISOString(),
    },
  };
}

function invalidTtlPolicy(set: ParamCtx["set"], detail: string): { error: unknown } {
  set.status = 422;
  return { error: { errors: [{ status: "422", title: "Unprocessable Entity", detail }] } };
}

function parseTtlPolicyList(body: unknown, set: ParamCtx["set"]): { rawList: unknown[] } | { error: unknown } {
  const root = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const data =
    root["data"] !== null && typeof root["data"] === "object" ? (root["data"] as Record<string, unknown>) : {};
  const attributes =
    data["attributes"] !== null && typeof data["attributes"] === "object"
      ? (data["attributes"] as Record<string, unknown>)
      : undefined;
  if (attributes === undefined) return invalidTtlPolicy(set, "missing data.attributes");
  const rawList = attributes["token-ttl-policies"];
  if (!Array.isArray(rawList)) return invalidTtlPolicy(set, "token-ttl-policies must be an array");
  return { rawList };
}

function cleanTtlPolicies(
  rawList: unknown[],
  orgId: string,
  now: number,
  set: ParamCtx["set"],
): { cleaned: (typeof orgTokenTTLPolicies.$inferInsert)[] } | { error: unknown } {
  // Validate every entry BEFORE replacing stored policies — a malformed
  // payload must be rejected outright, never silently dropped (which would
  // otherwise delete the whole existing set and write garbage).
  const cleaned: (typeof orgTokenTTLPolicies.$inferInsert)[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return invalidTtlPolicy(set, "each token-ttl-policies entry must be an object");
    }
    const o = item as Record<string, unknown>;
    const rawTokenType = typeof o["token-type"] === "string" ? o["token-type"].trim() : undefined;
    // An explicit empty string selects the organization slot. A missing type is invalid.
    if (rawTokenType === undefined || !isTtlPolicyTokenType(rawTokenType)) {
      return invalidTtlPolicy(set, `token-type must be one of ${JSON.stringify(TTL_POLICY_TOKEN_TYPES)}`);
    }
    const tokenType = normalizeTtlPolicyTokenType(rawTokenType);
    if (seen.has(tokenType)) {
      return invalidTtlPolicy(set, `duplicate token-type: ${denormalizeTtlPolicyTokenType(tokenType)}`);
    }
    seen.add(tokenType);
    const maxTtlMs = o["max-ttl-ms"];
    if (!isValidTokenTtlMs(maxTtlMs, now)) {
      return invalidTtlPolicy(set, "max-ttl-ms must be a non-negative integer that produces a valid expiration date");
    }
    cleaned.push({ id: newResourceId("ttl"), orgId, tokenType, maxTtlMs, createdAt: now, updatedAt: now });
  }
  return { cleaned };
}

const providerTokenTypes = new Set(["", "team", "user", "audit-trails"]);
const providerStorageKeys = TTL_POLICY_TOKEN_TYPES.filter((type): boolean =>
  providerTokenTypes.has(normalizeTtlPolicyTokenType(type)),
);

async function replaceTtlPolicies(orgId: string, cleaned: (typeof orgTokenTTLPolicies.$inferInsert)[]): Promise<void> {
  // hashicorp/tfe always sends these four slots, including when it resets
  // them on destroy. Other sets retain full replacement semantics, including [].
  const providerUpdate =
    cleaned.length === providerTokenTypes.size &&
    cleaned.every((row): boolean => providerTokenTypes.has(row.tokenType));
  await db.transaction(async (tx): Promise<void> => {
    await tx
      .delete(orgTokenTTLPolicies)
      .where(
        and(
          eq(orgTokenTTLPolicies.orgId, orgId),
          providerUpdate ? inArray(orgTokenTTLPolicies.tokenType, providerStorageKeys) : undefined,
        ),
      );
    if (cleaned.length > 0) await tx.insert(orgTokenTTLPolicies).values(cleaned);
  });
}

export const tokenTtlRoutes = new Elysia({ name: "token-ttl" })
  .use(authPlugin)
  .get(
    "/api/v2/organizations/:org_name/token-ttl-policies",
    async ({ params, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, teamId ?? null, "manage-organization-access"))
      )
        return notFound(set);
      const rows = await db.query.orgTokenTTLPolicies.findMany({ where: eq(orgTokenTTLPolicies.orgId, org.id) });
      return { data: rows.map((r: TtlRow): Record<string, unknown> => ttlResource(r)) };
    },
  )
  .patch(
    "/api/v2/organizations/:org_name/token-ttl-policies",
    async ({ params, body, user, orgId: tokenOrgId, teamId, set }: ParamCtx): Promise<unknown> => {
      const orgName = params["org_name"] ?? "";
      const org = await cachedOrgByName(orgName);
      if (
        org === undefined ||
        !(await checkOrganizationPermission(org.id, user?.id, tokenOrgId, teamId ?? null, "manage-organization-access"))
      )
        return notFound(set);
      const parsed = parseTtlPolicyList(body, set);
      if ("error" in parsed) return parsed.error;
      const now = Date.now();
      const validated = cleanTtlPolicies(parsed.rawList, org.id, now, set);
      if ("error" in validated) return validated.error;
      await replaceTtlPolicies(org.id, validated.cleaned);
      const saved = await db.query.orgTokenTTLPolicies.findMany({ where: eq(orgTokenTTLPolicies.orgId, org.id) });
      return { data: saved.map((r: TtlRow): Record<string, unknown> => ttlResource(r)) };
    },
  );
