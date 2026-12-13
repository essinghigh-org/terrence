import { afterEach, describe, expect, it } from "bun:test";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createServer } from "node:net";
import { closeSyslogTransports, parseSyslogTarget, sendSyslogFrame } from "../../src/lib/syslog-transport";
import { formatSyslogMessage, UDP_JSON_BODY_BUDGET } from "../../src/lib/syslog-format";

const timestamp = "2026-08-26T03:00:00.000Z";
const identity = { hostname: "test-host", appName: "terrence", procId: "7" };

async function receiveUdp(frame: string, { ipv6 = false, jsonBody = false } = {}): Promise<Buffer> {
  const socket = createSocket(ipv6 ? "udp6" : "udp4");
  try {
    const ready = once(socket, "listening");
    socket.bind(0, ipv6 ? "::1" : "127.0.0.1");
    await ready;
    const target = parseSyslogTarget(`udp://${ipv6 ? "[::1]" : "127.0.0.1"}:${socket.address().port}`);
    if (target === null) throw new Error("Invalid collector address");
    const received = once(socket, "message", { signal: AbortSignal.timeout(3000) });
    sendSyslogFrame(target, frame, { jsonBody });
    const [payload] = await received;
    if (!Buffer.isBuffer(payload)) throw new Error("Missing UDP payload");
    return payload;
  } finally {
    socket.close();
  }
}

describe("syslog transport", () => {
  afterEach(closeSyslogTransports);

  // Regression: fb4cfbe
  it("delivers bare JSON on IPv4 and an RFC 5424 frame on IPv6 without changing either payload", async () => {
    const entry = { timestamp, level: "warn" as const, message: "hello syslog", meta: { requestId: "r-9" } };
    const json = formatSyslogMessage(entry, identity, { format: "json" });
    const received = await receiveUdp(json, { jsonBody: true });
    expect(received.toString()).toBe(json);
    expect(JSON.parse(received.toString())).toMatchObject({ requestId: "r-9" });

    const rfc = formatSyslogMessage(entry, identity);
    expect((await receiveUdp(rfc, { ipv6: true })).toString()).toBe(rfc);
  });

  it("frames bare JSON newline-delimited over TCP", async (): Promise<void> => {
    const chunks: Buffer[] = [];
    const server = createServer((socket): void => {
      socket.on("data", (chunk: Buffer): void => {
        chunks.push(chunk);
      });
    });
    const port = await new Promise<number>((resolve): void => {
      server.listen(0, "127.0.0.1", (): void => {
        resolve((server.address() as { port: number }).port);
      });
    });
    try {
      const target = parseSyslogTarget(`tcp://127.0.0.1:${String(port)}`);
      expect(target).not.toBeNull();
      const frame = formatSyslogMessage(
        {
          timestamp,
          level: "info",
          message: "tcp json",
          meta: { requestId: "r-tcp" },
        },
        identity,
        { format: "json" },
      );
      expect(frame.startsWith("{")).toBeTrue();
      if (target === null) throw new Error("unreachable");
      sendSyslogFrame(target, frame, { jsonBody: true });
      const expectedBytes = Buffer.byteLength(frame, "utf8") + 1;
      const deadline = Date.now() + 3_000;
      while (Buffer.concat(chunks).byteLength < expectedBytes && Date.now() < deadline) {
        await Bun.sleep(10);
      }
      const wire = Buffer.concat(chunks).toString("utf8");
      expect(wire).toBe(`${frame}\n`);
      expect((): unknown => JSON.parse(wire)).not.toThrow();
    } finally {
      server.close();
    }
  }, 5_000);

  // Regression: 01ea597
  it("keeps the complete NILVALUE message prefix and cuts only between UTF-8 characters", async () => {
    const prefix = formatSyslogMessage({ timestamp, level: "info", message: "🙂" }, identity);
    expect(prefix.endsWith(" - 🙂")).toBeTrue();
    for (const remaining of [0, 1, 2, 3, 4]) {
      const padded = prefix + "x".repeat(1024 - Buffer.byteLength(prefix) - remaining);
      const datagram = await receiveUdp(padded + "🙂tail");
      expect(datagram).toEqual(Buffer.from(remaining === 4 ? padded + "🙂" : padded));
    }
  });

  // Regression: 01ea597
  it("replaces an oversized structured data block with NILVALUE and retains the message", async () => {
    const entry = { timestamp, level: "info" as const, message: "🙂still here" };
    const frame = formatSyslogMessage({ ...entry, meta: { detail: "x".repeat(2048) } }, identity);
    expect(Buffer.byteLength(frame)).toBeGreaterThan(1024);
    expect((await receiveUdp(frame)).toString()).toBe(formatSyslogMessage(entry, identity));
  });

  it("delivers budgeted JSON without cutting its message or truncation flag again", async () => {
    const frame = formatSyslogMessage(
      { timestamp, level: "info", message: "🙂".repeat(1000), meta: { detail: "é".repeat(1000) } },
      identity,
      { maxBodyBytes: UDP_JSON_BODY_BUDGET, format: "json" },
    );
    const message = await receiveUdp(frame, { jsonBody: true });
    expect(message.byteLength).toBeLessThanOrEqual(1024);
    expect(message).toEqual(Buffer.from(frame));
    expect(JSON.parse(message.toString())).toMatchObject({ truncated: true, message: expect.stringMatching(/^🙂/) });
  });

  it("repairs unbudgeted JSON on the wire when it exceeds the datagram cap", async () => {
    const frame = formatSyslogMessage(
      {
        timestamp,
        level: "info",
        message: "fallback repair",
        meta: { first: "a".repeat(300), second: "b".repeat(300), third: "c".repeat(300) },
      },
      identity,
      { format: "json" },
    );
    expect(Buffer.byteLength(frame)).toBeGreaterThan(1024);
    const datagram = await receiveUdp(frame, { jsonBody: true });
    expect(datagram.byteLength).toBeLessThanOrEqual(1024);
    expect(JSON.parse(datagram.toString())).toMatchObject({ truncated: true, timestamp, level: "info" });
  });
});
