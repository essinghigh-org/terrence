import { expect, mock, spyOn, test } from "bun:test";
import { fireEvent, render, within } from "@testing-library/react";

import { ErrorBoundary } from "../src/components/ErrorBoundary";

function BrokenView(): React.JSX.Element {
  throw new Error("render failed");
}

test("a crashed view lets the user reload from the error alert", () => {
  // React reports the captured render error in development.
  spyOn(console, "error").mockImplementation(() => undefined);
  const reload = mock(() => undefined);
  Reflect.set(window, "location", { reload });

  const view = render(
    <ErrorBoundary>
      <BrokenView />
    </ErrorBoundary>,
  );
  const alert = view.getByRole("alert");
  expect(alert.textContent).not.toContain("render failed");
  expect(reload).not.toHaveBeenCalled();
  fireEvent.click(within(alert).getByRole("button", { name: "Reload page" }));
  expect(reload).toHaveBeenCalledTimes(1);
});
