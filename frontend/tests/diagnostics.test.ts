import { expect, test } from "bun:test";
import { extractDiagnostics } from "../src/lib/diagnostics";

test("local and agent output give the same locations, source lines and advice", () => {
  const refresh = "terraform_data.guest: Refreshing state... [id=guest]";
  const fixtures = [
    {
      severity: "warning",
      title: "Argument is deprecated",
      body: "\n  on modules/guest/main.tf line 6:\n   6: old = true\n\nUse new instead.\n\n(and 65 more similar warnings elsewhere)",
      following: "module.guest: Still creating...",
    },
    {
      severity: "error",
      title: "No value for required variable",
      body: '\n  on main.tf line 12, in variable "token":\n 12:   description = "GitHub token"\n\nThe module root variable "token" is not set.',
      following: "[terrence] Plan failed.",
    },
  ] as const;
  for (const { following, ...expected } of fixtures) {
    const label = expected.severity === "warning" ? "Warning" : "Error";
    const lines = [`${label}: ${expected.title}`, ...expected.body.split("\n")];
    const boxed = ["╷", ...lines.map((line) => "│ " + line), "╵"];
    for (const diagnostic of [lines, boxed]) {
      for (const newline of ["\n", "\r\n"]) {
        const log = [refresh, "", ...diagnostic, "", following].join(newline);
        expect(extractDiagnostics(log)).toEqual([expected]);
      }
    }
  }
});

test("colored output preserves linked filenames and the text between links", () => {
  for (const end of ["\u0007", "\u001b\\"]) {
    const link = (path: string) => `\u001b]8;;file:///config/${path}${end}${path}\u001b]8;;${end}`;
    const log = [
      "\u001b[33m╷\u001b[0m",
      `\u001b[1m│\u001b[0m Warning: Deprecated argument in ${link("home.tf")}`,
      `│   on ${link("module/main.tf")} line 6`,
      "\u001b[33m╵\u001b[0m",
    ].join("\n");
    expect(extractDiagnostics(log)).toEqual([
      { severity: "warning", title: "Deprecated argument in home.tf", body: "  on module/main.tf line 6" },
    ]);
  }
});

test("ignore resource values and stop before the next diagnostic or plan summary", () => {
  const log = [
    "terraform_data.message: Refreshing state... [id=hello]",
    "  Warning: provider output",
    "  Error: value from a resource",
    "╷",
    "│ Warning: Resource targeting is in effect",
    "│ The plan may not represent all changes.",
    "╵",
    "Error: Invalid resource address",
    "",
    "  on main.tf line 5:",
    "Error: Missing resource instance key",
    "Use an index to select the instance.",
    "[terrence] Plan failed.",
  ];
  expect(extractDiagnostics(log.join("\r\n"))).toEqual([
    { severity: "warning", title: "Resource targeting is in effect", body: "The plan may not represent all changes." },
    { severity: "error", title: "Invalid resource address", body: "\n  on main.tf line 5:" },
    { severity: "error", title: "Missing resource instance key", body: "Use an index to select the instance." },
  ]);
  expect(
    extractDiagnostics(
      "Warning: Deprecated Parameter\n\nUse new instead.\n\nPlan: 1 to add, 0 to change, 0 to destroy.",
    ),
  ).toEqual([{ severity: "warning", title: "Deprecated Parameter", body: "\nUse new instead." }]);
});
