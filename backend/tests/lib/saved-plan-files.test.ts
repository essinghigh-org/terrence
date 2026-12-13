import { afterEach, beforeEach, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfinedSavedPlan, writeConfinedSavedPlan } from "../../src/lib/saved-plan-files";

let root = "";

beforeEach(async (): Promise<void> => {
  root = await mkdtemp(join(tmpdir(), "terrence-plan-files-"));
});
afterEach(async (): Promise<void> => {
  await rm(root, { recursive: true, force: true });
});

test("publishes and reads a private saved plan in a nested execution directory", async (): Promise<void> => {
  const directory = join(root, "module", "configuration");
  await writeConfinedSavedPlan(root, directory, Buffer.from("saved plan bytes"));
  expect((await readConfinedSavedPlan(root, directory)).toString()).toBe("saved plan bytes");
  expect(await readdir(directory)).toEqual(["tfplan"]);
});

test("reads reject symlinked, multiply linked and nonregular plan entries", async (): Promise<void> => {
  await writeFile(join(root, "fixture"), "fixture bytes");
  const path = join(root, "tfplan");
  await symlink("fixture", path);
  expect(await readConfinedSavedPlan(root, root).catch((error: unknown): unknown => error)).toBeInstanceOf(Error);
  await rm(path);
  await link(join(root, "fixture"), path);
  expect(await readConfinedSavedPlan(root, root).catch((error: unknown): unknown => error)).toBeInstanceOf(Error);
  await rm(path);
  await mkdir(path);
  expect(await readConfinedSavedPlan(root, root).catch((error: unknown): unknown => error)).toBeInstanceOf(Error);
});

// Regression: 49577fc
test("neither reading nor publishing a plan follows a link at any execution depth", async (): Promise<void> => {
  const run = join(root, "run");
  const sibling = join(root, "run-other");
  await mkdir(sibling);
  await writeFile(join(sibling, "tfplan"), "private");
  const paths = [sibling];
  for (const depth of [0, 1, 2]) {
    const components = ["modules", "network", "east"];
    const parent = join(run, ...components.slice(0, depth));
    await mkdir(parent, { recursive: true });
    const alias = join(parent, "alias");
    await symlink(sibling, alias);
    const tail = components.slice(depth + 1);
    await mkdir(join(sibling, ...tail), { recursive: true });
    await writeFile(join(sibling, ...tail, "tfplan"), "private");
    paths.push(join(alias, ...tail));
  }
  for (const path of paths) {
    await rejects(readConfinedSavedPlan(run, path));
    await rejects(writeConfinedSavedPlan(run, path, Buffer.from("plan")));
    expect(await readFile(join(path, "tfplan"), "utf8")).toBe("private");
  }
});

test("restoration replaces an existing entry without opening its linked destination", async (): Promise<void> => {
  await writeFile(join(root, "fixture"), "fixture bytes");
  await symlink("fixture", join(root, "tfplan"));
  await writeConfinedSavedPlan(root, root, Buffer.from("restored plan"));
  expect(await readFile(join(root, "fixture"), "utf8")).toBe("fixture bytes");
  expect((await readConfinedSavedPlan(root, root)).toString()).toBe("restored plan");
  expect((await readdir(root)).sort()).toEqual(["fixture", "tfplan"]);
});
