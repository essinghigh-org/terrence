import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import {
  EXPLAIN_REDACTED_MARKER,
  createSecretRedactor,
  redactKnownSecrets,
  sensitiveOutputSecrets,
} from "../../src/lib/explain-secrets";
import { explainTimeoutMs, EXPLAIN_TIMEOUT_MS } from "../../src/lib/run-explanations";

// Issue #687: value-based scrubbing for explainer prompts and completions.
describe("redactKnownSecrets", () => {
  // Regression: 297eb5f
  it("never exposes a partial secret before the final delta, regardless of chunk boundaries", () => {
    fc.assert(
      fc.property(
        fc.string({ unit: "binary", minLength: 8, maxLength: 36 }),
        fc.array(fc.integer({ min: 1, max: 10 }), { minLength: 1, maxLength: 12 }),
        (secret, widths) => {
          const full = `prefix-${secret}-suffix`;
          const scrub = createSecretRedactor([secret, full, full]);
          const raw = `start ${full} & ${full} end`;
          const expected = `start ${EXPLAIN_REDACTED_MARKER} & ${EXPLAIN_REDACTED_MARKER} end`;
          let output = "";
          let hits = 0;
          let i = 0;
          for (let offset = 0; offset < raw.length; ) {
            const width = widths[i++ % widths.length] ?? 1;
            const result = scrub(raw.slice(offset, offset + width));
            output += result.text;
            hits += result.hits;
            expect(expected.startsWith(output)).toBe(true);
            offset += width;
          }
          const last = scrub("", true);
          expect(output + last.text).toBe(expected);
          expect(hits + last.hits).toBe(2);
        },
      ),
      { seed: 687, numRuns: 96, examples: [["11111111", [1]]] },
    );
  });

  it("replaces every occurrence longest-first without touching other text", () => {
    const secrets = ["alpha-secret-value", "secret-value"];
    const result = redactKnownSecrets("a alpha-secret-value and secret-value and alpha-secret-value end", secrets);
    expect(result.text).toBe(
      `a ${EXPLAIN_REDACTED_MARKER} and ${EXPLAIN_REDACTED_MARKER} and ${EXPLAIN_REDACTED_MARKER} end`,
    );
    expect(result.hits).toBe(3);
  });

  it("ignores short values that would destroy ordinary prose", () => {
    const result = redactKnownSecrets("an api key", ["api", "key", "an"]);
    expect(result).toEqual({ text: "an api key", hits: 0 });
  });

  it("treats values as literals, never patterns", () => {
    const tricky = "a+b.*(c)";
    const result = redactKnownSecrets(`value ${tricky}12 and ${tricky} here`, [`${tricky}12`, tricky]);
    expect(result.text).toBe(`value ${EXPLAIN_REDACTED_MARKER} and ${EXPLAIN_REDACTED_MARKER} here`);
    expect(result.hits).toBe(2);
  });

  it("returns the input untouched when there is nothing to redact", () => {
    expect(redactKnownSecrets("plain text", [])).toEqual({ text: "plain text", hits: 0 });
    expect(redactKnownSecrets("plain text", ["elsewhere-value"])).toEqual({ text: "plain text", hits: 0 });
  });
});

describe("sensitiveOutputSecrets", () => {
  it("collects only sensitive scalar outputs", () => {
    const payload = JSON.stringify({
      outputs: {
        password: { value: "s3cr3t-p4ssw0rd", sensitive: true },
        public: { value: "hello", sensitive: false },
        implicit: { value: "world" },
      },
    });
    expect(sensitiveOutputSecrets(payload)).toEqual(["s3cr3t-p4ssw0rd"]);
  });

  it("stringifies sensitive composite outputs and rejects malformed payloads", () => {
    const payload = JSON.stringify({
      outputs: { config: { value: { user: "u", pass: "p4ssw0rd!" }, sensitive: true } },
    });
    const secrets = sensitiveOutputSecrets(payload);
    expect(secrets).toHaveLength(3);
    expect(secrets).toContain(JSON.stringify({ user: "u", pass: "p4ssw0rd!" }));
    expect(secrets).toContain("p4ssw0rd!");
    expect(sensitiveOutputSecrets(null)).toEqual([]);
    expect(sensitiveOutputSecrets("not json")).toEqual([]);
    expect(sensitiveOutputSecrets(JSON.stringify({ outputs: [] }))).toEqual([]);
  });

  it("collects nested leaves so a lone leaf echoed in a log is redacted", () => {
    const leaf = "nested-leaf-canary-12345";
    const payload = JSON.stringify({
      outputs: { config: { value: { db: { password: leaf }, user: "admin-user" }, sensitive: true } },
    });
    const secrets = sensitiveOutputSecrets(payload);
    expect(secrets).toContain(leaf);
    expect(redactKnownSecrets(`login failed for password ${leaf} retrying`, secrets).text).not.toContain(leaf);
  });
});

describe("explainTimeoutMs", () => {
  it("defaults to the documented constant and accepts valid overrides", () => {
    const previous = process.env["TERRENCE_EXPLAIN_TIMEOUT_MS"];
    try {
      delete process.env["TERRENCE_EXPLAIN_TIMEOUT_MS"];
      expect(explainTimeoutMs()).toBe(EXPLAIN_TIMEOUT_MS);
      process.env["TERRENCE_EXPLAIN_TIMEOUT_MS"] = "1500";
      expect(explainTimeoutMs()).toBe(1500);
      for (const bad of ["0", "-5", "1.5", "soon", "9007199254740993"]) {
        process.env["TERRENCE_EXPLAIN_TIMEOUT_MS"] = bad;
        expect(explainTimeoutMs).toThrow("TERRENCE_EXPLAIN_TIMEOUT_MS must be");
      }
    } finally {
      if (previous === undefined) delete process.env["TERRENCE_EXPLAIN_TIMEOUT_MS"];
      else process.env["TERRENCE_EXPLAIN_TIMEOUT_MS"] = previous;
    }
  });
});
