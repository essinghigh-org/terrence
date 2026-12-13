import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import ownership from "../../src/data/compatibility_ownership.json" with { type: "json" };

type OwnershipManifest = Readonly<{
  version: number;
  classes: readonly string[];
  route_ownership: Readonly<Record<string, readonly string[]>>;
}>;

const manifest = ownership as OwnershipManifest;

describe("compatibility ownership manifest", () => {
  test("defines only intentional ownership classes", () => {
    expect(manifest.version).toBe(2);
    expect([...manifest.classes].sort()).toEqual(["cli", "core", "internal", "provider"]);
  });

  test("classifies every route module registered by app.ts", () => {
    const appSource = readFileSync(new URL("../../src/app.ts", import.meta.url), "utf8");
    const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(appSource);
    const registered = new Set(
      imports.filter(({ path }) => path.startsWith("./routes/")).map(({ path }) => path.slice("./routes/".length)),
    );
    const owned = new Set(Object.keys(manifest.route_ownership));
    expect([...owned].sort()).toEqual([...registered].sort());
    const classes = new Set(manifest.classes);
    for (const owners of Object.values(manifest.route_ownership)) {
      expect(owners.length).toBeGreaterThan(0);
      for (const owner of owners) expect(classes.has(owner)).toBe(true);
    }
    expect(manifest.route_ownership["provider-sets"]).toEqual(["provider"]);
    expect(manifest.route_ownership["hyok"]).toEqual(["provider"]);
  });
});
