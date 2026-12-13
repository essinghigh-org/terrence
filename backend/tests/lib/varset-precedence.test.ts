import { expect, test } from "bun:test";
import { compareVariableSets } from "../../src/lib/variable-set-precedence";

test("priority reverses the order of global, organization-owned and project-owned scopes", () => {
  const sets = [
    { id: "g", global: true, parentProjectId: null },
    { id: "op", global: false, parentProjectId: null },
    { id: "ow", global: false, parentProjectId: null },
    { id: "pp", global: false, parentProjectId: "project" },
    { id: "pw", global: false, parentProjectId: "project" },
  ].map((set) => ({ ...set, name: set.id, priority: false }));
  const workspaceLinks = new Set(["ow", "pw"]);
  const projectLinks = new Set(["op", "pp"]);
  const compare = (left: (typeof sets)[number], right: (typeof sets)[number]) =>
    compareVariableSets(left, right, workspaceLinks, projectLinks);
  expect(
    [...sets]
      .reverse()
      .sort(compare)
      .map((set) => set.id),
  ).toEqual(["g", "op", "ow", "pp", "pw"]);
  expect(
    sets
      .map((set) => ({ ...set, priority: true }))
      .sort(compare)
      .map((set) => set.id),
  ).toEqual(["pw", "pp", "ow", "op", "g"]);
});

test("equal-scope names have stable code-point ordering independent of row IDs", () => {
  const names = ["a", "A", "_", "é", "\uE000", "😀"];
  const links = new Set<string>();
  expect(
    names
      .map((name, index) => ({ id: String(index), name, priority: false, global: true, parentProjectId: null }))
      .sort((a, b) => compareVariableSets(a, b, links, links))
      .map((set) => set.name),
  ).toEqual(["😀", "\uE000", "é", "a", "_", "A"]);
});
