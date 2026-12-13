import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import { access, mkdir, open, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { and, asc, desc, count, eq, inArray, sql } from "drizzle-orm";
import { db, rawQueryAll } from "../db";
import { isPostgres } from "../db/driver";
import { logs } from "../db/schema";
import { isDiskFullError, markStorageDegraded } from "./storage-health";
import { recordFailure } from "./process-metrics";

export type StoredRunLog = Readonly<
  Pick<typeof logs.$inferSelect, "id" | "runId" | "phase" | "outputText" | "createdAt">
>;
export type RunLogPage = Readonly<{ number: number; size: number }>;

const storageDirectory = resolve(process.env["STORAGE_DIR"] ?? join(import.meta.dir, "../../storage"), "run-logs");

export function runLogArchivePath(runId: string): string {
  return join(storageDirectory, `${runId}.json.gz`);
}

const MAX_RUN_LOGS_PER_RUN = 10000;

type RunLogArchiveEnvelope = Readonly<{
  version: 1;
  /** True when the run produced more rows than the archive keeps. */
  truncated: boolean;
  /** True row count at archive time (may exceed logs.length). */
  totalCount: number;
  logs: StoredRunLog[];
}>;

function isArchiveEnvelope(value: unknown): value is RunLogArchiveEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const envelope = value as Record<string, unknown>;
  return (
    envelope["version"] === 1 &&
    Array.isArray(envelope["logs"]) &&
    typeof envelope["truncated"] === "boolean" &&
    Number.isSafeInteger(envelope["totalCount"]) &&
    (envelope["totalCount"] as number) >= envelope["logs"].length
  );
}

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const ARCHIVE_MAGIC = Buffer.from("TRL2");
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_INDEX_BYTES = 4 * 1024 * 1024;
const CHUNK_ROWS = 32;
const CHUNK_BYTES = 256 * 1024;
const MAX_ROW_BYTES = 1024 * 1024;
const MAX_CHUNK_JSON_BYTES = 8 * 1024 * 1024;
type ArchiveRow = Readonly<{ id: string; phase: string; length: number }>;
type ArchiveChunk = Readonly<{ offset: number; length: number; rows: readonly ArchiveRow[] }>;
type ArchiveIndex = Readonly<{ version: 2; totalCount: number; truncated: boolean; chunks: ArchiveChunk[] }>;
type LogStream = Readonly<{ rows: readonly ArchiveRow[]; ends: readonly number[] }>;
type LogIndex = Readonly<{
  rows: readonly ArchiveRow[];
  phases: Readonly<Pick<ReadonlyMap<string, LogStream>, "get">>;
}>;
type ArchiveSelection = (index: LogIndex) => readonly ArchiveRow[];

function indexLogRows(rows: readonly ArchiveRow[]): LogIndex {
  const phases = new Map<string, { rows: ArchiveRow[]; ends: number[] }>();
  for (const row of rows) {
    let stream = phases.get(row.phase);
    if (stream === undefined) {
      stream = { rows: [], ends: [] };
      phases.set(row.phase, stream);
    }
    stream.rows.push(row);
    // The newline between adjacent rows belongs to the following row.
    stream.ends.push((stream.ends.at(-1) ?? -1) + 1 + row.length);
  }
  return { rows, phases };
}

function phaseRows(index: LogIndex, phase?: string): readonly ArchiveRow[] {
  return phase === undefined ? index.rows : (index.phases.get(phase)?.rows ?? []);
}

// ponytail: one archive operation at a time bounds compression/read buffers;
// increase concurrency only after measuring memory with the archive load check.
let archiveTail: Promise<unknown> = Promise.resolve();
let pendingArchives = 0;
async function withArchiveSlot<T>(operation: () => Promise<T>): Promise<T> {
  if (pendingArchives >= 32) throw new Error("Run log archive queue is full");
  pendingArchives++;
  const result = archiveTail.then(operation);
  archiveTail = result.catch((): void => undefined);
  return result.finally((): void => {
    pendingArchives--;
  });
}

async function snapshotLogSizes(
  runId: string,
): Promise<{ totalCount: number; sizes: { id: string; phase: string; length: number }[] }> {
  const [countRow] = await db.select({ total: count() }).from(logs).where(eq(logs.runId, runId));
  const totalCount = countRow?.total ?? 0;
  if (totalCount === 0) return { totalCount, sizes: [] };
  const sizes = (
    await db
      .select({ id: logs.id, phase: logs.phase, length: outputByteLength })
      .from(logs)
      .where(eq(logs.runId, runId))
      .orderBy(desc(logs.createdAt), desc(logs.id))
      .limit(MAX_RUN_LOGS_PER_RUN)
  ).reverse();
  // Another sweep can publish and remove all live rows between reads.
  // Never replace that archive with an empty or partially read window.
  if (sizes.length === 0) return { totalCount: 0, sizes: [] };
  if (sizes.length !== Math.min(totalCount, MAX_RUN_LOGS_PER_RUN)) {
    throw new Error("Run logs changed during archival; live logs retained");
  }
  if (
    sizes.some((row): boolean => row.length > MAX_ROW_BYTES) ||
    sizes.reduce((total, row): number => total + row.length, 0) > MAX_ARCHIVE_BYTES
  ) {
    throw new Error("Run log archive exceeds 64 MiB or a row exceeds 1 MiB; live logs retained");
  }
  return { totalCount, sizes };
}

function verifyArchivedRows(
  allRows: readonly Readonly<{ id: string; phase: string; outputText: string }>[],
  sizes: readonly ArchiveRow[],
): void {
  if (
    allRows.length !== sizes.length ||
    allRows.some(
      (row, i): boolean =>
        row.id !== sizes[i]?.id ||
        row.phase !== sizes[i]?.phase ||
        Buffer.byteLength(row.outputText) !== sizes[i]?.length,
    )
  ) {
    throw new Error("Run logs changed during archival; live logs retained");
  }
}

function nextChunkEnd(sizes: readonly Readonly<{ length: number }>[], start: number): number {
  let end = start;
  let chunkBytes = 0;
  while (end < sizes.length && end - start < CHUNK_ROWS) {
    const length = sizes[end]?.length ?? 0;
    if (end > start && chunkBytes + length > CHUNK_BYTES) break;
    chunkBytes += length;
    end++;
  }
  return end;
}

async function writeArchiveChunks(
  file: Readonly<Pick<Awaited<ReturnType<typeof open>>, "read" | "writeFile">>,
  sizes: readonly ArchiveRow[],
  allRows: readonly Readonly<{ id: string; phase: string; outputText: string }>[],
  totalCount: number,
): Promise<void> {
  const chunks: ArchiveChunk[] = [];
  let offset = 0;
  for (let start = 0; start < sizes.length; ) {
    const end = nextChunkEnd(sizes, start);
    const rows = sizes.slice(start, end);
    // allRows is verified 1:1 against sizes above, so the same window applies.
    const payload = allRows.slice(start, start + rows.length);
    start = end;
    const bytes = await compress(JSON.stringify(payload));
    await file.writeFile(bytes);
    chunks.push({ offset, length: bytes.length, rows });
    offset += bytes.length;
    if (offset > MAX_ARCHIVE_BYTES) throw new Error("Compressed run log archive exceeds limit; live logs retained");
  }
  const index = Buffer.from(
    JSON.stringify({ version: 2, totalCount, truncated: totalCount > sizes.length, chunks } satisfies ArchiveIndex),
  );
  if (index.length > MAX_INDEX_BYTES) throw new Error("Run log archive index exceeds limit");
  const footer = Buffer.alloc(8);
  footer.writeUInt32LE(index.length);
  ARCHIVE_MAGIC.copy(footer, 4);
  await file.writeFile(index);
  await file.writeFile(footer);
}

export async function archiveRunLogs(runId: string): Promise<boolean> {
  return withArchiveSlot(async (): Promise<boolean> => {
    const { totalCount, sizes } = await snapshotLogSizes(runId);
    if (totalCount === 0) return false;
    // One round trip for the payload: per-chunk re-reads turn a 10k-row
    // archival into hundreds of sequential queries (multi-second on
    // Postgres). The sizes snapshot above still guards against concurrent
    // mutation — every fetched row must match it exactly. Same window as
    // the sizes query (newest-first, capped, then reversed): an
    // oldest-first fetch would grab a different slice of an over-cap run.
    const allRows = (
      await db
        .select()
        .from(logs)
        .where(eq(logs.runId, runId))
        .orderBy(desc(logs.createdAt), desc(logs.id))
        .limit(MAX_RUN_LOGS_PER_RUN)
    ).reverse();
    if (!allRows.length) return false;
    verifyArchivedRows(allRows, sizes);
    let temporary: string | null = null;
    try {
      await mkdir(storageDirectory, { recursive: true, mode: 0o700 });
      temporary = `${runLogArchivePath(runId)}.${crypto.randomUUID()}.tmp`;
      const file = await open(temporary, "wx", 0o600);
      try {
        await writeArchiveChunks(file, sizes, allRows, totalCount);
      } finally {
        await file.close();
      }
      // Publish the index and every chunk together. Failure keeps the old
      // archive intact and prevents retention from deleting the live rows.
      await rename(temporary, runLogArchivePath(runId));
      temporary = null;
    } catch (error: unknown) {
      if (temporary !== null) await rm(temporary, { force: true }).catch((): void => undefined);
      recordFailure("runLogWrites");
      if (isDiskFullError(error)) markStorageDegraded("run log archives are failing (disk full)");
      throw error;
    }
    return true;
  });
}

function indexChunkTotals(
  chunk: ArchiveChunk,
  expectedOffset: number,
  ids: Readonly<Pick<Set<string>, "has" | "add">>,
): { offset: number; rowCount: number; bytes: number } {
  if (
    chunk.offset !== expectedOffset ||
    !Number.isSafeInteger(chunk.length) ||
    chunk.length <= 0 ||
    !Array.isArray(chunk.rows) ||
    chunk.rows.length === 0 ||
    chunk.rows.length > CHUNK_ROWS
  )
    throw new Error("Invalid run log archive format");
  let rowCount = 0;
  let bytes = 0;
  for (const row of chunk.rows as readonly ArchiveRow[]) {
    if (
      typeof row.id !== "string" ||
      ids.has(row.id) ||
      typeof row.phase !== "string" ||
      !Number.isSafeInteger(row.length) ||
      row.length < 0 ||
      row.length > MAX_ROW_BYTES
    )
      throw new Error("Invalid run log archive format");
    ids.add(row.id);
    rowCount++;
    bytes += row.length;
  }
  return { offset: expectedOffset + chunk.length, rowCount, bytes };
}

function parseArchiveIndex(value: unknown, dataLength: number): ArchiveIndex {
  const index = value as ArchiveIndex | null;
  if (
    index?.version !== 2 ||
    !Array.isArray(index.chunks) ||
    typeof index.truncated !== "boolean" ||
    !Number.isSafeInteger(index.totalCount) ||
    index.totalCount < 0
  )
    throw new Error("Invalid run log archive format");
  let offset = 0;
  let rowCount = 0;
  let bytes = 0;
  const ids = new Set<string>();
  for (const chunk of index.chunks) {
    const totals = indexChunkTotals(chunk, offset, ids);
    offset = totals.offset;
    rowCount += totals.rowCount;
    bytes += totals.bytes;
  }
  if (
    offset !== dataLength ||
    rowCount > MAX_RUN_LOGS_PER_RUN ||
    index.totalCount < rowCount ||
    bytes > MAX_ARCHIVE_BYTES
  ) {
    throw new Error("Invalid run log archive format");
  }
  return index;
}

async function readFileRange(
  file: Readonly<Pick<Awaited<ReturnType<typeof open>>, "read" | "writeFile">>,
  offset: number,
  length: number,
): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  let consumed = 0;
  while (consumed < length) {
    const result = await file.read(bytes, consumed, length - consumed, offset + consumed);
    if (result.bytesRead === 0) throw new Error("Incomplete run log archive");
    consumed += result.bytesRead;
  }
  return bytes;
}

function decodeChunkRows(
  decoded: unknown,
  chunk: ArchiveChunk,
  runId: string,
  selected: Readonly<Pick<ReadonlySet<string>, "has">>,
): StoredRunLog[] {
  if (!Array.isArray(decoded) || decoded.length !== chunk.rows.length)
    throw new Error("Invalid run log archive format");
  const result: StoredRunLog[] = [];
  for (let i = 0; i < decoded.length; i++) {
    const row = decoded[i] as StoredRunLog;
    const meta = chunk.rows[i];
    if (
      row.id !== meta?.id ||
      row.phase !== meta.phase ||
      row.runId !== runId ||
      typeof row.outputText !== "string" ||
      Buffer.byteLength(row.outputText) !== meta.length
    )
      throw new Error("Invalid run log archive format");
    if (selected.has(row.id)) result.push(row);
  }
  return result;
}

// Keep only the most recently opened TRL2 directory (max 4 MiB of index,
// 10,000 rows). Payloads are still read and verified for every request.
type ArchiveDirectory = Readonly<{
  identity: string;
  index: LogIndex;
  totalCount: number;
  truncated: boolean;
  chunks: Readonly<Pick<ReadonlyMap<ArchiveRow, ArchiveChunk>, "get">>;
}>;
let lastArchive: ArchiveDirectory | undefined;

async function readArchiveDirectory(
  file: Readonly<Pick<Awaited<ReturnType<typeof open>>, "read" | "writeFile">>,
  identity: string,
  size: number,
): Promise<ArchiveDirectory | undefined> {
  if (lastArchive?.identity === identity) return lastArchive;
  const footer = size >= 8 ? await readFileRange(file, size - 8, 8) : Buffer.alloc(0);
  if (!footer.subarray(4).equals(ARCHIVE_MAGIC)) return undefined;
  const indexLength = footer.readUInt32LE();
  if (indexLength > MAX_INDEX_BYTES || indexLength > size - 8) throw new Error("Invalid run log archive format");
  const index = parseArchiveIndex(
    JSON.parse((await readFileRange(file, size - 8 - indexLength, indexLength)).toString()),
    size - 8 - indexLength,
  );
  const chunks = new Map<ArchiveRow, ArchiveChunk>();
  for (const chunk of index.chunks) {
    for (const row of chunk.rows) chunks.set(row, chunk);
  }
  lastArchive = {
    identity,
    index: indexLogRows([...chunks.keys()]),
    totalCount: index.totalCount,
    truncated: index.truncated,
    chunks,
  };
  return lastArchive;
}

async function readV2Archive(
  file: Readonly<Pick<Awaited<ReturnType<typeof open>>, "read" | "writeFile">>,
  runId: string,
  select: ArchiveSelection,
  directory: ArchiveDirectory,
): Promise<RunLogArchiveEnvelope> {
  const selected = new Set<string>();
  const chunks = new Set<ArchiveChunk>();
  for (const row of select(directory.index)) {
    const chunk = directory.chunks.get(row);
    if (chunk === undefined) throw new Error("Invalid run log archive format");
    selected.add(row.id);
    chunks.add(chunk);
  }
  const result: StoredRunLog[] = [];
  for (const chunk of chunks) {
    const decoded: unknown = JSON.parse(
      (
        await decompress(await readFileRange(file, chunk.offset, chunk.length), {
          maxOutputLength: MAX_CHUNK_JSON_BYTES,
        })
      ).toString(),
    );
    result.push(...decodeChunkRows(decoded, chunk, runId, selected));
  }
  return { version: 1, totalCount: directory.totalCount, truncated: directory.truncated, logs: result };
}

async function readLegacyArchive(
  file: Readonly<Pick<Awaited<ReturnType<typeof open>>, "read" | "writeFile">>,
  runId: string,
  size: number,
  select: ArchiveSelection,
): Promise<RunLogArchiveEnvelope> {
  // Existing v1 and bare-array archives remain readable. Their format
  // requires whole-document parsing, capped here rather than unbounded.
  const parsed: unknown = JSON.parse(
    (await decompress(await readFileRange(file, 0, size), { maxOutputLength: MAX_ARCHIVE_BYTES })).toString(),
  );
  if (!Array.isArray(parsed) && !isArchiveEnvelope(parsed)) throw new Error("Invalid run log archive format");
  const envelope: RunLogArchiveEnvelope = Array.isArray(parsed)
    ? {
        version: 1,
        truncated: parsed.length >= MAX_RUN_LOGS_PER_RUN,
        totalCount: Math.min(parsed.length, MAX_RUN_LOGS_PER_RUN),
        logs: parsed as StoredRunLog[],
      }
    : parsed;
  // A backup restored under the wrong filename must never serve another
  // run's output. Duplicate IDs could also return rows from another phase.
  const rows = envelope.logs.slice(0, MAX_RUN_LOGS_PER_RUN);
  const ids = new Set<string>();
  const sizes = rows.map((row): ArchiveRow => {
    if (
      row?.runId !== runId ||
      typeof row.id !== "string" ||
      ids.has(row.id) ||
      typeof row.phase !== "string" ||
      typeof row.outputText !== "string"
    )
      throw new Error("Invalid run log archive format");
    ids.add(row.id);
    return { id: row.id, phase: row.phase, length: Buffer.byteLength(row.outputText) };
  });
  const selected = new Set(select(indexLogRows(sizes)).map((row): string => row.id));
  return { ...envelope, logs: rows.filter((row): boolean => selected.has(row.id)) };
}

async function readArchivedRunLogs(runId: string, select: ArchiveSelection): Promise<RunLogArchiveEnvelope> {
  return withArchiveSlot(async (): Promise<RunLogArchiveEnvelope> => {
    try {
      const file = await open(runLogArchivePath(runId), "r");
      try {
        // Stat the open handle: an atomic replacement can race a path-based
        // check. Include change time to detect in-place edits of the same size.
        const stat = await file.stat({ bigint: true });
        const size = Number(stat.size);
        if (size > MAX_ARCHIVE_BYTES + MAX_INDEX_BYTES) throw new Error("Run log archive exceeds size limit");
        const identity = [runId, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
        const directory = await readArchiveDirectory(file, identity, size);
        // Await both branches before closing the handle.
        if (directory !== undefined) return await readV2Archive(file, runId, select, directory);
        return await readLegacyArchive(file, runId, size, select);
      } finally {
        await file.close();
      }
    } catch (error: unknown) {
      if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return { version: 1, truncated: false, totalCount: 0, logs: [] };
      }
      throw error;
    }
  });
}

export async function readRunLogs(runId: string, phase?: string): Promise<StoredRunLog[]> {
  const liveLogs = await db.query.logs.findMany({
    where: phase === undefined ? eq(logs.runId, runId) : and(eq(logs.runId, runId), eq(logs.phase, phase)),
    orderBy: [desc(logs.createdAt), desc(logs.id)],
    limit: MAX_RUN_LOGS_PER_RUN,
  });
  if (liveLogs.length > 0) return liveLogs.reverse();

  const archived = await readArchivedRunLogs(runId, (index): readonly ArchiveRow[] => phaseRows(index, phase));
  return phase === undefined ? archived.logs : archived.logs.filter((log): boolean => log.phase === phase);
}

function pageOffset(page: RunLogPage, totalCount: number): number | null {
  const totalPages = Math.ceil(totalCount / page.size);
  return page.number <= totalPages ? (page.number - 1) * page.size : null;
}

// On SQLite all application queries use one transaction-gated connection.
// total_changes() tracks its own writes; data_version tracks commits from
// other connections. Both must match, including in the payload query, or
// we use the general SQL reader. Do not reuse these stamps across a PG pool.
const sqliteRevision = sql<string>`(select total_changes() || ':' || data_version from pragma_data_version)`;
type LiveIndex = Readonly<{ revision: string; index: LogIndex }>;
// Keep at most two runs (32,768 metadata rows). Never retain output text.
const liveIndexes = new Map<string, LiveIndex>();

async function sqliteLogIndex(runId: string): Promise<LiveIndex | undefined> {
  const cached = liveIndexes.get(runId);
  if (cached !== undefined) {
    const [current] = await rawQueryAll<{ revision: string }>(sql`select ${sqliteRevision} as revision`);
    if (cached.revision === current?.revision) return cached;
    liveIndexes.clear();
  }
  // Count on the covering run/phase index before loading any metadata.
  // Oversized runs stay on the bounded SQL path without a second sort.
  const [snapshot] = await rawQueryAll<{ revision: string; total: number }>(sql`
    select ${sqliteRevision} as revision, count(*) as total from ${logs} where ${logs.runId} = ${runId}
  `);
  if (snapshot === undefined || snapshot.total > MAX_LOG_SLICE_ROWS) return undefined;
  if (snapshot.total === 0) return { revision: snapshot.revision, index: indexLogRows([]) };
  const sizes = await rawQueryAll<ArchiveRow>(sql`
    select id, phase, ${outputByteLength} as length from ${logs}
    where ${logs.runId} = ${runId} and ${sqliteRevision} = ${snapshot.revision}
    order by ${logs.createdAt}, ${logs.id}
    limit ${MAX_LOG_SLICE_ROWS}
  `);
  if (sizes.length !== snapshot.total) return undefined;
  const entry = { revision: snapshot.revision, index: indexLogRows(sizes) };
  const oldest = liveIndexes.keys().next().value;
  if (liveIndexes.size >= 2 && oldest !== undefined) liveIndexes.delete(oldest);
  liveIndexes.set(runId, entry);
  return entry;
}

type LogPage = Readonly<{ logs: StoredRunLog[]; totalCount: number; truncated: boolean }>;

async function indexedLogPage(runId: string, page: RunLogPage, phase?: string): Promise<LogPage | undefined> {
  const entry = await sqliteLogIndex(runId);
  if (entry === undefined) return undefined;
  const rows = phaseRows(entry.index, phase);
  if (rows.length === 0) return readArchivedLogPage(runId, page, phase);
  const offset = pageOffset(page, rows.length);
  if (offset === null) return { logs: [], totalCount: rows.length, truncated: false };
  const ids = rows.slice(offset, offset + page.size).map((row): string => row.id);
  // IDs are primary keys. Sorting only the page keeps large log bodies out
  // of SQLite's temporary sort for earlier pages.
  const pageRows = await db
    .select()
    .from(logs)
    .where(and(inArray(logs.id, ids), sql`${sqliteRevision} = ${entry.revision}`))
    .orderBy(asc(logs.createdAt), asc(logs.id));
  if (pageRows.length !== ids.length || pageRows.some((row): boolean => row.runId !== runId)) return undefined;
  return { logs: pageRows, totalCount: rows.length, truncated: false };
}

/**
 * Read one bounded page of live logs, falling back to the immutable archive
 * only when the live table has no rows for the run. Indexed archives decode
 * only the chunks containing the requested rows.
 */
export async function readRunLogsPage(runId: string, page: RunLogPage, phase?: string): Promise<LogPage> {
  if (!isPostgres) {
    const pageResult = await indexedLogPage(runId, page, phase);
    if (pageResult !== undefined) return pageResult;
  }
  const where = phase === undefined ? eq(logs.runId, runId) : and(eq(logs.runId, runId), eq(logs.phase, phase));
  const [countRow] = await db.select({ total: count() }).from(logs).where(where);
  const liveTotal = countRow?.total ?? 0;
  const liveOffset = pageOffset(page, liveTotal);
  if (liveTotal > 0) {
    if (liveOffset === null) return { logs: [], totalCount: liveTotal, truncated: false };
    const liveLogs = await db.query.logs.findMany({
      where,
      orderBy: [asc(logs.createdAt), asc(logs.id)],
      limit: page.size,
      offset: liveOffset,
    });
    return { logs: liveLogs, totalCount: liveTotal, truncated: false };
  }
  return readArchivedLogPage(runId, page, phase);
}

async function readArchivedLogPage(runId: string, page: RunLogPage, phase?: string): Promise<LogPage> {
  let matchingRows = 0;
  const archived = await readArchivedRunLogs(runId, (index): readonly ArchiveRow[] => {
    const filtered = phaseRows(index, phase);
    matchingRows = filtered.length;
    const offset = pageOffset(page, filtered.length);
    return offset === null ? [] : filtered.slice(offset, offset + page.size);
  });
  return {
    logs: archived.logs,
    // A truncated index has no phase data for evicted rows. Preserve the
    // original run-wide count and truncation marker in that case.
    totalCount: phase === undefined || archived.truncated ? archived.totalCount : matchingRows,
    truncated: archived.truncated,
  };
}

/** Query-string byte window for the raw log endpoints (the TFE log-read
 * protocol polls with `offset`/`limit`). Each response has a finite byte budget.
 */
const MAX_LOG_SLICE_BYTES = 1024 * 1024;
const MAX_LOG_SLICE_ROWS = 16_384;

export function parseLogSliceParams(request: Readonly<{ url: string }>): Readonly<{ offset: number; limit: number }> {
  const params = new URL(request.url).searchParams;
  const parsedOffset = Number.parseInt(params.get("offset") ?? "0", 10);
  const parsedLimit = Number.parseInt(params.get("limit") ?? "", 10);
  return {
    offset: Number.isInteger(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0,
    limit: Number.isInteger(parsedLimit) && parsedLimit >= 0 ? parsedLimit : Number.POSITIVE_INFINITY,
  };
}

export type RunLogSlice = Readonly<{
  /** Exact bytes of the joined "<row>\n<row>…" stream in [offset, offset+limit). Kept as bytes (never decoded) so windows that split a multibyte character stay byte-exact for polling clients that stitch ranges. */
  bytes: Uint8Array;
  /** Total bytes of the whole stream (all rows joined). */
  totalBytes: number;
  /** Phase row count, or the original run-wide count for a retention-truncated archive. */
  totalCount: number;
  /** True when the stream does not cover every row ever written. */
  truncated: boolean;
}>;

// Both databases expose the stored byte length directly. In SQLite this
// avoids copying the overflow pages of each large output into a blob.
const outputByteLength = sql<number>`octet_length(${logs.outputText})`;

/** Find the first segment ending after offset, counting separator bytes. */
function firstSegment(ends: readonly number[], offset: number): number {
  let lo = 0;
  let hi = ends.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((ends[mid] ?? 0) <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

type LogWindow = Readonly<{ rowStart: number; rows: readonly ArchiveRow[] }>;
function locateLogWindow(stream: LogStream, offset: number, limit: number): LogWindow {
  const first = firstSegment(stream.ends, offset);
  if (limit === 0 || first === stream.rows.length) return { rowStart: offset, rows: [] };
  const last = firstSegment(stream.ends, offset + limit - 1);
  return { rowStart: (stream.ends[first - 1] ?? -1) + 1, rows: stream.rows.slice(first, last + 1) };
}

async function indexedLogSlice(
  runId: string,
  phase: string,
  offset: number,
  limit: number,
  requested: number,
): Promise<RunLogSlice | undefined> {
  const entry = await sqliteLogIndex(runId);
  if (entry === undefined) return undefined;
  const stream = entry.index.phases.get(phase);
  if (stream === undefined) return readArchivedLogSlice(runId, phase, offset, requested);
  const totalBytes = stream.ends.at(-1) ?? 0;
  const totalCount = stream.rows.length;
  if (limit === 0 || offset >= totalBytes) return { bytes: EMPTY_BYTES, totalBytes, totalCount, truncated: false };
  const window = locateLogWindow(stream, offset, limit);
  // Every segment includes a leading LF. The first segment starts at -1
  // so its artificial leading LF always falls outside the requested range.
  let cursor = window.rowStart - 1;
  const ranges = window.rows.map((row): readonly [string, number, number] => {
    const start = cursor;
    cursor += 1 + row.length;
    const from = Math.max(offset, start);
    return [row.id, from - start + 1, Math.min(cursor, offset + limit) - from];
  });
  // Drive primary-key lookups from the range list, without one SQL bind per
  // row. Slice in SQLite so a one-byte read never returns a whole large row.
  const rows = await rawQueryAll<{ bytes: Uint8Array }>(sql`
    select substr(cast(char(10) || ${logs.outputText} as blob),
                  json_extract(r.value,'$[1]'),json_extract(r.value,'$[2]')) as bytes
    from json_each(${JSON.stringify(ranges)}) r cross join ${logs}
    where ${logs.id}=json_extract(r.value,'$[0]') and ${logs.runId}=${runId}
      and ${logs.phase}=${phase} and ${sqliteRevision}=${entry.revision}
    order by r.key
  `);
  if (rows.length !== ranges.length) return undefined;
  const bytes = Buffer.concat(rows.map((row): Uint8Array => row.bytes));
  return { bytes, totalBytes, totalCount, truncated: bytes.length < Math.min(requested, totalBytes - offset) };
}

/**
 * Read one bounded byte window of a phase's raw log stream. SQL slices
 * payload bytes before returning them; the API materializes
 * at most 1 MiB and 16,384 row segments per response. Requests exceeding a
 * response budget report truncation, with the total size for offset polling.
 * Archived streams also report their retention envelope's marker.
 */
export async function readRunLogSlice(
  runId: string,
  phase: string,
  offsetBytes: number,
  limitBytes: number,
): Promise<RunLogSlice> {
  const limit = Number.isFinite(limitBytes)
    ? Math.min(Math.max(0, limitBytes), MAX_LOG_SLICE_BYTES)
    : MAX_LOG_SLICE_BYTES;
  if (!isPostgres) {
    const slice = await indexedLogSlice(runId, phase, offsetBytes, limit, limitBytes);
    if (slice !== undefined) return slice;
  }
  const where = and(eq(logs.runId, runId), eq(logs.phase, phase));
  const [totals] = await db
    .select({ count: count(), bytes: sql<number>`coalesce(sum(${outputByteLength}), 0)`.mapWith(Number) })
    .from(logs)
    .where(where);
  const totalCount = totals?.count ?? 0;
  if (totalCount === 0) return readArchivedLogSlice(runId, phase, offsetBytes, limitBytes);
  const totalBytes = (totals?.bytes ?? 0) + totalCount - 1;
  if (limit === 0 || offsetBytes >= totalBytes) return { bytes: EMPTY_BYTES, totalBytes, totalCount, truncated: false };
  // Count a leading LF on every segment. Shifting the requested window by
  // one byte excludes the first LF and keeps empty rows and UTF-8 splits exact.
  const windowStart = offsetBytes + 1;
  const windowEnd = Math.min(offsetBytes + limit, totalBytes) + 1;
  const order = sql`${logs.createdAt}, ${logs.id}`;
  // Keep the payload in the ordered scan. Joining the spans back to logs can
  // rescan the table once per row when a small-run query plan gets reused.
  const spans = db
    .select({
      id: logs.id,
      createdAt: logs.createdAt,
      outputText: logs.outputText,
      length: sql<number>`${outputByteLength} + 1`.as("byte_length"),
      end: sql<number>`sum(${outputByteLength} + 1) over (order by ${order} rows unbounded preceding)`.as("byte_end"),
    })
    .from(logs)
    .where(where)
    .as("log_spans");
  const start = sql<number>`${spans.end} - ${spans.length}`;
  const from = sql<number>`case when ${start} > ${windowStart} then ${start} else ${windowStart} end`;
  // SQL truncates the slice at the segment's end. Large rows are never
  // transferred to the application in full for a small request.
  const payload = isPostgres
    ? sql<Uint8Array>`substring(convert_to(chr(10) || ${spans.outputText}, 'UTF8')
        from cast(${from} - (${start}) + 1 as integer) for cast(${windowEnd} - ${from} as integer))`
    : sql<Uint8Array>`substr(cast(char(10) || ${spans.outputText} as blob),
        ${from} - (${start}) + 1, ${windowEnd} - ${from})`;
  const rows = await db
    .select({ bytes: payload })
    .from(spans)
    .where(sql`${spans.end} > ${windowStart} and ${start} < ${windowEnd}`)
    .orderBy(asc(spans.createdAt), asc(spans.id))
    .limit(MAX_LOG_SLICE_ROWS);
  const bytes = Buffer.concat(rows.map((row): Buffer => Buffer.from(row.bytes)));
  return { bytes, totalBytes, totalCount, truncated: bytes.length < Math.min(limitBytes, totalBytes - offsetBytes) };
}

const SEPARATOR_BYTE = new Uint8Array([10]);
const EMPTY_BYTES = new Uint8Array(0);

async function readArchivedLogSlice(
  runId: string,
  phase: string,
  offsetBytes: number,
  limitBytes: number,
): Promise<RunLogSlice> {
  const limit = Number.isFinite(limitBytes)
    ? Math.min(Math.max(0, limitBytes), MAX_LOG_SLICE_BYTES)
    : MAX_LOG_SLICE_BYTES;
  let totalBytes = 0;
  let rowStart = 0;
  let matchingRows = 0;
  const archived = await readArchivedRunLogs(runId, (index): readonly ArchiveRow[] => {
    const stream = index.phases.get(phase);
    if (stream === undefined) return [];
    matchingRows = stream.rows.length;
    totalBytes = stream.ends.at(-1) ?? 0;
    const window = locateLogWindow(stream, offsetBytes, limit);
    rowStart = window.rowStart;
    return window.rows;
  });
  const joined = Buffer.from(archived.logs.map((log): string => log.outputText).join("\n"));
  const prefix = offsetBytes < rowStart ? SEPARATOR_BYTE : EMPTY_BYTES;
  const from = Math.max(0, offsetBytes - rowStart);
  const take = Math.max(0, Math.min(limit - prefix.length, totalBytes - Math.max(offsetBytes, rowStart)));
  const body = joined.subarray(from, from + take);
  return {
    bytes: prefix.length === 0 ? body : Buffer.concat([prefix, body]),
    totalBytes,
    totalCount: archived.truncated ? archived.totalCount : matchingRows,
    truncated: archived.truncated || prefix.length + body.length < Math.min(limitBytes, totalBytes - offsetBytes),
  };
}

export async function deleteRunLogArchive(runId: string): Promise<boolean> {
  const archivePath = runLogArchivePath(runId);
  let existed = true;
  try {
    await access(archivePath);
  } catch {
    existed = false;
  }
  await rm(archivePath, { force: true });
  return existed;
}
