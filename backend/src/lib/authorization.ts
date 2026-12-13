import type { RunAccess } from "./run-status";
import type { SQL } from "drizzle-orm";
import { workspaceAllows, workspacePermissionResolver, workspaceFilterSql, type WorkspaceKey } from "./utils";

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
  workspacePermissionResolver,
  workspaceFilterSql,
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
  focusId?: string,
): Promise<
  Readonly<{
    visible: SQL | undefined;
    forWorkspace: (workspace: WorkspaceKey) => RunAccess;
  }>
> {
  const resolve = await workspacePermissionResolver(organizationId, userId, tokenOrgId, teamId, focusId);
  const apply = resolve("apply");
  const cancel = resolve("cancel");
  const discard = resolve("discard");
  const admin = resolve("admin");
  const comment = resolve("plan");
  const overridePolicy = resolve("policy-override");
  return {
    visible: workspaceFilterSql(resolve("run-read")),
    forWorkspace: (workspace: WorkspaceKey): RunAccess => ({
      apply: tokenOrgId === null && workspaceAllows(apply, workspace),
      cancel: tokenOrgId === null && workspaceAllows(cancel, workspace),
      discard: tokenOrgId === null && workspaceAllows(discard, workspace),
      admin: workspaceAllows(admin, workspace),
      comment: workspaceAllows(comment, workspace),
      overridePolicy: workspaceAllows(overridePolicy, workspace),
    }),
  };
}
