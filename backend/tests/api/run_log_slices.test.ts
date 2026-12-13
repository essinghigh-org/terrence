import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db, getQueryCount, resetQueryCount } from "../../src/db";
import { databaseUrl, isPostgres } from "../../src/db/driver";
import {
  archiveRunLogs,
  deleteRunLogArchive,
  readRunLogSlice,
  readRunLogs,
  readRunLogsPage,
} from "../../src/lib/run-logs";
import { apiTokens, logs, organizationMemberships, organizations, runs, users, workspaces } from "../../src/db/schema";

// Run-log slices (issue #585): raw endpoints must serve exact byte windows
// with O(window) cost, and over-cap runs must report truncation explicitly
// instead of cutting silently.
describe("run log slices", () => {
  const suffix = crypto.randomUUID();
  const userId = `user-${suffix}`;
  const orgId = `org-${suffix}`;
  const orgName = `logslice-org-${suffix}`;
  const auth = `user-token-${suffix}`;
  const workspaceId = `ws-logslice-${suffix}`;
  const runId = `run-logslice-${suffix}`;
  const bigRunId = `run-logslice-big-${suffix}`;

  const request = (path: string, headers: Record<string, string> = {}) =>
    app.handle(
      new Request(`http://terrence.test${path}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${auth}`, ...headers },
      }),
    );

  const rowText = (i: number): string => (i % 9 === 0 ? "" : `row-${i}-héllo-✓-${"x".repeat(i % 17)}`);

  beforeAll(async () => {
    await db.insert(users).values({ id: userId, username: userId, passwordHash: "unused" });
    await db.insert(organizations).values({ id: orgId, name: orgName });
    await db.insert(organizationMemberships).values({ id: crypto.randomUUID(), userId, orgId, role: "owner" });
    await db.insert(apiTokens).values({ id: crypto.randomUUID(), token: hashAuthenticationToken(auth), userId });
    await db.insert(workspaces).values({ id: workspaceId, name: `logslice-${suffix}`, orgId });
    await db.insert(runs).values({ id: runId, workspaceId, status: "errored", createdAt: Date.now() });
    await db.insert(runs).values({ id: bigRunId, workspaceId, status: "errored", createdAt: Date.now() });
    const base = Date.now();
    await db.insert(logs).values(
      Array.from({ length: 120 }, (_, i) => ({
        id: `logslice-${suffix}-${i}`,
        runId,
        phase: "apply",
        outputText: rowText(i),
        createdAt: base + i,
      })),
    );
  });

  afterAll(async () => {
    await deleteRunLogArchive(bigRunId);
    await db.delete(logs).where(eq(logs.runId, runId));
    await db.delete(logs).where(eq(logs.runId, bigRunId));
    await db.delete(runs).where(eq(runs.workspaceId, workspaceId));
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(apiTokens).where(eq(apiTokens.userId, userId));
    await db.delete(organizationMemberships).where(eq(organizationMemberships.orgId, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(users).where(eq(users.username, userId));
  });

  const sqlitePath = databaseUrl.replace(/^file:/, "");
  it.skipIf(isPostgres || sqlitePath === ":memory:")(
    "refreshes byte offsets and page order after writes on either SQLite connection",
    async () => {
      const first = { id: `first-${suffix}`, runId, phase: "plan", outputText: "one", createdAt: 1 };
      const last = { ...first, id: `last-${suffix}`, outputText: "two" };
      const peer = new Database(sqlitePath, { readwrite: true });
      try {
        await db.insert(logs).values([last, first]);
        const initial = await readRunLogSlice(runId, "plan", 0, 32);
        expect(Buffer.from(initial.bytes).toString()).toBe("one\ntwo");
        expect((await readRunLogSlice(runId, "plan", initial.totalBytes, 32)).bytes.length).toBe(0);
        await db.update(logs).set({ outputText: "one✓" }).where(eq(logs.id, first.id));
        const changed = await readRunLogSlice(runId, "plan", initial.totalBytes, 32);
        expect(Buffer.from(changed.bytes).toString()).toBe("two");
        expect(changed.totalCount).toBe(2);

        // Replace the first row's text and reorder the tie without changing
        // the number of rows, using a separate WAL writer.
        peer.run("update logs set output_text = ?, created_at = 2 where id = ?", ["hello", first.id]);
        const page = await readRunLogsPage(runId, { number: 1, size: 1 }, "plan");
        expect(page.logs).toEqual([last]);
        expect(page.totalCount).toBe(2);
        const reordered = await readRunLogSlice(runId, "plan", 3, 32);
        expect(Buffer.from(reordered.bytes).toString()).toBe("\nhello");
        expect(reordered.totalBytes).toBe(9);
        peer.run("delete from logs where id = ?", [first.id]);
        const deleted = await readRunLogSlice(runId, "plan", 3, 32);
        expect(deleted.totalBytes).toBe(3);
        expect(deleted.totalCount).toBe(1);
        expect(deleted.bytes.length).toBe(0);
      } finally {
        peer.close();
        await db.delete(logs).where(eq(logs.id, first.id));
        await db.delete(logs).where(eq(logs.id, last.id));
      }
    },
  );

  // Regression: 9952f23
  it("bounds default responses and slices a large row before loading it", async () => {
    const largeRunId = `run-logslice-large-row-${suffix}`;
    const output = "ordinary log output ".repeat(100_000);
    await db.insert(runs).values({ id: largeRunId, workspaceId, status: "errored", createdAt: Date.now() });
    await db.insert(logs).values({
      id: crypto.randomUUID(),
      runId: largeRunId,
      phase: "apply",
      outputText: output,
      createdAt: Date.now(),
    });
    try {
      const response = await request(`/api/v2/runs/${largeRunId}/apply/log`);
      const first = Buffer.from(await response.arrayBuffer());
      expect(first.length).toBe(1024 * 1024);
      expect(first).toEqual(Buffer.from(output).subarray(0, first.length));
      expect(response.headers.get("X-Terrence-Log-Truncated")).toBe("true");
      for (const limit of [first.length, first.length + 1, Number.MAX_SAFE_INTEGER]) {
        const continuation = await readRunLogSlice(largeRunId, "apply", first.length, limit);
        expect(Buffer.concat([first, continuation.bytes])).toEqual(Buffer.from(output));
        expect(continuation.totalBytes).toBe(output.length);
        expect(continuation.truncated).toBe(false);
      }
      const empty = await readRunLogSlice(largeRunId, "apply", 0, 0);
      expect(empty.bytes.length).toBe(0);
      expect(empty.totalBytes).toBe(Buffer.byteLength(output));
      expect(empty.totalCount).toBe(1);
    } finally {
      await db.delete(logs).where(eq(logs.runId, largeRunId));
      await db.delete(runs).where(eq(runs.id, largeRunId));
    }
  });

  // Regression: 2d02794 c59d4c3
  it("reports the true total on over-cap runs and marks archived truncation", async () => {
    const base = Date.now();
    // One real stream crosses both the per-response row budget and the
    // retention limit. Resume by byte offset, including the next separator.
    const lines = Array.from({ length: 16_389 }, (_, i) => `line-${i}`);
    const total = lines.length;
    for (let start = 0; start < total; start += 500) {
      await db.insert(logs).values(
        lines.slice(start, start + 500).map((outputText, i) => ({
          id: `logslice-big-${suffix}-${start + i}`,
          runId: bigRunId,
          phase: "apply",
          outputText,
          createdAt: base + start + i,
        })),
      );
    }

    const boundedLiveRows = await readRunLogs(bigRunId);
    expect(boundedLiveRows.map((row) => row.outputText)).toEqual(lines.slice(-10_000));
    const live = await readRunLogsPage(bigRunId, { number: 1, size: 20 });
    expect(live.totalCount).toBe(total);
    expect(live.truncated).toBe(false);

    const first = await readRunLogSlice(bigRunId, "apply", 0, Number.POSITIVE_INFINITY);
    expect(first.totalCount).toBe(total);
    expect(first.truncated).toBe(true);
    expect(first.bytes.length).toBe(lines.slice(0, 16_384).join("\n").length);
    const rest = await readRunLogSlice(bigRunId, "apply", first.bytes.length, 4096);
    expect(rest.truncated).toBe(false);
    expect(Buffer.concat([first.bytes, rest.bytes]).toString()).toBe(lines.join("\n"));

    const previous = process.env["TERRENCE_QUERY_COUNT"];
    process.env["TERRENCE_QUERY_COUNT"] = "1";
    try {
      resetQueryCount();
      expect(await archiveRunLogs(bigRunId)).toBe(true);
      // Count, size snapshot and payload, independent of the chunk count.
      expect(getQueryCount()).toBeGreaterThan(0);
      expect(getQueryCount()).toBeLessThanOrEqual(3);
    } finally {
      if (previous === undefined) delete process.env["TERRENCE_QUERY_COUNT"];
      else process.env["TERRENCE_QUERY_COUNT"] = previous;
    }
    await db.delete(logs).where(eq(logs.runId, bigRunId));
    for (const phase of [undefined, "apply"]) {
      expect(await readRunLogs(bigRunId, phase)).toEqual(boundedLiveRows);
    }

    const archived = await readRunLogSlice(bigRunId, "apply", 0, Number.POSITIVE_INFINITY);
    expect(archived.truncated).toBe(true);
    expect(archived.totalCount).toBe(total);
    expect(Buffer.from(archived.bytes).toString()).toBe(lines.slice(-10_000).join("\n"));

    const archivedPage = await readRunLogsPage(bigRunId, { number: 1, size: 20 });
    expect(archivedPage.totalCount).toBe(total);
    expect(archivedPage.truncated).toBe(true);
  });

  it("serves byte ranges and consistent log totals through both HTTP views", async () => {
    const reference = Buffer.from(Array.from({ length: 120 }, (_, i) => rowText(i)).join("\n"));
    const full = await request(`/api/v2/runs/${runId}/apply/log`);
    expect(full.status).toBe(200);
    expect(full.headers.get("X-Terrence-Log-Truncated")).toBe("false");
    const totalBytes = Number(full.headers.get("X-Terrence-Log-Total-Bytes"));
    expect(totalBytes).toBe(reference.length);
    expect(Buffer.from(await full.arrayBuffer())).toEqual(reference);

    // A polling client can stop inside a UTF-8 character and resume with the next byte.
    const offset = reference.indexOf("é") + 1;
    const window = await request(`/api/v2/runs/${runId}/apply/log?offset=${offset}&limit=3`);
    expect(Buffer.from(await window.arrayBuffer())).toEqual(reference.subarray(offset, offset + 3));
    expect(Number(window.headers.get("X-Terrence-Log-Total-Bytes"))).toBe(totalBytes);

    const paged = await request(`/api/v2/runs/${runId}/logs?page[number]=1&page[size]=20`);
    expect(paged.status).toBe(200);
    const document = (await paged.json()) as { meta: { truncated: boolean; pagination: { "total-count": number } } };
    expect(document.meta.truncated).toBe(false);
    expect(document.meta.pagination["total-count"]).toBe(120);
  });
});
