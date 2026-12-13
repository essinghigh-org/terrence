import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { defaultSmtpEncryption, sendEmail, type SmtpSettings } from "../../src/lib/smtp";

/**
 * Minimal scriptable SMTP server for tests. Speaks just enough of the
 * protocol: greeting, EHLO (advertising AUTH PLAIN), optional STARTTLS
 * refusal, AUTH PLAIN, MAIL/RCPT/DATA, QUIT. Captures the raw message.
 */
function createFakeSmtpServer(options: Readonly<{ rejectRcpt?: string; startTlsCode?: number }> = {}) {
  let received: string[] = [];
  let commands: string[] = [];
  let inData = false;
  let authLoginStep = 0;

  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket): void {
        socket.write("220 test-smtp ready\r\n");
      },
      data(socket, chunk): void {
        const text = chunk.toString();
        // Preserve interior blank lines (the MIME header/body separator);
        // only drop the trailing empty segment produced by split().
        const segments = text.split("\r\n");
        const lineCount = segments[segments.length - 1] === "" ? segments.length - 1 : segments.length;
        for (let segmentIndex = 0; segmentIndex < lineCount; segmentIndex += 1) {
          const rawLine = segments[segmentIndex] ?? "";
          const line = rawLine.trim();
          if (!inData) commands.push(line);
          if (inData) {
            if (line === ".") {
              socket.write("250 accepted\r\n");
              inData = false;
            } else {
              received.push(line);
            }
            continue;
          }
          if (line.startsWith("EHLO")) {
            socket.write("250-test-smtp\r\n250 AUTH PLAIN\r\n");
          } else if (line === "STARTTLS") {
            socket.write(`${options.startTlsCode ?? 502} STARTTLS not supported\r\n`);
          } else if (line.startsWith("AUTH PLAIN")) {
            socket.write("235 authenticated\r\n");
          } else if (line === "AUTH LOGIN") {
            authLoginStep = 1;
            socket.write("334 VXNlcm5hbWU6\r\n");
          } else if (authLoginStep === 1) {
            authLoginStep = 2;
            socket.write("334 UGFzc3dvcmQ6\r\n");
          } else if (authLoginStep === 2) {
            authLoginStep = 0;
            socket.write("235 authenticated\r\n");
          } else if (line.startsWith("MAIL FROM")) {
            socket.write("250 ok\r\n");
          } else if (line.startsWith("RCPT TO")) {
            const recipient = line.slice("RCPT TO:<".length, -1);
            if (options.rejectRcpt === recipient) {
              socket.write("550 no such user\r\n");
            } else {
              socket.write("250 ok\r\n");
            }
          } else if (line === "DATA") {
            socket.write("354 end with .\r\n");
            inData = true;
          } else if (line === "QUIT") {
            socket.write("221 bye\r\n");
          }
        }
      },
    },
  });

  return {
    port: server.port,
    stop: (): void => {
      server.stop(true);
    },
    received: (): string[] => received,
    commands: (): string[] => commands,
    reset: (): void => {
      received = [];
      commands = [];
    },
  };
}

const settings: SmtpSettings = {
  host: "127.0.0.1",
  port: 2525,
  username: "terrence",
  password: "hunter2",
  senderEmail: "terrence@example.com",
};

describe("sendEmail", () => {
  let fake: ReturnType<typeof createFakeSmtpServer>;
  let testSettings: SmtpSettings;

  beforeAll(() => {
    fake = createFakeSmtpServer();
    testSettings = { ...settings, port: fake.port, encryption: "plain" };
  });

  afterAll(() => {
    fake.stop();
  });

  // Regression: ca6722a
  test("no STARTTLS refusal permits credentials or delivery on the default connection", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 400, max: 599 }),
        fc.constantFrom("plain", "login"),
        async (startTlsCode, auth) => {
          const unsupported = createFakeSmtpServer({ startTlsCode });
          try {
            const failure: unknown = await sendEmail(
              { ...settings, port: unsupported.port, auth },
              { to: ["one@example.com"], subject: "Secure default", text: "body" },
            ).catch((error: unknown) => error);
            expect(failure).toBeInstanceOf(Error);
            expect(failure instanceof Error ? failure.message : "").toContain("STARTTLS is required");
            expect(unsupported.commands()).toEqual(["EHLO terrence.local", "STARTTLS"]);
          } finally {
            unsupported.stop();
          }
        },
      ),
      {
        seed: 0x203,
        numRuns: 16,
        examples: [
          [500, "plain"],
          [502, "plain"],
          [504, "plain"],
        ],
      },
    );
  });

  test("maps legacy port 465 to implicit TLS and other ports to required STARTTLS", () => {
    expect(defaultSmtpEncryption(465)).toBe("tls");
    expect(defaultSmtpEncryption(587)).toBe("starttls");
  });

  test("delivers a message through EHLO/AUTH/DATA with correct headers", async () => {
    fake.reset();
    await sendEmail(testSettings, {
      to: ["one@example.com", "two@example.com"],
      subject: "Drift Detected - prod",
      text: "Workspace: prod\nDetails: https://terraform.example.test/run/1",
    });

    expect(fake.commands().some((line): boolean => line.startsWith("AUTH PLAIN "))).toBeTrue();
    const lines = fake.received();
    expect(lines).toContain("From: terrence@example.com");
    expect(lines).toContain("To: one@example.com, two@example.com");
    expect(lines).toContain("Subject: Drift Detected - prod");
    expect(lines).toContain("Content-Type: text/plain; charset=utf-8");
    // Entity headers must sit ABOVE the blank header/body separator;
    // anything below it renders as literal body text in the receiving MUA.
    const separatorIndex = lines.indexOf("");
    expect(separatorIndex).toBeGreaterThan(-1);
    expect(lines.indexOf("Content-Type: text/plain; charset=utf-8")).toBeLessThan(separatorIndex);
    expect(lines).toContain("Workspace: prod");
    expect(lines).toContain("Details: https://terraform.example.test/run/1");
  });

  // Regression: 571f3c9 bd473b0
  test("MIME headers precede the body and dot-prefixed lines cannot end DATA early", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 10 }), fc.string(), async (multipart, n, text) => {
        fake.reset();
        const leading = ".".repeat(n);
        await sendEmail(testSettings, {
          to: ["one@example.com"],
          subject: "Status",
          text: leading + "\n" + text + "\nend-marker",
          ...(multipart ? { html: "<p>ok</p>" } : {}),
        });
        const lines = fake.received();
        const split = lines.indexOf("");
        expect(split).toBeGreaterThan(0);
        const headers = lines.slice(0, split);
        const type = multipart ? "multipart/alternative" : "text/plain";
        expect(headers.some((field) => field.startsWith("Content-Type: " + type + ";"))).toBeTrue();
        expect(lines.slice(split + 1)).toContain("." + leading);
        expect(lines.slice(split + 1)).toContain("end-marker");
      }),
      { seed: 0x95, numRuns: 24 },
    );
  });

  test("delivers multipart/alternative messages when HTML is provided", async () => {
    fake.reset();
    await sendEmail(testSettings, {
      to: ["one@example.com"],
      subject: "HTML test",
      text: "Status: applied",
      html: "<html><body><strong>Status:</strong> applied £</body></html>",
    });
    const lines = fake.received();
    const contentTypeLine = lines.find((line): boolean =>
      line.startsWith('Content-Type: multipart/alternative; boundary="'),
    );
    expect(contentTypeLine).toBeDefined();
    const separatorIndex = lines.indexOf("");
    expect(separatorIndex).toBeGreaterThan(-1);
    expect(lines.indexOf(contentTypeLine ?? "")).toBeLessThan(separatorIndex);
    const boundary = /boundary="([^"]+)"/.exec(contentTypeLine ?? "")?.[1];
    expect(boundary).toBeDefined();
    expect(lines[separatorIndex + 1]).toBe(`--${boundary}`);
    expect(lines.at(-1)).toBe(`--${boundary}--`);
    expect(lines).toContain("Content-Type: text/plain; charset=utf-8");
    expect(lines).toContain("Content-Type: text/html; charset=utf-8");
    expect(lines).toContain("Content-Transfer-Encoding: quoted-printable");
    expect(lines).toContain("<html><body><strong>Status:</strong> applied =C2=A3</body></html>");
  });

  test("honors LOGIN authentication", async () => {
    await sendEmail(
      { ...testSettings, auth: "login" },
      {
        to: ["one@example.com"],
        subject: "Login auth",
        text: "body",
      },
    );
    expect(fake.received()).toContain("body");
  });

  test("does not authenticate an explicitly anonymous plaintext relay", async () => {
    fake.reset();
    await sendEmail(
      { ...testSettings, username: null, password: null, auth: "none", encryption: "plain" },
      {
        to: ["one@example.com"],
        subject: "Anonymous relay",
        text: "body",
      },
    );
    expect(fake.commands().some((line): boolean => line.startsWith("AUTH "))).toBeFalse();
    expect(fake.received()).toContain("body");
  });

  test("encodes non-ASCII plain text without HTML", async () => {
    fake.reset();
    await sendEmail(testSettings, {
      to: ["one@example.com"],
      subject: "Plain UTF-8",
      text: "Amount: £10",
    });
    expect(fake.received()).toContain("Amount: =C2=A310");
  });

  test("sanitizes CRLF out of the subject", async () => {
    fake.reset();
    await sendEmail(testSettings, {
      to: ["one@example.com"],
      subject: "Injection\r\nBcc: evil@example.com",
      text: "body",
    });
    expect(fake.received()).toContain("Subject: Injection  Bcc: evil@example.com");
  });

  test("sanitizes other control characters out of the subject", async () => {
    fake.reset();
    await sendEmail(testSettings, {
      to: ["one@example.com"],
      subject: "Control\u0000\u000btest",
      text: "body",
    });
    expect(fake.received()).toContain("Subject: Control  test");
  });

  test("fails when a recipient is rejected", async () => {
    const strict = createFakeSmtpServer({ rejectRcpt: "ghost@example.com" });
    try {
      expect(
        sendEmail(
          { ...settings, port: strict.port, encryption: "plain" },
          { to: ["ghost@example.com"], subject: "s", text: "b" },
        ),
      ).rejects.toThrow(/RCPT TO rejected/);
    } finally {
      strict.stop();
    }
  });

  test("rejects header-injection addresses before connecting", async () => {
    expect(
      sendEmail(testSettings, {
        to: ["victim@example.com\r\nBcc: attacker@example.com"],
        subject: "s",
        text: "b",
      }),
    ).rejects.toThrow("Invalid SMTP recipient address");
  });

  test("rejects an empty SMTP host before connecting", async () => {
    expect(
      sendEmail(
        { ...testSettings, host: "" },
        {
          to: ["one@example.com"],
          subject: "s",
          text: "b",
        },
      ),
    ).rejects.toThrow("Invalid SMTP host");
  });
});
