import { expect, mock, test } from "bun:test";
import { fireEvent, render, within } from "@testing-library/react";
import { DegradedBanner } from "../src/components/DegradedBanner";

test("a stale-data warning offers retry only when an action is available", () => {
  const title = "Run history may be out of date.";
  const retry = mock(() => undefined);
  const view = render(<DegradedBanner title={title} actionLabel="Retry" onAction={retry} />);
  const warning = within(view.getByRole("alert"));
  expect(warning.getByText(title)).toBeTruthy();
  fireEvent.click(warning.getByRole("button", { name: "Retry" }));
  expect(retry).toHaveBeenCalledTimes(1);

  view.rerender(<DegradedBanner title={title} actionLabel="Retry" />);
  expect(view.getByRole("alert").textContent).toContain(title);
  expect(view.queryByRole("button")).toBeNull();
});
