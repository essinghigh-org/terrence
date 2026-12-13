import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRunInputs } from "../../src/lib/run-variables";
import { RunSandbox } from "../../src/lib/sandbox";

test("the worker sends declared inputs to child processes without inheriting controller credentials", async () => {
  const keys = ["TERRENCE_TOKEN_HASH_SECRET", "SIGNED_URL_SECRET", "ENCRYPTION_PASSWORD", "JWT_SECRET"];
  const saved = keys.map((key) => process.env[key]);
  const cwd = await mkdtemp(join(tmpdir(), "terrence-env-test-"));
  try {
    for (const key of keys) process.env[key] = "controller-only";
    const { envVars } = buildRunInputs("plan", [], [{ key: "WORKSPACE_REGION", category: "env", value: "gb" }], {});
    const child =
      RunSandbox.isUsable() && RunSandbox.hasRunner()
        ? new RunSandbox().spawn(["/usr/bin/env"], { cwd, env: envVars })
        : Bun.spawn(["/usr/bin/env"], { cwd, env: envVars, stdout: "pipe" });
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(code).toBe(0);
    const entries = stdout.split("\n");
    expect(entries.includes("WORKSPACE_REGION=gb")).toBe(true);
    const names = new Set(entries.map((entry) => entry.split("=", 1)[0]));
    for (const key of ["DATABASE_URL", ...keys]) expect(names.has(key)).toBe(false);
    expect(stdout.includes("controller-only")).toBe(false);
  } finally {
    for (const [i, key] of keys.entries()) {
      const value = saved[i];
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    await rm(cwd, { recursive: true, force: true });
  }
});
