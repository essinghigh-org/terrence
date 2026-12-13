import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import { AccountSettings } from "../src/views/AccountSettings";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

function json(data: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/vnd.api+json" } });
}

function requestUrl(input: string | URL | Request): string {
  return isString(input) ? input : input instanceof URL ? input.toString() : input.url;
}

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function token() {
  return {
    id: "tkn-1",
    attributes: {
      description: "CI pipeline",
      "created-at": "2026-07-01T00:00:00.000Z",
      "last-used-at": null,
      scopes: null,
    },
  };
}

function renderAccount(serve: (url: string, init?: RequestInit) => Promise<Response>) {
  // SAFETY: This fixture serves the JSON:API account reads and the test handles its own mutations.
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/account/details") {
      return json({ data: { id: "user-1", attributes: { username: "alice", email: "alice@example.com" } } });
    }
    if (url === "/api/v2/account/sessions") return json({ data: [] });
    return serve(url, init);
  }) as unknown as typeof fetch;
  return render(
    <MemoryRouter>
      <AccountSettings />
    </MemoryRouter>,
  );
}

const tokenList = "/api/v2/users/user-1/authentication-tokens";

async function requestDeletion(status: 204 | 400) {
  let deletes = 0;
  const view = renderAccount(async (url, init) => {
    if (url === "/api/v2/account/mfa") return json({ data: { attributes: { enabled: false } } });
    if (url === tokenList) return json({ data: [token()] });
    if (url === "/api/v2/authentication-tokens/tkn-1" && init?.method === "DELETE") {
      deletes++;
      return status === 204
        ? new Response(null, { status })
        : json({ errors: [{ title: "Token cannot be deleted" }] }, status);
    }
    throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
  });

  fireEvent.click(await view.findByRole("button", { name: "Delete token tkn-1" }));
  const confirmation = within(await view.findByRole("dialog"));
  expect(confirmation.getByText(/CI pipeline/)).toBeTruthy();
  expect(deletes).toBe(0);
  fireEvent.click(confirmation.getByRole("button", { name: "Delete token" }));
  await view.findByText(status === 204 ? "Token deleted" : "Token cannot be deleted");
  expect(deletes).toBe(1);
  return view;
}

test("deletes an API token and removes it from the list on success", async () => {
  const view = await requestDeletion(204);
  expect(view.queryByText("CI pipeline")).toBeNull();
  expect(view.getByText("No personal API tokens.")).toBeTruthy();
});

test("keeps the token when deleting it fails", async () => {
  const view = await requestDeletion(400);
  expect(view.getByText("CI pipeline")).toBeTruthy();
});

test("profile and MFA remain usable while tokens are pending, then retry without reloading other sections", async () => {
  const delayed = Promise.withResolvers<Response>();
  let tokens = 0;
  let mfa = 0;
  const view = renderAccount(async (url) => {
    if (url === tokenList) return ++tokens === 1 ? delayed.promise : json({ data: [token()] });
    if (url === "/api/v2/account/mfa") {
      mfa++;
      return json({ data: { attributes: { enabled: true } } });
    }
    throw new Error(url);
  });

  expect(await view.findByText("Your account requires an authenticator code at sign in.")).toBeTruthy();
  expect(view.getByDisplayValue("alice")).toBeTruthy();
  expect(view.getByText("Loading API tokens…")).toBeTruthy();
  expect(view.queryByText("No personal API tokens.")).toBeNull();
  delayed.resolve(json({ errors: [{ title: "Temporarily unavailable" }] }, 503));
  fireEvent.click(await view.findByRole("button", { name: "Retry tokens" }));
  expect(await view.findByText("CI pipeline")).toBeTruthy();
  expect(tokens).toBe(2);
  expect(mfa).toBe(1);
});

test("an unavailable or incomplete MFA response never presents enrollment as safe", async () => {
  const responses = [
    json({ errors: [{ title: "Temporarily unavailable" }] }, 503),
    json({ data: { attributes: {} } }),
    json({ data: { attributes: { enabled: false } } }),
  ];
  const view = renderAccount(async (url) => {
    if (url === tokenList) return json({ data: [] });
    if (url === "/api/v2/account/mfa" && responses.length) return responses.shift()!;
    throw new Error(url);
  });
  for (const diagnostic of ["Temporarily unavailable", "Missing MFA status."]) {
    expect(await view.findByText(diagnostic)).toBeTruthy();
    expect(view.queryByText("MFA is not enabled on this account.")).toBeNull();
    expect(view.queryByRole("button", { name: "Set up MFA" })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Retry MFA status" }));
  }
  expect(await view.findByText("MFA is not enabled on this account.")).toBeTruthy();
});

test("loads later token pages only on demand and returns to a valid page after deletion", async () => {
  const pages: string[] = [];
  const view = renderAccount(async (url, init) => {
    if (url === "/api/v2/account/mfa") return json({ data: { attributes: { enabled: false } } });
    if (url === tokenList) {
      pages.push("first");
      return json({ data: [token()], meta: { pagination: { "next-page": pages.length === 1 ? 2 : null } } });
    }
    if (url === tokenList + "?page[number]=2") {
      pages.push("second");
      return json({ data: [{ id: "tkn-2", attributes: { description: "Release automation" } }] });
    }
    if (url === "/api/v2/authentication-tokens/tkn-2" && init?.method === "DELETE")
      return new Response(null, { status: 204 });
    throw new Error(url);
  });
  const next = await view.findByRole("button", { name: "Next" });
  expect(pages).toEqual(["first"]);
  fireEvent.click(next);
  fireEvent.click(await view.findByRole("button", { name: "Delete token tkn-2" }));
  fireEvent.click(within(await view.findByRole("dialog")).getByRole("button", { name: "Delete token" }));
  expect(await view.findByText("Token deleted")).toBeTruthy();
  expect(await view.findByText("CI pipeline")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Next" })).toBeNull();
  expect(pages).toEqual(["first", "second", "first"]);
});

test("a new token stays concealed unless revealed, survives a failed refresh and clears on dismissal", async () => {
  let issued = false;
  const view = renderAccount(async (url, init) => {
    if (url === "/api/v2/account/mfa") return json({ data: { attributes: { enabled: false } } });
    if (url === tokenList) return issued ? json({ errors: [{ title: "Offline" }] }, 503) : json({ data: [] });
    if (url === "/api/v2/tokens" && init?.method === "POST") {
      issued = true;
      return json({ data: { id: "tkn-2", type: "tokens", attributes: { token: "secret-for-test" } } });
    }
    throw new Error(url);
  });
  await view.findByText("No personal API tokens.");
  expect(view.getByRole("link", { name: "Connect an AI assistant" }).getAttribute("href")).toBe(
    "/app/docs/ai-assistants",
  );
  fireEvent.click(view.getByRole("button", { name: "New token" }));
  fireEvent.click(await view.findByRole("button", { name: "Create token" }));
  expect(await view.findByText("Offline")).toBeTruthy();
  expect(view.queryByText("secret-for-test")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Show token" }));
  expect(view.getByText("secret-for-test")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Dismiss token notification" }));
  expect(view.queryByText("secret-for-test")).toBeNull();
  expect(view.queryByRole("button", { name: "Copy token" })).toBeNull();
});
