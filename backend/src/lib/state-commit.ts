import { desc, eq } from "drizzle-orm";
import type { db } from "../db";
import { stateVersions as stateVersionsTable } from "../db/schema";
import { CLIENT_ENCRYPTED_STATE_ERROR } from "./validation";
import { insertStateOutputIndex, prepareStateIndex } from "./state-output-index";

/** Values used by the shared state commit path. The row serial is allocated
 * by the transaction after its workspace fence has been acquired. */
export type StateCommitValues = Omit<typeof stateVersionsTable.$inferInsert, "serial"> & Readonly<{ serial: number }>;

export async function nextStateSerialTx(transaction: unknown, workspaceId: string): Promise<number> {
  const tx = transaction as typeof db;
  const latest = await tx.query.stateVersions.findFirst({
    where: eq(stateVersionsTable.workspaceId, workspaceId),
    orderBy: [desc(stateVersionsTable.serial)],
    columns: { serial: true },
  });
  const serial = (latest?.serial ?? 0) + 1;
  if (!Number.isSafeInteger(serial)) throw new Error("State serial allocation failed");
  return serial;
}

/** Insert one already-numbered state and rebuild all derived state indexes in
 * the same transaction. Callers must fence the workspace before allocating
 * the serial so a recovery promotion cannot race another writer. */
export async function commitStateVersionAtSerialTx(
  transaction: unknown,
  values: Readonly<StateCommitValues>,
  indexedStatePayload: string | null = null,
  indexedJsonState: string | null = null,
): Promise<void> {
  const tx = transaction as typeof db;
  const index = prepareStateIndex(
    values.id,
    values.workspaceId,
    indexedStatePayload ?? values.statePayload ?? null,
    indexedJsonState ?? values.jsonState ?? null,
  );
  if (index.opaque) throw new Error(CLIENT_ENCRYPTED_STATE_ERROR);
  await tx.insert(stateVersionsTable).values({ ...values, ...index.columns });
  await insertStateOutputIndex(tx, index.rows);
}
