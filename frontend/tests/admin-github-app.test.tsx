import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { AdminGitHubApp } from "../src/views/AdminGitHubApp";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;
const originalLocation = window.location;
const testOrigin = "https://terrence.test";

const json = (data: JsonValue): Response =>
  new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/vnd.api+json" },
  });

const getUrl = (input: string | URL | Request): string =>
  isString(input) ? input : input instanceof URL ? input.toString() : input.url;

const getAccept = (init?: RequestInit): string | null =>
  new Headers(init?.headers as HeadersInit | undefined).get("Accept");

function stubLocationAssign(assignedUrls: string[]): void {
  // @ts-expect-error Mocking window.location in test
  window.location = {
    origin: testOrigin,
    assign: (url: string | URL): void => {
      assignedUrls.push(String(url));
    },
  };
}

afterEach((): void => {
  cleanup();
  localStorage.clear();
  globalThis.fetch = originalFetch;
  // @ts-expect-error Mocking window.location in test
  window.location = originalLocation;
});

// Regression: 95ff43a be74d1c
test.each([{ publicApp: false }, { publicApp: true }])(
  "manifest setup requests JSON:API and follows the handoff for public=$publicApp",
  async ({ publicApp }) => {
    const assignedUrls: string[] = [];
    stubLocationAssign(assignedUrls);

    const setupAccepts: (string | null)[] = [];
    const handoffUrl = new URL(
      "/api/v2/admin/github-app/manifest/redirect?state=state-1",
      window.location.origin,
    ).toString();
    const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(getUrl(input), window.location.origin);
      if (url.pathname === "/api/v2/admin/github-app") {
        return json({ data: { attributes: { status: "unconfigured" } } });
      }
      if (url.pathname === "/api/v2/admin/github-app/manifest/setup") {
        setupAccepts.push(getAccept(init));
        expect(url.searchParams.get("organization")).toBe("");
        expect(url.searchParams.get("public")).toBe(String(publicApp));
        return json({
          data: {
            id: "state-1",
            type: "vcs-authorization-requests",
            attributes: { "authorization-url": handoffUrl },
          },
        });
      }
      throw new Error(`Unexpected request: ${url.toString()}`);
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const view = render(<AdminGitHubApp />);
    const startButton = await view.findByRole("button", { name: "Create GitHub App" });
    if (publicApp) fireEvent.click(view.getByRole("checkbox", { name: /Allow other GitHub accounts/ }));
    fireEvent.click(startButton);

    await waitFor((): void => {
      expect(setupAccepts.length).toBeGreaterThan(0);
    });
    // The JSON:API Accept gate 406s plain application/json here.
    expect(setupAccepts[setupAccepts.length - 1]).toBe("application/vnd.api+json");
    await waitFor((): void => {
      expect(assignedUrls).toEqual([handoffUrl]);
    });
    view.unmount();
  },
);
