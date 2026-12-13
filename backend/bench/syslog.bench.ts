import { formatSyslogMessage, UDP_JSON_BODY_BUDGET } from "../src/lib/syslog-format";
import { applyLoggingSettings, log } from "../src/lib/log";
import { report, suite } from "./harness";

const identity = { hostname: "home-lab", appName: "terrence", procId: "1" };
const options = { format: "json", maxBodyBytes: UDP_JSON_BODY_BUDGET } as const;
const request = {
  timestamp: "2026-09-17T03:00:00.000Z",
  message: "request completed",
  level: "info",
  meta: { method: "GET", path: "/api/v2/organizations/lab/workspaces", status: 200, durationMs: 2 },
};

// A normal request, a long diagnostic and an intentionally wide metadata
// stress case. All use the real formatter and UDP collector byte limit.
const diagnostic = { ...request, level: "warn", message: "Invalid configuration 👀\n".repeat(600) };
await suite(
  "syslog UDP JSON",
  {
    "small request": () => formatSyslogMessage(request, identity, options),
    "long diagnostic": () => formatSyslogMessage(diagnostic, identity, options),
  },
  1_000,
);

for (const count of [32, 128, 512]) {
  const meta = Object.fromEntries(Array.from({ length: count }, (_, i) => [`workspace-${i}`, `ws-${i}-completed`]));
  const wide = { ...request, meta };
  await suite("syslog UDP JSON", { [`${count} metadata fields`]: () => formatSyslogMessage(wide, identity, options) });
}
// Capture output in memory to isolate filtering and formatting from shell I/O.
applyLoggingSettings({ "log-level": "info", enabled: false, "syslog-targets": [] });
const original = console.log;
const trace = { ...request.meta, detail: diagnostic.message };
try {
  console.log = () => undefined;
  await suite("structured log", {
    "100 filtered diagnostics": () => {
      for (let i = 0; i < 100; i++) log.debug(diagnostic.message, trace);
    },
    "100 visible requests": () => {
      for (let i = 0; i < 100; i++) log.info(request.message, request.meta);
    },
  });
} finally {
  console.log = original;
}
report();
