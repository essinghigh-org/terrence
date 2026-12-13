import { and, asc, eq, exists, inArray, notInArray, sql, type SQL } from "drizzle-orm";
import { db, isPostgres } from "../db";
import { projects, projectTags } from "../db/schema";
import { newResourceId } from "./resource-id";
import { projectTagBindingResource } from "./response";
import type { DeepReadonly } from "./types";

type Binding = Readonly<{ key: string; value: string }>;
type Transaction = DeepReadonly<Pick<typeof db, "query" | "insert" | "delete" | "select">>;
type Invalid = Readonly<{ error: string }>;
const maxTags = 10;
const tooMany = { error: "A project can have at most ten tag bindings" };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function binding(item: unknown): Binding | undefined {
  const resource = record(item);
  const attrs = record(resource?.["attributes"]);
  const key = attrs?.["key"];
  const value = attrs?.["value"];
  if (resource?.["type"] !== undefined && resource["type"] !== "tag-bindings") return undefined;
  if (typeof key !== "string" || key === "" || typeof value !== "string" || value === "") return undefined;
  return { key, value };
}

function parse(items: readonly unknown[]): { entries: Binding[] } | Invalid {
  if (items.length > maxTags) return tooMany;
  const entries: Binding[] = [];
  for (const item of items) {
    const entry = binding(item);
    if (!entry) return { error: "Each tag binding requires a string key and value" };
    if (entries.some(({ key }) => key === entry.key)) return { error: "Tag binding keys must be unique" };
    entries.push(entry);
  }
  return { entries };
}

// go-tfe's DeleteAllTagBindings sends an explicit empty array. Omission on
// unrelated updates must leave existing bindings (and their IDs) intact.
export function projectTagReplacement(data: unknown): { entries?: readonly Binding[] } | Invalid {
  const relation = record(record(data)?.["relationships"])?.["tag-bindings"];
  if (relation === undefined) return {};
  const items = record(relation)?.["data"];
  return Array.isArray(items) ? parse(items) : { error: "tag-bindings.data must be an array" };
}

async function upsert(tx: Transaction, projectId: string, entries: readonly Binding[]): Promise<void> {
  if (entries.length === 0) return;
  await tx
    .insert(projectTags)
    .values(entries.map((entry) => ({ id: newResourceId("ptag"), projectId, ...entry })))
    .onConflictDoUpdate({ target: [projectTags.projectId, projectTags.key], set: { value: sql`excluded.value` } });
}

export async function replaceProjectTags(
  tx: Transaction,
  projectId: string,
  entries: readonly Binding[],
): Promise<void> {
  const keys = entries.map(({ key }) => key);
  await tx
    .delete(projectTags)
    .where(and(eq(projectTags.projectId, projectId), keys.length ? notInArray(projectTags.key, keys) : undefined));
  await upsert(tx, projectId, entries);
}

export async function addProjectTags(
  projectId: string,
  body: unknown,
  onlySubmitted: boolean,
): Promise<{ data: Record<string, unknown>[] } | Invalid> {
  const data = record(body)?.["data"];
  const parsed = parse(Array.isArray(data) ? data : [data]);
  if ("error" in parsed) return parsed;
  if (!parsed.entries.length) return { error: "At least one tag binding is required" };
  const keys = parsed.entries.map(({ key }) => key);
  return db.transaction(
    async (tx) => {
      // Serialize the check with additive and replacement writes. Two concurrent
      // requests must not each see one free slot and together create eleven tags.
      if (isPostgres) {
        await tx.select({ id: projects.id }).from(projects).where(sql`${projects.id} = ${projectId} FOR UPDATE`);
      }
      const existing = await tx
        .select({ key: projectTags.key })
        .from(projectTags)
        .where(eq(projectTags.projectId, projectId));
      if (new Set([...keys, ...existing.map(({ key }) => key)]).size > maxTags) return tooMany;
      await upsert(tx, projectId, parsed.entries);
      const tags = await tx.query.projectTags.findMany({
        where: and(eq(projectTags.projectId, projectId), onlySubmitted ? inArray(projectTags.key, keys) : undefined),
        orderBy: [asc(projectTags.key)],
      });
      return { data: tags.map((tag) => projectTagBindingResource(tag)) };
    },
    isPostgres ? undefined : { behavior: "immediate" },
  );
}

export async function includedProjectTags(
  search: DeepReadonly<URLSearchParams>,
  ids: readonly string[],
): Promise<
  | {
      byProject: Map<string, string[]>;
      included: Record<string, unknown>[];
    }
  | undefined
> {
  const includes = search.getAll("include").flatMap((value) => value.split(","));
  if (!includes.some((value) => value === "effective_tag_bindings" || value === "effective-tag-bindings"))
    return undefined;
  const byProject = new Map(ids.map((id) => [id, [] as string[]]));
  const tags =
    ids.length === 0
      ? []
      : await db.query.projectTags.findMany({
          where: inArray(projectTags.projectId, [...ids]),
          orderBy: [asc(projectTags.projectId), asc(projectTags.key)],
        });
  for (const tag of tags) byProject.get(tag.projectId)?.push(tag.id);
  return { byProject, included: tags.map((tag) => projectTagBindingResource(tag, true)) };
}

// Match both halves of one indexed pair against the same row, and AND
// distinct pairs. This keeps tag joins out of pagination and count queries.
export function projectTagFilters(search: DeepReadonly<URLSearchParams>): SQL[] {
  const filters = new Map<string, { key?: string; value?: string }>();
  for (const [param, value] of search) {
    const match = /^filter\[tagged\]\[(\d+)\]\[(key|value)\]$/.exec(param);
    if (!match || value === "") continue;
    const index = match[1] ?? "";
    const pair = filters.get(index) ?? {};
    if (match[2] === "key") pair.key = value;
    else pair.value = value;
    filters.set(index, pair);
  }
  // One binding can satisfy a key-only filter, a value-only filter and
  // an exact pair. Coalesce repeats before bounding the number of subqueries.
  const unique = new Map([...filters.values()].map((pair) => [JSON.stringify([pair.key, pair.value]), pair]));
  if (unique.size > maxTags * 3) return [sql`false`];
  return [...unique.values()].map(({ key, value }) =>
    exists(
      db
        .select({ id: projectTags.id })
        .from(projectTags)
        .where(
          and(
            eq(projectTags.projectId, projects.id),
            key === undefined ? undefined : eq(projectTags.key, key),
            value === undefined ? undefined : eq(projectTags.value, value),
          ),
        ),
    ),
  );
}
