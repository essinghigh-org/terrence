import { expect, it } from "bun:test";
import * as fc from "fast-check";
import { buildRunInputs, normalizeRunVariables, runVariablesForWrite } from "../../src/lib/run-variables";

it("preserves legacy Terraform inputs while skipping malformed stored entries", () => {
  expect(
    normalizeRunVariables([null, { key: 42, value: "v" }, { key: "missing" }, { key: "region", value: "gb" }]),
  ).toEqual([{ key: "region", value: "gb", category: "terraform", sensitive: false }]);
  expect(normalizeRunVariables(undefined)).toEqual([]);
});

// Issues #577, #607 and #608.
// Regression: 2a8774a 26ced77 4b99ac8
it("keeps per-run variables and category precedence through encryption, plan and apply", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.string({ unit: "binary", maxLength: 80 }),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      async (value, sensitive, envPriority, tfPriority) => {
        const key = "DEPLOY_REGION";
        const workspace = [
          { key, category: "terraform", value: "workspace-tf", priority: tfPriority },
          { key, category: "env", value: "workspace-env", priority: envPriority },
          { key: "ws_secret", category: "terraform", value: "workspace-token", sensitive: true },
        ];
        const run = await runVariablesForWrite([
          { key, value, sensitive },
          { key, value: "run-env", category: "env", sensitive },
        ]);
        if (sensitive) expect(run.every((v) => v.value === "" && v.valueEncrypted !== undefined)).toBe(true);
        const plan = buildRunInputs("plan", workspace, run, { TF_CLI_CONFIG_FILE: "/plan" });
        const apply = buildRunInputs("apply", workspace, run, { TF_CLI_CONFIG_FILE: "/apply" });
        expect(plan.envVars).toEqual({ ...apply.envVars, TF_CLI_CONFIG_FILE: "/plan" });
        expect(apply.envVars["TF_CLI_CONFIG_FILE"]).toBe("/apply");
        expect(plan.envVars[key]).toBe(envPriority ? "workspace-env" : "run-env");
        expect(plan.envVars["TF_VAR_DEPLOY_REGION"]).toBeUndefined();
        expect(plan.envVars["TF_VAR_ws_secret"]).toBe("workspace-token");
        expect(apply.runTfVarsLines).toEqual([]);
        if (tfPriority) expect(plan.runTfVarsLines).toEqual([]);
        else {
          expect(plan.runTfVarsLines).toHaveLength(1);
          const line = plan.runTfVarsLines[0] ?? "";
          expect(line).toStartWith(`${key} = "`);
          const quoted = line
            .slice(key.length + 3)
            .replaceAll("$${", "${")
            .replaceAll("%%{", "%{");
          expect(JSON.parse(quoted)).toBe(value);
        }
      },
    ),
    { seed: 607, numRuns: 48 },
  );
});

it("honors credential and executable overrides only from the worker", () => {
  const variables = ["LD_PRELOAD", "PATH", "TF_CLI_CONFIG_FILE", "BASH_ENV"].map((key) => ({
    key,
    value: "overridden",
    category: "env",
  }));
  for (const phase of ["plan", "apply"] as const) {
    const { envVars } = buildRunInputs(phase, variables, variables, { TF_CLI_CONFIG_FILE: "/worker-config" });
    expect(envVars["TF_CLI_CONFIG_FILE"]).toBe("/worker-config");
    expect(envVars["PATH"]).toBe(process.env["PATH"]);
    expect(envVars["BASH_ENV"]).toBeUndefined();
    expect(envVars["LD_PRELOAD"]).toBeUndefined();
  }
});

it("rejects misspelled network policies instead of silently allowing traffic", async () => {
  const { runNetPolicy } = await import("../../src/lib/sandbox");
  const previous = process.env["TERRENCE_RUN_NET_POLICY"];
  try {
    process.env["TERRENCE_RUN_NET_POLICY"] = "deny-all";
    expect(() => runNetPolicy()).toThrow("must be allow or deny");
  } finally {
    if (previous === undefined) delete process.env["TERRENCE_RUN_NET_POLICY"];
    else process.env["TERRENCE_RUN_NET_POLICY"] = previous;
  }
});
