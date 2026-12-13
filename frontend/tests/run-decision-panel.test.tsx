import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { RunDecisionPanel } from "../src/components/RunDecisionPanel";
import { ACTION_CONFIRMATIONS, resolveRunDecision } from "../src/lib/run-decision";
import type { RunAttributes } from "../src/lib/run-view-state";

afterEach(cleanup);

const permissions = {
  "can-apply": true,
  "can-discard": true,
  "can-cancel": true,
  "can-force-cancel": true,
  "can-comment": true,
  "can-override-policy-check": true,
};
const runs: readonly RunAttributes[] = [
  { status: "planned", actions: { "is-confirmable": true, "is-discardable": true }, permissions },
  { status: "applying", actions: { "is-cancelable": true, "is-force-cancelable": true }, permissions },
  { status: "policy_soft_failed", permissions },
];

test("revoking permission or losing freshness invalidates every open confirmation, even after recovery", () => {
  for (const run of runs) {
    const decision = resolveRunDecision(run, { fresh: true, speculative: false, awaitingAction: null });
    for (const offer of decision.offers) {
      for (const fresh of [true, false]) {
        const confirm = mock((): void => undefined);
        const props = {
          status: run.status,
          canComment: true,
          context: { planId: "plan-a" },
          onConfirm: confirm,
          pending: "",
        };
        const blocked = resolveRunDecision(
          { ...run, permissions: fresh ? {} : permissions },
          { fresh, speculative: false, awaitingAction: null },
        );
        const view = render(<RunDecisionPanel {...props} decision={decision} />);
        const confirmName = ACTION_CONFIRMATIONS[offer.kind].confirmLabel;
        fireEvent.click(view.getByRole("button", { name: offer.label }));
        expect(view.getByRole("button", { name: confirmName })).toBeTruthy();
        view.rerender(<RunDecisionPanel {...props} decision={blocked} />);
        expect(view.queryByRole("button", { name: confirmName })).toBeNull();
        expect(view.getByRole("button", { name: offer.label }).hasAttribute("disabled")).toBeTrue();
        view.rerender(<RunDecisionPanel {...props} decision={decision} />);
        expect(view.queryByRole("button", { name: confirmName })).toBeNull();
        expect(confirm).not.toHaveBeenCalled();
        view.unmount();
      }
    }
  }
});

test("a replacement plan cannot inherit an open confirmation or a comment", () => {
  const decision = resolveRunDecision(
    { status: "planned", actions: { "is-confirmable": true }, permissions },
    { fresh: true, speculative: false, awaitingAction: null },
  );
  const props = { decision, status: "planned", canComment: true, onConfirm: mock((): void => undefined), pending: "" };
  const view = render(
    <RunDecisionPanel {...props} context={{ planId: "plan-a", planVersion: "v1", additions: 1, changes: null }} />,
  );
  fireEvent.click(view.getByRole("button", { name: "Apply changes" }));
  fireEvent.input(view.getByRole("textbox"), { target: { value: "Reviewed version one" } });
  view.rerender(
    <RunDecisionPanel {...props} context={{ planId: "plan-a", planVersion: "v2", additions: 1, changes: null }} />,
  );
  expect(view.queryByRole("button", { name: "Yes, apply changes" })).toBeNull();
  expect(view.queryByText("−0")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Apply changes" }));
  expect(view.getByRole("textbox").textContent).toBe("");
});
