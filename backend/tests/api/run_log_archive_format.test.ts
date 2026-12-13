import { expect, spyOn, test } from "bun:test";
import { mkdir, open, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import * as fc from "fast-check";
import { db } from "../../src/db";
import { logs, runs, workspaces } from "../../src/db/schema";
import {
  archiveRunLogs,
  deleteRunLogArchive,
  readRunLogSlice,
  readRunLogsPage,
  runLogArchivePath,
} from "../../src/lib/run-logs";
import { isStorageDegraded, resetStorageHealthForTests } from "../../src/lib/storage-health";
import { cleanupSeed, persistSeed, seedOrg } from "./compat_contract_helpers";

test("indexed archives select chunks, preserve byte windows and publish atomically", async () => {
  const seed = seedOrg("archive-format");
  const workspaceId = `ws-${seed.suffix}`;
  const runId = `run-${seed.suffix}`;
  const rows = Array.from({ length: 83 }, (_, i) => ({
    id: `log-${seed.suffix}-${String(i).padStart(3, "0")}`,
    runId,
    phase: i % 3 === 0 ? "plan" : "apply",
    outputText: i % 7 === 0 ? "" : `${i}:héllo-✓`,
    createdAt: Math.floor(i / 5),
  }));
  // Regression: 22ae619
  // Replay identical ranges on SQL and indexed archives. Tied timestamps,
  // empty lines and split UTF-8 characters must survive either storage path.
  const checkRanges = async (): Promise<void> => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("plan", "apply"),
        fc.nat(700),
        fc.nat(180),
        fc.integer({ min: 1, max: 34 }),
        async (phase, offset, limit, size) => {
          const phaseRows = rows.filter((row) => row.phase === phase);
          const stream = Buffer.from(phaseRows.map((row) => row.outputText).join("\n"));
          const window = await readRunLogSlice(runId, phase, offset, limit);
          expect(Buffer.from(window.bytes)).toEqual(stream.subarray(offset, offset + limit));
          expect(window.totalBytes).toBe(stream.length);
          expect(window.totalCount).toBe(phaseRows.length);
          const number = 1 + (offset % (Math.ceil(phaseRows.length / size) + 1));
          const page = await readRunLogsPage(runId, { number, size }, phase);
          expect(page.logs).toEqual(phaseRows.slice((number - 1) * size, number * size));
          expect(page.totalCount).toBe(phaseRows.length);
        },
      ),
      { seed: 670, numRuns: 20 },
    );
  };
  try {
    await persistSeed(seed);
    await db.insert(workspaces).values({ id: workspaceId, name: workspaceId, orgId: seed.orgId });
    await db.insert(runs).values({ id: runId, workspaceId, status: "errored", createdAt: Date.now() });
    await db.insert(logs).values([...rows].reverse());
    await checkRanges();
    expect(await archiveRunLogs(runId)).toBe(true);
    const path = runLogArchivePath(runId);
    const original = await readFile(path);
    expect(original.subarray(-4).toString()).toBe("TRL2");

    // Fail after one chunk has reached the temporary file. The old archive
    // must remain intact and the live rows must remain available to retention.
    const handle = await open(import.meta.filename, "r");
    const prototype = Object.getPrototypeOf(handle) as typeof handle;
    await handle.close();
    // Invoked with the current file handle via apply below.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const write = prototype.writeFile;
    let writes = 0;
    const failure = spyOn(prototype, "writeFile").mockImplementation(async function (
      this: typeof handle,
      ...args: Parameters<typeof write>
    ) {
      if (++writes === 2) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      await write.apply(this, args);
    });
    try {
      const error: unknown = await archiveRunLogs(runId).catch((error: unknown) => error);
      expect(error).toMatchObject({ code: "ENOSPC" });
      expect(isStorageDegraded()).toBe(true);
    } finally {
      failure.mockRestore();
      resetStorageHealthForTests();
    }
    expect(await readFile(path)).toEqual(original);
    expect((await readdir(dirname(path))).filter((name) => name.startsWith(`${runId}.json.gz.`))).toEqual([]);
    expect((await readRunLogsPage(runId, { number: 1, size: 100 })).logs).toHaveLength(83);
    await db.delete(logs).where(eq(logs.runId, runId));
    await checkRanges();

    const applyRows = rows.filter((row) => row.phase === "apply");
    expect((await readRunLogsPage(runId, { number: 2, size: 20 }, "apply")).logs).toEqual(applyRows.slice(20, 40));
    const bytes = Buffer.from(applyRows.map((row) => row.outputText).join("\n"));
    for (const offset of [0, 1, 9, 31, 150, bytes.length - 1, bytes.length, bytes.length + 1]) {
      for (const limit of [0, 1, 2, 17, Infinity]) {
        const window = await readRunLogSlice(runId, "apply", offset, limit);
        expect(Buffer.from(window.bytes)).toEqual(bytes.subarray(offset, offset + limit));
        expect(window.totalBytes).toBe(bytes.length);
      }
    }

    // A repeated EOF poll needs no more file contents. A page confined
    // to one chunk should only read that chunk, even after a phase read.
    const reads = spyOn(prototype, "read");
    try {
      expect((await readRunLogSlice(runId, "apply", bytes.length, 4096)).bytes.length).toBe(0);
      expect(reads).toHaveBeenCalledTimes(0);
      expect((await readRunLogsPage(runId, { number: 1, size: 20 })).logs).toEqual(rows.slice(0, 20));
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
    // An in-place, same-length rewrite must invalidate even a warm index.
    const brokenIndex = Buffer.from(original);
    const indexLength = original.readUInt32LE(original.length - 8);
    brokenIndex[original.length - 8 - indexLength] = 0;
    await writeFile(path, brokenIndex);
    const invalidIndex: unknown = await readRunLogSlice(runId, "apply", bytes.length, 4096).catch(
      (error: unknown) => error,
    );
    expect(invalidIndex).toBeInstanceOf(Error);

    // An unreadable first chunk must not affect a page in the final chunk.
    const corrupt = Buffer.from(original);
    corrupt[0] = 0;
    await writeFile(path, corrupt);
    expect((await readRunLogsPage(runId, { number: 3, size: 32 })).logs).toEqual(rows.slice(64));
    const error: unknown = await readRunLogsPage(runId, { number: 1, size: 20 }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);

    const previous = await readFile(path);
    await db.insert(logs).values({ ...rows[0]!, outputText: "x".repeat(1024 * 1024 + 1) });
    const oversize: unknown = await archiveRunLogs(runId).catch((error: unknown) => error);
    expect(oversize).toBeInstanceOf(Error);
    expect(await readFile(path)).toEqual(previous);
    expect((await readRunLogsPage(runId, { number: 1, size: 20 })).totalCount).toBe(1);
    // Admission happens before any DB or archive read, and failures release it.
    const queued = Array.from({ length: 33 }, async () => archiveRunLogs(`missing-${seed.suffix}`));
    const settled = await Promise.allSettled(queued);
    expect(settled.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await archiveRunLogs(`missing-${seed.suffix}`)).toBe(false);
  } finally {
    await deleteRunLogArchive(runId);
    await db.delete(logs).where(eq(logs.runId, runId));
    await db.delete(runs).where(eq(runs.id, runId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await cleanupSeed(seed);
  }
});

// Regression: 67b62fa
test("distinguishes missing legacy logs from damaged or misplaced backups", async () => {
  const runId = `run-${crypto.randomUUID()}`;
  const path = runLogArchivePath(runId);
  const page = () => readRunLogsPage(runId, { number: 1, size: 1 }, "apply");
  const plan = { id: "1", runId, phase: "plan", outputText: "plan", createdAt: 1 };
  const apply = { ...plan, id: "2", phase: "apply", outputText: "héllo" };
  const rows = [plan, apply];
  const envelope = { version: 1, totalCount: rows.length, truncated: false, logs: rows };
  const encode = (data: unknown) => gzipSync(JSON.stringify(data));
  await mkdir(dirname(path), { recursive: true });
  try {
    expect((await page()).logs).toEqual([]);
    for (const backup of [rows, envelope]) {
      await writeFile(path, encode(backup));
      expect(await page()).toEqual({ logs: [apply], totalCount: 1, truncated: false });
      expect(Buffer.from((await readRunLogSlice(runId, "apply", 2, 2)).bytes)).toEqual(
        Buffer.from(apply.outputText).subarray(2, 4),
      );
    }
    await writeFile(path, encode(envelope).subarray(0, 18));
    expect(page()).rejects.toThrow();
    for (const damaged of [
      { ...envelope, totalCount: 1 },
      { ...envelope, truncated: "false" },
      [{ ...apply, runId: "another-run" }],
      { ...envelope, logs: [plan, { ...apply, id: plan.id }] },
    ]) {
      await writeFile(path, encode(damaged));
      expect(page()).rejects.toThrow("Invalid run log archive format");
    }
  } finally {
    await deleteRunLogArchive(runId);
  }
});
