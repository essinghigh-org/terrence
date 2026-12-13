// Loaded only inside the doctor subprocess. Import the builtins before
// mocking them so Bun replaces the named exports used by the real CLI.
import { mock } from "bun:test";
import { strictEqual } from "node:assert/strict";
import * as dns from "node:dns";
import { EventEmitter } from "node:events";
import * as https from "node:https";
import * as net from "node:net";

const resolve4 = (): Promise<string[]> => Promise.resolve(["192.0.2.7"]);
const request = (
  _url: URL,
  _options: unknown,
  respond: (response: { statusCode: number; resume: () => void }) => void,
) =>
  Object.assign(new EventEmitter(), {
    end: (): void => {
      respond({ statusCode: 204, resume: (): void => undefined });
    },
  });
const connect = (): never => {
  throw new Error("Unexpected TCP connection in offline doctor tests");
};

await mock.module("node:dns", () => ({ ...dns, promises: { ...dns.promises, resolve4 } }));
await mock.module("node:https", () => ({ ...https, request }));
await mock.module("node:net", () => ({ ...net, connect }));

// Fail before the entrypoint runs if the runtime stops intercepting a builtin.
strictEqual(dns.promises.resolve4, resolve4);
strictEqual(https.request, request);
strictEqual(net.connect, connect);
