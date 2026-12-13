import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { Layout } from "../src/components/Layout";
import { consumeAuthExpiry, expireAuthSession, setAuthToken } from "../src/lib/api";

const originalFetch = globalThis.fetch;
afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
  expireAuthSession();
  consumeAuthExpiry();
});

function renderSession() {
  return render(
    <MemoryRouter initialEntries={["/app"]}>
      <Layout>
        <p>Still navigable</p>
      </Layout>
    </MemoryRouter>,
  );
}

function sandboxResponse(available: boolean): Response {
  const sandbox = { enabled: true, available, reason: "Landlock missing", docs: "https://docs.kernel.org/" };
  return Response.json({ data: { attributes: { "run-sandbox": sandbox } } });
}

test("sandbox metadata follows the authenticated layout and clears a warning when the account changes", async () => {
  expireAuthSession();
  const headers: (string | null)[] = [];
  // SAFETY: the test supplies the HTTP responses used by Layout.
  globalThis.fetch = mock(async (input: string | Request | URL, init?: RequestInit): Promise<Response> => {
    if (input !== "/api/v2/meta") return Response.json({ data: [] });
    headers.push(new Headers(init?.headers).get("Authorization"));
    return sandboxResponse(headers.length > 1);
  }) as unknown as typeof fetch;
  const view = renderSession();
  expect(headers).toEqual([]);
  await act(async () => {
    setAuthToken("first");
  });
  expect((await view.findByRole("alert")).textContent).toContain("Landlock missing");
  expect(view.getByRole("link", { name: "Kernel documentation" }).getAttribute("href")).toBe(
    "https://docs.kernel.org/",
  );
  expect(view.getByText("Still navigable")).toBeTruthy();
  await act(async () => {
    setAuthToken("second");
  });
  await waitFor(() => {
    expect(headers).toEqual(["Bearer first", "Bearer second"]);
  });
  expect(view.queryByRole("alert")).toBeNull();
});

test("leaving the session cancels an in-flight metadata request", () => {
  setAuthToken("active");
  const signals: (AbortSignal | null | undefined)[] = [];
  // SAFETY: the test supplies the HTTP responses used by Layout.
  globalThis.fetch = mock(async (input: string | Request | URL, init?: RequestInit): Promise<Response> => {
    if (input !== "/api/v2/meta") return Response.json({ data: [] });
    signals.push(init?.signal);
    return new Promise<Response>((_, reject): void => {
      init?.signal?.addEventListener("abort", (): void => {
        reject(new DOMException("Cancelled", "AbortError"));
      });
    });
  }) as unknown as typeof fetch;
  const view = renderSession();
  expect(signals[0]?.aborted).toBe(false);
  view.unmount();
  expect(signals[0]?.aborted).toBe(true);
});
