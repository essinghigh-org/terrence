/**
 * bun run bench/diagnostics.bench.ts [--json out.json]
 * The run view scans the full loaded log on each tail update, even when
 * only the last 200k characters are shown. Exercise successful plans as
 * well as failures after a long refresh, with and without colored output.
 */
import { suite, report } from "../../backend/bench/harness";
import { extractDiagnostics } from "../src/lib/diagnostics";

const refresh = Array.from(
  { length: 5000 },
  (_, index) => `module.home.docker_container.service["node-${index}"]: Refreshing state... [id=${index}]\n`,
).join("");
const plan = refresh + "Plan: 1 to add, 2 to change, 0 to destroy.";
const failure = refresh + "Error: Permission denied\n\n  on main.tf line 4\n";
const boxed = refresh + "╷\n│ Error: Permission denied\n│   on main.tf line 4\n╵\n";
const colored = refresh + "\x1b[31mError:\x1b[0m Permission denied\n\n  on main.tf line 4\n";

await suite(
  "diagnostics (5,000 resources)",
  {
    "successful plan": () => extractDiagnostics(plan),
    "plain error at tail": () => extractDiagnostics(failure),
    "boxed error at tail": () => extractDiagnostics(boxed),
    "colored error at tail": () => extractDiagnostics(colored),
  },
  100,
);
report();
