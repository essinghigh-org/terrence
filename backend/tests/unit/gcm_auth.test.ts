import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as fc from "fast-check";

describe("GCM auth-tag failure handling (#312)", () => {
  const dir = mkdtempSync(join(tmpdir(), "terrence-gcm-"));
  let previousDir: string | undefined;
  let previousPass: string | undefined;

  beforeEach(() => {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    previousDir = process.env["STORAGE_DIR"];
    previousPass = process.env["ENCRYPTION_PASSWORD"];
    process.env["STORAGE_DIR"] = dir;
    delete process.env["ENCRYPTION_PASSWORD"];
  });

  afterEach(() => {
    if (previousDir === undefined) delete process.env["STORAGE_DIR"];
    else process.env["STORAGE_DIR"] = previousDir;
    if (previousPass === undefined) delete process.env["ENCRYPTION_PASSWORD"];
    else process.env["ENCRYPTION_PASSWORD"] = previousPass;
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  });

  // Regression: 8ae6fb2
  it("rejects single-bit changes anywhere in a sealed state", async () => {
    const { encryptSecret } = await import("../../src/lib/secrets");
    const { decodeStatePayload, parseStatePayload } = await import("../../src/lib/validation");
    await fc.assert(
      fc.asyncProperty(
        fc.string({ unit: "binary" }),
        fc.nat(),
        fc.integer({ min: 0, max: 7 }),
        async (lineage, offset, bit) => {
          const raw = JSON.stringify({ version: 4, serial: 1, lineage, resources: [] });
          const sealed = await encryptSecret(raw);
          expect(decodeStatePayload(sealed)).toBe(raw);
          expect(parseStatePayload(sealed)).toEqual(JSON.parse(raw));
          // Keep the envelope well formed, mutating the IV, tag and ciphertext separately.
          for (const index of [2, 3, 4]) {
            const parts = sealed.split(":");
            const bytes = Buffer.from(parts[index]!, "base64");
            const i = offset % bytes.length;
            bytes[i] = bytes[i]! ^ (1 << bit);
            parts[index] = bytes.toString("base64");
            const damaged = parts.join(":");
            expect(() => decodeStatePayload(damaged)).toThrow();
            expect(parseStatePayload(damaged)).toBeNull();
          }
        },
      ),
      { seed: 312, numRuns: 32 },
    );
  });

  it("plain JSON still decodes and tampered plain is not misclassified as encrypted", async () => {
    const { decodeStatePayload } = await import("../../src/lib/validation");
    const plain = JSON.stringify({ version: 4 });
    expect(decodeStatePayload(plain)).toBe(plain);
    // enc-like but not valid GCM (short parts) should be treated as plain, not throw as encrypted
    const fake = "enc:v1:short:short:short";
    expect(decodeStatePayload(fake)).toBe(fake);
  });
});
