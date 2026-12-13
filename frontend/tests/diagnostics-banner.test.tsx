import { expect, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { DiagnosticsBanner } from "../src/components/DiagnosticsBanner";

test("a collapsed warning list stays closed as new warnings arrive and preserves their order", () => {
  const warning = {
    severity: "warning" as const,
    title: "Deprecated argument",
    body: "\n\non main.tf line 5\n\n\n  5: old = true\n\n",
  };
  const view = render(<DiagnosticsBanner severity="warning" diagnostics={[warning]} collapsible />);
  const summary = view.getByText("Warnings").closest("summary");
  if (summary === null) throw new Error("Missing warning summary");
  expect(summary.closest("details")?.open).toBe(true);
  expect(view.getByRole("listitem").textContent).toContain("on main.tf line 5\n  5: old = true");

  fireEvent.click(summary);
  const second = { severity: "warning" as const, title: "Reference to undefined provider", body: "" };
  view.rerender(<DiagnosticsBanner severity="warning" diagnostics={[warning, second]} collapsible />);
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
