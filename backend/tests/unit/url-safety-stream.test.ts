import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { rejects } from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { fetchResolvedExternalUrlStream, setExternalUrlTransportForTests } from "../../src/lib/url-safety";

function serverPort(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Test server has no TCP address");
  return address.port;
}

describe("streamed external URL responses", () => {
  let server: Server;
  let receivedUserAgent: string | undefined;
  let interrupt: () => void;

  beforeAll(async () => {
    setExternalUrlTransportForTests(undefined);
    server = createServer((request, response): void => {
      const userAgent = request.headers["user-agent"];
      receivedUserAgent = Array.isArray(userAgent) ? userAgent[0] : userAgent;
      response.writeHead(200, { "content-length": "32" });
      response.write("partial response");
      interrupt = (): void => {
        response.socket?.destroy();
      };
    });
    await new Promise<void>((resolve, reject): void => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", (): void => {
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve): void => {
      server.close((): void => {
        resolve();
      });
    });
    setExternalUrlTransportForTests(undefined);
  });

  // Regression: eacbbfb 61f9e64
  it("propagates interruptions with the default or a case-insensitive custom User-Agent", async () => {
    for (const header of [null, "User-Agent", "user-agent", "USER-AGENT"]) {
      const response = await fetchResolvedExternalUrlStream(
        { address: "127.0.0.1", url: `http://127.0.0.1:${serverPort(server)}/partial` },
        {
          method: "GET",
          headers: header === null ? {} : { [header]: "CustomAgent/1.0" },
          timeoutMs: 5_000,
          maxResponseBytes: 1_024,
        },
      );
      const reader = response.body?.getReader();
      if (reader === undefined) throw new Error("Expected a response body reader");
      const first = await reader.read();
      const pending = reader.read();
      // Close only after the read is pending, independent of host load.
      interrupt();
      await rejects(pending, /External response closed before completing|aborted/);
      expect(new TextDecoder().decode(first.value)).toBe("partial response");
      expect(receivedUserAgent).toBe(header === null ? "Terrence" : "CustomAgent/1.0");
    }
  });
});
