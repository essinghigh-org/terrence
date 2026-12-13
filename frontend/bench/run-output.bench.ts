/**
 * bun run bench/run-output.bench.ts [resources=2000] [iterations=5] [plan|apply]
 * Mount the real plan or apply view and filter the mounted tree in jsdom. Includes
 * fetch response decoding and React commits, excludes transport and layout.
 */
import { JSDOM } from "jsdom";
import { createElement } from "react";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  CustomEvent: dom.window.CustomEvent,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  getComputedStyle: dom.window.getComputedStyle,
  Node: dom.window.Node,
  ResizeObserver: class {
    public observe(): void {
      /* jsdom provides no layout */
    }
    public disconnect(): void {
      /* no observed targets */
    }
  },
});
const { act, cleanup, fireEvent, render } = await import("@testing-library/react");
const { PlanOutput } = await import("../src/components/PlanOutput");
const { ApplyOutput } = await import("../src/components/ApplyOutput");
const { RunLogOutput } = await import("../src/components/RunLogOutput");

const size = Number(Bun.argv[2] ?? 2000);
const iterations = Number(Bun.argv[3] ?? 5);
const phase = Bun.argv[4] === "apply" ? "apply" : "plan";
if (![size, iterations].every((value) => Number.isSafeInteger(value) && value > 0))
  throw new Error("Use positive integer counts.");
const address = (index: number) => `module.homelab.docker_container.service["node-${index}"]`;
const applyLogs =
  phase === "apply"
    ? Array.from({ length: size }, (_, i) =>
        [
          `${address(i)}: Modifying... [id=container-${i}]`,
          ...Array.from(
            { length: 18 },
            (_, tick) => `${address(i)}: Still modifying... [id=container-${i}, ${(tick + 1) * 10}s elapsed]`,
          ),
          `${address(i)}: Modifications complete after 3m1s`,
        ].join("\n"),
      ).join("\n")
    : "";
const body = JSON.stringify({
  terraform_version: "1.11.0",
  format_version: "1.2",
  resource_changes: Array.from({ length: size }, (_, i) => ({
    address: address(i),
    type: "docker_container",
    name: "service",
    provider_name: "registry.terraform.io/kreuzwerker/docker",
    change: {
      actions: phase === "plan" && i % 5 === 0 ? ["delete", "create"] : ["update"],
      before: { name: `node-${i}`, image: "app:1", ports: [{ internal: 80, external: 8080 }] },
      after: { name: `node-${i}`, image: "app:2", ports: [{ internal: 80, external: 8080 }] },
    },
  })),
});
globalThis.fetch = async (input) =>
  new Response(String(input).includes("provider-icons") ? '{"data":[]}' : body, {
    headers: { "Content-Type": "application/json" },
  });

const log = 'module.homelab.docker_container.service["node-0"]: Still modifying... [10s elapsed]\n'
  .repeat(3000)
  .slice(0, 200_000);

function median(values: number[]) {
  return Number(values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!.toFixed(2));
}

const mount: number[] = [];
const filter: number[] = [];
const broad: number[] = [];
const refresh: number[] = [];
let elements = 0;
for (let attempt = 0; attempt <= iterations; attempt++) {
  Bun.gc(true);
  const start = performance.now();
  await act(async () => {
    render(
      phase === "apply"
        ? createElement(ApplyOutput, { runId: "run-bench", status: "applying", applyStatus: "running", applyLogs })
        : createElement(PlanOutput, { runId: "run-bench", status: "planned" }),
    );
  });
  const mounted = performance.now();
  const input = document.getElementById(`${phase}-resource-search`);
  if (input === null) throw new Error(document.body.textContent ?? "Plan did not render");
  elements = document.body.getElementsByTagName("*").length;
  const filterStart = performance.now();
  fireEvent.input(input, { target: { value: "docker" } });
  const broadEnd = performance.now();
  for (const value of ["node-", "node-1", ""]) fireEvent.input(input, { target: { value } });
  const filtered = performance.now();
  if (attempt > 0) {
    mount.push(mounted - start);
    broad.push(broadEnd - filterStart);
    filter.push(filtered - filterStart);
  }
  cleanup();

  const renderLog = () => createElement(RunLogOutput, { phase: "plan", active: false, className: "", children: log });
  const view = render(renderLog());
  fireEvent.input(view.getByRole("searchbox"), { target: { value: "e" } });
  const refreshStart = performance.now();
  for (let i = 0; i < 50; i++) view.rerender(renderLog());
  if (attempt > 0) refresh.push(performance.now() - refreshStart);
  cleanup();
}
console.log(
  JSON.stringify({
    phase,
    resources: size,
    applyLogBytes: applyLogs.length,
    iterations,
    elements,
    mountMs: median(mount),
    broadFilterMs: median(broad),
    fourFiltersMs: median(filter),
    fiftyLogRefreshesMs: median(refresh),
  }),
);
dom.window.close();
