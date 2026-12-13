/**
 * Frontend pure-function benchmarks (runs with bun from the frontend dir).
 * Run: bun run bench/frontend.bench.ts [--json bench/baseline-frontend.json]
 */
import { suite, report } from "../../backend/bench/harness";
import { highestUsableRegistryVersion, registryModuleFromResource } from "../src/lib/registry";
import { cn, formatDate, formatDateTime } from "../src/lib/utils";

// --- cn() (clsx + tailwind-merge; the most-called function in the app) ---

type Cv = Parameters<typeof cn>;

// Typical repeated calls: identical class lists across list rows.

// Heavier real-world shape: button variants + size + extra classes.
const buttonShapes: Cv[] = ["default", "outline", "ghost", "destructive", "secondary"].flatMap((variant) =>
  ["default", "sm", "lg"].map((size) => [
    "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium",
    `btn-${variant}`,
    size !== "default" && `btn-${size}`,
    "focus-visible:outline-none disabled:pointer-events-none",
  ]),
);

// Typical repeated calls: identical class lists across list rows.
const repeatedInputs: Cv[] = Array.from({ length: 500 }, () => [
  "flex items-center gap-2",
  "text-sm text-muted-foreground",
  "px-2",
]);

// Real-world shape: base + conditional + className-style variable strings.
// When the conditional is truthy, every arg is a string and the cacheable
// path applies; when falsy the call falls through to raw twMerge.
const realWorldRows: Cv[] = Array.from({ length: 500 }, (_, i) => [
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium",
  i % 2 === 0 ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground",
  i % 3 === 0 && "shadow-sm",
  `row-class-${i % 10}`,
]);

await suite("cn", {
  "500 repeated identical string calls": () => {
    for (const args of repeatedInputs) cn(...args);
  },
  "500 real-world rows (conditionals)": () => {
    for (const args of realWorldRows) cn(...args);
  },
  "15-button-variant matrix x 100": () => {
    for (let i = 0; i < 100; i += 1) {
      for (const args of buttonShapes) cn(...args);
    }
  },
});

// List views receive ISO timestamps and render the operator's timezone.
const timestamps = Array.from({ length: 100 }, (_, i) => new Date(Date.UTC(2026, 9, 24, i)).toISOString());
await suite("timestamps", {
  "100 local audit rows": () => timestamps.map((timestamp) => formatDateTime(timestamp)),
  "100 UTC audit rows": () => timestamps.map((timestamp) => formatDateTime(timestamp, "", "UTC")),
  "100 UTC date cells": () => timestamps.map((timestamp) => formatDate(timestamp, "", "UTC")),
});

// A full page with long histories in the registry API's descending order.
const modules = Array.from({ length: 20 }, (_, i) => ({
  id: `module-${i}`,
  attributes: {
    name: "dns",
    namespace: "org",
    provider: "acme",
    "version-statuses": Array.from({ length: 1000 }, (_, j) => ({
      version: `${Math.floor(j / 100)}.${Math.floor(j / 10) % 10}.${j % 10}`,
      status: j % 9 === 0 ? "pending" : "ok",
      revoked: j % 13 === 0,
    })).reverse(),
  },
}));
await suite("registry", {
  "decode 20 modules and select releases from 1,000 versions each": () =>
    modules.map((resource) => highestUsableRegistryVersion(registryModuleFromResource(resource).versions)),
});

report();
