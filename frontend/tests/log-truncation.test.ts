import { describe, test, expect } from "bun:test";
import { appendedLogLines, MAX_LOG_DISPLAY_CHARS, truncateLogForDisplay } from "../src/lib/log-display";

describe("log truncation #367, #590", (): void => {
  test("short logs pass through untouched", (): void => {
    expect(truncateLogForDisplay("hello")).toBe("hello");
    expect(truncateLogForDisplay("x".repeat(MAX_LOG_DISPLAY_CHARS))).toBe("x".repeat(MAX_LOG_DISPLAY_CHARS));
  });

  test("long logs keep the tail with a leading elision marker", (): void => {
    const head = "H".repeat(1000);
    const tail = "Error: something failed at the end";
    const log = `${head}${"m".repeat(MAX_LOG_DISPLAY_CHARS)}${tail}`;
    const shown = truncateLogForDisplay(log);
    expect(shown).toContain(tail);
    expect(shown).not.toContain(head);
    expect(shown.startsWith("… (truncated,")).toBe(true);
    expect(shown).toContain("download full log");
  });

  // Regression: 742b959 2f2b55a
  test("every cutoff retains a complete Unicode suffix within the budget", (): void => {
    const log = "α log 🪴 app 💻 failed 🔴";
    for (let limit = 0; limit < log.length; limit++) {
      const shown = truncateLogForDisplay(log, limit);
      const tail = shown.slice(shown.indexOf("\n") + 1);
      expect(tail.length).toBeLessThanOrEqual(limit);
      expect(log.endsWith(tail)).toBe(true);
      expect(new TextDecoder().decode(new TextEncoder().encode(tail))).toBe(tail);
    }
  });

  test("appended line counts are invariant under every pair of chunk boundaries", (): void => {
    for (const log of ["", "line", "a\nb", "a\nb\n", "\n\n", "a\r\n\n💻\nError"]) {
      const total = log === "" ? 0 : log.replace(/\n$/, "").split("\n").length;
      for (let i = 0; i <= log.length; i++) {
        for (let j = i; j <= log.length; j++) {
          const count =
            appendedLogLines(log.slice(0, i), 0) + appendedLogLines(log.slice(0, j), i) + appendedLogLines(log, j);
          expect(count).toBe(total);
        }
      }
    }
  });
});
