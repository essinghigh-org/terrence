import { and, asc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { projects, projectTags, workspaces, workspaceTags } from "../db/schema";
import { tagBindingResource, workspaceTagNames } from "./response";
import type { DeepReadonly } from "./types";

type Workspace = Readonly<Pick<typeof workspaces.$inferSelect, "id" | "orgId" | "projectId">>;
type WorkspaceTags = { tagNames: string[]; effectiveTagIds?: string[] };
type Binding = typeof workspaceTags.$inferSelect | typeof projectTags.$inferSelect;

/** Load only the authorized workspace page. A project binding shared by several
 * workspaces gets one included document and a reference from each workspace. */
export async function loadWorkspaceTags(
  rows: readonly Workspace[],
  includeEffective: boolean,
): Promise<{ byWorkspace: Map<string, WorkspaceTags>; included: Record<string, unknown>[] }> {
  const byWorkspace = new Map<string, WorkspaceTags>();
  const first = rows[0];
  if (!first) return { byWorkspace, included: [] };
  const query = {
    where: inArray(
      workspaceTags.workspaceId,
      rows.map(({ id }) => id),
    ),
    orderBy: [asc(workspaceTags.key)],
  };
  if (!includeEffective) {
    const names = await db.query.workspaceTags.findMany({
      ...query,
      columns: { workspaceId: true, key: true, value: true },
    });
    for (const [id, tags] of Map.groupBy(names, (tag) => tag.workspaceId)) {
      byWorkspace.set(id, { tagNames: workspaceTagNames(tags) });
    }
    return { byWorkspace, included: [] };
  }

  const projectIds = [...new Set(rows.flatMap(({ projectId }) => (projectId === null ? [] : [projectId])))];
  const [direct, inherited] = await Promise.all([
    db.query.workspaceTags.findMany(query),
    projectIds.length === 0
      ? []
      : db
          .select({ tag: projectTags })
          .from(projectTags)
          .innerJoin(projects, eq(projectTags.projectId, projects.id))
          .where(and(eq(projects.orgId, first.orgId), inArray(projectTags.projectId, projectIds))),
  ]);
  const directByWorkspace = Map.groupBy(direct, (tag) => tag.workspaceId);
  const inheritedByProject = Map.groupBy(inherited, ({ tag }) => tag.projectId);
  const included = new Map<string, Record<string, unknown>>();
  for (const { id, projectId } of rows) {
    const own = directByWorkspace.get(id) ?? [];
    const effective = new Map<string, Binding>();
    if (projectId !== null) {
      for (const { tag } of inheritedByProject.get(projectId) ?? []) effective.set(tag.key, tag);
    }
    // Named tags are managed separately from the provider's key/value map.
    // A binding without a supplied value is stored as "", distinct from null.
    for (const tag of own) if (tag.value !== null) effective.set(tag.key, tag);
    const ordered = [...effective.values()].sort((a, b) => a.key.localeCompare(b.key));
    byWorkspace.set(id, { tagNames: workspaceTagNames(own), effectiveTagIds: ordered.map((tag) => tag.id) });
    for (const tag of ordered) {
      if (!included.has(tag.id)) included.set(tag.id, tagBindingResource(tag, true));
    }
  }
  return { byWorkspace, included: [...included.values()] };
}

/** Match effective bindings before pagination. A named tag can satisfy
 * a key-only search but does not override the value of a project binding. */
export function effectiveWorkspaceTagFilters(search: DeepReadonly<URLSearchParams>): SQL[] {
  const tagged = new Map<string, { key?: string; value?: string }>();
  for (const [name, value] of search) {
    const match = /^filter\[tagged\]\[(\d+)\]\[(key|value)\]$/.exec(name);
    if (!match) continue;
    const index = match[1] ?? "";
    const pair = tagged.get(index) ?? {};
    if (match[2] === "key") pair.key = value;
    else pair.value = value;
    tagged.set(index, pair);
  }
  const filters: SQL[] = [];
  const defaultNull = search.get("filter[tag-value-default-null]") === "true";
  for (const { key, value } of tagged.values()) {
    if (!key) continue;
    const directValue = value ? sql`value` : sql`COALESCE(value, '')`;
    const effective = sql`COALESCE(
      (SELECT ${directValue} FROM workspace_tags WHERE workspace_id = ${workspaces.id} AND key = ${key}),
      (SELECT COALESCE(project_tags.value, '') FROM project_tags JOIN projects ON projects.id = project_tags.project_id
        WHERE project_tags.project_id = ${workspaces.projectId} AND projects.org_id = ${workspaces.orgId}
          AND project_tags.key = ${key}))`;
    // go-tfe sends an empty value for a key-only filter.
    filters.push(!value && !defaultNull ? sql`${effective} IS NOT NULL` : sql`${effective} = ${value ?? ""}`);
  }
  const union = search.get("filter[tag-union]") === "true" ? or(...filters) : undefined;
  return union ? [union] : filters;
}
