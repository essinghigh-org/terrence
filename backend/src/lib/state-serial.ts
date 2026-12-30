import { db } from "../db";
import type { stateVersions } from "../db/schema";
import { assertRunExecutionFenceTx, type RunExecutionLease } from "./execution-lease";
import { encryptStatePayload, isUniqueConstraintError, readStateDocument, statePayloadWithSerial } from "./validation";
import { commitStateVersionAtSerialTx, nextStateSerialTx } from "./state-commit";

type StateInsert = Omit<typeof stateVersions.$inferInsert, "serial">;

type StateDocument = ReturnType<typeof readStateDocument>;

function terraformSerial(document: StateDocument | null): number | null {
  const value = document?.parsed?.["serial"];
  return document?.parsed?.["version"] === 4 && typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

async function alignStateSerial(
  stored: string | null | undefined,
  document: StateDocument | null,
  serial: number,
): Promise<string | null | undefined> {
  const original = terraformSerial(document);
  if (document === null || original === null || original === serial) return stored;
  return encryptStatePayload(statePayloadWithSerial(document.text, serial));
}

/** Publish a monotonic serial that matches the Terraform state used by future
 * plans. Terraform may write several snapshots in one apply, so its final
 * serial can already be ahead of the controller's next history number. */
export async function insertStateVersionWithSerialTx(
  transaction: unknown,
  values: Readonly<StateInsert>,
): Promise<number> {
  const tx = transaction as typeof db;
  const raw = values.statePayload == null ? null : readStateDocument(values.statePayload);
  const json =
    values.jsonState == null
      ? null
      : values.jsonState === values.statePayload
        ? raw
        : readStateDocument(values.jsonState);
  const serial = Math.max(await nextStateSerialTx(tx, values.workspaceId), terraformSerial(raw ?? json) ?? 0);
  // Preserve the producer's exact bytes if the serial already matches. For
  // equal/older engine serials, normalize just state metadata without rounding
  // wide resource numbers. A separate terraform show JSON view is not v4 state.
  const statePayload = await alignStateSerial(values.statePayload, raw, serial);
  const jsonState =
    raw !== null && raw === json ? statePayload : await alignStateSerial(values.jsonState, json, serial);
  await commitStateVersionAtSerialTx(tx, { ...values, statePayload, jsonState, serial });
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
