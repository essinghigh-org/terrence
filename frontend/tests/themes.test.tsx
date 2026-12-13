import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import { AccountSettings } from "../src/views/AccountSettings";
import { applyTheme, applyThemeIfUnchanged, getThemeRevision, THEMES } from "../src/lib/theme";
import { setDisplayTimezone } from "../src/lib/display-timezone";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

function json(data: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/vnd.api+json" },
  });
}

function requestUrl(input: string | URL | Request): string {
  return isString(input) ? input : input instanceof URL ? input.toString() : input.url;
}

function account(theme = "original-light"): Response {
  return json({
    data: {
      id: "user-1",
      type: "users",
      attributes: { username: "alice", email: "alice@example.com", theme, "must-change-password": false },
    },
  });
}

afterEach((): void => {
  cleanup();
  applyTheme("original-light");
  setDisplayTimezone("local");
  if (localStorage !== undefined) localStorage.removeItem("terrence-display-timezone");
  globalThis.fetch = originalFetch;
});

test("lists extensible light/dark themes and persists a selection", async () => {
  let updatedTheme = "";
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/account/details") return account();
    if (url === "/api/v2/users/user-1/authentication-tokens") return json({ data: [] });
    if (url === "/api/v2/account/sessions") return json({ data: [] });
    if (url === "/api/v2/account/mfa") return json({ data: { attributes: { enabled: false } } });
    if (url === "/api/v2/account/update" && init?.method === "PATCH") {
      const body = isString(init.body) ? init.body : "";
      // SAFETY: the request body was JSON.stringify'd by the caller before fetch.
      updatedTheme = JSON.parse(body).data.attributes.theme as string;
      return account(updatedTheme);
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter>
      <AccountSettings />
    </MemoryRouter>,
  );
  // SAFETY: the component renders this element type for the queried role/label.
  const select = (await view.findByLabelText("Theme")) as HTMLSelectElement;

  expect(select.querySelectorAll("optgroup")).toHaveLength(2);
  expect(view.getByRole("option", { name: "Catppuccin Latte" })).toBeTruthy();
  expect(view.getByRole("option", { name: "Dracula" })).toBeTruthy();
  expect(view.getByRole("option", { name: "Strata AMOLED" })).toBeTruthy();

  fireEvent.change(select, { target: { value: "dracula" } });
  await waitFor((): void => {
    expect(view.getByText("Theme updated")).toBeTruthy();
  });
  expect(updatedTheme).toBe("dracula");
  expect(localStorage.getItem("terrence-theme")).toBe("dracula");
  expect(document.documentElement.dataset["theme"]).toBe("dracula");
  expect(document.documentElement.classList.contains("dark")).toBeTrue();
  expect(document.documentElement.style.getPropertyValue("--topbar")).toBe("232 18% 15%");
  expect(document.documentElement.style.getPropertyValue("--topbar-foreground")).toBe("60 30% 96%");

  fireEvent.change(select, { target: { value: "strata-amoled" } });
  await waitFor((): void => {
    expect(updatedTheme).toBe("strata-amoled");
    expect(select.disabled).toBe(false);
  });
  expect(localStorage.getItem("terrence-theme")).toBe("strata-amoled");
  expect(applyTheme()).toBe("strata-amoled");
  expect(document.documentElement.style.colorScheme).toBe("dark");
  for (const token of ["background", "card", "topbar", "code-background"]) {
    const color = document.documentElement.style.getPropertyValue("--" + token);
    expect(Bun.color("hsl(" + color + ")", "hex")).toBe("#000000");
  }
});

test("changes the display timezone locally without an account update", async () => {
  const fetchMock = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/account/details") return account();
    if (url === "/api/v2/users/user-1/authentication-tokens") return json({ data: [] });
    if (url === "/api/v2/account/sessions") return json({ data: [] });
    if (url === "/api/v2/account/mfa") return json({ data: { attributes: { enabled: false } } });
    throw new Error(`Unexpected request: ${url}`);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <MemoryRouter>
      <AccountSettings />
    </MemoryRouter>,
  );
  // SAFETY: the component renders this element type for the queried role/label.
  const select = (await view.findByLabelText("Timezone")) as HTMLSelectElement;

  expect(select.value).toBe("local");
  fireEvent.change(select, { target: { value: "utc" } });

  await waitFor((): void => {
    expect(select.value).toBe("utc");
  });
  expect(localStorage.getItem("terrence-display-timezone")).toBe("utc");
  expect(fetchMock).toHaveBeenCalledTimes(4);
});
test("ignores an account theme read that started before a newer theme selection", (): void => {
  const accountReadRevision = getThemeRevision();
  applyTheme("dracula");

  expect(applyThemeIfUnchanged("original-light", accountReadRevision)).toBeFalse();
  expect(document.documentElement.dataset["theme"]).toBe("dracula");
});

test("applies the locally stored theme without an account request", (): void => {
  localStorage.setItem("terrence-theme", "nord-dark");

  applyTheme();

  expect(document.documentElement.dataset["theme"]).toBe("nord-dark");
  expect(document.documentElement.classList.contains("dark")).toBeTrue();
});

test("expanded catalog ships balanced light and dark families", (): void => {
  const ids = THEMES.map((theme): string => theme.id);
  for (const id of ["everforest-light", "flexoki-light", "everforest-dark", "kanagawa-wave", "flexoki-dark"]) {
    expect(ids).toContain(id);
  }
  // IDs must satisfy the backend's account-update validation so every
  // catalog entry can be persisted through PATCH /account/update.
  for (const id of ids) {
    expect(id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(id.length).toBeLessThanOrEqual(64);
  }
});

test("selects and applies a newly added dark theme end to end", async () => {
  let updatedTheme = "";
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/account/details") return account();
    if (url === "/api/v2/users/user-1/authentication-tokens") return json({ data: [] });
    if (url === "/api/v2/account/sessions") return json({ data: [] });
    if (url === "/api/v2/account/mfa") return json({ data: { attributes: { enabled: false } } });
    if (url === "/api/v2/account/update" && init?.method === "PATCH") {
      const body = isString(init.body) ? init.body : "";
      // SAFETY: the request body was JSON.stringify'd by the caller before fetch.
      updatedTheme = JSON.parse(body).data.attributes.theme as string;
      return account(updatedTheme);
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter>
      <AccountSettings />
    </MemoryRouter>,
  );
  // SAFETY: the component renders this element type for the queried role/label.
  const select = (await view.findByLabelText("Theme")) as HTMLSelectElement;

  expect(view.getByRole("option", { name: "Kanagawa Wave" })).toBeTruthy();
  expect(view.getByRole("option", { name: "Everforest Light" })).toBeTruthy();

  fireEvent.change(select, { target: { value: "kanagawa-wave" } });
  await waitFor((): void => {
    expect(view.getByText("Theme updated")).toBeTruthy();
  });
  expect(updatedTheme).toBe("kanagawa-wave");
  expect(localStorage.getItem("terrence-theme")).toBe("kanagawa-wave");
  expect(document.documentElement.dataset["theme"]).toBe("kanagawa-wave");
  expect(document.documentElement.classList.contains("dark")).toBeTrue();
  expect(document.documentElement.style.getPropertyValue("--primary")).toBe("167 46% 62%");
});
