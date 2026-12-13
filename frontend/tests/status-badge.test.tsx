import { describe, expect, it } from "bun:test";
import { render } from "@testing-library/react";
import { StatusBadge } from "../src/components/ui/status-badge";

const classNameOf = (status: string): string => {
  const { container } = render(<StatusBadge status={status} />);
  const el = container.querySelector("span[class]");
  return el?.className ?? "";
};

describe("StatusBadge", (): void => {
  it("renders an em-dash placeholder when no status is given", (): void => {
    const { container } = render(<StatusBadge />);
    expect(container.textContent).toBe("—");
  });

  it("renders an em-dash placeholder for an empty status", (): void => {
    const { container } = render(<StatusBadge status="" />);
    expect(container.textContent).toBe("—");
  });

  it("uses the shared run status label", (): void => {
    const { container } = render(<StatusBadge status="planned_and_finished" />);
    expect(container.textContent).toContain("Plan complete");
  });

  it("formats needs confirmation consistently", (): void => {
    const { container } = render(<StatusBadge status="needs_confirmation" />);
    expect(container.textContent).toContain("Needs confirmation");
  });

  it("styles running/planning statuses as active", (): void => {
    for (const status of ["planning", "applying", "pending", "policy_checking"]) {
      const className = classNameOf(status);
      expect(className).toContain("text-info-foreground");
      expect(className).toContain("bg-info/10");
      expect(className).not.toContain("primary");
    }
  });

  it("styles finished statuses as success", (): void => {
    for (const status of ["applied", "planned_and_finished", "cost_estimated"]) {
      const className = classNameOf(status);
      expect(className).toContain("text-success-text");
      expect(className).toContain("bg-success-surface");
    }
  });

  it("styles attention/confirmation statuses as warning", (): void => {
    for (const status of ["planned", "needs_confirmation", "policy_soft_failed"]) {
      expect(classNameOf(status)).toContain("text-warning");
    }
  });

  it("styles errored / hard-failed / canceled as destructive", (): void => {
    for (const status of ["errored", "policy_hard_failed", "canceled"]) {
      expect(classNameOf(status)).toContain("text-destructive");
    }
  });

  it("styles discarded as muted", (): void => {
    expect(classNameOf("discarded")).toContain("text-muted-foreground");
  });
});
