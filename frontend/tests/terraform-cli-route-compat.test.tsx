import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";

import Root from "../src/Root";
import { setAuthToken } from "../src/lib/api";

async function renderRoutes(entry: string) {
  const router = createMemoryRouter([{ path: "*", element: <Root /> }], { initialEntries: [entry] });
  const view = await act(async () => render(<RouterProvider router={router} />));
  return {
    ...view,
    location: (): string => {
      const { pathname, search, hash } = router.state.location;
      return pathname + search + hash;
    },
  };
}

beforeEach((): void => {
  // The /app/* subtree requires an authenticated session; supply an in-memory token.
  setAuthToken("test-token", null, false);
});

afterEach((): void => {
  cleanup();
  if (localStorage !== undefined) localStorage.clear();
});

// Regression: 0c563c9
test("legacy workspace links resolve to the same canonical destination with search and fragment intact", async () => {
  for (const workspace of ["production", "my%20workspace"]) {
    for (const suffix of ["runs", "variables", "runs/run-123", "runs/run-%40123?foo=bar&foo=baz#plan"]) {
      const canonical = `/app/acme/workspaces/${workspace}/${suffix}`;
      const view = await renderRoutes(`/app/acme/${workspace}/${suffix}`);
      await waitFor((): void => {
        expect(view.location()).toBe(canonical);
      });
      view.unmount();
    }
  }
});

test("legacy registry settings links open the matching registry tab", async () => {
  for (const [tab, search] of [
    ["modules", ""],
    ["providers", "?tab=providers"],
  ] as const) {
    const view = await renderRoutes(`/app/acme/settings/registry-${tab}`);
    await waitFor((): void => {
      expect(view.location()).toBe(`/app/acme/registry${search}`);
    });
    view.unmount();
  }
});

test("a legacy redirect shows a one-time dismissible notice (issue #641)", async () => {
  sessionStorage.clear();
  const view = await renderRoutes("/app/acme/production/runs/run-123");
  await waitFor((): void => {
    expect(view.location()).toBe("/app/acme/workspaces/production/runs/run-123");
  });
  // The notice names the legacy path that was replaced.
  const notice = await view.findByText(/You followed a Terraform CLI link/);
  expect(notice.textContent).toContain("/app/acme/production/runs/run-123");
  // Dismissing removes it, and the consumed flag does not come back.
  fireEvent.click(view.getByRole("button", { name: "Dismiss redirect notice" }));
  expect(view.queryByText(/You followed a Terraform CLI link/)).toBeNull();
  view.unmount();
  const canonical = await renderRoutes("/app/acme/workspaces/production/runs/run-123");
  await canonical.findByRole("main");
  expect(canonical.queryByText(/You followed a Terraform CLI link/)).toBeNull();
});
