import { db } from "../db";
import type { stateVersions } from "../db/schema";
import { assertRunExecutionFenceTx, type RunExecutionLease } from "./execution-lease";
import { decodeStatePayload, isUniqueConstraintError } from "./validation";
import { commitStateVersionAtSerialTx, nextStateSerialTx } from "./state-commit";

type StateInsert = Omit<typeof stateVersions.$inferInsert, "serial">;

/** Insert the next workspace state serial using an existing transaction. */
export async function insertStateVersionWithSerialTx(
  transaction: unknown,
  values: Readonly<StateInsert>,
): Promise<number> {
  const tx = transaction as typeof db;
  // The indexer checks the raw document (or the JSON fallback). Verify
  // a second, distinct representation too when the producer supplied one.
  if (values.statePayload != null && values.jsonState != null && values.jsonState !== values.statePayload) {
    decodeStatePayload(values.jsonState);
  }
  const serial = await nextStateSerialTx(tx, values.workspaceId);
  await commitStateVersionAtSerialTx(tx, { ...values, serial });
  return serial;
}

/** Insert the next workspace state serial with a short retry for concurrent writers.
 *
 * Local HA execution passes its lease so the ownership check and state commit
 * occur in the same database transaction. A stale executor can therefore
 * never publish a state version after a newer fencing token has taken over.
 */
export async function insertStateVersionWithSerialRetry(
  values: Readonly<StateInsert>,
  executionLease?: RunExecutionLease,
): Promise<number> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.transaction(async (transaction): Promise<number> => {
        if (executionLease !== undefined) await assertRunExecutionFenceTx(transaction, executionLease);
        return insertStateVersionWithSerialTx(transaction, values);
      });
    } catch (error: unknown) {
      if (!isUniqueConstraintError(error) || attempt === 2) throw error;
    }
  }
  throw new Error("State serial allocation failed");
}
