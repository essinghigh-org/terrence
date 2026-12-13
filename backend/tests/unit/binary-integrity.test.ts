import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile, open } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { createHash } from "node:crypto";
import { sha256File } from "../../src/lib/file-hash";

import {
  type BinaryIntegrity,
  integrityFilePath,
  readBinaryIntegrity,
  revalidateInstalledBinaries,
  verifyBinaryIntegrity,
} from "../../src/binaryManager";

let dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "terrence-integrity-"));
  dirs.push(dir);
  return dir;
}

afterEach(async (): Promise<void> => {
  await Promise.all(dirs.map((dir): Promise<void> => rm(dir, { recursive: true, force: true })));
  dirs = [];
});

test("readBinaryIntegrity distinguishes ok/missing/invalid sidecars (kanban 6.5)", async (): Promise<void> => {
  const dir = await tempDir();

  await writeFile(
    integrityFilePath(dir),
    JSON.stringify({ tool: "tofu", version: "1.9.3", binarySha256: "a".repeat(64) }),
    "utf8",
  );
  const valid = await readBinaryIntegrity(dir);
  expect(valid.status).toBe("ok");
  if (valid.status === "ok") {
    expect(valid.integrity.tool).toBe("tofu");
    expect(valid.integrity.version).toBe("1.9.3");
    expect(valid.integrity.binarySha256).toBe("a".repeat(64));
  }

  await writeFile(integrityFilePath(dir), "{not json", "utf8");
  expect((await readBinaryIntegrity(dir)).status).toBe("invalid");

  await writeFile(
    integrityFilePath(dir),
    JSON.stringify({ tool: "tofu", version: "1.9.3", binarySha256: "not-a-hex-digest" }),
    "utf8",
  );
  expect((await readBinaryIntegrity(dir)).status).toBe("invalid");

  await rm(integrityFilePath(dir), { force: true });
  expect((await readBinaryIntegrity(dir)).status).toBe("missing");
});

test("verifyBinaryIntegrity compares the on-disk file digest (kanban 6.5)", async (): Promise<void> => {
  const dir = await tempDir();
  const binaryPath = join(dir, "tofu");
  const original = "original binary";
  await writeFile(binaryPath, original);

  const integrity: BinaryIntegrity = {
    tool: "tofu",
    version: "1.9.3",
    binarySha256: createHash("sha256").update(original).digest("hex"),
  };
  expect(await verifyBinaryIntegrity(binaryPath, integrity)).toBe(true);
  await writeFile(binaryPath, "modified binary");
  expect(await verifyBinaryIntegrity(binaryPath, integrity)).toBe(false);
});

test("revalidateInstalledBinaries removes tampered installs and keeps intact ones (kanban 6.5)", async (): Promise<void> => {
  const base = await tempDir();

  // Intact install: binary digest matches the integrity file.
  const goodDir = join(base, "tofu", "1.9.3");
  const original = "verified binary";
  await Bun.write(join(goodDir, "tofu"), original);
  const goodDigest = createHash("sha256").update(original).digest("hex");
  await writeFile(
    join(goodDir, ".integrity.json"),
    JSON.stringify({ tool: "tofu", version: "1.9.3", binarySha256: goodDigest }),
    "utf8",
  );

  // Tampered install: file changed after the digest was recorded.
  const badDir = join(base, "terraform", "1.9.3");
  await Bun.write(join(badDir, "terraform"), "modified binary");
  await writeFile(
    join(badDir, ".integrity.json"),
    JSON.stringify({ tool: "terraform", version: "1.9.3", binarySha256: goodDigest }),
    "utf8",
  );

  // Unverified install: no integrity file, left in place.
  const legacyDir = join(base, "tofu", "1.7.2");
  await Bun.write(join(legacyDir, "tofu"), "legacy binary");

  const removed = await revalidateInstalledBinaries(base);
  expect(removed).toEqual(["terraform/1.9.3"]);

  expect(await Bun.file(join(goodDir, "tofu")).exists()).toBe(true);
  expect(await Bun.file(join(legacyDir, "tofu")).exists()).toBe(true);
  expect(await Bun.file(join(badDir, "terraform")).exists()).toBe(false);
});

test("streamed binary hashes cover chunk boundaries and reject missing files", async (): Promise<void> => {
  const path = join(await tempDir(), "large-binary");
  const file = await open(path, "w");
  const expected = createHash("sha256");
  try {
    for (let i = 0; i < 100; i++) {
      const chunk = Buffer.alloc(17001, i);
      await file.writeFile(chunk);
      expected.update(chunk);
    }
  } finally {
    await file.close();
  }
  expect(await sha256File(path)).toBe(expected.digest("hex"));
  await rm(path);
  expect(await verifyBinaryIntegrity(path, { tool: "tofu", version: "1.9.3", binarySha256: "0".repeat(64) })).toBe(
    false,
  );
});
