/**
 * Read-only inventory joining historical changes to today's regression tests.
 * Run with Bun from any working directory. See CONTRIBUTING.md for the limits.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const git = (...args: string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

// Commit subjects are a triage heuristic. Keep every commit in the full
// inventory so unlabelled fixes and fixes in feature batches remain findable.
const candidate = /\b(?:fix(?:es|ed)?|bugs?|regressions?|repairs?|harden|prevent|reject|revoke|issue sweep)\b/i;
type Link = { file: string; line: number; title: string | null };
const history = git("log", "--no-merges", "--format=%x1e%H%x00%s", "--name-only", "-z", "HEAD")
  .split("\x1e")
  .slice(1)
  .map((entry) => {
    const [commit, subject, ...paths] = entry.split("\0");
    if (!commit || subject === undefined) throw new Error("Invalid git log entry");
    const files = paths.map((path) => path.replace(/^\n/, "")).filter(Boolean);
    return {
      commit,
      subject,
      candidateFix: candidate.test(subject),
      sourceChanged: files.filter((path) => /^(?:frontend|backend)\/src\//.test(path)),
      testsChanged: files.filter((path) => /\.test\.tsx?$/.test(path)),
      properties: [] as Link[],
    };
  });

const unresolved: (Link & { prefix: string })[] = [];
const tests = new Bun.Glob("{backend,frontend}/tests/**/*.test.{ts,tsx}");
for (const file of Array.from(tests.scanSync({ cwd: root })).sort()) {
  const lines = readFileSync(join(root, file), "utf8").split("\n");
  lines.forEach((text, index) => {
    const ids = /^\s*\/\/ Regression: ([a-f0-9]{7,40}(?:\s+[a-f0-9]{7,40})*)\s*$/.exec(text)?.[1];
    if (ids === undefined) return;
    // Title is only a convenience for literal test names. The annotation's
    // file and line are authoritative even when a title is computed.
    const nearby = lines.slice(index + 1, index + 9).join("\n");
    const title = /^\s*(?:it|test|describe)\(\s*"([^"\n]+)"/m.exec(nearby)?.[1] ?? null;
    const link = { file, line: index + 1, title };
    for (const prefix of ids.split(/\s+/)) {
      const matches = history.filter((entry) => entry.commit.startsWith(prefix));
      if (matches.length === 1) matches[0]?.properties.push(link);
      else unresolved.push({ prefix, ...link });
    }
  });
}

const fixes = history.filter((entry) => entry.candidateFix);
const gaps = fixes.filter((entry) => entry.properties.length === 0);
const shallow = git("rev-parse", "--is-shallow-repository").trim() === "true";
const summary = {
  head: git("rev-parse", "HEAD").trim(),
  shallow,
  commits: history.length,
  linkedCommits: history.filter((entry) => entry.properties.length > 0).length,
  candidateFixes: fixes.length,
  unlinkedCandidates: gaps.length,
  unlinkedWithoutTestChanges: gaps.filter((entry) => entry.testsChanged.length === 0).length,
  unresolved,
};
const records = process.argv.includes("--gaps") ? gaps : history;
console.log(JSON.stringify(process.argv.includes("--summary") ? summary : { summary, records }, null, 2));
if (!shallow && unresolved.length > 0) process.exitCode = 1;
