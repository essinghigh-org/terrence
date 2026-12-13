import { expect, test } from "bun:test";
import { parseRuntimeConfiguration } from "../../src/lib/runtime-config";
import { executorPolicyAllowsLocal } from "../../src/worker";

test("runtime configuration defaults to landlock and rejects unknown executor names", () => {
  expect(parseRuntimeConfiguration({}).TERRENCE_EXECUTOR_BACKEND).toBe("landlock");
  for (const backend of ["landlock", "container", "kubernetes", "agent", "microvm"] as const) {
    expect(parseRuntimeConfiguration({ TERRENCE_EXECUTOR_BACKEND: backend }).TERRENCE_EXECUTOR_BACKEND).toBe(backend);
  }
  expect(() => parseRuntimeConfiguration({ TERRENCE_EXECUTOR_BACKEND: "nonsense" })).toThrow(
    "TERRENCE_EXECUTOR_BACKEND must be",
  );
});

test("worker accepts local or remote in a project list without bypassing trust or isolation", () => {
  expect(executorPolicyAllowsLocal({}, null, null)).toBeNull();
  for (const allowedExecutionModes of ["local", "remote", "agent, local", " remote , agent "]) {
    const project = { allowedExecutionModes };
    expect(executorPolicyAllowsLocal({}, project, null)).toBeNull();
    expect(executorPolicyAllowsLocal({ trustedExecution: false }, project, null)).toContain("untrusted");
    expect(executorPolicyAllowsLocal({}, project, { requireHardIsolation: true })).toContain("hard isolation");
  }
  expect(executorPolicyAllowsLocal({ trustedExecution: true }, { allowedExecutionModes: "agent" }, null)).toContain(
    "Project restricts execution",
  );
});
