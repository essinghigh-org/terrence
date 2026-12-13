import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { db } from "../db";
import { stateOutputIndex } from "../db/schema";
import { buildStateSummary } from "./state-summary";
import { readStateDocument } from "./validation";

export const STATE_OUTPUT_INDEX_BATCH_SIZE = 200;

type IndexRow = typeof stateOutputIndex.$inferInsert;

export function outputResourceId(stateVersionId: string, name: string): string {
  return `wsout-${createHash("sha256").update(`${stateVersionId}\0${name}`).digest("hex")}`;
}

function outputRows(
  stateVersionId: string,
  workspaceId: string,
  parsed: Readonly<Record<string, unknown>> | null,
  allowBare: boolean,
): IndexRow[] {
  const isBareOutputs =
    parsed !== null &&
    !["version", "terraform_version", "serial", "lineage", "resources", "check_results", "outputs"].some(
      (key): boolean => key in parsed,
    );
  const outputs = parsed?.["outputs"] ?? (allowBare && isBareOutputs ? parsed : undefined);
  if (outputs === null || outputs === undefined || typeof outputs !== "object" || Array.isArray(outputs)) return [];
  return Object.keys(outputs).map((name): typeof stateOutputIndex.$inferInsert => ({
    outputId: outputResourceId(stateVersionId, name),
    stateVersionId,
    workspaceId,
    name,
    createdAt: Date.now(),
  }));
}

/** Derive metadata and output names together, before writing the row. A
 * second UPDATE of the same row rewrites large SQLite overflow pages. */
export function prepareStateIndex(
  stateVersionId: string,
  workspaceId: string,
  statePayload: string | null,
  jsonState: string | null,
): { columns: { stateSummary: string | null; uploadSha256?: string }; rows: IndexRow[]; opaque: boolean } {
  const document = readStateDocument(statePayload ?? jsonState);
  const summary = statePayload === null ? null : buildStateSummary(document);
  return {
    columns:
      summary === null
        ? { stateSummary: null }
        : { stateSummary: JSON.stringify(summary), uploadSha256: summary.digest },
    rows: outputRows(stateVersionId, workspaceId, document.parsed, statePayload === null),
    opaque: summary?.status === "opaque",
  };
}

export async function insertStateOutputIndex(tx: unknown, rows: readonly Readonly<IndexRow>[]): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += STATE_OUTPUT_INDEX_BATCH_SIZE) {
    await (tx as typeof db)
      .insert(stateOutputIndex)
      .values(rows.slice(offset, offset + STATE_OUTPUT_INDEX_BATCH_SIZE))
      .onConflictDoNothing();
  }
}

/** Rebuild the output index for an existing version (issue #578). Upload
 * endpoints rewrite version content, so appending would mix output names
 * from the losing writer's state with the winner's: delete first, then
 * insert. Callers must run this in the same transaction as the content
 * update so a crash cannot leave an emptied index beside new content.
 */
export async function replaceStateOutputIndex(
  tx: unknown,
  stateVersionId: string,
  rows: readonly Readonly<IndexRow>[],
): Promise<void> {
  const store = tx as typeof db;
  await store.delete(stateOutputIndex).where(eq(stateOutputIndex.stateVersionId, stateVersionId));
  await insertStateOutputIndex(tx, rows);
}
