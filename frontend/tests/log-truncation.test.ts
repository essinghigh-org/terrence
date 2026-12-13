import { describe, test, expect } from "bun:test";
import { MAX_LOG_DISPLAY_CHARS, truncateLogForDisplay } from "../src/lib/log-display";

describe("log truncation #367, #590", (): void => {
  test("short logs pass through untouched", (): void => {
    expect(truncateLogForDisplay("hello")).toBe("hello");
    expect(truncateLogForDisplay("x".repeat(MAX_LOG_DISPLAY_CHARS))).toBe("x".repeat(MAX_LOG_DISPLAY_CHARS));
  });

  test("the tail drops a split Unicode character but keeps the complete failure message", () => {
    const failure = " Error: missing required argument";
    const log = "Initializing…\n🛑" + failure;
    const split = truncateLogForDisplay(log, failure.length + 1);
    expect(split).toContain("download full log");
    expect(split.split("\n").at(-1)).toBe(failure);
    expect(
      truncateLogForDisplay(log, failure.length + 2)
        .split("\n")
        .at(-1),
    ).toBe("🛑" + failure);
  });
});
