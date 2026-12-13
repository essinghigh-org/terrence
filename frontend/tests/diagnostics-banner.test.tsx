import { expect, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { DiagnosticsBanner } from "../src/components/DiagnosticsBanner";

test("a collapsed warning list stays closed as new warnings arrive and preserves their order", () => {
  const warning = {
    severity: "warning" as const,
    title: "Deprecated argument",
    body: "\n\non main.tf line 5\n\n\n  5: old = true\n\n",
  };
  const view = render(<DiagnosticsBanner severity="warning" diagnostics={[warning]} />);
  const summary = view.getByText("Warnings").closest("summary");
  if (summary === null) throw new Error("Missing warning summary");
  expect(summary.closest("details")?.open).toBe(true);
  expect(view.getByRole("listitem").textContent).toContain("on main.tf line 5\n  5: old = true");

  fireEvent.click(summary);
  const second = { severity: "warning" as const, title: "Reference to undefined provider", body: "" };
  view.rerender(<DiagnosticsBanner severity="warning" diagnostics={[warning, second]} />);
  const updated = view.getByText("Warnings").closest("summary");
  if (updated === null) throw new Error("Missing updated warning summary");
  expect(updated.closest("details")?.open).toBe(false);
  expect(updated.textContent).toContain("(2)");
  fireEvent.click(updated);
  expect(view.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    expect.stringContaining(warning.title),
    second.title,
  ]);
});

test("a long list lets you find a resource beyond the visible warnings without losing your place on a live update", () => {
  const warnings = Array.from({ length: 45 }, (_, i) => ({
    severity: "warning" as const,
    title: "Deprecated argument",
    body: `on module/guest-${i}/main.tf line 6`,
  }));
  const view = render(<DiagnosticsBanner severity="warning" diagnostics={warnings} />);
  const first = view.getAllByRole("listitem").length;
  expect(first).toBeLessThan(warnings.length);
  fireEvent.click(view.getByRole("button", { name: /show more warnings/i }));
  const expanded = view.getAllByRole("listitem");
  expect(expanded.length).toBeGreaterThan(first);
  expect(expanded[first]?.textContent).toContain(warnings[first]?.body);
  const search = view.getByRole("searchbox", { name: "Filter warnings" });
  fireEvent.input(search, { target: { value: "Guest-44/" } });
  expect(view.getByRole("listitem").textContent).toContain(warnings[44]!.body);
  view.rerender(
    <DiagnosticsBanner
      severity="warning"
      diagnostics={[...warnings, { ...warnings[44]!, title: "Invalid argument" }]}
    />,
  );
  expect(view.getAllByRole("listitem")).toHaveLength(2);
  fireEvent.input(search, { target: { value: "nonexistent" } });
  expect(view.queryByRole("listitem")).toBeNull();
  expect(view.getByRole("status").textContent).toContain("No matches");
  fireEvent.input(search, { target: { value: "" } });
  expect(view.getAllByRole("listitem")).toHaveLength(first);
});
