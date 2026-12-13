import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { createSocket, type Socket } from "node:dgram";
import { applyLoggingSettings, log } from "../../src/lib/log";

const originalSyslogTarget = process.env["TERRENCE_SYSLOG_TARGET"];
const originalSyslogTargets = process.env["TERRENCE_SYSLOG_TARGETS"];

type UdpCollector = Readonly<{
  socket: Socket;
  port: number;
  received: string[];
}>;

async function openCollector(): Promise<UdpCollector> {
  return new Promise<UdpCollector>((resolve, reject): void => {
    const socket = createSocket("udp4");
    const received: string[] = [];
    socket.on("message", (message: Buffer): void => {
      received.push(message.toString("utf8"));
    });
    socket.once("error", reject);
    socket.bind(0, "127.0.0.1", (): void => {
      socket.removeListener("error", reject);
      resolve({ socket, port: (socket.address() as { port: number }).port, received });
    });
  });
}

afterEach((): void => {
  applyLoggingSettings({ enabled: false, "syslog-targets": [] });
  if (originalSyslogTarget === undefined) delete process.env["TERRENCE_SYSLOG_TARGET"];
  else process.env["TERRENCE_SYSLOG_TARGET"] = originalSyslogTarget;
  if (originalSyslogTargets === undefined) delete process.env["TERRENCE_SYSLOG_TARGETS"];
  else process.env["TERRENCE_SYSLOG_TARGETS"] = originalSyslogTargets;
});

describe("runtime logging configuration", () => {
  // Regression: 6b75ccc8
  it("keeps process-local logging settings across app startup and the first disabled-worker refresh", async () => {
    const logging = await import("../../src/lib/log");
    const apply = spyOn(logging, "applyLoggingSettings");
    try {
      await import("../../src/app");
      // Cover the deferred startup callback and the production 1 s refresh.
      await Bun.sleep(1_100);
      expect(apply).not.toHaveBeenCalled();
    } finally {
      apply.mockRestore();
    }
  });

  it("changes the active local level without reloading the process", () => {
    const logSpy = spyOn(console, "log").mockImplementation((): void => {
      /* suppress test output */
    });
    try {
      applyLoggingSettings({ "log-level": "error", "syslog-targets": [] });
      let reads = 0;
      log.info("hidden at error level", {
        get expensive(): number {
          reads += 1;
          return 7;
        },
      });
      expect(reads).toBe(0);
      expect(logSpy).not.toHaveBeenCalled();

      applyLoggingSettings({ "log-level": "debug", "syslog-targets": [] });
      log.info("visible after hot reload");
      expect(logSpy).toHaveBeenCalledTimes(1);
    } finally {
      logSpy.mockRestore();
    }
  });

  // Regression: f5e9683 fb4cfbe
  it("sends the same redacted event to both collectors and the console across hostname changes", async () => {
    const first = await openCollector();
    const second = await openCollector();
    const capture = spyOn(console, "log").mockImplementation(() => undefined);
    try {
      for (const host of ["lab-alpha", "lab-beta"]) {
        applyLoggingSettings({
          enabled: true,
          "log-level": "debug",
          "syslog-level": "debug",
          "syslog-format": "json",
          "syslog-hostname": host,
          "syslog-targets": [first, second].map(({ port }) => "udp://127.0.0.1:" + String(port)),
        });
        const delivered = [first, second].map(
          ({ socket }) =>
            new Promise<void>((resolve) => {
              socket.once("message", () => {
                resolve();
              });
            }),
        );
        log.info("token='secret-marker'; kept=yes", { accessToken: "secret-marker", count: 1 });
        await Promise.all(delivered);
        const wire = first.received.at(-1) ?? "";
        expect(second.received.at(-1)).toBe(wire);
        expect(wire).not.toContain("secret-marker");
        const local = JSON.parse(capture.mock.calls.at(-1)?.[0] as string);
        expect(local.message).toBe("token=[REDACTED]; kept=yes");
        expect(JSON.parse(wire)).toMatchObject({
          hostname: host,
          timestamp: local.timestamp,
          message: local.message,
          accessToken: "[REDACTED]",
          count: 1,
        });
      }
    } finally {
      capture.mockRestore();
      first.socket.close();
      second.socket.close();
    }
  });

  it("honors enabled and remote-level changes in the running process", async () => {
    const collector = await openCollector();
    const logSpy = spyOn(console, "log").mockImplementation((): void => {
      /* suppress test output */
    });
    const warnSpy = spyOn(console, "warn").mockImplementation((): void => {
      /* suppress test output */
    });
    try {
      process.env["TERRENCE_SYSLOG_TARGET"] = `udp://127.0.0.1:${String(collector.port)}`;
      applyLoggingSettings({ enabled: false, "syslog-targets": null, "syslog-level": "debug" });
      log.error("disabled remote message");
      await Bun.sleep(25);
      expect(collector.received).toHaveLength(0);

      applyLoggingSettings({
        enabled: true,
        "log-level": "debug",
        "syslog-level": "warn",
        "syslog-targets": [`udp://127.0.0.1:${String(collector.port)}`],
        "syslog-hostname": "test-host",
        "syslog-app": "terrence-test",
      });
      log.info("filtered remote message");
      log.warn("forwarded remote message");
      await Bun.sleep(25);
      expect(collector.received).toHaveLength(1);
      expect(collector.received[0]).toContain("forwarded remote message");
      expect(collector.received[0]).not.toContain("filtered remote message");
      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      collector.socket.close();
    }
  });

  it("switches the syslog message shape between rfc5424 and json at runtime", async () => {
    const collector = await openCollector();
    const logSpy = spyOn(console, "log").mockImplementation((): void => {
      /* suppress test output */
    });
    try {
      process.env["TERRENCE_SYSLOG_TARGET"] = `udp://127.0.0.1:${String(collector.port)}`;
      applyLoggingSettings({
        enabled: true,
        "log-level": "debug",
        "syslog-level": "debug",
        "syslog-targets": [`udp://127.0.0.1:${String(collector.port)}`],
        "syslog-format": "rfc5424",
      });
      log.info("rfc shape", { http: { status: 200 } });
      await Bun.sleep(25);
      expect(collector.received).toHaveLength(1);
      expect(collector.received[0]).toContain("[terrence@65024");
      expect(collector.received[0]).toContain('http.status="200"');

      applyLoggingSettings({ "syslog-format": "json" });
      log.info("json shape", { http: { status: 201 } });
      await Bun.sleep(25);
      expect(collector.received).toHaveLength(2);
      expect(collector.received[1]).not.toContain("[terrence@65024");
      const second = collector.received[1] ?? "";
      expect(second.startsWith("{")).toBeTrue();
      const body = JSON.parse(second) as Record<string, unknown>;
      expect(body["message"]).toBe("json shape");
      expect(body["http"]).toEqual({ status: 201 });

      expect((): void => {
        applyLoggingSettings({ "syslog-format": "bogus" });
      }).toThrow("Invalid logging.syslog-format");
      log.info("preserved shape", { http: { status: 500 } });
      await Bun.sleep(25);
      expect(collector.received).toHaveLength(3);
      const preserved = JSON.parse(collector.received[2] ?? "") as Record<string, unknown>;
      expect(preserved["message"]).toBe("preserved shape");
      expect(preserved["http"]).toEqual({ status: 500 });
    } finally {
      logSpy.mockRestore();
      collector.socket.close();
    }
  });
});
