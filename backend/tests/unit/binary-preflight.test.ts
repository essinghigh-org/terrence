import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BinaryDownloadError,
  closestKnownVersion,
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

describe("resolveBinaryDownloadTimeoutMs", (): void => {
  test("defaults to 120s", (): void => {
    setEnv("TERRENCE_BINARY_DOWNLOAD_TIMEOUT_MS", undefined);
    expect(resolveBinaryDownloadTimeoutMs()).toBe(120_000);
  });

  test("honors an explicit override", (): void => {
    setEnv("TERRENCE_BINARY_DOWNLOAD_TIMEOUT_MS", "5000");
    expect(resolveBinaryDownloadTimeoutMs()).toBe(5000);
  });

  test("rejects non-positive and non-numeric values", (): void => {
    for (const value of ["0", "-1", "abc", ""]) {
      setEnv("TERRENCE_BINARY_DOWNLOAD_TIMEOUT_MS", value);
      expect(resolveBinaryDownloadTimeoutMs).toThrow("TERRENCE_BINARY_DOWNLOAD_TIMEOUT_MS must be");
    }
  });
});

describe("resolveBinaryDownloadRetries", (): void => {
  test("defaults to 2", (): void => {
    setEnv("TERRENCE_BINARY_DOWNLOAD_RETRIES", undefined);
    expect(resolveBinaryDownloadRetries()).toBe(2);
  });

  test("honors 0 and small counts", (): void => {
    setEnv("TERRENCE_BINARY_DOWNLOAD_RETRIES", "0");
    expect(resolveBinaryDownloadRetries()).toBe(0);
    setEnv("TERRENCE_BINARY_DOWNLOAD_RETRIES", "3");
    expect(resolveBinaryDownloadRetries()).toBe(3);
  });

  test("rejects excessive and negative retry counts", (): void => {
    setEnv("TERRENCE_BINARY_DOWNLOAD_RETRIES", "99");
    expect(resolveBinaryDownloadRetries).toThrow("TERRENCE_BINARY_DOWNLOAD_RETRIES must be");
    setEnv("TERRENCE_BINARY_DOWNLOAD_RETRIES", "-1");
    expect(resolveBinaryDownloadRetries).toThrow("TERRENCE_BINARY_DOWNLOAD_RETRIES must be");
  });
});

describe("closestKnownVersion", (): void => {
  const candidates = ["1.9.0", "1.9.8", "1.10.0", "1.2.3"];

  test("picks the highest version at or below the target", (): void => {
    expect(closestKnownVersion("1.9.9", candidates)).toBe("1.9.8");
  });

  test("an exact hit resolves to itself", (): void => {
    expect(closestKnownVersion("1.9.8", candidates)).toBe("1.9.8");
  });

  test("a target below everything falls back to the highest known", (): void => {
    expect(closestKnownVersion("0.9.0", candidates)).toBe("1.10.0");
  });

  test("a target above everything picks the highest below", (): void => {
    expect(closestKnownVersion("9.9.9", candidates)).toBe("1.10.0");
  });

  test("empty candidates resolve to undefined", (): void => {
    expect(closestKnownVersion("1.9.9", [])).toBeUndefined();
  });
});

test("preflight explains an unknown stable version but defers prerelease pins", async () => {
  // Release discovery persists to disk and memory. A private cache and empty
  // PATH keep the fixture independent of installed CLIs and other test files.
  const dir = await mkdtemp(join(tmpdir(), "binary-discovery-"));
  try {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
      import { availableVersions, preflightBinaryAvailability } from "./src/binaryManager";
      globalThis.fetch = async () => Response.json({ versions: { "1.8.5": {}, "1.10.0": {} } });
      await availableVersions("terraform");
      const checks = [];
      for (const version of ["1.9.0-rc.1","1.10.0","1.9.0"]) checks.push(await preflightBinaryAvailability("terraform", version));
      console.log(JSON.stringify(checks));
    `,
      ],
      {
        cwd: join(import.meta.dir, "../.."),
        env: { ...process.env, STORAGE_DIR: dir, TERRENCE_BINARY_CACHE_DIR: join(dir, "cache"), PATH: dir },
      },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(JSON.parse(child.stdout.toString().trim().split("\n").at(-1) ?? "")).toEqual([
      { ok: true },
      { ok: true },
      { ok: false, detail: expect.stringContaining("closest known version: 1.8.5") },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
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
