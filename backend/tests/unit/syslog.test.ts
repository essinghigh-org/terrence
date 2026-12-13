import { afterEach, describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import {
  formatSyslogMessage,
  pri,
  resolveHostname,
  resolveSyslogFormat,
  severityForLevel,
  type SyslogEntryInput,
} from "../../src/lib/syslog-format";
import { parseSyslogTarget, parseSyslogTargets } from "../../src/lib/syslog-transport";

const IDENTITY = { hostname: "terrence-host", appName: "terrence", procId: "4242" };

/** Explicit opt-in to the JSON message body; the default stays RFC 5424. */
const JSON_OPTS = { format: "json" } as const;

describe("syslog target parsing", (): void => {
  it("parses udp and tcp targets", (): void => {
    expect(parseSyslogTarget("udp://collector.example.com:514")).toEqual({
      transport: "udp",
      host: "collector.example.com",
      port: 514,
    });
    expect(parseSyslogTarget("tcp://10.0.0.1:601")).toEqual({
      transport: "tcp",
      host: "10.0.0.1",
      port: 601,
    });
  });

  it("preserves explicit port 80 for both transports and address families", (): void => {
    for (const transport of ["udp", "tcp"] as const) {
      expect(parseSyslogTarget(`${transport}://collector.example.com:80`)).toEqual({
        transport,
        host: "collector.example.com",
        port: 80,
      });
      expect(parseSyslogTarget(`${transport}://[::1]:80/`)).toEqual({ transport, host: "::1", port: 80, family: 6 });
    }
  });

  it("parses bracketed IPv6 targets and rejects unsafe URL forms", (): void => {
    expect(parseSyslogTarget("udp://[2001:db8::10]:514")).toEqual({
      transport: "udp",
      host: "2001:db8::10",
      port: 514,
      family: 6,
    });
    expect(parseSyslogTarget("tcp://[::1]:601")).toEqual({
      transport: "tcp",
      host: "::1",
      port: 601,
      family: 6,
    });
    expect(parseSyslogTarget("udp://user:pass@[::1]:514")).toBeNull();
    expect(parseSyslogTarget("udp://[::1]:514/path")).toBeNull();
    expect(parseSyslogTarget("udp://[::1]:514?query")).toBeNull();
  });

  it("parses multiple targets while ignoring malformed entries", (): void => {
    expect(parseSyslogTargets("udp://one.example:514\ntcp://two.example:601,ftp://bad.example:514")).toEqual([
      { transport: "udp", host: "one.example", port: 514 },
      { transport: "tcp", host: "two.example", port: 601 },
    ]);
  });

  it("rejects malformed targets", (): void => {
    expect(parseSyslogTarget(undefined)).toBeNull();
    expect(parseSyslogTarget("")).toBeNull();
    expect(parseSyslogTarget("udp://host")).toBeNull();
    expect(parseSyslogTarget("smtp://host:25")).toBeNull();
    expect(parseSyslogTarget("tcp://host:0")).toBeNull();
    expect(parseSyslogTarget("tcp://host:99999")).toBeNull();
  });
});

describe("RFC 5424 formatting", (): void => {
  const base: SyslogEntryInput = {
    timestamp: "2026-08-26T03:00:00.000Z",
    level: "info",
    message: "request completed",
    meta: { requestId: "req-1", durationMs: 42 },
  };

  it("maps app levels onto syslog severities", (): void => {
    expect(severityForLevel("error")).toBe(3);
    expect(severityForLevel("warn")).toBe(4);
    expect(severityForLevel("info")).toBe(6);
    expect(severityForLevel("debug")).toBe(7);
    for (const unknown of ["bogus", ...Object.getOwnPropertyNames(Object.prototype)]) {
      expect(severityForLevel(unknown)).toBe(6);
    }
  });

  it("computes PRI as facility*8+severity", (): void => {
    expect(pri(1, 6)).toBe(14);
    expect(pri(1, 3)).toBe(11);
  });

  it("emits bare JSON with no syslog envelope for zero-config extraction", (): void => {
    const line = formatSyslogMessage(base, IDENTITY, JSON_OPTS);
    expect(line.startsWith("{")).toBeTrue();
    const body = JSON.parse(line) as Record<string, unknown>;
    expect(body).toEqual({
      timestamp: "2026-08-26T03:00:00.000Z",
      level: "info",
      message: "request completed",
      hostname: "terrence-host",
      app: "terrence",
      requestId: "req-1",
      durationMs: 42,
    });
  });

  it("keeps nested objects nested with numeric scalars for json extraction", (): void => {
    const line = formatSyslogMessage(
      {
        ...base,
        meta: {
          requestId: "req-1",
          http: { method: "GET", path: "/api/v2/organizations", status: 200, durationMs: 2 },
          outcome: "success",
        },
      },
      IDENTITY,
      JSON_OPTS,
    );
    const body = JSON.parse(line) as Record<string, unknown>;
    expect(body["http"]).toEqual({ method: "GET", path: "/api/v2/organizations", status: 200, durationMs: 2 });
    expect(body["outcome"]).toBe("success");
  });

  it("lets envelope fields win over colliding meta keys", (): void => {
    const line = formatSyslogMessage(
      { ...base, meta: { message: "evil", level: "evil", timestamp: "evil", hostname: "evil", app: "evil" } },
      IDENTITY,
      JSON_OPTS,
    );
    const body = JSON.parse(line) as Record<string, unknown>;
    expect(body["message"]).toBe("request completed");
    expect(body["level"]).toBe("info");
    expect(body["timestamp"]).toBe("2026-08-26T03:00:00.000Z");
    expect(body["hostname"]).toBe("terrence-host");
    expect(body["app"]).toBe("terrence");
  });

  it("serializes circular, Error, and bigint values without throwing", (): void => {
    const circular: Record<string, unknown> = { name: "loop" };
    circular["self"] = circular;
    const line = formatSyslogMessage(
      { ...base, meta: { circular, boom: new Error("kaput"), big: 10n } },
      IDENTITY,
      JSON_OPTS,
    );
    const body = JSON.parse(line) as Record<string, unknown>;
    expect(body["circular"]).toEqual({ name: "loop", self: "[Circular]" });
    expect(body["boom"]).toEqual({ name: "Error", message: "kaput" });
    expect(body["big"]).toBe("10");
  });

  it("preserves repeated references while still catching true cycles", (): void => {
    const shared: Record<string, unknown> = { tag: "same" };
    const line = formatSyslogMessage({ ...base, meta: { first: shared, second: shared } }, IDENTITY, JSON_OPTS);
    const body = JSON.parse(line) as Record<string, unknown>;
    expect(body["first"]).toEqual({ tag: "same" });
    expect(body["second"]).toEqual({ tag: "same" });
  });

  it("serializes Date values via toJSON instead of empty objects", (): void => {
    const line = formatSyslogMessage(
      { ...base, meta: { at: new Date("2026-01-02T03:04:05.000Z") } },
      IDENTITY,
      JSON_OPTS,
    );
    const body = JSON.parse(line) as Record<string, unknown>;
    expect(body["at"]).toBe("2026-01-02T03:04:05.000Z");
  });

  it("fits oversized bodies into the byte budget as valid JSON", (): void => {
    const line = formatSyslogMessage(
      { ...base, message: "m".repeat(2000), meta: { big: "x".repeat(2000) } },
      IDENTITY,
      { maxBodyBytes: 896, format: "json" },
    );
    const json = line;
    expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(896);
    const body = JSON.parse(json) as Record<string, unknown>;
    expect(body["truncated"]).toBe(true);
    expect(body["timestamp"]).toBe("2026-08-26T03:00:00.000Z");
    expect(typeof body["message"]).toBe("string");
    expect((body["message"] as string).startsWith("m")).toBeTrue();
  });

  // Regression: 01ea597 fb4cfbe
  it("keeps the longest complete Unicode prefix in a capped JSON message", () => {
    const chars = fc.array(fc.constantFrom("a", "è", "😎", "🍒", "\n", "\0", '"', "\\", "中"), { maxLength: 80 });
    const envelope = {
      timestamp: base.timestamp,
      level: base.level,
      hostname: IDENTITY.hostname,
      app: IDENTITY.appName,
      message: "",
      truncated: true,
    };
    const fixedBytes = Buffer.byteLength(JSON.stringify(envelope));
    fc.assert(
      fc.property(chars, fc.integer({ min: 0, max: 150 }), (letters, spare) => {
        const message = letters.join("");
        const maxBodyBytes = fixedBytes + spare;
        const json = formatSyslogMessage(
          { ...base, message, meta: { huge: "x".repeat(512), message: "ignored" } },
          IDENTITY,
          { ...JSON_OPTS, maxBodyBytes },
        );
        expect(Buffer.byteLength(json)).toBeLessThanOrEqual(maxBodyBytes);
        const received = JSON.parse(json) as { message: string };
        expect(received).toEqual({ ...envelope, message: received.message });
        // The full message has no marker, so it can fit even when some
        // shortened candidates would be longer than the available space.
        const fits = (value: string): boolean =>
          Buffer.byteLength(JSON.stringify({ ...envelope, message: value })) <= maxBodyBytes;
        if (fits(message)) return received.message === message;
        if (received.message === "") return !fits("[truncated]");
        expect(received.message.endsWith("[truncated]")).toBeTrue();
        const prefix = received.message.slice(0, -"[truncated]".length);
        const count = Array.from(prefix).length;
        expect(prefix).toBe(letters.slice(0, count).join(""));
        return !fits(letters.slice(0, count + 1).join("") + "[truncated]");
      }),
      { seed: 0x192532, numRuns: 500 },
    );
  });

  it("fits wide metadata without re-running serializers while dropping the largest fields", () => {
    let calls = 0;
    const detail = {
      toJSON: (): string => {
        calls += 1;
        return "large".repeat(200);
      },
    };
    const fields = Object.fromEntries(Array.from({ length: 128 }, (_, i) => [String(i), detail]));
    const frame = formatSyslogMessage({ ...base, meta: { ...fields, small: 1 } }, IDENTITY, {
      ...JSON_OPTS,
      maxBodyBytes: 896,
    });
    expect(calls).toBe(128);
    expect(JSON.parse(frame)).toMatchObject({ small: 1, truncated: true, message: base.message });
    expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(896);
  });

  it("uses a fitting fallback when fixed fields exceed the budget", (): void => {
    const line = formatSyslogMessage({ ...base, message: "hello" }, IDENTITY, { maxBodyBytes: 64, format: "json" });
    expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(64);
    expect(JSON.parse(line)).toEqual({ truncated: true });
  });

  it("keeps the body within budget when the truncation marker cannot fit", (): void => {
    const line = formatSyslogMessage({ ...base, message: "hello", meta: { requestId: "req-1" } }, IDENTITY, {
      maxBodyBytes: 132,
      format: "json",
    });
    expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(132);
    const body = JSON.parse(line) as Record<string, unknown>;
    expect(body["truncated"]).toBe(true);
    expect(body["message"]).toBe("");
  });

  it("leaves small bodies untouched without a truncation flag", (): void => {
    const line = formatSyslogMessage({ ...base, message: "ok" }, IDENTITY, { maxBodyBytes: 512, format: "json" });
    expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(512);
    const body = JSON.parse(line) as Record<string, unknown>;
    expect(body["message"]).toBe("ok");
    expect("truncated" in body).toBeFalse();
  });

  it("defaults to RFC 5424 structured data and flattens nested meta", (): void => {
    const line = formatSyslogMessage(
      { ...base, meta: { requestId: "req-1", http: { method: "GET", status: 200 } } },
      IDENTITY,
    );
    expect(line).toContain('[terrence@65024 requestId="req-1" http.method="GET" http.status="200"]');
    expect(line.endsWith(" request completed")).toBeTrue();
  });

  it("sanitizes and bounds the complete flattened parameter name", (): void => {
    const line = formatSyslogMessage(
      { ...base, meta: { nested: { 'quoted"field': "one", "spaced field": "two", ["x".repeat(40)]: "three" } } },
      IDENTITY,
    );
    expect(line).toContain(' nested.quoted_field="one"');
    expect(line).toContain(' nested.spaced_field="two"');
    expect(line).toContain(` ${`nested.${"x".repeat(40)}`.slice(0, 32)}="three"`);
    expect(line).not.toContain('quoted"field');
  });

  // Regression: cc190e9 65c9219
  it("bounds the full dotted parameter name including arbitrary child keys", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme", maxLength: 100 }), (key) => {
        const frame = formatSyslogMessage({ ...base, meta: { http: { [key]: [200] } } }, IDENTITY);
        expect(frame).toMatch(/ \[terrence@65024 http\.[\w.\-/]{1,27}="200"\] request completed$/);
      }),
      { seed: 0x521, numRuns: 200 },
    );
  });

  it("resolves the syslog format defensively", (): void => {
    expect(resolveSyslogFormat("json")).toBe("json");
    expect(resolveSyslogFormat(" JSON ")).toBe("json");
    expect(resolveSyslogFormat("rfc5424")).toBe("rfc5424");
    expect(resolveSyslogFormat(undefined)).toBe("rfc5424");
    expect(resolveSyslogFormat("bogus")).toBe("rfc5424");
  });

  it("falls back to a NIL timestamp for malformed stamps", (): void => {
    const line = formatSyslogMessage({ ...base, timestamp: "yesterday" }, IDENTITY, JSON_OPTS);
    const body = JSON.parse(line) as Record<string, unknown>;
    expect(body["timestamp"]).toBe("-");
  });
});

describe("hostname resolution", (): void => {
  afterEach((): void => {
    delete process.env["TERRENCE_SYSLOG_HOSTNAME"];
  });

  it("prefers the explicit override", (): void => {
    process.env["TERRENCE_SYSLOG_HOSTNAME"] = "explicit-host";
    expect(resolveHostname()).toBe("explicit-host");
  });

  it("falls back to /etc/hostname or a deterministic stable value", (): void => {
    delete process.env["TERRENCE_SYSLOG_HOSTNAME"];
    const first = resolveHostname({ STORAGE_DIR: "/data" });
    const second = resolveHostname({ STORAGE_DIR: "/data" });
    expect(first).toBe(second);
    expect(first.length).toBeGreaterThan(0);
    expect(first).not.toContain("\n");
  });
});
