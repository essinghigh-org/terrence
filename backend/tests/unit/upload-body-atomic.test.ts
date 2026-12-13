import { afterEach, expect, test } from "bun:test";
import * as fc from "fast-check";
import { rejects } from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { persistUploadBody } from "../../src/lib/upload-body";

const directories: string[] = [];
const url = "http://localhost/upload";

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "terrence-upload-"));
  directories.push(directory);
  return directory;
}

function upload(chunks: Uint8Array[], error?: { reason: unknown }): Request {
  // No buffering. A failure after a chunk must reach an already-started write.
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk !== undefined) controller.enqueue(chunk);
        else if (error !== undefined) controller.error(error.reason);
        else controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return new Request(url, { method: "PUT", body, duplex: "half" } as RequestInit & { duplex: "half" });
}

// Regression: 3b79a61 e9d0894
test("interruption after any number of chunks cannot publish partial bytes", async () => {
  const directory = await fixture();
  const path = join(directory, "artifact");
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.uint8Array({ minLength: 1, maxLength: 16 }), { maxLength: 4 }),
      fc.constantFrom(new Error("connection interrupted"), undefined, null, "disconnected"),
      async (chunks, reason) => {
        await writeFile(path, "previous");
        const request = upload([...chunks], { reason });
        await rejects(
          persistUploadBody(undefined, request, path, 1024),
          reason instanceof Error ? reason : /upload stream failed/,
        );
        expect(await readFile(path, "utf8")).toBe("previous");
        expect(await readdir(directory)).toEqual(["artifact"]);
      },
    ),
    { seed: 0x3b79a61, numRuns: 24, examples: [[[Uint8Array.of(0)], undefined]] },
  );
});

// Regression: 8ee80a1 cb204f0 3b79a61 e9d0894
test("only nonempty uploads within the byte limit and a live lease replace the artifact", async () => {
  const directory = await fixture();
  const path = join(directory, "artifact");
  await rejects(persistUploadBody(undefined, new Request(url), path, 1024), /empty/);
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.uint8Array({ maxLength: 32 }), { maxLength: 5 }),
      fc.constantFrom(-1, 0, 1),
      fc.boolean(),
      async (chunks, margin, live) => {
        const bytes = Buffer.concat(chunks);
        const limit = Math.max(0, bytes.length + margin);
        const failure =
          bytes.length === 0 ? /empty/ : bytes.length > limit ? /too-large/ : live ? null : /stale-agent-lease/;
        const view = Buffer.concat([Buffer.from("x"), bytes, Buffer.from("y")]).subarray(1, bytes.length + 1);
        for (const body of [view, new Blob([view]), undefined]) {
          await writeFile(path, "previous");
          const request = body === undefined ? upload([...chunks]) : new Request(url);
          const pending = persistUploadBody(body, request, path, limit, () => Promise.resolve(live));
          if (failure) await rejects(pending, failure);
          else expect(await pending).toBe(bytes.length);
          expect(await readFile(path)).toEqual(failure ? Buffer.from("previous") : bytes);
          expect(await readdir(directory)).toEqual(["artifact"]);
        }
      },
    ),
    {
      seed: 0x8ee80a1,
      numRuns: 32,
      examples: [
        [[], 0, true],
        [[Uint8Array.of(1), Uint8Array.of(2)], -1, true],
        [[Uint8Array.of(1)], 0, false],
        [[Uint8Array.of(1)], 0, true],
      ],
    },
  );
});
