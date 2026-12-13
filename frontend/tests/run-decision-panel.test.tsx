import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { RunDecisionPanel } from "../src/components/RunDecisionPanel";
import { resolveRunDecision } from "../src/lib/run-decision";
import type { RunAttributes } from "../src/lib/run-view-state";

afterEach(cleanup);

const permissions = { "can-apply": true, "can-discard": true, "can-comment": true };
const review: RunAttributes = {
  status: "planned",
  actions: { "is-confirmable": true, "is-discardable": true },
  permissions,
};

test.each(["lost approval rights", "stale run data"])("apply confirmation must be reopened after %s", (reason) => {
  const confirm = mock((): void => undefined);
  const panel = (run: RunAttributes, fresh: boolean): React.JSX.Element => (
    <RunDecisionPanel
      status={run.status}
      decision={resolveRunDecision(run, { fresh, speculative: false, awaitingAction: null })}
      context={{ planId: "plan-a" }}
      onConfirm={confirm}
      canComment
      pending=""
    />
  );
  const view = render(panel(review, true));
  fireEvent.click(view.getByRole("button", { name: "Apply changes" }));
  expect(view.getByRole("button", { name: "Yes, apply changes" })).toBeTruthy();

  if (reason === "lost approval rights") {
    view.rerender(
      panel({ ...review, actions: { "is-confirmable": false, "is-discardable": false }, permissions: {} }, true),
    );
    expect(view.queryByRole("button", { name: "Apply changes" })).toBeNull();
  } else {
    view.rerender(panel(review, false));
    const apply = view.getByRole("button", { name: "Apply changes", description: /Reload before applying/ });
    expect(apply.hasAttribute("disabled")).toBeTrue();
  }
  expect(view.queryByRole("button", { name: "Yes, apply changes" })).toBeNull();
  view.rerender(panel(review, true));
  expect(view.queryByRole("button", { name: "Yes, apply changes" })).toBeNull();
  expect(view.getByRole("button", { name: "Apply changes" }).hasAttribute("disabled")).toBeFalse();
  expect(confirm).not.toHaveBeenCalled();
});

test("a replacement plan cannot inherit an open confirmation or a comment", () => {
  const decision = resolveRunDecision(review, { fresh: true, speculative: false, awaitingAction: null });
  const props = { decision, status: "planned", canComment: true, onConfirm: mock((): void => undefined), pending: "" };
  const view = render(
    <RunDecisionPanel {...props} context={{ planId: "plan-a", planVersion: "v1", additions: 1, changes: null }} />,
  );
  fireEvent.click(view.getByRole("button", { name: "Apply changes" }));
  fireEvent.input(view.getByRole("textbox"), { target: { value: "Reviewed version one" } });
  expect(view.getByDisplayValue("Reviewed version one")).toBeTruthy();
  view.rerender(
    <RunDecisionPanel {...props} context={{ planId: "plan-a", planVersion: "v2", additions: 1, changes: null }} />,
  );
  expect(view.queryByRole("button", { name: "Yes, apply changes" })).toBeNull();
  expect(view.getByText("— destroy")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Apply changes" }));
  expect(view.getByRole("textbox")).toHaveProperty("value", "");
});
