import { useEffect, useMemo, useState } from "react";
import { DEFAULT_CAPABILITIES, type Capabilities } from "../lib/capabilities";
import { fetchNavigationData, useNavigationSession } from "../lib/navigation-data";

type Grants = Readonly<Record<string, boolean>>;
type Access = Readonly<{
  orgName: string;
  session: number;
  permissions: Grants | undefined;
  capabilities: Capabilities;
  error: string | null;
}>;

const ORG_CACHE_TTL_MS = 30_000;
export const orgPermissionsCache = new Map<string, Access & { expires: number }>();

function cachedAccess(orgName: string | undefined, session: number): Access | undefined {
  if (orgName === undefined || orgName === "") return undefined;
  const entry = orgPermissionsCache.get(orgName);
  return entry?.session === session && entry.expires > Date.now() ? entry : undefined;
}

export type OrganizationPermissionName = string;
export type OrganizationPermissions = Readonly<{
  permissions: Grants | undefined;
  capabilities: Capabilities;
  loaded: boolean;
  error: string | null;
  has: (name: OrganizationPermissionName) => boolean;
}>;

/** Permissions and feature capabilities come from the same organization snapshot. */
export function useOrganizationPermissions(orgName: string | undefined): OrganizationPermissions {
  const session = useNavigationSession();
  const [access, setAccess] = useState((): Access | undefined => cachedAccess(orgName, session));

  useEffect((): (() => void) | undefined => {
    const cached = cachedAccess(orgName, session);
    setAccess(cached);
    if (cached !== undefined || orgName === undefined || orgName === "") return undefined;

    const controller = new AbortController();
    void fetchNavigationData<{ data?: { attributes?: { permissions?: Grants; capabilities?: Capabilities } } }>(
      `/organizations/${encodeURIComponent(orgName)}`,
      { signal: controller.signal },
    )
      .then(({ data }): void => {
        if (controller.signal.aborted) return;
        const snapshot = {
          orgName,
          session,
          permissions: data?.attributes?.permissions,
          capabilities: data?.attributes?.capabilities ?? DEFAULT_CAPABILITIES,
          error: null,
        };
        const now = Date.now();
        for (const [name, entry] of orgPermissionsCache) {
          if (entry.expires <= now || entry.session !== session) orgPermissionsCache.delete(name);
        }
        orgPermissionsCache.set(orgName, { ...snapshot, expires: now + ORG_CACHE_TTL_MS });
        setAccess(snapshot);
      })
      .catch((caught: unknown): void => {
        if (controller.signal.aborted) return;
        setAccess({
          orgName,
          session,
          permissions: undefined,
          capabilities: DEFAULT_CAPABILITIES,
          error: caught instanceof Error ? caught.message : "Failed to load organization permissions.",
        });
      });

    return (): void => {
      controller.abort();
    };
  }, [orgName, session]);

  // Gate during render. Waiting for effect cleanup would expose the previous
  // organization's grants on the first render of the next route.
  const current = access?.session === session && access.orgName === orgName ? access : undefined;
  return useMemo(
    (): OrganizationPermissions => ({
      permissions: current?.permissions,
      capabilities: current?.capabilities ?? DEFAULT_CAPABILITIES,
      loaded: current?.error === null,
      error: current?.error ?? null,
      has: (name): boolean => current?.permissions?.[name] === true,
    }),
    [current],
  );
}
