import { and, desc, eq } from "drizzle-orm";
import { db } from "../db";
import { runProvenanceCapsules, runs, stateVersions, workspaces } from "../db/schema";
import { sensitiveVariableValues } from "./effective-variables";
import { normalizeRunVariables } from "./run-variables";
import { decryptSecret } from "./secrets";
import { readStateDocument } from "./validation";

/**
 * Minimum secret length for value matching. Shorter values are skipped
 * deliberately, not overlooked: redacting every short match would shred
 * ordinary prose with false positives (and corrupt the prompt envelope
 * the model relies on), while such short values carry little entropy on
 * their own. Structural redaction through sensitive flags still covers
 * short values wherever shape is available (plan projection, outputs
 * index); value matching is the backstop for shapeless text.
 */
export const EXPLAIN_SECRET_MIN_LENGTH = 8;

export const EXPLAIN_REDACTED_MARKER = "[redacted]";

/** Scrub both current inputs and the encrypted run snapshot. Variables can
 * change after a failure and logs may still contain their previous values.
 * Propagate decryption failures so no unverified prompt goes upstream. */
export async function collectExplainSecrets(runId: string): Promise<readonly string[]> {
  const [run] = await db
    .select({
      workspaceId: runs.workspaceId,
      variables: runs.variables,
      orgId: workspaces.orgId,
      projectId: workspaces.projectId,
      snapshot: runProvenanceCapsules.executionMaterial,
    })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
    .leftJoin(runProvenanceCapsules, eq(runProvenanceCapsules.runId, runs.id))
    .where(eq(runs.id, runId));
  if (run === undefined) return [];
  const [values, latest] = await Promise.all([
    sensitiveVariableValues(run.workspaceId, run.orgId, run.projectId),
    db.query.stateVersions.findFirst({
      columns: { statePayload: true },
      where: and(eq(stateVersions.workspaceId, run.workspaceId), eq(stateVersions.status, "finalized")),
      orderBy: [desc(stateVersions.serial)],
    }),
  ]);
  const append = (input: unknown): void => {
    for (const variable of normalizeRunVariables(input)) {
      if (variable.sensitive) values.push(variable.value);
    }
  };
  append(run.variables);
  if (run.snapshot !== null) {
    const snapshot = JSON.parse(await decryptSecret(run.snapshot)) as {
      variables?: unknown;
      effectiveVariables?: unknown;
    };
    append(snapshot.variables);
    append(snapshot.effectiveVariables);
  }
  for (const secret of sensitiveOutputSecrets(latest?.statePayload ?? null)) values.push(secret);
  const candidates = new Set<string>();
  for (const value of values) {
    if (value.length < EXPLAIN_SECRET_MIN_LENGTH) continue;
    candidates.add(value);
    // Plain log text and JSON-encoded plan strings represent quotes, newlines
    // and backslashes differently.
    candidates.add(JSON.stringify(value).slice(1, -1));
  }
  return [...candidates];
}

/** Candidate secret strings from one sensitive output value: every nested
 * scalar representation plus the complete serialization, so a leaf echoed
 * alone in a log is redacted as well as the whole document. */
function secretStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap(secretStrings);
  if (typeof value === "object") {
    const leaves = Object.values(value as Record<string, unknown>).flatMap(secretStrings);
    try {
      const encoded = JSON.stringify(value) ?? "";
      return encoded === "" ? leaves : [encoded, ...leaves];
    } catch {
      return leaves;
    }
  }
  return [];
}

/** Scalar (and stringified composite) values of outputs flagged sensitive. Accepts the stored state payload. */
export function sensitiveOutputSecrets(payload: string | null): string[] {
  const { parsed } = readStateDocument(payload);
  const outputs = parsed?.["outputs"];
  if (outputs === null || outputs === undefined || typeof outputs !== "object" || Array.isArray(outputs)) return [];
  const secrets: string[] = [];
  for (const raw of Object.values(outputs)) {
    const output: Record<string, unknown> =
      raw !== null && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : { value: raw };
    if (output["sensitive"] !== true) continue;
    secrets.push(...secretStrings(output["value"]));
  }
  return secrets;
}

export type RedactionResult = Readonly<{ text: string; hits: number }>;

function partialMatch(text: string, secret: string): string {
  // Only an unfinished suffix can become a new match in the next chunk.
  const start = Math.max(0, text.length - secret.length + 1);
  const first = secret.charAt(0);
  for (let i = text.indexOf(first, start); i !== -1; i = text.indexOf(first, i + 1)) {
    if (secret.startsWith(text.slice(i))) return text.slice(i);
  }
  return "";
}

/** One literal replacement stage per secret, longest first. Each stage
 * holds back at most secret.length - 1 characters. A downstream stage
 * receives only text that the upstream stage can never change again.
 * Flush once with final=true at the end of each independent SSE channel. */
export function createSecretRedactor(secrets: readonly string[]): (chunk: string, final?: boolean) => RedactionResult {
  const stages = [...new Set(secrets.filter((secret) => secret.length >= EXPLAIN_SECRET_MIN_LENGTH))]
    .sort((left, right) => right.length - left.length)
    .map((secret) => ({ secret, pending: "" }));
  return (chunk, final = false) => {
    let text = chunk;
    let hits = 0;
    for (const stage of stages) {
      if (!final && text === "") break;
      const input = stage.pending + text;
      const parts = input.includes(stage.secret) ? input.split(stage.secret) : undefined;
      const tail = parts?.at(-1) ?? input;
      stage.pending = final ? "" : partialMatch(tail, stage.secret);
      hits += (parts?.length ?? 1) - 1;
      text = parts?.join(EXPLAIN_REDACTED_MARKER) ?? input;
      if (stage.pending !== "") text = text.slice(0, -stage.pending.length);
    }
    return { text, hits };
  };
}

export function redactKnownSecrets(text: string, secrets: readonly string[]): RedactionResult {
  return createSecretRedactor(secrets)(text, true);
}
