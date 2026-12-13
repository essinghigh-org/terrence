import { expect, mock, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { EmptyState } from "../src/components/EmptyState";

test("a read-only empty state keeps in-app help available without a creation action", async () => {
  const view = render(
    <MemoryRouter>
      <Routes>
        <Route
          path="/"
          element={
            <EmptyState
              title="No runs yet"
              description="Run history will appear here."
              headingLevel="h3"
              actionLabel="Start run"
              docsHref="/app/docs/runs"
            />
          }
        />
        <Route path="/app/docs/runs" element={<h1>Run documentation</h1>} />
      </Routes>
    </MemoryRouter>,
  );
  expect(view.getByRole("heading", { name: "No runs yet", level: 3 })).toBeTruthy();
  expect(view.getByText("Run history will appear here.")).toBeTruthy();
  expect(view.queryByText("Start run")).toBeNull();
  fireEvent.click(view.getByRole("link", { name: "Read the docs" }));
  await view.findByRole("heading", { name: "Run documentation" });
});

test("the primary action starts a run while external documentation opens separately", () => {
  const start = mock(() => undefined);
  const view = render(
    <EmptyState
      title="No runs yet"
      actionLabel="Start run"
      onAction={start}
      docsHref="https://example.com/docs/runs"
    />,
  );
  fireEvent.click(view.getByRole("button", { name: "Start run" }));
  expect(start).toHaveBeenCalledTimes(1);
  const docs = view.getByRole("link", { name: "Read the docs" });
  expect(docs.getAttribute("href")).toBe("https://example.com/docs/runs");
  expect(docs.getAttribute("target")).toBe("_blank");
  expect(docs.getAttribute("rel")).toContain("noreferrer");
});
