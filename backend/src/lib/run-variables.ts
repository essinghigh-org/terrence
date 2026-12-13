import { log } from "./log";
import { terraformVariableLine } from "./tfvars";
import { storageDir } from "../db/driver";
import { decryptSecretSync, encryptSecret, isEncryptedSecret } from "./secrets";

/** Input has already passed the run API validator; never accept client ciphertext. */
export async function runVariablesForWrite(
  variables: readonly {
    readonly key: string;
    readonly value: string;
    readonly category?: string;
    readonly sensitive?: boolean;
  }[],
): Promise<
  { key: string; value: string; category?: "terraform" | "env"; sensitive?: boolean; valueEncrypted?: string }[]
> {
  return Promise.all(
    variables.map(async ({ key, value, category, sensitive }) => {
      if (category !== undefined && category !== "terraform" && category !== "env")
        throw new Error("Invalid run variable category");
      return {
        key,
        value: sensitive === true ? "" : value,
        ...(category === undefined ? {} : { category }),
        ...(sensitive === undefined ? {} : { sensitive }),
        ...(sensitive === true ? { valueEncrypted: await encryptSecret(value, { force: true }) } : {}),
      };
    }),
  );
}

export function normalizeRunVariables(
  variables: unknown,
): { key: string; value: string; category: string; sensitive: boolean }[] {
  if (!Array.isArray(variables)) return [];
  const normalized: { key: string; value: string; category: string; sensitive: boolean }[] = [];
  for (const item of variables) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Readonly<Record<string, unknown>>;
    if (typeof record["key"] !== "string" || typeof record["value"] !== "string") continue;
    if (
      record["valueEncrypted"] !== undefined &&
      (typeof record["valueEncrypted"] !== "string" || !isEncryptedSecret(record["valueEncrypted"]))
    ) {
      throw new Error("Invalid encrypted run variable");
    }
    normalized.push({
      key: record["key"],
      value:
        typeof record["valueEncrypted"] === "string"
          ? decryptSecretSync(record["valueEncrypted"], storageDir)
          : record["value"],
      category: record["category"] === "env" ? "env" : "terraform",
      sensitive: record["sensitive"] === true,
    });
  }
  return normalized;
}

type WorkspaceInput = Readonly<{
  key: string;
  value: string;
  category: string;
  sensitive?: boolean;
  priority?: boolean;
}>;

const inheritedKeys = ["PATH", "HOME", "TMPDIR", "USER", "LANG", "LC_ALL", "SHELL"];
const protectedKeys = new Set([
  "PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "BASH_ENV",
  "TF_CLI_CONFIG_FILE",
  "DYLD_INSERT_LIBRARIES",
]);

// Decrypt each per-run input once. Terraform inputs use the private plan
// file. Only environment inputs need to be carried forward into apply.
export function buildRunInputs(
  phase: "plan" | "apply",
  workspace: readonly WorkspaceInput[],
  runVariables: unknown,
  identity: Readonly<Record<string, string>>,
): { envVars: Record<string, string>; runTfVarsLines: string[] } {
  const envVars: Record<string, string> = {};

  function setEnvironmentValue(input: WorkspaceInput): void {
    if (input.category !== "env" && !input.sensitive) return;
    if (protectedKeys.has(input.key.toUpperCase())) {
      log.warn("Blocked workspace variable targeting protected key", { key: input.key });
      return;
    }
    if (input.category === "env") envVars[input.key] = input.value;
    else if (input.category === "terraform") envVars[`TF_VAR_${input.key}`] = input.value;
  }

  for (const key of inheritedKeys) {
    const value = process.env[key];
    if (value) envVars[key] = value;
  }
  const run = normalizeRunVariables(runVariables);
  const priorityKeys = new Set<string>();
  for (const variable of workspace) {
    setEnvironmentValue(variable);
    if (run.length > 0 && variable.priority && variable.category === "terraform") priorityKeys.add(variable.key);
  }

  const runTfVarsLines: string[] = [];
  for (const variable of run) {
    if (variable.category === "env") setEnvironmentValue(variable);
    else if (phase === "plan" && !priorityKeys.has(variable.key)) {
      runTfVarsLines.push(terraformVariableLine(variable.key, variable.value, false));
    }
  }
  for (const variable of workspace) {
    if (variable.priority) setEnvironmentValue(variable);
  }
  for (const [key, value] of Object.entries(identity)) {
    if (typeof value === "string") envVars[key] = value;
  }
  return { envVars, runTfVarsLines };
}
