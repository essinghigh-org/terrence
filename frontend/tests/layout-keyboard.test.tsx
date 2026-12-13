import { afterEach, expect, test } from "bun:test";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { Layout } from "../src/components/Layout";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function renderLayout() {
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input, "http://localhost");
    switch (url.pathname) {
      case "/api/v2/account/details":
        return Response.json({ data: { id: "user-1", attributes: { username: "alice" } } });
      case "/api/v2/organizations":
        return Response.json({ data: [{ id: "org-1", attributes: { name: "acme" } }] });
      case "/api/v2/organizations/acme":
        return Response.json({ data: { attributes: { permissions: {}, capabilities: {} } } });
      case "/api/v2/docs":
        return Response.json({ data: [] });
      default:
        throw new Error(`Unexpected request: ${url.pathname}`);
    }
  }, originalFetch);
  return render(
    <MemoryRouter initialEntries={["/app/acme"]}>
      <Routes>
        <Route path="/app/account" element={<h1>Account settings</h1>} />
        <Route path="/app/acme" element={<Layout />}>
          <Route index element={<input aria-label="Filter projects" />} />
          <Route path="workspaces" element={<h1>Acme workspaces</h1>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

function press(...keys: string[]) {
  for (const key of keys) fireEvent.keyDown(document.body, { key });
}

// Regression: ff68d17
test("sidebar shortcuts follow the user into the workspaces list and ignore key repeat", async () => {
  const view = renderLayout();
  const toggle = (name: string) => view.getByRole("button", { name });
  expect(toggle("Collapse sidebar").getAttribute("aria-expanded")).toBe("true");
  press("[");
  fireEvent.keyDown(document.body, { key: "[", repeat: true });
  expect(toggle("Expand sidebar").getAttribute("aria-expanded")).toBe("false");

  press("g", "w");
  await view.findByRole("heading", { name: "Acme workspaces" });
  press("[");
  expect(toggle("Collapse sidebar").getAttribute("aria-expanded")).toBe("true");
  press("g", "h");
  await view.findByRole("heading", { name: "Account settings" });
});

test("text entry and interrupted shortcuts leave the current page and input alone", async () => {
  const view = renderLayout();
  const field = view.getByRole("textbox", { name: "Filter projects" });
  field.focus();
  for (const key of ["/", "?", "[", "g", "w"]) fireEvent.keyDown(field, { key });
  fireEvent.input(field, { target: { value: "gw/?" } });
  field.blur();
  press("g", "x", "w");
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.getByDisplayValue("gw/?")).toBe(field);
  expect(view.getByRole("button", { name: "Collapse sidebar" })).toBeTruthy();

  press("/");
  const search = await view.findByRole("combobox", { name: "Search commands and resources" });
  fireEvent.keyDown(search, { key: "Escape" });
  await waitFor(() => {
    expect(view.queryByRole("dialog")).toBeNull();
  });
  expect(view.getByDisplayValue("gw/?")).toBe(field);
});

test("turning off single-key navigation leaves Ctrl+K available", async () => {
  const view = renderLayout();
  press("?");
  const preference = await view.findByRole("checkbox", { name: /Enable single-key navigation/, checked: true });
  fireEvent.click(preference);
  fireEvent.keyDown(preference, { key: "Escape" });
  await waitFor(() => {
    expect(view.queryByRole("dialog")).toBeNull();
  });

  press("[", "g", "w", "/", "?");
  expect(view.getByRole("button", { name: "Collapse sidebar" })).toBeTruthy();
  expect(view.getByRole("textbox", { name: "Filter projects" })).toBeTruthy();
  expect(view.queryByRole("dialog")).toBeNull();
  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
  await view.findByRole("combobox", { name: "Search commands and resources" });
});
