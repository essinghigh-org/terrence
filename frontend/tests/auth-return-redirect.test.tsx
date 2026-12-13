import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

import { AuthSessionManager, ProtectedRoute } from "../src/Root";
import { Toaster } from "../src/components/ui/toast";
import { AUTH_EXPIRED_EVENT, expireAuthSession, getAuthToken, setAuthToken } from "../src/lib/api";
import { loginPathWithReturnTo, resolveReturnTarget, ssoContinuationQuery } from "../src/lib/return-to";
import { Login } from "../src/views/Login";
import { Register } from "../src/views/Register";
import { isRecord, isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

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
  if (localStorage !== undefined) localStorage.clear();
  globalThis.fetch = originalFetch;
});

function getUrlString(input: string | URL | Request): string {
  if (isString(input)) return input;
  if (input instanceof URL) return input.toString();
  if (isRecord(input) && "url" in input) {
    const u = input.url;
    if (isString(u)) return u;
  }
  return "";
}

// SAFETY: the value is an element in the test DOM; callers treat it as an HTMLElement.
const asElement = (el: Element | null): HTMLElement => el as HTMLElement;

const changeInput = (element: HTMLElement, value: string): void => {
  // SAFETY: React attaches the _valueTracker to controlled inputs in the test renderer.
  const tracker = (element as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
  if (tracker !== undefined) {
    tracker.setValue(value === "" ? "x" : "");
  }
  Reflect.set(element, "value", value);
  fireEvent.input(element, { target: { value } });
  fireEvent.change(element, { target: { value } });
};

let capturedPathname = "";
let capturedSearch = "";
function LocationCapture(): React.JSX.Element {
  const location = useLocation();
  capturedPathname = location.pathname;
  capturedSearch = location.search;
  return <div>Login</div>;
}

test("unauthenticated deep links carry their destination to /login", () => {
  render(
    <MemoryRouter initialEntries={["/app/account?email-verified=1"]}>
      <Routes>
        <Route path="/login" element={<LocationCapture />} />
        <Route
          path="/app/*"
          element={
            <ProtectedRoute>
              <div>APP</div>
            </ProtectedRoute>
          }
        />
      </Routes>
    </MemoryRouter>,
  );

  expect(capturedPathname).toBe("/login");
  const loginQuery = new URLSearchParams(capturedSearch);
  expect(loginQuery.get("returnTo")).toBe("/app/account?email-verified=1");
});

test("verification flags ride along to the login URL and raise the login toast", async () => {
  const view = render(
    <MemoryRouter initialEntries={["/app/account?email-verified=1"]}>
      <Toaster />
      <Routes>
        <Route
          path="/login"
          element={
            <>
              <LocationCapture />
              <Login />
            </>
          }
        />
        <Route
          path="/app/*"
          element={
            <ProtectedRoute>
              <div>APP</div>
            </ProtectedRoute>
          }
        />
      </Routes>
    </MemoryRouter>,
  );

  // Full unauthenticated click-through: ProtectedRoute must surface the
  // verification flag at the top level of the login query string, not just
  // encode it inside returnTo, for the Login effect to see it.
  await waitFor((): void => {
    expect(capturedSearch.startsWith("?")).toBe(true);
    expect(new URLSearchParams(capturedSearch).get("email-verified")).toBe("1");
  });
  await waitFor((): void => {
    expect(view.getByText("Verification link processed")).toBeTruthy();
  });
});

test("non-app paths do not get a returnTo parameter", () => {
  render(
    <MemoryRouter initialEntries={["/somewhere-else"]}>
      <Routes>
        <Route path="/login" element={<LocationCapture />} />
        <Route
          path="*"
          element={
            <ProtectedRoute>
              <div>APP</div>
            </ProtectedRoute>
          }
        />
      </Routes>
    </MemoryRouter>,
  );

  expect(capturedPathname).toBe("/login");
  expect(capturedSearch).toBe("");
});

test("sign-in returns the user to the preserved destination", async () => {
  const fetchMock = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = getUrlString(input);
    if (url === "/api/v2/ping") return json({});
    if (url === "/api/v2/users/login")
      return json({ data: { attributes: { "session-commit-token": "login-handoff" } } });
    if (url === "/api/v2/users/login/complete") return json({ data: { attributes: { token: "user-token" } } });
    throw new Error(`Unexpected request: ${url}`);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/login?returnTo=%2Fapp%2Faccount"]}>
      <Toaster />
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/app/account" element={<div>ACCOUNT</div>} />
        <Route path="/app" element={<div>HOME</div>} />
      </Routes>
    </MemoryRouter>,
  );

  changeInput(asElement(view.getByLabelText(/Username/i)), "alice");
  changeInput(asElement(view.getByLabelText("Password")), "correct horse");
  await act(async (): Promise<void> => {
    const form = view.getByRole("button", { name: "Sign in" }).closest("form");
    if (form !== null) fireEvent.submit(form);
  });

  await waitFor((): void => {
    expect(view.getByText("ACCOUNT")).toBeTruthy();
  });
  expect(view.queryByText("HOME")).toBeNull();
});

test("external returnTo values are ignored", async () => {
  const fetchMock = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = getUrlString(input);
    if (url === "/api/v2/ping") return json({});
    if (url === "/api/v2/users/login")
      return json({ data: { attributes: { "session-commit-token": "login-handoff" } } });
    if (url === "/api/v2/users/login/complete") return json({ data: { attributes: { token: "user-token" } } });
    throw new Error(`Unexpected request: ${url}`);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/login?returnTo=https%3A%2F%2Fevil.example"]}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/app" element={<div>HOME</div>} />
      </Routes>
    </MemoryRouter>,
  );

  changeInput(asElement(view.getByLabelText(/Username/i)), "alice");
  changeInput(asElement(view.getByLabelText("Password")), "correct horse");
  await act(async (): Promise<void> => {
    const form = view.getByRole("button", { name: "Sign in" }).closest("form");
    if (form !== null) fireEvent.submit(form);
  });

  await waitFor((): void => {
    expect(view.getByText("HOME")).toBeTruthy();
  });
});

test("arriving at login from the verification redirect shows a confirmation toast", async () => {
  const view = render(
    <MemoryRouter initialEntries={["/login?email-verified=1"]}>
      <Toaster />
      <Routes>
        <Route path="/login" element={<Login />} />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByText("Verification link processed")).toBeTruthy();
  });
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

test("SSO buttons preserve Terraform OAuth state or a validated app destination", () => {
  expect(ssoContinuationQuery("opaque-oauth-state", "/app/account")).toBe("?oauth_state=opaque-oauth-state");
  expect(ssoContinuationQuery(null, "/app/account?tab=security")).toBe("?returnTo=%2Fapp%2Faccount%3Ftab%3Dsecurity");
  expect(ssoContinuationQuery(null, "https://evil.example/app")).toBe("");
  expect(ssoContinuationQuery("", "//evil.example/app")).toBe("");
});

test("registration restores the preserved destination through the shared validator (issue #642)", async () => {
  const fetchMock = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = getUrlString(input);
    if (url === "/api/v2/ping") return json({ "signup-enabled": true });
    if (url === "/api/v2/users") return json({ data: { id: "user-1" } });
    if (url === "/api/v2/users/login")
      return json({ data: { attributes: { "session-commit-token": "login-handoff" } } });
    if (url === "/api/v2/users/login/complete") return json({ data: { attributes: { token: "user-token" } } });
    throw new Error(`Unexpected request: ${url}`);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/register?returnTo=%2Fapp%2Faccount"]}>
      <Routes>
        <Route path="/register" element={<Register />} />
        <Route path="/app/account" element={<div>ACCOUNT</div>} />
        <Route path="/app" element={<div>HOME</div>} />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByLabelText("Username")).toBeTruthy();
  });
  changeInput(asElement(view.getByLabelText("Username")), "alice");
  changeInput(asElement(view.getByLabelText("Email address")), "alice@example.com");
  changeInput(asElement(view.getByLabelText("Password")), "correct horse 123");
  await act(async (): Promise<void> => {
    const form = view.getByRole("button", { name: "Create account" }).closest("form");
    if (form !== null) fireEvent.submit(form);
  });

  await waitFor((): void => {
    expect(view.getByText("ACCOUNT")).toBeTruthy();
  });
  expect(view.queryByText("HOME")).toBeNull();
});

test.each([
  { phase: "login", registration: false, mfa: false, endpoint: "/api/v2/users/login" },
  { phase: "MFA login", registration: false, mfa: true, endpoint: "/api/v2/users/login/mfa" },
  { phase: "signup", registration: true, mfa: false, endpoint: "/api/v2/users" },
  { phase: "automatic login", registration: true, mfa: false, endpoint: "/api/v2/users/login" },
])("ignores a stale session abort during $phase", async ({ registration, mfa, endpoint }) => {
  let release: ((response: Response) => void) | undefined;
  const response = new Promise<Response>((resolve): void => {
    release = resolve;
  });
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve): void => {
    markStarted = resolve;
  });
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = getUrlString(input);
    if (url === "/api/v2/ping") return json({ "signup-enabled": true, "local-auth-enabled": true });
    if (url === endpoint) {
      markStarted?.();
      return response;
    }
    if (url === "/api/v2/users") return json({ data: { id: "user-1" } });
    if (url === "/api/v2/users/login")
      return json({ data: { attributes: { "mfa-required": true, "mfa-challenge-token": "challenge-1" } } });
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;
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
    const usernameLabel = registration ? "Username" : "Username or email address";
    changeInput(await view.findByLabelText(usernameLabel), "alice");
    changeInput(view.getByLabelText("Password"), "correct horse 123");
    if (registration) changeInput(view.getByLabelText("Email address"), "alice@example.com");
    let submit = view.getByRole("button", { name: registration ? "Create account" : "Sign in" });
    await act(async (): Promise<void> => {
      fireEvent.submit(submit.closest("form")!);
    });
    if (mfa) {
      changeInput(await view.findByLabelText("Authentication code"), "123456");
      submit = view.getByRole("button", { name: "Verify code" });
      await act(async (): Promise<void> => {
        fireEvent.submit(submit.closest("form")!);
      });
    }
    await started;
    await act(async (): Promise<void> => {
      setAuthToken("new-session", Date.now() + 60_000, true);
      release?.(json({ data: { attributes: { token: "stale-session" } } }));
    });
    await waitFor((): void => {
      expect((submit as HTMLButtonElement).disabled).toBeFalse();
    });
    expect(view.queryByRole("alert")).toBeNull();
    expect(getAuthToken()).toBe("new-session");
    expect(view.queryByText("HOME")).toBeNull();
  } finally {
    release?.(new Response(null, { status: 401 }));
  }
});

// Regression: 0bf6e70
test.each([
  { status: 403, detail: "Accept your invitation before signing in." },
  { status: 429, detail: "Wait one minute before trying again." },
  { status: 503, detail: "The directory is unavailable." },
])("login preserves the server's actionable message on $status", async ({ status, detail }) => {
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    if (getUrlString(input) === "/api/v2/ping") return json({ "local-auth-enabled": true });
    return Response.json({ errors: [{ status: String(status), title: "Sign in failed", detail }] }, { status });
  }) as unknown as typeof fetch;
  const view = render(
    <MemoryRouter>
      <Login />
    </MemoryRouter>,
  );
  changeInput(await view.findByLabelText("Username or email address"), "alice");
  changeInput(view.getByLabelText("Password"), "correct horse 123");
  fireEvent.submit(view.getByRole("button", { name: "Sign in" }).closest("form")!);
  expect((await view.findByRole("alert")).textContent).toContain(detail);
});

test.each([
  { registration: false, failure: Object.assign(new Error("Credentials rejected"), { name: "AbortError" }) },
  { registration: true, failure: new DOMException("Registration unavailable", "NetworkError") },
])("authentication forms still report other errors ($registration)", async ({ registration, failure }) => {
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    if (getUrlString(input) === "/api/v2/ping") return json({ "signup-enabled": true, "local-auth-enabled": true });
    throw failure;
  }) as unknown as typeof fetch;
  const view = render(<MemoryRouter>{registration ? <Register /> : <Login />}</MemoryRouter>);
  changeInput(await view.findByLabelText(registration ? "Username" : "Username or email address"), "alice");
  changeInput(view.getByLabelText("Password"), "correct horse 123");
  if (registration) changeInput(view.getByLabelText("Email address"), "alice@example.com");
  await act(async (): Promise<void> => {
    fireEvent.submit(view.getByRole("button", { name: registration ? "Create account" : "Sign in" }).closest("form")!);
  });
  expect((await view.findByRole("alert")).textContent).toBe(failure.message);
});

// Regression: 17cce6b c41062b 589a65b d739c9e
test("login and SSO round-trip app paths, including dashboard filters and fragments", () => {
  for (const path of ["/app", "/app/", "/app/account", "/app/workspaces/ws-1/runs/run-1"]) {
    for (const search of ["", "?email-verified=1", "?q=lab%20%26%20prod&q=a%2Bb", "?filter=/../"]) {
      for (const hash of ["", "#plans", "#log-1?line=42&row=2"]) {
        const expected = path + search + hash;
        const login = new URL(loginPathWithReturnTo(path, search, hash), "https://terrence.test");
        const target = login.searchParams.get("returnTo");
        expect(resolveReturnTarget(target)).toBe(expected);
        expect(new URLSearchParams(ssoContinuationQuery(null, target)).get("returnTo")).toBe(expected);
        const state = "a+b/c=";
        const oauth = new URLSearchParams(ssoContinuationQuery(state, target));
        expect([...oauth]).toEqual([["oauth_state", state]]);
      }
    }
  }
});

test("the login-path helper preserves /app destinations and drops the rest (issue #738)", () => {
  expect(loginPathWithReturnTo("/app/workspaces/ws-1/runs/run-1", "?tab=logs", "")).toBe(
    "/login?returnTo=%2Fapp%2Fworkspaces%2Fws-1%2Fruns%2Frun-1%3Ftab%3Dlogs",
  );
  expect(loginPathWithReturnTo("/app", "", "#section")).toBe("/login?returnTo=%2Fapp%23section");
  expect(loginPathWithReturnTo("/login", "", "")).toBe("/login");
  expect(loginPathWithReturnTo("/register", "", "")).toBe("/login");
  expect(loginPathWithReturnTo("/app/account", "", "", { "email-verified": "1" })).toBe(
    "/login?returnTo=%2Fapp%2Faccount&email-verified=1",
  );
});

test("session expiry preserves the viewed run through the sign-in round-trip (issue #738)", async () => {
  render(
    <MemoryRouter initialEntries={["/app/workspaces/ws-1/runs/run-1?tab=logs"]}>
      <Routes>
        <Route path="/app/*" element={<AuthSessionManager />} />
        <Route path="/login" element={<LocationCapture />} />
      </Routes>
    </MemoryRouter>,
  );

  await act(async (): Promise<void> => {
    window.dispatchEvent(new CustomEvent(AUTH_EXPIRED_EVENT));
  });

  expect(capturedPathname).toBe("/login");
  expect(new URLSearchParams(capturedSearch).get("returnTo")).toBe("/app/workspaces/ws-1/runs/run-1?tab=logs");
});

test("session expiry outside the app lands on the plain login (issue #738)", async () => {
  render(
    <MemoryRouter initialEntries={["/login"]}>
      <Routes>
        <Route
          path="/login"
          element={
            <>
              <AuthSessionManager />
              <LocationCapture />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );

  await act(async (): Promise<void> => {
    window.dispatchEvent(new CustomEvent(AUTH_EXPIRED_EVENT));
  });

  // Already on /login with no destination: no returnTo, so no login loop.
  expect(capturedPathname).toBe("/login");
  expect(capturedSearch).toBe("");
});
