import { expect, test } from "bun:test";
import { fireEvent, render, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { Breadcrumbs } from "../src/components/Breadcrumbs";

test("the run breadcrumb links to its ancestors and marks the current page without a self-link", async () => {
  const org = { label: "acme", to: "/app/acme" };
  const workspace = { label: "production", to: "/app/acme/workspaces/production" };
  const runs = { label: "Runs", to: `${workspace.to}/runs` };
  const run = { label: "run-abc", to: `${runs.to}/run-abc` };
  const view = render(
    <MemoryRouter initialEntries={[run.to]}>
      <Routes>
        <Route path={run.to} element={<Breadcrumbs items={[org, workspace, runs, run]} />} />
        <Route path={org.to} element={<Breadcrumbs items={[org]} />} />
      </Routes>
    </MemoryRouter>,
  );
  const trail = () => within(view.getByRole("navigation", { name: "Breadcrumb" }));
  expect(
    trail()
      .getAllByRole("link")
      .map((link) => link.getAttribute("href")),
  ).toEqual([org.to, workspace.to, runs.to]);
  expect(trail().getByText(run.label).getAttribute("aria-current")).toBe("page");
  fireEvent.click(trail().getByRole("link", { name: org.label }));
  await view.findByText(org.label);
  expect(trail().getByText(org.label).getAttribute("aria-current")).toBe("page");
  expect(trail().queryByRole("link")).toBeNull();
});
