import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rejects } from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decryptSecret, decryptSecretSync, encryptSecret, isEncryptedSecret } from "../../src/lib/secrets";

let storageDir: string;
let previousDir: string | undefined;
let previousPassword: string | undefined;

beforeEach(() => {
  previousDir = process.env["STORAGE_DIR"];
  previousPassword = process.env["ENCRYPTION_PASSWORD"];
  // Key material is cached by path, so recreating the same directory would keep a warm key.
  storageDir = mkdtempSync(join(tmpdir(), "terrence-secrets-"));
  process.env["STORAGE_DIR"] = storageDir;
  delete process.env["ENCRYPTION_PASSWORD"];
});

afterEach(() => {
  if (previousDir === undefined) delete process.env["STORAGE_DIR"];
  else process.env["STORAGE_DIR"] = previousDir;
  if (previousPassword === undefined) delete process.env["ENCRYPTION_PASSWORD"];
  else process.env["ENCRYPTION_PASSWORD"] = previousPassword;
  rmSync(storageDir, { recursive: true, force: true });
});

describe("secret encryption", () => {
  it("uses one durable private key for concurrent writes on a fresh installation", async () => {
    const values = Array.from({ length: 16 }, (_, i) => `payload-${i}`);
    const encrypted = await Promise.all(values.map((value) => encryptSecret(value)));
    expect(encrypted.every(isEncryptedSecret)).toBeTrue();

    // Restore only the key at a fresh path so a warm in-memory key cannot mask a failed write.
    const key = join(storageDir, ".encryption-key");
    expect(statSync(key).mode & 0o777).toBe(0o600);
    const restored = join(storageDir, "restored");
    mkdirSync(restored);
    copyFileSync(key, join(restored, ".encryption-key"));
    expect(encrypted.map((value) => decryptSecretSync(value, restored))).toEqual(values);
  });

  it("can force encryption of user input that already looks like a ciphertext envelope", async () => {
    const forged = `enc:v1:${Buffer.alloc(12).toString("base64")}:${Buffer.alloc(16).toString("base64")}:plaintext-secret`;
    expect(await encryptSecret(forged)).toBe(forged);
    const encrypted = await encryptSecret(forged, { force: true });
    expect(encrypted).not.toContain("plaintext-secret");
    expect(await decryptSecret(encrypted)).toBe(forged);
  });

  it("isolates installations with the same password and can recover with the original salt", async () => {
    process.env["ENCRYPTION_PASSWORD"] = "shared password";
    const first = await encryptSecret("first secret");
    expect(statSync(join(storageDir, ".encryption-salt")).mode & 0o777).toBe(0o600);

    process.env["STORAGE_DIR"] = join(storageDir, "second");
    const second = await encryptSecret("second secret");
    expect(await decryptSecret(second)).toBe("second secret");
    await rejects(decryptSecret(first));

    expect(decryptSecretSync(first, storageDir)).toBe("first secret");
  });
});

describe("password compatibility", () => {
  it("reads records from before per-installation salts existed without needing a salt at boot", async () => {
    process.env["ENCRYPTION_PASSWORD"] = "static-compatibility-fixture";
    // Legacy scrypt (N=16384, r=8, p=1) with the fixed salt "terrence:secrets:v1".
    const historical = "enc:v1:AwMDAwMDAwMDAwMD:+6XOsxKs6NTSWIGMJQ5C+g==:RB/wb45gXO20Y+QOsmpfBdU=";
    expect(decryptSecretSync(historical, storageDir)).toBe("historical secret");
    expect(existsSync(join(storageDir, ".encryption-salt"))).toBeFalse();
    expect(await decryptSecret(historical)).toBe("historical secret");
  });

  it("reads old salted records and writes new records using the stronger scrypt parameters", async () => {
    process.env["ENCRYPTION_PASSWORD"] = "legacy-kdf-password";
    writeFileSync(join(storageDir, ".encryption-salt"), "BwcHBwcHBwcHBwcHBwcHBw==", { mode: 0o600 });
    // Both vectors use the password and salt above, with r=8 and p=1. Legacy records used N=16384.
    const legacy =
      "enc:v1:CQkJCQkJCQkJCQkJ:LvmB77Nsh+O9re0+DOfsjw==:l7G23Dt1VQ42wUKh/Z1QH/E52rmbET+8xI/S4nN3T+kPv4/75P4=";
    const plaintext = "state encrypted before the KDF upgrade";
    expect(await decryptSecret(legacy)).toBe(plaintext);
    expect(decryptSecretSync(legacy, storageDir)).toBe(plaintext);

    // Independently derived with N=131072. The production reader also accepts the weaker legacy key.
    const currentKey = Buffer.from("5UHrxUKTIn5A84P/DYXkplReCZR4yp2RGbAq3msRtZs=", "base64");
    const [, , iv, tag, ciphertext] = (await encryptSecret("new secret")).split(":");
    const decipher = createDecipheriv("aes-256-gcm", currentKey, Buffer.from(iv!, "base64"));
    decipher.setAuthTag(Buffer.from(tag!, "base64"));
    expect(Buffer.concat([decipher.update(Buffer.from(ciphertext!, "base64")), decipher.final()]).toString()).toBe(
      "new secret",
    );
  });
});
