import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes } from "react-router-dom";

import { AuthSessionManager, ProtectedRoute } from "../src/Root";
import { Toaster } from "../src/components/ui/toast";
import { AUTH_EXPIRED_EVENT, expireAuthSession, getAuthToken, setAuthToken } from "../src/lib/api";
import { loginPathWithReturnTo, resolveReturnTarget, ssoContinuationQuery } from "../src/lib/return-to";
import { Login } from "../src/views/Login";
import { Register } from "../src/views/Register";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;
let router: ReturnType<typeof createMemoryRouter> | undefined;

const json = (data: JsonValue): Response =>
  new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/vnd.api+json" },
  });

// bun runs every test file in one process, so the module-level auth state in
// lib/api.ts (accessToken/refreshableSession) leaks across files: api.test.ts
// leaves a token behind and ProtectedRoute then treats the first test here as
// signed-in. Reset to a known-unauthenticated state before each test instead
// of relying on file ordering.
beforeEach((): void => {
  expireAuthSession();
});

afterEach((): void => {
  cleanup();
  expireAuthSession();
  router?.dispose();
  router = undefined;
  globalThis.fetch = originalFetch;
});

function getUrlString(input: string | URL | Request): string {
  return input instanceof Request ? input.url : String(input);
}

function changeInput(element: HTMLElement, value: string): void {
  fireEvent.input(element, { target: { value } });
}

async function enterCredentials(view: ReturnType<typeof render>, registration = false) {
  changeInput(await view.findByLabelText(registration ? "Username" : "Username or email address"), "alice");
  changeInput(view.getByLabelText("Password"), "correct horse 123");
  if (registration) changeInput(view.getByLabelText("Email address"), "alice@example.com");
  const submit = view.getByRole("button", { name: registration ? "Create account" : "Sign in" });
  fireEvent.click(submit);
  return submit;
}

function openLogin(entry: string, mustChangePassword = false) {
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    switch (getUrlString(input)) {
      case "/api/v2/ping":
        return json({ "signup-enabled": true, "local-auth-enabled": true });
      case "/api/v2/users":
        return json({ data: { id: "user-1" } });
      case "/api/v2/users/login":
        return json({ data: { attributes: { "session-commit-token": "login-handoff" } } });
      case "/api/v2/users/login/complete":
        return json({ data: { attributes: { token: "user-token", "must-change-password": mustChangePassword } } });
      default:
        throw new Error(`Unexpected request: ${getUrlString(input)}`);
    }
  }, originalFetch);
  router = createMemoryRouter(
    [
      { path: "/login", element: <Login /> },
      { path: "/register", element: <Register /> },
      {
        path: "*",
        element: (
          <ProtectedRoute>
            <h1>Signed in</h1>
          </ProtectedRoute>
        ),
      },
    ],
    { initialEntries: [entry] },
  );
  const view = render(
    <>
      <Toaster />
      <RouterProvider router={router} />
    </>,
  );
  return { view, router };
}

test("an email verification link shows its confirmation and returns to the account after sign-in", async () => {
  const entry = "/app/account?email-verified=1";
  const { view, router } = openLogin(entry);
  await view.findByText("Verification link processed");
  expect(router.state.location.pathname).toBe("/login");
  const query = new URLSearchParams(router.state.location.search);
  expect(query.get("returnTo")).toBe(entry);
  expect(query.get("email-verified")).toBe("1");
  await enterCredentials(view);
  await view.findByRole("heading", { name: "Signed in" });
  expect(router.state.location).toMatchObject({ pathname: "/app/account", search: "?email-verified=1" });
});

test("registration from the login form preserves the requested workspace and filters (#642)", async () => {
  const { view, router } = openLogin("/app/acme/workspaces?search=blue%20green#recent");
  fireEvent.click(await view.findByRole("link", { name: "Create account" }));
  await enterCredentials(view, true);
  await view.findByRole("heading", { name: "Signed in" });
  expect(router.state.location).toMatchObject({
    pathname: "/app/acme/workspaces",
    search: "?search=blue%20green",
    hash: "#recent",
  });
});

test.each([
  { entry: "/login?returnTo=https%3A%2F%2Fevil.example", passwordChange: false, destination: "/app" },
  { entry: "/app/acme/workspaces", passwordChange: true, destination: "/app/account" },
])("sign-in overrides $entry when the destination cannot be used", async ({ entry, passwordChange, destination }) => {
  const { view, router } = openLogin(entry, passwordChange);
  await enterCredentials(view);
  await view.findByRole("heading", { name: "Signed in" });
  expect(router.state.location.pathname).toBe(destination);
});

test("the shared returnTo validator accepts /app paths and rejects the rest (issue #642)", () => {
  expect(resolveReturnTarget("/app/account")).toBe("/app/account");
  expect(resolveReturnTarget("/app")).toBe("/app");
  expect(resolveReturnTarget(null)).toBe("/app");
  expect(resolveReturnTarget(undefined)).toBe("/app");
  expect(resolveReturnTarget("")).toBe("/app");
  expect(resolveReturnTarget("https://evil.example/app")).toBe("/app");
  expect(resolveReturnTarget("//evil.example/app")).toBe("/app");
  expect(resolveReturnTarget("/app/../admin")).toBe("/app");
  expect(resolveReturnTarget("/app/account\r\nSet-Cookie: x")).toBe("/app");
  expect(resolveReturnTarget(42)).toBe("/app");
});

test("SSO gives opaque Terraform state precedence and drops invalid app destinations", () => {
  const state = "a+b/c=";
  expect([...new URLSearchParams(ssoContinuationQuery(state, "/app/account"))]).toEqual([["oauth_state", state]]);
  expect(ssoContinuationQuery(null, "https://evil.example/app")).toBe("");
  expect(ssoContinuationQuery("", "//evil.example/app")).toBe("");
});

test.each([
  { phase: "login", registration: false, mfa: false, endpoint: "/api/v2/users/login" },
  { phase: "MFA login", registration: false, mfa: true, endpoint: "/api/v2/users/login/mfa" },
  { phase: "signup", registration: true, mfa: false, endpoint: "/api/v2/users" },
  { phase: "automatic login", registration: true, mfa: false, endpoint: "/api/v2/users/login" },
])("ignores a stale session abort during $phase", async ({ registration, mfa, endpoint }) => {
  const response = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<undefined>();
  globalThis.fetch = Object.assign(async (input: string | URL | Request): Promise<Response> => {
    const url = getUrlString(input);
    if (url === "/api/v2/ping") return json({ "signup-enabled": true, "local-auth-enabled": true });
    if (url === endpoint) {
      started.resolve(undefined);
      return response.promise;
    }
    if (url === "/api/v2/users") return json({ data: { id: "user-1" } });
    if (url === "/api/v2/users/login")
      return json({ data: { attributes: { "mfa-required": true, "mfa-challenge-token": "challenge-1" } } });
    throw new Error(`Unexpected request: ${url}`);
  }, originalFetch);
  const path = registration ? "/register" : "/login";
  const view = render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={path} element={registration ? <Register /> : <Login />} />
        <Route path="/app" element={<div>HOME</div>} />
      </Routes>
    </MemoryRouter>,
  );
  try {
    let submit = await enterCredentials(view, registration);
    if (mfa) {
      changeInput(await view.findByLabelText("Authentication code"), "123456");
      submit = view.getByRole("button", { name: "Verify code" });
      fireEvent.click(submit);
    }
    await started.promise;
    await act(async (): Promise<void> => {
      setAuthToken("new-session", Date.now() + 60_000, true);
      response.resolve(json({ data: { attributes: { token: "stale-session" } } }));
    });
    await waitFor((): void => {
      expect(submit.hasAttribute("disabled")).toBeFalse();
    });
    expect(view.queryByRole("alert")).toBeNull();
    expect(getAuthToken()).toBe("new-session");
    expect(view.queryByText("HOME")).toBeNull();
  } finally {
    response.resolve(new Response(null, { status: 401 }));
  }
});

// Regression: 0bf6e70
test.each([
  { status: 403, detail: "Accept your invitation before signing in." },
  { status: 429, detail: "Wait one minute before trying again." },
  { status: 503, detail: "The directory is unavailable." },
])("login preserves the server's actionable message on $status", async ({ status, detail }) => {
  globalThis.fetch = Object.assign(async (input: string | URL | Request): Promise<Response> => {
    if (getUrlString(input) === "/api/v2/ping") return json({ "local-auth-enabled": true });
    return Response.json({ errors: [{ status: String(status), title: "Sign in failed", detail }] }, { status });
  }, originalFetch);
  const view = render(
    <MemoryRouter>
      <Login />
    </MemoryRouter>,
  );
  await enterCredentials(view);
  expect((await view.findByRole("alert")).textContent).toContain(detail);
});

test.each([
  { registration: false, failure: Object.assign(new Error("Credentials rejected"), { name: "AbortError" }) },
  { registration: true, failure: new DOMException("Registration unavailable", "NetworkError") },
])("authentication forms still report other errors ($registration)", async ({ registration, failure }) => {
  globalThis.fetch = Object.assign(async (input: string | URL | Request): Promise<Response> => {
    if (getUrlString(input) === "/api/v2/ping") return json({ "signup-enabled": true, "local-auth-enabled": true });
    throw failure;
  }, originalFetch);
  const view = render(<MemoryRouter>{registration ? <Register /> : <Login />}</MemoryRouter>);
  await enterCredentials(view, registration);
  expect((await view.findByRole("alert")).textContent).toBe(failure.message);
});

// Regression: 17cce6b c41062b 589a65b d739c9e
test("login and SSO preserve dashboard queries and run fragments without an extra decode", () => {
  for (const expected of [
    "/app",
    "/app/",
    "/app#section",
    "/app?q=lab%20%26%20prod&q=a%2Bb",
    "/app/account?email-verified=1",
    "/app/acme/workspaces?filter=/../",
    "/app/acme/workspaces/lab/runs/run-1?tab=logs#log-1?line=42&row=2",
  ]) {
    const url = new URL(expected, "https://terrence.test");
    const login = new URL(loginPathWithReturnTo(url.pathname, url.search, url.hash), url);
    const target = login.searchParams.get("returnTo");
    expect(target).toBe(expected);
    expect(resolveReturnTarget(target)).toBe(expected);
    expect(new URLSearchParams(ssoContinuationQuery(null, target)).get("returnTo")).toBe(expected);
  }
  expect(loginPathWithReturnTo("/register", "", "")).toBe("/login");
});

test.each([
  { entry: "/app/acme/workspaces/production/runs/run-1?tab=logs#apply", restore: true },
  { entry: "/login", restore: false },
])("session expiry from $entry preserves only app destinations (#738)", async ({ entry, restore }) => {
  router = createMemoryRouter([{ path: "*", element: <AuthSessionManager /> }], { initialEntries: [entry] });
  render(<RouterProvider router={router} />);
  await act(async () => {
    window.dispatchEvent(new CustomEvent(AUTH_EXPIRED_EVENT));
  });
  expect(router.state.location.pathname).toBe("/login");
  expect(new URLSearchParams(router.state.location.search).get("returnTo")).toBe(restore ? entry : null);
});
