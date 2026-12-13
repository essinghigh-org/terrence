import { afterEach, describe, expect, test } from "bun:test";
import { readFile, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import {
  captureProcessOutput,
  PROCESS_OUTPUT_PREVIEW_CHARS,
  writeProcessOutputFile,
} from "../../src/lib/process-output";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("process output capture", () => {
  // Regression: 7290773
  test("spool bytes and bounded previews are invariant under UTF-8 chunk splits", async () => {
    const directory = await mkdtemp(join(tmpdir(), "terrence-process-output-chunks-"));
    temporaryDirectories.push(directory);
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: -2, max: 2 }), fc.integer({ min: 1, max: 7 }), async (delta, split) => {
        const text = "✓🚀é" + "x".repeat(PROCESS_OUTPUT_PREVIEW_CHARS - 4 + delta);
        const bytes = Buffer.from(text);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes.subarray(0, split));
            controller.enqueue(bytes.subarray(split));
            controller.close();
          },
        });
        const { stdout } = await captureProcessOutput(stream, undefined, directory, "split");
        expect(stdout.bytes).toBe(bytes.length);
        expect(await readFile(stdout.path)).toEqual(bytes);
        expect(stdout.preview).toBe(text.slice(0, PROCESS_OUTPUT_PREVIEW_CHARS));
        expect(stdout.truncated).toBe(delta > 0);
      }),
      {
        seed: 553,
        numRuns: 14,
        examples: [
          [0, 1],
          [-1, 5],
          [1, 7],
        ],
      },
    );
  });

  test("spools large streams while keeping bounded previews and lossless files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "terrence-process-output-test-"));
    temporaryDirectories.push(directory);
    const child = Bun.spawn(
      ["python3", "-c", "import sys; sys.stdout.write('o' * 200000); sys.stderr.write('e' * 300000)"],
      { stdout: "pipe", stderr: "pipe" },
    );

    const captured = await captureProcessOutput(child.stdout, child.stderr, directory, "large-output");
    expect(await child.exited).toBe(0);
    expect(captured.stdout.bytes).toBe(200000);
    expect(captured.stderr.bytes).toBe(300000);
    expect(captured.stdout.preview).toHaveLength(PROCESS_OUTPUT_PREVIEW_CHARS);
    expect(captured.stderr.preview).toHaveLength(PROCESS_OUTPUT_PREVIEW_CHARS);
    expect(captured.stdout.truncated).toBe(true);
    expect(captured.stderr.truncated).toBe(true);
    expect(await readFile(captured.stdout.path, "utf8")).toHaveLength(200000);
    expect(await readFile(captured.stderr.path, "utf8")).toHaveLength(300000);

    const artifactPath = join(directory, "combined.log");
    await writeProcessOutputFile(artifactPath, [
      "stdout:\n",
      { path: captured.stdout.path },
      "\nstderr:\n",
      { path: captured.stderr.path },
    ]);
    const artifact = await readFile(artifactPath, "utf8");
    expect(artifact.startsWith("stdout:\n" + "o".repeat(200000) + "\nstderr:\n")).toBe(true);
    expect(artifact.endsWith("e".repeat(300000))).toBe(true);
  });

  test("cancellation stops a stalled capture and leaves no output files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "terrence-process-output-cancel-"));
    temporaryDirectories.push(directory);
    const child = Bun.spawn([process.execPath, "-e", "setInterval(() => process.stdout.write('x'), 10)"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const controller = new AbortController();
    const capture = captureProcessOutput(child.stdout, child.stderr, directory, "cancel", {
      signal: controller.signal,
    });
    await Bun.sleep(30);
    controller.abort(new Error("capture canceled"));
    const failure = await capture.catch((error: unknown): unknown => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("capture canceled");
    child.kill("SIGKILL");
    await child.exited;
    expect(await readdir(directory)).toEqual([]);
  });

  // Regression: c47bb87
  test("does not follow substituted spool symlinks", async () => {
    const directory = await mkdtemp(join(tmpdir(), "terrence-process-output-symlink-"));
    temporaryDirectories.push(directory);
    const secretPath = join(directory, "secret");
    const spoolPath = join(directory, "captured.stdout");
    const artifactPath = join(directory, "combined.log");
    await writeFile(secretPath, "control-plane-secret");
    await symlink(secretPath, spoolPath);

    for (const prefix of [[], ["stdout:\n"], ["stdout:\n", "safe output", "\nstderr:\n"]]) {
      const failure = await writeProcessOutputFile(artifactPath, [...prefix, { path: spoolPath }]).catch(
        (error: unknown): unknown => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect(await Bun.file(artifactPath).exists()).toBe(false);
      expect(await readFile(secretPath, "utf8")).toBe("control-plane-secret");
    }
  });
});
