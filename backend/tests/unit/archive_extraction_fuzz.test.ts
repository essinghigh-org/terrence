import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { unexpectedZipMembers, zipEntryEscapes } from "../../src/binaryManager";
import { tarMemberIsForbiddenSpecial, tarMemberPathUnsafe } from "../../src/lib/archive";

describe("archive path validation", () => {
  test("rejects absolute, drive-relative and parent paths in binary packages", () => {
    for (const entry of [
      "/etc/passwd",
      "//server/share",
      "\\\\server\\share",
      "C:/windows/system32",
      "c:\\windows\\system32",
      "Z:evil.exe",
      "..",
      "../tofu",
      "./../tofu",
      "tofu/../../x",
      "a/b/..",
      "a\\..\\b",
    ]) {
      expect(zipEntryEscapes(entry), entry).toBe(true);
    }
  });

  test("rejects a parent segment at any depth even when it would resolve inside the archive", () => {
    const component = fc.constantFrom("modules", "network", ".terraform", "v1.0", "a b");
    const path = fc.array(component, { minLength: 1, maxLength: 8 });
    fc.assert(
      fc.property(path, path, (before, after) => {
        const safe = [...before, ...after, "main.tf"];
        const unsafe = [...before, "..", ...after, "main.tf"];
        expect(tarMemberPathUnsafe(safe.join("/"))).toBe(false);
        expect(tarMemberPathUnsafe(unsafe.join("/"))).toBe(true);
        for (const separator of ["/", "\\"]) {
          expect(zipEntryEscapes(safe.join(separator))).toBe(false);
          expect(zipEntryEscapes(unsafe.join(separator))).toBe(true);
        }
      }),
      { numRuns: 64, seed: 0x2a62 },
    );
  });

  test("tar names reject embedded double dots while zip treats them as ordinary filename text", () => {
    for (const name of ["main..backup.tf", "..hidden", "a/.../b"]) {
      expect(tarMemberPathUnsafe(name), name).toBe(true);
      expect(zipEntryEscapes(name), name).toBe(false);
    }
    expect(tarMemberPathUnsafe("/etc/passwd")).toBe(true);
    expect(tarMemberPathUnsafe("dir\\..\\outside.tf")).toBe(true);
    expect(tarMemberPathUnsafe("./main.tf")).toBe(false);
  });

  test("binary packages flag every extra member even if its basename matches", () => {
    for (const tool of ["tofu", "terraform"]) {
      for (const entry of [tool, `./${tool}`, `.\\${tool}`]) {
        expect(zipEntryEscapes(entry), entry).toBe(false);
        expect(unexpectedZipMembers([entry], tool)).toEqual([]);
      }
      const extras = ["evil.sh", `bin/${tool}`, `${tool}\\..\\evil`, `${tool}.exe`, tool.toUpperCase(), `${tool}/`];
      expect(unexpectedZipMembers([tool, ...extras], tool)).toEqual(extras);
    }
  });

  test("recognizes tar links, devices, pipes and sockets separately from files and directories", () => {
    for (const type of ["l", "h", "c", "b", "p", "s"]) expect(tarMemberIsForbiddenSpecial(type), type).toBe(true);
    for (const type of ["-", "d"]) expect(tarMemberIsForbiddenSpecial(type), type).toBe(false);
  });
});
