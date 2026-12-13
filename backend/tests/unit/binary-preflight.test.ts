import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BinaryDownloadError,
  fetchBinaryArchive,
  isRetryableBinaryDownloadError,
  resolveBinaryDownloadRetries,
  resolveBinaryDownloadTimeoutMs,
} from "../../src/binaryManager";

// Issue #602: download resilience knobs and closest-version helper.
const originalFetch = globalThis.fetch;
const ENV_KEYS = ["TERRENCE_BINARY_DOWNLOAD_TIMEOUT_MS", "TERRENCE_BINARY_DOWNLOAD_RETRIES"] as const;
const savedEnv = new Map<string, string | undefined>();

function setEnv(key: (typeof ENV_KEYS)[number], value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) Reflect.deleteProperty(process.env, key);
  else process.env[key] = value;
}

afterEach((): void => {
  for (const [key, saved] of savedEnv) {
    if (saved === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = saved;
  }
  savedEnv.clear();
  globalThis.fetch = originalFetch;
});

test("download configuration enforces retry and timeout bounds, including zero retries", () => {
  for (const [key, read, defaults, valid, invalid] of [
    [ENV_KEYS[0], resolveBinaryDownloadTimeoutMs, 120_000, "5000", ["0", "-1", "abc", ""]],
    [ENV_KEYS[1], resolveBinaryDownloadRetries, 2, "0", ["99", "-1"]],
  ] as const) {
    setEnv(key, undefined);
    expect(read()).toBe(defaults);
    setEnv(key, valid);
    expect(read()).toBe(Number(valid));
    for (const bad of invalid) {
      setEnv(key, bad);
      expect(read).toThrow(`${key} must be`);
    }
  }
});

describe("engine archive downloads", () => {
  const url = "https://example.invalid/pkg.zip";
  let dir: string | undefined;
  async function download(timeoutMs = 5000) {
    dir ??= await mkdtemp(join(tmpdir(), "binary-package-"));
    const path = join(dir, "download.zip");
    const digest = await fetchBinaryArchive(url, timeoutMs, path);
    return { digest, path };
  }
  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });
  async function expectFailure(retryable: boolean, message: string, timeoutMs?: number) {
    const failure = await download(timeoutMs).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BinaryDownloadError);
    expect(isRetryableBinaryDownloadError(failure)).toBe(retryable);
    expect((failure as Error).message).toContain(message);
    if (dir === undefined) throw new Error("missing download directory");
    expect(await Bun.file(join(dir, "download.zip")).exists()).toBe(false);
  }

  // Regression: 676120d
  test("rate limiting and server errors retry, unavailable releases do not", async () => {
    for (const status of [400, 401, 403, 404, 408, 429, 500, 502, 503, 504]) {
      globalThis.fetch = (async () => new Response(null, { status })) as unknown as typeof fetch;
      await expectFailure(status === 429 || status >= 500, String(status));
    }
  });

  // Regression: d716ded 676120d
  test("rejects excessive declared and streamed sizes and removes the partial download", async () => {
    const max = 100 * 1024 * 1024;
    const last = new Uint8Array(max);
    for (const length of [null, "1", String(max + 1)]) {
      const headers = new Headers();
      if (length !== null) headers.set("content-length", length);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
          if (length !== String(max + 1)) controller.enqueue(last);
          controller.close();
        },
      });
      globalThis.fetch = (async () => new Response(stream, { headers })) as unknown as typeof fetch;
      await expectFailure(false, "too large");
    }
  });

  test("times out a stalled request and retries a partial response from byte zero", async () => {
    globalThis.fetch = ((_input: unknown, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const reason: unknown = init.signal?.reason;
          reject(reason instanceof Error ? reason : new Error("aborted"));
        });
      })) as unknown as typeof fetch;
    await expectFailure(true, "timed out", 10);
    globalThis.fetch = (async () => {
      throw new TypeError("connection reset");
    }) as unknown as typeof fetch;
    await expectFailure(true, "connection reset");
    let chunk = 0;
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (chunk++ === 0) controller.enqueue(Buffer.from("partial"));
            else controller.error(new Error("connection reset mid-body"));
          },
        }),
      )) as unknown as typeof fetch;
    await expectFailure(true, "body read failed");

    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.from("archive-"));
            controller.enqueue(Buffer.from("bytes"));
            controller.close();
          },
        }),
      )) as unknown as typeof fetch;
    const { digest, path } = await download();
    expect(await readFile(path, "utf8")).toBe("archive-bytes");
    expect(digest).toBe(createHash("sha256").update("archive-bytes").digest("hex"));
  });
});
