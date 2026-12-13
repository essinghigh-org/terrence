import { afterEach, expect, test } from "bun:test";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createMemoryRouter, Link, NavigationType, Outlet, RouterProvider } from "react-router-dom";
import { UnsavedChangesProvider } from "../src/lib/use-unsaved-changes";
import { isString } from "../src/lib/type-guards";
import { AdminAppearance } from "../src/views/AdminAppearance";

const originalFetch = globalThis.fetch;
let router: ReturnType<typeof createMemoryRouter>;
const page = "/app/admin/appearance";
const canCloseTab = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

afterEach(() => {
  cleanup();
  router.dispose();
  globalThis.fetch = originalFetch;
});

async function openSettings(saveFooter?: () => Response | Promise<Response>) {
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "/api/v2/admin/banners") {
      if (init?.method === "POST" && isString(init.body)) {
        const { data } = JSON.parse(init.body);
        return Response.json({ data: { ...data, id: "banner-1" } });
      }
      return Response.json({ data: [] });
    }
    if (url === "/api/v2/admin/customization-settings") {
      if (init?.method === "PATCH" && saveFooter) return saveFooter();
      return Response.json({ data: { attributes: { footer: "Old footer" } } });
    }
    throw new Error(`Unexpected request: ${url}`);
  }, originalFetch);
  router = createMemoryRouter(
    [
      {
        element: (
          <UnsavedChangesProvider>
            <Link to="/app/admin">Administration</Link>
            <Outlet />
          </UnsavedChangesProvider>
        ),
        children: [
          { path: page, element: <AdminAppearance /> },
          { path: "/app/admin", element: <h1>Administration</h1> },
        ],
      },
    ],
    { initialEntries: [page] },
  );
  const view = render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>,
  );
  await view.findByLabelText("Footer");
  return view;
}

// Back and Forward through a real comment draft are covered in browser/unsaved-changes.test.ts.
test("saving an announcement leaves a failed footer draft protected until retry succeeds", async () => {
  let fail = true;
  const view = await openSettings(() =>
    fail
      ? Response.json({ errors: [{ detail: "Unable to save footer" }] }, { status: 422 })
      : Response.json({ data: { attributes: { footer: "Contact support" } } }),
  );
  const edit = (name: string, value: string) => fireEvent.input(view.getByLabelText(name), { target: { value } });
  const click = (name: string) => fireEvent.click(view.getByRole("button", { name }));
  const leave = () => fireEvent.click(view.getByRole("link", { name: "Administration" }));

  const stay = async () => {
    leave();
    expect(await view.findAllByRole("dialog")).toHaveLength(1);
    click("Stay");
    await waitFor(() => {
      expect(view.queryByRole("dialog")).toBeNull();
    });
  };

  expect(canCloseTab()).toBe(true);
  edit("Title", "Planned maintenance");
  expect(canCloseTab()).toBe(false);
  edit("Body", "Save your work before 18:00.");
  edit("Footer", "Contact support");
  await stay();
  expect(view.getByDisplayValue("Planned maintenance")).toBeTruthy();

  click("Save announcement");
  await view.findByText("Announcement saved.");
  click("Save customization");
  await view.findByText(/Unable to save footer/);
  expect(canCloseTab()).toBe(false);
  await stay();
  expect(view.getByDisplayValue("Contact support")).toBeTruthy();

  fail = false;
  click("Save customization");
  await view.findByText("Customization saved.");
  await waitFor(() => {
    expect(canCloseTab()).toBe(true);
  });
  leave();
  await view.findByRole("heading", { name: "Administration" });
  expect(view.queryByRole("dialog")).toBeNull();
});

test("discard proceeds to the latest requested section, even when only the fragment changes", async () => {
  const view = await openSettings();
  fireEvent.input(view.getByLabelText("Footer"), { target: { value: "Draft" } });
  const replace = async (target: string) => {
    await act(async () => {
      await router.navigate(target, { replace: true });
    });
  };

  await replace(page);
  expect(view.queryByRole("dialog")).toBeNull();
  await replace("?tab=banner");
  fireEvent.click(await view.findByRole("button", { name: "Stay" }));
  expect(router.state.location.search).toBe("");
  expect(view.getByDisplayValue("Draft")).toBeTruthy();

  await replace("#banner-title");
  fireEvent.click(await view.findByRole("button", { name: "Discard and leave" }));
  await waitFor(() => {
    expect(router.state.location.hash).toBe("#banner-title");
  });
  expect(router.state.location.search).toBe("");
  expect(router.state.historyAction).toBe(NavigationType.Replace);
  view.unmount();
  expect(canCloseTab()).toBe(true);
});
