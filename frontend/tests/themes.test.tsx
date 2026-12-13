import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { isString } from "../src/lib/type-guards";
import { AccountSettings } from "../src/views/AccountSettings";
import { applyTheme, THEMES } from "../src/lib/theme";
import { setDisplayTimezone } from "../src/lib/display-timezone";
import { setDisplayTimeFormat } from "../src/lib/display-time-format";

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  applyTheme("original-light");
  setDisplayTimezone("local");
  setDisplayTimeFormat("24");
});

function account(theme: string) {
  return Response.json({
    data: { id: "user-1", type: "users", attributes: { username: "alice", email: "alice@example.com", theme } },
  });
}

async function openAppearance(save: () => Response | Promise<Response>) {
  const writes: unknown[] = [];
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = input instanceof Request ? input.url : String(input);
    if (init?.method === "PATCH" && path === "/api/v2/account/update") {
      if (!isString(init.body)) throw new Error("Missing account update");
      writes.push(JSON.parse(init.body).data.attributes);
      return save();
    }
    if (path === "/api/v2/account/details") return account("kanagawa-wave");
    if (path === "/api/v2/users/user-1/authentication-tokens" || path === "/api/v2/account/sessions") {
      return Response.json({ data: [] });
    }
    if (path === "/api/v2/account/mfa") return Response.json({ data: { attributes: { enabled: false } } });
    throw new Error(`Unexpected request: ${path}`);
  }, originalFetch);

  const view = render(
    <MemoryRouter>
      <AccountSettings />
    </MemoryRouter>,
  );
  const theme = await view.findByRole("combobox", { name: "Theme" });
  if (!(theme instanceof HTMLSelectElement)) throw new Error("Missing theme selector");
  // The account applies its saved theme in an effect after rendering the selector.
  await waitFor(() => {
    expect(document.documentElement.dataset["theme"]).toBe("kanagawa-wave");
  });
  const choose = (value: string) => fireEvent.change(theme, { target: { value } });
  return { view, theme, choose, writes };
}

test("the account saves the selected theme while time preferences stay on this device", async () => {
  const { view, theme, choose, writes } = await openAppearance(() => account("strata-amoled"));
  expect(theme.value).toBe("kanagawa-wave");
  const options = within(theme);
  expect(options.getByRole("group", { name: "Light themes" })).toBeTruthy();
  expect(options.getByRole("group", { name: "Dark themes" })).toBeTruthy();
  // Every option must be selectable and accepted by PATCH /account/update.
  const ids = Array.from(theme.options, (option) => option.value);
  expect(ids.sort()).toEqual(THEMES.map(({ id }) => id).sort());
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) {
    expect(id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(id.length).toBeLessThanOrEqual(64);
  }

  fireEvent.change(view.getByLabelText("Timezone"), { target: { value: "utc" } });
  fireEvent.change(view.getByLabelText("Time format"), { target: { value: "12" } });
  expect(localStorage.getItem("terrence-display-timezone")).toBe("utc");
  expect(localStorage.getItem("terrence-display-time-format")).toBe("12");
  expect(writes).toEqual([]);

  choose("strata-amoled");
  await view.findByText("Theme updated");
  expect(writes).toEqual([{ theme: "strata-amoled" }]);
  expect(theme.disabled).toBe(false);
  expect(localStorage.getItem("terrence-theme")).toBe("strata-amoled");
  expect(document.documentElement.style.colorScheme).toBe("dark");
  for (const token of ["background", "card", "topbar", "code-background"]) {
    const color = document.documentElement.style.getPropertyValue("--" + token);
    expect(Bun.color("hsl(" + color + ")", "hex")).toBe("#000000");
  }
});

test("a rejected theme preview restores the previous choice and permits a retry", async () => {
  let failed = true;
  const { view, theme, choose, writes } = await openAppearance(() =>
    failed
      ? Response.json({ errors: [{ detail: "Theme unavailable" }] }, { status: 422 })
      : account("everforest-light"),
  );
  choose("everforest-light");
  expect(theme.disabled).toBe(true);
  expect(document.documentElement.style.colorScheme).toBe("light");
  await view.findByText(/Theme unavailable/);
  expect(theme.value).toBe("kanagawa-wave");
  expect(localStorage.getItem("terrence-theme")).toBe("kanagawa-wave");
  expect(document.documentElement.style.colorScheme).toBe("dark");

  failed = false;
  choose("everforest-light");
  await view.findByText("Theme updated");
  expect(view.queryByText(/Theme unavailable/)).toBeNull();
  expect(writes).toEqual([{ theme: "everforest-light" }, { theme: "everforest-light" }]);
  expect(theme.value).toBe("everforest-light");
  expect(applyTheme()).toBe("everforest-light");
});

test("a failed save from a previous visit cannot undo a later theme change", async () => {
  const pending = Promise.withResolvers<Response>();
  const first = await openAppearance(() => pending.promise);
  first.choose("everforest-light");
  expect(first.writes).toEqual([{ theme: "everforest-light" }]);
  first.view.unmount();

  const next = await openAppearance(() => account("dracula"));
  next.choose("dracula");
  await next.view.findByText("Theme updated");
  await act(async () => {
    pending.resolve(Response.json({ errors: [{ detail: "Old save rejected" }] }, { status: 422 }));
  });
  expect(localStorage.getItem("terrence-theme")).toBe("dracula");
  expect(document.documentElement.dataset["theme"]).toBe("dracula");
  expect(next.theme.value).toBe("dracula");
});
