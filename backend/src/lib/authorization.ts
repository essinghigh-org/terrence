import type { RunAccess } from "./run-status";
import { workspaceAllows, workspacePermissionResolver } from "./utils";

/**
 * Authorization decisions are kept behind this named boundary.
 *
 * The implementation remains compatible with the legacy facade while callers
 * can now make the trust boundary visible at the import site. Resource
 * loading belongs in authorized-resources.ts; serializers must not import
 * this module to decide access implicitly.
 */
export {
  checkOrgPermission,
  checkOrganizationPermission,
  workspaceIdsForPermission,
  checkWorkspacePermission,
  checkRunStateAccess,
} from "./utils";

export type { WorkspacePermission } from "./utils";

/** A token can hold a single run action, independent of its other grants.
 * Resolve each level once per page, including workspace and organization feeds. */
export async function runAccessForWorkspaces(
  organizationId: string,
  userId: string | undefined,
  tokenOrgId: string | null,
  teamId: string | null,
): Promise<
  Readonly<{
    visible: ReadonlySet<string> | null;
    forWorkspace: (id: string) => RunAccess;
  }>
> {
  const resolve = await workspacePermissionResolver(organizationId, userId, tokenOrgId, teamId);
  const apply = resolve("apply");
  const cancel = resolve("cancel");
  const discard = resolve("discard");
  const admin = resolve("admin");
  const comment = resolve("plan");
  const overridePolicy = resolve("policy-override");
  return {
    visible: resolve("run-read"),
    forWorkspace: (id: string): RunAccess => ({
      apply: tokenOrgId === null && workspaceAllows(apply, id),
      cancel: tokenOrgId === null && workspaceAllows(cancel, id),
      discard: tokenOrgId === null && workspaceAllows(discard, id),
      admin: workspaceAllows(admin, id),
      comment: workspaceAllows(comment, id),
      overridePolicy: workspaceAllows(overridePolicy, id),
    }),
  };
}
