import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");
const docs = join(root, "backend/docs");

function anchors(markdown: string): Set<string> {
  const headings = markdown.replace(/```[\s\S]*?```/g, "").matchAll(/^#{1,6} (.+)$/gm);
  return new Set(
    Array.from(headings, ([, title]) =>
      (title ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9 -]/g, "")
        .replace(/ /g, "-"),
    ),
  );
}

test("the README and bundled guides link to the same files and sections on GitHub and in Terrence", () => {
  const sources = new Map([[join(root, "README.md"), readFileSync(join(root, "README.md"), "utf8")]]);
  for (const file of readdirSync(docs)) {
    if (!file.endsWith(".md")) continue;
    const path = join(docs, file);
    const parts = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(readFileSync(path, "utf8"));
    if (!parts) continue; // Only files with front matter are bundled by the API.
    const metadata = Bun.YAML.parse(parts[1] ?? "");
    const body = (parts[2] ?? "").trimStart();
    expect(metadata, file).toMatchObject({ title: body.split("\n")[0]?.slice(2) });
    sources.set(path, body);
  }

  const sections = new Map(Array.from(sources, ([path, body]) => [path, anchors(body)] as const));
  for (const [source, markdown] of sources) {
    const html = Bun.markdown.html(markdown);
    for (const [, href] of html.matchAll(/(?:href|src|srcset)="([^"]+)"/g)) {
      if (href === undefined || /^https?:|^mailto:/.test(href)) continue;
      const [file, section] = href.split("#");
      const target = file ? resolve(dirname(source), file) : source;
      const label = `${source} → ${href}`;
      expect(existsSync(target), label).toBe(true);
      if (dirname(target) === docs) expect(sources.has(target), label).toBe(true);
      if (section) expect(sections.get(target)?.has(section), label).toBe(true);
    }
  }
});
