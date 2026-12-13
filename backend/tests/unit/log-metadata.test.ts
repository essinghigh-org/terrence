import { describe, expect, it, spyOn } from "bun:test";
import * as fc from "fast-check";

// 12.5 — log metadata must be nested under `meta` so it can never collide
// with the reserved structured fields (timestamp/level/message).
describe("structured logger metadata nesting (12.5)", () => {
  it("nests caller metadata under a reserved `meta` key", async () => {
    const mod = await import("../../src/lib/log");
    const logSpy = spyOn(console, "log").mockImplementation(() => undefined);
    try {
      mod.log.info("hello", { timestamp: "attacker", level: "debug", message: "boom" });
      const line = logSpy.mock.calls[0]?.[0] as string;
      const parsed = JSON.parse(line);
      // Caller-supplied keys must not clobber the structured fields.
      expect(parsed.timestamp).not.toBe("attacker");
      expect(parsed.level).toBe("info");
      expect(parsed.message).toBe("hello");
      // They surface instead under meta.
      expect(parsed.meta).toEqual({ timestamp: "attacker", level: "debug", message: "boom" });
    } finally {
      logSpy.mockRestore();
    }
  });

  it("omits meta when not provided", async () => {
    const mod = await import("../../src/lib/log");
    const logSpy = spyOn(console, "log").mockImplementation(() => undefined);
    try {
      mod.log.info("solo");
      const line = logSpy.mock.calls[0]?.[0] as string;
      const parsed = JSON.parse(line);
      expect(parsed.meta).toBeUndefined();
      expect(parsed.level).toBe("info");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("serializes Error metadata without dropping diagnostic fields", async () => {
    const mod = await import("../../src/lib/log");
    const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const error = new Error("boom") as Error & {
        cause?: unknown;
        code?: string;
        headers?: unknown;
        path?: string;
        query?: unknown;
        oversized?: string;
      };
      error.code = "E_TEST";
      error.cause = new Error("root cause");
      error.headers = { authorization: "Bearer secret-token" };
      error.path = "p".repeat(2_000);
      error.query = "secret query";
      error.oversized = "x".repeat(2_000);
      mod.log.error("failed", { error });
      const line = errorSpy.mock.calls[0]?.[0] as string;
      const parsed = JSON.parse(line);
      expect(parsed.meta.error).toMatchObject({
        name: "Error",
        message: "boom",
        details: { code: "E_TEST" },
      });
      expect(parsed.meta.error.details).toMatchObject({ code: "E_TEST" });
      expect(parsed.meta.error.details.path).toHaveLength(1_024);
      expect(JSON.stringify(parsed.meta.error)).not.toContain("secret-token");
      expect(JSON.stringify(parsed.meta.error)).not.toContain("secret query");
      expect(JSON.stringify(parsed.meta.error)).not.toContain("oversized");
      expect(parsed.meta.error.stack).toContain("Error: boom");
      expect(parsed.meta.error.cause).toMatchObject({ name: "Error", message: "root cause" });
    } finally {
      errorSpy.mockRestore();
    }
  });

  // Regression: c332b89
  it("preserves bounded worker failure context across both truncation boundaries", async () => {
    const { serializeLogError } = await import("../../src/lib/log");
    for (const size of [1, 1023, 1024, 1025, 4095, 4096, 4097]) {
      const text = "x".repeat(size);
      const error = Object.assign(new Error(text), { path: text, phase: "plan", code: "E_IO", headers: "private" });
      const diagnostic = JSON.parse(JSON.stringify(serializeLogError(error)));
      expect(diagnostic.message).toHaveLength(Math.min(size, 4096));
      expect(diagnostic.details).toMatchObject({ phase: "plan", code: "E_IO" });
      expect(diagnostic.details.path).toHaveLength(Math.min(size, 1024));
      expect(diagnostic.details).not.toHaveProperty("headers");
    }
  });

  it("serializes non-coercible non-Error values safely", async () => {
    const mod = await import("../../src/lib/log");
    const nonCoercible = Object.create(null) as unknown;
    expect(mod.serializeLogError(nonCoercible)).toEqual({
      name: "NonErrorThrown",
      message: "[Non-error value omitted]",
    });
  });

  // Regression: 14f9119
  it("redacts error names even at a cycle or depth cutoff", async () => {
    const { serializeLogError } = await import("../../src/lib/log");
    for (let depth = 0; depth <= 5; depth++) {
      const inner = new Error("diagnostic");
      inner.name = "token=never-display";
      inner.cause = inner;
      let outer = inner;
      for (let i = 0; i < depth; i++) outer = new Error("wrapper", { cause: outer });
      const json = JSON.stringify(serializeLogError(outer));
      expect(json).not.toContain("never-display");
      expect(json).toContain(depth > 2 ? "[Nested error omitted]" : "[Circular error cause]");
    }
  });

  it("omits meta when it is an empty object", async () => {
    const mod = await import("../../src/lib/log");
    const logSpy = spyOn(console, "log").mockImplementation(() => undefined);
    try {
      mod.log.info("no-op", {});
      const line = logSpy.mock.calls[0]?.[0] as string;
      const parsed = JSON.parse(line);
      expect(parsed.meta).toBeUndefined();
    } finally {
      logSpy.mockRestore();
    }
  });

  it("redacts secret-shaped keys and credentials embedded in strings", async () => {
    const mod = await import("../../src/lib/log");
    const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
    const token = "ghp_test-secret-value";
    const userinfoUrl = "https://provider-user:provider-password@provider.test/path";
    const toJsonValue = {
      secret: "to-json-secret",
      toJSON: (): { leaked: string } => ({ leaked: "to-json-secret" }),
    };
    try {
      mod.log.error(`provider failed with Bearer ${token}; password="password with spaces"`, {
        accessToken: token,
        authorization: `Bearer ${token}`,
        nested: { password: "password-value" },
        url: `https://provider.test/callback?access_token=${encodeURIComponent(token)}&state=ok`,
        userinfoUrl,
        toJsonValue,
      });
      const line = errorSpy.mock.calls[0]?.[0] as string;
      const parsed = JSON.parse(line);
      expect(line).not.toContain(token);
      expect(parsed.message).toBe("provider failed with Bearer [REDACTED]; password=[REDACTED]");
      expect(parsed.meta.accessToken).toBe("[REDACTED]");
      expect(parsed.meta.authorization).toBe("[REDACTED]");
      expect(parsed.meta.nested.password).toBe("[REDACTED]");
      expect(parsed.meta.url).toContain("access_token=[REDACTED]");
      expect(parsed.meta.url).toContain("state=ok");
      expect(parsed.meta.userinfoUrl).toBe("https://provider-user:[REDACTED]@provider.test/path");
      expect(parsed.meta.toJsonValue).toEqual({ secret: "[REDACTED]" });
      expect(parsed.meta.toJsonValue.toJSON).toBeUndefined();
      expect(line).not.toContain("to-json-secret");
      expect(line).not.toContain("provider-password");
    } finally {
      errorSpy.mockRestore();
    }
  });
  // Regression: 14f9119 9952f23
  it("redacts escaped and incomplete quoted credentials without losing neighboring fields", async () => {
    const { log } = await import("../../src/lib/log");
    const capture = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      fc.assert(
        fc.property(
          fc.constantFrom("password", "token", "api_key", "passphrase"),
          fc.constantFrom("'", '"'),
          fc.boolean(),
          fc.string({ unit: "grapheme" }),
          (key, quote, complete, raw) => {
            const escaped = raw.replaceAll("\\", "\\\\").replaceAll(quote, "\\" + quote);
            const suffix = complete ? "; kept=yes" : "";
            const value = quote + "quoted " + escaped + "\\" + quote + "private-marker" + (complete ? quote : "\\");
            log.error(key + "=" + value + suffix, { nested: [{ [key]: raw + "private-marker" }] });
            const line = capture.mock.calls.at(-1)?.[0] as string;
            expect(line).not.toContain("private-marker");
            expect(JSON.parse(line).message).toBe(key + "=[REDACTED]" + suffix);
          },
        ),
        { seed: 0x1011, numRuns: 180 },
      );
    } finally {
      capture.mockRestore();
    }
  });
});
