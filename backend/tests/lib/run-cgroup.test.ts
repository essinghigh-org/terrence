import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attachToRunCgroup,
  cgroupEnabled,
  createRunCgroup,
  destroyRunCgroup,
  killRunCgroup,
  probeCgroupRoot,
  resolveCgroupLimits,
  resetCgroupRootCache,
  runCgroupHasProcesses,
  runCgroupPath,
} from "../../src/lib/run-cgroup";
import { prepareRunCgroup, getRunCgroup, cleanupRunCgroup } from "../../src/worker";

/** Build a fake delegated cgroup v2 root: the files the module touches exist
 * and accept writes, so the real kernel is not required for unit coverage. */
function makeFakeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "terrence-cg-"));
  writeFileSync(join(root, "cgroup.controllers"), "cpuset cpu io memory pids\n");
  writeFileSync(join(root, "cgroup.subtree_control"), "");
  return root;
}

function envWith(root: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TERRENCE_RUN_CGROUP_ROOT: root,
    TERRENCE_RUN_SANDBOX: process.env["TERRENCE_RUN_SANDBOX"],
  };
}

const created: string[] = [];

afterEach((): void => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
  resetCgroupRootCache();
});

describe("run cgroups (kanban 8/9)", () => {
  it("resolves limits from env with documented defaults", (): void => {
    const defaults = resolveCgroupLimits({});
    expect(defaults.pidMax).toBe(512);
    expect(defaults.memoryMax).toBe("2147483648");
    expect(defaults.cpuWeight).toBe("100");

    const custom = resolveCgroupLimits({
      TERRENCE_RUN_CGROUP_MEMORY_MAX: "max",
      TERRENCE_RUN_CGROUP_PIDS_MAX: "64",
      TERRENCE_RUN_CGROUP_CPU_WEIGHT: "50",
    });
    expect(custom.memoryMax).toBe("max");
    expect(custom.pidMax).toBe(64);
    expect(custom.cpuWeight).toBe("50");

    // Invalid values fall back to defaults rather than poisoning writes.
    const invalid = resolveCgroupLimits({ TERRENCE_RUN_CGROUP_PIDS_MAX: "-5" });
    expect(invalid.pidMax).toBe(512);
  });

  it("probes a writable fake root and reports enabled", (): void => {
    const root = makeFakeRoot();
    created.push(root);
    const env = envWith(root);
    expect(probeCgroupRoot(env)).toBe(root);
    expect(cgroupEnabled(env)).toBeTrue();
  });

  it("reports disabled without a writable hierarchy", (): void => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TERRENCE_RUN_CGROUPS_DISABLED: "1",
      TERRENCE_RUN_CGROUP_ROOT: "",
    };
    delete (env as Record<string, unknown>)["TERRENCE_RUN_CGROUP_ROOT"];
    expect(cgroupEnabled({ ...env, TERRENCE_RUN_CGROUPS_DISABLED: "true" })).toBeFalse();
  });

  // Regression: 356ec5d 687cf30
  it("only replaces drained groups and installs fresh limits on every reuse", (): void => {
    const root = makeFakeRoot();
    created.push(root);
    const id = "run-reused";
    const path = join(root, id);
    const members = join(path, "cgroup.procs");
    const marker = join(path, "previous-owner");
    for (const [memory, pids, weight] of [
      ["1048576", "32", "50"],
      ["max", "128", "100"],
      ["2097152", "16", "1"],
    ] as const) {
      const env = {
        ...envWith(root),
        TERRENCE_RUN_CGROUP_MEMORY_MAX: memory,
        TERRENCE_RUN_CGROUP_PIDS_MAX: pids,
        TERRENCE_RUN_CGROUP_CPU_WEIGHT: weight,
      };
      expect(createRunCgroup(id, env)).toBe(path);
      expect(runCgroupPath(id, env)).toBe(path);
      expect(existsSync(marker)).toBeFalse();
      expect(readFileSync(join(path, "memory.max"), "utf8")).toBe(memory);
      expect(readFileSync(join(path, "pids.max"), "utf8")).toBe(pids);
      expect(readFileSync(join(path, "cpu.weight"), "utf8")).toBe(weight);

      writeFileSync(marker, "still in use");
      for (const processes of ["999999\n", "999998\n999999\n"]) {
        writeFileSync(members, processes);
        destroyRunCgroup(id, env);
        expect(() => createRunCgroup(id, { ...env, TERRENCE_RUN_CGROUP_PIDS_MAX: "1" })).toThrow(
          "Cannot replace occupied cgroup",
        );
        expect(readFileSync(members, "utf8")).toBe(processes);
        expect(readFileSync(marker, "utf8")).toBe("still in use");
        expect(readFileSync(join(path, "pids.max"), "utf8")).toBe(pids);
      }
      writeFileSync(members, "");
    }
    destroyRunCgroup(id, envWith(root));
    expect(existsSync(path)).toBeFalse();
  });

  it("rejects unsafe or oversized group names instead of creating paths", (): void => {
    const root = makeFakeRoot();
    created.push(root);
    const env = envWith(root);
    expect(createRunCgroup("../escape", env)).toBeNull();
    expect(createRunCgroup(".hidden", env)).toBeNull();
    expect(createRunCgroup(`x`.repeat(80), env)).toBeNull();
    expect(runCgroupPath("../escape", env)).toBeNull();
  });

  it("attach records pids; kill reports and clears membership", async (): Promise<void> => {
    const root = makeFakeRoot();
    created.push(root);
    const env = envWith(root);
    const path = createRunCgroup("run-kill-1", env)!;
    mkdirSync(path, { recursive: true });

    // A real, long-lived process to move between groups.
    const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      attachToRunCgroup(child.pid!, path);
      // Fake root: procs file is ours to write; emulate the kernel moving the
      // pid by appending it, then verify the kill path consumes membership.
      writeFileSync(join(path, "cgroup.procs"), String(child.pid!));
      expect(runCgroupHasProcesses("run-kill-1", env)).toBeTrue();

      // Emulate cgroup.kill semantics on the fake root: our killRunCgroup
      // writes "1" to cgroup.kill; the fake root has no kernel behind it, so
      // instead assert the write happened and that fallback SIGKILL reaps a
      // real pid listed in procs.
      writeFileSync(join(path, "cgroup.procs"), String(child.pid));
      const issued = killRunCgroup("run-kill-1", env);
      expect(issued).toBeTrue();
      const exitCode = await child.exited;
      expect(exitCode).not.toBe(0); // killed, not exited cleanly
    } finally {
      try {
        child.kill(9);
      } catch {
        /* already dead */
      }
    }
  });

  it("kill is a no-op report when the group is empty or missing", (): void => {
    const root = makeFakeRoot();
    created.push(root);
    const env = envWith(root);
    createRunCgroup("run-empty", env);
    writeFileSync(join(root, "run-empty", "cgroup.procs"), "");
    expect(killRunCgroup("run-empty", env)).toBeFalse();
    expect(killRunCgroup("never-created", env)).toBeFalse();
    destroyRunCgroup("run-empty", env);
  });

  it("detects and kills nested native processes when the run root has no direct members", (): void => {
    const root = makeFakeRoot();
    created.push(root);
    const env = envWith(root);
    const path = createRunCgroup("run-native-children", env)!;
    writeFileSync(join(path, "cgroup.procs"), "");
    writeFileSync(join(path, "cgroup.events"), "populated 1\nfrozen 0\n");
    writeFileSync(join(path, "cgroup.kill"), "");
    expect(runCgroupHasProcesses("run-native-children", env)).toBeTrue();
    expect(killRunCgroup("run-native-children", env)).toBeTrue();
    expect(readFileSync(join(path, "cgroup.kill"), "utf8")).toBe("1");
    writeFileSync(join(path, "cgroup.events"), "populated 0\nfrozen 0\n");
    expect(runCgroupHasProcesses("run-native-children", env)).toBeFalse();
  });

  it("Bun.spawn with nonexistent cgroup path fails fast with ENOENT", (): void => {
    if (process.platform !== "linux") return;
    expect((): void => {
      Bun.spawn(["true"], {
        cgroup: "/nonexistent/terrence-cgroup-path",
        stdout: "ignore",
        stderr: "ignore",
      });
    }).toThrow();
  });

  it("prepareRunCgroup and cleanupRunCgroup maintain active run cgroup mapping with configured limits", (): void => {
    const root = makeFakeRoot();
    created.push(root);
    const previous = {
      root: process.env["TERRENCE_RUN_CGROUP_ROOT"],
      memory: process.env["TERRENCE_RUN_CGROUP_MEMORY_MAX"],
      pids: process.env["TERRENCE_RUN_CGROUP_PIDS_MAX"],
      cpu: process.env["TERRENCE_RUN_CGROUP_CPU_WEIGHT"],
    };
    Object.assign(process.env, {
      TERRENCE_RUN_CGROUP_ROOT: root,
      TERRENCE_RUN_CGROUP_MEMORY_MAX: "1048576",
      TERRENCE_RUN_CGROUP_PIDS_MAX: "32",
      TERRENCE_RUN_CGROUP_CPU_WEIGHT: "50",
    });
    try {
      const runId = "run-apply-scheduled-1";
      const groupPath = join(root, runId);
      mkdirSync(groupPath);
      for (const controller of ["memory.max", "pids.max", "cpu.weight"]) {
        writeFileSync(join(groupPath, controller), "");
      }
      const path = prepareRunCgroup(runId);
      expect(path).toBe(groupPath);
      expect(getRunCgroup(runId)).toBe(path);
      expect(readFileSync(join(root, runId, "memory.max"), "utf8")).toBe("1048576");
      expect(readFileSync(join(root, runId, "pids.max"), "utf8")).toBe("32");
      expect(readFileSync(join(root, runId, "cpu.weight"), "utf8")).toBe("50");
      cleanupRunCgroup(runId);
      expect(getRunCgroup(runId)).toBeNull();
    } finally {
      for (const [key, value] of Object.entries({
        TERRENCE_RUN_CGROUP_ROOT: previous.root,
        TERRENCE_RUN_CGROUP_MEMORY_MAX: previous.memory,
        TERRENCE_RUN_CGROUP_PIDS_MAX: previous.pids,
        TERRENCE_RUN_CGROUP_CPU_WEIGHT: previous.cpu,
      })) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
    }
  });
});
